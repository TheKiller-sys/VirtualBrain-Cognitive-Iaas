// caas/src/config/plans.js
// Definición de planes y sus límites. Fuente única de verdad para quotas.
import { env } from './env.js';

export const PLANS = {
  free: {
    name: 'free',
    window: 'day',
    limit: env.PLAN_FREE_DAILY,
    rateLimitPerMin: 20,
    maxBrains: 1,
    maxSessions: 5,
  },
  starter: {
    name: 'starter',
    window: 'month',
    limit: env.PLAN_STARTER_MONTHLY,
    rateLimitPerMin: 120,
    maxBrains: 3,
    maxSessions: 50,
  },
  pro: {
    name: 'pro',
    window: 'month',
    limit: env.PLAN_PRO_MONTHLY,
    rateLimitPerMin: 600,
    maxBrains: 10,
    maxSessions: 500,
  },
  enterprise: {
    name: 'enterprise',
    window: 'month',
    limit: Number.MAX_SAFE_INTEGER,
    rateLimitPerMin: 5000,
    maxBrains: 1000,
    maxSessions: 100000,
  },
};

export function getPlan(name) {
  return PLANS[name] || PLANS.free;
}

export const PLAN_NAMES = Object.keys(PLANS);
