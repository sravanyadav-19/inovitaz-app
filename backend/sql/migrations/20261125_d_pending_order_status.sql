-- ============================================================
-- Migration: 20261125_d_pending_order_status
-- Orders are now BORN as 'created' (advance not yet paid) and flip
-- to 'active' only when installment 1 is paid — the payment moment
-- is the slot-allocation moment. The CHECK constraint must allow it.
-- Safe to run multiple times.
-- ============================================================

ALTER TABLE complete_orders DROP CONSTRAINT IF EXISTS complete_orders_status_check;
ALTER TABLE complete_orders ADD CONSTRAINT complete_orders_status_check
  CHECK (status IN ('created', 'active', 'paused', 'ready', 'completed', 'cancelled'));
