'use strict';
const { get, all, run } = require('../db');
const { HttpError, validator, created } = require('../http');
const { uuid, parseDate, addDays } = require('../util');
const { getProperty, mustFind } = require('../tenancy');
const { planOf } = require('./subscription');
const { audit } = require('../audit');

const roomOut = (x) => ({ id: x.id, number: x.number, floor: x.floor, type: x.type_name, roomTypeId: x.room_type_id, ratePaise: x.base_rate_paise, housekeeping: x.housekeeping_status });

function register(r) {
  // ---- Room types (rate badalna audit hota hai: PRD "rate audit log") ----
  r.get('/api/v1/room-types', { perm: 'room:read' }, (ctx) =>
    ({ results: all('SELECT * FROM room_type WHERE property_id = ? ORDER BY base_rate_paise', ctx.propertyId).map((t) => ({ id: t.id, name: t.name, baseRatePaise: t.base_rate_paise, maxOccupancy: t.max_occupancy })) }));
  r.post('/api/v1/room-types', { perm: 'room:write' }, (ctx) => {
    const v = validator();
    const name = v.str(ctx.body, 'name', { max: 40 }), rate = v.int(ctx.body, 'baseRatePaise', { min: 0, max: 1e9 }), occ = v.int(ctx.body, 'maxOccupancy', { min: 1, max: 20, optional: true });
    v.done();
    if (get('SELECT 1 FROM room_type WHERE property_id = ? AND name = ?', ctx.propertyId, name)) throw new HttpError(409, 'room_type_exists');
    const id = uuid();
    run('INSERT INTO room_type (id, tenant_id, property_id, name, base_rate_paise, max_occupancy) VALUES (?,?,?,?,?,?)', id, ctx.tenantId, ctx.propertyId, name, rate, occ || 2);
    audit(ctx, 'room_type.created', 'room_type', id, null, { name, rate });
    return created({ id, name, baseRatePaise: rate, maxOccupancy: occ || 2 });
  });
  r.patch('/api/v1/room-types/:id', { perm: 'rate:override' }, (ctx) => { // sirf manager/owner rate badal sakte hain
    const t = mustFind(get('SELECT * FROM room_type WHERE id = ? AND property_id = ?', ctx.params.id, ctx.propertyId));
    const v = validator(); const rate = v.int(ctx.body, 'baseRatePaise', { min: 0, max: 1e9 }); v.done();
    run('UPDATE room_type SET base_rate_paise = ? WHERE id = ?', rate, t.id);
    audit(ctx, 'rate.changed', 'room_type', t.id, { baseRatePaise: t.base_rate_paise }, { baseRatePaise: rate });
    return { id: t.id, name: t.name, baseRatePaise: rate };
  });

  // ---- Rooms ----
  const ROOM_SQL = 'SELECT r.*, t.name AS type_name, t.base_rate_paise FROM room r JOIN room_type t ON t.id = r.room_type_id WHERE r.property_id = ?';
  r.get('/api/v1/rooms', { perm: 'room:read' }, (ctx) => ({ results: all(ROOM_SQL + ' ORDER BY r.floor, r.number', ctx.propertyId).map(roomOut) }));

  r.post('/api/v1/rooms', { perm: 'room:write' }, (ctx) => {
    const v = validator();
    const number = v.str(ctx.body, 'number', { max: 8 }), floor = v.int(ctx.body, 'floor', { min: 0, max: 99 });
    v.str(ctx.body, 'roomTypeId', { max: 60 }); v.done();
    if (!/^[A-Za-z0-9-]+$/.test(number)) throw new HttpError(400, 'validation_failed', ['number invalid']);
    const type = mustFind(get('SELECT * FROM room_type WHERE id = ? AND property_id = ?', ctx.body.roomTypeId, ctx.propertyId));
    const plan = planOf(ctx.tenantId);
    const count = get('SELECT COUNT(*) AS c FROM room WHERE tenant_id = ?', ctx.tenantId).c;
    if (count >= plan.max_rooms) throw new HttpError(402, 'plan_limit_reached', [`${plan.name} plan mein max ${plan.max_rooms} rooms. Plan upgrade karein.`]);
    if (get('SELECT 1 FROM room WHERE property_id = ? AND number = ?', ctx.propertyId, number)) throw new HttpError(409, 'room_number_exists');
    const id = uuid();
    run('INSERT INTO room (id, tenant_id, property_id, room_type_id, number, floor) VALUES (?,?,?,?,?,?)', id, ctx.tenantId, ctx.propertyId, type.id, number, floor);
    audit(ctx, 'room.created', 'room', id, null, { number, floor });
    return created(roomOut(get(ROOM_SQL + ' AND r.id = ?', ctx.propertyId, id)));
  });

  // ---- Seat-map: date range ke liye har room ka status ----
  r.get('/api/v1/rooms/availability', { perm: 'room:read' }, (ctx) => {
    const prop = getProperty(ctx.propertyId);
    const checkIn = ctx.query.checkIn || prop.business_date;
    const checkOut = ctx.query.checkOut || addDays(checkIn, 1);
    if (parseDate(checkIn) === null || parseDate(checkOut) === null || checkOut <= checkIn) throw new HttpError(400, 'validation_failed', ['checkIn/checkOut YYYY-MM-DD aur checkOut > checkIn']);
    const rooms = all(ROOM_SQL + ' ORDER BY r.floor, r.number', ctx.propertyId);
    const res = all(`SELECT v.*, g.name AS guest_name FROM reservation v JOIN guest g ON g.id = v.guest_id
                     WHERE v.property_id = ? AND v.status IN ('CONFIRMED','CHECKED_IN') AND v.check_in < ? AND ? < v.check_out`, ctx.propertyId, checkOut, checkIn);
    const byRoom = new Map(res.map((x) => [x.room_id, x]));
    const summary = { available: 0, reserved: 0, occupied: 0, blocked: 0 };
    const list = rooms.map((x) => {
      let status = 'AVAILABLE', reservation = null;
      if (x.housekeeping_status === 'MAINTENANCE') status = 'BLOCKED';
      else if (byRoom.has(x.id)) {
        const v = byRoom.get(x.id);
        status = v.status === 'CHECKED_IN' ? 'OCCUPIED' : 'RESERVED';
        reservation = { id: v.id, code: v.code, guestName: v.guest_name, status: v.status, checkIn: v.check_in, checkOut: v.check_out };
      }
      summary[status.toLowerCase()]++;
      return { ...roomOut(x), status, dirty: x.housekeeping_status === 'DIRTY', reservation };
    });
    return { checkIn, checkOut, businessDate: prop.business_date, summary, rooms: list };
  });
}
module.exports = { register };
