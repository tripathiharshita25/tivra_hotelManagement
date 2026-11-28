'use strict';
const { get, all, run, tx } = require('../db');
const { HttpError } = require('../http');
const { uuid, nowISO, addDays } = require('../util');
const { getProperty } = require('../tenancy');
const { audit } = require('../audit');
const { postRoomNight, folioSummary } = require('../billing');

function checks(ctx) {
  const prop = getProperty(ctx.propertyId);
  const bd = prop.business_date;
  const q = (sql, ...p) => all(sql, ctx.propertyId, ...p).map((x) => x.code);
  return {
    businessDate: bd,
    pendingArrivals: q("SELECT code FROM reservation WHERE property_id = ? AND status = 'CONFIRMED' AND check_in <= ?", bd),   // aaj aane the, aaye nahi
    overdueDepartures: q("SELECT code FROM reservation WHERE property_id = ? AND status = 'CHECKED_IN' AND check_out <= ?", bd), // aaj jaana tha, gaye nahi
    inHouse: get("SELECT COUNT(*) AS c FROM reservation WHERE property_id = ? AND status = 'CHECKED_IN'", ctx.propertyId).c,
  };
}

function register(r) {
  r.get('/api/v1/night-audit/status', { perm: 'nightaudit:run' }, (ctx) => checks(ctx));
  r.get('/api/v1/night-audit/history', { perm: 'nightaudit:run' }, (ctx) => ({
    results: all('SELECT * FROM night_audit WHERE property_id = ? ORDER BY business_date DESC LIMIT 60', ctx.propertyId)
      .map((n) => ({ businessDate: n.business_date, roomsCharged: n.rooms_charged, postedPaise: n.posted_paise, noShows: n.no_shows, at: n.created_at })),
  }));

  // Day close: in-house guests ki aaj ki raat ka room charge post -> business date aage
  r.post('/api/v1/night-audit/run', { perm: 'nightaudit:run' }, (ctx) => tx(() => {
    const c = checks(ctx);
    if (c.overdueDepartures.length) throw new HttpError(409, 'departures_pending', [`Ye guests check-out nahi hue: ${c.overdueDepartures.join(', ')}`]);
    if (c.pendingArrivals.length && ctx.body.markNoShows !== true)
      throw new HttpError(409, 'arrivals_pending', [`Ye guests aaye nahi: ${c.pendingArrivals.join(', ')}. Check-in karein ya markNoShows:true bhejein.`]);
    if (get('SELECT 1 FROM night_audit WHERE property_id = ? AND business_date = ?', ctx.propertyId, c.businessDate)) throw new HttpError(409, 'already_closed');

    let noShows = 0;
    for (const code of c.pendingArrivals) {
      run("UPDATE reservation SET status = 'NO_SHOW' WHERE property_id = ? AND code = ?", ctx.propertyId, code);
      run("UPDATE folio SET status = 'CLOSED' WHERE reservation_id = (SELECT id FROM reservation WHERE code = ?)", code);
      noShows++;
    }
    const inHouse = all("SELECT * FROM reservation WHERE property_id = ? AND status = 'CHECKED_IN' AND check_in <= ? AND ? < check_out", ctx.propertyId, c.businessDate, c.businessDate);
    let charged = 0, posted = 0;
    for (const x of inHouse) {
      const folio = get('SELECT * FROM folio WHERE reservation_id = ?', x.id);
      const { line, duplicate } = postRoomNight(ctx, x, folio.id, c.businessDate, ctx.user.id); // idempotent
      if (!duplicate) { charged++; posted += line.amount_paise; }
    }
    run('INSERT INTO night_audit (id, tenant_id, property_id, business_date, run_by, rooms_charged, posted_paise, no_shows, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      uuid(), ctx.tenantId, ctx.propertyId, c.businessDate, ctx.user.id, charged, posted, noShows, nowISO());
    const next = addDays(c.businessDate, 1);
    run('UPDATE property SET business_date = ? WHERE id = ?', next, ctx.propertyId);
    audit(ctx, 'night_audit.run', 'property', ctx.propertyId, { businessDate: c.businessDate }, { businessDate: next, charged, noShows });
    return { closedDate: c.businessDate, newBusinessDate: next, roomsCharged: charged, postedPaise: posted, noShows };
  }));
}
module.exports = { register };
