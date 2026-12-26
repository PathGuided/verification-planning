INSERT INTO accounts (id, name, plan) VALUES
  ('acct-a', 'Acme Widgets', 'pro'),
  ('acct-b', 'Northwind Labs', 'standard');

INSERT INTO invoices (id, account_id, billing_month, kind, cents, currency) VALUES
  ('INV-1', 'acct-a', '2026-11', 'charge', 10000, 'USD'),
  ('INV-2', 'acct-a', '2026-11', 'charge', 25000, 'USD'),
  ('INV-3', 'acct-a', '2026-11', 'refund', 5000, 'USD'),
  ('INV-4', 'acct-a', '2026-11', 'charge', 1000, 'USD'),
  ('INV-OLD', 'acct-a', '2026-10', 'charge', 9900, 'USD'),
  ('INV-B1', 'acct-b', '2026-11', 'charge', 7700, 'USD');
