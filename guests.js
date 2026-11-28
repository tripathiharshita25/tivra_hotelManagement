'use strict';
const { get, all, run } = require('../db');
const { HttpError, validator, created } = require('../http');
const { uuid, nowISO } = require('../util');
const { mustFind } = require('../tenancy');

const out = (g) => ({ id: g.id, name: g.name, phone: g.phone, email: g.email, stateCode: g.state_code, gstin: g.gstin });
const PHONE = /^\+?[0-9\s-]{8,15}$/;       // Indian + international numbers
const GSTIN = /^[0-9]{2}[A-Z0-9]{13}$/;    // simple format check (poora verification GST portal se)

function createGuest(ids, b) {
  const v = validator();
  const name = v.str(b, 'name', { max: 80 }), phone = v.str(b, 'phone', { optional: true, max: 20 }), email = v.str(b, 'email', { optional: true, max: 120 });
  const state = v.str(b, 'stateCode', { optional: true, min: 2, max: 2 }), gstin = v.str(b, 'gstin', { optional: true, min: 15, max: 15 });
  if (phone && !PHONE.test(phone)) v.errors.push('phone invalid');
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) v.errors.push('email invalid');
  if (gstin && !GSTIN.test(gstin.toUpperCase())) v.errors.push('gstin invalid');
  v.done();
  const id = uuid();
  run('INSERT INTO guest (id, tenant_id, property_id, name, phone, email, state_code, gstin, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    id, ids.tenantId, ids.propertyId, name, phone, email, state, gstin ? gstin.toUpperCase() : null, nowISO());
  return get('SELECT * FROM guest WHERE id = ?', id);
}

function register(r) {
  r.get('/api/v1/guests', { perm: 'guest:read' }, (ctx) => {
    const q = String(ctx.query.q || '').trim();
    const rows = q
      ? all('SELECT * FROM guest WHERE tenant_id = ? AND property_id = ? AND (name LIKE ? OR phone LIKE ?) ORDER BY name LIMIT 50', ctx.tenantId, ctx.propertyId, `%${q}%`, `%${q}%`)
      : all('SELECT * FROM guest WHERE tenant_id = ? AND property_id = ? ORDER BY created_at DESC LIMIT 50', ctx.tenantId, ctx.propertyId);
    return { results: rows.map(out) };
  });
  r.post('/api/v1/guests', { perm: 'guest:write' }, (ctx) => created(out(createGuest(ctx, ctx.body))));
  r.get('/api/v1/guests/:id', { perm: 'guest:read' }, (ctx) =>
    out(mustFind(get('SELECT * FROM guest WHERE id = ? AND tenant_id = ? AND property_id = ?', ctx.params.id, ctx.tenantId, ctx.propertyId))));
}
module.exports = { register, createGuest };
