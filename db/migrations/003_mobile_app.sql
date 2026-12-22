-- Mobile app (LogiX): customers book parcel shipments, fleet drivers deliver them.
-- Drivers sign in to the app with the phone number saved on their record in `drivers`.
CREATE SEQUENCE customer_seq START 1001;
CREATE SEQUENCE shipment_seq START 240600;
CREATE SEQUENCE payout_seq START 1;

CREATE TABLE customers (
  id          text PRIMARY KEY DEFAULT 'CU-' || nextval('customer_seq'),
  name        text NOT NULL DEFAULT 'New customer',
  phone       text NOT NULL UNIQUE CHECK (phone ~ '^\d{10}$'),   -- 10 digits, no country code
  email       text,
  company     text,
  wallet      numeric(12,2) NOT NULL DEFAULT 0 CHECK (wallet >= 0),
  rating      numeric(2,1) NOT NULL DEFAULT 5 CHECK (rating BETWEEN 0 AND 5),
  preferences jsonb NOT NULL DEFAULT '{"push": true, "sms": false, "email": true}',
  status      text NOT NULL DEFAULT 'Active' CHECK (status IN ('Active','Blocked')),
  last_login  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE drivers
  ADD COLUMN online       boolean NOT NULL DEFAULT false,   -- receiving app delivery requests
  ADD COLUMN online_since timestamptz,
  ADD COLUMN bank_account text,                             -- shown masked, e.g. "HDFC Bank ••••4821"
  ADD COLUMN city         text;
CREATE INDEX drivers_phone_digits_idx ON drivers (right(regexp_replace(phone, '\D', '', 'g'), 10));

-- Sign-in for the app is separate from admin users: one-time codes, then a bearer token.
CREATE TABLE otp_codes (
  phone      text NOT NULL,
  role       text NOT NULL CHECK (role IN ('customer','driver')),
  code_hash  text NOT NULL,
  attempts   integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (phone, role)
);

CREATE TABLE app_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id  text REFERENCES customers(id) ON DELETE CASCADE,
  driver_id    text REFERENCES drivers(id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  CHECK ((customer_id IS NULL) <> (driver_id IS NULL))
);

CREATE TABLE customer_addresses (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id text NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  label       text NOT NULL,
  name        text,
  phone       text,
  address     text NOT NULL,
  city        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX customer_addresses_customer_idx ON customer_addresses (customer_id);

CREATE TABLE shipments (
  id             text PRIMARY KEY DEFAULT 'LGX' || nextval('shipment_seq'),
  customer_id    text NOT NULL REFERENCES customers(id),
  pickup         jsonb NOT NULL,                  -- {"name","phone","address","city"}
  dropoff        jsonb NOT NULL,
  package_type   text NOT NULL,
  weight_kg      numeric(8,2) NOT NULL CHECK (weight_kg > 0),
  vehicle_type   text NOT NULL CHECK (vehicle_type IN ('Bike','Mini Truck','Truck')),
  express        boolean NOT NULL DEFAULT false,
  insurance      boolean NOT NULL DEFAULT false,
  notes          text,
  distance_km    numeric(8,1) NOT NULL CHECK (distance_km >= 0),
  price          numeric(12,2) NOT NULL CHECK (price >= 0),   -- what the customer pays, after discount
  discount       numeric(12,2) NOT NULL DEFAULT 0,
  promo_code     text,
  payment_method text NOT NULL CHECK (payment_method IN ('Wallet','UPI','Card','Cash')),
  driver_pay     numeric(10,2) NOT NULL CHECK (driver_pay >= 0),
  status         text NOT NULL DEFAULT 'Pending'
                 CHECK (status IN ('Pending','Picked Up','In Transit','Out for Delivery','Delivered','Cancelled')),
  driver_id      text REFERENCES drivers(id) ON DELETE SET NULL,
  accepted_at    timestamptz,
  delivered_at   timestamptz,
  eta            text,
  delivery_otp   text NOT NULL,                   -- the receiver gives it to the driver at handover
  rating         integer CHECK (rating BETWEEN 1 AND 5),
  cancel_reason  text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX shipments_customer_idx ON shipments (customer_id, created_at DESC);
CREATE INDEX shipments_driver_idx ON shipments (driver_id, status);
CREATE INDEX shipments_status_idx ON shipments (status);

CREATE TABLE shipment_events (                    -- the tracking timeline
  id          bigserial PRIMARY KEY,
  shipment_id text NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  status      text NOT NULL,
  note        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX shipment_events_shipment_idx ON shipment_events (shipment_id, created_at);

CREATE TABLE shipment_messages (                  -- chat between the customer and the driver
  id          bigserial PRIMARY KEY,
  shipment_id text NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  sender      text NOT NULL CHECK (sender IN ('customer','driver')),
  body        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX shipment_messages_shipment_idx ON shipment_messages (shipment_id, id);

CREATE TABLE job_declines (                       -- requests a driver chose not to see again
  driver_id   text NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  shipment_id text NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (driver_id, shipment_id)
);

CREATE TABLE wallet_transactions (
  id          bigserial PRIMARY KEY,
  customer_id text NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  amount      numeric(12,2) NOT NULL,              -- positive adds money, negative spends it
  kind        text NOT NULL CHECK (kind IN ('Top-up','Payment','Refund','Adjustment')),
  shipment_id text REFERENCES shipments(id) ON DELETE SET NULL,
  note        text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX wallet_transactions_customer_idx ON wallet_transactions (customer_id, created_at DESC);

CREATE TABLE driver_payouts (
  id         text PRIMARY KEY DEFAULT 'PO-' || nextval('payout_seq'),
  driver_id  text NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  amount     numeric(12,2) NOT NULL CHECK (amount > 0),
  status     text NOT NULL DEFAULT 'Processing' CHECK (status IN ('Processing','Paid','Failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX driver_payouts_driver_idx ON driver_payouts (driver_id, created_at DESC);

CREATE TABLE app_notifications (
  id          bigserial PRIMARY KEY,
  customer_id text NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  title       text NOT NULL,
  body        text NOT NULL,
  icon        text NOT NULL DEFAULT 'notifications-outline',
  shipment_id text REFERENCES shipments(id) ON DELETE CASCADE,
  read        boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX app_notifications_customer_idx ON app_notifications (customer_id, created_at DESC);

-- ───────────── Views for the admin panel ─────────────
CREATE VIEW shipment_view AS
SELECT s.*, s.pickup->>'city' AS from_city, s.dropoff->>'city' AS to_city,
       c.name AS customer_name, c.phone AS customer_phone,
       d.name AS driver_name, d.phone AS driver_phone, d.rating AS driver_rating, v.registration AS driver_vehicle
FROM shipments s
JOIN customers c ON c.id = s.customer_id
LEFT JOIN drivers d ON d.id = s.driver_id
LEFT JOIN vehicles v ON v.driver_id = s.driver_id;

CREATE VIEW customer_view AS
SELECT c.*,
       (SELECT count(*) FROM shipments s WHERE s.customer_id = c.id) AS shipments,
       (SELECT coalesce(sum(s.price), 0) FROM shipments s WHERE s.customer_id = c.id AND s.status <> 'Cancelled') AS spent
FROM customers c;

CREATE VIEW payout_view AS
SELECT p.*, d.name AS driver_name, d.phone AS driver_phone, d.bank_account
FROM driver_payouts p JOIN drivers d ON d.id = p.driver_id;

-- New permission module for app shipments, customers and driver payouts.
-- Super Admin always has full access; roles made by admins start without it.
UPDATE roles SET permissions = permissions || jsonb_build_object('Shipments', CASE
  WHEN is_system OR name = 'Fleet Manager' THEN '["view","create","edit","delete"]'::jsonb
  WHEN name = 'Dispatcher' THEN '["view","create","edit"]'::jsonb
  WHEN name = 'Accountant' THEN '["view","edit"]'::jsonb
  WHEN name = 'Viewer'     THEN '["view"]'::jsonb
  ELSE '[]'::jsonb END);
