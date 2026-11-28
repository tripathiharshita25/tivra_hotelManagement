# TIVRA Backend (PMS)

Node.js 22.13+ chahiye. Koi npm install nahi (zero dependencies). Database: SQLite file (`data/tivra.db`).

## Chalana
    node test.js        # poora end-to-end test
    node server.js      # http://localhost:3000

Pehli baar demo data banta hai. Login: owner@tivra.demo, manager@, frontdesk@, hkmanager@, hkstaff@, maint@, accountant@, auditor@ (@tivra.demo)
Demo password (sirf local): TivraDemo#2026

## Auth
POST /api/v1/auth/login {email,password} -> {token}. Baaki calls mein header: `Authorization: Bearer <token>`

## Paisa
Sab amounts INTEGER paise mein (Rs 1 = 100 paise): `ratePaise`, `amountPaise`, `totalPaise`...

## APIs (role-based)
- Auth/Users: POST /auth/login, GET /auth/me, POST /auth/change-password, GET|POST /users, PATCH /users/:id, GET /audit-events
- Rooms: GET /room-types, POST /room-types, PATCH /room-types/:id, GET|POST /rooms, GET /rooms/availability?checkIn&checkOut
- Guests: GET|POST /guests, GET /guests/:id
- Reservations: POST|GET /reservations, GET /reservations/:id, POST /reservations/:id/{check-in|check-out|cancel|no-show}
- Folio/Billing: GET /reservations/:id/folio, POST .../folio/charges, POST .../folio/payments (Idempotency-Key), GET .../invoice, GET|PATCH /tax-rules
- Night audit: GET /night-audit/status, GET /night-audit/history, POST /night-audit/run
- Housekeeping: GET|POST /housekeeping/tasks, POST /housekeeping/tasks/:id/{assign|start|complete|approve}
- Maintenance: GET|POST /work-orders, POST /work-orders/:id/{assign|start|resolve|reopen}
- Nearby (staff): GET|POST /nearby/providers, PATCH /nearby/providers/:id, GET /service-requests, POST /service-requests/:id/status
- Nearby (guest, public, ?property=demo): GET /public/nearby/{categories|search}, POST /public/nearby/ai-search, POST /public/service-requests
- Subscription: GET /subscription/plans (public), GET /subscription, POST /subscription/{change|cancel}, POST /webhooks/payments
- Reports: GET /reports/dashboard, GET /reports/revenue?from&to
- Health: GET /health
(Sab paths ke aage /api/v1)

## Production
Env: NODE_ENV=production, JWT_SECRET (32+ chars), SEED_PASSWORD, DATA_DIR (persistent disk), CORS_ORIGIN. Dekho .env.example

## Abhi baaki
Payment gateway (Razorpay/Stripe) ka asli integration, PostgreSQL, notifications (SMS/WhatsApp/email), OTA/POS integrations,
MFA, refunds/split billing, mobile app. GST defaults sirf example hain: tax advisor se verify karein.
