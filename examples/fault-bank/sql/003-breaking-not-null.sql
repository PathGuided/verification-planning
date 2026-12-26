-- Breaking migration: adds a NOT NULL column with no DEFAULT to a populated table.
ALTER TABLE invoices ADD COLUMN tax_code TEXT NOT NULL;
