// Offline walkthrough: no API key, no network, zero external dependencies.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  assessPlan,
  createExecutionReceipt,
  decideDeploySafety,
  generateSigningKeyPair,
  RECEIPT_TYPES,
  rehearseSqlMigration,
  renderPlan,
  runWithTelemetry,
  scorePlan,
  validatePlan,
} from '../src/index.mjs';

const COMMIT = '9d1c4e7a52b8f0364ae1c97d5b20f8e6413a7c05';
const load = rel => JSON.parse(readFileSync(new URL(`../examples/${rel}`, import.meta.url), 'utf8'));
const loadText = rel => readFileSync(new URL(`../examples/${rel}`, import.meta.url), 'utf8');
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const heading = text => console.log(`\n${text}\n${'-'.repeat(text.length)}`);

heading('1. A pre-code plan: each claim names how it could be false');
const plan = load('invoice-export/plan.json');
const { counts } = validatePlan(plan);
for (const claim of plan.claims) {
  const failure = plan.failureHypotheses.find(item => item.id === claim.failureHypotheses[0]);
  const gate = plan.gates.find(item => item.id === claim.gates[0]);
  console.log(`${claim.statement}\n  could be false if  ${failure.statement}\n  caught by          ${gate.title} (${RECEIPT_TYPES.find(type => type.id === gate.type).label.toLowerCase()})`);
}
console.log(`\nValid: ${counts.claims} claims, ${counts.failureHypotheses} failure hypotheses, ${counts.gates} checks.`);

heading('2. The same plan with five mistakes: the validator names each one');
for (const { at, message } of validatePlan(load('invoice-export/broken.json')).problems) console.log(`${at}: ${message}`);

heading('3. After a run: stale, failed, and empty passes rise to the top');
console.log(renderPlan(load('invoice-export/filled.json'), { commit: COMMIT }));

heading('4. Live telemetry tap: catching N+1 queries and swallowed errors behind exit code 0');
const buggyTap = await runWithTelemetry({
  command: process.execPath,
  args: ['examples/invoice-export-live/verify.mjs', '--scale', '--buggy'],
  cwd: repoRoot,
  assertions: { maxQueries: 5, maxErrors: 0 },
});
console.log(`Buggy export:  ok=${buggyTap.ok}  (process exited ${buggyTap.exitCode})  ${buggyTap.proof}`);
for (const anomaly of buggyTap.anomalies) console.log(`  anomaly      [${anomaly.kind}] ${anomaly.message}`);

const fixedTap = await runWithTelemetry({
  command: process.execPath,
  args: ['examples/invoice-export-live/verify.mjs', '--scale'],
  cwd: repoRoot,
  assertions: { maxQueries: 5, maxErrors: 0 },
});
console.log(`Fixed export:  ok=${fixedTap.ok}  (process exited ${fixedTap.exitCode})  ${fixedTap.proof}`);

heading('5. Diff-aware plan verdict & offline scoring (merge vs. deploy vs. excluded traps)');
const diffPlan = load('invoice-export-live/diff-plan.json');
const diffValid = validatePlan(diffPlan, { strict: true });
const verdict = assessPlan(diffPlan, { commit: COMMIT });
const score = scorePlan(diffPlan, load('invoice-export-live/scenario.json'));
console.log(`Strict validation: ok=${diffValid.ok} (${diffValid.problems.length} problems, ${diffValid.warnings.length} warnings)`);
console.log(`Separate verdicts: merge=${verdict.merge.status}  deploy=${verdict.deploy.status}  post-deploy=${verdict.postDeploy.status}`);
console.log(`Scorecard:         defects caught=${score.defects.caught}/${score.defects.total}  inapplicable traps triggered=${score.falseAlarms.triggered}/${score.falseAlarms.trapCount} (${score.falseAlarms.explicitlyExcluded} explicitly excluded)  falsified=${score.discipline.falsifiedGates}`);

heading('6. Live SQLite migration rehearsal (node:sqlite): additive vs. breaking DROP COLUMN');
const fbManifest = load('fault-bank/manifest.json');
const schemaSql = loadText('fault-bank/sql/schema.sql');
const seedSql = loadText('fault-bank/sql/seed.sql');
const { priorQueries, postQueries } = fbManifest.migrationRehearsal;

const additiveRehearsal = await rehearseSqlMigration({
  schemaSql,
  seedSql,
  migrationSql: loadText('fault-bank/sql/001-add-export-jobs.sql'),
  rollbackSql: loadText('fault-bank/sql/001-rollback.sql'),
  priorQueries,
  postQueries,
  targetEngine: fbManifest.migrationRehearsal.targetEngine,
});
console.log(`Additive migration:   ok=${additiveRehearsal.ok}  rollbackOk=${additiveRehearsal.rollbackOk}  (${additiveRehearsal.durationMs}ms)`);
console.log(`  receipt             ${additiveRehearsal.receipt.proof}`);

const breakingRehearsal = await rehearseSqlMigration({
  schemaSql,
  seedSql,
  migrationSql: loadText('fault-bank/sql/002-breaking-drop-column.sql'),
  priorQueries,
  postQueries,
  targetEngine: fbManifest.migrationRehearsal.targetEngine,
});
console.log(`Breaking DROP COLUMN: ok=${breakingRehearsal.ok}  stageFailed=${breakingRehearsal.stageFailed}  (${breakingRehearsal.durationMs}ms)`);
console.log(`  caught              ${breakingRehearsal.error}`);

heading('7. Zero-opinion signed deploy-safety verdict: genuine receipts vs. hand-edited or tampered');
const keys = generateSigningKeyPair();
const [ev1, ev2, ev3] = diffPlan.gates;

const receipt1 = createExecutionReceipt({
  gate: ev1,
  plan: diffPlan,
  headSha: COMMIT,
  runResult: {
    ok: true,
    exitCode: 0,
    durationMs: 42,
    telemetry: { queries: { count: 1 }, logs: { errors: 0, warnings: 0 }, spans: { total: 3, errorCount: 0 } },
  },
  falsification: ev1.falsified,
  signingKey: keys.privateKeyPem,
  keyId: 'demo-ed25519',
});

const receipt2 = createExecutionReceipt({
  gate: ev2,
  plan: diffPlan,
  headSha: COMMIT,
  runResult: fixedTap,
  falsification: ev2.falsified,
  signingKey: keys.privateKeyPem,
  keyId: 'demo-ed25519',
});

const receipt3 = createExecutionReceipt({
  gate: ev3,
  plan: diffPlan,
  headSha: COMMIT,
  runResult: {
    ok: additiveRehearsal.ok,
    exitCode: additiveRehearsal.ok ? 0 : 1,
    durationMs: additiveRehearsal.durationMs,
    telemetry: additiveRehearsal.receipt.telemetry,
  },
  signingKey: keys.privateKeyPem,
  keyId: 'demo-ed25519',
});

const safeVerdict = decideDeploySafety({
  plan: diffPlan,
  receipts: [receipt1, receipt2, receipt3],
  head: COMMIT,
  publicKey: keys.publicKeyPem,
  requireSignature: true,
  requireFalsifiedMustShip: true,
  requireDeployRehearsal: true,
});
console.log(`Signed receipt bundle:   verdict=${safeVerdict.verdict}  safeToMerge=${safeVerdict.safeToMerge}  safeToDeploy=${safeVerdict.safeToDeploy}  verified=${safeVerdict.evidenceSummary.verifiedReceipts}  postDeploy=${safeVerdict.postDeployWatch.status}`);

const unattestedVerdict = decideDeploySafety({
  plan: diffPlan,
  receipts: [],
  head: COMMIT,
  publicKey: keys.publicKeyPem,
  requireSignature: true,
  requireFalsifiedMustShip: true,
  requireDeployRehearsal: true,
});
console.log(`Hand-edited plan only:   verdict=${unattestedVerdict.verdict}  safeToDeploy=${unattestedVerdict.safeToDeploy}  unattested=${unattestedVerdict.evidenceSummary.unattestedGates}  firstBlocker=${unattestedVerdict.blockers[0]?.code}`);

const tamperedReceipt = structuredClone(receipt1);
tamperedReceipt.execution.durationMs = 1;
const tamperedVerdict = decideDeploySafety({
  plan: diffPlan,
  receipts: [tamperedReceipt, receipt2, receipt3],
  head: COMMIT,
  publicKey: keys.publicKeyPem,
  requireSignature: true,
  requireFalsifiedMustShip: true,
  requireDeployRehearsal: true,
});
console.log(`Tampered receipt byte:   verdict=${tamperedVerdict.verdict}  safeToDeploy=${tamperedVerdict.safeToDeploy}  tampered=${tamperedVerdict.evidenceSummary.tamperedReceipts}  firstBlocker=${tamperedVerdict.blockers[0]?.code}`);
