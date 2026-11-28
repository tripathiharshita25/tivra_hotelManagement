'use strict';
const crypto = require('crypto');
const { get, run, all } = require('../db');
const { HttpError, validator } = require('../http');
const { nowISO } = require('../util');
const { audit } = require('../audit');

const sub = (tenantId) => get('SELECT * FROM subscription WHERE tenant_id = ?', tenantId);
const planOf = (tenantId) => get('SELECT p.* FROM plan p JOIN subscription s ON s.plan_id = p.id WHERE s.tenant_id = ?', tenantId);

function isActive(tenantId) { // subscription abhi chal rahi hai?
  const s = sub(tenantId);
  if (!s) return false;
  if (s.status === 'TRIALING') return Date.now() < Date.parse(s.trial_ends_at);
  if (s.status === 'ACTIVE') return Date.now() < Date.parse(s.current_period_end);
  return false;
}
const aiAllowed = (tenantId) => isActive(tenantId) && !!planOf(tenantId).ai_enabled; // AI feature gating

function info(tenantId) {
  const s = sub(tenantId), plan = planOf(tenantId);
  const rooms = get('SELECT COUNT(*) AS c FROM room WHERE tenant_id = ?', tenantId).c;
  return {
    plan: { id: plan.id, name: plan.name, priceMonthlyPaise: plan.price_monthly_paise, maxRooms: plan.max_rooms, aiEnabled: !!plan.ai_enabled },
    status: s.status, active: isActive(tenantId), trialEndsAt: s.trial_ends_at, currentPeriodEnd: s.current_period_end,
    cancelAtPeriodEnd: !!s.cancel_at_period_end, roomsUsed: rooms, roomsLimit: plan.max_rooms,
  };
}

function register(r) {
  // Plans sabko dikhte hain (pricing page). NOTE: keemat example hai, GST alag.
  r.get('/api/v1/subscription/plans', { public: true }, () => ({
    trialDays: 14, note: 'Example pricing. GST alag se lagega.',
    plans: all('SELECT * FROM plan ORDER BY price_monthly_paise').map((p) => ({ id: p.id, name: p.name, priceMonthlyPaise: p.price_monthly_paise, maxRooms: p.max_rooms, aiEnabled: !!p.ai_enabled })),
  }));
  r.get('/api/v1/subscription', { perm: 'sub:read', allowInactive: true }, (ctx) => info(ctx.tenantId));

  r.post('/api/v1/subscription/change', { perm: 'sub:manage', allowInactive: true }, (ctx) => {
    const v = validator(); const planId = v.str(ctx.body, 'planId', { max: 20 }); v.done();
    const plan = get('SELECT * FROM plan WHERE id = ?', planId);
    if (!plan) throw new HttpError(400, 'validation_failed', ['planId invalid']);
    const rooms = get('SELECT COUNT(*) AS c FROM room WHERE tenant_id = ?', ctx.tenantId).c;
    if (rooms > plan.max_rooms) throw new HttpError(409, 'too_many_rooms', [`${rooms} rooms hain, ${plan.name} mein max ${plan.max_rooms}`]);
    const before = sub(ctx.tenantId);
    // NOTE: asli payment gateway (Razorpay/Stripe) jodna baaki hai; abhi plan seedha badalta hai
    run('UPDATE subscription SET plan_id = ?, cancel_at_period_end = 0 WHERE tenant_id = ?', planId, ctx.tenantId);
    audit(ctx, 'subscription.plan_changed', 'subscription', before.id, { plan: before.plan_id }, { plan: planId });
    return info(ctx.tenantId);
  });
  r.post('/api/v1/subscription/cancel', { perm: 'sub:manage', allowInactive: true }, (ctx) => {
    run('UPDATE subscription SET cancel_at_period_end = 1 WHERE tenant_id = ?', ctx.tenantId);
    audit(ctx, 'subscription.cancel_requested', 'subscription', sub(ctx.tenantId).id, null, null);
    return info(ctx.tenantId);
  });

  // Payment gateway webhook: signature (HMAC-SHA256, raw body par) verify karke status badalta hai.
  // Body: {"id":"evt_1","event":"subscription.activated|subscription.charged|payment.failed|subscription.cancelled","tenantId":"..."}
  // NOTE: Razorpay/Stripe ke event names/fields mapping aapko apne gateway ke hisaab se badalni hogi.
  r.post('/api/v1/webhooks/payments', { public: true, rawBody: true }, (ctx) => {
    const secret = process.env.WEBHOOK_SECRET;
    if (!secret) throw new HttpError(503, 'webhook_not_configured');
    const sig = String(ctx.headers['x-signature'] || '');
    const good = crypto.createHmac('sha256', secret).update(ctx.raw).digest('hex');
    if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) throw new HttpError(401, 'invalid_signature');
    let evt; try { evt = JSON.parse(ctx.raw); } catch { throw new HttpError(400, 'bad_json'); }
    if (!evt.id || !evt.tenantId || !sub(evt.tenantId)) throw new HttpError(400, 'validation_failed', ['id/tenantId invalid']);
    if (get('SELECT 1 FROM webhook_event WHERE id = ?', evt.id)) return { ok: true, duplicate: true }; // same event dobara = ignore
    run('INSERT INTO webhook_event VALUES (?, ?)', evt.id, nowISO());
    const periodEnd = new Date(Date.now() + 30 * 86400000).toISOString();
    if (evt.event === 'subscription.activated' || evt.event === 'subscription.charged')
      run("UPDATE subscription SET status = 'ACTIVE', current_period_end = ? WHERE tenant_id = ?", periodEnd, evt.tenantId);
    else if (evt.event === 'payment.failed') run("UPDATE subscription SET status = 'PAST_DUE' WHERE tenant_id = ?", evt.tenantId);
    else if (evt.event === 'subscription.cancelled') run("UPDATE subscription SET status = 'CANCELLED' WHERE tenant_id = ?", evt.tenantId);
    return { ok: true };
  });
}
module.exports = { register, isActive, aiAllowed, planOf, info };
