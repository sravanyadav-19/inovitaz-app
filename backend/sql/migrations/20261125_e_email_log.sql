-- =====================================================================
-- 20261125_e_email_log.sql
-- Idempotency + audit trail for transactional order emails.
--
-- Why: Razorpay's webhook AND the verify endpoint both fire the
-- post-payment hook for the SAME payment. UNIQUE(order_id, mail_type)
-- lets the mailer claim the send before sending — exactly-once delivery.
-- Run BEFORE deploying the code that writes to this table.
-- =====================================================================

CREATE TABLE IF NOT EXISTS email_log (
  id          SERIAL PRIMARY KEY,
  order_id    INTEGER REFERENCES complete_orders(id) ON DELETE CASCADE,
  mail_type   VARCHAR(50)  NOT NULL,               -- advance_receipt | build_ready | delivered
  recipient   VARCHAR(255) NOT NULL,
  subject     VARCHAR(300),
  status      VARCHAR(20)  NOT NULL DEFAULT 'sending',  -- sending | sent | failed
  error       TEXT,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  sent_at     TIMESTAMPTZ,
  CONSTRAINT email_log_order_type_unique UNIQUE (order_id, mail_type)
);

CREATE INDEX IF NOT EXISTS idx_email_log_order ON email_log(order_id);
