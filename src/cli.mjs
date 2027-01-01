#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  analyzeDiffImpact,
  applyCaseworkToGate,
  applyEvidenceToGate,
  applyRehearsalToGate,
  applyWatchToGate,
  assessPlan,
  buildSafetyContract,
  collectCoverageEvidence,
  collectMigrationEvidence,
  collectPerformanceEvidence,
  collectSecurityEvidence,
  collectVisualEvidence,
  decideDeploySafety,
  evaluatePlanExecution,
  evaluatePolicy,
  exportSlsaVsa,
  falsifyCheck,
  generateCaseworkAdapter,
  generateSigningKeyPair,
  loadFaultBankManifest,
  RECEIPT_TYPES,
  rehearseSqlMigrationFiles,
  renderEvalReport,
  renderEvidenceSummary,
  renderMarkdownReceipts,
  renderPlan,
  renderScanReport,
  resolveContractRange,
  runCaseworkProbe,
  runDiffCheck,
  runPlanGates,
  runPostDeployWatch,
  runWithTelemetry,
  scaffoldPlan,
  scanChange,
  scorePlan,
  startMcpServer,
  syncReceiptFile,
  upsertReceiptBlock,
  validateEvidence,
  validatePlan,
} from './index.mjs';

const USAGE = `usage:
  verification-plan contract [repo] [--base <ref>] [--head <ref>] [--working-tree] [--spec <file>] [--json]
  verification-plan verdict <plan.json> --receipts <dir|file>... [--repo <dir>] [--base <ref>] [--head <ref>] [--working-tree] [--spec <file>] [--artifact-dir <dir>] [--public-key <pem>] [--hmac-env <ENV>] [--require-signature] [--no-falsify-required] [--no-deploy-required] [--slsa-vsa <out.json>] [--json]
  verification-plan keygen --out-dir <dir> [--json]
  verification-plan validate <plan.json>... [--strict] [--json]
  verification-plan show <plan.json> [--commit <sha>] [--format text|markdown|json]
  verification-plan scan [repo] [--base <ref>] [--head <ref>] [--working-tree] [--spec <file>] [--scaffold <out.json>] [--json]
  verification-plan tap [--cwd <dir>] [--timeout <sec>] [--max-queries <n>] [--max-errors <n>] [--no-error-logs] [--max-ms <n>] [--allow-host <host>] [--require-span <name>] [--auto-probe [auto|node|python]] [--proxy] [--block-egress] [--out <file>] [--json] -- <command...>
  verification-plan run <plan.json> [--repo <dir>] [--gate <EV-n>] [--phase merge|deploy] [--isolated] [--concurrency <n>] [--ref <git-ref>] [--write] [--no-artifacts] [--receipts-dir <dir>] [--sign-key <pem>] [--hmac-env <ENV>] [--key-id <id>] [--base <ref>] [--falsify-base <ref>] [--auto-probe [auto|node|python]] [--proxy] [--block-egress] [--allow-host <host>] [--timeout <sec>] [--json]
  verification-plan watch --url <http(s)://...> [--expected-status 200] [--body-includes <text>] [--max-ms 5000] [--timeout <sec>] [--log-file <path>] [--max-errors 0] [--release-id <id>] [--commit <sha>] [--plan <plan.json> --gate <EV-n> --write] [--receipt-out <file>] [--sign-key <pem>] [--hmac-env <ENV>] [--key-id <id>] [--json]
  verification-plan diff-check [--repo <dir>] --base <ref> [--head <ref>] [--timeout <sec>] [--max-queries <n>] [--no-error-logs] [--json] -- <command...>
  verification-plan falsify [--repo <dir>] (--base <ref> | --fault-cmd <cmd>) [--head <ref>] [--fault <desc>] [--plan <plan.json> --gate <EV-n> --write] [--json] -- <command...>
  verification-plan policy-gate <plan.json> [--profile default|strict|automated-merge] [--phase merge|deploy|all] [--commit <sha>] [--json]
  verification-plan pr-sync <plan.json> --body-file <file> [--commit <sha>] [--title <text>] [--in-place] [--json]
  verification-plan probe <kind> [--plan <plan.json> --gate <EV-n> --write] [--commit <sha>] [--cwd <dir>] [--casework-bin <bin>] [--casework-arg <arg>...] [--timeout <sec>] [--max-queries <n>] [--no-error-logs] [--allow-host <host>] [--json] -- <target-cmd...>
  verification-plan rehearse --migration <sql> [--schema <sql>] [--seed <sql>] [--prior-query <sql>...] [--post-query <sql>...] [--rollback <sql>] [--engine sqlite|postgres] [--connection-url-env <VAR>] [--target-engine <name>] [--temp-file] [--plan <plan.json> --gate <EV-n> --commit <sha> --write] [--json]
  verification-plan eval <manifest.json> <plan.json> [--repo <dir>] [--head <ref>] [--timeout <sec>] [--json]
  verification-plan casework adapter <node|python|go|rust|elixir>
  verification-plan casework import <plan.json> --gate <EV-n> --from-json <file> [--commit <sha>] [--write]
  verification-plan evidence collect --kind <visual|coverage|security|performance|migration> --input <file> [--repo <dir>] [--base <ref>] [--route <path>] [--title <text>] [--plan <plan.json> --gate <EV-n> --write] [--out <file>] [--json]
  verification-plan evidence validate <evidence.json> [--json]
  verification-plan evidence show <evidence.json> [--json]
  verification-plan score <scenario.json> <plan.json>... [--json]
  verification-plan mcp
  verification-plan types`;

function splitCommandArgs(argv) {
  const sep = argv.indexOf('--');
  if (sep < 0) return { head: argv, cmd: [] };
  return { head: argv.slice(0, sep), cmd: argv.slice(sep + 1) };
}

function parseFlags(argv) {
  const flags = {};
  const positionals = [];
  const multiFlags = new Set([
    '--gate',
    '--allow-host',
    '--require-span',
    '--receipts',
    '--prior-query',
    '--post-query',
    '--casework-arg',
  ]);
  const boolFlags = new Set([
    '--strict',
    '--json',
    '--working-tree',
    '--write',
    '--no-artifacts',
    '--no-error-logs',
    '--proxy',
    '--block-egress',
    '--require-signature',
    '--no-falsify-required',
    '--no-deploy-required',
    '--isolated',
    '--in-place',
    '--temp-file',
    '--help',
    '-h',
  ]);
  const optionalValueFlags = new Map([
    ['--auto-probe', { defaultValue: 'auto', allowedValues: new Set(['auto', 'node', 'python', 'both', 'all', 'none']) }],
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (boolFlags.has(arg)) {
      flags[arg] = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq >= 0 ? arg.slice(0, eq) : arg;

      if (optionalValueFlags.has(key)) {
        const spec = optionalValueFlags.get(key);
        if (eq >= 0) {
          flags[key] = arg.slice(eq + 1);
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith('-') && spec.allowedValues.has(argv[i + 1])) {
          flags[key] = argv[++i];
        } else {
          flags[key] = spec.defaultValue;
        }
        continue;
      }

      const val = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
      if (val === undefined) throw new Error(`Option ${key} requires a value`);
      if (multiFlags.has(key)) {
        if (!flags[key]) flags[key] = [];
        flags[key].push(val);
      } else {
        flags[key] = val;
      }
      continue;
    }
    positionals.push(arg);
  }
  return { flags, positionals };
}

function buildAssertions(flags) {
  const assertions = {};
  if (flags['--max-queries'] !== undefined) assertions.maxQueries = Number(flags['--max-queries']);
  if (flags['--no-error-logs']) assertions.maxErrors = 0;
  if (flags['--max-errors'] !== undefined) assertions.maxErrors = Number(flags['--max-errors']);
  if (flags['--max-ms'] !== undefined) assertions.maxMs = Number(flags['--max-ms']);
  if (flags['--allow-host']) assertions.allowHosts = flags['--allow-host'];
  if (flags['--require-span']) assertions.requireSpans = flags['--require-span'];
  return assertions;
}

function writeJsonFile(filePath, value) {
  const target = resolve(filePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function parsePositiveIntFlag(flags, name) {
  if (flags[name] === undefined) return undefined;
  const raw = String(flags[name]).trim();
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`${name} must be a positive integer (got "${flags[name]}")`);
  }
  return Number(raw);
}

function parseNonNegIntFlag(flags, name) {
  if (flags[name] === undefined) return undefined;
  const raw = String(flags[name]).trim();
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a non-negative integer (got "${flags[name]}")`);
  }
  return Number(raw);
}

function parseNonNegNumberFlag(flags, name) {
  if (flags[name] === undefined) return undefined;
  const raw = String(flags[name]).trim();
  const value = Number(raw);
  if (!raw || !Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative number (got "${flags[name]}")`);
  }
  return value;
}

function parsePositiveNumberFlag(flags, name) {
  if (flags[name] === undefined) return undefined;
  const raw = String(flags[name]).trim();
  const value = Number(raw);
  if (!raw || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number (got "${flags[name]}")`);
  }
  return value;
}

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function readEnvSecretFromFlag(rawName, flagName) {
  const envVar = String(rawName ?? '').trim();
  if (!ENV_VAR_NAME_RE.test(envVar)) {
    throw new Error(`${flagName} must be an environment variable name (e.g. VP_HMAC_SECRET), never a raw secret`);
  }
  const secret = process.env[envVar];
  if (!secret) throw new Error(`Environment variable "${envVar}" is not set or empty`);
  return secret;
}

function readSigningKeyFromFlags(flags) {
  if (flags['--sign-key'] && flags['--hmac-env']) {
    throw new Error('Specify either --sign-key or --hmac-env, not both');
  }
  if (flags['--sign-key']) {
    return readFileSync(resolve(flags['--sign-key']), 'utf8');
  }
  if (flags['--hmac-env']) {
    return readEnvSecretFromFlag(flags['--hmac-env'], '--hmac-env');
  }
  return null;
}

function loadReceiptsFromFlags(paths) {
  const loaded = [];
  for (const raw of paths) {
    const full = resolve(raw);
    if (!existsSync(full)) {
      throw new Error(`Receipt path not found: ${raw}`);
    }
    const stat = statSync(full);
    if (stat.isDirectory()) {
      const files = readdirSync(full).filter(name => name.endsWith('.json')).sort();
      for (const name of files) {
        const parsed = JSON.parse(readFileSync(join(full, name), 'utf8'));
        if (Array.isArray(parsed)) loaded.push(...parsed);
        else loaded.push(parsed);
      }
    } else {
      const parsed = JSON.parse(readFileSync(full, 'utf8'));
      if (Array.isArray(parsed)) loaded.push(...parsed);
      else loaded.push(parsed);
    }
  }
  return loaded;
}

function resolveQueryValue(raw) {
  const trimmed = String(raw).trim();
  if (/\.sql$/i.test(trimmed) && !/\s/.test(trimmed) && existsSync(resolve(trimmed))) {
    return readFileSync(resolve(trimmed), 'utf8');
  }
  return raw;
}

function renderContractReport(contract, impact) {
  const lines = [];
  lines.push(`CONTRACT  mode=${contract.subject.mode}  base=${contract.subject.base ?? 'none'}  head=${contract.subject.head ?? 'working-tree'}  risk=${contract.posture.risk}`);
  lines.push(`  Changed files   ${contract.changedFiles.length} (${Object.entries(contract.surfaces).map(([k, v]) => `${k}:${v}`).join(', ') || 'none'})`);
  lines.push('');

  lines.push(`OBLIGATIONS (${contract.obligations.length})`);
  for (const ob of contract.obligations) {
    const extras = [];
    if (ob.requiresFalsification) extras.push('falsify=required');
    if (ob.missingCapability) extras.push(`missing=${ob.missingCapability}`);
    lines.push(`  ${ob.id}  [${ob.phase}/${ob.priority}] (${ob.receiptType}) ${ob.title}${extras.length ? `  {${extras.join(', ')}}` : ''}`);
    if (ob.failureHypothesis) lines.push(`    Would fail if: ${ob.failureHypothesis}`);
  }
  lines.push('');

  if (contract.verifiedExclusions.length) {
    lines.push(`VERIFIED EXCLUSIONS (${contract.verifiedExclusions.length})`);
    for (const ex of contract.verifiedExclusions) {
      lines.push(`  ${ex.id}  ${ex.category}  [${ex.expression}]`);
    }
    lines.push('');
  }

  if (contract.blockersToPlan.length) {
    lines.push(`BLOCKERS TO PLAN (${contract.blockersToPlan.length})`);
    for (const b of contract.blockersToPlan) {
      lines.push(`  ${b.code}  ${b.message}`);
    }
    lines.push('');
  }

  if (impact && (impact.unupdatedCallers.length || impact.danglingSchemaRefs.length || impact.untestedModules.length)) {
    lines.push(`SEMANTIC IMPACT  callers=${impact.unupdatedCallers.length}  danglingSchema=${impact.danglingSchemaRefs.length}  untestedModules=${impact.untestedModules.length}`);
  }

  return lines.join('\n').trimEnd();
}

function renderVerdictReport(result) {
  const lines = [];
  lines.push(`VERDICT  ${result.verdict}  safeToMerge=${result.safeToMerge}  safeToDeploy=${result.safeToDeploy}${result.headSha ? `  head=${result.headSha.slice(0, 10)}` : ''}`);
  const s = result.evidenceSummary;
  lines.push(`  Evidence   verified=${s.verifiedReceipts}  unattested=${s.unattestedGates}  tampered=${s.tamperedReceipts}  stale=${s.staleReceipts}  contradictedExclusions=${s.contradictedExclusions}  uncoveredHazards=${s.uncoveredDiffHazards}  unfalsifiedMustShip=${s.unfalsifiedMustShip}`);
  lines.push(`  Deploy     status=${result.deployPhase.status} (${result.deployPhase.verifiedGates.length}/${result.deployPhase.requiredGates.length} required gates verified)`);
  lines.push(`  Watch      status=${result.postDeployWatch.status}${result.postDeployWatch.pendingGates.length ? ` (pending: ${result.postDeployWatch.pendingGates.join(', ')})` : ''}`);
  if (result.blockers.length) {
    lines.push('');
    lines.push('BLOCKERS');
    for (const b of result.blockers) {
      lines.push(`  [${b.code}]${b.gateId ? ` ${b.gateId}` : ''}  ${b.message}`);
      if (b.command) lines.push(`    Command: ${b.command}`);
    }
  }
  return lines.join('\n');
}

async function run(argv) {
  const { head, cmd } = splitCommandArgs(argv);
  const { flags, positionals } = parseFlags(head);
  const [action, ...rest] = positionals;

  if (!action || flags['--help'] || flags['-h']) {
    console.log(USAGE);
    return action ? 0 : 2;
  }

  if (action === 'mcp' && !rest.length) {
    await startMcpServer();
    return 0;
  }

  if (action === 'keygen' && !rest.length) {
    if (!flags['--out-dir']) {
      console.error('keygen requires --out-dir <dir>');
      return 2;
    }
    const outDir = resolve(flags['--out-dir']);
    mkdirSync(outDir, { recursive: true });
    const { publicKeyPem, privateKeyPem } = generateSigningKeyPair();
    const privateKeyPath = join(outDir, 'private.pem');
    const publicKeyPath = join(outDir, 'public.pem');
    writeFileSync(privateKeyPath, privateKeyPem, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(privateKeyPath, 0o600);
    }
    writeFileSync(publicKeyPath, publicKeyPem, 'utf8');
    if (flags['--json']) {
      console.log(JSON.stringify({ algorithm: 'ed25519', privateKeyPath, publicKeyPath }, null, 2));
    } else {
      console.log(`KEYGEN  ed25519\n  private  ${privateKeyPath}\n  public   ${publicKeyPath}`);
    }
    return 0;
  }

  if (action === 'contract') {
    const repoDir = rest[0] || process.cwd();
    const range = resolveContractRange(repoDir, {
      base: flags['--base'] ?? null,
      head: flags['--head'] || 'HEAD',
      workingTree: Boolean(flags['--working-tree']),
    });
    let impact = null;
    try {
      impact = analyzeDiffImpact(repoDir, range);
    } catch {
      impact = null;
    }
    const impactForContract = impact ? { ...impact, recommendedChecks: [] } : null;
    const contract = buildSafetyContract({
      repoDir,
      base: range.base,
      head: range.head,
      workingTree: range.workingTree,
      specPath: flags['--spec'] ?? null,
      impact: impactForContract,
    });
    if (flags['--json']) {
      console.log(JSON.stringify({ ...contract, impact }, null, 2));
    } else {
      console.log(renderContractReport(contract, impact));
    }
    return 0;
  }

  if (action === 'verdict' && rest.length === 1) {
    const planFile = rest[0];
    if (!flags['--receipts'] || !flags['--receipts'].length) {
      console.error('verdict requires at least one --receipts <dir|file>');
      return 2;
    }
    const plan = JSON.parse(readFileSync(resolve(planFile), 'utf8'));
    const receipts = loadReceiptsFromFlags(flags['--receipts']);
    const publicKey = flags['--public-key'] ? readFileSync(resolve(flags['--public-key']), 'utf8') : null;
    let hmacSecret = null;
    if (flags['--hmac-env']) {
      hmacSecret = readEnvSecretFromFlag(flags['--hmac-env'], '--hmac-env');
    }

    const artifactBaseDir = flags['--artifact-dir']
      ? resolve(flags['--artifact-dir'])
      : (flags['--repo'] ? resolve(flags['--repo']) : dirname(resolve(planFile)));

    const result = decideDeploySafety({
      plan,
      receipts,
      repoDir: flags['--repo'] ?? null,
      base: flags['--base'] ?? null,
      head: flags['--head'] || 'HEAD',
      workingTree: Boolean(flags['--working-tree']),
      specPath: flags['--spec'] ?? null,
      artifactBaseDir,
      publicKey,
      hmacSecret,
      requireSignature: Boolean(flags['--require-signature']),
      requireFalsifiedMustShip: !flags['--no-falsify-required'],
      requireDeployRehearsal: !flags['--no-deploy-required'],
    });

    if (flags['--slsa-vsa']) {
      const subjectName = flags['--repo'] ? basename(resolve(flags['--repo'])) : basename(resolve(planFile));
      writeJsonFile(flags['--slsa-vsa'], exportSlsaVsa(result, { subjectName }));
    }

    if (flags['--json']) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(renderVerdictReport(result));
    }
    return result.verdict === 'SAFE' ? 0 : 1;
  }

  if (action === 'types' && !rest.length) {
    if (flags['--json']) {
      console.log(JSON.stringify(RECEIPT_TYPES, null, 2));
      return 0;
    }
    for (const type of RECEIPT_TYPES) console.log(`${type.id}\n  shows          ${type.shows}\n  does not show  ${type.limit}`);
    return 0;
  }

  if (action === 'validate' && rest.length) {
    let failed = false;
    const reports = [];
    for (const file of rest) {
      const plan = JSON.parse(readFileSync(file, 'utf8'));
      const result = validatePlan(plan, { strict: Boolean(flags['--strict']) });
      reports.push({ file, ...result });
      if (!result.ok) {
        failed = true;
        if (!flags['--json']) {
          console.error(`${file}: ${result.problems.length} problem${result.problems.length === 1 ? '' : 's'}`);
          for (const { at, message } of result.problems) console.error(`  ${at}: ${message}`);
        }
      } else if (!flags['--json']) {
        console.log(`${file}: valid (${result.counts.requirements} requirements, ${result.counts.claims} claims, ${result.counts.failureHypotheses} failure hypotheses, ${result.counts.gates} gates)`);
        for (const { at, message } of result.warnings) console.log(`  warning  ${at}: ${message}`);
      }
    }
    if (flags['--json']) console.log(JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2));
    return failed ? 1 : 0;
  }

  if (action === 'show' && rest.length === 1) {
    const file = rest[0];
    const plan = JSON.parse(readFileSync(file, 'utf8'));
    const { ok, problems } = validatePlan(plan);
    if (!ok) {
      console.error(`${file}: ${problems.length} problem${problems.length === 1 ? '' : 's'}`);
      for (const { at, message } of problems) console.error(`  ${at}: ${message}`);
      return 1;
    }
    const commit = flags['--commit'] ?? null;
    const format = flags['--format'] ?? (flags['--json'] ? 'json' : 'text');
    if (format === 'json') {
      console.log(JSON.stringify(assessPlan(plan, { commit }), null, 2));
    } else if (format === 'markdown' || format === 'md') {
      console.log(renderMarkdownReceipts(plan, { commit }));
    } else {
      console.log(renderPlan(plan, { commit }));
    }
    return 0;
  }

  if (action === 'scan') {
    const repoDir = rest[0] || process.cwd();
    const scan = scanChange(repoDir, {
      base: flags['--base'] ?? null,
      head: flags['--head'] ?? null,
      workingTree: Boolean(flags['--working-tree']),
      specPath: flags['--spec'] ?? null,
    });
    if (flags['--scaffold']) {
      const plan = scaffoldPlan(scan);
      writeJsonFile(flags['--scaffold'], plan);
      if (!flags['--json']) console.error(`Wrote scaffold evidence plan to ${flags['--scaffold']}`);
    }
    if (flags['--json']) console.log(JSON.stringify(scan, null, 2));
    else console.log(renderScanReport(scan));
    return 0;
  }

  if (action === 'tap') {
    if (!cmd.length) {
      console.error('tap requires a command after `--`, e.g.: verification-plan tap -- node test.mjs');
      return 2;
    }
    const result = await runWithTelemetry({
      command: cmd[0],
      args: cmd.slice(1),
      cwd: flags['--cwd'] || process.cwd(),
      timeoutMs: flags['--timeout'] ? Number(flags['--timeout']) * 1000 : 120_000,
      assertions: buildAssertions(flags),
      autoProbe: flags['--auto-probe'] || 'none',
      proxy: Boolean(flags['--proxy']),
      blockEgress: Boolean(flags['--block-egress']),
      allowHosts: flags['--allow-host'] || null,
    });
    if (flags['--out']) writeJsonFile(flags['--out'], result);
    if (flags['--json']) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.proof}`);
      for (const a of result.anomalies) console.log(`  ANOMALY  [${a.kind}] ${a.message}`);
      for (const f of result.assertionFailures) console.log(`  ASSERT   ${f}`);
      if (result.telemetry.logs.errorSignatures.length) {
        console.log('  ERROR SIGNATURES');
        for (const sig of result.telemetry.logs.errorSignatures) console.log(`    (${sig.count}x) ${sig.sample}`);
      }
    }
    return result.ok ? 0 : 1;
  }

  if (action === 'run' && rest.length === 1) {
    const file = rest[0];
    const plan = JSON.parse(readFileSync(file, 'utf8'));
    const validation = validatePlan(plan);
    if (!validation.ok) {
      console.error(`${file}: invalid plan (${validation.problems.length} problem(s))`);
      for (const { at, message } of validation.problems) console.error(`  ${at}: ${message}`);
      return 1;
    }
    const isolated = Boolean(flags['--isolated']);
    const concurrency = parsePositiveIntFlag(flags, '--concurrency') ?? 1;
    if (flags['--ref'] !== undefined && !isolated) {
      throw new Error('run --ref requires --isolated');
    }
    const signingKey = readSigningKeyFromFlags(flags);
    const { updatedPlan, results, headCommit, receipts } = await runPlanGates(plan, {
      repoDir: flags['--repo'] || process.cwd(),
      planDir: dirname(resolve(file)),
      gateIds: flags['--gate'] || null,
      phase: flags['--phase'] || 'merge',
      writeArtifacts: !flags['--no-artifacts'],
      timeoutMs: flags['--timeout'] ? Number(flags['--timeout']) * 1000 : 120_000,
      receiptsDir: flags['--receipts-dir'] ?? null,
      signingKey,
      keyId: flags['--key-id'] ?? null,
      baseSha: flags['--base'] ?? null,
      falsifyBase: flags['--falsify-base'] ?? null,
      autoProbe: flags['--auto-probe'] || 'none',
      proxy: Boolean(flags['--proxy']),
      blockEgress: Boolean(flags['--block-egress']),
      allowHosts: flags['--allow-host'] || null,
      isolated,
      concurrency,
      ...(isolated && flags['--ref'] ? { ref: flags['--ref'] } : {}),
    });
    if (flags['--write']) writeJsonFile(file, updatedPlan);
    const allPassed = results.every(r => r.ok);
    if (flags['--json']) {
      console.log(JSON.stringify({ headCommit, allPassed, results, receipts }, null, 2));
    } else {
      for (const r of results) {
        console.log(`${r.ok ? 'PASSED' : 'FAILED'}  ${r.id}  ${r.proof}`);
        for (const a of r.anomalies) console.log(`  ANOMALY  [${a.kind}] ${a.message}`);
        if (r.receiptPath) console.log(`  RECEIPT  ${r.receiptPath}`);
      }
    }
    return allPassed ? 0 : 1;
  }

  if (action === 'watch' && !rest.length) {
    if (!flags['--url']) {
      console.error('watch requires --url <http(s)://...>');
      return 2;
    }
    const expectedStatus = parsePositiveIntFlag(flags, '--expected-status') ?? 200;
    if (expectedStatus < 100 || expectedStatus > 599) {
      throw new Error(`--expected-status must be an HTTP status code between 100 and 599 (got ${expectedStatus})`);
    }
    const maxLatencyMs = parseNonNegNumberFlag(flags, '--max-ms') ?? 5000;
    const maxErrorLogs = parseNonNegIntFlag(flags, '--max-errors') ?? 0;
    const timeoutMs = flags['--timeout'] !== undefined
      ? parsePositiveNumberFlag(flags, '--timeout') * 1000
      : 10_000;

    if (flags['--gate'] && flags['--gate'].length > 1) {
      throw new Error('watch accepts at most one --gate <EV-n>');
    }
    const gateId = flags['--gate']?.length === 1 ? flags['--gate'][0] : null;
    if (gateId && !flags['--plan']) {
      throw new Error('watch --gate requires --plan <plan.json>');
    }
    if (flags['--plan'] && !gateId) {
      throw new Error('watch --plan requires --gate <EV-n>');
    }
    if (flags['--write'] && (!flags['--plan'] || !gateId)) {
      throw new Error('watch --write requires both --plan <plan.json> and --gate <EV-n>');
    }

    const planFile = flags['--plan'] ?? null;
    const plan = planFile ? JSON.parse(readFileSync(resolve(planFile), 'utf8')) : null;
    let gate = null;
    if (plan && gateId) {
      gate = plan.gates?.find(g => g.id === gateId) ?? null;
      if (!gate) throw new Error(`Gate ${gateId} not found in ${planFile}`);
    }

    const signingKey = readSigningKeyFromFlags(flags);
    if (signingKey && !gate) {
      throw new Error('watch --sign-key/--hmac-env requires --plan <plan.json> and --gate <EV-n>');
    }

    const res = await runPostDeployWatch({
      url: flags['--url'],
      expectedStatus,
      expectedBodyIncludes: flags['--body-includes'] ?? null,
      maxLatencyMs,
      timeoutMs,
      logFile: flags['--log-file'] ?? null,
      maxErrorLogs,
      releaseId: flags['--release-id'] ?? null,
      commitSha: flags['--commit'] ?? null,
      gate,
      plan,
      signingKey,
      keyId: flags['--key-id'] ?? null,
    });

    if (planFile && gateId && flags['--write']) {
      const { updatedPlan } = applyWatchToGate(plan, gateId, res, { commit: flags['--commit'] ?? null });
      writeJsonFile(planFile, updatedPlan);
    }

    if (flags['--receipt-out']) {
      writeJsonFile(flags['--receipt-out'], res.executionReceipt ?? res.receipt);
    }

    if (flags['--json']) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`WATCH  ${res.ok ? 'PASS' : 'FAIL'}  status=${res.statusCode ?? 'error'}  durationMs=${res.durationMs}  errors=${res.errorLogs}`);
      console.log(`  Proof   ${res.receipt.proof}`);
      console.log(`  Limits  ${res.receipt.boundary}`);
      for (const failure of res.failures) console.log(`  FAIL    ${failure}`);
      if (flags['--receipt-out']) console.log(`  RECEIPT ${resolve(flags['--receipt-out'])}`);
    }
    return res.ok ? 0 : 1;
  }

  if (action === 'diff-check') {
    if (!flags['--base'] || !cmd.length) {
      console.error('diff-check requires --base <ref> and a command after `--`');
      return 2;
    }
    const diff = await runDiffCheck({
      repoDir: flags['--repo'] || process.cwd(),
      base: flags['--base'],
      head: flags['--head'] || 'HEAD',
      command: cmd[0],
      args: cmd.slice(1),
      timeoutMs: flags['--timeout'] ? Number(flags['--timeout']) * 1000 : 120_000,
      assertions: buildAssertions(flags),
    });
    if (flags['--json']) {
      console.log(JSON.stringify(diff, null, 2));
    } else {
      console.log(`DIFF-CHECK  ${diff.classification.toUpperCase()}`);
      console.log(`  base (${diff.base.sha.slice(0, 8)})  ${diff.base.proof}`);
      console.log(`  head (${(diff.head.sha || 'working-tree').slice(0, 8)})  ${diff.head.proof}`);
      console.log(`  deltas  queries=${diff.deltas.queryCountDelta >= 0 ? '+' : ''}${diff.deltas.queryCountDelta}  errors=${diff.deltas.errorLogsDelta >= 0 ? '+' : ''}${diff.deltas.errorLogsDelta}  durationMs=${diff.deltas.durationMsDelta >= 0 ? '+' : ''}${diff.deltas.durationMsDelta}`);
      if (diff.deltas.addedOutboundHosts.length) console.log(`  new outbound hosts  ${diff.deltas.addedOutboundHosts.join(', ')}`);
      if (diff.deltas.newErrorSignatures.length) console.log(`  new error logs      ${diff.deltas.newErrorSignatures.join(' | ')}`);
    }
    return diff.head.ok ? 0 : 1;
  }

  if (action === 'falsify') {
    if ((!flags['--base'] && !flags['--fault-cmd']) || !cmd.length) {
      console.error('falsify requires (--base <ref> or --fault-cmd <cmd>) and a command after `--`');
      return 2;
    }
    const res = await falsifyCheck({
      repoDir: flags['--repo'] || process.cwd(),
      base: flags['--base'] ?? null,
      head: flags['--head'] || 'HEAD',
      faultCommand: flags['--fault-cmd'] ?? null,
      faultDescription: flags['--fault'] ?? null,
      command: cmd[0],
      args: cmd.slice(1),
      timeoutMs: flags['--timeout'] ? Number(flags['--timeout']) * 1000 : 120_000,
    });
    if (flags['--plan'] && flags['--gate']?.length === 1 && flags['--write']) {
      const planFile = flags['--plan'];
      const plan = JSON.parse(readFileSync(planFile, 'utf8'));
      const gate = plan.gates?.find(g => g.id === flags['--gate'][0]);
      if (!gate) throw new Error(`Gate ${flags['--gate'][0]} not found in ${planFile}`);
      gate.falsified = res.receipt;
      writeJsonFile(planFile, plan);
    }
    if (flags['--json']) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`${res.observed ? 'FALSIFIED' : 'NOT-FALSIFIED'}  ${res.receipt.result}`);
      console.log(`  fault  ${res.receipt.fault}`);
    }
    return res.observed ? 0 : 1;
  }

  if (action === 'policy-gate' && rest.length === 1) {
    const file = rest[0];
    const plan = JSON.parse(readFileSync(file, 'utf8'));
    const res = evaluatePolicy(plan, {
      commit: flags['--commit'] ?? null,
      profile: flags['--profile'] || 'default',
      phase: flags['--phase'] || 'merge',
      planPath: file,
    });
    if (flags['--json']) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`POLICY-GATE  profile=${res.profile}  merge=${res.mergeAllowed ? 'ALLOW' : 'BLOCK'}  deploy=${res.deployAllowed ? 'ALLOW' : 'BLOCK'}  exitCode=${res.exitCode}`);
      for (const b of res.blockers) {
        console.log(`  BLOCK    [${b.code}] ${b.at}: ${b.message}`);
        console.log(`           Fix: ${b.remediation}`);
      }
      for (const w of res.warnings) {
        console.log(`  WARN     [${w.code}] ${w.at}: ${w.message}`);
      }
      if (res.nextCommands.length) {
        console.log('  NEXT COMMANDS');
        for (const c of res.nextCommands) console.log(`    ${c}`);
      }
    }
    return res.exitCode;
  }

  if (action === 'pr-sync' && rest.length === 1) {
    const file = rest[0];
    if (!flags['--body-file']) {
      console.error('pr-sync requires --body-file <file>');
      return 2;
    }
    const plan = JSON.parse(readFileSync(file, 'utf8'));
    const validation = validatePlan(plan);
    if (!validation.ok) {
      console.error(`${file}: invalid plan (${validation.problems.length} problem(s))`);
      for (const { at, message } of validation.problems) console.error(`  ${at}: ${message}`);
      return 1;
    }
    const commit = flags['--commit'] ?? null;
    const title = flags['--title'] ?? null;
    if (flags['--in-place']) {
      const synced = syncReceiptFile(flags['--body-file'], plan, { commit, title });
      if (flags['--json']) {
        console.log(JSON.stringify({ path: synced.path, action: synced.action, changed: synced.changed, bytes: synced.bytes }, null, 2));
      } else {
        console.log(`PR-SYNC  ${synced.action}  changed=${synced.changed}  ${synced.path}`);
      }
      return 0;
    }
    const target = resolve(flags['--body-file']);
    const existing = existsSync(target) ? readFileSync(target, 'utf8') : '';
    const block = renderMarkdownReceipts(plan, { commit, title });
    const content = upsertReceiptBlock(existing, block);
    if (flags['--json']) {
      console.log(JSON.stringify({ path: target, changed: content !== existing, content }, null, 2));
    } else {
      process.stdout.write(content);
    }
    return 0;
  }

  if (action === 'probe' && rest.length === 1) {
    const kind = rest[0];
    if (!cmd.length) {
      console.error('probe requires a target command after `--`, e.g.: verification-plan probe combinations -- node adapter.mjs');
      return 2;
    }
    const planFile = flags['--plan'] ?? null;
    const gateId = flags['--gate']?.length === 1 ? flags['--gate'][0] : null;
    const plan = planFile ? JSON.parse(readFileSync(resolve(planFile), 'utf8')) : null;
    const res = await runCaseworkProbe({
      kind,
      caseworkArgs: flags['--casework-arg'] || [],
      targetCommand: cmd[0],
      targetArgs: cmd.slice(1),
      cwd: flags['--cwd'] || process.cwd(),
      plan,
      gateId,
      commit: flags['--commit'] ?? null,
      timeoutMs: flags['--timeout'] ? Number(flags['--timeout']) * 1000 : 60_000,
      caseworkBin: flags['--casework-bin'] || 'casework',
      assertions: buildAssertions(flags),
    });
    if (planFile && gateId && flags['--write'] && res.updatedPlan) {
      writeJsonFile(planFile, res.updatedPlan);
    }
    if (flags['--json']) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`PROBE  ${res.status.toUpperCase()}  ${res.proof || res.remediation}`);
      if (res.boundary) console.log(`  Limits   ${res.boundary}`);
      if (res.replayCommand) console.log(`  Replay   ${res.replayCommand}`);
      if (res.remediation) console.log(`  Fix      ${res.remediation}`);
    }
    return res.ok ? 0 : 1;
  }

  if (action === 'rehearse' && !rest.length) {
    if (!flags['--migration']) {
      console.error('rehearse requires --migration <sql>');
      return 2;
    }
    const engine = flags['--engine'];
    if (engine !== undefined && engine !== 'sqlite' && engine !== 'postgres') {
      throw new Error(`Invalid --engine "${engine}" (expected "sqlite" or "postgres")`);
    }
    const connectionUrlEnv = flags['--connection-url-env'];
    if (connectionUrlEnv !== undefined && !ENV_VAR_NAME_RE.test(String(connectionUrlEnv))) {
      throw new Error('--connection-url-env must be an environment variable name (e.g. DATABASE_URL), never a raw connection URL');
    }
    const res = await rehearseSqlMigrationFiles({
      schemaFile: flags['--schema'] ?? null,
      seedFile: flags['--seed'] ?? null,
      migrationFile: flags['--migration'],
      rollbackFile: flags['--rollback'] ?? null,
      priorQueries: (flags['--prior-query'] || []).map(resolveQueryValue),
      postQueries: (flags['--post-query'] || []).map(resolveQueryValue),
      ...(engine ? { engine } : {}),
      ...(connectionUrlEnv ? { connectionUrlEnv } : {}),
      ...(flags['--target-engine'] ? { targetEngine: flags['--target-engine'] } : {}),
      useTempFile: Boolean(flags['--temp-file']),
    });
    if (flags['--plan'] && flags['--gate']?.length === 1 && flags['--write']) {
      const planFile = flags['--plan'];
      const plan = JSON.parse(readFileSync(resolve(planFile), 'utf8'));
      const { updatedPlan } = applyRehearsalToGate(plan, flags['--gate'][0], res, { commit: flags['--commit'] ?? null });
      writeJsonFile(planFile, updatedPlan);
    }
    if (flags['--json']) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`REHEARSE  ${res.ok ? 'PASS' : 'FAIL'}  ${res.receipt.proof}`);
      console.log(`  Limits  ${res.receipt.boundary}`);
    }
    return res.ok ? 0 : 1;
  }

  if (action === 'eval' && rest.length === 2) {
    const [manifestFile, planFile] = rest;
    const repoDir = flags['--repo'] || process.cwd();
    const manifest = loadFaultBankManifest(manifestFile);
    const plan = JSON.parse(readFileSync(resolve(planFile), 'utf8'));
    const manifestDir = dirname(resolve(manifestFile));
    const faults = (Array.isArray(manifest.faults) ? manifest.faults : []).map(f => {
      if (!f?.patchFile || existsSync(resolve(repoDir, f.patchFile)) || existsSync(resolve(f.patchFile))) return f;
      const alt = resolve(manifestDir, f.patchFile);
      return existsSync(alt) ? { ...f, patchFile: alt } : f;
    });
    const scorecard = await evaluatePlanExecution(plan, {
      repoDir,
      head: flags['--head'] || 'HEAD',
      faults,
      cleanControl: Boolean(manifest.cleanControl),
      timeoutMs: flags['--timeout'] ? Number(flags['--timeout']) * 1000 : 60_000,
      assertionsByGate: manifest.assertionsByGate || {},
    });
    if (flags['--json']) {
      console.log(JSON.stringify(scorecard, null, 2));
    } else {
      console.log(renderEvalReport(scorecard));
    }
    return scorecard.valid && scorecard.baselinePassed && !scorecard.falseAlarm && scorecard.faults.survived === 0 ? 0 : 1;
  }

  if (action === 'casework') {
    const [sub, target] = rest;
    if (sub === 'adapter' && target) {
      process.stdout.write(generateCaseworkAdapter(target));
      return 0;
    }
    if (sub === 'import' && target && flags['--gate']?.length === 1 && flags['--from-json']) {
      const plan = JSON.parse(readFileSync(target, 'utf8'));
      const raw = JSON.parse(readFileSync(flags['--from-json'], 'utf8'));
      const { updatedPlan, mapped } = applyCaseworkToGate(plan, flags['--gate'][0], raw, { commit: flags['--commit'] ?? null });
      if (flags['--write']) writeJsonFile(target, updatedPlan);
      if (flags['--json']) console.log(JSON.stringify(mapped, null, 2));
      else console.log(`${mapped.status.toUpperCase()}  ${flags['--gate'][0]}  ${mapped.proof}\n  Limits: ${mapped.boundary}`);
      return mapped.status === 'passed' ? 0 : 1;
    }
    console.error(USAGE);
    return 2;
  }

  if (action === 'evidence') {
    const [sub, target] = rest;
    if (sub === 'validate' && target) {
      const payload = JSON.parse(readFileSync(resolve(target), 'utf8'));
      const check = validateEvidence(payload);
      if (flags['--json']) console.log(JSON.stringify(check, null, 2));
      else if (check.ok) console.log(`VALID  ${payload.kind} (${payload.receiptType})  ${payload.summary}`);
      else for (const p of check.problems) console.error(`INVALID  ${p.at}: ${p.message}`);
      return check.ok ? 0 : 1;
    }
    if (sub === 'show' && target) {
      const payload = JSON.parse(readFileSync(resolve(target), 'utf8'));
      if (flags['--json']) console.log(JSON.stringify(payload, null, 2));
      else {
        console.log(`${payload.status.toUpperCase()}  ${renderEvidenceSummary(payload)}`);
        console.log(`  Proves       ${payload.epistemic?.shows || ''}`);
        console.log(`  Cannot prove ${payload.epistemic?.limit || ''}`);
      }
      return 0;
    }
    if (sub === 'collect') {
      const kind = String(flags['--kind'] || '').toLowerCase();
      const inputPath = flags['--input'] ? resolve(flags['--input']) : null;
      if (!inputPath) throw new Error('evidence collect requires --input <file>');
      const rawText = readFileSync(inputPath, 'utf8');
      if (!rawText.trim()) throw new Error('Evidence input is empty');
      const commit = flags['--commit'] ?? null;
      const title = flags['--title'] ?? undefined;
      let evidence;

      if (kind === 'coverage') {
        evidence = collectCoverageEvidence({
          lcovText: rawText,
          repoDir: flags['--repo'] || null,
          baseRef: flags['--base'] || null,
          title,
          commit,
        });
      } else if (kind === 'security') {
        const parsed = JSON.parse(rawText);
        evidence = collectSecurityEvidence({
          caseworkSecurity: parsed.check === 'security' ? parsed : null,
          caseworkAbuse: parsed.check && parsed.check !== 'security' ? parsed : null,
          sarif: Array.isArray(parsed.runs) ? parsed : null,
          strayHosts: parsed.egressEvents?.filter(event => event.blocked).map(event => event.host) || [],
          egressBlocked: parsed.egressEvents?.some(event => event.blocked) || false,
          title,
          commit,
        });
      } else if (kind === 'performance') {
        const parsed = JSON.parse(rawText);
        evidence = collectPerformanceEvidence({
          caseworkLatency: parsed.check === 'latency' ? parsed : null,
          telemetry: parsed.telemetry ? { ...parsed.telemetry, ok: parsed.ok ?? parsed.telemetry.ok } : null,
          title,
          commit,
        });
      } else if (kind === 'visual') {
        const isJson = rawText.trim().startsWith('{') || rawText.trim().startsWith('[');
        const parsed = isJson ? JSON.parse(rawText) : null;
        evidence = collectVisualEvidence({
          captures: Array.isArray(parsed) ? parsed : (parsed?.captures || []),
          uishotText: isJson ? null : rawText,
          baseDir: flags['--repo'] || (inputPath ? dirname(inputPath) : process.cwd()),
          route: flags['--route'] || parsed?.route || null,
          checks: parsed?.checks || null,
          title,
          commit,
        });
      } else if (kind === 'migration') {
        const parsed = JSON.parse(rawText);
        evidence = collectMigrationEvidence({ rehearsal: parsed, title, commit });
      } else {
        console.error('evidence collect requires --kind <visual|coverage|security|performance|migration>');
        return 2;
      }

      const check = validateEvidence(evidence);
      if (!check.ok) throw new Error(check.problems.map(p => `${p.at}: ${p.message}`).join('; '));
      if (flags['--out']) writeJsonFile(flags['--out'], evidence);
      if (flags['--plan'] && flags['--gate']?.length === 1 && flags['--write']) {
        const planPath = resolve(flags['--plan']);
        const plan = JSON.parse(readFileSync(planPath, 'utf8'));
        const { updatedPlan } = applyEvidenceToGate(plan, flags['--gate'][0], evidence, { commit });
        writeJsonFile(planPath, updatedPlan);
      }
      if (flags['--json']) console.log(JSON.stringify(evidence, null, 2));
      else console.log(`${evidence.status.toUpperCase()}  ${renderEvidenceSummary(evidence)}`);
      return evidence.status === 'passed' ? 0 : 1;
    }
    console.error(USAGE);
    return 2;
  }

  if (action === 'score' && rest.length >= 2) {
    const [scenarioFile, ...planFiles] = rest;
    const scenario = JSON.parse(readFileSync(scenarioFile, 'utf8'));
    const results = planFiles.map(file => ({
      file,
      ...scorePlan(JSON.parse(readFileSync(file, 'utf8')), scenario),
    }));
    if (flags['--json']) {
      console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
    } else {
      for (const r of results) {
        const recallText = r.defects.total ? `${r.defects.caught}/${r.defects.total} defects caught` : 'clean control';
        console.log(`${r.file}  valid=${r.valid}  ${recallText}  traps=${r.falseAlarms.triggered}/${r.falseAlarms.trapCount} triggered (${r.falseAlarms.explicitlyExcluded} explicitly excluded)  gates=${r.discipline.requiredGates} req (${r.discipline.disposableGates} disposable)`);
        for (const m of r.defects.missedDetails) console.log(`  MISSED  ${m.id} [${m.phase}]: ${m.title}`);
        for (const t of r.falseAlarms.triggeredDetails) console.log(`  TRAP    ${t.id}: ${t.title} (${t.gates.join(', ')})`);
      }
    }
    return results.every(r => r.valid && r.defects.missed === 0 && r.falseAlarms.triggered === 0) ? 0 : 1;
  }

  console.error(USAGE);
  return 2;
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
