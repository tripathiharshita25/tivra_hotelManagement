'use strict';
const { get, run, tx, migrate } = require('./db');
const { uuid, nowISO, todayIST } = require('./util');
const { hashPassword, passwordProblem } = require('./auth');

const PLANS = [
  ['STARTER', 'Starter', 99900, 20, 0], ['GROWTH', 'Growth', 299900, 60, 1], ['PRO', 'Pro', 799900, 500, 1], // EXAMPLE keemat (paise)
];
function ensurePlans() { for (const p of PLANS) run('INSERT OR IGNORE INTO plan (id, name, price_monthly_paise, max_rooms, ai_enabled) VALUES (?,?,?,?,?)', ...p); }

// GST ke DEFAULT example rules. YE ILLUSTRATIVE HAIN: apne tax advisor/CA se verify karke /api/v1/tax-rules se badlein.
function defaultTaxRules(tenantId, propertyId) {
  const rules = [
    ['ROOM', 0, 750000, 500, '996311', 'Room tariff <= Rs 7,500/night (verify with tax advisor)'],
    ['ROOM', 750001, null, 1800, '996311', 'Room tariff > Rs 7,500/night (verify with tax advisor)'],
    ['FOOD', 0, null, 500, '996331', 'Restaurant service (verify)'],
    ['LAUNDRY', 0, null, 1800, '999712', 'Laundry (verify)'],
    ['MINIBAR', 0, null, 1800, null, 'Minibar (verify)'],
    ['TRANSPORT', 0, null, 1800, null, 'Transport (verify)'],
    ['NEARBY', 0, null, 0, null, 'Third-party service pass-through (verify)'],
    ['OTHER', 0, null, 1800, null, 'Other (verify)'],
  ];
  for (const [category, min, max, bps, sac, note] of rules)
    run('INSERT INTO tax_rule (id, tenant_id, property_id, category, min_rate_paise, max_rate_paise, gst_bps, sac, note) VALUES (?,?,?,?,?,?,?,?,?)', uuid(), tenantId, propertyId, category, min, max, bps, sac, note);
}

// Naya hotel-company (tenant) + property + owner + 14 din trial
function createTenant({ tenantName, slug, propertyName, stateCode = '07', lat = 28.6315, lng = 77.2167, ownerEmail, ownerName = 'Owner', password }) {
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  ensurePlans();
  return tx(() => {
    const tenantId = uuid(), propertyId = uuid(), ownerId = uuid();
    run('INSERT INTO tenant (id, name, created_at) VALUES (?,?,?)', tenantId, tenantName, nowISO());
    run('INSERT INTO property (id, tenant_id, slug, name, state_code, lat, lng, business_date, invoice_prefix, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      propertyId, tenantId, slug, propertyName, stateCode, lat, lng, todayIST(), 'TH', nowISO());
    run("INSERT INTO subscription (id, tenant_id, plan_id, status, trial_ends_at, current_period_end, created_at) VALUES (?,?,'GROWTH','TRIALING',?,?,?)",
      uuid(), tenantId, new Date(Date.now() + 14 * 86400000).toISOString(), new Date(Date.now() + 30 * 86400000).toISOString(), nowISO());
    run("INSERT INTO app_user (id, tenant_id, property_id, email, name, password_hash, role, is_active, created_at) VALUES (?,?,?,?,?,?, 'OWNER', 1, ?)",
      ownerId, tenantId, propertyId, ownerEmail.toLowerCase(), ownerName, hashPassword(password), nowISO());
    defaultTaxRules(tenantId, propertyId);
    return { tenantId, propertyId, ownerId };
  });
}

const PROVIDERS = [
  ['City Care Pharmacy', 'pharmacy', 28.6325, 77.2180, 150, 4.4, 0, 24, 1], ['Health Plus Chemist', 'pharmacy', 28.6360, 77.2230, 120, 4.1, 8, 22, 1],
  ['Sunrise Multispeciality Hospital', 'hospital', 28.6400, 77.2100, 800, 4.5, 0, 24, 0], ['Neighbourhood Clinic', 'hospital', 28.6330, 77.2190, 400, 4.0, 9, 21, 0],
  ['QuickCash ATM Point', 'atm', 28.6310, 77.2160, 0, 4.2, 0, 24, 0], ['Daily Needs Mart', 'grocery', 28.6322, 77.2175, 200, 4.3, 7, 23, 1],
  ['Spice Route Kitchen', 'restaurant', 28.6340, 77.2200, 450, 4.6, 11, 23, 1], ['Budget Bites Dhaba', 'restaurant', 28.6370, 77.2250, 220, 4.0, 10, 24, 1],
  ['SafeRide Cabs', 'taxi', 28.6300, 77.2150, 300, 4.3, 0, 24, 1], ['FreshPress Laundry', 'laundry', 28.6335, 77.2185, 250, 4.2, 8, 20, 1],
  ['Glow Unisex Salon', 'salon', 28.6350, 77.2210, 700, 4.5, 10, 21, 0], ['FixIt Mobile Care', 'repair', 28.6345, 77.2195, 500, 4.1, 10, 20, 0],
  ['Heritage Walk Tours', 'sightseeing', 28.6280, 77.2200, 1200, 4.7, 7, 19, 0],
]; // sab naam NAKLI demo hain

function seedDemo(password) {
  const ids = createTenant({ tenantName: 'Demo Hotels Pvt Ltd', slug: 'demo', propertyName: 'TIVRA Demo Hotel', ownerEmail: 'owner@tivra.demo', ownerName: 'Demo Owner', password });
  tx(() => {
    const users = [['manager', 'MANAGER'], ['frontdesk', 'FRONT_DESK'], ['hkmanager', 'HOUSEKEEPING_MANAGER'], ['hkstaff', 'HOUSEKEEPING_STAFF'], ['maint', 'MAINTENANCE_STAFF'], ['accountant', 'ACCOUNTANT'], ['auditor', 'AUDITOR']];
    for (const [n, role] of users)
      run('INSERT INTO app_user (id, tenant_id, property_id, email, name, password_hash, role, is_active, created_at) VALUES (?,?,?,?,?,?,?,1,?)',
        uuid(), ids.tenantId, ids.propertyId, `${n}@tivra.demo`, n, hashPassword(password), role, nowISO());
    const types = { Standard: [250000, 2, 1], Deluxe: [350000, 3, 2], Suite: [550000, 4, 3] };
    for (const [name, [rate, occ, floor]] of Object.entries(types)) {
      const tid = uuid();
      run('INSERT INTO room_type (id, tenant_id, property_id, name, base_rate_paise, max_occupancy) VALUES (?,?,?,?,?,?)', tid, ids.tenantId, ids.propertyId, name, rate, occ);
      for (let i = 1; i <= 8; i++) run('INSERT INTO room (id, tenant_id, property_id, room_type_id, number, floor) VALUES (?,?,?,?,?,?)', uuid(), ids.tenantId, ids.propertyId, tid, `${floor}0${i}`, floor);
    }
    for (const [name, cat, lat, lng, price, rating, from, to, del] of PROVIDERS)
      run('INSERT INTO nearby_provider (id, tenant_id, property_id, name, category, lat, lng, avg_price_paise, rating, open_from, open_to, delivers, phone, is_active) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1)',
        uuid(), ids.tenantId, ids.propertyId, name, cat, lat, lng, price * 100, rating, from, to, del, '');
  });
  return ids;
}

function seedIfEmpty() {
  if (get('SELECT COUNT(*) AS c FROM tenant').c > 0) return false;
  const prod = process.env.NODE_ENV === 'production';
  const password = process.env.SEED_PASSWORD || (prod ? null : 'TivraDemo#2026');
  if (!password) { console.warn('DB khali hai par SEED_PASSWORD set nahi: demo data nahi banaya. SEED_PASSWORD dekar "npm run seed" chalayein.'); return false; }
  seedDemo(password);
  console.log('Demo data ban gaya. Login: owner@tivra.demo (aur manager/frontdesk/hkmanager/hkstaff/maint/accountant/auditor @tivra.demo)', prod ? '' : `password: ${password}`);
  return true;
}

if (require.main === module) { migrate(); console.log(seedIfEmpty() ? 'seed done' : 'seed skipped (data pehle se hai)'); }
module.exports = { createTenant, seedDemo, seedIfEmpty, ensurePlans };
