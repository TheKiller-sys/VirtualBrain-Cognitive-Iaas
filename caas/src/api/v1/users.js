// caas/src/api/v1/users.js
// Gestión de usuarios del tenant y sus roles (RBAC).
import { Router } from 'express';
import { z } from 'zod';
import bcrypt from 'bcrypt';
import { query } from '../../db/postgres.js';
import { authenticate } from '../../gateway/auth.js';
import { rateLimit } from '../../gateway/rate-limit.js';
import { requirePermission, resolveRole, ROLES } from '../../gateway/rbac.js';
import { ApiError } from '../../gateway/errors.js';

const router = Router();
router.use(authenticate);
router.use(rateLimit({ scope: 'users' }));

const createSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).optional(),
  role: z.enum(['owner', 'admin', 'member', 'viewer']).default('member'),
});

const updateSchema = z.object({
  role: z.enum(['owner', 'admin', 'member', 'viewer']).optional(),
  password: z.string().min(8).optional(),
});

router.get('/', requirePermission('users:read'), async (req, res, next) => {
  try {
    const r = await query(
      `SELECT id, email, role, provider, last_login_at, created_at
         FROM users WHERE tenant_id = $1 ORDER BY created_at ASC`,
      [req.tenant.id]
    );
    res.json({ users: r.rows });
  } catch (err) {
    next(err);
  }
});

router.post('/', requirePermission('users:write'), async (req, res, next) => {
  try {
    const { email, password, role } = createSchema.parse(req.body);
    const hash = password ? await bcrypt.hash(password, 12) : null;

    // No permitir escalada: solo un owner puede crear otro owner.
    const myRole = await resolveRole(req);
    if (role === 'owner' && myRole !== 'owner') {
      throw ApiError.forbidden('Solo un owner puede crear otro owner');
    }

    const r = await query(
      `INSERT INTO users (tenant_id, email, password_hash, role, provider)
       VALUES ($1,$2,$3,$4,'local')
       ON CONFLICT (tenant_id, email) DO NOTHING
       RETURNING id, email, role, provider, created_at`,
      [req.tenant.id, email, hash, role]
    );
    if (r.rowCount === 0) throw ApiError.conflict('Ese email ya existe en el tenant');
    res.status(201).json({ user: r.rows[0] });
  } catch (err) {
    next(err);
  }
});

router.patch('/:id', requirePermission('users:write'), async (req, res, next) => {
  try {
    const { role, password } = updateSchema.parse(req.body);
    const myRole = await resolveRole(req);

    const target = await query('SELECT id, role FROM users WHERE id = $1 AND tenant_id = $2', [
      req.params.id,
      req.tenant.id,
    ]);
    if (target.rowCount === 0) throw ApiError.notFound('Usuario no encontrado');

    // Un admin no puede tocar a un owner ni ascenderse a owner.
    if (target.rows[0].role === 'owner' && myRole !== 'owner') {
      throw ApiError.forbidden('Solo un owner puede modificar a otro owner');
    }
    if (role === 'owner' && myRole !== 'owner') {
      throw ApiError.forbidden('Solo un owner puede nombrar owners');
    }

    const sets = [];
    const params = [];
    if (role) {
      params.push(role);
      sets.push(`role = $${params.length}`);
    }
    if (password) {
      params.push(await bcrypt.hash(password, 12));
      sets.push(`password_hash = $${params.length}`);
    }
    if (!sets.length) throw ApiError.badRequest('Nada que actualizar');

    params.push(req.params.id, req.tenant.id);
    const r = await query(
      `UPDATE users SET ${sets.join(', ')}
        WHERE id = $${params.length - 1} AND tenant_id = $${params.length}
        RETURNING id, email, role, provider`,
      params
    );
    res.json({ user: r.rows[0] });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', requirePermission('users:delete'), async (req, res, next) => {
  try {
    const target = await query('SELECT id, role FROM users WHERE id = $1 AND tenant_id = $2', [
      req.params.id,
      req.tenant.id,
    ]);
    if (target.rowCount === 0) throw ApiError.notFound('Usuario no encontrado');

    if (target.rows[0].role === 'owner') {
      const owners = await query(
        `SELECT COUNT(*)::int AS n FROM users WHERE tenant_id = $1 AND role = 'owner'`,
        [req.tenant.id]
      );
      if (owners.rows[0].n <= 1) {
        throw ApiError.conflict('No se puede eliminar el último owner del tenant');
      }
    }

    await query('DELETE FROM users WHERE id = $1 AND tenant_id = $2', [
      req.params.id,
      req.tenant.id,
    ]);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

export { ROLES };
export default router;
