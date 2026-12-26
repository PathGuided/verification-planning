// Tiny runnable invoice export service used by the offline demo and tests.
// Supports `mode: 'buggy'` (auth bypass, positive refunds, N+1 queries, swallowed error)
// and `mode: 'fixed'` (enforces account isolation, negative refunds, 1 batched query, clean errors).
import { appendFileSync } from 'node:fs';

function emit(event) {
  const file = process.env.VERIFICATION_TELEMETRY_FILE;
  if (file) appendFileSync(file, `${JSON.stringify(event)}\n`);
}

export function createFixtureDb(invoiceCount = 4) {
  const invoices = [
    { id: 'INV-1', accountId: 'acct-a', month: '2026-11', kind: 'charge', cents: 10000, currency: 'USD' },
    { id: 'INV-2', accountId: 'acct-a', month: '2026-11', kind: 'charge', cents: 25000, currency: 'USD' },
    { id: 'INV-3', accountId: 'acct-a', month: '2026-11', kind: 'refund', cents: 5000, currency: 'USD' },
    { id: 'INV-OLD', accountId: 'acct-a', month: '2026-10', kind: 'charge', cents: 9900, currency: 'USD' },
    { id: 'INV-B1', accountId: 'acct-b', month: '2026-11', kind: 'charge', cents: 7700, currency: 'USD' },
  ];
  for (let i = 4; i <= invoiceCount; i += 1) {
    invoices.push({ id: `INV-${i}`, accountId: 'acct-a', month: '2026-11', kind: 'charge', cents: 1000, currency: 'USD' });
  }
  return {
    query(sql, filter) {
      emit({ kind: 'db.query', sql, duration_ms: 0.4 });
      return invoices.filter(filter);
    },
  };
}

export function exportInvoices(db, { callerAccountId, targetAccountId, month }, { mode = 'fixed' } = {}) {
  emit({ kind: 'span', name: 'exportInvoices.authz', duration_ms: 0.2 });
  if (mode !== 'buggy' && callerAccountId !== targetAccountId) {
    return { status: 404, body: '', rows: [] };
  }

  let rows;
  if (mode === 'buggy') {
    const ids = db.query('SELECT id FROM invoices WHERE account_id = $1 AND month = $2', r => r.accountId === targetAccountId && r.month === month);
    rows = ids.map(stub => db.query(`SELECT * FROM invoices WHERE id = '${stub.id}'`, r => r.id === stub.id)[0]);
    // Buggy swallowed error: logs an error on refunds while still returning 200.
    for (const r of rows) {
      if (r.kind === 'refund') {
        console.error(JSON.stringify({ level: 'error', msg: 'refund sign normalizer fell back to positive amount', invoiceId: r.id }));
      }
    }
  } else {
    rows = db.query('SELECT id, kind, cents, currency FROM invoices WHERE account_id = $1 AND month = $2', r => r.accountId === targetAccountId && r.month === month);
  }

  const lines = ['id,amount_cents,currency'];
  let totalCents = 0;
  for (const row of rows) {
    const signed = row.kind === 'refund' && mode !== 'buggy' ? -Math.abs(row.cents) : Math.abs(row.cents);
    totalCents += signed;
    lines.push(`${row.id},${signed},${row.currency}`);
  }
  emit({ kind: 'metric', name: 'exported_rows', value: rows.length });
  return { status: 200, body: `${lines.join('\n')}\n`, rows, totalCents };
}
