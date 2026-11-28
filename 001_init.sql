-- TIVRA PMS schema. Paisa hamesha INTEGER paise mein (Rs 1 = 100 paise) taaki rounding ki galti na ho.
-- Har table mein tenant_id + property_id = tenant isolation (PRD).

CREATE TABLE tenant (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);

CREATE TABLE property (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenant(id),
  slug TEXT NOT NULL UNIQUE,              -- public URL/QR ke liye chhota naam
  name TEXT NOT NULL, address TEXT,
  state_code TEXT,                        -- GST state code (jaise '07' = Delhi) -> CGST/SGST vs IGST decide karta hai
  gstin TEXT, lat REAL, lng REAL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  business_date TEXT NOT NULL,            -- property ki "hotel date" (night audit se aage badhti hai)
  invoice_prefix TEXT NOT NULL DEFAULT 'INV',
  created_at TEXT NOT NULL
);

CREATE TABLE plan (id TEXT PRIMARY KEY, name TEXT NOT NULL, price_monthly_paise INTEGER NOT NULL, max_rooms INTEGER NOT NULL, ai_enabled INTEGER NOT NULL DEFAULT 0);
CREATE TABLE subscription (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL UNIQUE REFERENCES tenant(id), plan_id TEXT NOT NULL REFERENCES plan(id),
  status TEXT NOT NULL CHECK (status IN ('TRIALING','ACTIVE','PAST_DUE','CANCELLED')),
  trial_ends_at TEXT, current_period_end TEXT, cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
  provider TEXT, provider_subscription_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE webhook_event (id TEXT PRIMARY KEY, received_at TEXT NOT NULL); -- same webhook dobara aaye to ignore

CREATE TABLE app_user (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenant(id), property_id TEXT NOT NULL REFERENCES property(id),
  email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('OWNER','MANAGER','FRONT_DESK','HOUSEKEEPING_MANAGER','HOUSEKEEPING_STAFF','MAINTENANCE_STAFF','ACCOUNTANT','AUDITOR')),
  is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
);

CREATE TABLE audit_event (   -- kisne, kab, kya badla (PRD: critical changes ka audit)
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, property_id TEXT, actor_user_id TEXT,
  action TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT, before_json TEXT, after_json TEXT, created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_entity ON audit_event (tenant_id, entity, entity_id);

CREATE TABLE room_type (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, property_id TEXT NOT NULL REFERENCES property(id),
  name TEXT NOT NULL, base_rate_paise INTEGER NOT NULL, max_occupancy INTEGER NOT NULL DEFAULT 2, UNIQUE (property_id, name)
);
CREATE TABLE room (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, property_id TEXT NOT NULL REFERENCES property(id),
  room_type_id TEXT NOT NULL REFERENCES room_type(id), number TEXT NOT NULL, floor INTEGER NOT NULL,
  housekeeping_status TEXT NOT NULL DEFAULT 'CLEAN' CHECK (housekeeping_status IN ('CLEAN','DIRTY','MAINTENANCE')),
  UNIQUE (property_id, number)
);

CREATE TABLE guest (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, property_id TEXT NOT NULL,
  name TEXT NOT NULL, phone TEXT, email TEXT, state_code TEXT, gstin TEXT, created_at TEXT NOT NULL
);
CREATE INDEX idx_guest_search ON guest (tenant_id, property_id, name);

CREATE TABLE reservation (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, property_id TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE, room_id TEXT NOT NULL REFERENCES room(id), guest_id TEXT NOT NULL REFERENCES guest(id),
  check_in TEXT NOT NULL, check_out TEXT NOT NULL, adults INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT','CANCELLED','NO_SHOW')),
  rate_paise INTEGER NOT NULL,             -- per night rate (tax se pehle)
  source TEXT NOT NULL DEFAULT 'DIRECT', notes TEXT, cancel_reason TEXT, created_at TEXT NOT NULL,
  CHECK (check_out > check_in)
);
CREATE INDEX idx_res_room_dates ON reservation (room_id, check_in, check_out);
CREATE INDEX idx_res_prop_status ON reservation (tenant_id, property_id, status);

CREATE TABLE tax_rule (      -- GST configurable hai (PRD): category + rate slab
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, property_id TEXT NOT NULL,
  category TEXT NOT NULL, min_rate_paise INTEGER NOT NULL DEFAULT 0, max_rate_paise INTEGER, -- room tariff slab (NULL = no upper limit)
  gst_bps INTEGER NOT NULL,   -- basis points: 500 = 5%, 1800 = 18%
  sac TEXT, note TEXT
);

CREATE TABLE folio (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, property_id TEXT NOT NULL,
  reservation_id TEXT NOT NULL UNIQUE REFERENCES reservation(id),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')), created_at TEXT NOT NULL
);
CREATE TABLE folio_line (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, property_id TEXT NOT NULL, folio_id TEXT NOT NULL REFERENCES folio(id),
  business_date TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('ROOM','FOOD','LAUNDRY','MINIBAR','TRANSPORT','NEARBY','OTHER')),
  description TEXT NOT NULL, amount_paise INTEGER NOT NULL, gst_bps INTEGER NOT NULL, tax_paise INTEGER NOT NULL, total_paise INTEGER NOT NULL,
  source_ref TEXT, created_by TEXT, created_at TEXT NOT NULL
);
-- Duplicate posting rokna: same source_ref (jaise 'ROOM:2026-11-26') dobara post nahi hoga
CREATE UNIQUE INDEX uq_folio_source ON folio_line (folio_id, source_ref) WHERE source_ref IS NOT NULL;

CREATE TABLE payment (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, property_id TEXT NOT NULL, folio_id TEXT NOT NULL REFERENCES folio(id),
  method TEXT NOT NULL CHECK (method IN ('CASH','UPI','CARD','BANK')), amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  reference TEXT, idempotency_key TEXT, created_by TEXT, created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX uq_payment_idem ON payment (property_id, idempotency_key) WHERE idempotency_key IS NOT NULL; -- duplicate payment capture roka

CREATE TABLE invoice (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, property_id TEXT NOT NULL, folio_id TEXT NOT NULL UNIQUE REFERENCES folio(id),
  number TEXT NOT NULL, fy TEXT NOT NULL, seq INTEGER NOT NULL,
  subtotal_paise INTEGER NOT NULL, cgst_paise INTEGER NOT NULL, sgst_paise INTEGER NOT NULL, igst_paise INTEGER NOT NULL, total_paise INTEGER NOT NULL,
  issued_at TEXT NOT NULL, UNIQUE (property_id, fy, seq)   -- invoice number sequence mein gap/duplicate nahi
);

CREATE TABLE night_audit (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, property_id TEXT NOT NULL, business_date TEXT NOT NULL,
  run_by TEXT, rooms_charged INTEGER NOT NULL, posted_paise INTEGER NOT NULL, no_shows INTEGER NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (property_id, business_date)
);

CREATE TABLE hk_task (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, property_id TEXT NOT NULL, room_id TEXT NOT NULL REFERENCES room(id),
  type TEXT NOT NULL DEFAULT 'CLEANING', status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','ASSIGNED','IN_PROGRESS','CLEANED','APPROVED')),
  assigned_to TEXT REFERENCES app_user(id), notes TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE work_order (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, property_id TEXT NOT NULL, room_id TEXT REFERENCES room(id),
  title TEXT NOT NULL, description TEXT, priority TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('LOW','MEDIUM','HIGH','URGENT')),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','ASSIGNED','IN_PROGRESS','RESOLVED','REOPENED')),
  assigned_to TEXT REFERENCES app_user(id), blocks_room INTEGER NOT NULL DEFAULT 0, resolution TEXT,
  created_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE nearby_provider (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, property_id TEXT NOT NULL,
  name TEXT NOT NULL, category TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL,
  avg_price_paise INTEGER, rating REAL, open_from INTEGER, open_to INTEGER, delivers INTEGER NOT NULL DEFAULT 0, phone TEXT,
  is_active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE service_request (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, property_id TEXT NOT NULL, provider_id TEXT NOT NULL REFERENCES nearby_provider(id),
  reservation_id TEXT REFERENCES reservation(id), guest_name TEXT NOT NULL, room_number TEXT NOT NULL, note TEXT,
  est_amount_paise INTEGER NOT NULL DEFAULT 0, post_to_folio INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','CONFIRMED','FULFILLED','CANCELLED')),
  idempotency_key TEXT, created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX uq_sr_idem ON service_request (property_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
