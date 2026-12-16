# FleetFlow – Backend API

Node.js (20.12+) · Express 5 · PostgreSQL · plain SQL through `pg`

## Setup

1. Open `.env` and replace `CHANGE_ME` with your PostgreSQL password (write `@` as `%40`, `#` as `%23`).
2. Run:

```bash
npm install
npm run db:setup     # creates the database, tables and demo data
npm run dev          # http://localhost:4000/api
```

Sign in with `anita@fleetflow.in` and the `SEED_PASSWORD` from `.env`. The other demo users (`rohit@`, `priya@`, `sanjay@`) share it.

For a real install, skip the demo data:

```bash
npm run db:create && npm run db:migrate
npm run create-admin -- "Full Name" you@company.com
```

| Command | What it does |
|---|---|
| `npm run dev` / `npm start` | Run the API (with / without auto-restart) |
| `npm run db:migrate` | Apply new files from `db/migrations` |
| `npm run db:seed` | Load demo data, only into an empty database |
| `npm test` | Integration tests. Create a database ending in `_test` and set `TEST_DATABASE_URL`; it is **wiped** on each run |

## Structure

```
db/migrations/   001 tables and views, 002 default roles and settings
scripts/         create-db, migrate, seed, create-admin
src/
  server.js      starts the API and the background checks
  app.js         middleware and the list of endpoints
  jobs.js        every 5 min: late trips, expiring papers, due services
  db.js          connection pool, transactions, insert/update helpers
  middleware/    sign-in and role permissions
  lib/           crud (shared endpoints), validation, trip and maintenance rules, mail
  routes/        one file per area
```

## How the API behaves

- **Sign-in:** `POST /api/auth/login` sets an httpOnly cookie and also returns a `token`. Use `credentials: "include"` from the browser, or `Authorization: Bearer <token>`.
- **Lists** return `{ data, total, page, limit }` and accept `?search=`, `?page=`, `?limit=` (max 500), `?sort=name` or `?sort=-name`, `?from=&to=` and filters such as `?status=Active,Idle`.
- **Field names** match `src/lib/types.ts` in the admin panel. Form data can be sent as it is: `""`, `"12"` and `"on"`/`"off"` are understood.
- **PUT and PATCH** change only the fields you send. An empty string clears an optional field.
- **Errors** are `{ error, fields? }`: 400 bad input, 401 not signed in, 403 no permission, 404 not found, 409 not allowed right now.

## Endpoints (all under `/api`)

`vehicles`, `drivers`, `routes`, `trips`, `dispatch`, `fuel`, `maintenance`, `expenses`, `users` and `roles` have the usual
`GET /`, `GET /:id`, `POST /`, `PUT /:id`, `DELETE /:id`. The rest:

| Endpoint | Purpose |
|---|---|
| `POST /auth/login`, `/auth/logout`, `/auth/forgot-password`, `/auth/reset-password` | `{email, password, remember}`, –, `{email}`, `{token, password}` |
| `GET PUT /auth/me`, `PUT /auth/me/password` | Own profile; `{current, next}` |
| `GET DELETE /auth/sessions`, `DELETE /auth/sessions/:id` | Signed-in devices; delete all others; delete one |
| `GET /dashboard` | Everything on the dashboard page |
| `PATCH /trips/:id/status` | `In Transit`, `Delayed`, `Delivered`, `Cancelled` |
| `PATCH /dispatch/:id/status` | `Assigned`, `Dispatched` (also starts the trip), `Completed` |
| `PATCH /maintenance/:id/status` | `In Progress`, `Completed`, with optional `cost` and `odometerKm` |
| `GET /tracking/live`, `GET /tracking/trips/:id/path` | Latest positions; path of one trip |
| `POST /tracking/positions` | `{vehicleId, lat, lng, speedKmh, heading, progress}` from a GPS device or app |
| `GET POST /invoices`, `GET PUT DELETE /invoices/:id` | Only drafts can change. Add `send: true` when creating for "Save & Send" |
| `POST /invoices/:id/send` | Send, or send again |
| `GET POST /payments`, `GET /payments/:id` | `{invoiceId, amount, method, reference, date, status}` |
| `PATCH /payments/:id/status` | Received `Completed`, refund `Refunded`, retry `Pending`, `Failed` |
| `GET /reports/overview`, `/vehicles`, `/drivers`, `/trips`, `/financial` | `?period=30d`, `3m`, `6m`, `12m` or `?from=&to=` |
| `GET /notifications`, `POST /notifications/read-all`, `PATCH /notifications/:id/read`, `DELETE /notifications/:id` | Read and deleted state is per user |
| `POST /users/:id/invite` | Send the invitation again |
| `GET PUT /settings/company`, `GET PUT /settings/general` | |
| `POST /documents` | Multipart: `file`, `entityType` (`vehicles`, `drivers`, `expenses`, `fuel_records`, `users`, `company` …), `entityId`, `kind`. PDF, PNG, JPG or WEBP up to 10 MB |
| `GET /documents?entityType=&entityId=`, `GET /documents/:id/file`, `DELETE /documents/:id` | |

## Business rules

- A vehicle or driver cannot be booked on two overlapping trips, over capacity, suspended, in maintenance, or with a licence that runs out first.
- Starting, delivering or cancelling a trip updates the driver and the dispatch.
- Invoice status and `paid` come from payments. They are never typed in.
- **Revenue** is the freight of trips that have started. **Expenses** are fuel, completed maintenance and *approved* expenses.
- Nobody can give a user more permissions than they have themselves. Only a Super Admin can change roles.

## Not built yet

- Two-factor sign-in. The "Require 2FA" switches are ignored.
- SMS alerts and the daily email digest. The settings are saved but nothing is sent.
- The Timezone setting is saved only for display. The server uses `APP_TIMEZONE` from `.env`.

## Going live

Set `NODE_ENV=production` (cookies then need HTTPS), `FRONTEND_URL`, `SMTP_URL`, and `TRUST_PROXY=1` if behind one proxy.
Serve the API and the admin panel from the same site (for example `api.company.com` and `admin.company.com`), otherwise the browser will not send the sign-in cookie.
Back up both the database and the `uploads` folder.
