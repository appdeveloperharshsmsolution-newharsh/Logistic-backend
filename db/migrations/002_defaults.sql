-- Roles and settings every install needs.
DO $$
DECLARE
  mods text[] := ARRAY['Dashboard','Vehicles','Drivers','Trips','Dispatch','Routes','Tracking','Fuel','Maintenance','Expenses','Invoices','Payments','Reports','Users','Settings'];
  al jsonb := '["view","create","edit","delete"]';
  vw jsonb := '["view"]';
  ed jsonb := '["view","create","edit"]';
  no jsonb := '[]';
BEGIN
  INSERT INTO roles (name, description, is_system, permissions)
    SELECT 'Super Admin', 'Full access to every module', true, jsonb_object_agg(m, al) FROM unnest(mods) m;
  INSERT INTO roles (name, description, permissions)
    SELECT 'Fleet Manager', 'Manages vehicles, drivers, trips and maintenance',
           jsonb_object_agg(m, CASE WHEN m IN ('Users','Settings','Invoices','Payments') THEN vw ELSE al END) FROM unnest(mods) m;
  INSERT INTO roles (name, description, permissions)
    SELECT 'Dispatcher', 'Creates trips and dispatch assignments',
           jsonb_object_agg(m, CASE WHEN m IN ('Trips','Dispatch','Routes','Tracking') THEN ed WHEN m IN ('Dashboard','Vehicles','Drivers') THEN vw ELSE no END) FROM unnest(mods) m;
  INSERT INTO roles (name, description, permissions)
    SELECT 'Accountant', 'Handles expenses, invoices and payments',
           jsonb_object_agg(m, CASE WHEN m IN ('Expenses','Invoices','Payments') THEN al WHEN m IN ('Dashboard','Reports','Fuel') THEN vw ELSE no END) FROM unnest(mods) m;
  INSERT INTO roles (name, description, permissions)
    SELECT 'Viewer', 'Read-only access',
           jsonb_object_agg(m, CASE WHEN m IN ('Users','Settings') THEN no ELSE vw END) FROM unnest(mods) m;
END $$;

INSERT INTO settings (key, value) VALUES
('company', '{"name":"My Company"}'),
('general', '{"currency":"INR","timezone":"Asia/Kolkata","dateFormat":"DD MMM YYYY","language":"English","distance":"Kilometers","fuelUnit":"Liters",
  "gst":12,"invPrefix":"INV-2026-","terms":15,"delay":60,"expiry":30,"gps":15,
  "n_delay":true,"n_expiry":true,"n_maint":true,"n_payment":true,"n_expense":false,"n_digest":true,"n_sms":false}');
