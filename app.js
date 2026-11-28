'use strict';
const http = require('http');
const { Router, HttpError } = require('./http');
const { verifyToken, can } = require('./auth');
const { get } = require('./db');
const subscription = require('./modules/subscription');

function buildRouter() {
  const r = new Router();
  for (const m of ['subscription', 'users', 'rooms', 'guests', 'reservations', 'folio', 'nightaudit', 'housekeeping', 'maintenance', 'nearby', 'reports'])
    require('./modules/' + m).register(r);
  r.get('/api/v1/health', { public: true }, () => ({ ok: true, db: get('SELECT 1 AS x').x === 1 }));
  return r;
}

function readRaw(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > limit) { reject(new HttpError(413, 'too_large')); req.destroy(); } });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function createServer() {
  const router = buildRouter();
  const origins = (process.env.CORS_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);

  const send = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };

  return http.createServer(async (req, res) => {
    // Security headers + CORS (sirf allowed origins)
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const origin = req.headers.origin;
    if (origin && origins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, OPTIONS');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    try {
      const url = new URL(req.url, 'http://localhost');
      const found = url.pathname.startsWith('/api/') ? router.match(req.method, url.pathname) : null;
      if (!found) return send(res, 404, { error: 'not_found' });
      const { route, params } = found;
      const o = route.opts;

      const raw = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readRaw(req) : '';
      let body = {};
      if (!o.rawBody && raw) { try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'bad_json'); } }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'bad_json');
      const ip = process.env.TRUST_PROXY === '1' ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress : req.socket.remoteAddress;
      const ctx = { req, params, query: Object.fromEntries(url.searchParams), headers: req.headers, raw, body, ip };

      if (!o.public) {
        // 1) Login token 2) user abhi bhi active hai 3) role ko permission hai
        const h = req.headers.authorization || '';
        const payload = verifyToken(h.startsWith('Bearer ') ? h.slice(7) : '');
        const u = payload && get('SELECT * FROM app_user WHERE id = ? AND is_active = 1', payload.sub);
        if (!u) throw new HttpError(401, 'unauthorized');
        ctx.user = { id: u.id, role: u.role, name: u.name }; ctx.tenantId = u.tenant_id; ctx.propertyId = u.property_id;
        const need = [].concat(o.perm || []);
        if (need.length && !need.some((p) => can(u.role, p))) throw new HttpError(403, 'forbidden');
        // Subscription band ho to badlaav (POST/PATCH...) band; dekhna chalta hai
        if (req.method !== 'GET' && !o.allowInactive && !subscription.isActive(u.tenant_id)) throw new HttpError(402, 'subscription_inactive', ['Subscription active nahi hai. Plan renew karein.']);
      }

      const out = await route.handler(ctx);
      if (out && out.__status) return send(res, out.__status, out.body);
      return send(res, 200, out === undefined ? { ok: true } : out);
    } catch (e) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.code, ...(e.details ? { details: e.details } : {}) });
      if (/UNIQUE constraint failed/.test(String(e.message))) return send(res, 409, { error: 'conflict' });
      console.error('server_error', req.method, req.url, e);
      return send(res, 500, { error: 'server_error' });
    }
  });
}
module.exports = { createServer };
