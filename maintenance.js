'use strict';
const { get, all, run, tx } = require('../db');
const { HttpError, validator, created } = require('../http');
const { uuid, nowISO } = require('../util');
const { getRoom, mustFind } = require('../tenancy');
const { can } = require('../auth');
const { audit } = require('../audit');

const SEL = 'SELECT w.*, r.number AS room_number FROM work_order w LEFT JOIN room r ON r.id = w.room_id';
const out = (w) => ({ id: w.id, roomId: w.room_id, roomNumber: w.room_number, title: w.title, description: w.description, priority: w.priority, status: w.status, assignedTo: w.assigned_to, blocksRoom: !!w.blocks_room, resolution: w.resolution, createdAt: w.created_at, updatedAt: w.updated_at });
const find = (ctx, id) => mustFind(get(SEL + ' WHERE w.id = ? AND w.tenant_id = ? AND w.property_id = ?', id, ctx.tenantId, ctx.propertyId));
const mustBeMine = (ctx, w) => { if (!can(ctx.user.role, 'wo:write') && w.assigned_to !== ctx.user.id) throw new HttpError(403, 'forbidden', ['Ye work order aapko assign nahi hai']); };
function move(ctx, w, status, extra = {}) {
  run('UPDATE work_order SET status = ?, updated_at = ? WHERE id = ?', status, nowISO(), w.id);
  audit(ctx, `work_order.${status.toLowerCase()}`, 'work_order', w.id, { status: w.status }, { status, ...extra }); // poori history audit mein
  return out(find(ctx, w.id));
}
const occupied = (roomId) => !!get("SELECT 1 FROM reservation WHERE room_id = ? AND status = 'CHECKED_IN'", roomId);

function register(r) {
  r.get('/api/v1/work-orders', { perm: ['wo:read', 'wo:own'] }, (ctx) => {
    const seeAll = can(ctx.user.role, 'wo:read');
    const rows = seeAll
      ? all(SEL + ' WHERE w.tenant_id = ? AND w.property_id = ? ORDER BY w.created_at DESC LIMIT 200', ctx.tenantId, ctx.propertyId)
      : all(SEL + ' WHERE w.tenant_id = ? AND w.property_id = ? AND w.assigned_to = ? ORDER BY w.created_at DESC', ctx.tenantId, ctx.propertyId, ctx.user.id);
    return { results: rows.map(out) };
  });

  r.post('/api/v1/work-orders', { perm: 'wo:write' }, (ctx) => tx(() => {
    const v = validator();
    const title = v.str(ctx.body, 'title', { max: 120 }), description = v.str(ctx.body, 'description', { optional: true, max: 500 });
    const priority = v.oneOf(ctx.body, 'priority', ['LOW', 'MEDIUM', 'HIGH', 'URGENT'], { optional: true }) || 'MEDIUM';
    v.done();
    const block = ctx.body.blockRoom === true;
    let room = null;
    if (ctx.body.roomId) room = getRoom(ctx, ctx.body.roomId);
    if (block && !room) throw new HttpError(400, 'validation_failed', ['blockRoom ke liye roomId do']);
    if (block && occupied(room.id)) throw new HttpError(409, 'room_occupied', ['Room mein guest in-house hai, block nahi kar sakte']);
    const id = uuid();
    run('INSERT INTO work_order (id, tenant_id, property_id, room_id, title, description, priority, status, blocks_room, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      id, ctx.tenantId, ctx.propertyId, room ? room.id : null, title, description, priority, 'OPEN', block, ctx.user.id, nowISO(), nowISO());
    if (block) run("UPDATE room SET housekeeping_status = 'MAINTENANCE' WHERE id = ?", room.id);
    audit(ctx, 'work_order.created', 'work_order', id, null, { title, priority, blocksRoom: block });
    return created(out(find(ctx, id)));
  }));

  r.post('/api/v1/work-orders/:id/assign', { perm: 'wo:write' }, (ctx) => {
    const w = find(ctx, ctx.params.id);
    if (!['OPEN', 'ASSIGNED', 'REOPENED'].includes(w.status)) throw new HttpError(409, 'invalid_transition');
    const u = get("SELECT * FROM app_user WHERE id = ? AND tenant_id = ? AND is_active = 1 AND role = 'MAINTENANCE_STAFF'", ctx.body.userId, ctx.tenantId);
    if (!u) throw new HttpError(400, 'validation_failed', ['userId valid maintenance staff nahi hai']);
    run('UPDATE work_order SET assigned_to = ? WHERE id = ?', u.id, w.id);
    return move(ctx, w, 'ASSIGNED', { assignedTo: u.id });
  });
  r.post('/api/v1/work-orders/:id/start', { perm: ['wo:write', 'wo:own'] }, (ctx) => {
    const w = find(ctx, ctx.params.id); mustBeMine(ctx, w);
    if (!['ASSIGNED', 'REOPENED'].includes(w.status)) throw new HttpError(409, 'invalid_transition');
    return move(ctx, w, 'IN_PROGRESS');
  });
  r.post('/api/v1/work-orders/:id/resolve', { perm: ['wo:write', 'wo:own'] }, (ctx) => tx(() => {
    const w = find(ctx, ctx.params.id); mustBeMine(ctx, w);
    if (w.status !== 'IN_PROGRESS') throw new HttpError(409, 'invalid_transition');
    const resolution = String(ctx.body.resolution || '').trim();
    if (resolution.length < 3) throw new HttpError(400, 'validation_failed', ['resolution likhna zaroori hai']);
    run('UPDATE work_order SET resolution = ? WHERE id = ?', resolution, w.id);
    if (w.blocks_room && w.room_id) {
      const otherBlocks = get("SELECT 1 FROM work_order WHERE room_id = ? AND id != ? AND blocks_room = 1 AND status != 'RESOLVED'", w.room_id, w.id);
      if (!otherBlocks) { // room wapas, par pehle safai chahiye
        run("UPDATE room SET housekeeping_status = 'DIRTY' WHERE id = ? AND housekeeping_status = 'MAINTENANCE'", w.room_id);
        run("INSERT INTO hk_task (id, tenant_id, property_id, room_id, type, status, notes, created_at, updated_at) VALUES (?,?,?,?, 'CLEANING','PENDING','Maintenance ke baad safai',?,?)", uuid(), ctx.tenantId, ctx.propertyId, w.room_id, nowISO(), nowISO());
      }
    }
    return move(ctx, w, 'RESOLVED', { resolution });
  }));
  r.post('/api/v1/work-orders/:id/reopen', { perm: 'wo:write' }, (ctx) => tx(() => { // unresolved issue dobara kholna (PRD)
    const w = find(ctx, ctx.params.id);
    if (w.status !== 'RESOLVED') throw new HttpError(409, 'invalid_transition');
    if (w.blocks_room && w.room_id) {
      if (occupied(w.room_id)) throw new HttpError(409, 'room_occupied');
      run("UPDATE room SET housekeeping_status = 'MAINTENANCE' WHERE id = ?", w.room_id);
    }
    return move(ctx, w, 'REOPENED');
  }));
}
module.exports = { register };
