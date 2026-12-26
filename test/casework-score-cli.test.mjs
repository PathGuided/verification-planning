import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  applyCaseworkToGate,
  CASEWORK_ADAPTER_LANGUAGES,
  generateCaseworkAdapter,
  generateCaseworkRecipe,
  parseCaseworkResult,
  scorePlan,
  validatePlan,
} from '../src/index.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cliPath = join(repoRoot, 'src', 'cli.mjs');
const readJson = rel => JSON.parse(readFileSync(join(repoRoot, rel), 'utf8'));

test('parseCaseworkResult and applyCaseworkToGate map passed, failed, replay, and inconclusive outputs', () => {
  const passed = parseCaseworkResult({ status: 'passed', scope: 'complete', combinations: { run: 12, total: 12 } });
  assert.equal(passed.status, 'passed');
  assert.equal(passed.type, 'tried-to-break-it');
  assert.match(passed.proof, /12\/12 combinations/);
  assert.match(passed.boundary, /Exhausted all declared/);

  const failed = parseCaseworkResult({
    status: 'failed',
    scope: 'complete',
    id: 'cw-42',
    input: { role: 'other_account', refund: 1 },
    needed: ['role'],
    cause: 'single',
    reason: 'returned 200 instead of 404',
  });
  assert.equal(failed.status, 'failed');
  assert.match(failed.proof, /cw-42/);
  assert.match(failed.proof, /needed=\[role\]/);

  const replay = parseCaseworkResult({ status: 'passed', scope: 'replay', cases: 2 });
  assert.match(replay.boundary, /casework recheck/);

  // Real casework 0.1.0 output format (check + reproduced, no scope field)
  const cw01 = parseCaseworkResult({
    status: 'failed', id: 'ea0b59cbf16250155911', check: 'integers', cases: 5,
    reproduced: '3/3', input: 5, expected: true, actual: false, diagnostic: 'limit exceeded',
  });
  assert.equal(cw01.status, 'failed');
  assert.match(cw01.proof, /Casework integers reproduced failure \(ea0b59cbf16250155911\) on input 5 reproduced=3\/3: limit exceeded\./);
  assert.match(cw01.boundary, /5 integers inputs/);

  const basePlan = readJson('examples/invoice-export/plan.json');
  const { updatedPlan } = applyCaseworkToGate(basePlan, 'EV-3', { status: 'passed', scope: 'sampled', cases: 50 }, { commit: '1111111111111111111111111111111111111111' });
  assert.equal(updatedPlan.gates[2].status, 'passed');
  assert.equal(updatedPlan.gates[2].observedCommit, '1111111111111111111111111111111111111111');
  assert.equal(validatePlan(updatedPlan).ok, true);
});

test('generateCaseworkAdapter emits valid adapters for all stacks and the Node adapter speaks JSONL + telemetry', () => {
  for (const lang of CASEWORK_ADAPTER_LANGUAGES) {
    const code = generateCaseworkAdapter(lang);
    assert.ok(code.length > 100, lang);
  }
  const recipe = generateCaseworkRecipe({ kind: 'boundary', command: ['node', 'app.mjs', '{value}'], options: { limit: 50 } });
  assert.deepEqual(recipe, { kind: 'boundary', command: ['node', 'app.mjs', '{value}'], limit: 50 });

  // Actually execute the generated Node adapter over stdin/stdout JSONL!
  const dir = mkdtempSync(join(tmpdir(), 'vp-cw-'));
  try {
    const adapterPath = join(dir, 'adapter.mjs');
    const telemetryFile = join(dir, 'telemetry.jsonl');
    writeFileSync(adapterPath, generateCaseworkAdapter('node'), 'utf8');
    const res = spawnSync(process.execPath, [adapterPath], {
      input: '{"id":1,"input":42}\n{"id":2,"input":null}\n',
      env: { ...process.env, VERIFICATION_TELEMETRY_FILE: telemetryFile },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const replies = res.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(replies, [{ id: 1, ok: true }, { id: 2, ok: false, reason: 'null input' }]);
    const telemetryLines = readFileSync(telemetryFile, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.equal(telemetryLines.length, 2);
    assert.equal(telemetryLines[0].kind, 'span');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scorePlan measures defect recall, trap avoidance, explicit exclusions, and discipline', () => {
  const scenario = readJson('examples/invoice-export-live/scenario.json');
  const goodPlan = readJson('examples/invoice-export-live/diff-plan.json');
  const goodScore = scorePlan(goodPlan, scenario);
  assert.equal(goodScore.valid, true);
  assert.equal(goodScore.defects.caught, 4);
  assert.equal(goodScore.defects.missed, 0);
  assert.equal(goodScore.defects.recall, 1);
  assert.equal(goodScore.falseAlarms.triggered, 0);
  assert.equal(goodScore.falseAlarms.explicitlyExcluded, 2);
  assert.equal(goodScore.discipline.falsifiedGates, 2);

  // Weak plan that misses deploy migration defect and falls into a CSS presentation trap
  const weakPlan = readJson('examples/invoice-export/plan.json');
  weakPlan.gates[0].description += ' Check CSS snapshot and style class on page.';
  const weakScore = scorePlan(weakPlan, scenario);
  assert.equal(weakScore.defects.missed, 1);
  assert.equal(weakScore.defects.missedDetails[0].id, 'DEF-4');
  assert.equal(weakScore.falseAlarms.triggered, 1);
  assert.equal(weakScore.falseAlarms.triggeredDetails[0].id, 'TRAP-1');
});

test('CLI end-to-end: validate, show markdown/json, tap, casework adapter, score, and types', () => {
  const runCli = (...args) => spawnSync(process.execPath, [cliPath, ...args], { cwd: repoRoot, encoding: 'utf8' });

  assert.equal(runCli('validate', 'examples/invoice-export-live/diff-plan.json', '--strict').status, 0);
  assert.equal(runCli('validate', 'examples/invoice-export/broken.json').status, 1);

  const md = runCli('show', 'examples/invoice-export-live/diff-plan.json', '--commit', '9d1c4e7a52b8f0364ae1c97d5b20f8e6413a7c05', '--format', 'markdown');
  assert.equal(md.status, 0);
  assert.match(md.stdout, /<!-- verification-planning:receipts -->/);

  const buggyTap = runCli('tap', '--max-queries', '5', '--no-error-logs', '--', process.execPath, 'examples/invoice-export-live/verify.mjs', '--scale', '--buggy');
  assert.equal(buggyTap.status, 1);
  assert.match(buggyTap.stdout, /ANOMALY\s+\[swallowed-error\]/);
  assert.match(buggyTap.stdout, /ANOMALY\s+\[n-plus-one\]/);

  const fixedTap = runCli('tap', '--max-queries', '5', '--no-error-logs', '--', process.execPath, 'examples/invoice-export-live/verify.mjs', '--scale');
  assert.equal(fixedTap.status, 0);
  assert.match(fixedTap.stdout, /^PASS\s+/);

  const scored = runCli('score', 'examples/invoice-export-live/scenario.json', 'examples/invoice-export-live/diff-plan.json');
  assert.equal(scored.status, 0);
  assert.match(scored.stdout, /4\/4 defects caught/);

  const pyAdapter = runCli('casework', 'adapter', 'python');
  assert.equal(pyAdapter.status, 0);
  assert.match(pyAdapter.stdout, /VERIFICATION_TELEMETRY_FILE/);

  const typesJson = runCli('types', '--json');
  assert.equal(typesJson.status, 0);
  assert.equal(JSON.parse(typesJson.stdout).length, 9);
});
