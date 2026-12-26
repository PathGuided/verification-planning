import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { exportSlsaVsa } from './attestation.mjs';
import { evaluatePlanExecution, loadFaultBankManifest } from './eval.mjs';
import { analyzeDiffImpact } from './impact.mjs';
import { validatePlan } from './plan.mjs';
import { evaluatePolicy } from './policy.mjs';
import { runCaseworkProbe } from './probe.mjs';
import { assessPlan } from './receipts.mjs';
import { rehearseSqlMigration } from './rehearse.mjs';
import { renderMarkdownReceipts } from './render.mjs';
import { runDiffCheck, runPlanGates, runWithTelemetry } from './runner.mjs';
import { resolveContractRange, scaffoldPlan, scanChange } from './scan.mjs';
import { buildSafetyContract, decideDeploySafety } from './verdict.mjs';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);

function readServerVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch { /* fallback below */ }
  return '0.2.0';
}

const SERVER_VERSION = readServerVersion();

export const MCP_TOOLS = Object.freeze([
  Object.freeze({
    name: 'vp_scan',
    description: 'Scan a Git repository diff (committed range or working tree) and optional spec file to extract change-risk surfaces, cross-file semantic impact, unintended diff hazards, repository capabilities, and verification recommendations.',
    inputSchema: {
      type: 'object',
      properties: {
        repoDir: { type: 'string', description: 'Repository directory path (defaults to current working directory).' },
        base: { type: 'string', description: 'Base Git ref or commit SHA.' },
        head: { type: 'string', description: 'Candidate Git ref or commit SHA.' },
        workingTree: { type: 'boolean', description: 'Inspect uncommitted working-tree and untracked changes.' },
        specPath: { type: 'string', description: 'Optional path to a Markdown specification file.' },
        scaffold: { type: 'boolean', description: 'Include a structurally valid v2 evidence-plan scaffold.' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'vp_validate',
    description: 'Validate a v2 evidence plan for structural integrity, bidirectional claim/failure/gate links, command hygiene, and optional strict quality warnings.',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'object', description: 'Inline v2 evidence-plan JSON object.' },
        planPath: { type: 'string', description: 'Path to a v2 evidence-plan JSON file (used when plan is omitted).' },
        strict: { type: 'boolean', description: 'Promote quality warnings to validation problems.' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'vp_assess',
    description: 'Assess merge readiness, deployment safety, post-deploy watch status, change receipts, and capability gaps for a v2 evidence plan.',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'object', description: 'Inline v2 evidence-plan JSON object.' },
        planPath: { type: 'string', description: 'Path to a v2 evidence-plan JSON file (used when plan is omitted).' },
        commit: { type: 'string', description: 'Candidate commit SHA to check staleness against.' },
        changedFiles: { type: 'array', items: { type: 'string' }, description: 'Repository-relative files changed since earlier gate commits.' },
        includeMarkdown: { type: 'boolean', description: 'Include rendered PR Markdown receipt block.' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'vp_policy_gate',
    description: 'Evaluate a v2 evidence plan against a deterministic policy profile (default, strict, or automated-merge) returning mergeAllowed, deployAllowed, exitCode, structured blockers with remediations, and nextCommands.',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'object', description: 'Inline v2 evidence-plan JSON object.' },
        planPath: { type: 'string', description: 'Path to a v2 evidence-plan JSON file (used when plan is omitted).' },
        commit: { type: 'string', description: 'Candidate commit SHA.' },
        changedFiles: { type: 'array', items: { type: 'string' }, description: 'Repository-relative files changed since earlier gate commits.' },
        profile: { type: 'string', enum: ['default', 'strict', 'automated-merge'], description: 'Policy profile name (default: "default").' },
        phase: { type: 'string', enum: ['merge', 'deploy', 'all'], description: 'Decision phase governing exitCode (default: "merge").' },
        overrides: { type: 'object', description: 'Optional boolean rule overrides merged onto the selected profile.' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'vp_tap',
    description: 'Run a verification command under the ephemeral local telemetry collector (with optional zero-edit auto-probes and loopback egress proxy) to capture logs, SQL queries, N+1 suspects, spans, outbound hosts, and evaluate assertions.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Executable to spawn without a shell (alternative to shellCommand).' },
        args: { type: 'array', items: { type: 'string' }, description: 'Arguments passed to command.' },
        shellCommand: { type: 'string', description: 'Shell command string (used when command is omitted).' },
        cwd: { type: 'string', description: 'Working directory (defaults to current working directory).' },
        timeoutMs: { type: 'integer', minimum: 1, description: 'Execution timeout in milliseconds (default: 120000).' },
        autoProbe: { type: 'string', enum: ['none', 'auto', 'node', 'python', 'both', 'all'], description: 'Zero-edit runtime telemetry probe mode (default: "none").' },
        proxy: { type: 'boolean', description: 'Route outbound HTTP/HTTPS traffic through the ephemeral loopback egress proxy.' },
        blockEgress: { type: 'boolean', description: 'Block non-local outbound egress via the loopback proxy (implies proxy: true).' },
        allowHosts: { type: 'array', items: { type: 'string' }, description: 'Allowed external hosts when proxy/blockEgress is enabled.' },
        assertions: {
          type: 'object',
          description: 'Optional telemetry assertions (maxQueries, maxErrors, maxMs, allowHosts, requireSpans, requireMetrics).',
          properties: {
            maxQueries: { type: 'integer', minimum: 0 },
            maxErrors: { type: 'integer', minimum: 0 },
            maxMs: { type: 'number', minimum: 0 },
            allowHosts: { type: 'array', items: { type: 'string' } },
            requireSpans: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'vp_diff_check',
    description: 'Execute the same verification command and telemetry tap against both base and head revisions in isolated Git worktrees to compare pass/fail classification and telemetry deltas.',
    inputSchema: {
      type: 'object',
      properties: {
        repoDir: { type: 'string', description: 'Repository directory path (defaults to current working directory).' },
        base: { type: 'string', description: 'Base Git ref or commit SHA.' },
        head: { type: 'string', description: 'Head Git ref, commit SHA, or "working-tree" (default: "HEAD").' },
        command: { type: 'string', description: 'Executable to spawn without a shell.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Arguments passed to command.' },
        shellCommand: { type: 'string', description: 'Shell command string (used when command is omitted).' },
        timeoutMs: { type: 'integer', minimum: 1, description: 'Execution timeout in milliseconds (default: 120000).' },
        assertions: { type: 'object', description: 'Optional telemetry assertions.' },
      },
      required: ['base'],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'vp_safety_contract',
    description: 'Answer "What would tell us if this code were safe to deploy?" purely from deterministic diff, repository capability, spec, and cross-file semantic impact facts (obligations, verified exclusions, and blockers to plan).',
    inputSchema: {
      type: 'object',
      properties: {
        repoDir: { type: 'string', description: 'Repository directory path (defaults to current working directory).' },
        base: { type: 'string', description: 'Base Git ref or commit SHA.' },
        head: { type: 'string', description: 'Candidate Git ref or commit SHA (default: "HEAD").' },
        workingTree: { type: 'boolean', description: 'Inspect uncommitted working-tree and untracked changes.' },
        specPath: { type: 'string', description: 'Optional path to a Markdown specification file.' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'vp_deploy_verdict',
    description: 'Answer "Based on that, is it safe to deploy now?" fail-closed using only cryptographically/structurally verified execution receipts and live Git diff checks — never trusting hand-typed plan prose.',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'object', description: 'Inline v2 evidence-plan JSON object.' },
        planPath: { type: 'string', description: 'Path to a v2 evidence-plan JSON file (used when plan is omitted).' },
        receipts: { type: 'array', items: { type: 'object' }, description: 'Inline execution receipt objects.' },
        receiptPaths: { type: 'array', items: { type: 'string' }, description: 'File or directory paths to load execution receipt JSON files from.' },
        repoDir: { type: 'string', description: 'Git repository directory for live diff and scope carry-forward verification.' },
        base: { type: 'string', description: 'Base Git ref or commit SHA.' },
        head: { type: 'string', description: 'Candidate Git ref or commit SHA (default: "HEAD").' },
        workingTree: { type: 'boolean', description: 'Inspect uncommitted working-tree changes.' },
        specPath: { type: 'string', description: 'Optional path to a Markdown specification file.' },
        artifactBaseDir: { type: 'string', description: 'Base directory confining and verifying artifact file SHA-256 digests.' },
        publicKeyPem: { type: 'string', description: 'Inline Ed25519 SPKI PEM public key.' },
        publicKeyPath: { type: 'string', description: 'Path to an Ed25519 SPKI PEM public key file.' },
        hmacEnvVar: { type: 'string', description: 'Environment variable name holding an HMAC-SHA256 secret (never pass raw secrets in tool arguments).' },
        requireSignature: { type: 'boolean', description: 'Fail closed unless every verified receipt carries a valid cryptographic signature.' },
        requireFalsifiedMustShip: { type: 'boolean', description: 'Require verified falsification.observed === true on must-ship merge gates (default: true).' },
        requireDeployRehearsal: { type: 'boolean', description: 'Require verified deploy-phase gate receipts before SAFE verdict (default: true).' },
        includeSlsaVsa: { type: 'boolean', description: 'Include a standards-aligned SLSA VSA v1 statement.' },
        subjectName: { type: 'string', description: 'Subject name for the SLSA VSA statement.' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'vp_rehearse',
    description: 'Rehearse a SQL migration on a real disposable SQLite database via built-in node:sqlite, verifying populated-table seeding, rolling prior-version query compatibility, post-migration queries, and optional rollback.',
    inputSchema: {
      type: 'object',
      properties: {
        schemaSql: { type: 'string', description: 'Inline schema SQL executed before seeding.' },
        schemaFile: { type: 'string', description: 'Path to a schema SQL file.' },
        seedSql: { type: 'string', description: 'Inline seed SQL populating fixture rows.' },
        seedFile: { type: 'string', description: 'Path to a seed SQL file.' },
        migrationSql: { type: 'string', description: 'Inline migration SQL to rehearse.' },
        migrationFile: { type: 'string', description: 'Path to a migration SQL file.' },
        rollbackSql: { type: 'string', description: 'Optional inline rollback SQL.' },
        rollbackFile: { type: 'string', description: 'Optional path to a rollback SQL file.' },
        priorQueries: { type: 'array', items: { type: 'string' }, description: 'SQL queries representing the prior app version that must continue working.' },
        postQueries: { type: 'array', items: { type: 'string' }, description: 'SQL queries representing the new app version.' },
        targetEngine: { type: 'string', description: 'Target production database engine name noted in the receipt boundary.' },
        useTempFile: { type: 'boolean', description: 'Use a temporary SQLite file instead of :memory:.' },
        requirePopulated: { type: 'boolean', description: 'Fail seed stage if 0 fixture rows were inserted.' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'vp_eval',
    description: 'Run execution-graded fault-bank evaluation of an evidence plan in isolated detached Git worktrees, measuring clean baseline pass/false-alarm status and real fault injection kill rate.',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'object', description: 'Inline v2 evidence-plan JSON object.' },
        planPath: { type: 'string', description: 'Path to a v2 evidence-plan JSON file (used when plan is omitted).' },
        manifestPath: { type: 'string', description: 'Optional path to a fault-bank manifest JSON file supplying faults, cleanControl, and assertionsByGate.' },
        repoDir: { type: 'string', description: 'Git repository directory (defaults to current working directory).' },
        head: { type: 'string', description: 'Git ref or commit SHA to evaluate (default: "HEAD").' },
        faults: { type: 'array', items: { type: 'object' }, description: 'Fault descriptors ({ id, title, patchFile?, patchContent?, faultCommand?, phase? }).' },
        cleanControl: { type: 'boolean', description: 'Treat a clean-baseline failure as a false alarm.' },
        timeoutMs: { type: 'integer', minimum: 1, description: 'Per-gate timeout in milliseconds (default: 60000).' },
        assertionsByGate: { type: 'object', description: 'Optional map of gateId to telemetry assertion objects.' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'vp_probe',
    description: 'Execute Casework boundary/combination falsification wrapped inside the telemetry collector so one invocation captures both minimized counterexamples and runtime telemetry.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['boundary', 'optional-dir', 'integers', 'combinations'], description: 'Casework check kind.' },
        caseworkArgs: { type: 'array', items: { type: 'string' }, description: 'Extra flags passed to Casework (e.g. ["--vary", "role=owner,other"]).' },
        targetCommand: { type: 'string', description: 'Target adapter executable.' },
        targetArgs: { type: 'array', items: { type: 'string' }, description: 'Arguments passed to targetCommand.' },
        cwd: { type: 'string', description: 'Working directory (defaults to current working directory).' },
        plan: { type: 'object', description: 'Optional inline evidence-plan JSON to update on a cloned copy.' },
        planPath: { type: 'string', description: 'Optional path to an evidence-plan JSON file to update on a cloned copy.' },
        gateId: { type: 'string', description: 'Gate ID to populate in the cloned plan.' },
        commit: { type: 'string', description: 'Candidate commit SHA recorded on the updated gate.' },
        timeoutMs: { type: 'integer', minimum: 1, description: 'Timeout in milliseconds (default: 60000).' },
        caseworkBin: {
          oneOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' } },
          ],
          description: 'Casework executable path/name or [exe, ...prefix] array (default: "casework").',
        },
        assertions: { type: 'object', description: 'Optional telemetry assertions.' },
      },
      required: ['kind', 'targetCommand'],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'vp_run',
    description: 'Execute selected gates from an evidence plan locally — optionally isolated in clean detached Git worktrees and in parallel — capturing telemetry, writing artifacts, and optionally emitting signed execution receipts.',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'object', description: 'Inline v2 evidence-plan JSON object (used when planPath is omitted).' },
        planPath: { type: 'string', description: 'Path to a v2 evidence-plan JSON file.' },
        repoDir: { type: 'string', description: 'Git repository directory (defaults to current working directory).' },
        phase: { type: 'string', enum: ['merge', 'deploy'], description: 'Gate phase to execute when gateIds is omitted (default: "merge").' },
        gateIds: { type: 'array', items: { type: 'string' }, description: 'Specific gate IDs to execute (overrides phase filter).' },
        isolated: { type: 'boolean', description: 'Execute each gate in its own clean detached Git worktree so local untracked or dirty files cannot fake a pass (default: false).' },
        concurrency: { type: 'integer', minimum: 1, description: 'Maximum number of gates to run concurrently (default: 1).' },
        ref: { type: 'string', description: 'Git ref to check out when isolated is true (default: "HEAD").' },
        receiptsDir: { type: 'string', description: 'Directory where per-gate execution receipt JSON files are written.' },
        signingKeyPath: { type: 'string', description: 'Path to an Ed25519 PKCS8 PEM private key file for signing receipts.' },
        hmacEnvVar: { type: 'string', description: 'Environment variable name holding an HMAC-SHA256 secret (never pass raw secrets in tool arguments).' },
        keyId: { type: 'string', description: 'Optional signing key identifier recorded on receipts.' },
        baseSha: { type: 'string', description: 'Optional base Git ref or commit SHA recorded on receipts.' },
        falsifyBase: { type: 'string', description: 'Optional base Git ref for automatic fail-to-pass falsification of must-ship merge gates.' },
        writeArtifacts: { type: 'boolean', description: 'Write per-gate JSON evidence artifacts relative to the plan directory (default: true).' },
        timeoutMs: { type: 'integer', minimum: 1, description: 'Default per-gate timeout in milliseconds (default: 120000).' },
        autoProbe: { type: 'string', enum: ['none', 'auto', 'node', 'python', 'both', 'all'], description: 'Zero-edit runtime telemetry probe mode (default: "none").' },
        proxy: { type: 'boolean', description: 'Route outbound HTTP/HTTPS traffic through the ephemeral loopback egress proxy.' },
        blockEgress: { type: 'boolean', description: 'Block non-local outbound egress via the loopback proxy (implies proxy: true).' },
        allowHosts: { type: 'array', items: { type: 'string' }, description: 'Allowed external hosts when proxy/blockEgress is enabled.' },
        writePlan: { type: 'boolean', description: 'Write the updated plan back to planPath after execution (default: false; requires planPath).' },
      },
      additionalProperties: false,
    },
  }),
]);

const TOOL_NAMES = new Set(MCP_TOOLS.map(tool => tool.name));
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function readEnvSecretFromArg(rawName, argName = 'hmacEnvVar') {
  const envVar = String(rawName ?? '').trim();
  if (!ENV_VAR_NAME_RE.test(envVar)) {
    throw new Error(`${argName} must be an environment variable name (e.g. VP_HMAC_SECRET), never a raw secret`);
  }
  const secret = process.env[envVar];
  if (!secret) throw new Error(`Environment variable "${envVar}" is not set or empty`);
  return secret;
}

function loadPlanFromArgs(args) {
  if (args && Object.prototype.hasOwnProperty.call(args, 'plan') && args.plan !== undefined) {
    return args.plan;
  }
  if (typeof args?.planPath === 'string' && args.planPath.trim()) {
    const file = resolve(args.planPath);
    return JSON.parse(readFileSync(file, 'utf8'));
  }
  throw new Error('Either "plan" (object) or "planPath" (string) is required');
}

function loadReceiptsFromPaths(paths) {
  const loaded = [];
  for (const raw of paths) {
    const full = resolve(String(raw));
    if (!existsSync(full)) {
      throw new Error(`Receipt path not found: ${raw}`);
    }
    const stat = statSync(full);
    if (stat.isDirectory()) {
      const entries = readdirSync(full).filter(name => name.endsWith('.json')).sort();
      for (const name of entries) {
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

function toolReply(result, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    isError,
  };
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message, data = undefined) {
  return {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

async function executeTool(name, rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};

  if (name === 'vp_scan') {
    const scan = scanChange(args.repoDir || process.cwd(), {
      base: args.base ?? null,
      head: args.head ?? null,
      workingTree: Boolean(args.workingTree),
      specPath: args.specPath ?? null,
    });
    return args.scaffold ? { ...scan, plan: scaffoldPlan(scan) } : scan;
  }

  if (name === 'vp_validate') {
    const plan = loadPlanFromArgs(args);
    return validatePlan(plan, { strict: Boolean(args.strict) });
  }

  if (name === 'vp_assess') {
    const plan = loadPlanFromArgs(args);
    if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
      throw new Error('plan must be a JSON object');
    }
    const verdict = assessPlan(plan, {
      commit: args.commit ?? null,
      changedFiles: Array.isArray(args.changedFiles) ? args.changedFiles : null,
    });
    if (args.includeMarkdown) {
      const check = validatePlan(plan);
      if (!check.ok) {
        throw new Error(`Cannot render Markdown for invalid plan: ${check.problems[0]?.message || 'invalid plan'}`);
      }
      return {
        ...verdict,
        markdown: renderMarkdownReceipts(plan, {
          commit: args.commit ?? null,
          changedFiles: Array.isArray(args.changedFiles) ? args.changedFiles : null,
        }),
      };
    }
    return verdict;
  }

  if (name === 'vp_policy_gate') {
    const plan = loadPlanFromArgs(args);
    return evaluatePolicy(plan, {
      commit: args.commit ?? null,
      changedFiles: Array.isArray(args.changedFiles) ? args.changedFiles : null,
      profile: args.profile || 'default',
      phase: args.phase || 'merge',
      overrides: args.overrides || {},
      ...(typeof args.planPath === 'string' && args.planPath.trim() ? { planPath: args.planPath.trim() } : {}),
    });
  }

  if (name === 'vp_tap') {
    const hasCommand = typeof args.command === 'string' && args.command.trim().length > 0;
    const hasShell = typeof args.shellCommand === 'string' && args.shellCommand.trim().length > 0;
    if (!hasCommand && !hasShell) {
      throw new Error('vp_tap requires either "command" or "shellCommand"');
    }
    return runWithTelemetry({
      command: hasCommand ? args.command : null,
      args: Array.isArray(args.args) ? args.args.map(String) : [],
      shellCommand: !hasCommand && hasShell ? args.shellCommand : null,
      cwd: args.cwd || process.cwd(),
      timeoutMs: Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : 120_000,
      autoProbe: args.autoProbe || 'none',
      proxy: Boolean(args.proxy),
      blockEgress: Boolean(args.blockEgress),
      allowHosts: Array.isArray(args.allowHosts) ? args.allowHosts : null,
      assertions: args.assertions && typeof args.assertions === 'object' ? args.assertions : {},
    });
  }

  if (name === 'vp_diff_check') {
    if (typeof args.base !== 'string' || !args.base.trim()) {
      throw new Error('vp_diff_check requires a non-empty "base" ref');
    }
    const hasCommand = typeof args.command === 'string' && args.command.trim().length > 0;
    const hasShell = typeof args.shellCommand === 'string' && args.shellCommand.trim().length > 0;
    if (!hasCommand && !hasShell) {
      throw new Error('vp_diff_check requires either "command" or "shellCommand"');
    }
    return runDiffCheck({
      repoDir: args.repoDir || process.cwd(),
      base: args.base,
      head: args.head || 'HEAD',
      command: hasCommand ? args.command : null,
      args: Array.isArray(args.args) ? args.args.map(String) : [],
      shellCommand: !hasCommand && hasShell ? args.shellCommand : null,
      timeoutMs: Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : 120_000,
      assertions: args.assertions && typeof args.assertions === 'object' ? args.assertions : {},
    });
  }

  if (name === 'vp_safety_contract') {
    const repoDir = args.repoDir || process.cwd();
    const range = resolveContractRange(repoDir, {
      base: args.base ?? null,
      head: args.head || 'HEAD',
      workingTree: Boolean(args.workingTree),
    });
    let impact = null;
    try {
      impact = analyzeDiffImpact(repoDir, range);
    } catch {
      impact = null;
    }
    // Pass impact without recommendedChecks because scanChange already merges them into recommendations.
    const impactForContract = impact ? { ...impact, recommendedChecks: [] } : null;
    const contract = buildSafetyContract({
      repoDir,
      base: range.base,
      head: range.head,
      workingTree: range.workingTree,
      specPath: args.specPath ?? null,
      impact: impactForContract,
    });
    return { ...contract, impact };
  }

  if (name === 'vp_deploy_verdict') {
    const plan = loadPlanFromArgs(args);
    const receipts = [
      ...(Array.isArray(args.receipts) ? args.receipts : []),
      ...(Array.isArray(args.receiptPaths) && args.receiptPaths.length ? loadReceiptsFromPaths(args.receiptPaths) : []),
    ];

    let publicKey = typeof args.publicKeyPem === 'string' && args.publicKeyPem.trim() ? args.publicKeyPem : null;
    if (!publicKey && typeof args.publicKeyPath === 'string' && args.publicKeyPath.trim()) {
      publicKey = readFileSync(resolve(args.publicKeyPath), 'utf8');
    }

    let hmacSecret = null;
    if (typeof args.hmacEnvVar === 'string' && args.hmacEnvVar.trim()) {
      hmacSecret = readEnvSecretFromArg(args.hmacEnvVar, 'hmacEnvVar');
    }

    const artifactBaseDir = args.artifactBaseDir
      ? resolve(args.artifactBaseDir)
      : (args.repoDir ? resolve(args.repoDir) : (args.planPath ? dirname(resolve(args.planPath)) : null));

    const verdict = decideDeploySafety({
      plan,
      receipts,
      repoDir: args.repoDir ?? null,
      base: args.base ?? null,
      head: args.head || 'HEAD',
      workingTree: Boolean(args.workingTree),
      specPath: args.specPath ?? null,
      artifactBaseDir,
      publicKey,
      hmacSecret,
      requireSignature: Boolean(args.requireSignature),
      requireFalsifiedMustShip: args.requireFalsifiedMustShip !== undefined ? Boolean(args.requireFalsifiedMustShip) : true,
      requireDeployRehearsal: args.requireDeployRehearsal !== undefined ? Boolean(args.requireDeployRehearsal) : true,
    });

    if (args.includeSlsaVsa) {
      return {
        ...verdict,
        slsaVsa: exportSlsaVsa(verdict, { subjectName: args.subjectName || 'repository' }),
      };
    }
    return verdict;
  }

  if (name === 'vp_rehearse') {
    const readSql = (inlineSql, filePath) => {
      if (typeof inlineSql === 'string') return inlineSql;
      if (typeof filePath === 'string' && filePath.trim()) return readFileSync(resolve(filePath), 'utf8');
      return '';
    };
    const rollbackSql = typeof args.rollbackSql === 'string'
      ? args.rollbackSql
      : (typeof args.rollbackFile === 'string' && args.rollbackFile.trim() ? readFileSync(resolve(args.rollbackFile), 'utf8') : null);

    return rehearseSqlMigration({
      schemaSql: readSql(args.schemaSql, args.schemaFile),
      seedSql: readSql(args.seedSql, args.seedFile),
      migrationSql: readSql(args.migrationSql, args.migrationFile),
      priorQueries: Array.isArray(args.priorQueries) ? args.priorQueries : [],
      postQueries: Array.isArray(args.postQueries) ? args.postQueries : [],
      rollbackSql,
      ...(typeof args.targetEngine === 'string' && args.targetEngine.trim() ? { targetEngine: args.targetEngine.trim() } : {}),
      useTempFile: Boolean(args.useTempFile),
      requirePopulated: Boolean(args.requirePopulated),
    });
  }

  if (name === 'vp_eval') {
    const manifest = typeof args.manifestPath === 'string' && args.manifestPath.trim()
      ? loadFaultBankManifest(args.manifestPath)
      : null;
    const repoDir = args.repoDir || process.cwd();
    const manifestDir = args.manifestPath ? dirname(resolve(args.manifestPath)) : null;

    let plan;
    if (args.plan !== undefined || (typeof args.planPath === 'string' && args.planPath.trim())) {
      plan = loadPlanFromArgs(args);
    } else if (manifest?.planFile) {
      const candidate = existsSync(resolve(repoDir, manifest.planFile))
        ? resolve(repoDir, manifest.planFile)
        : resolve(manifestDir || process.cwd(), manifest.planFile);
      plan = JSON.parse(readFileSync(candidate, 'utf8'));
    } else {
      throw new Error('vp_eval requires "plan", "planPath", or a manifest with "planFile"');
    }

    const rawFaults = Array.isArray(args.faults) ? args.faults : (Array.isArray(manifest?.faults) ? manifest.faults : []);
    const faults = rawFaults.map(f => {
      if (!f?.patchFile || existsSync(resolve(repoDir, f.patchFile)) || existsSync(resolve(f.patchFile))) return f;
      if (manifestDir && existsSync(resolve(manifestDir, f.patchFile))) {
        return { ...f, patchFile: resolve(manifestDir, f.patchFile) };
      }
      return f;
    });

    return evaluatePlanExecution(plan, {
      repoDir,
      head: args.head || 'HEAD',
      faults,
      cleanControl: args.cleanControl !== undefined ? Boolean(args.cleanControl) : Boolean(manifest?.cleanControl),
      timeoutMs: Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : 60_000,
      assertionsByGate: args.assertionsByGate || manifest?.assertionsByGate || {},
    });
  }

  if (name === 'vp_probe') {
    let plan = null;
    if (args.plan !== undefined) plan = args.plan;
    else if (typeof args.planPath === 'string' && args.planPath.trim()) {
      plan = JSON.parse(readFileSync(resolve(args.planPath), 'utf8'));
    }
    return runCaseworkProbe({
      kind: args.kind,
      caseworkArgs: Array.isArray(args.caseworkArgs) ? args.caseworkArgs : [],
      targetCommand: args.targetCommand,
      targetArgs: Array.isArray(args.targetArgs) ? args.targetArgs : [],
      cwd: args.cwd || process.cwd(),
      plan,
      gateId: args.gateId ?? null,
      commit: args.commit ?? null,
      timeoutMs: Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : 60_000,
      caseworkBin: args.caseworkBin ?? 'casework',
      assertions: args.assertions && typeof args.assertions === 'object' ? args.assertions : {},
    });
  }

  if (name === 'vp_run') {
    const plan = loadPlanFromArgs(args);
    const validation = validatePlan(plan);
    if (!validation.ok) {
      throw new Error(`Invalid plan (${validation.problems.length} problem(s)): ${validation.problems[0]?.at}: ${validation.problems[0]?.message}`);
    }

    const hasPlanPath = typeof args.planPath === 'string' && args.planPath.trim().length > 0;
    const writePlan = Boolean(args.writePlan);
    if (writePlan && !hasPlanPath) {
      throw new Error('vp_run option "writePlan" requires "planPath"');
    }

    const isolated = Boolean(args.isolated);
    if (args.ref !== undefined && args.ref !== null && !isolated) {
      throw new Error('vp_run option "ref" requires isolated: true');
    }

    let concurrency = 1;
    if (args.concurrency !== undefined && args.concurrency !== null) {
      if (!Number.isInteger(args.concurrency) || args.concurrency < 1) {
        throw new Error(`vp_run "concurrency" must be a positive integer (got ${args.concurrency})`);
      }
      concurrency = args.concurrency;
    }

    const hasSigningKeyPath = typeof args.signingKeyPath === 'string' && args.signingKeyPath.trim().length > 0;
    const hasHmacEnvVar = typeof args.hmacEnvVar === 'string' && args.hmacEnvVar.trim().length > 0;
    if (hasSigningKeyPath && hasHmacEnvVar) {
      throw new Error('vp_run accepts either "signingKeyPath" or "hmacEnvVar", not both');
    }
    let signingKey = null;
    if (hasSigningKeyPath) {
      signingKey = readFileSync(resolve(args.signingKeyPath.trim()), 'utf8');
    } else if (hasHmacEnvVar) {
      signingKey = readEnvSecretFromArg(args.hmacEnvVar, 'hmacEnvVar');
    }

    const repoDir = args.repoDir || process.cwd();
    const resolvedPlanPath = hasPlanPath ? resolve(args.planPath.trim()) : null;
    const planDir = resolvedPlanPath ? dirname(resolvedPlanPath) : resolve(repoDir);

    const { updatedPlan, results, headCommit, receipts } = await runPlanGates(plan, {
      repoDir,
      planDir,
      gateIds: Array.isArray(args.gateIds) && args.gateIds.length ? args.gateIds.map(String) : null,
      phase: args.phase || 'merge',
      writeArtifacts: args.writeArtifacts !== undefined ? Boolean(args.writeArtifacts) : true,
      timeoutMs: Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : 120_000,
      receiptsDir: typeof args.receiptsDir === 'string' && args.receiptsDir.trim() ? args.receiptsDir.trim() : null,
      signingKey,
      keyId: typeof args.keyId === 'string' && args.keyId.trim() ? args.keyId.trim() : null,
      baseSha: typeof args.baseSha === 'string' && args.baseSha.trim() ? args.baseSha.trim() : null,
      falsifyBase: typeof args.falsifyBase === 'string' && args.falsifyBase.trim() ? args.falsifyBase.trim() : null,
      autoProbe: args.autoProbe || 'none',
      proxy: Boolean(args.proxy),
      blockEgress: Boolean(args.blockEgress),
      allowHosts: Array.isArray(args.allowHosts) ? args.allowHosts : null,
      isolated,
      concurrency,
      ...(isolated && typeof args.ref === 'string' && args.ref.trim() ? { ref: args.ref.trim() } : {}),
    });

    if (writePlan && resolvedPlanPath) {
      mkdirSync(dirname(resolvedPlanPath), { recursive: true });
      writeFileSync(resolvedPlanPath, `${JSON.stringify(updatedPlan, null, 2)}\n`, 'utf8');
    }

    return {
      headCommit,
      allPassed: results.every(r => r.ok),
      results,
      receipts,
      updatedPlan,
      ...(writePlan && resolvedPlanPath ? { wrotePlanPath: resolvedPlanPath } : {}),
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

/**
 * Pure async JSON-RPC 2.0 dispatcher for the verification-planning MCP server.
 * Returns a JSON-RPC 2.0 response object, or `null` for notifications that require no reply.
 */
export async function handleMcpRequest(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return jsonRpcError(null, -32600, 'Invalid Request');
  }

  const isNotification = !Object.prototype.hasOwnProperty.call(msg, 'id') || msg.id === undefined;
  const id = isNotification ? undefined : msg.id;

  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method.length) {
    return jsonRpcError(id, -32600, 'Invalid Request');
  }

  const { method, params } = msg;

  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return isNotification ? null : jsonRpcResult(id, {});
  }

  if (isNotification) {
    return null;
  }

  if (method === 'initialize') {
    const requestedVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : null;
    const protocolVersion = requestedVersion && SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
      ? requestedVersion
      : MCP_PROTOCOL_VERSION;
    return jsonRpcResult(id, {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: 'verification-planning',
        version: SERVER_VERSION,
      },
    });
  }

  if (method === 'ping') {
    return jsonRpcResult(id, {});
  }

  if (method === 'tools/list') {
    return jsonRpcResult(id, { tools: MCP_TOOLS });
  }

  if (method === 'tools/call') {
    const toolName = typeof params?.name === 'string' ? params.name : '';
    if (!toolName || !TOOL_NAMES.has(toolName)) {
      return jsonRpcResult(id, toolReply({ error: `Unknown tool: ${toolName || '(missing name)'}` }, true));
    }
    try {
      const result = await executeTool(toolName, params?.arguments);
      return jsonRpcResult(id, toolReply(result, false));
    } catch (error) {
      return jsonRpcResult(id, toolReply({ error: error instanceof Error ? error.message : String(error) }, true));
    }
  }

  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

/**
 * Start a newline-delimited JSON-RPC 2.0 stdio MCP server over `input` and `output`.
 * Resolves when `input` closes or `close()` / `signal` stops the server.
 * Never writes non-JSON-RPC output to `output`.
 */
export function startMcpServer({ input = process.stdin, output = process.stdout, signal = null } = {}) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  const writeMessage = payload => {
    output.write(`${JSON.stringify(payload)}\n`);
  };

  const onAbort = () => rl.close();
  if (signal) {
    if (signal.aborted) rl.close();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const done = (async () => {
    try {
      for await (const rawLine of rl) {
        const line = rawLine.trim();
        if (!line) continue;

        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          writeMessage(jsonRpcError(null, -32700, 'Parse error'));
          continue;
        }

        let response;
        try {
          response = await handleMcpRequest(parsed);
        } catch (error) {
          response = jsonRpcError(
            parsed && typeof parsed === 'object' ? parsed.id : null,
            -32603,
            error instanceof Error ? error.message : String(error),
          );
        }
        if (response !== null) {
          writeMessage(response);
        }
      }
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
      rl.close();
    }
  })();

  done.close = () => rl.close();
  return done;
}
