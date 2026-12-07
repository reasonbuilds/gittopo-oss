-- Initial audit and webhook schema
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  action TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE webhook_events (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL,
  payload_type TEXT NOT NULL,
  CONSTRAINT fk_webhook_subscription FOREIGN KEY (subscription_id) REFERENCES subscriptions(id)
);
