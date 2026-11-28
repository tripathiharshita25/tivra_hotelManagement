'use strict';
const { get, all, run, tx } = require('../db');
const { HttpError, validator, created } = require('../http');
const { uuid, nowISO } = require('../util');
const { CATEGORIES } = require('../nearby/categories');
const nearby = require('../nearby/nearbyService');
const { detectIntent, composeReply } = require('../nearby/aiIntent');
const { isActive, aiAllowed } = require('./subscription');
const { postLine } = require('../billing');
const { audit } = require('../audit');
const { mustFind } = require('../tenancy');

const num = (v) => (v == null || v === '' || isNaN(Number(v)) ? null : Number(v));
// Provider row -> API shape (price rupees mein dikhta hai)
const prov = (p) => ({ id: p.id, name: p.name, category: p.category, lat: p.lat, lng: p.lng, avgPriceInr: p.avg_price_paise == null ? null : p.avg_price_paise / 100, rating: p.rating, openFrom: p.open_from, openTo: p.open_to, delivers: !!p.delivers, phone: p.phone || '' });
const srOut = (s) => ({ id: s.id, providerId: s.provider_id, providerName: s.provider_name, reservationId: s.reservation_id, guestName: s.guest_name, roomNumber: s.room_number, note: s.note, estAmountPaise: s.est_amount_paise, postToFolio: !!s.post_to_folio, status: s.status, createdAt: s.created_at });
const SR_SEL = 'SELECT s.*, p.name AS provider_name FROM service_request s JOIN nearby_provider p ON p.id = s.provider_id';

// Public endpoints par rate limit (kharcha/abuse): ek IP se 1 min mein max 'limit'
const hits = new Map();
function limited(ctx, name, limit) {
  const k = name + '|' + ctx.ip, now = Date.now();
  const arr = (hits.get(k) || []).filter((t) => now - t < 60000); arr.push(now); hits.set(k, arr);
  if (hits.size > 5000) hits.clear();
  if (arr.length > limit) throw new HttpError(429, 'too_many_requests');
}
// Public request ke saath property ka slug aata hai (QR code / link mein)
function publicProperty(ctx) {
  const slug = String((ctx.query && ctx.query.property) || (ctx.body && ctx.body.property) || '');
  const p = get('SELECT * FROM property WHERE slug = ?', slug);
  if (!p) throw new HttpError(404, 'property_not_found');
  if (!isActive(p.tenant_id)) throw new HttpError(402, 'subscription_inactive');
  return p;
}
function origin(p, lat, lng) {
  if (lat == null && lng == null) return { lat: p.lat, lng: p.lng }; // location nahi to hotel ki
  if (lat == null || lng == null || lat < -90 || lat > 90 || lng < -180 || lng > 180) throw new HttpError(400, 'invalid_location');
  return { lat, lng };
}
const providersOf = (p) => all('SELECT * FROM nearby_provider WHERE property_id = ? AND is_active = 1', p.id).map(prov);

function register(r) {
  r.get('/api/v1/public/nearby/categories', { public: true }, (ctx) => { const p = publicProperty(ctx); return { hotel: { name: p.name, lat: p.lat, lng: p.lng }, categories: CATEGORIES }; });

  r.get('/api/v1/public/nearby/search', { public: true }, async (ctx) => {
    limited(ctx, 'search', 60);
    const p = publicProperty(ctx), q = ctx.query;
    const maxDistanceKm = num(q.maxDistanceKm);
    const out = await nearby.searchAll({
      providers: providersOf(p), category: q.category || null, sort: q.sort || 'best', maxDistanceKm, maxPriceInr: num(q.maxPrice),
      openNow: q.openNow === 'true', origin: origin(p, num(q.lat), num(q.lng)), radiusKm: num(q.radiusKm) ?? maxDistanceKm ?? 3, includeLive: q.live !== 'false',
    });
    return { count: out.results.length, liveStatus: out.liveStatus, results: out.results };
  });

  r.post('/api/v1/public/nearby/ai-search', { public: true }, async (ctx) => {
    limited(ctx, 'ai', 20);
    const p = publicProperty(ctx);
    const text = String(ctx.body.text || '').trim().slice(0, 300);
    if (!text) throw new HttpError(400, 'text_required');
    const org = origin(p, num(ctx.body.lat), num(ctx.body.lng));
    const useAi = aiAllowed(p.tenant_id); // sirf jis plan mein AI hai wahi Claude call hoti hai
    const intent = await detectIntent(text, useAi);
    let out = { results: [], liveStatus: 'off' };
    if (intent.category) out = await nearby.searchAll({ providers: providersOf(p), category: intent.category, sort: intent.sort, maxPriceInr: intent.maxPriceInr, origin: org, radiusKm: intent.radiusKm || 3, maxDistanceKm: intent.radiusKm, includeLive: ctx.body.live !== false });
    const reply = await composeReply(text, out.results, useAi);
    return { aiUsed: useAi, intent, reply, count: out.results.length, liveStatus: out.liveStatus, results: out.results };
  });

  // Guest in-house hona chahiye: room number + naam match (PRD: guest verification)
  r.post('/api/v1/public/service-requests', { public: true }, (ctx) => {
    limited(ctx, 'sr', 10);
    const p = publicProperty(ctx);
    const v = validator();
    v.str(ctx.body, 'providerId', { max: 60 }); const guestName = v.str(ctx.body, 'guestName', { max: 80 }); const roomNumber = v.str(ctx.body, 'roomNumber', { max: 10 });
    const note = v.str(ctx.body, 'note', { optional: true, max: 300 }); v.done();
    const key = String(ctx.headers['idempotency-key'] || '').slice(0, 80) || null;
    if (key) { const dup = get(SR_SEL + ' WHERE s.property_id = ? AND s.idempotency_key = ?', p.id, key); if (dup) return srOut(dup); }
    const provider = get('SELECT * FROM nearby_provider WHERE id = ? AND property_id = ? AND is_active = 1', ctx.body.providerId, p.id);
    if (!provider) throw new HttpError(400, 'validation_failed', ['providerId invalid']);
    const stay = get(`SELECT v.id, g.name FROM reservation v JOIN room r ON r.id = v.room_id JOIN guest g ON g.id = v.guest_id
                      WHERE v.property_id = ? AND r.number = ? AND v.status = 'CHECKED_IN'`, p.id, roomNumber);
    // Room na mile ya naam na mile - dono mein ek jaisa jawab (info leak nahi)
    if (!stay || stay.name.trim().toLowerCase() !== guestName.toLowerCase()) throw new HttpError(403, 'guest_verification_failed');
    const id = uuid();
    run('INSERT INTO service_request (id, tenant_id, property_id, provider_id, reservation_id, guest_name, room_number, note, est_amount_paise, post_to_folio, status, idempotency_key, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id, p.tenant_id, p.id, provider.id, stay.id, guestName, roomNumber, note, provider.avg_price_paise || 0, ctx.body.postToFolio === true, 'REQUESTED', key, nowISO());
    return created(srOut(get(SR_SEL + ' WHERE s.id = ?', id))); // amount provider ke price se, client ke bheje se nahi
  });

  // ---- Staff side ----
  r.get('/api/v1/nearby/providers', { perm: 'nearby:manage' }, (ctx) => ({ results: all('SELECT * FROM nearby_provider WHERE property_id = ? ORDER BY category, name', ctx.propertyId).map(prov) }));
  r.post('/api/v1/nearby/providers', { perm: 'nearby:manage' }, (ctx) => {
    const v = validator();
    const name = v.str(ctx.body, 'name', { max: 100 }), category = v.oneOf(ctx.body, 'category', CATEGORIES.map((c) => c.id));
    const price = v.int(ctx.body, 'avgPricePaise', { optional: true, max: 1e9 }), phone = v.str(ctx.body, 'phone', { optional: true, max: 20 });
    const from = v.int(ctx.body, 'openFrom', { optional: true, max: 24 }), to = v.int(ctx.body, 'openTo', { optional: true, max: 24 });
    const lat = ctx.body.lat, lng = ctx.body.lng;
    if (typeof lat !== 'number' || typeof lng !== 'number' || lat < -90 || lat > 90 || lng < -180 || lng > 180) v.errors.push('lat/lng numbers valid hon');
    v.done();
    const id = uuid();
    run('INSERT INTO nearby_provider (id, tenant_id, property_id, name, category, lat, lng, avg_price_paise, rating, open_from, open_to, delivers, phone, is_active) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)',
      id, ctx.tenantId, ctx.propertyId, name, category, lat, lng, price, null, from, to, ctx.body.delivers === true, phone);
    audit(ctx, 'nearby_provider.created', 'nearby_provider', id, null, { name, category });
    return created(prov(get('SELECT * FROM nearby_provider WHERE id = ?', id)));
  });
  r.patch('/api/v1/nearby/providers/:id', { perm: 'nearby:manage' }, (ctx) => {
    const p = mustFind(get('SELECT * FROM nearby_provider WHERE id = ? AND property_id = ?', ctx.params.id, ctx.propertyId));
    const v = validator(); const price = v.int(ctx.body, 'avgPricePaise', { optional: true, max: 1e9 }); v.done();
    run('UPDATE nearby_provider SET avg_price_paise = COALESCE(?, avg_price_paise), is_active = COALESCE(?, is_active) WHERE id = ?', price, ctx.body.isActive === undefined ? null : (ctx.body.isActive ? 1 : 0), p.id);
    return prov(get('SELECT * FROM nearby_provider WHERE id = ?', p.id));
  });

  r.get('/api/v1/service-requests', { perm: 'nearby:manage' }, (ctx) => ({ results: all(SR_SEL + ' WHERE s.property_id = ? ORDER BY s.created_at DESC LIMIT 200', ctx.propertyId).map(srOut) }));
  const NEXT = { REQUESTED: ['CONFIRMED', 'CANCELLED'], CONFIRMED: ['FULFILLED', 'CANCELLED'], FULFILLED: [], CANCELLED: [] };
  r.post('/api/v1/service-requests/:id/status', { perm: 'nearby:manage' }, (ctx) => tx(() => {
    const s = mustFind(get(SR_SEL + ' WHERE s.id = ? AND s.property_id = ?', ctx.params.id, ctx.propertyId));
    const v = validator(); const status = v.oneOf(ctx.body, 'status', ['CONFIRMED', 'FULFILLED', 'CANCELLED']); const amt = v.int(ctx.body, 'amountPaise', { optional: true, max: 100000000 }); v.done();
    if (!NEXT[s.status].includes(status)) throw new HttpError(409, 'invalid_transition');
    run('UPDATE service_request SET status = ? WHERE id = ?', status, s.id);
    // Fulfilled + guest ne bill mein jodne ko kaha -> folio mein NEARBY charge (duplicate nahi banega)
    if (status === 'FULFILLED' && s.post_to_folio && s.reservation_id) {
      const amount = amt != null ? amt : s.est_amount_paise;
      const folio = get("SELECT * FROM folio WHERE reservation_id = ? AND status = 'OPEN'", s.reservation_id);
      if (folio && amount > 0) {
        const prop = get('SELECT business_date FROM property WHERE id = ?', ctx.propertyId);
        postLine(ctx, folio.id, { businessDate: prop.business_date, category: 'NEARBY', description: `Nearby service: ${s.provider_name}`, amountPaise: amount, sourceRef: `SR:${s.id}`, userId: ctx.user.id });
      }
    }
    audit(ctx, `service_request.${status.toLowerCase()}`, 'service_request', s.id, { status: s.status }, { status });
    return srOut(get(SR_SEL + ' WHERE s.id = ?', s.id));
  }));
}
module.exports = { register };
