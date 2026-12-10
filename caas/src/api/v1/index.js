// caas/src/api/v1/index.js
import { Router } from 'express';
import authRoutes from './auth.js';
import byokRoutes from './byok.js';
import adminRoutes from './admin.js';
import pingRoutes from './ping.js';
import chatRoutes from './chat.js';
import sessionsRoutes from './sessions.js';
import memoryRoutes from './memory.js';
import identityRoutes from './identity.js';
import languageRoutes from './language.js';
import symbolsRoutes from './symbols.js';
import rulesRoutes from './rules.js';
import trainingRoutes from './training.js';
import toolsRoutes from './tools.js';
import autonomyRoutes from './autonomy.js';
import usersRoutes from './users.js';
import auditRoutes from './audit.js';
import backupsRoutes from './backups.js';
import ssoRoutes from './sso.js';
import openaiCompatRoutes from './openai-compat.js';

const router = Router();

// El rate limit vive DENTRO de cada router protegido, después de authenticate.
// Si se monta aquí, req.tenant aún no existe y el middleware no cuenta nada.
// auth/* queda fuera (register/login no tienen tenant todavía).
router.use('/ping', pingRoutes);
router.use('/byok', byokRoutes);
router.use('/admin', adminRoutes);
router.use('/auth/sso', ssoRoutes);
router.use('/auth', authRoutes);
router.use('/chat', chatRoutes);
router.use('/sessions', sessionsRoutes);
router.use('/memory', memoryRoutes);
router.use('/identity', identityRoutes);
router.use('/language', languageRoutes);
router.use('/symbols', symbolsRoutes);
router.use('/rules', rulesRoutes);
router.use('/train', trainingRoutes);
router.use('/tools', toolsRoutes);
router.use('/autonomy', autonomyRoutes);
router.use('/users', usersRoutes);
router.use('/audit', auditRoutes);
router.use('/backups', backupsRoutes);

// Adaptador OpenAI-compatible. Se monta en la raíz porque las rutas internas
// son /chat/completions y /models (protocolo OpenAI, no /v1/chat de CaaS).
router.use('/', openaiCompatRoutes);

export default router;
