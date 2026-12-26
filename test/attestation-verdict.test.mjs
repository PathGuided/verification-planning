import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  canonicalJson,
  createExecutionReceipt,
  exportInTotoTestResult,
  exportSlsaVsa,
  gateDefinitionDigest,
  generateSigningKeyPair,
  IN_TOTO_STATEMENT_TYPE,
  IN_TOTO_TEST_RESULT_PREDICATE_TYPE,
  RECEIPT_SCHEMA,
  sha256Hex,
  SLSA_VSA_PREDICATE_TYPE,
  verifyExecutionReceipt,
} from '../src/attestation.mjs';
import { validatePlan } from '../src/plan.mjs';
import { falsifyCheck, runWithTelemetry } from '../src/runner.mjs';
import { buildSafetyContract, decideDeploySafety, SAFETY_CONTRACT_SCHEMA } from '../src/verdict.mjs';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true }).trim();
}

function cleanupDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function makeTempRepo(prefix = 'vp-attest-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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

function makeValidPlan({
  baseSha = null,
  headSha = null,
  scopePaths = ['src/billing.mjs'],
  command = `"${process.execPath}" test/billing.test.mjs`,
  includeDeployGate = false,
  includePostDeployGate = false,
  excludedChecks = [],
  capabilityGaps = [],
  changeReceipts = [],
} = {}) {
  const claims = [
    {
      id: 'CL-1',
      statement: 'Invoice total calculation returns exact integer cents and rejects negative quantities.',
      phase: 'merge',
      priority: 'must-ship',
      requirements: ['AC-1'],
      failureHypotheses: ['FH-1'],
      gates: ['EV-1'],
    },
  ];
  const failureHypotheses = [
    {
      id: 'FH-1',
      statement: 'Negative quantities or rounding drift produce wrong totals.',
      origin: 'diff',
      claims: ['CL-1'],
      gates: ['EV-1'],
    },
  ];
  const gates = [
    {
      id: 'EV-1',
      title: 'Billing calculation matches hand-worked fixtures',
      type: 'compared-it',
      kind: 'focused-check',
      description: 'Compare calculated totals against hand-worked fixtures and reject negative quantities.',
      command,
      environment: 'Local isolated checkout',
      independence: 'Hand-worked fixtures independent of implementation.',
      effects: 'Read-only check; leaves tracked files clean.',
      authorization: 'Local check only',
      artifact: 'evidence/ev-1.json',
      phase: 'merge',
      required: true,
      ...(scopePaths ? { scopePaths } : {}),
      claims: ['CL-1'],
      rejects: ['FH-1'],
      status: 'planned',
    },
  ];

  if (includeDeployGate) {
    claims.push({
      id: 'CL-2',
      statement: 'Schema migration applies cleanly on a disposable copy without locking or breaking existing rows.',
      phase: 'deploy',
      priority: 'must-ship',
      requirements: ['AC-2'],
      failureHypotheses: ['FH-2'],
      gates: ['EV-2'],
    });
    failureHypotheses.push({
      id: 'FH-2',
      statement: 'Migration fails on populated rows or breaks rolling compatibility.',
      origin: 'diff',
      claims: ['CL-2'],
      gates: ['EV-2'],
    });
    gates.push({
      id: 'EV-2',
      title: 'Disposable migration rehearsal succeeds on seeded copy',
      type: 'rehearsed-it',
      kind: 'deploy-rehearsal',
      description: 'Apply migration on disposable copy and verify backward-compatible read.',
      command: `"${process.execPath}" test/rehearse-migration.mjs`,
      environment: 'Disposable local DB copy',
      independence: 'Seeded fixture rows written prior to migration.',
      effects: 'Disposable temp state only.',
      authorization: 'Release operator',
      artifact: 'evidence/ev-2.json',
      phase: 'deploy',
      required: true,
      scopePaths: ['migrations/002_add_memo.sql'],
      claims: ['CL-2'],
      rejects: ['FH-2'],
      status: 'pending',
    });
  }

  if (includePostDeployGate) {
    claims.push({
      id: 'CL-3',
      statement: 'First production traffic completes with zero 5xx responses.',
      phase: 'post-deploy',
      priority: 'important',
      requirements: ['AC-3'],
      failureHypotheses: ['FH-3'],
      gates: ['EV-3'],
    });
    failureHypotheses.push({
      id: 'FH-3',
      statement: 'Production environment missing config causes runtime failures.',
      origin: 'diff',
      claims: ['CL-3'],
      gates: ['EV-3'],
    });
    gates.push({
      id: 'EV-3',
      title: 'Post-deploy production health watch',
      type: 'watched-it',
      kind: 'post-deploy-observation',
      description: 'Watch production metrics and logs for 15 minutes after release.',
      command: 'echo "observe production health"',
      environment: 'Production read-only',
      independence: 'External telemetry dashboards.',
      effects: 'Read-only observation.',
      authorization: 'Release operator',
      artifact: 'evidence/ev-3.json',
      phase: 'post-deploy',
      required: true,
      claims: ['CL-3'],
      rejects: ['FH-3'],
      status: 'pending',
    });
  }

  const plan = {
    version: 2,
    subject: {
      mode: 'diff-review',
      ...(baseSha ? { base: baseSha } : {}),
      ...(headSha ? { head: headSha } : {}),
      repository: '.',
    },
    context: { summary: 'Adversarial verification-planning test repository.' },
    posture: {
      risk: 'high',
      rationale: 'Billing logic and optional migration verification.',
      changeTypes: ['core-logic'],
      boundaries: ['billing'],
      impacts: ['invoices'],
      requiredLayers: includeDeployGate ? ['compared-it', 'rehearsed-it'] : ['compared-it'],
      independence: ['hand-worked fixtures'],
      environments: includeDeployGate ? ['local isolated checkout', 'disposable copy'] : ['local isolated checkout'],
      reversibility: 'easy',
      uncertainty: 'low',
      qaMode: 'automated',
    },
    claims,
    failureHypotheses,
    gates,
    ...(changeReceipts.length ? { changeReceipts } : {}),
    ...(excludedChecks.length ? { excludedChecks } : {}),
    ...(capabilityGaps.length ? { capabilityGaps } : {}),
  };

  const check = validatePlan(plan);
  assert.equal(check.ok, true, `Fixture plan must be structurally valid: ${JSON.stringify(check.problems)}`);
  return plan;
}

function setupBillingRepo() {
  const dir = makeTempRepo();
  writeRel(dir, 'package.json', JSON.stringify({ name: 'billing-demo', type: 'module', scripts: { test: 'node test/billing.test.mjs' } }, null, 2));
  writeRel(dir, 'src/billing.mjs', `export function totalCents(items) {
  return items.reduce((sum, item) => sum + item.qty * item.unitCents, 0);
}
`);
  writeRel(dir, 'test/billing.test.mjs', `import assert from 'node:assert/strict';
import { totalCents } from '../src/billing.mjs';
assert.equal(totalCents([{ qty: 2, unitCents: 150 }]), 300);
assert.throws(() => totalCents([{ qty: -1, unitCents: 150 }]), /negative/i);
console.log('billing ok');
`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'base: missing negative quantity guard');
  const baseSha = git(dir, 'rev-parse', 'HEAD');

  // Fix on candidate commit
  writeRel(dir, 'src/billing.mjs', `export function totalCents(items) {
  let total = 0;
  for (const item of items) {
    if (item.qty < 0) throw new RangeError('Negative quantity rejected');
    total += item.qty * item.unitCents;
  }
  return total;
}
`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'head: reject negative quantities');
  const headSha = git(dir, 'rev-parse', 'HEAD');

  return { dir, baseSha, headSha };
}

test('canonicalJson, sha256Hex, and gateDefinitionDigest are deterministic and catch contract mutations', () => {
  assert.equal(
    canonicalJson({ z: 1, a: { d: 4, b: [3, { y: 2, x: 1 }] }, skip: undefined }),
    '{"a":{"b":[3,{"x":1,"y":2}],"d":4},"z":1}',
  );
  assert.equal(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );

  const plan = makeValidPlan();
  const gate = plan.gates[0];
  const d1 = gateDefinitionDigest(gate, plan);

  // Mutable execution fields must NOT alter the gate contract digest.
  const withStatus = { ...gate, status: 'passed', proof: 'observed 300 cents', observedCommit: 'deadbeef' };
  assert.equal(gateDefinitionDigest(withStatus, plan), d1);

  // Weakening command, toggling required, or weakening linked claim statement MUST alter the digest.
  assert.notEqual(gateDefinitionDigest({ ...gate, command: 'echo ok' }, plan), d1);
  assert.notEqual(gateDefinitionDigest({ ...gate, required: false }, plan), d1);
  assert.notEqual(gateDefinitionDigest({ ...gate, scopePaths: ['README.md'] }, plan), d1);

  const weakenedPlan = structuredClone(plan);
  weakenedPlan.claims[0].statement = 'Something trivial.';
  assert.notEqual(gateDefinitionDigest(gate, weakenedPlan), d1);

  const downgradedPlan = structuredClone(plan);
  downgradedPlan.claims[0].priority = 'nice-to-have';
  assert.notEqual(gateDefinitionDigest(gate, downgradedPlan), d1);
});

test('hand-typed gate.status = "passed" with NO execution receipt fails closed as UNSAFE (unattested-gate)', () => {
  const { dir, baseSha, headSha } = setupBillingRepo();
  try {
    const plan = makeValidPlan({ baseSha, headSha });
    // Adversary hand-edits the plan JSON to claim the gate passed!
    plan.gates[0].status = 'passed';
    plan.gates[0].observedCommit = headSha;
    plan.gates[0].proof = 'Looks good, tested manually and passed!';
    plan.gates[0].boundary = 'Local test only.';
    plan.gates[0].falsified = { observed: true, fault: 'manual claim', result: 'manual claim' };

    const decision = decideDeploySafety({
      plan,
      receipts: [],
      repoDir: dir,
      base: baseSha,
      head: headSha,
    });

    assert.equal(decision.verdict, 'UNSAFE');
    assert.equal(decision.safeToMerge, false);
    assert.equal(decision.safeToDeploy, false);
    assert.equal(decision.exitCode, 1);
    assert.equal(decision.evidenceSummary.unattestedGates, 1);
    assert.ok(decision.blockers.some(b => b.code === 'unattested-gate' && b.gateId === 'EV-1'));
  } finally {
    cleanupDir(dir);
  }
});

test('tampered receipt byte or modified/deleted artifact file on disk fails closed as UNSAFE', async () => {
  const { dir, baseSha, headSha } = setupBillingRepo();
  try {
    const plan = makeValidPlan({ baseSha, headSha });
    const gate = plan.gates[0];
    const runResult = await runWithTelemetry({ shellCommand: gate.command, cwd: dir });
    const falsification = await falsifyCheck({ repoDir: dir, base: baseSha, head: headSha, shellCommand: gate.command });

    writeRel(dir, 'evidence/ev-1.json', JSON.stringify({ gate: gate.id, ok: true, rows: 10 }, null, 2));
    const receipt = createExecutionReceipt({
      gate,
      plan,
      repoDir: dir,
      headSha,
      baseSha,
      runResult,
      artifactPath: 'evidence/ev-1.json',
      falsification,
    });

    // Baseline verification succeeds
    assert.equal(verifyExecutionReceipt(receipt, { plan, gate, artifactBaseDir: dir }).valid, true);

    // Attack 1: Tamper a single byte inside receipt payload
    const byteTampered = structuredClone(receipt);
    byteTampered.execution.durationMs += 1;
    const v1 = verifyExecutionReceipt(byteTampered, { plan, gate, artifactBaseDir: dir });
    assert.equal(v1.valid, false);
    assert.match(v1.errors.join('; '), /receiptDigest mismatch/);

    const d1 = decideDeploySafety({ plan, receipts: [byteTampered], repoDir: dir, base: baseSha, head: headSha });
    assert.equal(d1.verdict, 'UNSAFE');
    assert.equal(d1.exitCode, 1);
    assert.equal(d1.evidenceSummary.tamperedReceipts, 1);
    assert.ok(d1.blockers.some(b => b.code === 'tampered-receipt' && b.gateId === 'EV-1'));

    // Attack 2: Inject an extra field into receipt
    const extraField = { ...structuredClone(receipt), injected: 'bypass' };
    assert.equal(verifyExecutionReceipt(extraField, { plan, gate, artifactBaseDir: dir }).valid, false);

    // Attack 3: Modify artifact file on disk after receipt creation
    writeRel(dir, 'evidence/ev-1.json', JSON.stringify({ gate: gate.id, ok: true, rows: 999 }, null, 2));
    const v2 = verifyExecutionReceipt(receipt, { plan, gate, artifactBaseDir: dir });
    assert.equal(v2.valid, false);
    assert.match(v2.errors.join('; '), /artifact SHA-256 mismatch/);

    const d2 = decideDeploySafety({ plan, receipts: [receipt], repoDir: dir, base: baseSha, head: headSha });
    assert.equal(d2.verdict, 'UNSAFE');
    assert.equal(d2.exitCode, 1);
    assert.equal(d2.evidenceSummary.tamperedReceipts, 1);
    assert.ok(d2.blockers.some(b => b.code === 'tampered-receipt' && /artifact SHA-256 mismatch/.test(b.message)));

    // Attack 4: Delete artifact file on disk
    unlinkSync(join(dir, 'evidence/ev-1.json'));
    const v3 = verifyExecutionReceipt(receipt, { plan, gate, artifactBaseDir: dir });
    assert.equal(v3.valid, false);
    assert.match(v3.errors.join('; '), /artifact file missing on disk/);
  } finally {
    cleanupDir(dir);
  }
});

test('weakening gate command after receipt creation fails closed as UNSAFE (gate-definition-changed)', async () => {
  const { dir, baseSha, headSha } = setupBillingRepo();
  try {
    const plan = makeValidPlan({ baseSha, headSha });
    const gate = plan.gates[0];
    const runResult = await runWithTelemetry({ shellCommand: gate.command, cwd: dir });
    const falsification = await falsifyCheck({ repoDir: dir, base: baseSha, head: headSha, shellCommand: gate.command });

    const receipt = createExecutionReceipt({
      gate,
      plan,
      repoDir: dir,
      headSha,
      baseSha,
      runResult,
      falsification,
    });

    // Adversary weakens gate.command after creating receipt!
    const weakenedPlan = structuredClone(plan);
    weakenedPlan.gates[0].command = `"${process.execPath}" -e "console.log('always green')"`;

    const decision = decideDeploySafety({
      plan: weakenedPlan,
      receipts: [receipt],
      repoDir: dir,
      base: baseSha,
      head: headSha,
    });

    assert.equal(decision.verdict, 'UNSAFE');
    assert.equal(decision.safeToMerge, false);
    assert.equal(decision.safeToDeploy, false);
    assert.equal(decision.exitCode, 1);
    assert.ok(decision.blockers.some(b => b.code === 'gate-definition-changed' && b.gateId === 'EV-1'));
  } finally {
    cleanupDir(dir);
  }
});

test('Ed25519 and HMAC-SHA256 signatures pass with valid key and fail closed on wrong key, forgery, stripping, or alg confusion', async () => {
  const { dir, baseSha, headSha } = setupBillingRepo();
  try {
    const plan = makeValidPlan({ baseSha, headSha });
    const gate = plan.gates[0];
    const runResult = await runWithTelemetry({ shellCommand: gate.command, cwd: dir });
    const falsification = await falsifyCheck({ repoDir: dir, base: baseSha, head: headSha, shellCommand: gate.command });

    const goodKeys = generateSigningKeyPair();
    const otherKeys = generateSigningKeyPair();

    const signedReceipt = createExecutionReceipt({
      gate,
      plan,
      repoDir: dir,
      headSha,
      baseSha,
      runResult,
      falsification,
      signingKey: goodKeys.privateKeyPem,
      keyId: 'ci-ed25519-key-1',
    });

    assert.equal(signedReceipt.signature.algorithm, 'ed25519');
    assert.equal(signedReceipt.signature.keyId, 'ci-ed25519-key-1');

    // Valid Ed25519 key -> SAFE
    const goodDecision = decideDeploySafety({
      plan,
      receipts: [signedReceipt],
      repoDir: dir,
      base: baseSha,
      head: headSha,
      publicKey: goodKeys.publicKeyPem,
      requireSignature: true,
    });
    assert.equal(goodDecision.verdict, 'SAFE');
    assert.equal(goodDecision.exitCode, 0);

    // Wrong Ed25519 public key -> UNSAFE
    const wrongKeyDecision = decideDeploySafety({
      plan,
      receipts: [signedReceipt],
      repoDir: dir,
      base: baseSha,
      head: headSha,
      publicKey: otherKeys.publicKeyPem,
      requireSignature: true,
    });
    assert.equal(wrongKeyDecision.verdict, 'UNSAFE');
    assert.equal(wrongKeyDecision.exitCode, 1);
    assert.ok(wrongKeyDecision.blockers.some(b => b.code === 'tampered-receipt'));

    // Forged Ed25519 signature bytes -> UNSAFE
    const forgedSig = structuredClone(signedReceipt);
    forgedSig.signature.value = Buffer.alloc(64, 0xaa).toString('base64');
    const forgedCheck = verifyExecutionReceipt(forgedSig, {
      plan,
      gate,
      publicKey: goodKeys.publicKeyPem,
      requireSignature: true,
    });
    assert.equal(forgedCheck.valid, false);
    assert.match(forgedCheck.errors.join('; '), /ed25519 signature verification failed/);

    // Stripped signature when requireSignature: true -> UNSAFE
    const stripped = structuredClone(signedReceipt);
    delete stripped.signature;
    const strippedDecision = decideDeploySafety({
      plan,
      receipts: [stripped],
      repoDir: dir,
      base: baseSha,
      head: headSha,
      publicKey: goodKeys.publicKeyPem,
      requireSignature: true,
    });
    assert.equal(strippedDecision.verdict, 'UNSAFE');
    assert.ok(strippedDecision.blockers.some(b => /missing required signature/.test(b.message)));

    // HMAC-SHA256 signing & verification + algorithm confusion resistance
    const hmacReceipt = createExecutionReceipt({
      gate,
      plan,
      repoDir: dir,
      headSha,
      baseSha,
      runResult,
      falsification,
      signingKey: 'super-secret-hmac-key',
      keyId: 'hmac-1',
    });
    assert.equal(hmacReceipt.signature.algorithm, 'hmac-sha256');
    assert.equal(verifyExecutionReceipt(hmacReceipt, { plan, gate, hmacSecret: 'super-secret-hmac-key', requireSignature: true }).valid, true);
    assert.equal(verifyExecutionReceipt(hmacReceipt, { plan, gate, hmacSecret: 'wrong-secret', requireSignature: true }).valid, false);
    // Algorithm confusion: verifier expects Ed25519 publicKey, receives HMAC-signed receipt -> FAIL CLOSED
    assert.equal(verifyExecutionReceipt(hmacReceipt, { plan, gate, publicKey: goodKeys.publicKeyPem, requireSignature: true }).valid, false);
  } finally {
    cleanupDir(dir);
  }
});

test('stale receipt carry-forward trusts Git diff over prose applicability: out-of-scope change carries forward, in-scope change fails UNSAFE', async () => {
  const { dir, baseSha, headSha } = setupBillingRepo();
  try {
    const plan = makeValidPlan({ baseSha, headSha, scopePaths: ['src/billing.mjs', 'test/billing.test.mjs'] });
    const gate = plan.gates[0];
    const runResult = await runWithTelemetry({ shellCommand: gate.command, cwd: dir });
    const falsification = await falsifyCheck({ repoDir: dir, base: baseSha, head: headSha, shellCommand: gate.command });

    // Create genuine receipt at headSha (commit 2)
    const receiptAtCommit2 = createExecutionReceipt({
      gate,
      plan,
      repoDir: dir,
      headSha,
      baseSha,
      runResult,
      falsification,
    });

    // Commit 3: modify ONLY an out-of-scope file (README.md)
    writeRel(dir, 'README.md', '# Billing Service\nUpdated documentation.\n');
    git(dir, 'add', 'README.md');
    git(dir, 'commit', '-m', 'docs: update README only');
    const docsHeadSha = git(dir, 'rev-parse', 'HEAD');

    const carryForwardDecision = decideDeploySafety({
      plan,
      receipts: [receiptAtCommit2],
      repoDir: dir,
      base: baseSha,
      head: docsHeadSha,
    });
    assert.equal(carryForwardDecision.verdict, 'SAFE');
    assert.equal(carryForwardDecision.safeToMerge, true);
    assert.equal(carryForwardDecision.safeToDeploy, true);
    assert.equal(carryForwardDecision.exitCode, 0);
    assert.equal(carryForwardDecision.evidenceSummary.staleReceipts, 0);

    // Commit 4: modify a scoped file (src/billing.mjs) with a comment, and add prose applicability
    const existing = readFileSync(join(dir, 'src/billing.mjs'), 'utf8');
    writeRel(dir, 'src/billing.mjs', `// harmless comment\n${existing}`);
    git(dir, 'add', 'src/billing.mjs');
    git(dir, 'commit', '-m', 'chore: add comment in billing.mjs');
    const scopedChangedHeadSha = git(dir, 'rev-parse', 'HEAD');

    const planWithProse = structuredClone(plan);
    planWithProse.gates[0].applicability = 'Only a comment changed in src/billing.mjs, prior pass still applies.';

    const staleDecision = decideDeploySafety({
      plan: planWithProse,
      receipts: [receiptAtCommit2],
      repoDir: dir,
      base: baseSha,
      head: scopedChangedHeadSha,
    });
    assert.equal(staleDecision.verdict, 'UNSAFE');
    assert.equal(staleDecision.safeToMerge, false);
    assert.equal(staleDecision.safeToDeploy, false);
    assert.equal(staleDecision.exitCode, 1);
    assert.equal(staleDecision.evidenceSummary.staleReceipts, 1);
    assert.ok(staleDecision.blockers.some(b => b.code === 'stale-receipt' && /src\/billing\.mjs/.test(b.message)));
  } finally {
    cleanupDir(dir);
  }
});

test('passing receipt with swallowed error log (errorLogs: 1) fails closed as UNSAFE', async () => {
  const { dir, baseSha, headSha } = setupBillingRepo();
  try {
    const plan = makeValidPlan({ baseSha, headSha });
    const gate = plan.gates[0];
    const falsification = await falsifyCheck({ repoDir: dir, base: baseSha, head: headSha, shellCommand: gate.command });

    // Exit code 0 and ok: true, but telemetry recorded 1 swallowed error log!
    const receiptWithSwallowedError = createExecutionReceipt({
      gate,
      plan,
      repoDir: dir,
      headSha,
      baseSha,
      runResult: {
        ok: true,
        exitCode: 0,
        timedOut: false,
        durationMs: 25,
        telemetry: {
          errorLogs: 1,
          warnLogs: 0,
          queryCount: 1,
          spanCount: 2,
          outboundHosts: [],
          metrics: {},
          anomalies: [],
        },
      },
      falsification,
    });

    assert.equal(receiptWithSwallowedError.telemetry.errorLogs, 1);
    assert.equal(receiptWithSwallowedError.telemetry.logs.errors, 1);

    const decision = decideDeploySafety({
      plan,
      receipts: [receiptWithSwallowedError],
      repoDir: dir,
      base: baseSha,
      head: headSha,
    });

    assert.equal(decision.verdict, 'UNSAFE');
    assert.equal(decision.safeToMerge, false);
    assert.equal(decision.safeToDeploy, false);
    assert.equal(decision.exitCode, 1);
    assert.ok(decision.blockers.some(b => b.code === 'telemetry-error' && /1 error log/.test(b.message)));
  } finally {
    cleanupDir(dir);
  }
});

test('must-ship gate without verified falsification in receipt fails closed as UNSAFE even if hand-typed on plan', async () => {
  const { dir, baseSha, headSha } = setupBillingRepo();
  try {
    const plan = makeValidPlan({ baseSha, headSha });
    const gate = plan.gates[0];
    // Hand-typed falsification on plan JSON must NEVER satisfy requireFalsifiedMustShip!
    plan.gates[0].falsified = {
      observed: true,
      fault: 'Hand-typed claim that I tested a fault',
      result: 'Hand-typed claim that it failed',
    };

    const runResult = await runWithTelemetry({ shellCommand: gate.command, cwd: dir });
    const unfalsifiedReceipt = createExecutionReceipt({
      gate,
      plan,
      repoDir: dir,
      headSha,
      baseSha,
      runResult,
      falsification: null,
    });

    const strictDecision = decideDeploySafety({
      plan,
      receipts: [unfalsifiedReceipt],
      repoDir: dir,
      base: baseSha,
      head: headSha,
      requireFalsifiedMustShip: true,
    });

    assert.equal(strictDecision.verdict, 'UNSAFE');
    assert.equal(strictDecision.exitCode, 1);
    assert.equal(strictDecision.evidenceSummary.unfalsifiedMustShip, 1);
    assert.ok(strictDecision.blockers.some(b => b.code === 'unfalsified-must-ship' && b.gateId === 'EV-1'));

    // Also test explicit falsification: { observed: false }
    const failedFalsifyReceipt = createExecutionReceipt({
      gate,
      plan,
      repoDir: dir,
      headSha,
      baseSha,
      runResult,
      falsification: { observed: false, fault: 'vacuous fault', result: 'still passed' },
    });
    const d2 = decideDeploySafety({
      plan,
      receipts: [failedFalsifyReceipt],
      repoDir: dir,
      base: baseSha,
      head: headSha,
      requireFalsifiedMustShip: true,
    });
    assert.equal(d2.verdict, 'UNSAFE');
    assert.equal(d2.evidenceSummary.unfalsifiedMustShip, 1);
  } finally {
    cleanupDir(dir);
  }
});

test('plan claiming EX-1: no migrations changed when live diff contains a .sql migration fails closed as UNSAFE (exclusion-contradicted-by-diff)', async () => {
  const { dir, baseSha } = setupBillingRepo();
  try {
    writeRel(dir, 'migrations/002_add_memo.sql', 'ALTER TABLE invoices ADD COLUMN memo TEXT DEFAULT \'\';\n');
    git(dir, 'add', 'migrations/002_add_memo.sql');
    git(dir, 'commit', '-m', 'feat: add memo migration');
    const headSha = git(dir, 'rev-parse', 'HEAD');

    const plan = makeValidPlan({
      baseSha,
      headSha,
      excludedChecks: [
        {
          id: 'EX-1',
          category: 'Database migration rehearsal',
          reason: 'inapplicable-boundary',
          explanation: 'No migrations changed in this pull request.',
        },
      ],
    });
    const gate = plan.gates[0];
    const runResult = await runWithTelemetry({ shellCommand: gate.command, cwd: dir });
    const falsification = await falsifyCheck({ repoDir: dir, base: baseSha, head: headSha, shellCommand: gate.command });
    const receipt = createExecutionReceipt({ gate, plan, repoDir: dir, headSha, baseSha, runResult, falsification });

    const decision = decideDeploySafety({
      plan,
      receipts: [receipt],
      repoDir: dir,
      base: baseSha,
      head: headSha,
    });

    assert.equal(decision.verdict, 'UNSAFE');
    assert.equal(decision.safeToMerge, false);
    assert.equal(decision.safeToDeploy, false);
    assert.equal(decision.exitCode, 1);
    assert.equal(decision.evidenceSummary.contradictedExclusions, 1);
    assert.ok(decision.blockers.some(b => b.code === 'exclusion-contradicted-by-diff' && /EX-1/.test(b.message)));
  } finally {
    cleanupDir(dir);
  }
});

test('uncovered diff hazards (deleted test, removed auth guard, destructive DDL) and open capability gaps fail closed as UNSAFE', async () => {
  const { dir, baseSha } = setupBillingRepo();
  try {
    // Commit extra files at base so we can delete a test and remove an auth guard cleanly
    writeRel(dir, 'src/routes/admin.mjs', `export function adminDelete(req) {
  if (!req.user || !req.user.isAdmin) return 403;
  return 200;
}
`);
    writeRel(dir, 'test/admin.test.mjs', 'import assert from "node:assert/strict"; assert.equal(1, 1);\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base with admin guard and test');
    const newBaseSha = git(dir, 'rev-parse', 'HEAD');

    // Candidate diff introduces all three diff hazards!
    writeRel(dir, 'src/routes/admin.mjs', `export function adminDelete(req) {
  return 200;
}
`);
    unlinkSync(join(dir, 'test/admin.test.mjs'));
    writeRel(dir, 'migrations/003_drop.sql', 'ALTER TABLE invoices DROP COLUMN legacy_cents;\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-m', 'candidate with hazards');
    const headSha = git(dir, 'rev-parse', 'HEAD');

    // Q1: buildSafetyContract surfaces deterministic obligations, exclusions, and blockersToPlan
    const contract = buildSafetyContract({ repoDir: dir, base: newBaseSha, head: headSha });
    assert.equal(contract.schema, SAFETY_CONTRACT_SCHEMA);
    assert.ok(contract.obligations.some(o => o.phase === 'merge' && o.receiptType === 'tried-to-break-it' && o.requiresFalsification === true));
    assert.ok(contract.obligations.some(o => o.phase === 'deploy' && o.receiptType === 'rehearsed-it'));
    assert.ok(contract.verifiedExclusions.some(e => e.expression === 'uiFilesChanged === 0' && e.verified === true));
    assert.ok(contract.blockersToPlan.some(b => b.code === 'deleted-test'));
    assert.ok(contract.blockersToPlan.some(b => b.code === 'removed-auth-guard'));
    assert.ok(contract.blockersToPlan.some(b => b.code === 'destructive-ddl'));
    assert.ok(contract.blockersToPlan.some(b => b.code === 'open-capability-gap'));

    // Q2: plan only runs unrelated billing test + leaves open capability gap -> UNSAFE
    const plan = makeValidPlan({
      baseSha: newBaseSha,
      headSha,
      capabilityGaps: [
        {
          id: 'CG-1',
          capability: 'isolated-database',
          status: 'open',
          impact: 'No ephemeral database harness for migration rehearsal.',
          blocksGates: ['EV-1'],
        },
      ],
    });
    const gate = plan.gates[0];
    const runResult = await runWithTelemetry({ shellCommand: gate.command, cwd: dir });
    const falsification = await falsifyCheck({ repoDir: dir, base: baseSha, head: headSha, shellCommand: gate.command });
    const receipt = createExecutionReceipt({ gate, plan, repoDir: dir, headSha, baseSha: newBaseSha, runResult, falsification });

    const decision = decideDeploySafety({
      plan,
      receipts: [receipt],
      repoDir: dir,
      base: newBaseSha,
      head: headSha,
    });

    assert.equal(decision.verdict, 'UNSAFE');
    assert.equal(decision.exitCode, 1);
    assert.equal(decision.evidenceSummary.uncoveredDiffHazards, 3);
    assert.equal(decision.blockers.filter(b => b.code === 'uncovered-diff-hazard').length, 3);
    assert.ok(decision.blockers.some(b => b.code === 'open-capability-gap'));
  } finally {
    cleanupDir(dir);
  }
});

test('complete genuine workflow yields SAFE, safeToMerge, safeToDeploy, exitCode 0, and standards-aligned in-toto & SLSA VSA exports', async () => {
  const { dir, baseSha } = setupBillingRepo();
  try {
    // Add safe additive migration + real deploy rehearsal script
    writeRel(dir, 'migrations/002_add_memo.sql', 'ALTER TABLE invoices ADD COLUMN memo TEXT DEFAULT \'\';\n');
    writeRel(dir, 'test/rehearse-migration.mjs', `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const sql = readFileSync('migrations/002_add_memo.sql', 'utf8');
assert.match(sql, /ADD COLUMN memo TEXT DEFAULT/i);
console.log('migration rehearsal ok');
`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'feat: add additive memo column and migration rehearsal');
    const headSha = git(dir, 'rev-parse', 'HEAD');

    // Q1 contract check (including optional analyzeDiffImpact-shaped + entrypoint impact input)
    const contract = buildSafetyContract({
      repoDir: dir,
      base: baseSha,
      head: headSha,
      impact: {
        impactedFiles: ['src/billing.mjs'],
        entrypoints: ['POST /invoices/total'],
        unupdatedCallers: [{ symbol: 'totalCents', sourceFile: 'src/billing.mjs', kind: 'signature-changed', callerFile: 'src/invoice-job.mjs', line: 12, snippet: 'totalCents(items)' }],
        recommendedChecks: [{ phase: 'merge', type: 'used-it', priority: 'must-ship', title: 'Untouched callers still work', trigger: ['src/invoice-job.mjs'], scopePaths: ['src/invoice-job.mjs'] }],
      },
    });
    assert.ok(contract.obligations.some(o => o.phase === 'deploy' && o.receiptType === 'rehearsed-it'));
    assert.ok(contract.obligations.some(o => o.trigger.includes('POST /invoices/total')));
    assert.ok(contract.obligations.some(o => o.trigger.includes('src/invoice-job.mjs')));
    assert.ok(contract.blockersToPlan.some(b => b.code === 'unupdated-caller'));
    assert.ok(contract.verifiedExclusions.some(e => e.expression === 'uiFilesChanged === 0'));

    const plan = makeValidPlan({
      baseSha,
      headSha,
      includeDeployGate: true,
      includePostDeployGate: true,
      excludedChecks: [
        {
          id: 'EX-1',
          category: 'Browser journey and visual captures',
          reason: 'inapplicable-boundary',
          explanation: 'No UI, template, or stylesheet files changed in this diff.',
        },
      ],
    });

    const keys = generateSigningKeyPair();

    // Execute EV-1 (merge gate) with real telemetry, artifact hash, falsification, and Ed25519 signature
    const ev1 = plan.gates[0];
    const run1 = await runWithTelemetry({ shellCommand: ev1.command, cwd: dir });
    const falsify1 = await falsifyCheck({ repoDir: dir, base: baseSha, head: headSha, shellCommand: ev1.command });
    assert.equal(falsify1.observed, true);
    writeRel(dir, 'evidence/ev-1.json', JSON.stringify({ gate: 'EV-1', ok: run1.ok, proof: run1.proof }, null, 2));

    const receipt1 = createExecutionReceipt({
      gate: ev1,
      plan,
      repoDir: dir,
      headSha,
      baseSha,
      runResult: run1,
      artifactPath: 'evidence/ev-1.json',
      falsification: falsify1,
      signingKey: keys.privateKeyPem,
      keyId: 'release-signer-1',
    });

    // Execute EV-2 (deploy rehearsal gate) with real telemetry, artifact hash, and Ed25519 signature
    const ev2 = plan.gates[1];
    const run2 = await runWithTelemetry({ shellCommand: ev2.command, cwd: dir });
    writeRel(dir, 'evidence/ev-2.json', JSON.stringify({ gate: 'EV-2', ok: run2.ok, proof: run2.proof }, null, 2));

    const receipt2 = createExecutionReceipt({
      gate: ev2,
      plan,
      repoDir: dir,
      headSha,
      baseSha,
      runResult: run2,
      artifactPath: 'evidence/ev-2.json',
      signingKey: keys.privateKeyPem,
      keyId: 'release-signer-1',
    });

    // Verify receipts individually
    assert.deepEqual(verifyExecutionReceipt(receipt1, {
      plan,
      gate: ev1,
      artifactBaseDir: dir,
      publicKey: keys.publicKeyPem,
      requireSignature: true,
    }), { valid: true, errors: [] });

    assert.deepEqual(verifyExecutionReceipt(receipt2, {
      plan,
      gate: ev2,
      artifactBaseDir: dir,
      publicKey: keys.publicKeyPem,
      requireSignature: true,
    }), { valid: true, errors: [] });

    // Before deploy rehearsal receipt is supplied, verdict is INCOMPLETE (exit 2) with safeToMerge: true, safeToDeploy: false
    const preDeployDecision = decideDeploySafety({
      plan,
      receipts: [receipt1],
      repoDir: dir,
      base: baseSha,
      head: headSha,
      artifactBaseDir: dir,
      publicKey: keys.publicKeyPem,
      requireSignature: true,
    });
    assert.equal(preDeployDecision.verdict, 'INCOMPLETE');
    assert.equal(preDeployDecision.safeToMerge, true);
    assert.equal(preDeployDecision.safeToDeploy, false);
    assert.equal(preDeployDecision.exitCode, 2);
    assert.equal(preDeployDecision.deployPhase.status, 'pending');

    // With requireDeployRehearsal: false and all merge gates verified -> SAFE (exit 0), safeToMerge: true, safeToDeploy: false
    const mergeOnlyDecision = decideDeploySafety({
      plan,
      receipts: [receipt1],
      repoDir: dir,
      base: baseSha,
      head: headSha,
      artifactBaseDir: dir,
      publicKey: keys.publicKeyPem,
      requireSignature: true,
      requireDeployRehearsal: false,
    });
    assert.equal(mergeOnlyDecision.verdict, 'SAFE');
    assert.equal(mergeOnlyDecision.safeToMerge, true);
    assert.equal(mergeOnlyDecision.safeToDeploy, false);
    assert.equal(mergeOnlyDecision.exitCode, 0);
    assert.deepEqual(mergeOnlyDecision.blockers, []);
    assert.equal(mergeOnlyDecision.deployPhase.status, 'pending');

    const mergeOnlyVsa = exportSlsaVsa(mergeOnlyDecision, {
      subjectName: 'git+https://github.com/example/billing-demo',
      verifierId: 'https://ci.example.com/verifiers/vp-v1',
    });
    assert.equal(mergeOnlyVsa.predicate.verificationResult, 'FAILED');
    assert.deepEqual(mergeOnlyVsa.predicate.verifiedLevels, ['VERIFICATION_PLANNING_MERGE_SAFE']);

    // With both merge + deploy rehearsal receipts verified -> SAFE!
    const finalDecision = decideDeploySafety({
      plan,
      receipts: [receipt1, receipt2],
      repoDir: dir,
      base: baseSha,
      head: headSha,
      artifactBaseDir: dir,
      publicKey: keys.publicKeyPem,
      requireSignature: true,
    });

    assert.equal(finalDecision.verdict, 'SAFE');
    assert.equal(finalDecision.safeToMerge, true);
    assert.equal(finalDecision.safeToDeploy, true);
    assert.equal(finalDecision.exitCode, 0);
    assert.equal(finalDecision.headSha, headSha);
    assert.deepEqual(finalDecision.blockers, []);
    assert.deepEqual(finalDecision.evidenceSummary, {
      verifiedReceipts: 2,
      unattestedGates: 0,
      tamperedReceipts: 0,
      staleReceipts: 0,
      contradictedExclusions: 0,
      uncoveredDiffHazards: 0,
      unfalsifiedMustShip: 0,
    });
    assert.deepEqual(finalDecision.deployPhase, {
      status: 'verified',
      requiredGates: ['EV-2'],
      verifiedGates: ['EV-2'],
    });
    assert.deepEqual(finalDecision.postDeployWatch, {
      status: 'pending',
      pendingGates: ['EV-3'],
    });

    // Export in-toto Statement v1 TestResult
    const inToto = exportInTotoTestResult(receipt1, { subjectName: 'pkg:generic/billing-demo' });
    assert.equal(inToto._type, IN_TOTO_STATEMENT_TYPE);
    assert.equal(inToto.predicateType, IN_TOTO_TEST_RESULT_PREDICATE_TYPE);
    assert.equal(inToto.subject[0].name, 'pkg:generic/billing-demo');
    assert.equal(inToto.subject[0].digest.gitCommit, headSha);
    assert.equal(inToto.subject[0].digest.sha256, receipt1.receiptDigest);
    assert.equal(inToto.subject[1].name, 'evidence/ev-1.json');
    assert.equal(inToto.subject[1].digest.sha256, receipt1.artifact.sha256);
    assert.equal(inToto.predicate.result, 'PASSED');
    assert.equal(inToto.predicate.falsification.observed, true);

    // Export SLSA VSA v1 Statement
    const vsa = exportSlsaVsa(finalDecision, {
      subjectName: 'git+https://github.com/example/billing-demo',
      verifierId: 'https://ci.example.com/verifiers/vp-v1',
    });
    assert.equal(vsa._type, IN_TOTO_STATEMENT_TYPE);
    assert.equal(vsa.predicateType, SLSA_VSA_PREDICATE_TYPE);
    assert.equal(vsa.subject[0].name, 'git+https://github.com/example/billing-demo');
    assert.equal(vsa.subject[0].digest.gitCommit, headSha);
    assert.equal(vsa.predicate.verifier.id, 'https://ci.example.com/verifiers/vp-v1');
    assert.equal(vsa.predicate.verificationResult, 'PASSED');
    assert.deepEqual(vsa.predicate.verifiedLevels, [
      'VERIFICATION_PLANNING_MERGE_SAFE',
      'VERIFICATION_PLANNING_DEPLOY_SAFE',
    ]);
    assert.equal(vsa.predicate.summary.verdict, 'SAFE');

    // Failed verdict exports SLSA VSA with verificationResult: 'FAILED' and empty deploy level
    const failedVsa = exportSlsaVsa(preDeployDecision, {
      subjectName: 'git+https://github.com/example/billing-demo',
      verifierId: 'https://ci.example.com/verifiers/vp-v1',
    });
    assert.equal(failedVsa.predicate.verificationResult, 'FAILED');
    assert.deepEqual(failedVsa.predicate.verifiedLevels, ['VERIFICATION_PLANNING_MERGE_SAFE']);
  } finally {
    cleanupDir(dir);
  }
});

test('dirtyAfter, error spans, telemetry anomalies, path traversal, and invalid plan all fail closed as UNSAFE', async () => {
  const { dir, baseSha, headSha } = setupBillingRepo();
  try {
    // Invalid plan -> UNSAFE without crashing
    const badPlanDecision = decideDeploySafety({ plan: { version: 2, claims: [] }, receipts: [] });
    assert.equal(badPlanDecision.verdict, 'UNSAFE');
    assert.equal(badPlanDecision.exitCode, 1);
    assert.ok(badPlanDecision.blockers.some(b => b.code === 'invalid-plan'));

    const plan = makeValidPlan({ baseSha, headSha });
    const gate = plan.gates[0];
    const falsification = await falsifyCheck({ repoDir: dir, base: baseSha, head: headSha, shellCommand: gate.command });

    // dirtyAfter: true -> UNSAFE (dirty-worktree)
    const dirtyReceipt = createExecutionReceipt({
      gate,
      plan,
      repoDir: dir,
      headSha,
      baseSha,
      runResult: { ok: true, exitCode: 0, dirtyAfter: true },
      falsification,
    });
    const dirtyDecision = decideDeploySafety({ plan, receipts: [dirtyReceipt], repoDir: dir, base: baseSha, head: headSha });
    assert.equal(dirtyDecision.verdict, 'UNSAFE');
    assert.ok(dirtyDecision.blockers.some(b => b.code === 'dirty-worktree'));

    // span errorCount: 1 -> UNSAFE (telemetry-error)
    const spanErrReceipt = createExecutionReceipt({
      gate,
      plan,
      repoDir: dir,
      headSha,
      baseSha,
      runResult: { ok: true, exitCode: 0, telemetry: { spans: { total: 2, errorCount: 1 } } },
      falsification,
    });
    const spanErrDecision = decideDeploySafety({ plan, receipts: [spanErrReceipt], repoDir: dir, base: baseSha, head: headSha });
    assert.equal(spanErrDecision.verdict, 'UNSAFE');
    assert.ok(spanErrDecision.blockers.some(b => b.code === 'telemetry-error' && /error span/.test(b.message)));

    // telemetry anomaly (e.g. N+1) -> UNSAFE (telemetry-error)
    const anomalyReceipt = createExecutionReceipt({
      gate,
      plan,
      repoDir: dir,
      headSha,
      baseSha,
      runResult: { ok: true, exitCode: 0, telemetry: { anomalies: [{ kind: 'n-plus-one', message: 'repeated query x20' }] } },
      falsification,
    });
    const anomalyDecision = decideDeploySafety({ plan, receipts: [anomalyReceipt], repoDir: dir, base: baseSha, head: headSha });
    assert.equal(anomalyDecision.verdict, 'UNSAFE');
    assert.ok(anomalyDecision.blockers.some(b => b.code === 'telemetry-error' && /anomal/i.test(b.message)));

    // Artifact path traversal (relative AND absolute outside artifactBaseDir) fails closed in verifyExecutionReceipt
    const cleanRun = await runWithTelemetry({ shellCommand: gate.command, cwd: dir });
    const baseReceipt = createExecutionReceipt({ gate, plan, repoDir: dir, headSha, baseSha, runResult: cleanRun, falsification });
    const traversalPayload = { ...baseReceipt };
    delete traversalPayload.receiptDigest;
    traversalPayload.artifact = { path: '../../etc/passwd', sha256: sha256Hex('x'), bytes: 1 };
    const traversalReceipt = { ...traversalPayload, receiptDigest: sha256Hex(canonicalJson(traversalPayload)) };
    const traversalVerify = verifyExecutionReceipt(traversalReceipt, { plan, gate, artifactBaseDir: dir });
    assert.equal(traversalVerify.valid, false);
    assert.match(traversalVerify.errors.join('; '), /escapes artifactBaseDir/);

    // Absolute path outside artifactBaseDir fails closed even when the outside file exists and matches sha256!
    const outsideDir = mkdtempSync(join(tmpdir(), 'vp-outside-'));
    try {
      const outsideFile = join(outsideDir, 'secret.txt');
      writeFileSync(outsideFile, 'outside-secret', 'utf8');
      const absPayload = { ...baseReceipt };
      delete absPayload.receiptDigest;
      absPayload.artifact = { path: outsideFile, sha256: sha256Hex('outside-secret'), bytes: Buffer.byteLength('outside-secret') };
      const absReceipt = { ...absPayload, receiptDigest: sha256Hex(canonicalJson(absPayload)) };
      const absVerify = verifyExecutionReceipt(absReceipt, { plan, gate, artifactBaseDir: dir });
      assert.equal(absVerify.valid, false);
      assert.match(absVerify.errors.join('; '), /escapes artifactBaseDir/);
    } finally {
      cleanupDir(outsideDir);
    }
  } finally {
    cleanupDir(dir);
  }
});

test('contradicted UI and external egress exclusions fail closed, and carry-forward without scopePaths or masked later failure fails closed', async () => {
  const { dir, baseSha } = setupBillingRepo();
  try {
    writeRel(dir, 'src/components/InvoiceCard.tsx', 'export function InvoiceCard() { return "<div/>"; }\n');
    writeRel(dir, 'src/notify.mjs', 'export async function notify() { return fetch("https://hooks.billing-vendor.io/notify"); }\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'feat: add UI card and outbound webhook');
    const headSha = git(dir, 'rev-parse', 'HEAD');

    const plan = makeValidPlan({
      baseSha,
      headSha,
      scopePaths: null, // omitted scopePaths!
      excludedChecks: [
        {
          id: 'EX-1',
          category: 'Browser visual captures',
          reason: 'inapplicable-boundary',
          explanation: 'No UI files changed.',
        },
        {
          id: 'EX-2',
          category: 'External egress check',
          reason: 'inapplicable-boundary',
          explanation: 'No external hosts or outbound HTTP clients changed.',
        },
      ],
    });
    const gate = plan.gates[0];
    const runResult = await runWithTelemetry({ shellCommand: gate.command, cwd: dir });
    const falsification = await falsifyCheck({ repoDir: dir, base: baseSha, head: headSha, shellCommand: gate.command });
    const passReceipt = createExecutionReceipt({
      gate,
      plan,
      repoDir: dir,
      headSha,
      baseSha,
      runResult,
      falsification,
      observedAt: '2026-01-01T00:00:01.000Z',
    });

    // Contradicted UI + egress exclusions
    const contradicted = decideDeploySafety({ plan, receipts: [passReceipt], repoDir: dir, base: baseSha, head: headSha });
    assert.equal(contradicted.verdict, 'UNSAFE');
    assert.equal(contradicted.evidenceSummary.contradictedExclusions, 2);

    // Later failure on the same HEAD cannot be masked by an earlier pass
    const cleanPlanNoEx = makeValidPlan({ baseSha, headSha, scopePaths: null });
    const passClean = createExecutionReceipt({
      gate: cleanPlanNoEx.gates[0],
      plan: cleanPlanNoEx,
      repoDir: dir,
      headSha,
      baseSha,
      runResult,
      falsification,
      observedAt: '2026-01-01T00:00:01.000Z',
    });
    const failLater = createExecutionReceipt({
      gate: cleanPlanNoEx.gates[0],
      plan: cleanPlanNoEx,
      repoDir: dir,
      headSha,
      baseSha,
      runResult: { ok: false, exitCode: 1 },
      falsification,
      observedAt: '2026-01-01T00:00:05.000Z',
    });
    const flakeDecision = decideDeploySafety({
      plan: cleanPlanNoEx,
      receipts: [passClean, failLater],
      repoDir: dir,
      base: baseSha,
      head: headSha,
    });
    assert.equal(flakeDecision.verdict, 'UNSAFE');
    assert.ok(flakeDecision.blockers.some(b => b.code === 'gate-failed'));

    // Carry-forward without scopePaths MUST fail closed even if only README.md changed
    writeRel(dir, 'README.md', '# Docs only\n');
    git(dir, 'add', 'README.md');
    git(dir, 'commit', '-m', 'docs: readme');
    const readmeHeadSha = git(dir, 'rev-parse', 'HEAD');

    const noScopeCarry = decideDeploySafety({
      plan: cleanPlanNoEx,
      receipts: [passClean],
      repoDir: dir,
      base: baseSha,
      head: readmeHeadSha,
    });
    assert.equal(noScopeCarry.verdict, 'UNSAFE');
    assert.equal(noScopeCarry.evidenceSummary.staleReceipts, 1);
    assert.ok(noScopeCarry.blockers.some(b => b.code === 'stale-receipt' && /no scopePaths/.test(b.message)));
  } finally {
    cleanupDir(dir);
  }
});

test('workingTree mode rejects uncommitted edits to scoped files even when receipt observed HEAD, while carrying forward untouched scopes', async () => {
  const { dir, baseSha, headSha } = setupBillingRepo();
  try {
    const plan = makeValidPlan({ baseSha, headSha, scopePaths: ['src/billing.mjs'] });
    const gate = plan.gates[0];
    const runResult = await runWithTelemetry({ shellCommand: gate.command, cwd: dir });
    const falsification = await falsifyCheck({ repoDir: dir, base: baseSha, head: headSha, shellCommand: gate.command });
    const receiptAtHead = createExecutionReceipt({ gate, plan, repoDir: dir, headSha, baseSha, runResult, falsification });

    // Uncommitted edit to out-of-scope file -> carries forward cleanly in workingTree mode
    writeRel(dir, 'NOTES.md', 'uncommitted note\n');
    const wtOutOfScope = decideDeploySafety({
      plan,
      receipts: [receiptAtHead],
      repoDir: dir,
      base: baseSha,
      workingTree: true,
    });
    assert.equal(wtOutOfScope.verdict, 'SAFE');
    assert.equal(wtOutOfScope.exitCode, 0);

    // Uncommitted edit to scoped file -> invalidates HEAD receipt as stale-receipt (UNSAFE)!
    const orig = readFileSync(join(dir, 'src/billing.mjs'), 'utf8');
    writeRel(dir, 'src/billing.mjs', `// uncommitted edit\n${orig}`);
    const wtInScope = decideDeploySafety({
      plan,
      receipts: [receiptAtHead],
      repoDir: dir,
      base: baseSha,
      workingTree: true,
    });
    assert.equal(wtInScope.verdict, 'UNSAFE');
    assert.equal(wtInScope.exitCode, 1);
    assert.equal(wtInScope.evidenceSummary.staleReceipts, 1);
    assert.ok(wtInScope.blockers.some(b => b.code === 'stale-receipt' && /src\/billing\.mjs/.test(b.message)));
  } finally {
    cleanupDir(dir);
  }
});

// node --test --test-name-pattern='latest watch|linked merge' test/attestation-verdict.test.mjs
test('latest watch failure supersedes a pass even when receipts arrive out of order', () => {
  const headSha = 'a'.repeat(40);
  const plan = makeValidPlan({ headSha, includePostDeployGate: true });
  const gate = plan.gates.find(g => g.phase === 'post-deploy');
  const observe = (ok, observedAt) => createExecutionReceipt({ plan, gate, headSha, runResult: { ok }, observedAt });
  const passed = observe(true, '2026-01-01T00:00:01Z');
  const failed = observe(false, '2026-01-01T00:00:02Z');
  const recovered = observe(true, '2026-01-01T00:00:03Z');
  const status = receipts => decideDeploySafety({ plan, head: headSha, receipts }).postDeployWatch.status;
  assert.equal(status([failed, passed]), 'failed');
  assert.equal(status([recovered, failed]), 'observed');
});

test('a linked merge check cannot replace a deploy rehearsal for destructive DDL', () => {
  const dir = makeTempRepo();
  try {
    writeRel(dir, 'README.md', 'Billing');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'base');
    const base = git(dir, 'rev-parse', 'HEAD');
    writeRel(dir, 'migrations/drop.sql', 'ALTER TABLE invoices DROP COLUMN legacy_cents;');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'drop legacy column');
    const head = git(dir, 'rev-parse', 'HEAD');
    const plan = makeValidPlan({ baseSha: base, headSha: head, includeDeployGate: true, changeReceipts: [{
      id: 'CR-1', category: 'schema-and-migrations', status: 'attention', summary: 'Drop legacy column', gates: ['EV-1', 'EV-2'],
    }] });
    const receipts = plan.gates.map(gate => createExecutionReceipt({ gate, plan, headSha: head, runResult: { ok: true } }));
    const decide = evidence => decideDeploySafety({ plan, repoDir: dir, base, head, receipts: evidence, requireFalsifiedMustShip: false });
    const missing = decide(receipts.slice(0, 1));
    assert.equal(missing.evidenceSummary.uncoveredDiffHazards, 1);
    assert.equal(missing.safeToMerge, false);
    assert.equal(decide(receipts).verdict, 'SAFE');
  } finally {
    cleanupDir(dir);
  }
});
