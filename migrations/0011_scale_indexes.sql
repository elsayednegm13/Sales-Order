CREATE INDEX IF NOT EXISTS idx_daily_sheets_updated_at
  ON daily_sheets (updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_daily_sheets_date_id
  ON daily_sheets (sheet_date DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_client_orders_sheet_status_id
  ON client_orders (daily_sheet_id, fulfillment_status, id);

CREATE INDEX IF NOT EXISTS idx_order_items_order_product_id
  ON order_items (client_order_id, product_id, id);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_id
  ON audit_logs (created_at DESC, id DESC);
