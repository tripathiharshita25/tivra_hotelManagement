'use strict';
const { get, all, run, tx } = require('../db');
const { HttpError, validator, created } = require('../http');
const { uuid, nowISO } = require('../util');
const { getRoom, mustFind } = require('../tenancy');
const { can } = require('../auth');
const { audit } = require('../audit');

const SEL = 'SELECT t.*, r.number AS room_number FROM hk_task t JOIN room r ON r.id = t.room_id';
const out = (t) => ({ id: t.id, roomId: t.room_id, roomNumber: t.room_number, type: t.type, status: t.status, assignedTo: t.assigned_to, notes: t.notes, createdAt: t.created_at, updatedAt: t.updated_at });
const find = (ctx, id) => mustFind(get(SEL + ' WHERE t.id = ? AND t.tenant_id = ? AND t.property_id = ?', id, ctx.tenantId, ctx.propertyId));
function setStatus(ctx, t, status, extra = {}) {
  run('UPDATE hk_task SET status = ?, updated_at = ? WHERE id = ?', status, nowISO(), t.id);
  audit(ctx, `hk_task.${status.toLowerCase()}`, 'hk_task', t.id, { status: t.status }, { status, ...extra });
  return out(find(ctx, t.id));
}
// Staff sirf apne assigned task par kaam kar sakta hai (PRD: only assigned tasks)
function mustBeMine(ctx, t) {
  if (!can(ctx.user.role, 'hk:write') && t.assigned_to !== ctx.user.id) throw new HttpError(403, 'forbidden', ['Ye task aapko assign nahi hai']);
}

function register(r) {
  r.get('/api/v1/housekeeping/tasks', { perm: ['hk:read', 'hk:own'] }, (ctx) => {
    const seeAll = can(ctx.user.role, 'hk:read');
    const where = ['t.tenant_id = ?', 't.property_id = ?']; const p = [ctx.tenantId, ctx.propertyId];
    if (!seeAll) { where.push('t.assigned_to = ?'); p.push(ctx.user.id); }
    if (ctx.query.status) { where.push('t.status = ?'); p.push(ctx.query.status); }
    return { results: all(`${SEL} WHERE ${where.join(' AND ')} ORDER BY t.created_at DESC LIMIT 200`, ...p).map(out) };
  });
  r.post('/api/v1/housekeeping/tasks', { perm: 'hk:write' }, (ctx) => {
    const v = validator(); v.str(ctx.body, 'roomId', { max: 60 }); const type = v.oneOf(ctx.body, 'type', ['CLEANING', 'INSPECTION', 'DEEP_CLEAN'], { optional: true }); const notes = v.str(ctx.body, 'notes', { optional: true, max: 200 }); v.done();
    const room = getRoom(ctx, ctx.body.roomId);
    const id = uuid();
    run("INSERT INTO hk_task (id, tenant_id, property_id, room_id, type, status, notes, created_at, updated_at) VALUES (?,?,?,?,?,'PENDING',?,?,?)", id, ctx.tenantId, ctx.propertyId, room.id, type || 'CLEANING', notes, nowISO(), nowISO());
    return created(out(find(ctx, id)));
  });
  r.post('/api/v1/housekeeping/tasks/:id/assign', { perm: 'hk:write' }, (ctx) => {
    const t = find(ctx, ctx.params.id);
    if (!['PENDING', 'ASSIGNED'].includes(t.status)) throw new HttpError(409, 'invalid_transition');
    const u = get("SELECT * FROM app_user WHERE id = ? AND tenant_id = ? AND is_active = 1 AND role IN ('HOUSEKEEPING_STAFF','HOUSEKEEPING_MANAGER')", ctx.body.userId, ctx.tenantId);
    if (!u) throw new HttpError(400, 'validation_failed', ['userId valid housekeeping staff nahi hai']);
    run('UPDATE hk_task SET assigned_to = ? WHERE id = ?', u.id, t.id);
    return setStatus(ctx, t, 'ASSIGNED', { assignedTo: u.id });
  });
  r.post('/api/v1/housekeeping/tasks/:id/start', { perm: ['hk:write', 'hk:own'] }, (ctx) => {
    const t = find(ctx, ctx.params.id); mustBeMine(ctx, t);
    if (t.status !== 'ASSIGNED') throw new HttpError(409, 'invalid_transition');
    return setStatus(ctx, t, 'IN_PROGRESS');
  });
  r.post('/api/v1/housekeeping/tasks/:id/complete', { perm: ['hk:write', 'hk:own'] }, (ctx) => {
    const t = find(ctx, ctx.params.id); mustBeMine(ctx, t);
    if (t.status !== 'IN_PROGRESS') throw new HttpError(409, 'invalid_transition');
    return setStatus(ctx, t, 'CLEANED'); // room abhi bhi DIRTY: supervisor approve karega
  });
  // Sirf authorized role room ko "ready" kar sakta hai (PRD 4.5)
  r.post('/api/v1/housekeeping/tasks/:id/approve', { perm: 'hk:approve' }, (ctx) => tx(() => {
    const t = find(ctx, ctx.params.id);
    if (t.status !== 'CLEANED') throw new HttpError(409, 'invalid_transition');
    run("UPDATE room SET housekeeping_status = 'CLEAN' WHERE id = ? AND housekeeping_status = 'DIRTY'", t.room_id); // maintenance wale room ko CLEAN nahi karte
    return setStatus(ctx, t, 'APPROVED');
  }));
}
module.exports = { register };
