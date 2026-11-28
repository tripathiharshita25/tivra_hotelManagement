'use strict';
const { get, all, run } = require('../db');
const { HttpError, validator, created } = require('../http');
const { uuid, nowISO } = require('../util');
const { hashPassword, verifyPassword, passwordProblem, signToken, ROLES, can } = require('../auth');
const { audit } = require('../audit');

const safe = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, isActive: !!u.is_active, createdAt: u.created_at });

// Login brute-force rokna: ek IP+email se 15 minute mein max 10 koshish
const attempts = new Map();
function tooMany(key) {
  const now = Date.now();
  const arr = (attempts.get(key) || []).filter((t) => now - t < 15 * 60000);
  arr.push(now); attempts.set(key, arr);
  if (attempts.size > 5000) attempts.clear();
  return arr.length > 10;
}

function register(r) {
  r.post('/api/v1/auth/login', { public: true }, (ctx) => {
    const email = String(ctx.body.email || '').trim().toLowerCase();
    const password = String(ctx.body.password || '');
    if (tooMany(ctx.ip + '|' + email)) throw new HttpError(429, 'too_many_attempts');
    const u = get('SELECT * FROM app_user WHERE email = ? AND is_active = 1', email);
    // User na mile tab bhi hash chalate hain taaki "email exist karta hai ya nahi" time se pata na chale
    const ok = verifyPassword(password, u ? u.password_hash : '00:00') && u;
    if (!ok) throw new HttpError(401, 'invalid_credentials');
    const token = signToken({ sub: u.id });
    return { token, user: safe(u) };
  });
  r.get('/api/v1/auth/me', { perm: null, allowInactive: true }, (ctx) => safe(get('SELECT * FROM app_user WHERE id = ?', ctx.user.id)));
  r.post('/api/v1/auth/change-password', { perm: null, allowInactive: true }, (ctx) => {
    const u = get('SELECT * FROM app_user WHERE id = ?', ctx.user.id);
    if (!verifyPassword(String(ctx.body.currentPassword || ''), u.password_hash)) throw new HttpError(401, 'invalid_credentials');
    const problem = passwordProblem(ctx.body.newPassword);
    if (problem) throw new HttpError(400, 'validation_failed', [problem]);
    run('UPDATE app_user SET password_hash = ? WHERE id = ?', hashPassword(ctx.body.newPassword), u.id);
    audit(ctx, 'user.password_changed', 'user', u.id, null, null);
    return { ok: true };
  });

  r.get('/api/v1/users', { perm: 'user:manage', allowInactive: true }, (ctx) =>
    ({ results: all('SELECT * FROM app_user WHERE tenant_id = ? ORDER BY created_at', ctx.tenantId).map(safe) }));

  r.post('/api/v1/users', { perm: 'user:manage', allowInactive: true }, (ctx) => {
    const v = validator();
    const email = (v.str(ctx.body, 'email', { max: 120 }) || '').toLowerCase();
    const name = v.str(ctx.body, 'name', { max: 80 });
    const role = v.oneOf(ctx.body, 'role', ROLES);
    v.done();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'validation_failed', ['email invalid']);
    const problem = passwordProblem(ctx.body.password);
    if (problem) throw new HttpError(400, 'validation_failed', [problem]);
    if (get('SELECT 1 FROM app_user WHERE email = ?', email)) throw new HttpError(409, 'email_exists');
    const id = uuid();
    run('INSERT INTO app_user (id, tenant_id, property_id, email, name, password_hash, role, is_active, created_at) VALUES (?,?,?,?,?,?,?,1,?)',
      id, ctx.tenantId, ctx.propertyId, email, name, hashPassword(ctx.body.password), role, nowISO());
    audit(ctx, 'user.created', 'user', id, null, { email, role });
    return created(safe(get('SELECT * FROM app_user WHERE id = ?', id)));
  });

  r.patch('/api/v1/users/:id', { perm: 'user:manage', allowInactive: true }, (ctx) => {
    const u = get('SELECT * FROM app_user WHERE id = ? AND tenant_id = ?', ctx.params.id, ctx.tenantId);
    if (!u) throw new HttpError(404, 'not_found');
    const v = validator();
    const role = v.oneOf(ctx.body, 'role', ROLES, { optional: true });
    v.done();
    const isActive = ctx.body.isActive === undefined ? u.is_active : (ctx.body.isActive ? 1 : 0);
    const newRole = role || u.role;
    // Last active OWNER ko hata/demote nahi kar sakte (warna koi admin bachega nahi)
    if (u.role === 'OWNER' && (newRole !== 'OWNER' || !isActive)) {
      const owners = get("SELECT COUNT(*) AS c FROM app_user WHERE tenant_id = ? AND role = 'OWNER' AND is_active = 1", ctx.tenantId).c;
      if (owners <= 1) throw new HttpError(409, 'last_owner');
    }
    run('UPDATE app_user SET role = ?, is_active = ? WHERE id = ?', newRole, isActive, u.id);
    audit(ctx, 'user.updated', 'user', u.id, { role: u.role, isActive: !!u.is_active }, { role: newRole, isActive: !!isActive });
    return safe(get('SELECT * FROM app_user WHERE id = ?', u.id));
  });

  r.get('/api/v1/audit-events', { perm: 'auditlog:read', allowInactive: true }, (ctx) => {
    const limit = Math.min(Number(ctx.query.limit) || 50, 200);
    const rows = ctx.query.entity
      ? all('SELECT * FROM audit_event WHERE tenant_id = ? AND entity = ? ORDER BY created_at DESC LIMIT ?', ctx.tenantId, ctx.query.entity, limit)
      : all('SELECT * FROM audit_event WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?', ctx.tenantId, limit);
    return { results: rows.map((e) => ({ id: e.id, action: e.action, entity: e.entity, entityId: e.entity_id, actor: e.actor_user_id, before: e.before_json && JSON.parse(e.before_json), after: e.after_json && JSON.parse(e.after_json), at: e.created_at })) };
  });
}
module.exports = { register };
