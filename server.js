require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const { Pool } = require('pg');
const cron    = require('node-cron');
const fs      = require('fs');
const path    = require('path');

const app  = express();
const PORT = process.env.PORT || 5000;

// ── DB ────────────────────────────────────────────────────────
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
});

app.use(cors({ origin: process.env.FRONTEND_URL || '*' }));
app.use(express.json());

// ── Init DB ───────────────────────────────────────────────────
async function initDB() {
  try {
    const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
    await pool.query(sql);
    console.log('✅ DB ready');
  } catch (e) {
    console.error('DB init error:', e.message);
  }
}

// ── Hourly snapshot (cron: every hour at :00) ─────────────────
async function takeSnapshot() {
  try {
    // Current status counts
    const cur = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE status='received')   AS received_count,
        COUNT(*) FILTER (WHERE status='picking')    AS picking_count,
        COUNT(*) FILTER (WHERE status='picked')     AS picked_count,
        COUNT(*) FILTER (WHERE status='packing')    AS packing_count,
        COUNT(*) FILTER (WHERE status='packed')     AS packed_count,
        COUNT(*) FILTER (WHERE status='dispatched') AS dispatched_count,
        COUNT(*) FILTER (WHERE status='delivered')  AS delivered_count
      FROM orders
    `);

    // How many received, packed, dispatched in last hour
    const delta = await pool.query(`
      SELECT
        COUNT(*) FILTER (WHERE received_at   >= NOW() - INTERVAL '1 hour') AS new_orders_this_hour,
        COUNT(*) FILTER (WHERE packed_at     >= NOW() - INTERVAL '1 hour') AS packed_this_hour,
        COUNT(*) FILTER (WHERE dispatched_at >= NOW() - INTERVAL '1 hour') AS dispatched_this_hour
      FROM orders
    `);

    const c = cur.rows[0];
    const d = delta.rows[0];

    await pool.query(`
      INSERT INTO hourly_snapshots
        (received_count, picking_count, picked_count, packing_count,
         packed_count, dispatched_count, delivered_count,
         new_orders_this_hour, packed_this_hour, dispatched_this_hour)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    `, [
      c.received_count, c.picking_count, c.picked_count, c.packing_count,
      c.packed_count, c.dispatched_count, c.delivered_count,
      d.new_orders_this_hour, d.packed_this_hour, d.dispatched_this_hour
    ]);

    // Log staff productivity for this hour
    await pool.query(`
      INSERT INTO staff_productivity (staff_id, orders_picked, orders_packed, shift)
      SELECT
        s.id,
        COUNT(o.id) FILTER (WHERE o.assigned_picker = s.id AND o.picked_at >= NOW() - INTERVAL '1 hour'),
        COUNT(o.id) FILTER (WHERE o.assigned_packer = s.id AND o.packed_at >= NOW() - INTERVAL '1 hour'),
        s.shift
      FROM staff s
      LEFT JOIN orders o ON (o.assigned_picker = s.id OR o.assigned_packer = s.id)
      WHERE s.is_active = true
      GROUP BY s.id, s.shift
    `);

    console.log(`📸 Snapshot at ${new Date().toISOString()}`);
  } catch (e) {
    console.error('Snapshot error:', e.message);
  }
}

cron.schedule('0 * * * *', takeSnapshot);

// ═════════════════════════════════════════════════════════════
//  ROUTES
// ═════════════════════════════════════════════════════════════

// ── Dashboard ─────────────────────────────────────────────────
app.get('/api/dashboard', async (req, res) => {
  try {
    const stats = await pool.query(`
      SELECT
        COUNT(*)                                                              AS total,
        COUNT(*) FILTER (WHERE status='received')                            AS received,
        COUNT(*) FILTER (WHERE status='picking')                             AS picking,
        COUNT(*) FILTER (WHERE status='picked')                              AS picked,
        COUNT(*) FILTER (WHERE status='packing')                             AS packing,
        COUNT(*) FILTER (WHERE status='packed')                              AS packed,
        COUNT(*) FILTER (WHERE status='dispatched')                          AS dispatched,
        COUNT(*) FILTER (WHERE status='delivered')                           AS delivered,
        COUNT(*) FILTER (WHERE priority='urgent' AND status NOT IN ('dispatched','delivered','cancelled')) AS urgent_open,
        COUNT(*) FILTER (WHERE expected_dispatch < NOW() AND status NOT IN ('dispatched','delivered','cancelled')) AS overdue,
        COUNT(*) FILTER (WHERE received_at >= NOW() - INTERVAL '1 hour')    AS received_last_hour,
        COUNT(*) FILTER (WHERE packed_at   >= NOW() - INTERVAL '1 hour')    AS packed_last_hour,
        COUNT(*) FILTER (WHERE dispatched_at >= NOW() - INTERVAL '1 hour')  AS dispatched_last_hour
      FROM orders
    `);

    const trend = await pool.query(`
      SELECT snapped_at, received_count, picking_count, picked_count,
             packing_count, packed_count, dispatched_count, delivered_count,
             new_orders_this_hour, packed_this_hour, dispatched_this_hour
      FROM hourly_snapshots
      ORDER BY snapped_at DESC LIMIT 24
    `);

    const staffStats = await pool.query(`
      SELECT
        s.id, s.name, s.role, s.shift,
        COUNT(o_pick.id) AS total_picked,
        COUNT(o_pack.id) AS total_packed,
        COUNT(o_pick.id) FILTER (WHERE o_pick.picked_at >= NOW() - INTERVAL '1 hour') AS picked_last_hour,
        COUNT(o_pack.id) FILTER (WHERE o_pack.packed_at >= NOW() - INTERVAL '1 hour') AS packed_last_hour
      FROM staff s
      LEFT JOIN orders o_pick ON o_pick.assigned_picker = s.id AND o_pick.picked_at IS NOT NULL
      LEFT JOIN orders o_pack ON o_pack.assigned_packer = s.id AND o_pack.packed_at IS NOT NULL
      WHERE s.is_active = true
      GROUP BY s.id
      ORDER BY s.role, s.name
    `);

    const activity = await pool.query(`
      SELECT oa.*, o.product_name, o.category
      FROM order_activity oa
      JOIN orders o ON o.id = oa.order_id
      ORDER BY oa.created_at DESC LIMIT 20
    `);

    res.json({
      stats: stats.rows[0],
      trend: trend.rows.reverse(),
      staffStats: staffStats.rows,
      activity: activity.rows,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Orders list ───────────────────────────────────────────────
app.get('/api/orders', async (req, res) => {
  try {
    const { status, priority, zone, channel, search, page = 1, limit = 50 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const conds = [], params = [];

    const addParam = (val, expr) => { params.push(val); conds.push(expr.replace('?', `$${params.length}`)); };

    if (status   && status   !== 'all') addParam(status,   'o.status = ?');
    if (priority && priority !== 'all') addParam(priority, 'o.priority = ?');
    if (zone     && zone     !== 'all') addParam(zone,     'o.zone = ?');
    if (channel  && channel  !== 'all') addParam(channel,  'o.channel = ?');
    if (search) {
      params.push(`%${search}%`);
      const n = params.length;
      conds.push(`(o.order_number ILIKE $${n} OR o.customer_name ILIKE $${n} OR o.product_name ILIKE $${n} OR o.sku ILIKE $${n})`);
    }

    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';

    const total = await pool.query(`SELECT COUNT(*) FROM orders o ${where}`, params);

    params.push(parseInt(limit), offset);
    const rows = await pool.query(`
      SELECT o.*,
        sp.name AS picker_name,
        sk.name AS packer_name
      FROM orders o
      LEFT JOIN staff sp ON sp.id = o.assigned_picker
      LEFT JOIN staff sk ON sk.id = o.assigned_packer
      ${where}
      ORDER BY
        CASE o.priority WHEN 'urgent' THEN 1 WHEN 'high' THEN 2 WHEN 'normal' THEN 3 ELSE 4 END,
        o.received_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}
    `, params);

    res.json({ orders: rows.rows, total: parseInt(total.rows[0].count), page: parseInt(page) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Create order ──────────────────────────────────────────────
app.post('/api/orders', async (req, res) => {
  try {
    const {
      order_number, customer_name, customer_phone, channel, category,
      product_name, sku, size, colour, quantity, priority,
      assigned_picker, assigned_packer, zone, rack_location,
      courier, notes, expected_dispatch
    } = req.body;

    const r = await pool.query(`
      INSERT INTO orders
        (order_number, customer_name, customer_phone, channel, category,
         product_name, sku, size, colour, quantity, priority,
         assigned_picker, assigned_packer, zone, rack_location,
         courier, notes, expected_dispatch)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
      RETURNING *
    `, [order_number, customer_name, customer_phone, channel, category,
        product_name, sku, size, colour, quantity || 1, priority || 'normal',
        assigned_picker || null, assigned_packer || null, zone, rack_location,
        courier, notes, expected_dispatch || null]);

    const order = r.rows[0];
    await logActivity(order.id, order.order_number, null, 'received', 'Order Received', 'System');
    res.status(201).json(order);
  } catch (e) {
    if (e.code === '23505') return res.status(400).json({ error: 'Order number already exists' });
    res.status(500).json({ error: e.message });
  }
});

// ── Update status ─────────────────────────────────────────────
const STATUS_FLOW = ['received','picking','picked','packing','packed','dispatched','delivered'];
const STATUS_TS   = { picking: 'picking_started_at', picked: 'picked_at',
                      packing: 'packing_started_at', packed: 'packed_at',
                      dispatched: 'dispatched_at',   delivered: 'delivered_at' };

app.patch('/api/orders/:id/status', async (req, res) => {
  try {
    const { status, performed_by = 'System', notes } = req.body;
    if (!STATUS_FLOW.includes(status)) return res.status(400).json({ error: 'Invalid status' });

    const exist = await pool.query('SELECT * FROM orders WHERE id=$1', [req.params.id]);
    if (!exist.rows.length) return res.status(404).json({ error: 'Not found' });
    const old = exist.rows[0];

    const tsField = STATUS_TS[status];
    const extra   = tsField ? `, ${tsField} = NOW()` : '';

    const r = await pool.query(
      `UPDATE orders SET status=$1${extra} WHERE id=$2 RETURNING *`,
      [status, req.params.id]
    );

    await logActivity(old.id, old.order_number, old.status, status, `Status → ${status}`, performed_by, notes);
    res.json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Edit order fields ─────────────────────────────────────────
app.patch('/api/orders/:id', async (req, res) => {
  try {
    const allowed = ['customer_name','customer_phone','channel','category','product_name',
      'sku','size','colour','quantity','priority','assigned_picker','assigned_packer',
      'zone','rack_location','courier','tracking_number','notes','expected_dispatch'];
    const sets = [], params = [];
    allowed.forEach(f => {
      if (req.body[f] !== undefined) { params.push(req.body[f]); sets.push(`${f}=$${params.length}`); }
    });
    if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
    params.push(req.params.id);
    const r = await pool.query(
      `UPDATE orders SET ${sets.join(',')} WHERE id=$${params.length} RETURNING *`, params
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Delete order ──────────────────────────────────────────────
app.delete('/api/orders/:id', async (req, res) => {
  try {
    const r = await pool.query('DELETE FROM orders WHERE id=$1 RETURNING order_number', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ message: `Deleted ${r.rows[0].order_number}` });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Staff ─────────────────────────────────────────────────────
app.get('/api/staff', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM staff WHERE is_active=true ORDER BY role, name');
    res.json(r.rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/staff', async (req, res) => {
  try {
    const { name, role, shift } = req.body;
    const r = await pool.query(
      'INSERT INTO staff (name,role,shift) VALUES ($1,$2,$3) RETURNING *',
      [name, role || 'picker', shift || 'morning']
    );
    res.status(201).json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Snapshots ─────────────────────────────────────────────────
app.get('/api/snapshots', async (req, res) => {
  try {
    const hours = parseInt(req.query.hours) || 24;
    const r = await pool.query(
      `SELECT * FROM hourly_snapshots WHERE snapped_at >= NOW() - INTERVAL '${hours} hours' ORDER BY snapped_at ASC`
    );
    res.json(r.rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/snapshots/trigger', async (req, res) => {
  await takeSnapshot();
  res.json({ message: 'Snapshot triggered' });
});

// ── Order activity ────────────────────────────────────────────
app.get('/api/orders/:id/activity', async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT * FROM order_activity WHERE order_id=$1 ORDER BY created_at DESC',
      [req.params.id]
    );
    res.json(r.rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Health ────────────────────────────────────────────────────
app.get('/health', (_, res) => res.json({ ok: true, time: new Date() }));

// ── Helpers ───────────────────────────────────────────────────
async function logActivity(orderId, orderNumber, oldStatus, newStatus, label, by, notes) {
  await pool.query(
    `INSERT INTO order_activity (order_id,order_number,old_status,new_status,action_label,performed_by,notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [orderId, orderNumber, oldStatus, newStatus, label, by, notes || null]
  );
}

// ── Start ─────────────────────────────────────────────────────
initDB().then(() => app.listen(PORT, () => console.log(`🚀 Running on :${PORT}`)));
