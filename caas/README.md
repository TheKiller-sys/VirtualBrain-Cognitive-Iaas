# Cerebro CaaS

Infraestructura cognitiva multi-tenant (Cognitive Infrastructure as a Service).

## Estado

- **Fase 0** — Fundación ✅
- **Fase 1** — Gateway + Multi-Tenant ✅
- **Fase 2** — Cognitive Runtime ⏳
- **Fase 3** — Endpoints Core ⏳
- **Fase 4** — SDKs ⏳
- **Fase 5** — Dashboard ⏳
- **Fase 6** — Enterprise ⏳
- **Fase 7** — Producción ⏳

## Arranque

```bash
cd caas
cp .env.example .env        # edita JWT_SECRET y BYOK_MASTER_KEY
docker compose up -d        # Postgres 16 + Redis 7
npm install
npm run db:migrate
npm start                   # http://localhost:5000
```

Genera secretos:

```bash
node -e "console.log('JWT_SECRET='+require('crypto').randomBytes(32).toString('hex'))"
node -e "console.log('BYOK_MASTER_KEY='+require('crypto').randomBytes(32).toString('hex'))"
```

## API (Fase 1)

| Método | Ruta | Auth | Descripción |
|---|---|---|---|
| POST | `/v1/auth/register` | — | Crea tenant + primera API key |
| POST | `/v1/auth/login` | — | Devuelve JWT |
| GET | `/v1/auth/me` | ✅ | Datos del tenant |
| GET | `/v1/ping` | ✅ | Health + quota |
| GET | `/v1/byok` | ✅ | Lista keys (sin descifrar) |
| POST | `/v1/byok` | ✅ | Guarda key cifrada AES-256-GCM |
| DELETE | `/v1/byok/:id` | ✅ | Borra key |
| POST | `/v1/byok/:id/validate` | ✅ | Valida descifrado |
| GET | `/v1/admin/quota` | ✅ | Uso vs límite |
| GET | `/v1/admin/usage` | ✅ | Breakdown por endpoint |
| GET | `/v1/admin/health` | ✅ | Postgres + Redis |
| GET | `/v1/admin/plans` | ✅ | Definición de planes |
| GET | `/v1/admin/keys` | ✅ | API keys del tenant |

Autenticación: `Authorization: Bearer <jwt>` o `X-API-Key: cbk_...`

## Planes

| Plan | Límite | Ventana | Rate/min | Brains |
|---|---|---|---|---|
| free | 100 | día | 20 | 1 |
| starter | 10K | mes | 120 | 3 |
| pro | 100K | mes | 600 | 10 |
| enterprise | ∞ | mes | 5000 | 1000 |

## Seguridad

- API keys guardadas como SHA-256, nunca en claro.
- BYOK cifrado con AES-256-GCM (IV aleatorio + auth tag).
- `GET /v1/byok` devuelve solo metadata.
- Logger redacta `authorization`, `x-api-key`, `password`, `encrypted_key`.
- Rate limit por tenant en Redis (degrada abierto si Redis cae).
