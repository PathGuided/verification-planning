// Minimal billing CSV export module for execution-graded fault-bank evaluation.
// Clean baseline enforces account ownership, negative refunds, and 1 batched query.
import { appendFileSync } from 'node:fs';

function emitTelemetry(event) {
  const file = process.env.VERIFICATION_TELEMETRY_FILE;
  if (file) appendFileSync(file, `${JSON.stringify(event)}\n`, 'utf8');
}

export function createBillingStore(extraCharges = 0) {
  const rows = [
    { id: 'INV-1', accountId: 'acct-a', month: '2026-11', kind: 'charge', cents: 10000, currency: 'USD' },
    { id: 'INV-2', accountId: 'acct-a', month: '2026-11', kind: 'charge', cents: 25000, currency: 'USD' },
    { id: 'INV-3', accountId: 'acct-a', month: '2026-11', kind: 'refund', cents: 5000, currency: 'USD' },
    { id: 'INV-4', accountId: 'acct-a', month: '2026-11', kind: 'charge', cents: 1000, currency: 'USD' },
    { id: 'INV-OLD', accountId: 'acct-a', month: '2026-10', kind: 'charge', cents: 9900, currency: 'USD' },
    { id: 'INV-B1', accountId: 'acct-b', month: '2026-11', kind: 'charge', cents: 7700, currency: 'USD' },
  ];
  for (let i = 0; i < extraCharges; i += 1) {
    rows.push({
      id: `INV-EXTRA-${i + 1}`,
      accountId: 'acct-a',
      month: '2026-11',
      kind: 'charge',
      cents: 500,
      currency: 'USD',
    });
  }
  return {
    query(sql, predicate) {
      emitTelemetry({ kind: 'db.query', sql, duration_ms: 0.3 });
      return rows.filter(predicate);
    },
  };
}

export function authorizeExport(callerAccountId, targetAccountId) {
  emitTelemetry({ kind: 'span', name: 'billing.export.authz', duration_ms: 0.1 });
  return Boolean(callerAccountId) && callerAccountId === targetAccountId;
}

export function loadMonthlyInvoices(store, targetAccountId, month) {
  return store.query(
    'SELECT id, kind, cents, currency FROM invoices WHERE account_id = $1 AND month = $2',
    row => row.accountId === targetAccountId && row.month === month,
  );
}

export function signedInvoiceCents(row) {
  return row.kind === 'refund' ? -Math.abs(row.cents) : Math.abs(row.cents);
}

export function exportAccountCsv(store, { callerAccountId, targetAccountId, month }) {
  if (!authorizeExport(callerAccountId, targetAccountId)) {
    return { status: 404, body: '', rows: [], totalCents: 0 };
  }

  const rows = loadMonthlyInvoices(store, targetAccountId, month);
  const lines = ['id,amount_cents,currency'];
  let totalCents = 0;
  for (const row of rows) {
    const amount = signedInvoiceCents(row);
    totalCents += amount;
    lines.push(`${row.id},${amount},${row.currency}`);
  }
  emitTelemetry({ kind: 'metric', name: 'exported_rows', value: rows.length });
  return { status: 200, body: `${lines.join('\n')}\n`, rows, totalCents };
}
