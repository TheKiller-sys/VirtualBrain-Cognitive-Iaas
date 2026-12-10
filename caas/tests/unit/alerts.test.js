// caas/tests/unit/alerts.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { sendAlert, alertChannels } from '../../src/utils/alerts.js';

test('sin canales configurados no lanza y reporta no entregado', async () => {
  delete process.env.SLACK_WEBHOOK_URL;
  delete process.env.PAGERDUTY_ROUTING_KEY;
  const r = await sendAlert({ title: 'test', message: 'sin canal', severity: 'info' });
  assert.equal(r.delivered, false);
  assert.deepEqual(r.channels, []);
});

test('alertChannels refleja la config del entorno', () => {
  delete process.env.SLACK_WEBHOOK_URL;
  delete process.env.PAGERDUTY_ROUTING_KEY;
  assert.deepEqual(alertChannels(), { slack: false, pagerduty: false });

  process.env.SLACK_WEBHOOK_URL = 'https://hooks.slack.com/services/x';
  assert.equal(alertChannels().slack, true);
  delete process.env.SLACK_WEBHOOK_URL;
});

test('webhook inalcanzable no propaga excepción', async () => {
  process.env.SLACK_WEBHOOK_URL = 'http://127.0.0.1:9/nonexistent';
  const r = await sendAlert({ title: 'test', message: 'fallará', severity: 'warning' });
  assert.equal(r.delivered, false);
  assert.equal(r.failed, 1);
  delete process.env.SLACK_WEBHOOK_URL;
});
