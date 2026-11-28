'use strict';
const crypto = require('crypto');
const { get, all, run, tx } = require('../db');
const { HttpError, validator, created } = require('../http');
const { uuid, nowISO, nightsBetween } = require('../util');
const { getProperty, getReservation, getRoom, mustFind } = require('../tenancy');
const { can } = require('../auth');
const { audit } = require('../audit');
const { createGuest } = require('./guests');
const { folioSummary, ensureRoomNights, issueInvoice } = require('../billing');

const ACTIVE = "('CONFIRMED','CHECKED_IN')";
const code = () => 'TH' + Array.from(crypto.randomBytes(6)).map((b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');

const out = (x) => ({
  id: x.id, code: x.code, status: x.status, roomId: x.room_id, roomNumber: x.room_number, guestId: x.guest_id, guestName: x.guest_name,
  checkIn: x.check_in, checkOut: x.check_out, adults: x.adults, ratePaise: x.rate_paise, source: x.source, notes: x.notes,
});
const SEL = `SELECT v.*, r.number AS room_number, g.name AS guest_name FROM reservation v JOIN room r ON r.id = v.room_id JOIN guest g ON g.id = v.guest_id`;

function register(r) {
  r.post('/api/v1/reservations', { perm: 'res:write' }, (ctx) => {
    const b = ctx.body;
    const v = validator();
    v.str(b, 'roomId', { max: 60 }); const checkIn = v.date(b, 'checkIn'), checkOut = v.date(b, 'checkOut');
    const adults = v.int(b, 'adults', { min: 1, max: 20, optional: true }) || 1;
    const source = v.oneOf(b, 'source', ['DIRECT', 'PHONE', 'WALKIN', 'OTA', 'CORPORATE'], { optional: true }) || 'DIRECT';
    const rateOverride = v.int(b, 'ratePaise', { min: 0, max: 1e9, optional: true });
    const notes = v.str(b, 'notes', { optional: true, max: 300 });
    if (!b.guestId && !b.guest) v.errors.push('guestId ya guest{name,phone} do');
    v.done();
    if (checkOut <= checkIn) throw new HttpError(400, 'validation_failed', ['checkOut must be after checkIn']);
    if (nightsBetween(checkIn, checkOut) > 60) throw new HttpError(400, 'validation_failed', ['max 60 nights']);
    const prop = getProperty(ctx.propertyId);
    if (checkIn < prop.business_date) throw new HttpError(400, 'validation_failed', [`checkIn property ki business date (${prop.business_date}) se pehle nahi ho sakta`]);
    if (rateOverride != null && !can(ctx.user.role, 'rate:override')) throw new HttpError(403, 'forbidden', ['rate override ki permission nahi hai']);

    // Poora booking ek transaction mein: overlap check + insert saath (double booking nahi ho sakti)
    return tx(() => {
      const room = getRoom(ctx, b.roomId);
      const type = get('SELECT * FROM room_type WHERE id = ?', room.room_type_id);
      if (room.housekeeping_status === 'MAINTENANCE') throw new HttpError(409, 'room_unavailable', ['Room maintenance mein hai']);
      if (adults > type.max_occupancy) throw new HttpError(400, 'validation_failed', [`is room mein max ${type.max_occupancy} guests`]);
      if (get(`SELECT 1 FROM reservation WHERE room_id = ? AND status IN ${ACTIVE} AND check_in < ? AND ? < check_out LIMIT 1`, room.id, checkOut, checkIn))
        throw new HttpError(409, 'room_unavailable', ['Is date range mein room pehle se booked hai']);
      const guest = b.guestId ? mustFind(get('SELECT * FROM guest WHERE id = ? AND tenant_id = ? AND property_id = ?', b.guestId, ctx.tenantId, ctx.propertyId)) : createGuest(ctx, b.guest);
      const rate = rateOverride != null ? rateOverride : type.base_rate_paise;
      const id = uuid();
      run(`INSERT INTO reservation (id, tenant_id, property_id, code, room_id, guest_id, check_in, check_out, adults, status, rate_paise, source, notes, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,'CONFIRMED',?,?,?,?)`, id, ctx.tenantId, ctx.propertyId, code(), room.id, guest.id, checkIn, checkOut, adults, rate, source, notes, nowISO());
      run("INSERT INTO folio (id, tenant_id, property_id, reservation_id, status, created_at) VALUES (?,?,?,?, 'OPEN', ?)", uuid(), ctx.tenantId, ctx.propertyId, id, nowISO());
      if (rateOverride != null) audit(ctx, 'rate.override', 'reservation', id, { ratePaise: type.base_rate_paise }, { ratePaise: rate });
      audit(ctx, 'reservation.created', 'reservation', id, null, { room: room.number, checkIn, checkOut });
      return created(out(get(SEL + ' WHERE v.id = ?', id)));
    });
  });

  r.get('/api/v1/reservations', { perm: 'res:read' }, (ctx) => {
    const where = ['v.tenant_id = ?', 'v.property_id = ?']; const p = [ctx.tenantId, ctx.propertyId];
    if (ctx.query.status) { where.push('v.status = ?'); p.push(ctx.query.status); }
    if (ctx.query.from) { where.push('v.check_out > ?'); p.push(ctx.query.from); }
    if (ctx.query.to) { where.push('v.check_in <= ?'); p.push(ctx.query.to); }
    if (ctx.query.q) { where.push('(g.name LIKE ? OR v.code LIKE ?)'); p.push(`%${ctx.query.q}%`, `%${ctx.query.q}%`); }
    return { results: all(`${SEL} WHERE ${where.join(' AND ')} ORDER BY v.check_in DESC LIMIT 200`, ...p).map(out) };
  });
  r.get('/api/v1/reservations/:id', { perm: 'res:read' }, (ctx) => {
    const x = getReservation(ctx, ctx.params.id);
    const f = get('SELECT * FROM folio WHERE reservation_id = ?', x.id);
    const s = folioSummary(f.id);
    return { ...out(get(SEL + ' WHERE v.id = ?', x.id)), folio: { id: f.id, status: f.status, totalPaise: s.totalPaise, paidPaise: s.paidPaise, balancePaise: s.balancePaise } };
  });

  // ---- Check-in: status + room readiness + date validation (PRD 4.4) ----
  r.post('/api/v1/reservations/:id/check-in', { perm: 'res:checkin' }, (ctx) => tx(() => {
    const x = getReservation(ctx, ctx.params.id);
    const prop = getProperty(ctx.propertyId);
    if (x.status !== 'CONFIRMED') throw new HttpError(409, 'invalid_transition');
    if (x.check_in > prop.business_date) throw new HttpError(409, 'too_early', ['Check-in date abhi nahi aayi']);
    if (x.check_out <= prop.business_date) throw new HttpError(409, 'stay_expired', ['Stay ki dates nikal chuki hain']);
    const room = get('SELECT * FROM room WHERE id = ?', x.room_id);
    if (room.housekeeping_status !== 'CLEAN') throw new HttpError(409, 'room_not_ready', ['Room clean/ready nahi hai']);
    run("UPDATE reservation SET status = 'CHECKED_IN' WHERE id = ?", x.id);
    audit(ctx, 'reservation.checked_in', 'reservation', x.id, { status: x.status }, { status: 'CHECKED_IN' });
    return out(get(SEL + ' WHERE v.id = ?', x.id));
  }));

  // ---- Check-out: nights charge -> balance settle -> invoice -> room DIRTY + housekeeping task ----
  r.post('/api/v1/reservations/:id/check-out', { perm: 'res:checkout' }, (ctx) => tx(() => {
    const x = getReservation(ctx, ctx.params.id);
    if (x.status !== 'CHECKED_IN') throw new HttpError(409, 'invalid_transition');
    const folio = get('SELECT * FROM folio WHERE reservation_id = ?', x.id);
    ensureRoomNights(ctx, x, folio.id, ctx.user.id); // baaki raaton ka room charge pakka
    const s = folioSummary(folio.id);
    if (s.balancePaise > 0) {
      const override = ctx.body.allowOutstanding === true && can(ctx.user.role, 'folio:override');
      const reason = String(ctx.body.reason || '').trim();
      if (!override || reason.length < 5) throw new HttpError(409, 'outstanding_balance', [`Baaki rakam: ${s.balancePaise} paise. Pehle payment lein (ya manager reason ke saath override kare).`]);
      audit(ctx, 'checkout.outstanding_override', 'reservation', x.id, { balancePaise: s.balancePaise }, { reason });
    }
    const invoice = issueInvoice(ctx, x, folio);
    run("UPDATE folio SET status = 'CLOSED' WHERE id = ?", folio.id);
    run("UPDATE reservation SET status = 'CHECKED_OUT' WHERE id = ?", x.id);
    run("UPDATE room SET housekeeping_status = 'DIRTY' WHERE id = ?", x.room_id);
    run("INSERT INTO hk_task (id, tenant_id, property_id, room_id, type, status, created_at, updated_at) VALUES (?,?,?,?, 'CLEANING', 'PENDING', ?, ?)", uuid(), ctx.tenantId, ctx.propertyId, x.room_id, nowISO(), nowISO());
    audit(ctx, 'reservation.checked_out', 'reservation', x.id, { status: 'CHECKED_IN' }, { status: 'CHECKED_OUT', invoice: invoice.number });
    return { reservation: out(get(SEL + ' WHERE v.id = ?', x.id)), invoiceNumber: invoice.number, balancePaise: s.balancePaise };
  }));

  r.post('/api/v1/reservations/:id/cancel', { perm: 'res:write' }, (ctx) => tx(() => {
    const x = getReservation(ctx, ctx.params.id);
    const reason = String(ctx.body.reason || '').trim();
    if (reason.length < 3) throw new HttpError(400, 'validation_failed', ['reason zaroori hai']);
    if (x.status !== 'CONFIRMED') throw new HttpError(409, 'invalid_transition');
    run("UPDATE reservation SET status = 'CANCELLED', cancel_reason = ? WHERE id = ?", reason, x.id);
    run("UPDATE folio SET status = 'CLOSED' WHERE reservation_id = ?", x.id);
    audit(ctx, 'reservation.cancelled', 'reservation', x.id, { status: x.status }, { status: 'CANCELLED', reason });
    return out(get(SEL + ' WHERE v.id = ?', x.id));
  }));

  r.post('/api/v1/reservations/:id/no-show', { perm: 'rate:override' }, (ctx) => tx(() => { // manager/owner
    const x = getReservation(ctx, ctx.params.id);
    const prop = getProperty(ctx.propertyId);
    if (x.status !== 'CONFIRMED' || x.check_in > prop.business_date) throw new HttpError(409, 'invalid_transition');
    run("UPDATE reservation SET status = 'NO_SHOW' WHERE id = ?", x.id);
    run("UPDATE folio SET status = 'CLOSED' WHERE reservation_id = ?", x.id);
    audit(ctx, 'reservation.no_show', 'reservation', x.id, { status: x.status }, { status: 'NO_SHOW' });
    return out(get(SEL + ' WHERE v.id = ?', x.id));
  }));
}
module.exports = { register };
