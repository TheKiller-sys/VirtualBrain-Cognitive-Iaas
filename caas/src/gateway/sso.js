// caas/src/gateway/sso.js
// SSO OAuth2 para Google y GitHub. Sin dependencias externas: fetch nativo.
// Flujo: /v1/auth/sso/:provider → provider → /v1/auth/sso/:provider/callback
import { query, withTransaction } from '../db/postgres.js';
import { signToken } from './auth.js';
import { generateApiKey, hashApiKey, keyPrefix } from '../utils/crypto.js';
import { ApiError } from './errors.js';
import { logger } from '../utils/logger.js';

const PROVIDERS = {
  google: {
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    userUrl: 'https://www.googleapis.com/oauth2/v3/userinfo',
    scope: 'openid email profile',
    envId: 'GOOGLE_CLIENT_ID',
    envSecret: 'GOOGLE_CLIENT_SECRET',
  },
  github: {
    authUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    userUrl: 'https://api.github.com/user',
    emailsUrl: 'https://api.github.com/user/emails',
    scope: 'read:user user:email',
    envId: 'GITHUB_CLIENT_ID',
    envSecret: 'GITHUB_CLIENT_SECRET',
  },
};

// Un provider está habilitado solo si AMBAS credenciales existen y son
// plausibles. El cerebro heredado carga su propio .env en la raíz del proyecto
// padre y puede dejar variables vacías o con placeholder: no basta con
// comprobar que la clave exista en process.env.
function isRealCredential(value, { min = 8 } = {}) {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (v.length < min) return false;
  const lower = v.toLowerCase();
  if (['undefined', 'null', 'changeme', 'placeholder', 'your-client-id', 'xxx'].includes(lower)) {
    return false;
  }
  return true;
}

export function ssoConfig() {
  return Object.fromEntries(
    Object.entries(PROVIDERS).map(([name, p]) => [
      name,
      {
        enabled:
          isRealCredential(process.env[p.envId]) && isRealCredential(process.env[p.envSecret]),
      },
    ])
  );
}

function providerOrThrow(name) {
  const p = PROVIDERS[name];
  if (!p) throw ApiError.notFound(`Provider SSO desconocido: ${name}`);
  if (!isRealCredential(process.env[p.envId]) || !isRealCredential(process.env[p.envSecret])) {
    throw new ApiError(503, 'sso_not_configured', `SSO ${name} no está configurado`);
  }
  return p;
}

function redirectUri(provider) {
  const base = process.env.PUBLIC_BASE_URL || `http://localhost:${process.env.PORT || 5000}`;
  return `${base}/v1/auth/sso/${provider}/callback`;
}

/** URL de autorización del provider. */
export function buildAuthorizeUrl(provider, state) {
  const p = providerOrThrow(provider);
  const params = new URLSearchParams({
    client_id: process.env[p.envId],
    redirect_uri: redirectUri(provider),
    response_type: 'code',
    scope: p.scope,
    state,
  });
  return `${p.authUrl}?${params.toString()}`;
}

async function exchangeCode(provider, code) {
  const p = PROVIDERS[provider];
  const body = new URLSearchParams({
    client_id: process.env[p.envId],
    client_secret: process.env[p.envSecret],
    code,
    redirect_uri: redirectUri(provider),
    grant_type: 'authorization_code',
  });
  const res = await fetch(p.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw ApiError.unauthorized(`Intercambio de código falló (${res.status})`);
  const data = await res.json();
  if (!data.access_token) throw ApiError.unauthorized('Provider no devolvió access_token');
  return data.access_token;
}

async function fetchProfile(provider, accessToken) {
  const p = PROVIDERS[provider];
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };
  const res = await fetch(p.userUrl, { headers, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw ApiError.unauthorized('No se pudo leer el perfil del provider');
  const data = await res.json();

  if (provider === 'google') {
    return { providerId: data.sub, email: data.email, name: data.name, verified: data.email_verified };
  }

  // GitHub puede no exponer el email en /user si es privado.
  let email = data.email;
  if (!email) {
    const er = await fetch(p.emailsUrl, { headers, signal: AbortSignal.timeout(10000) });
    if (er.ok) {
      const emails = await er.json();
      const primary = emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified);
      email = primary?.email || null;
    }
  }
  return { providerId: String(data.id), email, name: data.name || data.login, verified: true };
}

/**
 * Callback: intercambia código, obtiene perfil y hace login o registro.
 * Si el email ya existe como tenant, añade el usuario a ese tenant.
 * Si no existe, crea tenant nuevo (plan free) con rol owner.
 */
export async function handleCallback(provider, code) {
  providerOrThrow(provider);
  const accessToken = await exchangeCode(provider, code);
  const profile = await fetchProfile(provider, accessToken);

  if (!profile.email) throw ApiError.badRequest('El provider no devolvió un email verificado');

  const existing = await query(
    `SELECT u.id AS user_id, u.role, t.id, t.email, t.name, t.plan
       FROM users u JOIN tenants t ON t.id = u.tenant_id
      WHERE u.provider = $1 AND u.provider_id = $2`,
    [provider, profile.providerId]
  );

  if (existing.rowCount > 0) {
    const row = existing.rows[0];
    await query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [row.user_id]);
    logger.info({ provider, tenantId: row.id }, 'SSO login');
    return {
      created: false,
      tenant: { id: row.id, email: row.email, name: row.name, plan: row.plan },
      userId: row.user_id,
      role: row.role,
      token: signToken({ id: row.id, email: row.email, plan: row.plan }),
    };
  }

  // ¿Existe tenant con ese email? Entonces es un usuario nuevo en un tenant existente.
  const tenantByEmail = await query('SELECT id, email, name, plan FROM tenants WHERE email = $1', [
    profile.email,
  ]);

  if (tenantByEmail.rowCount > 0) {
    const t = tenantByEmail.rows[0];
    const u = await query(
      `INSERT INTO users (tenant_id, email, role, provider, provider_id, last_login_at)
       VALUES ($1,$2,'member',$3,$4,NOW()) RETURNING id, role`,
      [t.id, profile.email, provider, profile.providerId]
    );
    logger.info({ provider, tenantId: t.id }, 'SSO usuario añadido a tenant existente');
    return {
      created: false,
      tenant: t,
      userId: u.rows[0].id,
      role: u.rows[0].role,
      token: signToken(t),
    };
  }

  // Tenant nuevo.
  const apiKey = generateApiKey('cbk');
  const result = await withTransaction(async (client) => {
    const t = await client.query(
      `INSERT INTO tenants (email, password_hash, name, plan)
       VALUES ($1,'sso-no-password',$2,'free')
       RETURNING id, email, name, plan`,
      [profile.email, profile.name || null]
    );
    const tenant = t.rows[0];
    const u = await client.query(
      `INSERT INTO users (tenant_id, email, role, provider, provider_id, last_login_at)
       VALUES ($1,$2,'owner',$3,$4,NOW()) RETURNING id, role`,
      [tenant.id, profile.email, provider, profile.providerId]
    );
    await client.query(
      `INSERT INTO api_keys (tenant_id, key_hash, key_prefix, label) VALUES ($1,$2,$3,'sso')`,
      [tenant.id, hashApiKey(apiKey), keyPrefix(apiKey)]
    );
    return { tenant, userId: u.rows[0].id, role: u.rows[0].role };
  });

  logger.info({ provider, tenantId: result.tenant.id }, 'SSO tenant creado');
  return {
    created: true,
    ...result,
    apiKey,
    token: signToken(result.tenant),
  };
}
