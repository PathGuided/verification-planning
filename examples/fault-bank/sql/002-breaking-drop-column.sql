-- Breaking migration: drops currency column still read by prior-version application instances.
ALTER TABLE invoices DROP COLUMN currency;
