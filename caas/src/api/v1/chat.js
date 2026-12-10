// caas/src/api/v1/chat.js
import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../gateway/auth.js';
import { rateLimit } from '../../gateway/rate-limit.js';
import { consumeQuota } from '../../gateway/quotas.js';
import { runChat } from '../../runtime/runtime.js';

const router = Router();
router.use(authenticate);
router.use(rateLimit({ scope: 'chat' }));

const chatSchema = z.object({
  message: z.string().min(1).max(32000),
  sessionId: z.string().uuid().optional(),
  provider: z.string().optional(),
  label: z.string().max(100).optional(),
  model: z.string().max(120).optional(),
  stream: z.boolean().optional(),
});

router.post('/', async (req, res, next) => {
  try {
    const body = chatSchema.parse(req.body);
    await consumeQuota(req.tenant);

    if (body.stream) {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();
      const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      try {
        send('start', { ts: new Date().toISOString() });
        const result = await runChat(req.tenant, body);
        send('message', { reply: result.reply, sessionId: result.sessionId });
        send('done', result);
      } catch (err) {
        send('error', { message: err.message, code: err.code || 'internal_error' });
      }
      return res.end();
    }

    const result = await runChat(req.tenant, body);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

export default router;
