-- The POC's database: `shop`, with a read-only role for the SQL browser. Applied by dev/setup.sh
-- with psql as the container's superuser; RO_PASSWORD (the password of `browser_ro`) comes from
-- the environment, never from this file. Everything is deterministic (no random()), so the
-- tests can count on it. Re-applying it rebuilds the database from scratch.
\set ON_ERROR_STOP on
\getenv ro_password RO_PASSWORD

DROP DATABASE IF EXISTS shop WITH (FORCE);
DROP ROLE IF EXISTS browser_ro;
CREATE ROLE browser_ro LOGIN PASSWORD :'ro_password';
CREATE DATABASE shop;
\connect shop

-- ── public ───────────────────────────────────────────────────────────────────

CREATE TABLE customers (
  id              integer PRIMARY KEY,
  full_name       text NOT NULL,
  email           text NOT NULL UNIQUE,
  phone           text,
  country         text NOT NULL,
  is_active       boolean NOT NULL,
  loyalty_points  integer NOT NULL,
  lifetime_value  numeric(12, 2) NOT NULL,
  tags            text[] NOT NULL,
  preferences     jsonb,
  referred_by     integer REFERENCES customers (id),
  signup_date     date NOT NULL,
  created_at      timestamptz NOT NULL
);

INSERT INTO customers
SELECT
  i,
  first_name || ' ' || last_name,
  lower(first_name || '.' || last_name) || i || '@example.com',
  CASE WHEN i % 4 = 0 THEN NULL ELSE '+1-555-' || lpad((1000 + i * 37)::text, 4, '0') END,
  (ARRAY['US', 'CA', 'GB', 'DE', 'FR', 'ES', 'BR', 'MX', 'JP', 'AU'])[1 + i % 10],
  i % 7 <> 0,
  (i * 53) % 1200,
  round((i * 137.45)::numeric, 2),
  CASE i % 5
    WHEN 0 THEN ARRAY['vip', 'newsletter']
    WHEN 1 THEN ARRAY['newsletter']
    WHEN 2 THEN ARRAY['wholesale', 'net-30']
    WHEN 3 THEN ARRAY[]::text[]
    ELSE ARRAY['beta']
  END,
  CASE WHEN i % 6 = 0 THEN NULL
       ELSE jsonb_build_object('language', (ARRAY['en', 'es', 'de', 'fr', 'pt'])[1 + i % 5], 'marketing_emails', i % 2 = 0, 'theme', (ARRAY['light', 'dark'])[1 + i % 2])
  END,
  CASE WHEN i > 10 AND i % 3 = 0 THEN i - 10 ELSE NULL END,
  DATE '2023-01-15' + (i * 11),
  TIMESTAMPTZ '2023-01-15 09:30:00+00' + (i * INTERVAL '11 days 3 hours 7 minutes')
FROM (
  SELECT
    i,
    (ARRAY['Olivia', 'Liam', 'Emma', 'Noah', 'Ava', 'Lucas', 'Mia', 'Ethan', 'Sofia', 'Mateo', 'Isla', 'Hugo'])[1 + i % 12] AS first_name,
    (ARRAY['Carter', 'Nguyen', 'Silva', 'Becker', 'Rossi', 'Tanaka', 'Moreau'])[1 + i % 7] AS last_name
  FROM generate_series(1, 60) AS i
) AS names;

CREATE TABLE products (
  id               integer PRIMARY KEY,
  sku              text NOT NULL UNIQUE,
  name             text NOT NULL,
  category         text NOT NULL,
  price            numeric(10, 2) NOT NULL,
  stock            integer NOT NULL,
  barcode          bigint NOT NULL,
  weight_kg        real NOT NULL,
  rating           double precision,
  is_available     boolean NOT NULL,
  attributes       jsonb NOT NULL,
  discontinued_at  timestamptz
);

INSERT INTO products
SELECT
  i,
  'SKU-' || lpad(i::text, 4, '0'),
  (ARRAY['Classic', 'Compact', 'Premium', 'Eco', 'Travel'])[1 + (i - 1) / 8] || ' ' || item,
  category,
  round((9.99 + i * 6.35)::numeric, 2),
  (i * 17) % 240,
  8400000000000 + i * 104729,
  (0.15 + (i % 9) * 0.35)::real,
  CASE WHEN i % 8 = 0 THEN NULL ELSE round((3.1 + (i % 19) * 0.1)::numeric, 1)::double precision END,
  i % 10 <> 0,
  jsonb_build_object('color', (ARRAY['black', 'white', 'blue', 'green', 'red'])[1 + i % 5], 'warranty_months', 12 + (i % 3) * 12, 'dimensions_cm', jsonb_build_array(10 + i, 5 + i % 7, 2 + i % 4)),
  CASE WHEN i % 10 = 0 THEN TIMESTAMPTZ '2024-11-01 00:00:00+00' + (i * INTERVAL '1 day') ELSE NULL END
FROM (
  SELECT
    i,
    (ARRAY['Backpack', 'Water Bottle', 'Desk Lamp', 'Notebook', 'Headphones', 'Keyboard', 'Coffee Mug', 'Yoga Mat'])[1 + (i - 1) % 8] AS item,
    (ARRAY['bags', 'kitchen', 'home-office', 'stationery', 'electronics', 'electronics', 'kitchen', 'fitness'])[1 + (i - 1) % 8] AS category
  FROM generate_series(1, 40) AS i
) AS catalog;

CREATE TABLE orders (
  id           bigint PRIMARY KEY,
  customer_id  integer NOT NULL REFERENCES customers (id),
  status       text NOT NULL,
  placed_at    timestamptz NOT NULL,
  shipped_on   date,
  notes        text,
  shipping     jsonb NOT NULL
);

INSERT INTO orders
SELECT
  100000 + i,
  1 + (i * 7) % 60,
  (ARRAY['pending', 'paid', 'shipped', 'delivered', 'cancelled'])[1 + i % 5],
  TIMESTAMPTZ '2024-03-01 08:00:00+00' + (i * INTERVAL '1 day 5 hours 13 minutes'),
  CASE WHEN i % 5 IN (2, 3) THEN DATE '2024-03-03' + i ELSE NULL END,
  CASE i % 9 WHEN 0 THEN 'Leave at the front desk' WHEN 4 THEN 'Gift wrap, no invoice in the box' ELSE NULL END,
  jsonb_build_object('method', (ARRAY['standard', 'express', 'pickup'])[1 + i % 3], 'cost', (ARRAY[4.9, 12.5, 0])[1 + i % 3], 'address', jsonb_build_object('city', (ARRAY['Springfield', 'Riverton', 'Lakeside', 'Fairview'])[1 + i % 4], 'zip', lpad((10000 + i * 91)::text, 5, '0')))
FROM generate_series(1, 200) AS i;

CREATE TABLE order_items (
  id            bigint PRIMARY KEY,
  order_id      bigint NOT NULL REFERENCES orders (id),
  product_id    integer NOT NULL REFERENCES products (id),
  quantity      integer NOT NULL,
  unit_price    numeric(10, 2) NOT NULL,
  discount_pct  smallint,
  is_gift       boolean NOT NULL
);

-- 7 and 200 share no factor, so the 500 items reach every order at least twice.
INSERT INTO order_items
SELECT
  i,
  100001 + (i * 7) % 200,
  1 + (i * 13) % 40,
  1 + i % 4,
  round((9.99 + (1 + (i * 13) % 40) * 6.35)::numeric, 2),
  CASE WHEN i % 6 = 0 THEN (5 * (1 + i % 4))::smallint ELSE NULL END,
  i % 11 = 0
FROM generate_series(1, 500) AS i;

CREATE VIEW order_totals AS
SELECT
  o.id AS order_id,
  o.customer_id,
  o.status,
  count(*)::integer AS items,
  sum(i.quantity) AS units,
  sum(i.quantity * i.unit_price) AS total
FROM orders AS o
JOIN order_items AS i ON i.order_id = o.id
GROUP BY o.id, o.customer_id, o.status;

-- ── analytics ────────────────────────────────────────────────────────────────

CREATE SCHEMA analytics;

CREATE TABLE analytics.daily_revenue (
  day          date PRIMARY KEY,
  orders       integer NOT NULL,
  revenue      numeric(14, 2) NOT NULL,
  computed_at  timestamptz NOT NULL
);

INSERT INTO analytics.daily_revenue
SELECT
  DATE '2024-03-01' + i,
  3 + (i * 5) % 9,
  round((410.25 + i * 87.6)::numeric, 2),
  TIMESTAMPTZ '2024-03-02 02:00:00+00' + (i * INTERVAL '1 day')
FROM generate_series(0, 13) AS i;

-- ── the SQL browser's role: connect, see, read; nothing else ─────────────────

GRANT CONNECT ON DATABASE shop TO browser_ro;
GRANT USAGE ON SCHEMA public, analytics TO browser_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA public, analytics TO browser_ro;
