-- ================================================================
--  APPAREL WAREHOUSE MANAGEMENT SYSTEM — PostgreSQL Schema
-- ================================================================

-- Staff / pickers / packers
CREATE TABLE IF NOT EXISTS staff (
  id            SERIAL PRIMARY KEY,
  name          VARCHAR(100) NOT NULL,
  role          VARCHAR(50)  NOT NULL DEFAULT 'picker',
  -- roles: picker, packer, dispatcher, supervisor
  shift         VARCHAR(20)  NOT NULL DEFAULT 'morning',
  -- shifts: morning, afternoon, night
  is_active     BOOLEAN      NOT NULL DEFAULT true,
  created_at    TIMESTAMP    DEFAULT NOW()
);

-- Orders
CREATE TABLE IF NOT EXISTS orders (
  id                SERIAL PRIMARY KEY,
  order_number      VARCHAR(60)  UNIQUE NOT NULL,
  customer_name     VARCHAR(200) NOT NULL,
  customer_phone    VARCHAR(20),
  channel           VARCHAR(50)  DEFAULT 'website',
  -- channel: website, myntra, ajio, flipkart, amazon, store
  category          VARCHAR(80),
  -- e.g. Tops, Bottoms, Dresses, Ethnic, Accessories
  product_name      VARCHAR(250) NOT NULL,
  sku               VARCHAR(100),
  size              VARCHAR(20),
  colour            VARCHAR(60),
  quantity          INTEGER      NOT NULL DEFAULT 1,
  status            VARCHAR(50)  NOT NULL DEFAULT 'received',
  -- received → picking → picked → packing → packed → dispatched → delivered
  priority          VARCHAR(20)  NOT NULL DEFAULT 'normal',
  -- low / normal / high / urgent
  assigned_picker   INTEGER      REFERENCES staff(id),
  assigned_packer   INTEGER      REFERENCES staff(id),
  zone              VARCHAR(10),
  rack_location     VARCHAR(30),
  courier           VARCHAR(100),
  tracking_number   VARCHAR(120),
  notes             TEXT,
  received_at       TIMESTAMP    DEFAULT NOW(),
  picking_started_at TIMESTAMP,
  picked_at         TIMESTAMP,
  packing_started_at TIMESTAMP,
  packed_at         TIMESTAMP,
  dispatched_at     TIMESTAMP,
  delivered_at      TIMESTAMP,
  expected_dispatch TIMESTAMP,
  updated_at        TIMESTAMP    DEFAULT NOW()
);

-- Hourly snapshots for trend charts
CREATE TABLE IF NOT EXISTS hourly_snapshots (
  id                SERIAL PRIMARY KEY,
  snapped_at        TIMESTAMP NOT NULL DEFAULT NOW(),
  received_count    INTEGER DEFAULT 0,
  picking_count     INTEGER DEFAULT 0,
  picked_count      INTEGER DEFAULT 0,
  packing_count     INTEGER DEFAULT 0,
  packed_count      INTEGER DEFAULT 0,
  dispatched_count  INTEGER DEFAULT 0,
  delivered_count   INTEGER DEFAULT 0,
  new_orders_this_hour  INTEGER DEFAULT 0,
  packed_this_hour      INTEGER DEFAULT 0,
  dispatched_this_hour  INTEGER DEFAULT 0
);

-- Staff hourly productivity log
CREATE TABLE IF NOT EXISTS staff_productivity (
  id            SERIAL PRIMARY KEY,
  staff_id      INTEGER REFERENCES staff(id) ON DELETE CASCADE,
  logged_at     TIMESTAMP NOT NULL DEFAULT NOW(),
  orders_picked INTEGER DEFAULT 0,
  orders_packed INTEGER DEFAULT 0,
  shift         VARCHAR(20)
);

-- Order activity log
CREATE TABLE IF NOT EXISTS order_activity (
  id            SERIAL PRIMARY KEY,
  order_id      INTEGER REFERENCES orders(id) ON DELETE CASCADE,
  order_number  VARCHAR(60),
  old_status    VARCHAR(50),
  new_status    VARCHAR(50),
  action_label  VARCHAR(120),
  performed_by  VARCHAR(120),
  notes         TEXT,
  created_at    TIMESTAMP DEFAULT NOW()
);

-- ── Indexes ───────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_orders_status       ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_received_at  ON orders(received_at);
CREATE INDEX IF NOT EXISTS idx_orders_number       ON orders(order_number);
CREATE INDEX IF NOT EXISTS idx_orders_picker       ON orders(assigned_picker);
CREATE INDEX IF NOT EXISTS idx_orders_packer       ON orders(assigned_packer);
CREATE INDEX IF NOT EXISTS idx_snapshots_time      ON hourly_snapshots(snapped_at);
CREATE INDEX IF NOT EXISTS idx_productivity_staff  ON staff_productivity(staff_id);
CREATE INDEX IF NOT EXISTS idx_activity_order      ON order_activity(order_id);

-- ── Auto-update updated_at ────────────────────────────────────
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_orders_updated ON orders;
CREATE TRIGGER trg_orders_updated
  BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ── Seed: Staff ───────────────────────────────────────────────
INSERT INTO staff (name, role, shift) VALUES
  ('Arjun Patel',    'picker',     'morning'),
  ('Sneha Rao',      'packer',     'morning'),
  ('Mohan Singh',    'picker',     'morning'),
  ('Divya Thomas',   'packer',     'afternoon'),
  ('Ravi Kumar',     'dispatcher', 'morning'),
  ('Priya Nair',     'supervisor', 'morning'),
  ('Suresh Babu',    'picker',     'afternoon'),
  ('Anitha Menon',   'packer',     'afternoon')
ON CONFLICT DO NOTHING;

-- ── Seed: Orders ──────────────────────────────────────────────
INSERT INTO orders
  (order_number, customer_name, customer_phone, channel, category,
   product_name, sku, size, colour, quantity, status, priority,
   zone, rack_location, courier, expected_dispatch)
VALUES
  ('ORD-0001','Aditi Sharma','9876540001','myntra','Tops','Floral Wrap Top','TOP-FW-M-WH',  'M','White',   1,'received',   'high',   'A','A-01','Delhivery',  NOW()+INTERVAL '3 hours'),
  ('ORD-0002','Karan Mehta', '9876540002','amazon','Bottoms','Slim Chino Trousers','BTM-SC-32-KH','32','Khaki', 2,'picking',    'normal', 'B','B-12','Shiprocket', NOW()+INTERVAL '5 hours'),
  ('ORD-0003','Pooja Reddy', '9876540003','website','Dresses','Midi Shirt Dress',   'DRS-MS-S-BL', 'S','Blue',    1,'picked',     'urgent', 'A','A-07','XpressBees', NOW()+INTERVAL '1 hour'),
  ('ORD-0004','Vikram Nair', '9876540004','ajio',  'Ethnic','Printed Kurta Set',   'ETH-PK-L-GR', 'L','Green',   1,'packing',    'high',   'C','C-03','Delhivery',  NOW()+INTERVAL '2 hours'),
  ('ORD-0005','Lakshmi Das', '9876540005','myntra','Tops','Ribbed Crop Top',       'TOP-RC-XS-BK','XS','Black',   3,'packed',     'normal', 'A','A-15','BlueDart',   NOW()+INTERVAL '30 minutes'),
  ('ORD-0006','Rohan Gupta', '9876540006','flipkart','Bottoms','Jogger Pants',     'BTM-JP-M-GY', 'M','Grey',    2,'dispatched', 'normal', 'B','B-05','Delhivery',  NOW()-INTERVAL '1 hour'),
  ('ORD-0007','Meena Iyer',  '9876540007','website','Accessories','Silk Scrunchie Set','ACC-SS-NA-PK','OS','Pink', 5,'delivered',  'low',    'D','D-02','Shiprocket', NOW()-INTERVAL '4 hours'),
  ('ORD-0008','Sanjay Roy',  '9876540008','amazon','Ethnic','Kurta Pyjama Set',    'ETH-KP-XL-WH','XL','White',  1,'received',   'urgent', 'C','C-09','XpressBees', NOW()+INTERVAL '45 minutes'),
  ('ORD-0009','Deepa Joshi', '9876540009','ajio',  'Dresses','Smock Sun Dress',    'DRS-SD-M-YL', 'M','Yellow',  1,'picking',    'normal', 'A','A-22','BlueDart',   NOW()+INTERVAL '4 hours'),
  ('ORD-0010','Anil Verma',  '9876540010','myntra','Tops','Linen Shirt',           'TOP-LS-L-BE', 'L','Beige',   2,'packing',    'high',   'B','B-18','Delhivery',  NOW()+INTERVAL '2 hours')
ON CONFLICT (order_number) DO NOTHING;
