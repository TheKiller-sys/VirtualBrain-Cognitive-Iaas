// caas/src/utils/alerts.js
// Alertas a Slack y PagerDuty. Fire-and-forget: nunca lanza, nunca bloquea.
// Si no hay webhook configurado, la alerta se registra en el log y se descarta.
import { logger } from './logger.js';

const SEVERITY_COLOR = { info: '#3b82f6', warning: '#f59e0b', critical: '#ef4444' };

function slackConfigured() {
  return Boolean(process.env.SLACK_WEBHOOK_URL);
}
function pagerdutyConfigured() {
  return Boolean(process.env.PAGERDUTY_ROUTING_KEY);
}

/**
 * Envía una alerta a todos los canales configurados.
 * @param {object} opts
 * @param {string} opts.title
 * @param {string} [opts.message]
 * @param {'info'|'warning'|'critical'} [opts.severity]
 * @param {object} [opts.fields] pares clave→valor para contexto
 */
export async function sendAlert({ title, message = '', severity = 'warning', fields = {} }) {
  const payload = { title, message, severity, fields, ts: new Date().toISOString() };
  const tasks = [];

  if (slackConfigured()) {
    tasks.push(
      fetch(process.env.SLACK_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: `*[${severity.toUpperCase()}] ${title}*`,
          attachments: [
            {
              color: SEVERITY_COLOR[severity] || SEVERITY_COLOR.warning,
              text: message || undefined,
              fields: Object.entries(fields).map(([k, v]) => ({
                title: k,
                value: String(v),
                short: true,
              })),
              ts: Math.floor(Date.now() / 1000),
            },
          ],
        }),
        signal: AbortSignal.timeout(5000),
      }).then((r) => {
        if (!r.ok) throw new Error(`Slack ${r.status}`);
      })
    );
  }

  if (pagerdutyConfigured() && (severity === 'critical' || severity === 'warning')) {
    tasks.push(
      fetch('https://events.pagerduty.com/v2/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          routing_key: process.env.PAGERDUTY_ROUTING_KEY,
          event_action: 'trigger',
          dedup_key: `cerebro-${title}`,
          payload: {
            summary: title,
            source: 'cerebro-caas',
            severity: severity === 'critical' ? 'critical' : 'warning',
            custom_details: { message, ...fields },
          },
        }),
        signal: AbortSignal.timeout(5000),
      }).then((r) => {
        if (!r.ok) throw new Error(`PagerDuty ${r.status}`);
      })
    );
  }

  if (tasks.length === 0) {
    logger.info({ alert: payload }, 'alerta sin canal configurado');
    return { delivered: false, channels: [] };
  }

  const results = await Promise.allSettled(tasks);
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length) {
    logger.warn({ errors: failed.map((f) => f.reason?.message) }, 'algunas alertas fallaron');
  }
  return { delivered: failed.length < tasks.length, channels: tasks.length, failed: failed.length };
}

export function alertChannels() {
  return { slack: slackConfigured(), pagerduty: pagerdutyConfigured() };
}
