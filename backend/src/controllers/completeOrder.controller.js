/**
 * Complete-build orders — order.inovitaz.in v2.
 *
 * Flow: pick project -> details + VIT-AP delivery -> pay 40% now
 *       -> 30% within 7 days -> build -> "ready" -> 30% on completion.
 *
 * Every installment pays through the SAME `orders` table + Razorpay
 * verify/webhook pipeline as regular purchases. The installment number is
 * stashed in the Razorpay order receipt (`co_<order>_<inst>_<ts>`) so the
 * post-payment hook can flip the right row.
 */
const Razorpay = require('razorpay');
const crypto = require('crypto');
const db = require('../config/db');
const logger = require('../utils/logger');
const { sendEmail, mailShell, mailBlocks, MAIL_FONT } = require('../utils/email');

const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID;
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;
const isMockMode = !RAZORPAY_KEY_ID || !RAZORPAY_KEY_SECRET;

const razorpay =
  !isMockMode && RAZORPAY_KEY_ID
    ? new Razorpay({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET })
    : null;

const BUILD_DAYS = 25;         // requirement: deadline = order date + 25 days
const SECOND_DUE_DAYS = 7;     // requirement: 30% due within 7 days
const SHARES = { 1: 0.4, 2: 0.3, 3: 0.3 };

/* ------------------------------------------------------------------ */
/* Build-slot capacity — admin-adjustable via site_settings            */
/* ------------------------------------------------------------------ */
const CAPACITY_KEY = 'build_order_limit';
const DEFAULT_BUILD_LIMIT = 5;
const ACTIVE_STATUSES = ['active', 'paused', 'ready']; // orders occupying the workbench

const getCapacityState = async () => {
  // Degrade gracefully: a missing site_settings / complete_orders table (a
  // migration not yet run on this branch) must never 500 the storefront —
  // fall back to the default limit and zero active builds.
  let limit = DEFAULT_BUILD_LIMIT;
  try {
    const setting = await db.query('SELECT value FROM site_settings WHERE key = $1', [CAPACITY_KEY]);
    const parsed = setting.length ? parseInt(setting[0].value, 10) : DEFAULT_BUILD_LIMIT;
    if (Number.isInteger(parsed) && parsed >= 0) limit = parsed;
  } catch (error) {
    logger.warn('site_settings unavailable — using default build limit', { error: error.message });
  }
  let activeCount = 0;
  try {
    const countResult = await db.query(
      'SELECT COUNT(*)::int AS n FROM complete_orders WHERE status = ANY($1::text[])',
      [ACTIVE_STATUSES]
    );
    activeCount = countResult[0].n;
  } catch (error) {
    logger.warn('complete_orders unavailable — assuming 0 active builds', { error: error.message });
  }
  return {
    limit,
    activeCount,
    slotsLeft: Math.max(0, limit - activeCount),
    accepting: activeCount < limit,
  };
};

/** Public: storefront reads this to show "slots left" / "slots full". */
const getCapacity = async (_req, res) => {
  try {
    return res.json({ success: true, data: await getCapacityState() });
  } catch (error) {
    logger.error('Capacity read error', { error: error.message });
    return res.status(500).json({ success: false, message: 'Failed to read capacity' });
  }
};

/** Admin: change the concurrent-build limit. 0 closes ordering. */
const updateCapacity = async (req, res) => {
  try {
    const limit = Number(req.body.limit);
    if (!Number.isInteger(limit) || limit < 0 || limit > 100) {
      return res.status(400).json({
        success: false,
        message: 'Limit must be a whole number between 0 and 100 (0 = ordering closed)',
      });
    }
    const upsert = await db.query(
      `INSERT INTO site_settings (key, value, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()
       RETURNING value`,
      [CAPACITY_KEY, String(limit)]
    );
    const savedValue = parseInt(upsert[0].value, 10);
    const state = await getCapacityState();
    logger.info('BUILD_LIMIT_UPDATED', { adminId: req.user.id, requested: limit, savedValue });
    return res.json({ success: true, data: { ...state, savedValue } });
  } catch (error) {
    logger.error('Capacity update error', { error: error.message });
    return res.status(500).json({ success: false, message: 'Failed to update the limit' });
  }
};

const formatINR = (paise) =>
  `₹${new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format((paise || 0) / 100)}`;

const computeInstallments = (totalPaise, orderDate) => {
  const d1 = new Date(orderDate);
  const d2 = new Date(orderDate);
  d2.setDate(d2.getDate() + SECOND_DUE_DAYS);
  const d3 = new Date(orderDate);
  d3.setDate(d3.getDate() + BUILD_DAYS);

  const a1 = Math.round(totalPaise * SHARES[1]);
  const a2 = Math.round(totalPaise * SHARES[2]);
  const a3 = totalPaise - a1 - a2; // remainder absorbs rounding

  return [
    { installment_number: 1, label: 'Advance (40%) — starts your build', amount: a1, due_date: d1 },
    { installment_number: 2, label: 'Second (30%) — within 7 days', amount: a2, due_date: d2 },
    { installment_number: 3, label: 'Final (30%) — on completion', amount: a3, due_date: d3 },
  ];
};

const toClient = (row) => ({
  id: row.id,
  projectId: row.project_id,
  projectTitle: row.project_title || undefined,
  projectThumbnail: row.project_thumbnail || undefined,
  fullName: row.full_name,
  phone: row.phone,
  email: row.email,
  deliveryAddressId: row.delivery_address_id,
  deliveryLabel: row.delivery_label || undefined,
  deliveryRoom: row.delivery_room || undefined,
  totalAmount: row.total_amount,
  currency: row.currency,
  deadline: row.deadline,
  status: row.status,
  notes: row.notes || undefined,
  createdAt: row.created_at,
});

const installmentToClient = (row) => ({
  id: row.id,
  installmentNumber: row.installment_number,
  label: row.label,
  amount: row.amount,
  dueDate: row.due_date,
  status: row.status,
  paidAt: row.paid_at,
});

const remainingBalance = (installments) =>
  installments
    .filter((i) => i.status === 'due' || i.status === 'overdue')
    .reduce((sum, i) => sum + i.amount, 0);

/* ------------------------------------------------------------------ */
/* Public: delivery address list                                       */
/* ------------------------------------------------------------------ */
const getDeliveryAddresses = async (_req, res) => {
  try {
    const result = await db.query(
      'SELECT id, label, line1, line2, city, state, pincode, is_active FROM delivery_addresses ORDER BY sort_order, id'
    );
    return res.json({
      success: true,
      data: result.map((r) => ({
        id: r.id,
        label: r.label,
        line1: r.line1,
        line2: r.line2,
        city: r.city,
        state: r.state,
        pincode: r.pincode,
        isActive: r.is_active,
      })),
    });
  } catch (error) {
    logger.error('Delivery addresses error', { error: error.message });
    return res.status(500).json({ success: false, message: 'Failed to load delivery addresses' });
  }
};

/* ------------------------------------------------------------------ */
/* Buyer: create the order (details + delivery, then pay installment 1) */
/* ------------------------------------------------------------------ */
const createOrder = async (req, res) => {
  try {
    const b = req.body || {};
    const projectId = Number(b.projectId);
    if (!Number.isInteger(projectId) || projectId <= 0) {
      return res.status(400).json({ success: false, message: 'A valid project is required' });
    }

    for (const [field, value] of [
      ['fullName', b.fullName],
      ['phone', b.phone],
      ['email', b.email],
      ['deliveryAddressId', b.deliveryAddressId],
    ]) {
      if (!value || !String(value).trim()) {
        return res.status(400).json({ success: false, message: `${field} is required` });
      }
    }

    const phone = String(b.phone).replace(/[\s-]/g, '');
    if (!/^\+?\d{10,15}$/.test(phone)) {
      return res.status(400).json({ success: false, message: 'Enter a valid phone number' });
    }
    const email = String(b.email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: 'Enter a valid email address' });
    }

    const projectResult = await db.query(
      'SELECT id, title, build_price FROM projects WHERE id = $1',
      [projectId]
    );
    if (projectResult.length === 0) {
      return res.status(404).json({ success: false, message: 'Project not found' });
    }
    const project = projectResult[0];
    if (!project.build_price || project.build_price < 100) {
      return res.status(400).json({
        success: false,
        message: 'This project is not available for complete builds yet',
      });
    }

    const addressResult = await db.query(
      'SELECT id, is_active FROM delivery_addresses WHERE id = $1',
      [Number(b.deliveryAddressId)]
    );
    if (addressResult.length === 0 || !addressResult[0].is_active) {
      return res.status(400).json({
        success: false,
        message: 'Please select the VIT-AP University delivery address',
      });
    }

    // Capacity gate — the server is the real enforcer; the UI only mirrors it.
    const capacity = await getCapacityState();
    if (!capacity.accepting) {
      return res.status(409).json({
        success: false,
        message:
          'All build slots are full right now — new orders open as soon as a build completes. Please check back soon!',
        data: capacity,
      });
    }

    const totalAmount = project.build_price;
    const now = new Date();
    const deadline = new Date(now);
    deadline.setDate(deadline.getDate() + BUILD_DAYS);
    const installments = computeInstallments(totalAmount, now);

    const created = await db.transaction(async (client) => {
      const orderRow = await client.query(
        `INSERT INTO complete_orders
          (user_id, project_id, full_name, phone, email,
           delivery_address_id, delivery_room, total_amount, deadline, notes, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'created')
         RETURNING *`,
        [
          req.user.id,
          projectId,
          String(b.fullName).trim(),
          phone,
          email,
          Number(b.deliveryAddressId),
          b.deliveryRoom ? String(b.deliveryRoom).trim() : null,
          totalAmount,
          deadline.toISOString().split('T')[0],
          b.notes ? String(b.notes).trim() : null,
        ]
      );
      const orderId = orderRow.rows[0].id;
      for (const inst of installments) {
        await client.query(
          `INSERT INTO order_installments (order_id, installment_number, label, amount, due_date)
           VALUES ($1,$2,$3,$4,$5)`,
          [orderId, inst.installment_number, inst.label, inst.amount, inst.due_date]
        );
      }
      return orderRow.rows[0];
    });

    logger.info('COMPLETE_ORDER_CREATED', {
      orderId: created.id,
      userId: req.user.id,
      projectId,
      totalAmount,
    });

    return res.status(201).json({
      success: true,
      data: {
        order: toClient({ ...created, project_title: project.title }),
        installments: installments.map((i) => ({
          installmentNumber: i.installment_number,
          label: i.label,
          amount: i.amount,
          dueDate: i.due_date,
          status: 'due',
        })),
      },
    });
  } catch (error) {
    logger.error('Complete order create error', { error: error.message });
    return res.status(500).json({ success: false, message: 'Failed to create your order' });
  }
};

/* ------------------------------------------------------------------ */
/* Buyer: my orders + installments                                     */
/* ------------------------------------------------------------------ */
const getMyOrders = async (req, res) => {
  try {
    const ordersResult = await db.query(
      `SELECT co.*, p.title AS project_title, p.thumbnail AS project_thumbnail,
              da.label AS delivery_label
       FROM complete_orders co
       JOIN projects p ON p.id = co.project_id
       JOIN delivery_addresses da ON da.id = co.delivery_address_id
       WHERE co.user_id = $1
       ORDER BY co.created_at DESC`,
      [req.user.id]
    );

    const orderIds = ordersResult.map((o) => o.id);
    let installments = [];
    if (orderIds.length > 0) {
      const instResult = await db.query(
        `SELECT * FROM order_installments WHERE order_id = ANY($1::int[])
         ORDER BY order_id, installment_number`,
        [orderIds]
      );
      installments = instResult;
    }

    const data = ordersResult.map((order) => {
      const insts = installments
        .filter((i) => i.order_id === order.id)
        .map(installmentToClient);
      return {
        ...toClient(order),
        installments: insts,
        remainingBalance: remainingBalance(insts),
      };
    });

    return res.json({ success: true, data });
  } catch (error) {
    logger.error('Complete order list error', { error: error.message });
    return res.status(500).json({ success: false, message: 'Failed to load your orders' });
  }
};

/* ------------------------------------------------------------------ */
/* Buyer: pay an installment (creates a Razorpay order on the shared   */
/* `orders` table; receipt encodes complete-order + installment).      */
/* ------------------------------------------------------------------ */
const payInstallment = async (req, res) => {
  try {
    const orderId = Number(req.params.id);
    const installmentNumber = Number(req.body.installmentNumber);

    const orderResult = await db.query(
      `SELECT co.*, p.title AS project_title
       FROM complete_orders co JOIN projects p ON p.id = co.project_id
       WHERE co.id = $1`,
      [orderId]
    );
    if (orderResult.length === 0) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }
    const order = orderResult[0];
    if (order.user_id !== req.user.id) {
      return res.status(403).json({ success: false, message: 'This is not your order' });
    }
    if (order.status === 'cancelled' || order.status === 'completed') {
      return res.status(400).json({ success: false, message: `This order is ${order.status}` });
    }

    const instResult = await db.query(
      `SELECT * FROM order_installments WHERE order_id = $1 AND installment_number = $2`,
      [orderId, installmentNumber]
    );
    if (instResult.length === 0) {
      return res.status(404).json({ success: false, message: 'Installment not found' });
    }
    const installment = instResult[0];
    if (installment.status === 'paid') {
      return res.status(400).json({ success: false, message: 'This installment is already paid' });
    }

    // Sequential rule: installment N can't be paid before N-1 is paid.
    if (installmentNumber > 1) {
      const prev = await db.query(
        `SELECT status FROM order_installments WHERE order_id = $1 AND installment_number = $2`,
        [orderId, installmentNumber - 1]
      );
      if (prev.length && prev[0].status !== 'paid') {
        return res.status(400).json({
          success: false,
          message: `Please pay installment ${installmentNumber - 1} first`,
        });
      }
    }

    // Installment 3 unlocks only when the build is ready.
    if (installmentNumber === 3 && order.status !== 'ready') {
      return res.status(400).json({
        success: false,
        message: 'The final payment unlocks when your build is marked ready',
      });
    }

    // Reuse an open Razorpay order if one exists.
    if (installment.razorpay_order_id) {
      const existing = await db.query(
        `SELECT id, razorpay_order_id, amount, currency, status FROM orders WHERE id = $1`,
        [installment.razorpay_order_id]
      );
      if (existing.length && existing[0].status === 'created') {
        const row = existing[0];
        return res.json({
          success: true,
          data: {
            orderId: row.razorpay_order_id,
            internalOrderId: row.id,
            amount: row.amount,
            currency: row.currency,
            keyId: isMockMode ? null : RAZORPAY_KEY_ID,
            isMockPayment: isMockMode,
            description: `${installment.label} — ${order.project_title}`,
          },
        });
      }
    }

    let razorpayOrderId;
    let currency = 'INR';
    if (isMockMode) {
      razorpayOrderId = `order_mock_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    } else {
      const razorpayOrder = await razorpay.orders.create({
        amount: installment.amount,
        currency,
        receipt: `co_${orderId}_${installmentNumber}_${Date.now()}`,
        notes: {
          type: 'complete_order_installment',
          complete_order_id: String(orderId),
          installment: String(installmentNumber),
        },
      });
      razorpayOrderId = razorpayOrder.id;
      currency = razorpayOrder.currency || currency;
    }

    await db.transaction(async (client) => {
      const header = await client.query(
        `INSERT INTO orders
          (user_id, project_id, razorpay_order_id, amount, original_amount,
           discount_amount, coupon_code, currency, status)
         VALUES ($1,$2,$3,$4,$5,0,NULL,$6,'created')
         RETURNING id`,
        [order.user_id, order.project_id, razorpayOrderId, installment.amount, installment.amount, currency]
      );
      await client.query(
        `INSERT INTO order_items
          (order_id, project_id, quantity, unit_price, original_amount, discount_amount, final_amount)
         VALUES ($1,$2,1,$3,$3,0,$3)`,
        [header.rows[0].id, order.project_id, installment.amount]
      );
      await client.query(
        `UPDATE order_installments SET razorpay_order_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
        [header.rows[0].id, installment.id]
      );
    });

    logger.payment('COMPLETE_INSTALLMENT_ORDER_CREATED', razorpayOrderId, installment.amount, 'created');

    return res.json({
      success: true,
      data: {
        orderId: razorpayOrderId,
        amount: installment.amount,
        currency,
        keyId: isMockMode ? null : RAZORPAY_KEY_ID,
        isMockPayment: isMockMode,
        description: `${installment.label} — ${order.project_title}`,
      },
    });
  } catch (error) {
    logger.error('Pay installment error', { error: error.message });
    return res.status(500).json({ success: false, message: 'Failed to start installment payment' });
  }
};

/* ------------------------------------------------------------------ */
/* Pending-order sweep: an order whose 40% advance was never paid      */
/* within 48 hours is auto-cancelled. Runs lazily on admin reads —     */
/* no cron needed.                                                     */
/* ------------------------------------------------------------------ */
const cancelStalePendingOrders = async () => {
  try {
    await db.query(
      `UPDATE complete_orders SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
       WHERE status = 'created' AND created_at < NOW() - INTERVAL '48 hours'`
    );
  } catch (error) {
    logger.warn('Pending-order sweep failed', { error: error.message });
  }
};

/* ------------------------------------------------------------------ */
/* Admin: list + update                                                */
/* ------------------------------------------------------------------ */
const getAllOrders = async (req, res) => {
  try {
    await cancelStalePendingOrders();
    const result = await db.query(
      `SELECT co.*, p.title AS project_title, u.email AS user_email,
              da.label AS delivery_label
       FROM complete_orders co
       JOIN projects p ON p.id = co.project_id
       JOIN users u ON u.id = co.user_id
       JOIN delivery_addresses da ON da.id = co.delivery_address_id
       WHERE co.status != 'created'
       ORDER BY co.created_at DESC
       LIMIT 500`
    );
    const orderIds = result.map((o) => o.id);
    let installments = [];
    if (orderIds.length > 0) {
      const inst = await db.query(
        `SELECT * FROM order_installments WHERE order_id = ANY($1::int[]) ORDER BY order_id, installment_number`,
        [orderIds]
      );
      installments = inst;
    }
    const data = result.map((order) => {
      const insts = installments.filter((i) => i.order_id === order.id).map(installmentToClient);
      return {
        ...toClient(order),
        userEmail: order.user_email,
        installments: insts,
        paidAmount: insts.filter((i) => i.status === 'paid').reduce((s, i) => s + i.amount, 0),
        remainingBalance: remainingBalance(insts),
      };
    });
    // Pending (advance not yet paid) — shown as a separate compact strip,
    // never mixed into the real build board.
    const pendingResult = await db.query(
      `SELECT co.id, co.full_name, co.total_amount, co.created_at,
              p.title AS project_title, u.email AS user_email
       FROM complete_orders co
       JOIN projects p ON p.id = co.project_id
       JOIN users u ON u.id = co.user_id
       WHERE co.status = 'created'
       ORDER BY co.created_at DESC
       LIMIT 50`
    );
    const pending = pendingResult.map((r) => ({
      id: r.id,
      fullName: r.full_name,
      projectTitle: r.project_title,
      userEmail: r.user_email,
      totalAmount: r.total_amount,
      createdAt: r.created_at,
    }));
    return res.json({ success: true, data, pending });
  } catch (error) {
    logger.error('Admin complete orders error', { error: error.message });
    return res.status(500).json({
      success: false,
      message: `Failed to load orders: ${error.message}`,
    });
  }
};

const updateOrder = async (req, res) => {
  try {
    const orderId = Number(req.params.id);
    const allowed = ['active', 'paused', 'ready', 'completed', 'cancelled', 'delivered'];
    const updates = [];
    const params = [];

    if (req.body.status) {
      if (!allowed.includes(req.body.status)) {
        return res.status(400).json({ success: false, message: 'Invalid status' });
      }
      params.push(req.body.status);
      updates.push(`status = $${params.length}`);
    }
    if (req.body.adminNotes !== undefined) {
      params.push(req.body.adminNotes ? String(req.body.adminNotes) : null);
      updates.push(`admin_notes = $${params.length}`);
    }
    if (updates.length === 0) {
      return res.status(400).json({ success: false, message: 'Nothing to update' });
    }

    // 'delivered' = terminal in-person handover — gated on MONEY, not on
    // status labels: every installment must be paid. (Agreed rule: the
    // Delivered button unlocks only when the final payment is in.)
    if (req.body.status === 'delivered') {
      const outstanding = await db.query(
        `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::int AS amt
         FROM order_installments WHERE order_id = $1 AND status != 'paid'`,
        [orderId]
      );
      if (outstanding[0].n > 0) {
        return res.status(400).json({
          success: false,
          message: `Cannot mark delivered — ${formatINR(outstanding[0].amt)} is still outstanding. This unlocks when the final payment lands.`,
        });
      }
    }

    params.push(orderId);
    const result = await db.query(
      `UPDATE complete_orders SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP
       WHERE id = $${params.length} RETURNING *`,
      params
    );
    if (result.length === 0) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }
    // Lifecycle mails — fire-and-forget with their own try/catch + email_log
    // idempotency; a mail failure must never fail the status update.
    if (req.body.status === 'ready') sendBuildReadyMail(orderId);
    if (req.body.status === 'delivered') sendDeliveredMail(orderId);
    return res.json({ success: true, data: toClient(result[0]) });
  } catch (error) {
    logger.error('Update complete order error', { error: error.message });
    return res.status(500).json({ success: false, message: 'Failed to update order' });
  }
};

/* ------------------------------------------------------------------ */
/* Advance receipt email (fires after installment 1 is paid)          */
/*                                                                     */
/* Idempotent: Razorpay's webhook AND the verify endpoint both fire    */
/* handleInstallmentPaid for the SAME payment. The email_log row is    */
/* claimed BEFORE sending (UNIQUE(order_id, mail_type)), so exactly    */
/* one mail goes out no matter how many times the hook runs.           */
/* ------------------------------------------------------------------ */
const ADVANCE_RECEIPT_MAIL = 'advance_receipt';

const escapeHtml = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const fmtDateIST = (d) =>
  new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

const fmtDateTimeIST = (d) =>
  new Date(d).toLocaleString('en-IN', {
    day: 'numeric', month: 'short', year: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata',
  });

const sendOrderConfirmation = async (orderId) => {
  let logId = null;
  try {
    const result = await db.query(
      `SELECT co.*, p.title AS project_title, da.label AS delivery_label
       FROM complete_orders co
       JOIN projects p ON p.id = co.project_id
       JOIN delivery_addresses da ON da.id = co.delivery_address_id
       WHERE co.id = $1`,
      [orderId]
    );
    if (result.length === 0) return;
    const order = result[0];

    const instResult = await db.query(
      `SELECT * FROM order_installments WHERE order_id = $1 ORDER BY installment_number`,
      [orderId]
    );
    const advance = instResult.find((i) => i.installment_number === 1);
    const next = instResult.find((i) => i.status !== 'paid');

    // The Razorpay payment id lives on the shared `orders` row that the
    // installment points at (order_installments.razorpay_order_id = orders.id).
    let paymentId = null;
    if (advance && advance.razorpay_order_id) {
      const pay = await db.query(
        `SELECT razorpay_payment_id FROM orders WHERE id = $1`,
        [advance.razorpay_order_id]
      );
      paymentId = pay.length ? pay[0].razorpay_payment_id : null;
    }

    const balance = instResult
      .filter((i) => i.status !== 'paid')
      .reduce((s, i) => s + i.amount, 0);
    const receiptNo = `INZ-CO-${order.id}-I1`;
    const subject = `Payment receipt — advance received | Build #${order.id} | InovitaZ`;

    // Claim the send exactly once. If this returns no row, a previous
    // hook call already sent (or is sending) this mail — stop here.
    const claim = await db.query(
      `INSERT INTO email_log (order_id, mail_type, recipient, subject)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (order_id, mail_type) DO NOTHING
       RETURNING id`,
      [orderId, ADVANCE_RECEIPT_MAIL, order.email, subject]
    );
    if (claim.length === 0) return;
    logId = claim[0].id;

    const receiptRow = (label, value, { bold = false, accent = false } = {}) => `
              <tr>
                <td style="padding:7px 0;font-size:14px;color:#64748b;width:140px;vertical-align:top;${MAIL_FONT}">${label}</td>
                <td style="padding:7px 0;font-size:14px;color:${accent ? '#16a34a' : '#0b1b3f'};font-weight:${bold || accent ? 'bold' : 'normal'};${MAIL_FONT}">${value}</td>
              </tr>`;

    const html = mailShell({
      preheader: 'Advance payment received — your build slot is allocated.',
      hero: 'receipt',
      heading: 'Advance Payment Received 🎉',
      bodyHtml: `
              ${mailBlocks.p(`Hi <strong style="color:#1e293b;">${escapeHtml(order.full_name)}</strong>,`)}
              ${mailBlocks.p(`Your 40% advance for <strong style="color:#1e293b;">${escapeHtml(order.project_title)}</strong> is confirmed — <strong style="color:#1e293b;">your build slot is now allocated</strong> and the workbench starts on it today.`)}
              ${mailBlocks.infoCard(`
                    <p style="margin:0 0 10px 0;font-size:10px;font-weight:bold;letter-spacing:1.4px;text-transform:uppercase;color:#64748b;${MAIL_FONT}">Receipt</p>
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                      ${receiptRow('Receipt No', receiptNo, { bold: true })}
                      ${receiptRow('Payment ID', escapeHtml(paymentId || '—'))}
                      ${receiptRow('Paid on', fmtDateTimeIST(advance && advance.paid_at ? advance.paid_at : new Date()))}
                      ${receiptRow('Amount paid', `${formatINR(advance ? advance.amount : 0)} <span style="font-weight:normal;color:#64748b;">(40% advance)</span>`, { accent: true })}
                      ${receiptRow('Order total', formatINR(order.total_amount), { bold: true })}
                      ${receiptRow('Balance remaining', formatINR(balance))}
                    </table>`)}
              <p style="margin:24px 0 10px 0;font-size:10px;font-weight:bold;letter-spacing:1.4px;text-transform:uppercase;color:#64748b;${MAIL_FONT}">Payment schedule</p>
              ${scheduleTableHtml(instResult)}
              ${next ? mailBlocks.p(`Next up: <strong style="color:#1e293b;">${formatINR(next.amount)}</strong> — due by <strong style="color:#1e293b;">${fmtDateIST(next.due_date)}</strong>. Pay anytime from your order page.`) : ''}
              ${mailBlocks.p(`Delivery: ${escapeHtml(order.delivery_label)}${order.delivery_room ? `, ${escapeHtml(order.delivery_room)}` : ''} &middot; Build deadline: <strong style="color:#1e293b;">${fmtDateIST(order.deadline)}</strong> (25 days)`)}
              ${mailBlocks.note('We&rsquo;ll mail you the moment your build is ready. Progress is always visible on your Track Build page.')}`,
      cta: { text: 'Track Your Build', link: 'https://order.inovitaz.in/track' },
    });

    await sendEmail({
      to: order.email,
      subject,
      html,
      replyTo: 'support@inovitaz.in',
      devLogLabel: 'complete-order-advance-receipt',
    });
    await db.query(`UPDATE email_log SET status = 'sent', sent_at = NOW() WHERE id = $1`, [logId]);
  } catch (error) {
    if (logId) {
      await db
        .query(`UPDATE email_log SET status = 'failed', error = $2 WHERE id = $1`, [logId, String(error.message || error)])
        .catch(() => {});
    }
    // Email must never break the payment flow.
    logger.error('Advance receipt email failed', { orderId, error: error.message });
  }
};

/* ------------------------------------------------------------------ */
/* Lifecycle mails — Mail A (build ready) + Mail B (delivered).        */
/* Same exactly-once discipline as the advance receipt: the email_log  */
/* row is claimed BEFORE sending, so repeats can never double-mail.    */
/* ------------------------------------------------------------------ */
const BUILD_READY_MAIL = 'build_ready';
const DELIVERED_MAIL = 'delivered';

const claimMail = async (orderId, mailType, recipient, subject) => {
  const claim = await db.query(
    `INSERT INTO email_log (order_id, mail_type, recipient, subject)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (order_id, mail_type) DO NOTHING
     RETURNING id`,
    [orderId, mailType, recipient, subject]
  );
  return claim.length ? claim[0].id : null;
};

const settleMail = async (logId, error) => {
  if (!logId) return;
  await db
    .query(
      error
        ? `UPDATE email_log SET status = 'failed', error = $2 WHERE id = $1`
        : `UPDATE email_log SET status = 'sent', sent_at = NOW() WHERE id = $1`,
      error ? [logId, String(error)] : [logId]
    )
    .catch(() => {});
};

/* Everything the lifecycle mails need, in one place. */
const fetchOrderMailContext = async (orderId) => {
  const orderRes = await db.query(
    `SELECT co.*, p.title AS project_title, da.label AS delivery_label
     FROM complete_orders co
     JOIN projects p ON p.id = co.project_id
     JOIN delivery_addresses da ON da.id = co.delivery_address_id
     WHERE co.id = $1`,
    [orderId]
  );
  if (orderRes.length === 0) return null;
  const installments = await db.query(
    `SELECT * FROM order_installments WHERE order_id = $1 ORDER BY installment_number`,
    [orderId]
  );
  // Razorpay payment ids live on the shared `orders` rows the installments
  // point at (order_installments.razorpay_order_id = orders.id).
  const paymentIds = {};
  for (const inst of installments) {
    if (inst.razorpay_order_id) {
      const pay = await db.query(`SELECT razorpay_payment_id FROM orders WHERE id = $1`, [inst.razorpay_order_id]);
      paymentIds[inst.installment_number] = pay.length ? pay[0].razorpay_payment_id : null;
    }
  }
  return { order: orderRes[0], installments, paymentIds };
};

const scheduleTableHtml = (installments) => {
  const rows = installments
    .map(
      (i) => `<tr>
          <td style="padding:10px 12px;border-bottom:1px solid #e5ebf5;font-size:13px;color:#1e293b;${MAIL_FONT}">${escapeHtml(i.label)}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e5ebf5;font-size:13px;color:#0b1b3f;font-weight:bold;text-align:right;${MAIL_FONT}">${formatINR(i.amount)}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e5ebf5;font-size:13px;color:#64748b;${MAIL_FONT}">${fmtDateIST(i.due_date)}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e5ebf5;font-size:13px;${MAIL_FONT}">${i.status === 'paid' ? '<span style="color:#16a34a;font-weight:bold;">Paid ✓</span>' : '<span style="color:#b45309;">Due</span>'}</td>
        </tr>`
    )
    .join('');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5ebf5;border-radius:12px;overflow:hidden;border-collapse:collapse;">
              <tr style="background-color:#f2f6fd;">
                <th style="padding:10px 12px;text-align:left;font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:1px;font-weight:bold;${MAIL_FONT}">Installment</th>
                <th style="padding:10px 12px;text-align:right;font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:1px;font-weight:bold;${MAIL_FONT}">Amount</th>
                <th style="padding:10px 12px;text-align:left;font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:1px;font-weight:bold;${MAIL_FONT}">Due</th>
                <th style="padding:10px 12px;text-align:left;font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:1px;font-weight:bold;${MAIL_FONT}">Status</th>
              </tr>
              ${rows}
            </table>`;
};

/* The lifecycle mails wear the shared mailShell — one design system for
 * every transactional mail (auth, receipts, lifecycle, support). */
const lifecycleShell = ({ preheader, hero, heading, bodyHtml, cta }) =>
  mailShell({ preheader, hero, heading, bodyHtml, cta });

const infoBox = (inner) => `
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:22px 0 6px 0;background-color:#f7f9fd;border:1px solid #e5ebf5;border-radius:12px;">
                <tr>
                  <td style="padding:16px 20px;font-size:15px;line-height:1.7;color:#334155;${MAIL_FONT}">${inner}</td>
                </tr>
              </table>`;

/* ------------------------------------------------------------------ */
/* Mail A — fires when the admin marks the build 'ready'.              */
/* Data-driven balance block: money owed -> pay-now ask; settled ->    */
/* delivery promise. "Ahead of schedule" is a conditional line, never  */
/* a gate — every completion mails, early or late.                     */
/* ------------------------------------------------------------------ */
const sendBuildReadyMail = async (orderId) => {
  let logId = null;
  try {
    const ctx = await fetchOrderMailContext(orderId);
    if (!ctx) return;
    const { order, installments } = ctx;
    const balance = installments
      .filter((i) => i.status !== 'paid')
      .reduce((s, i) => s + i.amount, 0);
    const early = new Date() < new Date(order.deadline);
    const subject = `Your build is complete 🎉 | Build #${order.id} | InovitaZ`;

    logId = await claimMail(orderId, BUILD_READY_MAIL, order.email, subject);
    if (!logId) return; // already sent

    const balanceBlock =
      balance > 0
        ? `
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:22px 0 6px 0;background-color:#fffbeb;border:1px solid #fde68a;border-radius:12px;">
                <tr>
                  <td style="padding:20px;text-align:center;${MAIL_FONT}">
                    <div style="font-size:11px;color:#92400e;text-transform:uppercase;letter-spacing:1.4px;font-weight:bold;">Balance due</div>
                    <div style="font-size:32px;color:#b45309;font-weight:bold;margin-top:4px;">${formatINR(balance)}</div>
                    <div style="font-size:12px;line-height:1.6;color:#92400e;margin-top:8px;">One step left — pay now from your order page (UPI or card), or keep it ready at handover. Delivery is in person, scheduled once the payment is in.</div>
                  </td>
                </tr>
              </table>`
        : infoBox(
            `<strong style="color:#16a34a;">Fully paid ✓</strong> — nothing left to pay. Your project will be delivered to you within <strong style="color:#0f172a;">2–3 business days</strong>.`
          );

    const html = lifecycleShell({
      preheader: `${order.project_title} is built and tested — next stop, delivery.`,
      hero: 'build',
      heading: 'Your build is complete 🎉',
      bodyHtml: `
              <p style="margin:0 0 16px 0;font-size:15px;line-height:1.65;color:#55617a;line-height:1.8;">Hi ${escapeHtml(order.full_name)},</p>
              <p style="margin:0 0 16px 0;font-size:15px;line-height:1.65;color:#55617a;line-height:1.8;">Great news — your <strong style="color:#1e293b;">${escapeHtml(order.project_title)}</strong> build is complete and tested.</p>
              ${early ? `<p style="margin:0 0 16px 0;text-align:center;"><span style="display:inline-block;background-color:#dcfce7;color:#166534;font-size:12px;font-weight:bold;padding:6px 14px;border-radius:999px;">⚡ Finished ahead of schedule — the deadline was ${fmtDateIST(order.deadline)}</span></p>` : ''}
              ${balanceBlock}
              <p style="margin:24px 0 10px 0;font-size:10px;font-weight:bold;letter-spacing:1.4px;text-transform:uppercase;color:#64748b;">Payment schedule</p>
              ${scheduleTableHtml(installments)}`,
      cta:
        balance > 0
          ? { text: `Pay ${formatINR(balance)} now`, link: 'https://order.inovitaz.in/track' }
          : { text: 'Track your build', link: 'https://order.inovitaz.in/track' },
    });

    await sendEmail({
      to: order.email,
      subject,
      html,
      replyTo: 'support@inovitaz.in',
      devLogLabel: 'build-ready-mail',
    });
    await settleMail(logId);
  } catch (error) {
    await settleMail(logId, error && error.message ? error.message : error);
    logger.error('Build-ready mail failed', { orderId, error: error.message });
  }
};

/* ------------------------------------------------------------------ */
/* Mail B — fires when the admin marks the order 'delivered' (button   */
/* is gated on full payment, server-side too). Thank-you + the full    */
/* receipt: every installment with its Razorpay payment id.            */
/* ------------------------------------------------------------------ */
const sendDeliveredMail = async (orderId) => {
  let logId = null;
  try {
    const ctx = await fetchOrderMailContext(orderId);
    if (!ctx) return;
    const { order, installments, paymentIds } = ctx;
    const subject = `Delivered — thank you for choosing InovitaZ | Build #${order.id}`;

    logId = await claimMail(orderId, DELIVERED_MAIL, order.email, subject);
    if (!logId) return; // already sent

    const totalPaid = installments
      .filter((i) => i.status === 'paid')
      .reduce((s, i) => s + i.amount, 0);
    const receiptRows = installments
      .map(
        (i) => `<tr>
          <td style="padding:10px 12px;border-bottom:1px solid #e5ebf5;font-size:13px;color:#1e293b;${MAIL_FONT}">${escapeHtml(i.label)}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e5ebf5;font-size:13px;color:#0b1b3f;font-weight:bold;text-align:right;${MAIL_FONT}">${formatINR(i.amount)}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e5ebf5;font-size:13px;color:#64748b;${MAIL_FONT}">${i.paid_at ? fmtDateIST(i.paid_at) : '—'}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e5ebf5;font-size:11px;color:#8a94a8;${MAIL_FONT}">${escapeHtml(paymentIds[i.installment_number] || '—')}</td>
        </tr>`
      )
      .join('');

    const html = lifecycleShell({
      preheader: `${order.project_title} delivered — receipt inside.`,
      hero: 'delivered',
      heading: 'Delivered ✅',
      bodyHtml: `
              <p style="margin:0 0 16px 0;font-size:15px;line-height:1.65;color:#55617a;line-height:1.8;">Hi ${escapeHtml(order.full_name)},</p>
              <p style="margin:0 0 16px 0;font-size:15px;line-height:1.65;color:#55617a;line-height:1.8;">Your <strong style="color:#1e293b;">${escapeHtml(order.project_title)}</strong> was delivered on ${fmtDateIST(new Date())}. It was a pleasure building for you — thank you for choosing InovitaZ.</p>
              <p style="margin:24px 0 10px 0;font-size:10px;font-weight:bold;letter-spacing:1.4px;text-transform:uppercase;color:#64748b;">Full payment receipt</p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5ebf5;border-radius:12px;overflow:hidden;border-collapse:collapse;">
                <tr style="background-color:#f2f6fd;">
                  <th style="padding:10px 12px;text-align:left;font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:1px;font-weight:bold;${MAIL_FONT}">Installment</th>
                  <th style="padding:10px 12px;text-align:right;font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:1px;font-weight:bold;${MAIL_FONT}">Amount</th>
                  <th style="padding:10px 12px;text-align:left;font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:1px;font-weight:bold;${MAIL_FONT}">Paid on</th>
                  <th style="padding:10px 12px;text-align:left;font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:1px;font-weight:bold;${MAIL_FONT}">Payment ID</th>
                </tr>
                ${receiptRows}
                <tr style="background-color:#f0fdf4;">
                  <td style="padding:13px 12px;font-size:13px;font-weight:bold;color:#166534;${MAIL_FONT}">Total paid</td>
                  <td style="padding:13px 12px;font-size:16px;font-weight:bold;color:#16a34a;text-align:right;${MAIL_FONT}">${formatINR(totalPaid)}</td>
                  <td colspan="2"></td>
                </tr>
              </table>
              <p style="margin:18px 0 0 0;font-size:14px;line-height:1.6;color:#55617a;line-height:1.8;">Keep this mail as your receipt. Questions, feedback, or your next project — just reply to this email; we read every message. We look forward to building with you again.</p>
              <p style="margin:16px 0 0 0;font-size:14px;line-height:1.6;color:#55617a;line-height:1.8;">— Team InovitaZ</p>`,
    });

    await sendEmail({
      to: order.email,
      subject,
      html,
      replyTo: 'support@inovitaz.in',
      devLogLabel: 'delivered-mail',
    });
    await settleMail(logId);
  } catch (error) {
    await settleMail(logId, error && error.message ? error.message : error);
    logger.error('Delivered mail failed', { orderId, error: error.message });
  }
};

/* ------------------------------------------------------------------ */
/* Post-payment hook — called from payment.controller after verify/    */
/* webhook marks an `orders` row paid. Matches the receipt pattern.    */
/* ------------------------------------------------------------------ */
const handleInstallmentPaid = async (internalOrderId, razorpayOrderId) => {
  try {
    // Find the installment linked to this payment.
    const instResult = await db.query(
      `SELECT * FROM order_installments WHERE razorpay_order_id = $1`,
      [internalOrderId]
    );
    if (instResult.length === 0) return; // not a complete-order installment
    const installment = instResult[0];

    await db.query(
      `UPDATE order_installments
       SET status = 'paid', paid_at = NOW(), updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [installment.id]
    );

    // If installment 1 -> send confirmation email. If all paid -> completed.
    const all = await db.query(
      `SELECT status FROM order_installments WHERE order_id = $1 ORDER BY installment_number`,
      [installment.order_id]
    );
    if (installment.installment_number === 1) {
      await sendOrderConfirmation(installment.order_id);
    }
    if (all.every((r) => r.status === 'paid')) {
      await db.query(
        `UPDATE complete_orders SET status = 'completed', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [installment.order_id]
      );
    } else {
      // A paid installment un-pauses the build if it was paused for overdue.
      await db.query(
        `UPDATE complete_orders SET status = 'active', updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND status IN ('created', 'paused')`,
        [installment.order_id]
      );
    }
  } catch (error) {
    logger.error('Installment paid hook failed', { error: error.message, internalOrderId });
  }
};

/* ------------------------------------------------------------------ */
/* Overdue sweep — call daily (cron / scheduled job / manual).         */
/* ------------------------------------------------------------------ */
const markOverdue = async () => {
  const result = await db.query(
    `UPDATE order_installments
     SET status = 'overdue', updated_at = CURRENT_TIMESTAMP
     WHERE status = 'due' AND due_date < CURRENT_DATE
     RETURNING order_id`
  );
  const orderIds = [...new Set(result.map((r) => r.order_id))];
  for (const oid of orderIds) {
    await db.query(
      `UPDATE complete_orders SET status = 'paused', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND status = 'active'`,
      [oid]
    );
  }
  return orderIds.length;
};

module.exports = {
  getCapacity,
  updateCapacity,
  getDeliveryAddresses,
  createOrder,
  getMyOrders,
  payInstallment,
  getAllOrders,
  updateOrder,
  handleInstallmentPaid,
  sendOrderConfirmation,
  markOverdue,
  _internals: { computeInstallments, BUILD_DAYS, SECOND_DUE_DAYS },
};
