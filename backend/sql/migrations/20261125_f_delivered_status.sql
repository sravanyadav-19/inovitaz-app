-- ============================================================
-- Migration: 20261125_f_delivered_status
-- Adds 'delivered' — the terminal handover state. Reached only
-- after the order is fully paid (server gates it on every
-- installment being paid); admin clicks "Mark delivered" at
-- in-person handover, which fires the thank-you + receipt mail.
-- Safe to run multiple times.
-- ============================================================

ALTER TABLE complete_orders DROP CONSTRAINT IF EXISTS complete_orders_status_check;
ALTER TABLE complete_orders ADD CONSTRAINT complete_orders_status_check
  CHECK (status IN ('created', 'active', 'paused', 'ready', 'completed', 'delivered', 'cancelled'));
