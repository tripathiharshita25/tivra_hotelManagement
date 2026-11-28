'use strict';
// End-to-end test: asli server + asli (in-memory) database. Chalao: node test.js
process.env.DB_FILE = ':memory:';
process.env.WEBHOOK_SECRET = 'test-webhook-secret';
const assert = require('assert');
const crypto = require('crypto');
const { migrate, get } = require('./src/db');
migrate();
const seed = require('./src/seed');
const PASS = 'TivraDemo#2026';
const idsA = seed.seedDemo(PASS);
const { createServer } = require('./src/app');
const { todayIST, addDays } = require('./src/util');

// Overpass (internet) ko nakli jawab: test offline chale
const realFetch = global.fetch;
global.fetch = async (url, o) => String(url).includes('overpass')
  ? { ok: true, json: async () => ({ elements: [{ type: 'node', id: 1, lat: 28.6330, lon: 77.2170, tags: { name: 'Mock Medical Hall', opening_hours: '24/7' } }] }) }
  : realFetch(url, o);

(async () => {
  const server = createServer();
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const call = async (method, path, { token, body, headers } = {}) => {
    const r = await realFetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { s: r.status, b: await r.json() };
  };
  const login = async (who) => (await call('POST', '/api/v1/auth/login', { body: { email: `${who}@tivra.demo`, password: PASS } })).b.token;
  const ok = (r, s = 200) => assert.strictEqual(r.s, s, `expected ${s} got ${r.s}: ${JSON.stringify(r.b)}`);

  // ---------- 1) Health + Login + RBAC ----------
  ok(await call('GET', '/api/v1/health'));
  assert.strictEqual((await call('POST', '/api/v1/auth/login', { body: { email: 'owner@tivra.demo', password: 'galat-password-1' } })).s, 401);
  const T = {}; for (const w of ['owner', 'manager', 'frontdesk', 'hkmanager', 'hkstaff', 'maint', 'accountant', 'auditor']) T[w] = await login(w);
  assert.strictEqual((await call('GET', '/api/v1/rooms')).s, 401);                                  // bina token
  assert.strictEqual((await call('GET', '/api/v1/rooms', { token: 'a.b.c' })).s, 401);             // fake token
  assert.strictEqual((await call('GET', '/api/v1/rooms', { token: T.hkstaff })).s, 403);           // role ko permission nahi
  const rooms = (await call('GET', '/api/v1/rooms/availability', { token: T.frontdesk })).b;
  assert.strictEqual(rooms.rooms.length, 24); assert.strictEqual(rooms.summary.available, 24);
  const room = (n) => rooms.rooms.find((x) => x.number === n);

  // ---------- 2) Tenant isolation: dusra hotel pehle hotel ka data nahi dekh sakta ----------
  seed.createTenant({ tenantName: 'Other Hotels', slug: 'other', propertyName: 'Other', ownerEmail: 'boss@other.test', password: PASS });
  const tB = (await call('POST', '/api/v1/auth/login', { body: { email: 'boss@other.test', password: PASS } })).b.token;
  assert.strictEqual((await call('GET', '/api/v1/rooms', { token: tB })).b.results.length, 0);
  assert.strictEqual((await call('GET', `/api/v1/rooms/availability`, { token: tB })).b.rooms.length, 0);

  // ---------- 3) Reservation: booking, double-booking, rate override, validation ----------
  const today = todayIST(), tomorrow = addDays(today, 1);
  let cin = today, cout = tomorrow; // night audit ke baad business date aage badhti hai, to booking dates bhi
  const book = (extra, tok = T.frontdesk) => call('POST', '/api/v1/reservations', { token: tok, body: { roomId: room('101').id, checkIn: cin, checkOut: cout, guest: { name: 'Amit Sharma', phone: '+91 98765 43210' }, ...extra } });
  const r1 = await book(); ok(r1, 201);
  assert.strictEqual(r1.b.ratePaise, 250000);
  ok(await book(), 409);                                              // double booking
  ok(await book({ checkIn: tomorrow, checkOut: addDays(tomorrow, 1) }), 201); // checkout wale din naya guest ok
  ok(await book({ checkOut: today }), 400);                           // galat dates
  ok(await book({ checkIn: addDays(today, -3), checkOut: tomorrow, roomId: room('102').id }), 400); // past
  ok(await book({ roomId: room('102').id, ratePaise: 100 }), 403);    // frontdesk rate override nahi kar sakta
  ok(await book({ roomId: room('102').id, ratePaise: 200000 }, T.manager), 201);
  ok(await book({ roomId: room('103').id, adults: 9 }), 400);         // occupancy se zyada
  ok(await call('POST', '/api/v1/reservations', { token: T.hkstaff, body: {} }), 403);

  // ---------- 4) Check-in, folio charges, payments (idempotent) ----------
  const id1 = r1.b.id;
  ok(await call('POST', `/api/v1/reservations/${id1}/folio/charges`, { token: T.frontdesk, body: { category: 'FOOD', description: 'Dinner', amountPaise: 100000 } }), 409); // abhi in-house nahi
  ok(await call('POST', `/api/v1/reservations/${id1}/check-in`, { token: T.frontdesk }));
  ok(await call('POST', `/api/v1/reservations/${id1}/check-in`, { token: T.frontdesk }), 409);
  const food = { category: 'FOOD', description: 'Dinner', amountPaise: 100000, sourceRef: 'POS-1' };
  const c1 = await call('POST', `/api/v1/reservations/${id1}/folio/charges`, { token: T.frontdesk, body: food }); ok(c1, 201);
  assert.strictEqual(c1.b.taxPaise, 5000);                            // FOOD 5%
  ok(await call('POST', `/api/v1/reservations/${id1}/folio/charges`, { token: T.frontdesk, body: food }));   // same POS ref = duplicate nahi
  assert.strictEqual((await call('GET', `/api/v1/reservations/${id1}/folio`, { token: T.frontdesk })).b.lines.length, 1);

  // ---------- 5) Nearby: guest verification, service request, folio posting ----------
  const pub = (p) => `${p}${p.includes('?') ? '&' : '?'}property=demo`;
  const s1 = (await call('GET', pub('/api/v1/public/nearby/search?category=pharmacy&sort=distance&live=false'))).b;
  assert.ok(s1.results.length === 2 && s1.results[0].distanceKm <= s1.results[1].distanceKm);
  const s2 = (await call('GET', pub('/api/v1/public/nearby/search?category=pharmacy&sort=distance&lat=28.6330&lng=77.2170'))).b;
  assert.strictEqual(s2.liveStatus, 'ok'); assert.strictEqual(s2.results[0].name, 'Mock Medical Hall');
  ok(await call('GET', pub('/api/v1/public/nearby/search?lat=999&lng=1')), 400);
  const ai = await call('POST', '/api/v1/public/nearby/ai-search', { body: { property: 'demo', text: 'sasti dawai chahiye', live: false } });
  ok(ai); assert.strictEqual(ai.b.intent.category, 'pharmacy'); assert.strictEqual(ai.b.intent.sort, 'price');
  const pharmacy = s1.results[0];
  const sr = (name, key) => call('POST', '/api/v1/public/service-requests', { headers: key ? { 'idempotency-key': key } : {}, body: { property: 'demo', providerId: pharmacy.id, guestName: name, roomNumber: '101', postToFolio: true } });
  ok(await sr('Koi Aur'), 403);                                        // galat guest
  const sreq = await sr('amit sharma', 'k1'); ok(sreq, 201);
  assert.strictEqual((await sr('amit sharma', 'k1')).b.id, sreq.b.id);  // idempotent
  const st = (id, status) => call('POST', `/api/v1/service-requests/${id}/status`, { token: T.frontdesk, body: { status } });
  ok(await st(sreq.b.id, 'FULFILLED'), 409);
  ok(await st(sreq.b.id, 'CONFIRMED')); ok(await st(sreq.b.id, 'FULFILLED'));
  let folio = (await call('GET', `/api/v1/reservations/${id1}/folio`, { token: T.frontdesk })).b;
  assert.strictEqual(folio.lines.filter((l) => l.category === 'NEARBY').length, 1);

  // ---------- 6) Night audit ----------
  ok(await call('POST', '/api/v1/night-audit/run', { token: T.frontdesk }), 403);
  const nas = (await call('GET', '/api/v1/night-audit/status', { token: T.manager })).b;
  assert.strictEqual(nas.businessDate, today);
  const naRun = await call('POST', '/api/v1/night-audit/run', { token: T.manager, body: { markNoShows: true } });
  ok(naRun);
  assert.strictEqual(naRun.b.roomsCharged, 1); assert.strictEqual(naRun.b.postedPaise, 250000); assert.strictEqual(naRun.b.newBusinessDate, tomorrow);
  assert.strictEqual(naRun.b.noShows, 1);                              // room 102 ka guest aaya nahi = NO_SHOW
  cin = tomorrow; cout = addDays(tomorrow, 1);
  folio = (await call('GET', `/api/v1/reservations/${id1}/folio`, { token: T.frontdesk })).b;
  assert.strictEqual(folio.lines.filter((l) => l.category === 'ROOM').length, 1);
  assert.strictEqual(folio.lines.find((l) => l.category === 'ROOM').taxPaise, 12500);  // 5% slab

  // ---------- 7) Checkout: balance settle, invoice, GST split ----------
  const co = await call('POST', `/api/v1/reservations/${id1}/check-out`, { token: T.frontdesk, body: {} });
  ok(co, 409); assert.strictEqual(co.b.error, 'outstanding_balance');
  folio = (await call('GET', `/api/v1/reservations/${id1}/folio`, { token: T.frontdesk })).b;
  const pay = { method: 'UPI', amountPaise: folio.balancePaise, reference: 'UPI123' };
  const p1 = await call('POST', `/api/v1/reservations/${id1}/folio/payments`, { token: T.frontdesk, body: pay, headers: { 'idempotency-key': 'pay-1' } }); ok(p1, 201);
  ok(await call('POST', `/api/v1/reservations/${id1}/folio/payments`, { token: T.frontdesk, body: pay, headers: { 'idempotency-key': 'pay-1' } })); // duplicate capture nahi
  folio = (await call('GET', `/api/v1/reservations/${id1}/folio`, { token: T.frontdesk })).b;
  assert.strictEqual(folio.payments.length, 1); assert.strictEqual(folio.balancePaise, 0);
  const co2 = await call('POST', `/api/v1/reservations/${id1}/check-out`, { token: T.frontdesk, body: {} }); ok(co2);
  assert.ok(/^TH\/\d{4}-\d{2}\/00001$/.test(co2.b.invoiceNumber), co2.b.invoiceNumber);
  const inv = (await call('GET', `/api/v1/reservations/${id1}/invoice`, { token: T.accountant })).b;
  assert.strictEqual(inv.cgstPaise + inv.sgstPaise + inv.igstPaise, folio.taxPaise);
  assert.strictEqual(inv.subtotalPaise + inv.cgstPaise + inv.sgstPaise + inv.igstPaise, inv.totalPaise);
  assert.strictEqual(inv.igstPaise, 0);                                // guest ka state nahi diya = intra-state
  ok(await call('POST', `/api/v1/reservations/${id1}/folio/payments`, { token: T.frontdesk, body: pay }), 409); // folio closed

  // ---------- 8) Housekeeping: DIRTY -> task -> assign -> clean -> approve ----------
  assert.strictEqual((await call('GET', '/api/v1/rooms', { token: T.frontdesk })).b.results.find((x) => x.number === '101').housekeeping, 'DIRTY');
  const tasks = (await call('GET', '/api/v1/housekeeping/tasks', { token: T.hkmanager })).b.results;
  assert.strictEqual(tasks.length, 1); const task = tasks[0];
  const staffId = (await call('GET', '/api/v1/auth/me', { token: T.hkstaff })).b.id;
  assert.strictEqual((await call('GET', '/api/v1/housekeeping/tasks', { token: T.hkstaff })).b.results.length, 0); // assign se pehle kuch nahi
  ok(await call('POST', `/api/v1/housekeeping/tasks/${task.id}/start`, { token: T.hkstaff }), 403);
  ok(await call('POST', `/api/v1/housekeeping/tasks/${task.id}/assign`, { token: T.hkmanager, body: { userId: staffId } }));
  ok(await call('POST', `/api/v1/housekeeping/tasks/${task.id}/start`, { token: T.hkstaff }));
  ok(await call('POST', `/api/v1/housekeeping/tasks/${task.id}/complete`, { token: T.hkstaff }));
  ok(await call('POST', `/api/v1/housekeeping/tasks/${task.id}/approve`, { token: T.hkstaff }), 403);   // staff approve nahi kar sakta
  ok(await call('POST', `/api/v1/housekeeping/tasks/${task.id}/approve`, { token: T.hkmanager }));
  assert.strictEqual((await call('GET', '/api/v1/rooms', { token: T.frontdesk })).b.results.find((x) => x.number === '101').housekeeping, 'CLEAN');

  // ---------- 9) Maintenance: block room -> booking band -> resolve ----------
  const wo = await call('POST', '/api/v1/work-orders', { token: T.frontdesk, body: { roomId: room('104').id, title: 'AC kharab', priority: 'HIGH', blockRoom: true } }); ok(wo, 201);
  ok(await book({ roomId: room('104').id }), 409);
  const mId = (await call('GET', '/api/v1/auth/me', { token: T.maint })).b.id;
  ok(await call('POST', `/api/v1/work-orders/${wo.b.id}/assign`, { token: T.hkmanager, body: { userId: mId } }));
  ok(await call('POST', `/api/v1/work-orders/${wo.b.id}/start`, { token: T.maint }));
  ok(await call('POST', `/api/v1/work-orders/${wo.b.id}/resolve`, { token: T.maint, body: { resolution: 'Compressor badla' } }));
  assert.strictEqual((await call('GET', '/api/v1/rooms', { token: T.frontdesk })).b.results.find((x) => x.number === '104').housekeeping, 'DIRTY');
  ok(await call('POST', `/api/v1/work-orders/${wo.b.id}/reopen`, { token: T.frontdesk }));
  const occupiedWo = await call('POST', '/api/v1/work-orders', { token: T.frontdesk, body: { roomId: room('102').id, title: 'x', blockRoom: true } }); // 102 mein guest in-house nahi (confirmed) -> ok
  ok(occupiedWo, 201);

  // ---------- 10) Reports ----------
  const dash = (await call('GET', '/api/v1/reports/dashboard', { token: T.accountant })).b;
  assert.strictEqual(dash.businessDate, tomorrow); assert.strictEqual(dash.totalRooms, 24);
  const rev = (await call('GET', `/api/v1/reports/revenue?from=${today}&to=${tomorrow}`, { token: T.accountant })).b;
  assert.strictEqual(rev.roomRevenuePaise, 250000); assert.strictEqual(rev.roomNightsSold, 1); assert.strictEqual(rev.adrPaise, 250000);
  assert.ok(rev.revparPaise > 0);

  // ---------- 11) Users, audit, password policy ----------
  ok(await call('POST', '/api/v1/users', { token: T.manager, body: { email: 'new@tivra.demo', name: 'N', role: 'FRONT_DESK', password: 'WeakPass1' } }), 403); // manager user nahi bana sakta
  ok(await call('POST', '/api/v1/users', { token: T.owner, body: { email: 'new@tivra.demo', name: 'N', role: 'FRONT_DESK', password: 'short1' } }), 400);
  ok(await call('POST', '/api/v1/users', { token: T.owner, body: { email: 'new@tivra.demo', name: 'N', role: 'FRONT_DESK', password: 'Strong#Pass1' } }), 201);
  const ownerId = (await call('GET', '/api/v1/auth/me', { token: T.owner })).b.id;
  ok(await call('PATCH', `/api/v1/users/${ownerId}`, { token: T.owner, body: { isActive: false } }), 409);  // last owner
  const aud = (await call('GET', '/api/v1/audit-events?limit=200', { token: T.auditor })).b.results;
  assert.ok(aud.some((e) => e.action === 'rate.override') && aud.some((e) => e.action === 'reservation.checked_out'));
  ok(await call('GET', '/api/v1/audit-events', { token: T.frontdesk }), 403);
  ok(await call('POST', '/api/v1/rooms', { token: T.auditor, body: {} }), 403);                              // auditor read-only
  const rt = (await call('GET', '/api/v1/room-types', { token: T.manager })).b.results[0];
  ok(await call('PATCH', `/api/v1/room-types/${rt.id}`, { token: T.frontdesk, body: { baseRatePaise: 1 } }), 403);
  ok(await call('PATCH', `/api/v1/room-types/${rt.id}`, { token: T.manager, body: { baseRatePaise: rt.baseRatePaise + 100 } }));

  // ---------- 12) Subscription: plans, limits, webhook, inactive ----------
  assert.strictEqual((await call('GET', '/api/v1/subscription/plans')).b.plans.length, 3);
  ok(await call('POST', '/api/v1/subscription/change', { token: T.owner, body: { planId: 'STARTER' } }), 409); // 24 rooms > 20
  ok(await call('POST', '/api/v1/subscription/change', { token: T.owner, body: { planId: 'PRO' } }));
  const wh = (evt, sig) => { const raw = JSON.stringify(evt); return realFetch(base + '/api/v1/webhooks/payments', { method: 'POST', headers: { 'x-signature': sig || crypto.createHmac('sha256', 'test-webhook-secret').update(raw).digest('hex') }, body: raw }).then(async (r) => ({ s: r.status, b: await r.json() })); };
  assert.strictEqual((await wh({ id: 'e0', event: 'payment.failed', tenantId: idsA.tenantId }, 'bad')).s, 401);   // galat signature
  assert.strictEqual((await wh({ id: 'e1', event: 'payment.failed', tenantId: idsA.tenantId })).s, 200);
  assert.strictEqual((await wh({ id: 'e1', event: 'payment.failed', tenantId: idsA.tenantId })).b.duplicate, true); // replay ignore
  ok(await book({ roomId: room('105').id }), 402);                                                           // PAST_DUE = naye bookings band
  ok(await call('GET', '/api/v1/rooms', { token: T.frontdesk }));                                           // dekh sakte hain
  const ai2 = await call('POST', '/api/v1/public/nearby/ai-search', { body: { property: 'demo', text: 'dawai' } }); ok(ai2, 402); // inactive = public bhi band
  assert.strictEqual((await wh({ id: 'e2', event: 'subscription.activated', tenantId: idsA.tenantId })).s, 200);
  ok(await book({ roomId: room('105').id }), 201);

  // ---------- 13) Cancel / no-show ----------
  const cb = await book({ roomId: room('106').id }); ok(cb, 201);
  ok(await call('POST', `/api/v1/reservations/${cb.b.id}/cancel`, { token: T.frontdesk, body: {} }), 400);
  ok(await call('POST', `/api/v1/reservations/${cb.b.id}/cancel`, { token: T.frontdesk, body: { reason: 'Guest ne mana kiya' } }));
  ok(await book({ roomId: room('106').id }), 201);                                                           // cancel ke baad room free

  console.log('ALL TESTS PASSED');
  server.close();
})().catch((e) => { console.error(e); process.exit(1); });
