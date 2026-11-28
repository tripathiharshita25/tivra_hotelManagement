'use strict';
const crypto = require('crypto');

// ---------- Password hashing (scrypt: slow + safe; plain password kabhi store nahi hota) ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function verifyPassword(pw, stored) {
  const [saltHex, hashHex] = String(stored).split(':');
  if (!saltHex || !hashHex) return false;
  const h = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64);
  const want = Buffer.from(hashHex, 'hex');
  return h.length === want.length && crypto.timingSafeEqual(h, want); // timing attack se bachav
}
// Password policy (PRD: strong password): min 10 chars, letter + number
function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length < 10) return 'password kam se kam 10 characters ka ho';
  if (!/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) return 'password mein letter aur number dono ho';
  return null;
}

// ---------- Token (JWT HS256, 12 ghante) ----------
const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me-dev-secret-change-me';
if (process.env.NODE_ENV === 'production' && (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32))
  throw new Error('Production mein JWT_SECRET (32+ chars) set karna zaroori hai');
const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
const sign = (data) => crypto.createHmac('sha256', SECRET).update(data).digest('base64url');

function signToken(payload, ttlSec = 12 * 3600) {
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSec });
  return `${head}.${body}.${sign(head + '.' + body)}`;
}
function verifyToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const good = sign(parts[0] + '.' + parts[1]);
  const a = Buffer.from(parts[2]), b = Buffer.from(good);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString()); return p.exp > Date.now() / 1000 ? p : null; }
  catch { return null; }
}

// ---------- Roles & permissions (PRD section 3) ----------
// '*' = sab, '!x' = x ko chhodkar
const ROLE_PERMS = {
  OWNER: ['*'],
  MANAGER: ['*', '!user:manage', '!sub:manage'],
  FRONT_DESK: ['room:read', 'guest:read', 'guest:write', 'res:read', 'res:write', 'res:checkin', 'res:checkout', 'folio:read', 'folio:post', 'payment:write', 'invoice:read', 'nearby:manage', 'wo:read', 'wo:write', 'hk:read'],
  HOUSEKEEPING_MANAGER: ['room:read', 'hk:read', 'hk:write', 'hk:approve', 'wo:read', 'wo:write'],
  HOUSEKEEPING_STAFF: ['hk:own'],       // sirf apne assigned tasks
  MAINTENANCE_STAFF: ['wo:own'],        // sirf apne assigned work orders
  ACCOUNTANT: ['res:read', 'guest:read', 'folio:read', 'invoice:read', 'report:read'],
  AUDITOR: ['room:read', 'guest:read', 'res:read', 'folio:read', 'invoice:read', 'report:read', 'wo:read', 'hk:read', 'auditlog:read'], // read-only
};
function can(role, perm) {
  const list = ROLE_PERMS[role] || [];
  if (list.includes('!' + perm)) return false;
  return list.includes('*') || list.includes(perm);
}
const ROLES = Object.keys(ROLE_PERMS);

module.exports = { hashPassword, verifyPassword, passwordProblem, signToken, verifyToken, can, ROLES };
