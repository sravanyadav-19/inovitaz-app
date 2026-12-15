/**
 * One-off utility — send the Mail 08 "Bundle Thank-You" retroactively for
 * historical paid docs-bundle orders (orders that completed before Mail 08 shipped).
 *
 * Usage (run from anywhere):
 *   node backend/scripts/send-bundle-thanks.js        -> list the 10 most recent paid bundle orders
 *   node backend/scripts/send-bundle-thanks.js 12     -> send the thank-you for internal order #12
 *
 * Uses the SAME mail function as production (sendBundleThanksMail in
 * payment.controller.js), the SAME database (DB_* in backend/.env) and the
 * SAME mail transport (SMTP_* or BREVO_API_KEY in backend/.env).
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

// The CTA inside the mail must point at the live site, even when run from a dev machine.
if (!process.env.FRONTEND_URL || process.env.FRONTEND_URL.includes('localhost')) {
  process.env.FRONTEND_URL = 'https://www.inovitaz.in';
}

const db = require('../src/config/db');
const { sendBundleThanksMail } = require('../src/controllers/payment.controller');

const LIST_SQL = `
  SELECT o.id, u.name, u.email, o.amount, o.paid_at,
         COALESCE(string_agg(p.title, ' · ' ORDER BY p.title), 'Docs Bundle') AS bundles
  FROM orders o
  JOIN users u ON u.id = o.user_id
  LEFT JOIN order_items oi ON oi.order_id = o.id
  LEFT JOIN projects p ON p.id = oi.project_id
  WHERE o.status = 'paid'
    AND NOT EXISTS (SELECT 1 FROM build_requests br WHERE br.advance_order_id = o.id)
    AND NOT EXISTS (SELECT 1 FROM order_installments oi2 WHERE oi2.order_id = o.id)
  GROUP BY o.id, u.name, u.email, o.amount, o.paid_at
  ORDER BY o.paid_at DESC NULLS LAST
  LIMIT 10`;

const smtpReady = () =>
  Boolean((process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) || process.env.BREVO_API_KEY);

(async () => {
  const arg = process.argv[2];

  /* ---- list mode ---------------------------------------------------- */
  if (!arg) {
    const rows = await db.query(LIST_SQL);
    if (!rows.length) {
      console.log('No paid docs-bundle orders found.');
    } else {
      console.log('\nRecent paid docs-bundle orders (newest first):\n');
      for (const r of rows) {
        const rupees = (Number(r.amount) / 100).toFixed(2);
        const when = r.paid_at ? new Date(r.paid_at).toLocaleString('en-IN') : '—';
        console.log(`  #${r.id}  ${r.name} <${r.email}>  Rs.${rupees}  ${when}`);
        console.log(`      ${r.bundles}`);
      }
      console.log('\nSend a thank-you:  node backend/scripts/send-bundle-thanks.js <id>\n');
    }
    await db.pool.end();
    return;
  }

  /* ---- send mode ---------------------------------------------------- */
  const orderId = Number(arg);
  if (!Number.isInteger(orderId) || orderId <= 0) {
    console.error(`Invalid order id: ${arg}`);
    process.exit(1);
  }

  if (!smtpReady()) {
    console.error(
      'No mail transport configured in backend/.env — the mail would only be logged, not sent.\n' +
        'Copy the SMTP_* (or BREVO_API_KEY) values from your Render environment into backend/.env first.'
    );
    process.exit(1);
  }

  console.log(`Sending bundle thank-you for order #${orderId} ...`);
  const sent = await sendBundleThanksMail(orderId);
  if (sent) {
    console.log('Sent. Check the buyer inbox (and the server logs line "Bundle thank-you mail sent").');
  } else {
    console.log(`Skipped — order #${orderId} is not a plain docs-bundle order (build advance / installment) or has no email.`);
  }
  await db.pool.end();
  process.exit(sent ? 0 : 1);
})().catch((err) => {
  console.error('Failed:', err.message);
  process.exit(1);
});
