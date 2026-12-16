-- IDs look like VH-1001, TR-5001 … (same format as the admin panel).
CREATE SEQUENCE role_seq START 1;
CREATE SEQUENCE user_seq START 1;
CREATE SEQUENCE vehicle_seq START 1001;
CREATE SEQUENCE driver_seq START 201;
CREATE SEQUENCE route_seq START 301;
CREATE SEQUENCE trip_seq START 5001;
CREATE SEQUENCE dispatch_seq START 801;
CREATE SEQUENCE fuel_seq START 9001;
CREATE SEQUENCE maintenance_seq START 601;
CREATE SEQUENCE expense_seq START 701;
CREATE SEQUENCE invoice_seq START 1;
CREATE SEQUENCE payment_seq START 4401;
CREATE SEQUENCE notification_seq START 1;

-- ───────────── Users & access ─────────────
CREATE TABLE roles (
  id          text PRIMARY KEY DEFAULT 'RL-' || nextval('role_seq'),
  name        text NOT NULL UNIQUE,
  description text NOT NULL DEFAULT '',
  permissions jsonb NOT NULL DEFAULT '{}',      -- {"Vehicles": ["view","create"], …}
  is_system   boolean NOT NULL DEFAULT false,   -- Super Admin: always full access
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id            text PRIMARY KEY DEFAULT 'US-' || nextval('user_seq'),
  name          text NOT NULL,
  email         text NOT NULL,
  phone         text,
  designation   text,
  role_id       text NOT NULL REFERENCES roles(id),
  status        text NOT NULL DEFAULT 'Active' CHECK (status IN ('Active','Inactive')),
  password_hash text,                            -- null until the invite is accepted
  must_reset    boolean NOT NULL DEFAULT false,
  last_login    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE,             -- sha256; the raw token is never stored
  user_agent   text,
  ip           text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

CREATE TABLE password_tokens (
  token_hash text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

-- ───────────── Fleet ─────────────
CREATE TABLE drivers (
  id               text PRIMARY KEY DEFAULT 'DR-' || nextval('driver_seq'),
  name             text NOT NULL,
  phone            text NOT NULL,
  email            text,
  address          text,
  joined_on        date DEFAULT current_date,
  license_no       text NOT NULL UNIQUE,
  license_expiry   date NOT NULL,
  license_type     text NOT NULL DEFAULT 'HMV' CHECK (license_type IN ('LMV','HMV','HGMV','HPMV')),
  experience_years integer NOT NULL DEFAULT 0 CHECK (experience_years >= 0),
  status           text NOT NULL DEFAULT 'Available' CHECK (status IN ('Available','On Trip','Off Duty','Suspended')),
  rating           numeric(2,1) NOT NULL DEFAULT 0 CHECK (rating BETWEEN 0 AND 5),
  prior_trips      integer NOT NULL DEFAULT 0 CHECK (prior_trips >= 0), -- trips done before this system
  emergency_name   text,
  emergency_phone  text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vehicles (
  id               text PRIMARY KEY DEFAULT 'VH-' || nextval('vehicle_seq'),
  registration     text NOT NULL UNIQUE,
  make             text NOT NULL,
  model            text NOT NULL,
  year             integer NOT NULL CHECK (year BETWEEN 1990 AND 2100),
  type             text NOT NULL,
  capacity_tons    numeric(8,2) NOT NULL CHECK (capacity_tons > 0),
  fuel_type        text NOT NULL CHECK (fuel_type IN ('Diesel','Petrol','CNG','Electric')),
  status           text NOT NULL DEFAULT 'Active' CHECK (status IN ('Active','In Maintenance','Idle','Inactive')),
  odometer_km      numeric(10,1) NOT NULL DEFAULT 0 CHECK (odometer_km >= 0),
  driver_id        text UNIQUE REFERENCES drivers(id) ON DELETE SET NULL, -- one driver ↔ one vehicle
  insurance_expiry date NOT NULL,
  fitness_expiry   date,
  vin              text UNIQUE,
  notes            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- ───────────── Operations ─────────────
CREATE TABLE routes (
  id          text PRIMARY KEY DEFAULT 'RT-' || nextval('route_seq'),
  name        text NOT NULL,
  origin      text NOT NULL,
  destination text NOT NULL,
  distance_km numeric(8,1) NOT NULL CHECK (distance_km > 0),
  est_hours   numeric(6,2) NOT NULL CHECK (est_hours > 0),
  stops       text[] NOT NULL DEFAULT '{}',
  toll_cost   numeric(12,2) NOT NULL DEFAULT 0 CHECK (toll_cost >= 0),
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE trips (
  id           text PRIMARY KEY DEFAULT 'TR-' || nextval('trip_seq'),
  route_id     text NOT NULL REFERENCES routes(id),
  vehicle_id   text NOT NULL REFERENCES vehicles(id),
  driver_id    text NOT NULL REFERENCES drivers(id),
  customer     text NOT NULL,
  contact      text,
  cargo        text NOT NULL,
  weight_tons  numeric(8,2) NOT NULL CHECK (weight_tons > 0),
  eway_bill    text,
  start_at     timestamptz NOT NULL,
  end_at       timestamptz NOT NULL,             -- expected delivery
  delivered_at timestamptz,
  status       text NOT NULL DEFAULT 'Scheduled' CHECK (status IN ('Scheduled','In Transit','Delivered','Delayed','Cancelled')),
  freight      numeric(12,2) NOT NULL CHECK (freight >= 0),
  progress     integer NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (end_at >= start_at)
);
CREATE INDEX trips_vehicle_idx ON trips (vehicle_id);
CREATE INDEX trips_driver_idx ON trips (driver_id);
CREATE INDEX trips_route_idx ON trips (route_id);
CREATE INDEX trips_start_idx ON trips (start_at);

CREATE TABLE dispatches (
  id           text PRIMARY KEY DEFAULT 'DS-' || nextval('dispatch_seq'),
  trip_id      text REFERENCES trips(id) ON DELETE CASCADE,
  vehicle_id   text REFERENCES vehicles(id),
  driver_id    text REFERENCES drivers(id),
  scheduled_at timestamptz NOT NULL,
  priority     text NOT NULL DEFAULT 'Normal' CHECK (priority IN ('Low','Normal','High','Urgent')),
  status       text NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending','Assigned','Dispatched','Completed')),
  dock         text,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (status = 'Pending' OR (vehicle_id IS NOT NULL AND driver_id IS NOT NULL))
);
CREATE UNIQUE INDEX dispatches_trip_key ON dispatches (trip_id);  -- one dispatch per trip

CREATE TABLE vehicle_positions (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  vehicle_id  text NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
  trip_id     text REFERENCES trips(id) ON DELETE SET NULL,
  lat         double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng         double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  speed_kmh   numeric(5,1),
  heading     numeric(5,1),
  recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX vehicle_positions_latest_idx ON vehicle_positions (vehicle_id, recorded_at DESC);

CREATE TABLE fuel_records (
  id              text PRIMARY KEY DEFAULT 'FL-' || nextval('fuel_seq'),
  vehicle_id      text NOT NULL REFERENCES vehicles(id),
  driver_id       text NOT NULL REFERENCES drivers(id),
  date            date NOT NULL,
  liters          numeric(10,2) NOT NULL CHECK (liters > 0),
  price_per_liter numeric(8,2) NOT NULL CHECK (price_per_liter > 0),
  odometer_km     numeric(10,1) NOT NULL CHECK (odometer_km >= 0),
  station         text NOT NULL,
  payment_mode    text NOT NULL CHECK (payment_mode IN ('Fuel Card','UPI','Cash','Credit')),
  bill_no         text,
  notes           text,
  amount          numeric(12,2) GENERATED ALWAYS AS (round(liters * price_per_liter, 2)) STORED,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX fuel_vehicle_idx ON fuel_records (vehicle_id, date);

CREATE TABLE maintenance (
  id             text PRIMARY KEY DEFAULT 'MN-' || nextval('maintenance_seq'),
  vehicle_id     text NOT NULL REFERENCES vehicles(id),
  type           text NOT NULL,
  description    text NOT NULL,
  scheduled_date date NOT NULL,
  completed_date date,
  vendor         text NOT NULL,
  vendor_phone   text,
  cost           numeric(12,2) NOT NULL DEFAULT 0 CHECK (cost >= 0),
  priority       text NOT NULL DEFAULT 'Normal' CHECK (priority IN ('Low','Normal','High','Urgent')),
  status         text NOT NULL DEFAULT 'Scheduled' CHECK (status IN ('Scheduled','In Progress','Completed')), -- Overdue is derived
  odometer_km    numeric(10,1),
  repeat         text NOT NULL DEFAULT 'None' CHECK (repeat IN ('None','Every 5,000 km','Every 10,000 km','Monthly','Quarterly','Yearly')),
  repeat_done    boolean NOT NULL DEFAULT false,  -- the follow-up service has been created
  remind_days    integer NOT NULL DEFAULT 3 CHECK (remind_days >= 0),
  block_vehicle  boolean NOT NULL DEFAULT true,
  blocked        boolean NOT NULL DEFAULT false,  -- this job has taken the vehicle off the road
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX maintenance_vehicle_idx ON maintenance (vehicle_id);

-- ───────────── Finance ─────────────
CREATE TABLE expenses (
  id          text PRIMARY KEY DEFAULT 'EX-' || nextval('expense_seq'),
  category    text NOT NULL,
  description text NOT NULL,
  amount      numeric(12,2) NOT NULL CHECK (amount > 0),
  date        date NOT NULL,
  vehicle_id  text REFERENCES vehicles(id),
  trip_id     text REFERENCES trips(id),
  paid_by     text NOT NULL,
  status      text NOT NULL DEFAULT 'Pending' CHECK (status IN ('Approved','Pending','Rejected')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX expenses_trip_idx ON expenses (trip_id);
CREATE INDEX expenses_vehicle_idx ON expenses (vehicle_id);

CREATE TABLE invoices (
  id             text PRIMARY KEY,               -- prefix comes from Settings › General
  customer       text NOT NULL,
  customer_email text NOT NULL,
  gstin          text,
  trip_id        text REFERENCES trips(id),
  issue_date     date NOT NULL,
  due_date       date NOT NULL,
  tax_pct        numeric(5,2) NOT NULL DEFAULT 0 CHECK (tax_pct BETWEEN 0 AND 100),
  discount       numeric(12,2) NOT NULL DEFAULT 0 CHECK (discount >= 0),
  notes          text,
  terms          text,
  sent_at        timestamptz,                    -- null = Draft
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (due_date >= issue_date)
);
CREATE INDEX invoices_trip_idx ON invoices (trip_id);

CREATE TABLE invoice_items (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_id  text NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  position    integer NOT NULL,
  description text NOT NULL,
  qty         numeric(10,2) NOT NULL CHECK (qty > 0),
  rate        numeric(12,2) NOT NULL CHECK (rate >= 0)
);
CREATE INDEX invoice_items_invoice_idx ON invoice_items (invoice_id);

CREATE TABLE payments (
  id         text PRIMARY KEY DEFAULT 'PAY-' || nextval('payment_seq'),
  invoice_id text NOT NULL REFERENCES invoices(id),
  amount     numeric(12,2) NOT NULL CHECK (amount > 0),
  date       date NOT NULL DEFAULT current_date,
  method     text NOT NULL CHECK (method IN ('NEFT','RTGS','UPI','Cheque','Cash','Card')),
  reference  text,
  status     text NOT NULL DEFAULT 'Completed' CHECK (status IN ('Completed','Pending','Failed','Refunded')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_invoice_idx ON payments (invoice_id);

-- ───────────── Notifications, settings, files ─────────────
CREATE TABLE notifications (
  id         text PRIMARY KEY DEFAULT 'NT-' || nextval('notification_seq'),
  title      text NOT NULL,
  message    text NOT NULL,
  type       text NOT NULL CHECK (type IN ('alert','info','success','warning')),
  module     text NOT NULL,                      -- only shown to users who can view this module
  link       text,
  dedupe_key text UNIQUE,                        -- stops background checks repeating themselves
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_created_idx ON notifications (created_at DESC);

CREATE TABLE notification_state (                -- read / deleted is per user
  notification_id text NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  user_id         text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dismissed       boolean NOT NULL DEFAULT false,
  PRIMARY KEY (notification_id, user_id)
);

CREATE TABLE settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE documents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type text NOT NULL,
  entity_id   text NOT NULL,
  kind        text NOT NULL,
  file_name   text NOT NULL,
  stored_name text NOT NULL UNIQUE,
  mime_type   text NOT NULL,
  size_bytes  integer NOT NULL,
  uploaded_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX documents_entity_idx ON documents (entity_type, entity_id);

-- ───────────── Views: everything that is calculated, in one place ─────────────
CREATE VIEW driver_view AS
SELECT d.*, v.id AS vehicle_id,
       d.prior_trips + (SELECT count(*) FROM trips t WHERE t.driver_id = d.id AND t.status = 'Delivered') AS trips_completed
FROM drivers d LEFT JOIN vehicles v ON v.driver_id = d.id;

CREATE VIEW trip_view AS
SELECT t.*, t.start_at::date AS start_date, t.end_at::date AS end_date,
       r.name AS route_name, r.origin, r.destination, r.distance_km,
       v.registration, d.name AS driver_name, d.phone AS driver_phone
FROM trips t
JOIN routes r ON r.id = t.route_id
JOIN vehicles v ON v.id = t.vehicle_id
JOIN drivers d ON d.id = t.driver_id;

CREATE VIEW dispatch_view AS
SELECT s.*, v.registration, d.name AS driver_name, t.customer, t.cargo
FROM dispatches s
LEFT JOIN vehicles v ON v.id = s.vehicle_id
LEFT JOIN drivers d ON d.id = s.driver_id
LEFT JOIN trips t ON t.id = s.trip_id;

CREATE VIEW fuel_view AS
SELECT f.*, v.registration, d.name AS driver_name
FROM fuel_records f JOIN vehicles v ON v.id = f.vehicle_id JOIN drivers d ON d.id = f.driver_id;

CREATE VIEW maintenance_view AS
SELECT m.id, m.vehicle_id, v.registration, m.type, m.description, m.scheduled_date, m.completed_date, m.vendor,
       m.vendor_phone, m.cost, m.priority,
       CASE WHEN m.status = 'Scheduled' AND m.scheduled_date < current_date THEN 'Overdue' ELSE m.status END AS status,
       m.odometer_km, m.repeat, m.remind_days, m.block_vehicle, m.created_at, m.updated_at
FROM maintenance m JOIN vehicles v ON v.id = m.vehicle_id;

CREATE VIEW expense_view AS
SELECT e.*, v.registration FROM expenses e LEFT JOIN vehicles v ON v.id = e.vehicle_id;

CREATE VIEW invoice_view AS
WITH base AS (
  SELECT i.*,
         COALESCE((SELECT sum(qty * rate) FROM invoice_items x WHERE x.invoice_id = i.id), 0) AS subtotal,
         COALESCE((SELECT sum(amount) FROM payments p WHERE p.invoice_id = i.id AND p.status = 'Completed'), 0) AS paid,
         COALESCE((SELECT jsonb_agg(jsonb_build_object('description', x.description, 'qty', x.qty, 'rate', x.rate) ORDER BY x.position)
                   FROM invoice_items x WHERE x.invoice_id = i.id), '[]') AS items
  FROM invoices i
), taxed AS (
  SELECT b.*, round((subtotal - discount) * tax_pct / 100) AS tax FROM base b
), totals AS (
  SELECT t.*, subtotal - discount + tax AS total FROM taxed t
)
SELECT totals.*, total - paid AS balance,
       CASE WHEN sent_at IS NULL THEN 'Draft'
            WHEN paid >= total THEN 'Paid'
            WHEN due_date < current_date THEN 'Overdue'
            WHEN paid > 0 THEN 'Partially Paid'
            ELSE 'Sent' END AS status
FROM totals;

CREATE VIEW payment_view AS
SELECT p.*, i.customer FROM payments p JOIN invoices i ON i.id = p.invoice_id;

-- Every rupee spent on the fleet, used by the dashboard and all reports.
CREATE VIEW cost_view AS
SELECT 'Fuel' AS category, amount, date, vehicle_id FROM fuel_records
UNION ALL
SELECT 'Maintenance', cost, completed_date, vehicle_id FROM maintenance WHERE status = 'Completed'
UNION ALL
SELECT category, amount, date, vehicle_id FROM expenses WHERE status = 'Approved';

-- Users as the API shows them: no password hash.
CREATE VIEW user_view AS
SELECT u.id, u.name, u.email, u.phone, u.designation, r.name AS role, u.role_id, u.status, u.last_login,
       u.password_hash IS NULL AS invite_pending, u.created_at
FROM users u JOIN roles r ON r.id = u.role_id;

CREATE VIEW role_view AS
SELECT r.*, (SELECT count(*) FROM users u WHERE u.role_id = r.id) AS users FROM roles r;
