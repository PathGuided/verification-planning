import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  analyzeDiffImpact,
  extractDroppedSchemaIdentifiers,
  extractSymbols,
} from '../src/impact.mjs';
import {
  CHANGE_CATEGORIES,
  CHANGE_STATUSES,
  FAILURE_ORIGINS,
  PHASES,
  PRIORITIES,
  RECEIPT_TYPES,
  scaffoldPlan,
  scanChange,
  validatePlan,
} from '../src/index.mjs';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'vp-impact-'));
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
  return dir;
}

function writeRel(root, rel, content) {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

test('extractSymbols extracts exported functions, arrows, and classes across JS/TS, Python, Go, Rust, and Elixir', () => {
  const jsSource = `
// export function commentedOut(a, b) {}
/* export const blockCommented = (x) => x; */
const OPEN_BRACE = '{';
const REGEX_WITH_UNMATCHED_BRACE = /^\s*\{/;
const REGEX_WITH_SLASH_STAR = /[/*]/;
const FAKE_TEMPLATE = \`
export function insideTemplate(a, b) {
  return a + b;
}
\`;

export function add(a, b) {
  return a + b;
}

export default async function fetchInvoice(
  id,
  { includeLines = false } = {},
) {
  return { id, includeLines };
}

export const formatPrice = (cents: number, currency: string = "USD"): string => \`\${cents} \${currency}\`;
export let doubleValue = x => x * 2;

export class BillingClient<T extends { id: string }> {
  constructor(apiKey: string, timeoutMs = 5000) {}
  charge(amount: number) { return amount; }
}

export class EmptyMarker {}

function localCalc(a: Map<string, number>, b: number) { return b; }
export { localCalc, localCalc as calcAlias };
`;
  const jsSymbols = extractSymbols(jsSource, '.ts');
  const byJsName = new Map(jsSymbols.map(s => [s.name, s]));
  assert.equal(byJsName.has('commentedOut'), false);
  assert.equal(byJsName.has('blockCommented'), false);
  assert.equal(byJsName.has('insideTemplate'), false);

  assert.equal(byJsName.get('add')?.arity, 2);
  assert.equal(byJsName.get('add')?.signature, '(a, b)');
  assert.equal(byJsName.get('fetchInvoice')?.arity, 2);
  assert.equal(byJsName.get('fetchInvoice')?.signature, 'async (id, { includeLines = false } = {})');
  assert.equal(byJsName.get('formatPrice')?.arity, 2);
  assert.equal(byJsName.get('doubleValue')?.arity, 1);
  assert.equal(byJsName.get('BillingClient')?.arity, 2);
  assert.equal(byJsName.get('EmptyMarker')?.arity, null);
  assert.equal(byJsName.get('localCalc')?.arity, 2);
  assert.equal(byJsName.get('calcAlias')?.arity, 2);

  // Formatting-only differences normalize to the exact same signature
  const formatted = extractSymbols('export function add(\n  a,\n  b,\n) {\n  return a + b;\n}\n', '.mjs');
  assert.equal(formatted[0].signature, byJsName.get('add').signature);
  assert.equal(formatted[0].arity, byJsName.get('add').arity);

  const pySource = `
"""
def inside_docstring(a, b):
    pass
"""

# def commented_py(x): pass
def _private_helper(x):
    return x

async def compute_tax(amount: float, rate: float = 0.1, *, round_up: bool = False) -> float:
    def nested_inner(y):
        return y
    return amount * rate

class InvoiceLedger:
    """
Unindented docstring line inside class.
    """
    def __init__(self, account_id: str, currency: str = "USD"):
        self.account_id = account_id
`;
  const pySymbols = extractSymbols(pySource, 'py');
  const byPyName = new Map(pySymbols.map(s => [s.name, s]));
  assert.equal(byPyName.has('inside_docstring'), false);
  assert.equal(byPyName.has('commented_py'), false);
  assert.equal(byPyName.has('_private_helper'), false);
  assert.equal(byPyName.has('nested_inner'), false);
  assert.equal(byPyName.get('compute_tax')?.arity, 3);
  assert.ok(byPyName.get('compute_tax')?.signature.startsWith('async '));
  assert.equal(byPyName.get('InvoiceLedger')?.arity, 2);

  const goSource = `package billing

// func CommentedOut(x int) {}
const sample = \`func InsideRawString(x int) {}\`

func helper(a int) int { return a }
func CalculateTotal(a, b int) int { return a + b }
func MapItems[T any](items []T, fn func(T) T) []T { return items }
func (s *Service) Charge(accountId string, cents int64) error { return nil }
`;
  const goSymbols = extractSymbols(goSource, '.go');
  const byGoName = new Map(goSymbols.map(s => [s.name, s]));
  assert.equal(byGoName.has('CommentedOut'), false);
  assert.equal(byGoName.has('InsideRawString'), false);
  assert.equal(byGoName.has('helper'), false);
  assert.equal(byGoName.get('CalculateTotal')?.arity, 2);
  assert.equal(byGoName.get('MapItems')?.arity, 2);
  assert.equal(byGoName.get('Charge')?.arity, 2);

  const rsSource = `
fn private_fn(x: i32) -> i32 { x }
pub fn slice_prefix<'a>(input: &'a str, limit: usize) -> &'a str { &input[..limit] }
pub async fn fetch_ledger(account_id: &str, opts: Options) -> Result<Ledger, Error> { todo!() }
impl Ledger {
    pub fn balance(&self, currency: &str) -> i64 { 0 }
}
`;
  const rsSymbols = extractSymbols(rsSource, '.rs');
  const byRsName = new Map(rsSymbols.map(s => [s.name, s]));
  assert.equal(byRsName.has('private_fn'), false);
  assert.equal(byRsName.get('slice_prefix')?.arity, 2);
  assert.equal(byRsName.get('fetch_ledger')?.arity, 2);
  assert.ok(byRsName.get('fetch_ledger')?.signature.startsWith('async '));
  assert.equal(byRsName.get('balance')?.arity, 1);

  const exSource = `
defmodule Billing.Ledger do
  @doc """
  def inside_doc(a, b)
  """
  defp secret(x), do: x

  def fib(0), do: 0
  def fib(n), do: n

  def charge(account, amount, opts \\\\ []) do
    {account, amount, opts}
  end

  def health do
    :ok
  end
end
`;
  const exSymbols = extractSymbols(exSource, '.ex');
  const byExName = new Map(exSymbols.map(s => [s.name, s]));
  assert.equal(byExName.has('inside_doc'), false);
  assert.equal(byExName.has('secret'), false);
  assert.equal(byExName.get('fib')?.arity, 1);
  assert.equal(byExName.get('charge')?.arity, 3);
  assert.equal(byExName.get('health')?.arity, 0);
});

test('extractDroppedSchemaIdentifiers parses DROP TABLE, DROP COLUMN, RENAME COLUMN, and ALTER TABLE RENAME TO', () => {
  const sql = `
-- +goose Up
-- DROP TABLE commented_out_table;
/* ALTER TABLE invoices DROP COLUMN block_comment_col; */
INSERT INTO audit_log (note) VALUES ('DROP TABLE inside_string_literal');

DROP TABLE IF EXISTS "public"."legacy_sessions", old_tokens CASCADE;
ALTER TABLE invoices
  DROP COLUMN IF EXISTS "legacy_total",
  RENAME COLUMN subtotal_raw TO subtotal_cents;
ALTER TABLE legacy_accounts RENAME TO organizations;

-- +goose Down
ALTER TABLE invoices DROP COLUMN down_only_rollback_col;
`;

  const idents = extractDroppedSchemaIdentifiers(sql);
  const byKey = new Map(idents.map(d => [`${d.ddlKind}:${d.identifier}`, d]));

  assert.equal(byKey.has('drop-table:commented_out_table'), false);
  assert.equal(byKey.has('drop-column:block_comment_col'), false);
  assert.equal(byKey.has('drop-table:inside_string_literal'), false);
  assert.equal(byKey.has('drop-column:down_only_rollback_col'), false);

  assert.deepEqual(byKey.get('drop-table:legacy_sessions'), {
    ddlKind: 'drop-table',
    identifier: 'legacy_sessions',
    table: 'legacy_sessions',
    replacement: null,
  });
  assert.deepEqual(byKey.get('drop-table:old_tokens'), {
    ddlKind: 'drop-table',
    identifier: 'old_tokens',
    table: 'old_tokens',
    replacement: null,
  });
  assert.deepEqual(byKey.get('drop-column:legacy_total'), {
    ddlKind: 'drop-column',
    identifier: 'legacy_total',
    table: 'invoices',
    replacement: null,
  });
  assert.deepEqual(byKey.get('rename-column:subtotal_raw'), {
    ddlKind: 'rename-column',
    identifier: 'subtotal_raw',
    table: 'invoices',
    replacement: 'subtotal_cents',
  });
  assert.deepEqual(byKey.get('rename-table:legacy_accounts'), {
    ddlKind: 'rename-table',
    identifier: 'legacy_accounts',
    table: 'legacy_accounts',
    replacement: 'organizations',
  });
});

test('analyzeDiffImpact catches untouched callers with exact line numbers for signature changes and removed exports', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'src/billing.mjs', `export function calculateInvoice(items) {
  return items.reduce((sum, n) => sum + n, 0);
}

export function legacyFormat(amount) {
  return '$' + amount;
}
`);
    writeRel(dir, 'src/checkout.mjs', `import { calculateInvoice, legacyFormat } from './billing.mjs';

export function buildReceipt(items) {
  // calculateInvoice(items) -- comment line must be ignored
  const total = calculateInvoice(items);
  return legacyFormat(total);
}
`);
    writeRel(dir, 'src/aliased-caller.mjs', `import { calculateInvoice as computeInv } from './billing.mjs';

export function preview(items) {
  return computeInv(items);
}
`);
    writeRel(dir, 'src/unrelated.mjs', `function calculateInvoice(x) { return x; }
export function localOnly() {
  return calculateInvoice(1);
}
`);
    writeRel(dir, 'docs/notes.md', 'Calls calculateInvoice(items) and legacyFormat(total).\n');
    writeRel(dir, 'examples/demo.mjs', 'import { calculateInvoice } from "../src/billing.mjs";\ncalculateInvoice([1]);\n');
    writeRel(dir, 'test/billing.test.mjs', `import { calculateInvoice } from '../src/billing.mjs';
console.log(calculateInvoice([1], 'USD'));
`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    const baseSha = git(dir, 'rev-parse', 'HEAD');

    // Change calculateInvoice arity (1 -> 2) and remove legacyFormat without touching src/checkout.mjs or src/aliased-caller.mjs
    writeRel(dir, 'src/billing.mjs', `export function calculateInvoice(items, currency) {
  const sum = items.reduce((acc, n) => acc + n, 0);
  return currency + ':' + sum;
}
`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'breaking-change');

    const impact = analyzeDiffImpact(dir, { base: baseSha, head: 'HEAD' });

    const sigChange = impact.symbolChanges.find(s => s.symbol === 'calculateInvoice');
    assert.deepEqual(sigChange, {
      file: 'src/billing.mjs',
      symbol: 'calculateInvoice',
      kind: 'signature-changed',
      beforeSignature: '(items)',
      afterSignature: '(items, currency)',
      beforeArity: 1,
      afterArity: 2,
    });

    const removed = impact.symbolChanges.find(s => s.symbol === 'legacyFormat');
    assert.deepEqual(removed, {
      file: 'src/billing.mjs',
      symbol: 'legacyFormat',
      kind: 'removed',
      beforeSignature: '(amount)',
      afterSignature: null,
      beforeArity: 1,
      afterArity: null,
    });

    // Exact line numbers in src/checkout.mjs (line 5 for calculateInvoice, line 1 + line 6 for removed legacyFormat)
    const checkoutCalc = impact.unupdatedCallers.find(
      c => c.callerFile === 'src/checkout.mjs' && c.symbol === 'calculateInvoice',
    );
    assert.ok(checkoutCalc, 'expected untouched caller for calculateInvoice in src/checkout.mjs');
    assert.equal(checkoutCalc.line, 5);
    assert.equal(checkoutCalc.kind, 'signature-changed');
    assert.equal(checkoutCalc.sourceFile, 'src/billing.mjs');
    assert.match(checkoutCalc.snippet, /calculateInvoice\(items\)/);

    // Comment on line 4 must NOT be reported
    assert.equal(
      impact.unupdatedCallers.some(c => c.callerFile === 'src/checkout.mjs' && c.line === 4),
      false,
    );

    // Removed export caught at both import (line 1) and call site (line 6)
    const removedLines = impact.unupdatedCallers
      .filter(c => c.callerFile === 'src/checkout.mjs' && c.symbol === 'legacyFormat')
      .map(c => c.line);
    assert.deepEqual(removedLines, [1, 6]);

    // Aliased caller caught at call site (line 4)
    const aliased = impact.unupdatedCallers.find(
      c => c.callerFile === 'src/aliased-caller.mjs' && c.symbol === 'calculateInvoice',
    );
    assert.ok(aliased, 'expected aliased caller to be detected');
    assert.equal(aliased.line, 4);

    // Local shadow definition, docs, examples, and self-file must NOT be flagged
    assert.equal(impact.unupdatedCallers.some(c => c.callerFile === 'src/unrelated.mjs'), false);
    assert.equal(impact.unupdatedCallers.some(c => c.callerFile === 'docs/notes.md'), false);
    assert.equal(impact.unupdatedCallers.some(c => c.callerFile === 'examples/demo.mjs'), false);
    assert.equal(impact.unupdatedCallers.some(c => c.callerFile === 'src/billing.mjs'), false);

    // Structured changeReceipt & recommendedCheck emitted
    const scopeCR = impact.changeReceipts.find(r => r.category === 'scope-drift');
    assert.ok(scopeCR);
    assert.equal(scopeCR.status, 'blocked');
    assert.ok(impact.recommendedChecks.some(c => c.type === 'used-it' && c.phase === 'merge'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzeDiffImpact flags orphan untested production modules while sparing tested modules and non-code files', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'src/tested.mjs', 'export function formatCurrency(cents) { return cents / 100; }\n');
    writeRel(dir, 'src/barrel-tested.mjs', 'export function computeTaxRate(region) { return region === "CA" ? 0.08 : 0; }\n');
    writeRel(dir, 'src/index.mjs', 'export * from "./barrel-tested.mjs";\n');
    writeRel(dir, 'test/tested.test.mjs', `import { formatCurrency } from '../src/tested.mjs';
import { computeTaxRate } from '../src/index.mjs';
formatCurrency(100);
computeTaxRate('CA');
`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    const baseSha = git(dir, 'rev-parse', 'HEAD');

    // Modify both tested modules, add an untested production module AND an untested generic-basename index module, plus doc & config edits
    writeRel(dir, 'src/tested.mjs', 'export function formatCurrency(cents) { return (cents / 100).toFixed(2); }\n');
    writeRel(dir, 'src/barrel-tested.mjs', 'export function computeTaxRate(region) { return region === "CA" ? 0.09 : 0; }\n');
    writeRel(dir, 'src/orphan-payout.mjs', `export function schedulePayout(accountId, amount) {
  return { accountId, amount };
}
export class PayoutBatch {}
`);
    writeRel(dir, 'src/payments/index.mjs', 'export function settlePayment(id) { return id; }\n');
    writeRel(dir, 'README.md', '# Updated docs\n');
    writeRel(dir, 'config/settings.json', '{"retries": 3}\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'add-orphan-and-edit-tested');

    const impact = analyzeDiffImpact(dir, { base: baseSha, head: 'HEAD' });

    assert.deepEqual(impact.untestedModules, [
      {
        file: 'src/orphan-payout.mjs',
        exportedSymbols: ['schedulePayout', 'PayoutBatch'],
      },
      {
        file: 'src/payments/index.mjs',
        exportedSymbols: ['settlePayment'],
      },
    ]);
    assert.equal(impact.untestedModules.some(m => m.file === 'src/tested.mjs'), false);
    assert.equal(impact.untestedModules.some(m => m.file === 'src/barrel-tested.mjs'), false);
    assert.equal(impact.untestedModules.some(m => m.file === 'README.md'), false);
    assert.equal(impact.untestedModules.some(m => m.file === 'config/settings.json'), false);

    const testCR = impact.changeReceipts.find(r => r.category === 'test-integrity');
    assert.ok(testCR);
    assert.equal(testCR.status, 'attention');
    assert.ok(impact.recommendedChecks.some(c => c.type === 'tried-to-break-it' && c.phase === 'merge'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzeDiffImpact catches dangling SQL references in live app code when migrations drop or rename columns/tables', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'migrations/001_init.sql', `CREATE TABLE invoices (
  id TEXT PRIMARY KEY,
  legacy_total INTEGER,
  old_tax INTEGER
);
CREATE TABLE legacy_sessions (id TEXT PRIMARY KEY);
`);
    writeRel(dir, 'src/db/invoices.mjs', `export function loadInvoices(db, accountId) {
  // legacy_total comment must not trigger
  return db.query(
    'SELECT id, legacy_total, old_tax FROM invoices WHERE account_id = $1',
    [accountId],
  );
}
`);
    writeRel(dir, 'src/db/sessions.mjs', `export function clearExpired(db) {
  return db.query('DELETE FROM legacy_sessions WHERE expired = 1');
}
`);
    writeRel(dir, 'docs/schema.md', 'The legacy_total column was deprecated.\n');
    writeRel(dir, 'examples/query.mjs', 'db.query("SELECT legacy_total FROM invoices");\n');
    writeRel(dir, 'test/invoices.test.mjs', `import { loadInvoices } from '../src/db/invoices.mjs';
import { clearExpired } from '../src/db/sessions.mjs';
// Fixture mentions legacy_total and legacy_sessions
const sql = 'SELECT legacy_total FROM invoices';
void loadInvoices; void clearExpired; void sql;
`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    const baseSha = git(dir, 'rev-parse', 'HEAD');

    // Add destructive migration without updating live app queries
    writeRel(dir, 'migrations/002_drop_legacy.sql', `ALTER TABLE invoices DROP COLUMN IF EXISTS legacy_total;
ALTER TABLE invoices RENAME COLUMN old_tax TO tax_cents;
DROP TABLE IF EXISTS legacy_sessions;
`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'drop-legacy-schema');

    const impact = analyzeDiffImpact(dir, { base: baseSha, head: 'HEAD' });

    const droppedColRef = impact.danglingSchemaRefs.find(
      r => r.codeFile === 'src/db/invoices.mjs' && r.identifier === 'legacy_total',
    );
    assert.deepEqual(droppedColRef, {
      migrationFile: 'migrations/002_drop_legacy.sql',
      ddlKind: 'drop-column',
      identifier: 'legacy_total',
      codeFile: 'src/db/invoices.mjs',
      line: 4,
      snippet: "'SELECT id, legacy_total, old_tax FROM invoices WHERE account_id = $1',",
    });

    const renamedColRef = impact.danglingSchemaRefs.find(
      r => r.codeFile === 'src/db/invoices.mjs' && r.identifier === 'old_tax',
    );
    assert.ok(renamedColRef);
    assert.equal(renamedColRef.ddlKind, 'rename-column');
    assert.equal(renamedColRef.line, 4);

    const droppedTableRef = impact.danglingSchemaRefs.find(
      r => r.codeFile === 'src/db/sessions.mjs' && r.identifier === 'legacy_sessions',
    );
    assert.ok(droppedTableRef);
    assert.equal(droppedTableRef.ddlKind, 'drop-table');
    assert.equal(droppedTableRef.line, 2);

    // Comment line 2, prior migration 001_init.sql, docs, examples, and tests must NOT be flagged
    assert.equal(impact.danglingSchemaRefs.some(r => r.codeFile === 'src/db/invoices.mjs' && r.line === 2), false);
    assert.equal(impact.danglingSchemaRefs.some(r => r.codeFile === 'migrations/001_init.sql'), false);
    assert.equal(impact.danglingSchemaRefs.some(r => r.codeFile === 'docs/schema.md'), false);
    assert.equal(impact.danglingSchemaRefs.some(r => r.codeFile === 'examples/query.mjs'), false);
    assert.equal(impact.danglingSchemaRefs.some(r => r.codeFile === 'test/invoices.test.mjs'), false);

    const schemaCR = impact.changeReceipts.find(r => r.category === 'schema-and-migrations');
    assert.ok(schemaCR);
    assert.equal(schemaCR.status, 'blocked');
    assert.ok(impact.recommendedChecks.some(c => c.type === 'rehearsed-it' && c.phase === 'deploy'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzeDiffImpact produces zero false positives on a clean diff with updated callers, app queries, and tests', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'src/pricing.mjs', `export function computeDiscount(subtotal, percent) {
  return Math.round(subtotal * (percent / 100));
}
`);
    writeRel(dir, 'src/checkout.mjs', `import { computeDiscount } from './pricing.mjs';
export function finalize(subtotal) {
  return subtotal - computeDiscount(subtotal, 10);
}
`);
    writeRel(dir, 'src/db/invoices.mjs', `export function fetchTotals(db) {
  return db.query('SELECT id, legacy_total FROM invoices');
}
`);
    writeRel(dir, 'test/pricing.test.mjs', `import { computeDiscount } from '../src/pricing.mjs';
import { finalize } from '../src/checkout.mjs';
import { fetchTotals } from '../src/db/invoices.mjs';
void computeDiscount; void finalize; void fetchTotals;
`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    const baseSha = git(dir, 'rev-parse', 'HEAD');

    // Change signature AND update ALL callers + update live SQL query + drop old column + keep tests covering everything
    writeRel(dir, 'src/pricing.mjs', `export function computeDiscount(subtotal, percent, maxCap) {
  return Math.min(maxCap, Math.round(subtotal * (percent / 100)));
}
`);
    writeRel(dir, 'src/checkout.mjs', `import { computeDiscount } from './pricing.mjs';
export function finalize(subtotal) {
  return subtotal - computeDiscount(subtotal, 10, 5000);
}
`);
    writeRel(dir, 'src/db/invoices.mjs', `export function fetchTotals(db) {
  return db.query('SELECT id, total_cents FROM invoices');
}
`);
    writeRel(dir, 'migrations/002_drop_legacy.sql', 'ALTER TABLE invoices DROP COLUMN legacy_total;\n');
    writeRel(dir, 'test/pricing.test.mjs', `import { computeDiscount } from '../src/pricing.mjs';
import { finalize } from '../src/checkout.mjs';
import { fetchTotals } from '../src/db/invoices.mjs';
computeDiscount(100, 10, 50);
finalize(100);
void fetchTotals;
`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'clean-coordinated-change');

    const impact = analyzeDiffImpact(dir, { base: baseSha, head: 'HEAD' });
    assert.equal(impact.symbolChanges.length, 1);
    assert.equal(impact.symbolChanges[0].symbol, 'computeDiscount');
    assert.deepEqual(impact.unupdatedCallers, []);
    assert.deepEqual(impact.untestedModules, []);
    assert.deepEqual(impact.danglingSchemaRefs, []);
    assert.deepEqual(impact.changeReceipts, []);
    assert.deepEqual(impact.recommendedChecks, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzeDiffImpact handles workingTree mode, CRLF line endings, deleted modules, and Python/Go callers', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'pkg/tax.go', 'package pkg\r\n\r\nfunc ComputeTax(amount int) int {\r\n\treturn amount / 10\r\n}\r\n');
    writeRel(dir, 'pkg/order.go', 'package pkg\r\n\r\nfunc Total(amount int) int {\r\n\treturn amount + ComputeTax(amount)\r\n}\r\n');
    writeRel(dir, 'pkg/tax_test.go', 'package pkg\r\n\r\nfunc TestTax() { _ = ComputeTax(100) }\r\n');
    writeRel(dir, 'app/legacy_util.py', 'def old_normalize(val):\n    return val.strip()\n');
    writeRel(dir, 'app/handler.py', 'from app.legacy_util import old_normalize\n\ndef handle(x):\n    return old_normalize(x)\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');

    // Working-tree edits: modify Go signature with CRLF, delete Python file, add untracked orphan module
    writeRel(dir, 'pkg/tax.go', 'package pkg\r\n\r\nfunc ComputeTax(amount int, rate int) int {\r\n\treturn amount * rate / 100\r\n}\r\n');
    unlinkSync(join(dir, 'app/legacy_util.py'));
    writeRel(dir, 'app/new_worker.py', 'def run_cleanup(batch_size):\n    return batch_size\n');

    const impact = analyzeDiffImpact(dir, { workingTree: true });
    assert.equal(impact.range.mode, 'working-tree');
    assert.equal(impact.range.head, 'working-tree');

    const goCaller = impact.unupdatedCallers.find(c => c.callerFile === 'pkg/order.go' && c.symbol === 'ComputeTax');
    assert.ok(goCaller, 'expected same-package Go caller to be caught');
    assert.equal(goCaller.line, 4);

    const pyCaller = impact.unupdatedCallers.find(c => c.callerFile === 'app/handler.py' && c.symbol === 'old_normalize');
    assert.ok(pyCaller, 'expected Python caller of deleted module to be caught');
    assert.equal(pyCaller.kind, 'removed');

    assert.deepEqual(impact.untestedModules, [
      { file: 'app/new_worker.py', exportedSymbols: ['run_cleanup'] },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzeDiffImpact emits schema-valid changeReceipts and recommendedChecks that merge cleanly into scaffoldPlan', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'package.json', JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }));
    writeRel(dir, 'src/core.mjs', 'export function calc(a) { return a; }\n');
    writeRel(dir, 'src/caller.mjs', 'import { calc } from "./core.mjs";\nexport function run() { return calc(1); }\n');
    writeRel(dir, 'src/repo.mjs', 'export function query(db) { return db.query("SELECT old_col FROM items"); }\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    const baseSha = git(dir, 'rev-parse', 'HEAD');

    writeRel(dir, 'src/core.mjs', 'export function calc(a, b) { return a + b; }\n');
    writeRel(dir, 'migrations/002_drop.sql', 'ALTER TABLE items DROP COLUMN old_col;\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'candidate');

    const impact = analyzeDiffImpact(dir, { base: baseSha, head: 'HEAD' });
    const validReceiptIds = new Set(RECEIPT_TYPES.map(r => r.id));

    assert.equal(impact.changeReceipts.length, 3);
    for (const cr of impact.changeReceipts) {
      assert.match(cr.id, /^CR-[1-9]\d*$/);
      assert.ok(CHANGE_CATEGORIES.includes(cr.category), `invalid category: ${cr.category}`);
      assert.ok(CHANGE_STATUSES.includes(cr.status), `invalid status: ${cr.status}`);
      assert.ok(cr.summary.length > 0);
      for (const item of cr.items || []) {
        assert.equal(item.includes(dir), false, 'must not leak host-local temp path');
      }
    }

    assert.equal(impact.recommendedChecks.length, 3);
    for (const rc of impact.recommendedChecks) {
      assert.ok(PHASES.includes(rc.phase));
      assert.ok(validReceiptIds.has(rc.type), `invalid receipt type: ${rc.type}`);
      assert.ok(PRIORITIES.includes(rc.priority));
      assert.ok(FAILURE_ORIGINS.includes(rc.origin));
      assert.ok(rc.title.length > 0 && rc.title.length <= 160);
      assert.ok(rc.failureHypothesis.length > 0);
      for (const p of rc.scopePaths) {
        assert.equal(/^(?:[\\/]|~|[A-Za-z]:[\\/])/.test(p), false, `scopePath must be relative: ${p}`);
      }
    }

    // Merge into scanChange + scaffoldPlan and verify validatePlan passes with 0 errors
    const scan = scanChange(dir, { base: baseSha, head: 'HEAD' });
    const nextCrStart = scan.recommendations.changeReceipts.length + 1;
    for (let i = 0; i < impact.changeReceipts.length; i += 1) {
      scan.recommendations.changeReceipts.push({
        ...impact.changeReceipts[i],
        id: `CR-${nextCrStart + i}`,
      });
    }
    for (const check of impact.recommendedChecks) {
      if (check.phase === 'deploy') scan.recommendations.deployReceipts.push(check);
      else scan.recommendations.mergeReceipts.push(check);
    }

    const plan = scaffoldPlan(scan);
    const validation = validatePlan(plan);
    assert.equal(validation.ok, true, JSON.stringify(validation.problems));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzeDiffImpact handles empty diff cleanly and rejects non-git directories', () => {
  const dir = makeTempRepo();
  const nonGitDir = mkdtempSync(join(tmpdir(), 'vp-impact-nongit-'));
  try {
    writeRel(dir, 'src/only.mjs', 'export function ok() { return true; }\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'init');

    const empty = analyzeDiffImpact(dir);
    assert.deepEqual(empty.symbolChanges, []);
    assert.deepEqual(empty.unupdatedCallers, []);
    assert.deepEqual(empty.untestedModules, []);
    assert.deepEqual(empty.danglingSchemaRefs, []);
    assert.deepEqual(empty.changeReceipts, []);
    assert.deepEqual(empty.recommendedChecks, []);

    assert.throws(() => analyzeDiffImpact(nonGitDir), /git/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(nonGitDir, { recursive: true, force: true });
  }
});
