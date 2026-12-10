// caas/src/gateway/quotas.js
// Quotas por plan. Ventana diaria o mensual, contador atómico en Postgres.
import { query } from '../db/postgres.js';
import { getPlan } from '../config/plans.js';
import { ApiError } from './errors.js';

function windowKey(planName) {
  const plan = getPlan(planName);
  const now = new Date();
  if (plan.window === 'day') {
    return { key: now.toISOString().slice(0, 10), resetAt: endOfDay(now) };
  }
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  return { key: ym, resetAt: endOfMonth(now) };
}

function endOfDay(d) {
  const x = new Date(d);
  x.setUTCHours(23, 59, 59, 999);
  return x;
}

function endOfMonth(d) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0));
}

/**
 * Incrementa el contador de uso del tenant y valida cuota.
 * Lanza ApiError.paymentRequired (402) si se agota.
 */
export async function consumeQuota(tenant) {
  const plan = getPlan(tenant.plan);
  const { key, resetAt } = windowKey(tenant.plan);

  const res = await query(
    `INSERT INTO quota_events (tenant_id, plan, window_key, count, reset_at)
     VALUES ($1, $2, $3, 1, $4)
     ON CONFLICT (tenant_id, window_key)
     DO UPDATE SET count = quota_events.count + 1
     RETURNING count, reset_at`,
    [tenant.id, plan.name, key, resetAt]
  );

  const { count, reset_at: resetAtDb } = res.rows[0];
  if (count > plan.limit) {
    throw new ApiError(
      402,
      'quota_exceeded',
      `Cuota del plan ${plan.name} agotada (${plan.limit}/${plan.window}). Reset: ${new Date(resetAtDb).toISOString()}`,
      { plan: plan.name, limit: plan.limit, window: plan.window, resetAt: resetAtDb }
    );
  }
  return { count, limit: plan.limit, resetAt: resetAtDb };
}

/**
 * Consulta uso actual sin incrementar.
 */
export async function getQuotaStatus(tenant) {
  const plan = getPlan(tenant.plan);
  const { key } = windowKey(tenant.plan);
  const res = await query(
    `SELECT count, reset_at FROM quota_events WHERE tenant_id = $1 AND window_key = $2`,
    [tenant.id, key]
  );
  const used = res.rows[0]?.count ?? 0;
  const resetAt = res.rows[0]?.reset_at ?? windowKey(tenant.plan).resetAt;
  return {
    plan: plan.name,
    window: plan.window,
    used,
    limit: plan.limit,
    remaining: Math.max(0, plan.limit - used),
    resetAt,
  };
}
