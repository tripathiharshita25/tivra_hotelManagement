'use strict';
const { get, run, tx } = require('../db');
const { HttpError, validator, created } = require('../http');
const { uuid, nowISO } = require('../util');
const { getReservation } = require('../tenancy');
const { audit } = require('../audit');
const { postLine, folioSummary } = require('../billing');

const lineOut = (l) => ({ id: l.id, businessDate: l.business_date, category: l.category, description: l.description, amountPaise: l.amount_paise, gstBps: l.gst_bps, taxPaise: l.tax_paise, totalPaise: l.total_paise });
const payOut = (p) => ({ id: p.id, method: p.method, amountPaise: p.amount_paise, reference: p.reference, at: p.created_at });
const folioOf = (ctx, resId) => { const x = getReservation(ctx, resId); return { x, folio: get('SELECT * FROM folio WHERE reservation_id = ?', x.id) }; };
const view = (folio, s) => ({ id: folio.id, status: folio.status, lines: s.lines.map(lineOut), payments: s.payments.map(payOut), subtotalPaise: s.subtotalPaise, taxPaise: s.taxPaise, totalPaise: s.totalPaise, paidPaise: s.paidPaise, balancePaise: s.balancePaise });

function register(r) {
  r.get('/api/v1/reservations/:id/folio', { perm: 'folio:read' }, (ctx) => {
    const { folio } = folioOf(ctx, ctx.params.id);
    return view(folio, folioSummary(folio.id));
  });

  // Ancillary charge (restaurant/laundry/minibar...). sourceRef dene se duplicate post nahi hota (POS ke liye)
  r.post('/api/v1/reservations/:id/folio/charges', { perm: 'folio:post' }, (ctx) => tx(() => {
    const { x, folio } = folioOf(ctx, ctx.params.id);
    const v = validator();
    const category = v.oneOf(ctx.body, 'category', ['FOOD', 'LAUNDRY', 'MINIBAR', 'TRANSPORT', 'NEARBY', 'OTHER']);
    const description = v.str(ctx.body, 'description', { max: 120 });
    const amountPaise = v.int(ctx.body, 'amountPaise', { min: 1, max: 100000000 });
    const ref = v.str(ctx.body, 'sourceRef', { optional: true, max: 60 });
    v.done();
    if (folio.status !== 'OPEN' || x.status !== 'CHECKED_IN') throw new HttpError(409, 'folio_not_postable', ['Sirf in-house guest ke open folio mein charge lag sakta hai']);
    const prop = get('SELECT business_date FROM property WHERE id = ?', ctx.propertyId);
    const { line, duplicate } = postLine(ctx, folio.id, { businessDate: prop.business_date, category, description, amountPaise, sourceRef: ref ? `EXT:${ref}` : null, userId: ctx.user.id });
    if (!duplicate) audit(ctx, 'folio.charge_posted', 'folio', folio.id, null, { category, amountPaise });
    return duplicate ? lineOut(line) : created(lineOut(line));
  }));

  // Payment: Idempotency-Key se duplicate capture nahi hota (PRD)
  r.post('/api/v1/reservations/:id/folio/payments', { perm: 'payment:write' }, (ctx) => tx(() => {
    const { folio } = folioOf(ctx, ctx.params.id);
    const v = validator();
    const method = v.oneOf(ctx.body, 'method', ['CASH', 'UPI', 'CARD', 'BANK']);
    const amountPaise = v.int(ctx.body, 'amountPaise', { min: 1, max: 1000000000 });
    const reference = v.str(ctx.body, 'reference', { optional: true, max: 80 });
    v.done();
    const key = String(ctx.headers['idempotency-key'] || ctx.body.idempotencyKey || '').slice(0, 80) || null;
    if (key) {
      const dup = get('SELECT * FROM payment WHERE property_id = ? AND idempotency_key = ?', ctx.propertyId, key);
      if (dup) return payOut(dup);
    }
    if (folio.status !== 'OPEN') throw new HttpError(409, 'folio_closed');
    const id = uuid();
    run('INSERT INTO payment (id, tenant_id, property_id, folio_id, method, amount_paise, reference, idempotency_key, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      id, ctx.tenantId, ctx.propertyId, folio.id, method, amountPaise, reference, key, ctx.user.id, nowISO());
    audit(ctx, 'payment.recorded', 'folio', folio.id, null, { method, amountPaise });
    return created(payOut(get('SELECT * FROM payment WHERE id = ?', id)));
  }));

  r.get('/api/v1/reservations/:id/invoice', { perm: 'invoice:read' }, (ctx) => {
    const { x, folio } = folioOf(ctx, ctx.params.id);
    const inv = get('SELECT * FROM invoice WHERE folio_id = ?', folio.id);
    if (!inv) throw new HttpError(404, 'invoice_not_issued', ['Invoice check-out par banta hai']);
    const prop = get('SELECT * FROM property WHERE id = ?', ctx.propertyId);
    const guest = get('SELECT * FROM guest WHERE id = ?', x.guest_id);
    const s = folioSummary(folio.id);
    return {
      number: inv.number, issuedAt: inv.issued_at, reservationCode: x.code,
      property: { name: prop.name, address: prop.address, gstin: prop.gstin, stateCode: prop.state_code },
      guest: { name: guest.name, gstin: guest.gstin, stateCode: guest.state_code },
      lines: s.lines.map(lineOut),
      subtotalPaise: inv.subtotal_paise, cgstPaise: inv.cgst_paise, sgstPaise: inv.sgst_paise, igstPaise: inv.igst_paise, totalPaise: inv.total_paise,
      paidPaise: s.paidPaise, balancePaise: s.balancePaise,
    };
  });

  // GST rules dekhna/badalna (PRD: configurable, tax advisor se validate)
  r.get('/api/v1/tax-rules', { perm: 'folio:read' }, (ctx) => ({
    results: require('../db').all('SELECT * FROM tax_rule WHERE property_id = ? ORDER BY category, min_rate_paise', ctx.propertyId)
      .map((t) => ({ id: t.id, category: t.category, minRatePaise: t.min_rate_paise, maxRatePaise: t.max_rate_paise, gstBps: t.gst_bps, sac: t.sac, note: t.note })),
  }));
  r.patch('/api/v1/tax-rules/:id', { perm: 'tax:manage' }, (ctx) => {
    const t = get('SELECT * FROM tax_rule WHERE id = ? AND property_id = ?', ctx.params.id, ctx.propertyId);
    if (!t) throw new HttpError(404, 'not_found');
    const v = validator(); const bps = v.int(ctx.body, 'gstBps', { min: 0, max: 2800 }); v.done();
    run('UPDATE tax_rule SET gst_bps = ? WHERE id = ?', bps, t.id);
    audit(ctx, 'tax_rule.changed', 'tax_rule', t.id, { gstBps: t.gst_bps }, { gstBps: bps });
    return { id: t.id, category: t.category, gstBps: bps };
  });
}
module.exports = { register };
