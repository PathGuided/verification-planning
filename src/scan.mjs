import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { analyzeDiffImpact } from './impact.mjs';

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'target', '.venv', 'venv',
  '_build', 'deps', 'vendor', '.next', '.nuxt', 'coverage', '.cache', '.pytest_cache',
]);

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|spec|specs|e2e)\/|\.(?:test|spec)\.[a-z0-9]+$|(?:^|\/)(?:test[-_][^/]+|[^/]+_test)\.[a-z0-9]+$/i;
const DOC_FILE_RE = /\.(?:md|mdx|txt|rst|adoc|po|pot)$|(?:^|\/)(?:README|CHANGELOG|LICENSE|NOTICE|PROVENANCE)(?:\.[a-z0-9]+)?$|(?:^|\/)\.github\/FUNDING\.ya?ml$/i;
const EXAMPLE_FILE_RE = /(?:^|\/)(?:examples?|demos?|fixtures?|samples?)\//i;
const METADATA_DATA_FILE_RE = /\.(?:json|jsonc|ya?ml|toml|ini|cfg|conf|po|pot|xml|lock|csv|tsv)$/i;
const UI_FILE_RE = /\.(?:tsx|jsx|vue|svelte|html|htm|css|scss|sass|less|heex|erb|twig|blade\.php)$|(?:^|\/)(?:components|pages|views|templates|styles|public|frontend|web|ui)\//i;
const STYLE_ONLY_RE = /\.(?:css|scss|sass|less|svg|png|jpe?g|webp|ico|woff2?)$/i;
const ROUTE_FILE_RE = /(?:^|\/)(?:routes?|controllers?|handlers?|endpoints?|api|pages\/api|app\/api|resolvers?|graphql|rpc|views|server)\b/i;
const AUTH_FILE_RE = /(?:auth|login|session|token|jwt|oauth|rbac|acl|perm|policy|tenant|account|guard|middleware|security|secret|crypto)/i;
const DATA_FILE_RE = /(?:^|\/)(?:models?|repos?(?:itories)?|queries|db|database|storage|store|dao|prisma|drizzle|sql)\b|\.(?:sql|prisma)$/i;
const MIGRATION_DIR_FILE_RE = /(?:^|\/)(?:migrations?|migrate|alembic\/versions|db\/migrate|priv\/repo\/migrations|flyway|liquibase)\/[^/]+\.(?:sql|mjs|cjs|js|ts|py|rb|ex|exs|go|rs)$/i;
const MIGRATION_FILE_RE = /(?:^|\/)(?:migrations?|migrate|alembic\/versions|db\/migrate|priv\/repo\/migrations|flyway|liquibase)\/(?!\.formatter\.exs$)[^/]+$|\.sql$/i;
const JOB_FILE_RE = /(?:^|\/)(?:jobs?|workers?|queues?|cron|tasks?|consumers?|events?|webhooks?)\b/i;
const DEPLOY_FILE_RE = /(?:^|\/)(?:Dockerfile(?:\.[^/]+)?|Containerfile(?:\.[^/]+)?|(?:docker-compose|compose)[^/]*\.ya?ml|fly\.toml|Procfile|Makefile|Justfile|render\.ya?ml|vercel\.json|netlify\.toml|\.gitlab-ci\.ya?ml|\.github\/workflows\/[^/]+\.ya?ml)$|(?:^|\/)(?:terraform|infra)\/.*\.(?:tf|tfvars|hcl|ya?ml)$|(?:^|\/)(?:deploy|k8s|kubernetes|helm|charts)\/.*\.(?:ya?ml|tpl|sh|tf|hcl|toml)$|\.(?:tf|tfvars)$/i;
const DEP_FILE_RE = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|pyproject\.toml|requirements[^/]*\.txt|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|go\.mod|go\.sum|Cargo\.toml|Cargo\.lock|mix\.exs|mix\.lock|Gemfile(?:\.lock)?|pom\.xml|build\.gradle(?:\.kts)?)$/i;
const LOCKFILE_RE = /(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|requirements[^/]*\.txt|poetry\.lock|uv\.lock|Pipfile\.lock|go\.mod|go\.sum|Cargo\.lock|mix\.lock|Gemfile\.lock)$/i;

const SKIP_TEST_RE = /^\s*(?:(?:test|it|describe|context|suite)\.(?:skip|todo)\s*\(|(?:xit|xdescribe|xtest)\s*\(|@pytest\.mark\.skip\b|t\.Skip\s*\(|#\[ignore\b|@tag\s+:skip\b)/;
const ASSERTION_RE = /\b(?:assert(?:\.\w+)?|expect|should|rejects|throws|t\.(?:Error|Fatal|Fail)|assert_eq!|assert_ne!|assert!|refute)\b/;
const DESTRUCTIVE_DDL_RE = [
  { label: 'DROP TABLE', re: /\bDROP\s+TABLE\b/i },
  { label: 'DROP COLUMN', re: /\bDROP\s+COLUMN\b/i },
  { label: 'ALTER COLUMN TYPE', re: /\bALTER\s+COLUMN\b[^;\n]*\bTYPE\b/i },
  { label: 'NOT NULL without DEFAULT', re: /\bADD\s+COLUMN\b(?![^;\n]*\bDEFAULT\b)[^;\n]*\bNOT\s+NULL\b/i },
  { label: 'TRUNCATE', re: /\bTRUNCATE\s+(?:TABLE\s+)?\w+/i },
  { label: 'non-concurrent CREATE INDEX', re: /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?!CONCURRENTLY\b)/i },
  { label: 'RENAME TABLE/COLUMN', re: /\bRENAME\s+(?:TABLE|COLUMN|TO)\b/i },
];
const ENV_READ_RE = /(?:process\.env\.([A-Z][A-Z0-9_]{1,})|process\.env\[['"]([A-Z][A-Z0-9_]{1,})['"]\]|os\.(?:getenv|Getenv)\(\s*['"]([A-Z][A-Z0-9_]{1,})['"]|os\.environ(?:\.get)?\(\s*['"]([A-Z][A-Z0-9_]{1,})['"]|os\.environ\[['"]([A-Z][A-Z0-9_]{1,})['"]\]|std::env::var\(\s*['"]([A-Z][A-Z0-9_]{1,})['"]|System\.get_env\(\s*['"]([A-Z][A-Z0-9_]{1,})['"]|ENV\[['"]([A-Z][A-Z0-9_]{1,})['"]\])/g;
const IGNORED_ENV_VARS = new Set([
  'NODE_ENV', 'CI', 'DEBUG', 'PATH', 'HOME', 'USER', 'TMPDIR', 'TEMP', 'TMP', 'TZ', 'LANG', 'NO_COLOR', 'FORCE_COLOR',
  'VERIFICATION_TELEMETRY_FILE', 'VERIFICATION_TELEMETRY_URL',
  'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_PROTOCOL',
]);
const URL_RE = /\bhttps?:\/\/([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})(?::\d+)?(?:\/[^\s'"`<>)]*)?/g;
const IGNORED_URL_HOSTS = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|example\.(?:com|org|net)|json-schema\.org|www\.w3\.org|schemas\..+|github\.com|arxiv\.org|developer\.mozilla\.org)$/i;
const NON_FETCH_HTTP_CLIENT_RE = /\b(?:axios(?:\.\w+)?\s*\(|https?\.(?:request|get)\s*\(|requests\.(?:get|post|put|patch|delete|request)\s*\(|httpx\.|http\.(?:Get|Post|Do)\s*\(|reqwest::|Req\.(?:get|post|put|patch|delete|request)\b)/;
const FETCH_CALL_RE = /\bfetch\s*\(\s*([^,)\n]+)/g;
const RELATIVE_PATH_LITERAL_RE = /^['"`]\/(?!\/)/;
const AUTH_GUARD_RE = /\b(?:auth|authorize|permission|role|owner|accountId|account_id|tenantId|tenant_id|orgId|org_id|session|isAdmin|canAccess|forbid|403|401)\b/i;
const SWALLOWED_ERROR_RE = /catch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\/[^\n]*)?\s*\}|except(?:\s+[^:]+)?:\s*(?:pass|\.\.\.)\s*$/;
const LOOP_QUERY_HINT_RE = /\b(?:for\s*\(|for\s+\w+\s+(?:of|in)\b|\.forEach\s*\(|\.map\s*\(\s*(?:async\b|\w+\s*=>))/;
const QUERY_CALL_RE = /(?:\.(?:query|execute|findOne|findUnique|findFirst|findMany)\s*\(|\bRepo\.(?:get|all|one)\s*\()/;
const RISKY_CODE_RE = [
  { label: 'raw HTML injection (dangerouslySetInnerHTML / innerHTML)', re: /\b(?:dangerouslySetInnerHTML|\.innerHTML\s*=)/ },
  { label: 'dynamic code execution (eval / new Function)', re: /\b(?:eval\s*\(|new\s+Function\s*\()/ },
  { label: 'disabled TLS verification', re: /\brejectUnauthorized\s*:\s*false\b|\bverify\s*=\s*False\b|\bInsecureSkipVerify\s*:\s*true\b/ },
  { label: 'SQL string interpolation', re: /(?:SELECT|INSERT|UPDATE|DELETE)\b[^`'\n]*\$\{[^}]+\}/i },
];

const isCommentOrRegexLine = line => {
  const t = line.trim();
  return !t || t.startsWith('//') || t.startsWith('#') || t.startsWith('*') || t.startsWith('/*') || /\b(?:const|let|var)\s+[A-Z0-9_]+\s*=\s*\/|re:\s*\//.test(t);
};

function hasLoopNearQuery(lines) {
  for (let i = 0; i < lines.length; i += 1) {
    if (isCommentOrRegexLine(lines[i])) continue;
    if (!LOOP_QUERY_HINT_RE.test(lines[i])) continue;
    const end = Math.min(lines.length, i + 10);
    for (let j = i; j < end; j += 1) {
      if (isCommentOrRegexLine(lines[j])) continue;
      if (QUERY_CALL_RE.test(lines[j])) return true;
    }
  }
  return false;
}

function hasOutboundHttpClient(lines) {
  for (const line of lines) {
    if (NON_FETCH_HTTP_CLIENT_RE.test(line)) return true;
    for (const m of line.matchAll(FETCH_CALL_RE)) {
      const arg = (m[1] || '').trim();
      if (!RELATIVE_PATH_LITERAL_RE.test(arg)) return true;
    }
  }
  return false;
}

function manifestHunkTouchesDeps(file, hunk) {
  if (LOCKFILE_RE.test(file)) return true;
  const changed = [...hunk.added, ...hunk.removed];
  if (/(?:^|\/)package\.json$/.test(file)) {
    return changed.some(line => /"(?:dependencies|devDependencies|peerDependencies|optionalDependencies)"/.test(line)
      || (/^\s*"[^"]+"\s*:\s*"[\^~>=<*\d]/.test(line) && !/"(?:version|node)"\s*:/.test(line)));
  }
  if (/(?:^|\/)mix\.exs$/.test(file)) {
    return changed.some(line => /\bdefp?\s+deps\b|\{\s*:[a-z0-9_]+\s*,|~>|\b(?:hex|github|git|path|override|organization)\s*:/.test(line));
  }
  return changed.length > 0;
}

function classifyGithubWorkflow(text) {
  if (!text) return 'automatic';
  const lines = text.split(/\r?\n/);
  const triggers = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const stripped = lines[i].replace(/#.*$/, '');
    const onMatch = /^['"]?on['"]?\s*:\s*(.*)$/.exec(stripped);
    if (!onMatch) continue;
    const rest = onMatch[1].trim();
    if (rest) {
      const cleaned = rest.replace(/^\[/, '').replace(/\]$/, '');
      for (const part of cleaned.split(',')) {
        const tok = part.trim().replace(/^['"]|['"]$/g, '');
        if (tok) triggers.add(tok);
      }
      break;
    }
    let childIndent = null;
    for (let j = i + 1; j < lines.length; j += 1) {
      const subNoComment = lines[j].replace(/#.*$/, '');
      if (!subNoComment.trim()) continue;
      const indentMatch = /^(\s+)/.exec(subNoComment);
      if (!indentMatch) break;
      const indent = indentMatch[1].length;
      if (childIndent === null) childIndent = indent;
      if (indent > childIndent) continue;
      if (indent < childIndent) break;
      const trimmed = subNoComment.trim();
      const listMatch = /^-\s+['"]?([A-Za-z0-9_-]+)['"]?/.exec(trimmed);
      if (listMatch) {
        triggers.add(listMatch[1]);
        continue;
      }
      const keyMatch = /^['"]?([A-Za-z0-9_-]+)['"]?\s*:/.exec(trimmed);
      if (keyMatch) triggers.add(keyMatch[1]);
    }
    break;
  }

  if (triggers.size > 0 && [...triggers].every(t => t === 'workflow_dispatch')) {
    return 'manual';
  }
  return 'automatic';
}

function shellQuotePath(relPath) {
  const path = relPath.startsWith('-') ? './' + relPath : relPath;
  return /^[a-zA-Z0-9_@./+-]+$/.test(path) ? path : '"' + path + '"';
}

function formatAffectedTestsTitle(affectedTests) {
  const prefix = `Run affected local test${affectedTests.length === 1 ? '' : 's'}: `;
  const shown = [];
  for (const file of affectedTests) {
    const candidate = shown.length ? `${shown.join(', ')}, ${file}` : file;
    const remaining = affectedTests.length - (shown.length + 1);
    const suffix = remaining > 0 ? ` (+${remaining} more)` : '';
    if ((prefix + candidate + suffix).length > 155 && shown.length > 0) break;
    shown.push(file);
  }
  const remaining = affectedTests.length - shown.length;
  const suffix = remaining > 0 ? ` (+${remaining} more)` : '';
  return `${prefix}${shown.join(', ')}${suffix}`.slice(0, 160);
}

const MAX_TARGETED_TEST_FILES = 20;

function buildTargetedTestCommand(inventory, affectedTestFiles) {
  if (!affectedTestFiles.length) return inventory.primaryTestCommand || null;
  // Plans may run under either sh or cmd.exe. Fall back for characters
  // that can expand even in a double-quoted argument on either shell.
  if (affectedTestFiles.length > MAX_TARGETED_TEST_FILES ||
      affectedTestFiles.some(file => /["\\$\x60%!\r\n]/.test(file))) {
    return inventory.primaryTestCommand || null;
  }
  const runners = inventory.testRunners || [];
  const hasRunner = name => runners.some(r => r.runner === name);
  const npmTestCmd = runners.find(r => r.runner === 'npm-script')?.command || '';

  const jsTests = affectedTestFiles.filter(f => /\.(?:mjs|cjs|js|ts|mts|cts|jsx|tsx)$/i.test(f));
  const pyTests = affectedTestFiles.filter(f => /\.py$/i.test(f));
  const exTests = affectedTestFiles.filter(f => /\.exs$/i.test(f));
  const goTests = affectedTestFiles.filter(f => /_test\.go$/i.test(f));

  if (jsTests.length === affectedTestFiles.length) {
    const args = jsTests.map(shellQuotePath).join(' ');
    if (hasRunner('vitest')) return `npx vitest run ${args}`;
    if (hasRunner('jest')) return `npx jest ${args}`;
    if (hasRunner('mocha')) return `npx mocha ${args}`;
    if (hasRunner('ava')) return `npx ava ${args}`;
    if (/\bnode\s+--test\b/.test(npmTestCmd) || inventory.stacks.includes('node')) {
      return `node --test ${args}`;
    }
  }
  if (pyTests.length === affectedTestFiles.length && hasRunner('pytest')) {
    return `pytest ${pyTests.map(shellQuotePath).join(' ')}`;
  }
  if (exTests.length === affectedTestFiles.length && hasRunner('mix-test')) {
    return `mix test ${exTests.map(shellQuotePath).join(' ')}`;
  }
  if (goTests.length === affectedTestFiles.length && hasRunner('go-test')) {
    const pkgDirs = [...new Set(goTests.map(f => {
      const dir = normalizeRel(dirname(f));
      return !dir || dir === '.' ? './.' : `./${dir}`;
    }))].sort();
    return `go test ${pkgDirs.map(shellQuotePath).join(' ')}`;
  }
  return inventory.primaryTestCommand || null;
}

const normalizeRel = value => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '');

function safeGit(repoDir, args, { allowFail = false } = {}) {
  const res = spawnSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 15000,
    windowsHide: true,
  });
  if (res.status !== 0) {
    if (allowFail) return null;
    throw new Error(`git ${args.join(' ')} failed: ${(res.stderr || res.stdout || '').trim()}`);
  }
  return res.stdout;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readTextSafe(filePath, maxBytes = 256 * 1024) {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function walkFiles(rootDir, { maxDepth = 4, maxFiles = 2000 } = {}) {
  const found = [];
  const visit = (dir, depth) => {
    if (depth > maxDepth || found.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= maxFiles) break;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const rel = normalizeRel(relative(rootDir, full));
      if (entry.isDirectory()) {
        visit(full, depth + 1);
      } else if (entry.isFile()) {
        found.push(rel);
      }
    }
  };
  visit(rootDir, 0);
  return found.sort();
}

const MAX_CAPABILITY_EVIDENCE = 10;

/**
 * Inspect a repository's language stacks, test runners, typecheck/build commands, and
 * verification/telemetry capabilities (controllability and observability inventory).
 */
export function inventoryRepo(repoDir) {
  const root = resolve(repoDir);
  const files = walkFiles(root);
  const stacks = new Set();
  const testRunners = [];
  const capabilities = {
    isolatedDatabase: { present: false, evidence: [] },
    httpBoundaryHarness: { present: false, evidence: [] },
    browserHarness: { present: false, evidence: [] },
    structuredLogs: { present: false, evidence: [] },
    traceCollector: { present: false, evidence: [] },
    migrationTooling: { present: false, evidence: [] },
    deployConfig: { present: false, evidence: [] },
    ciWorkflows: { present: false, informationalOnly: true, automatic: [], manual: [], evidence: [] },
    casework: { present: false, evidence: [] },
  };

  const addCap = (key, note) => {
    capabilities[key].present = true;
    if (
      capabilities[key].evidence.length < MAX_CAPABILITY_EVIDENCE
      && !capabilities[key].evidence.includes(note)
    ) {
      capabilities[key].evidence.push(note);
    }
  };

  const fileSet = new Set(files);
  const pkgPath = join(root, 'package.json');
  const pkg = existsSync(pkgPath) ? readJsonSafe(pkgPath) : null;
  let primaryTestCommand = null;
  let typecheckCommand = null;
  let buildCommand = null;

  if (pkg) {
    stacks.add('node');
    const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}), ...(pkg.peerDependencies || {}) };
    const depNames = Object.keys(allDeps);
    if (depNames.includes('typescript') || fileSet.has('tsconfig.json')) stacks.add('typescript');
    if (pkg.scripts?.test) {
      testRunners.push({ runner: 'npm-script', command: pkg.scripts.test });
      primaryTestCommand = 'npm test';
    }
    if (pkg.scripts?.typecheck) typecheckCommand = 'npm run typecheck';
    else if (pkg.scripts?.['type-check']) typecheckCommand = 'npm run type-check';
    else if (pkg.scripts?.check) typecheckCommand = 'npm run check';
    if (pkg.scripts?.build) buildCommand = 'npm run build';
    for (const [dep, name] of [['vitest', 'vitest'], ['jest', 'jest'], ['mocha', 'mocha'], ['ava', 'ava']]) {
      if (depNames.includes(dep)) testRunners.push({ runner: name, command: `npx ${name}` });
    }
    for (const dep of ['playwright', '@playwright/test', 'cypress', 'puppeteer']) {
      if (depNames.includes(dep)) addCap('browserHarness', `package.json:${dep}`);
    }
    for (const dep of ['supertest', 'light-my-request', 'undici', 'msw']) {
      if (depNames.includes(dep)) addCap('httpBoundaryHarness', `package.json:${dep}`);
    }
    for (const dep of ['testcontainers', '@testcontainers/postgresql', 'pg-mem', 'better-sqlite3', 'prisma', 'drizzle-orm', 'knex']) {
      if (depNames.includes(dep)) {
        if (dep === 'prisma' || dep === 'drizzle-orm' || dep === 'knex') addCap('migrationTooling', `package.json:${dep}`);
        if (dep.includes('testcontainers') || dep === 'pg-mem' || dep === 'better-sqlite3') addCap('isolatedDatabase', `package.json:${dep}`);
      }
    }
    for (const dep of ['pino', 'winston', 'bunyan', 'roarr', 'consola']) {
      if (depNames.includes(dep)) addCap('structuredLogs', `package.json:${dep}`);
    }
    for (const dep of depNames.filter(d => d.startsWith('@opentelemetry/'))) {
      addCap('traceCollector', `package.json:${dep}`);
    }
  }
  if (fileSet.has('tsconfig.json')) {
    stacks.add('typescript');
    typecheckCommand ??= 'npx tsc --noEmit';
  }

  // Python
  const pyproject = readTextSafe(join(root, 'pyproject.toml')) || '';
  const requirements = readTextSafe(join(root, 'requirements.txt')) || '';
  const devReqFiles = files.filter(f => /(?:^|\/)(?:requirements[-_][^/]+|dev-requirements)\.txt$/i.test(f)).slice(0, 5);
  const devReqText = devReqFiles.map(f => readTextSafe(join(root, f)) || '').join('\n');
  const pyText = `${pyproject}\n${requirements}\n${devReqText}`;
  if (pyproject || requirements || files.some(f => f.endsWith('.py'))) {
    stacks.add('python');
    if (/\bpytest\b/i.test(pyText) || files.some(f => f.endsWith('pytest.ini') || f.endsWith('conftest.py'))) {
      testRunners.push({ runner: 'pytest', command: 'pytest' });
      primaryTestCommand ??= 'pytest';
    }
    if (/\b(?:httpx|TestClient|starlette|fastapi|django)\b/i.test(pyText)) addCap('httpBoundaryHarness', 'python test client');
    if (/\bplaywright\b/i.test(pyText)) addCap('browserHarness', 'python:playwright');
    if (/\b(?:testcontainers|pytest-postgresql|sqlite3)\b/i.test(pyText)) addCap('isolatedDatabase', 'python db test fixture');
    if (/\b(?:structlog|loguru|python-json-logger)\b/i.test(pyText)) addCap('structuredLogs', 'python structured logger');
    if (/\bopentelemetry\b/i.test(pyText)) addCap('traceCollector', 'python:opentelemetry');
    if (/\balembic\b/i.test(pyText) || files.some(f => f.startsWith('alembic/'))) addCap('migrationTooling', 'alembic');
  }

  // Go
  const goMod = readTextSafe(join(root, 'go.mod')) || '';
  if (goMod || files.some(f => f.endsWith('.go'))) {
    stacks.add('go');
    testRunners.push({ runner: 'go-test', command: 'go test ./...' });
    primaryTestCommand ??= 'go test ./...';
    if (goMod) buildCommand ??= 'go build ./...';
    if (/\btestcontainers-go\b/.test(goMod)) addCap('isolatedDatabase', 'go.mod:testcontainers-go');
    if (/\b(?:uber-go\/zap|rs\/zerolog|slog)\b/.test(goMod)) addCap('structuredLogs', 'go structured logger');
    if (/\bgo\.opentelemetry\.io\/otel\b/.test(goMod)) addCap('traceCollector', 'go.mod:opentelemetry');
    if (/\b(?:goose|golang-migrate|atlas)\b/.test(goMod)) addCap('migrationTooling', 'go migration tool');
  }

  // Rust
  const cargoToml = readTextSafe(join(root, 'Cargo.toml')) || '';
  if (cargoToml) {
    stacks.add('rust');
    testRunners.push({ runner: 'cargo-test', command: 'cargo test' });
    primaryTestCommand ??= 'cargo test';
    typecheckCommand ??= 'cargo check';
    if (/\btracing\b/.test(cargoToml)) addCap('structuredLogs', 'Cargo.toml:tracing');
    if (/\bopentelemetry\b/.test(cargoToml)) addCap('traceCollector', 'Cargo.toml:opentelemetry');
    if (/\bsqlx\b/.test(cargoToml)) addCap('migrationTooling', 'Cargo.toml:sqlx');
  }

  // Elixir
  const mixExs = readTextSafe(join(root, 'mix.exs')) || '';
  if (mixExs) {
    stacks.add('elixir');
    testRunners.push({ runner: 'mix-test', command: 'mix test' });
    primaryTestCommand ??= 'mix test';
    buildCommand ??= 'mix compile --warnings-as-errors';
    if (/\becto_sql\b/.test(mixExs)) {
      addCap('isolatedDatabase', 'mix.exs:ecto_sql');
      addCap('migrationTooling', 'mix.exs:ecto_sql');
    }
    if (/\bphoenix\b/.test(mixExs)) addCap('httpBoundaryHarness', 'mix.exs:phoenix ConnCase');
    if (/\b(?:wallaby|phoenix_test_playwright|playwright|hound)\b/.test(mixExs)) addCap('browserHarness', 'mix.exs:browser-harness');
    if (/\bopentelemetry\b/.test(mixExs)) addCap('traceCollector', 'mix.exs:opentelemetry');
  }

  // File-level signals across all stacks
  let browserHelperProbes = 0;
  for (const file of files) {
    if (/(?:^|\/)(?:docker-compose|compose)[^/]*\.ya?ml$/i.test(file)) {
      const compose = readTextSafe(join(root, file)) || '';
      if (/\b(?:postgres|mysql|mariadb|redis|mongo|clickhouse|sqlite)\b/i.test(compose)) {
        addCap('isolatedDatabase', file);
      }
      addCap('deployConfig', file);
    }
    if (
      MIGRATION_DIR_FILE_RE.test(file)
      && !TEST_FILE_RE.test(file)
      && !EXAMPLE_FILE_RE.test(file)
      && !/(?:^|\/)\.formatter\.exs$/i.test(file)
    ) {
      addCap('migrationTooling', file);
    }
    if (DEPLOY_FILE_RE.test(file)) {
      if (/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(file)) {
        const wfText = readTextSafe(join(root, file)) || '';
        const mode = classifyGithubWorkflow(wfText);
        if (mode === 'manual') {
          if (!capabilities.ciWorkflows.manual.includes(file)) capabilities.ciWorkflows.manual.push(file);
          addCap('ciWorkflows', `${file} (manual: workflow_dispatch)`);
        } else {
          if (!capabilities.ciWorkflows.automatic.includes(file)) capabilities.ciWorkflows.automatic.push(file);
          addCap('ciWorkflows', `${file} (automatic)`);
        }
      } else if (file === '.gitlab-ci.yml' || file === '.gitlab-ci.yaml') {
        if (!capabilities.ciWorkflows.automatic.includes(file)) capabilities.ciWorkflows.automatic.push(file);
        addCap('ciWorkflows', `${file} (automatic)`);
      } else {
        addCap('deployConfig', file);
      }
    }
    if (/(?:^|\/)playwright\.config\.|(?:^|\/)cypress\.config\./i.test(file)) addCap('browserHarness', file);
    if (
      !capabilities.browserHarness.present
      && browserHelperProbes < 20
      && /(?:^|\/)(?:tests?|e2e|spec)\/.*(?:browser|playwright|e2e|conftest)[^/]*\.(?:py|mjs|js|ts|ex|exs)$/i.test(file)
    ) {
      browserHelperProbes += 1;
      const helperText = readTextSafe(join(root, file), 64 * 1024) || '';
      if (/\b(?:playwright|wallaby|cypress|puppeteer)\b/i.test(helperText)) {
        addCap('browserHarness', file);
      }
    }
    if (/(?:^|\/)casework(?:\.json|\/)/i.test(file)) addCap('casework', file);
  }

  // Check if `casework` binary is installed on PATH
  const cwProbe = spawnSync('casework', ['--version'], { encoding: 'utf8', timeout: 2000 });
  if (cwProbe.status === 0) {
    addCap('casework', `PATH:${(cwProbe.stdout || '').trim() || 'casework'}`);
  }

  const testFiles = files.filter(f => TEST_FILE_RE.test(f));
  return {
    root,
    stacks: [...stacks],
    fileCount: files.length,
    testFileCount: testFiles.length,
    testRunners,
    primaryTestCommand,
    typecheckCommand,
    buildCommand,
    capabilities,
  };
}

/** Extract requirement IDs, referenced file paths, and risk keywords from a spec file. */
export function parseSpecFile(specPath) {
  const text = readTextSafe(resolve(specPath), 1024 * 1024);
  if (text === null) throw new Error(`Cannot read spec file: ${specPath}`);

  const requirements = [];
  const seenIds = new Set();
  for (const line of text.split(/\r?\n/)) {
    const idMatch = /\b((?:AC|REQ|FR|NFR|SC)-\d+)\b[:\s-]*(.*)/.exec(line);
    if (idMatch && !seenIds.has(idMatch[1])) {
      seenIds.add(idMatch[1]);
      requirements.push({ id: idMatch[1], text: idMatch[2].trim() || line.trim() });
    }
  }
  if (!requirements.length) {
    let idx = 1;
    for (const line of text.split(/\r?\n/)) {
      const bullet = /^\s*(?:[-*]\s+\[[ xX]\]|[-*]\s+(?:Must|Should|Users? can|An? \w+ can))\s+(.+)/.exec(line);
      if (bullet) {
        requirements.push({ id: `AC-${idx}`, text: bullet[1].trim() });
        idx += 1;
      }
    }
  }

  const mentionedPaths = new Set();
  for (const match of text.matchAll(/`([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)`/g)) {
    const candidate = normalizeRel(match[1]);
    if (!candidate.startsWith('http') && !candidate.includes('..')) mentionedPaths.add(candidate);
  }

  const riskSignals = [];
  for (const [label, re] of [
    ['billing/money', /\b(?:invoice|billing|payment|refund|charge|ledger|price|amount|currency)\b/i],
    ['auth/tenant-isolation', /\b(?:auth|permission|role|tenant|account isolation|unauthorized|forbidden|403|401|session|token)\b/i],
    ['data-migration', /\b(?:migration|schema|backfill|alter table|drop column|retained data)\b/i],
    ['performance/scale', /\b(?:latency|throughput|within \d+ ?(?:ms|s|seconds)|10,?000|N\+1|scale|budget)\b/i],
    ['external-service', /\b(?:bucket|s3|stripe|webhook|email|smtp|external api|storage permissions|iam)\b/i],
  ]) {
    if (re.test(text)) riskSignals.push(label);
  }

  return {
    path: specPath,
    requirements,
    mentionedPaths: [...mentionedPaths],
    riskSignals,
  };
}

function parseNameStatus(text) {
  const files = [];
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const parts = rawLine.split('\t');
    const status = parts[0]?.trim() || 'M';
    const filePath = normalizeRel(parts[parts.length - 1]);
    if (filePath) files.push({ status: status[0], path: filePath });
  }
  return files;
}

function classifyFile(filePath) {
  if (DOC_FILE_RE.test(filePath)) return ['docs'];
  if (TEST_FILE_RE.test(filePath)) return ['tests'];
  if (EXAMPLE_FILE_RE.test(filePath)) return ['examples'];
  const surfaces = [];
  if (DEP_FILE_RE.test(filePath)) surfaces.push('dependencies');
  if (MIGRATION_FILE_RE.test(filePath)) surfaces.push('schema-migrations');
  if (DEPLOY_FILE_RE.test(filePath)) surfaces.push('config-deploy');
  if (UI_FILE_RE.test(filePath)) surfaces.push('ui-frontend');
  if (ROUTE_FILE_RE.test(filePath)) surfaces.push('routes-api');
  if (AUTH_FILE_RE.test(filePath)) surfaces.push('auth-security');
  if (DATA_FILE_RE.test(filePath) && !/\.schema\.json$/i.test(filePath)) surfaces.push('data-queries');
  if (JOB_FILE_RE.test(filePath)) surfaces.push('jobs-async');
  if (!surfaces.length) {
    surfaces.push(METADATA_DATA_FILE_RE.test(filePath) ? 'config-metadata' : 'core-logic');
  }
  return surfaces;
}

function parseUnifiedDiff(diffText) {
  const byFile = new Map();
  let current = null;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      current = m ? normalizeRel(m[2]) : null;
      if (current && !byFile.has(current)) byFile.set(current, { added: [], removed: [] });
      continue;
    }
    if (!current) continue;
    if (line.startsWith('+++ ') || line.startsWith('--- ') || line.startsWith('@@ ')) continue;
    if (line.startsWith('+')) byFile.get(current).added.push(line.slice(1));
    else if (line.startsWith('-')) byFile.get(current).removed.push(line.slice(1));
  }
  return byFile;
}

function inferDefaultRange(repoDir) {
  const porcelain = safeGit(repoDir, ['status', '--porcelain'], { allowFail: true }) || '';
  if (porcelain.trim()) return { mode: 'working-tree', base: 'HEAD', head: 'working-tree' };

  const currentBranch = (safeGit(repoDir, ['branch', '--show-current'], { allowFail: true }) || '').trim();
  for (const candidate of ['origin/main', 'origin/master', 'main', 'master']) {
    if (candidate === currentBranch) continue;
    const base = safeGit(repoDir, ['merge-base', candidate, 'HEAD'], { allowFail: true });
    if (base && base.trim()) {
      const head = (safeGit(repoDir, ['rev-parse', 'HEAD'], { allowFail: true }) || '').trim();
      if (base.trim() !== head) return { mode: 'range', base: candidate, baseSha: base.trim(), head: 'HEAD', headSha: head };
    }
  }
  const hasParent = safeGit(repoDir, ['rev-parse', '--verify', 'HEAD~1'], { allowFail: true });
  if (hasParent) {
    const head = (safeGit(repoDir, ['rev-parse', 'HEAD'], { allowFail: true }) || '').trim();
    return { mode: 'range', base: 'HEAD~1', baseSha: hasParent.trim(), head: 'HEAD', headSha: head };
  }
  return { mode: 'working-tree', base: 'HEAD', head: 'working-tree' };
}

const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * Resolve a single canonical Git diff range shared by `analyzeDiffImpact` and
 * `buildSafetyContract` so committed-range checks never drift into working-tree mode
 * when a repository has uncommitted edits.
 */
export function resolveContractRange(repoDir, { base = null, head = 'HEAD', workingTree = false } = {}) {
  const root = resolve(repoDir);
  if (workingTree) {
    return { base: base || 'HEAD', head: 'HEAD', workingTree: true };
  }

  const targetHead = head || 'HEAD';
  const headSha = (safeGit(root, ['rev-parse', '--verify', `${targetHead}^{commit}`], { allowFail: true })
    || safeGit(root, ['rev-parse', '--verify', targetHead], { allowFail: true })
    || '').trim() || targetHead;

  let effectiveBase = base;
  if (!effectiveBase && headSha) {
    const currentBranch = (safeGit(root, ['branch', '--show-current'], { allowFail: true }) || '').trim();
    for (const candidate of ['origin/main', 'origin/master', 'main', 'master']) {
      if (targetHead === 'HEAD' && candidate === currentBranch) continue;
      const mb = (safeGit(root, ['merge-base', candidate, headSha], { allowFail: true }) || '').trim();
      if (mb && mb !== headSha) {
        effectiveBase = mb;
        break;
      }
    }
  }
  if (!effectiveBase && headSha) {
    const parent = (safeGit(root, ['rev-parse', '--verify', `${headSha}~1^{commit}`], { allowFail: true })
      || safeGit(root, ['rev-parse', '--verify', `${headSha}~1`], { allowFail: true })
      || '').trim();
    effectiveBase = parent || EMPTY_TREE_SHA;
  }

  return { base: effectiveBase, head: headSha, workingTree: false };
}

/**
 * Scan a Git repository's unmerged diff (committed range or working tree) and optional spec
 * to extract change-risk surfaces, unintended diff hazards, repo capabilities, recommendations,
 * and low-value exclusions.
 */
export function scanChange(repoDir, { base = null, head = null, workingTree = false, specPath = null } = {}) {
  const root = resolve(repoDir);
  const inventory = inventoryRepo(root);
  const spec = specPath ? parseSpecFile(specPath) : null;

  let rangeMode;
  let resolvedBase = base;
  let resolvedHead = head;
  let baseSha = null;
  let headSha = null;

  if (workingTree) {
    rangeMode = 'working-tree';
    resolvedBase = base || 'HEAD';
    resolvedHead = 'working-tree';
    baseSha = (safeGit(root, ['rev-parse', '--verify', resolvedBase], { allowFail: true }) || '').trim() || null;
  } else if (base || head) {
    rangeMode = 'range';
    resolvedBase = base || 'HEAD~1';
    resolvedHead = head || 'HEAD';
    baseSha = (safeGit(root, ['merge-base', resolvedBase, resolvedHead], { allowFail: true })
      || safeGit(root, ['rev-parse', resolvedBase], { allowFail: true }) || '').trim() || null;
    headSha = (safeGit(root, ['rev-parse', resolvedHead], { allowFail: true }) || '').trim() || null;
  } else {
    const inferred = inferDefaultRange(root);
    rangeMode = inferred.mode;
    resolvedBase = inferred.base;
    resolvedHead = inferred.head;
    baseSha = inferred.baseSha ?? ((safeGit(root, ['rev-parse', '--verify', resolvedBase], { allowFail: true }) || '').trim() || null);
    headSha = inferred.headSha ?? (rangeMode === 'working-tree' ? null : ((safeGit(root, ['rev-parse', 'HEAD'], { allowFail: true }) || '').trim() || null));
  }

  let changedFiles = [];
  let diffMap = new Map();

  if (rangeMode === 'working-tree') {
    const hasBase = Boolean(baseSha);
    if (hasBase) {
      changedFiles = parseNameStatus(safeGit(root, ['diff', '--name-status', '--no-renames', resolvedBase], { allowFail: true }) || '');
      diffMap = parseUnifiedDiff(safeGit(root, ['diff', '-U3', '--no-renames', resolvedBase], { allowFail: true }) || '');
    }
    const untracked = (safeGit(root, ['ls-files', '--others', '--exclude-standard'], { allowFail: true }) || '')
      .split(/\r?\n/).map(normalizeRel).filter(Boolean);
    const seen = new Set(changedFiles.map(f => f.path));
    for (const file of untracked) {
      if (!seen.has(file)) {
        changedFiles.push({ status: 'A', path: file });
        const content = readTextSafe(join(root, file), 128 * 1024);
        if (content !== null && !content.includes('\u0000')) {
          diffMap.set(file, { added: content.split(/\r?\n/), removed: [] });
        }
      }
    }
  } else {
    const rangeSpec = `${baseSha || resolvedBase}..${headSha || resolvedHead}`;
    changedFiles = parseNameStatus(safeGit(root, ['diff', '--name-status', '--no-renames', rangeSpec]));
    diffMap = parseUnifiedDiff(safeGit(root, ['diff', '-U3', '--no-renames', rangeSpec]));
  }

  const surfaceCounts = {};
  const filesBySurface = {};
  const addSurface = (surface, file) => {
    surfaceCounts[surface] = (surfaceCounts[surface] || 0) + 1;
    if (!filesBySurface[surface]) filesBySurface[surface] = [];
    if (!filesBySurface[surface].includes(file)) filesBySurface[surface].push(file);
  };

  const signals = {
    deletedTests: [],
    skippedTests: [],
    weakenedTests: [],
    dependencyFiles: [],
    newEnvVars: new Set(),
    outboundHosts: new Set(),
    httpClientFiles: new Set(),
    migrationFiles: [],
    destructiveDdl: [],
    deployFiles: [],
    authFiles: [],
    removedAuthGuards: [],
    swallowedErrors: [],
    riskyPatterns: [],
    possibleNPlusOne: [],
    outOfScopeFiles: [],
    styleOnlyUi: true,
    hasUiChanges: false,
    hasNonDocCodeChanges: false,
  };

  const specPathMatches = file => {
    if (!spec || !spec.mentionedPaths.length) return true;
    const norm = normalizeRel(file);
    return spec.mentionedPaths.some(sp => norm === sp || norm.startsWith(`${sp}/`) || sp.startsWith(`${norm}/`));
  };

  for (const entry of changedFiles) {
    const file = entry.path;
    const surfaces = classifyFile(file);
    for (const s of surfaces) addSurface(s, file);

    const isTest = surfaces.includes('tests');
    const isDoc = surfaces.includes('docs');
    const hunk = diffMap.get(file) || { added: [], removed: [] };

    if (!isDoc) signals.hasNonDocCodeChanges = true;
    if (surfaces.includes('ui-frontend')) {
      signals.hasUiChanges = true;
      if (!STYLE_ONLY_RE.test(file)) signals.styleOnlyUi = false;
    }
    if (spec && spec.mentionedPaths.length > 0 && !isDoc && !specPathMatches(file)) {
      signals.outOfScopeFiles.push(file);
    }

    if (isTest) {
      if (entry.status === 'D') signals.deletedTests.push(file);
      for (const line of hunk.added) {
        if (SKIP_TEST_RE.test(line)) {
          signals.skippedTests.push(`${file}: ${line.trim().slice(0, 80)}`);
          break;
        }
      }
      if (entry.status === 'M') {
        const addedAsserts = hunk.added.filter(l => ASSERTION_RE.test(l)).length;
        const removedAsserts = hunk.removed.filter(l => ASSERTION_RE.test(l)).length;
        if (removedAsserts >= 2 && removedAsserts > addedAsserts) {
          signals.weakenedTests.push(`${file} (${removedAsserts} assertion lines removed vs ${addedAsserts} added)`);
        }
      }
      continue;
    }

    if (isDoc || surfaces.includes('examples')) continue;

    if (surfaces.includes('dependencies') && manifestHunkTouchesDeps(file, hunk)) signals.dependencyFiles.push(file);
    if (surfaces.includes('schema-migrations')) signals.migrationFiles.push(file);
    if (surfaces.includes('config-deploy')) signals.deployFiles.push(file);
    if (surfaces.includes('auth-security')) signals.authFiles.push(file);

    const executableAdded = hunk.added.filter(line => !isCommentOrRegexLine(line));
    const addedText = executableAdded.join('\n');
    const isMetadataOrManifest = surfaces.includes('dependencies') || METADATA_DATA_FILE_RE.test(file);

    for (const m of addedText.matchAll(ENV_READ_RE)) {
      const name = m.slice(1).find(Boolean);
      if (name && !IGNORED_ENV_VARS.has(name)) signals.newEnvVars.add(name);
    }

    if (!isMetadataOrManifest) {
      for (const m of addedText.matchAll(URL_RE)) {
        const host = m[1].toLowerCase();
        if (!IGNORED_URL_HOSTS.test(host)) signals.outboundHosts.add(host);
      }
      if (hasOutboundHttpClient(executableAdded)) signals.httpClientFiles.add(file);
    }

    if (surfaces.includes('schema-migrations') || surfaces.includes('data-queries')) {
      for (const { label, re } of DESTRUCTIVE_DDL_RE) {
        if (re.test(addedText)) signals.destructiveDdl.push(`${file}: ${label}`);
      }
    }

    const normalizeGuardLine = line => line.trim().replace(/\s+/g, ' ');
    const addedNormalized = new Set(hunk.added.map(normalizeGuardLine).filter(Boolean));
    for (const line of hunk.removed) {
      if (addedNormalized.has(normalizeGuardLine(line))) continue;
      if (!isCommentOrRegexLine(line) && /\bif\s*\(/.test(line) && AUTH_GUARD_RE.test(line)) {
        signals.removedAuthGuards.push(`${file}: removed "${line.trim().slice(0, 80)}"`);
      }
    }

    if (SWALLOWED_ERROR_RE.test(addedText)) signals.swallowedErrors.push(file);
    for (const { label, re } of RISKY_CODE_RE) {
      if (re.test(addedText)) signals.riskyPatterns.push(`${file}: ${label}`);
    }

    if (hasLoopNearQuery(hunk.added)) {
      signals.possibleNPlusOne.push(file);
    }
  }

  const normalizedSignals = {
    ...signals,
    newEnvVars: [...signals.newEnvVars].sort(),
    outboundHosts: [...signals.outboundHosts].sort(),
    httpClientFiles: [...signals.httpClientFiles].sort(),
  };

  let impact = null;
  try {
    impact = analyzeDiffImpact(root, {
      base: baseSha || resolvedBase,
      head: rangeMode === 'working-tree' ? 'HEAD' : (headSha || resolvedHead),
      workingTree: rangeMode === 'working-tree',
    });
  } catch {
    impact = null;
  }

  const scan = {
    subject: {
      mode: spec ? 'spec-and-diff' : 'diff-review',
      base: baseSha || resolvedBase,
      head: headSha || resolvedHead,
      repository: '.',
    },
    spec,
    inventory,
    changedFiles,
    surfaces: surfaceCounts,
    filesBySurface,
    signals: normalizedSignals,
    impact,
  };

  return {
    ...scan,
    recommendations: recommendVerification(scan),
  };
}

/**
 * Derive merge-ability checks, deployment-safety checks, standing change receipts,
 * low-value/inapplicable exclusions, and missing capability gaps from a scan result.
 */
export function recommendVerification(scan) {
  const { signals, inventory, filesBySurface, changedFiles, spec, impact } = scan;
  const caps = inventory.capabilities;

  // 1. Standing change receipts ("what the change did that nobody asked for")
  const changeReceipts = [];
  let crIdx = 1;
  const pushCR = (category, status, summary, items = []) => {
    changeReceipts.push({ id: `CR-${crIdx++}`, category, status, summary, ...(items.length ? { items } : {}) });
  };

  const testIntegrityItems = [
    ...signals.deletedTests.map(f => `deleted test: ${f}`),
    ...signals.skippedTests.map(s => `skipped test: ${s}`),
    ...signals.weakenedTests.map(s => `reduced assertions: ${s}`),
  ];
  pushCR(
    'test-integrity',
    testIntegrityItems.length ? 'attention' : 'clean',
    testIntegrityItems.length
      ? `${testIntegrityItems.length} test deletion, skip, or assertion reduction flagged.`
      : 'No test files deleted, skipped, or visibly weakened.',
    testIntegrityItems,
  );

  if (signals.dependencyFiles.length) {
    pushCR('new-dependencies', 'attention', `Dependency manifests changed (${signals.dependencyFiles.length} file(s)).`, signals.dependencyFiles);
  }
  if (signals.removedAuthGuards.length || signals.authFiles.length) {
    pushCR(
      'permissions-and-auth',
      signals.removedAuthGuards.length ? 'blocked' : 'attention',
      signals.removedAuthGuards.length
        ? `Authorization/guard condition removed in diff (${signals.removedAuthGuards.length} location(s)).`
        : `Auth or permission-sensitive files modified (${signals.authFiles.length} file(s)).`,
      signals.removedAuthGuards.length ? signals.removedAuthGuards : signals.authFiles,
    );
  }
  if (signals.newEnvVars.length) {
    pushCR('env-and-config', 'attention', `New environment variable reads in diff: ${signals.newEnvVars.join(', ')}.`, signals.newEnvVars);
  }
  if (signals.outboundHosts.length || signals.httpClientFiles.length) {
    pushCR(
      'network-and-egress',
      'attention',
      signals.outboundHosts.length
        ? `New external host(s) referenced in non-test code: ${signals.outboundHosts.join(', ')}.`
        : `Outbound HTTP client call(s) added in ${signals.httpClientFiles.join(', ')}.`,
      signals.outboundHosts.length ? signals.outboundHosts : signals.httpClientFiles,
    );
  }
  if (signals.migrationFiles.length || signals.destructiveDdl.length || signals.deployFiles.length) {
    const items = [...signals.destructiveDdl, ...signals.migrationFiles, ...signals.deployFiles];
    pushCR(
      'schema-and-migrations',
      signals.destructiveDdl.length ? 'blocked' : 'attention',
      signals.destructiveDdl.length
        ? `Destructive or lock-risk DDL detected (${signals.destructiveDdl.length}); verify expand/contract rollout safety.`
        : `Schema or deployment configuration changed (${items.length} item(s)).`,
      items,
    );
  }
  if (spec && spec.mentionedPaths.length > 0) {
    pushCR(
      'scope-drift',
      signals.outOfScopeFiles.length ? 'attention' : 'clean',
      signals.outOfScopeFiles.length
        ? `${signals.outOfScopeFiles.length} non-doc file(s) changed outside paths referenced by the spec.`
        : 'All changed non-doc files align with paths referenced by the spec.',
      signals.outOfScopeFiles,
    );
  }
  for (const cr of impact?.changeReceipts || []) {
    pushCR(cr.category, cr.status, cr.summary, Array.isArray(cr.items) ? cr.items : []);
  }

  // 2. Risk posture
  let risk = 'low';
  let reversibility = 'easy';
  const riskReasons = [];
  if (signals.destructiveDdl.length) {
    risk = 'critical';
    reversibility = 'hard';
    riskReasons.push('destructive or locking DDL');
  } else if (signals.removedAuthGuards.length || signals.authFiles.length || signals.migrationFiles.length || spec?.riskSignals.includes('billing/money') || spec?.riskSignals.includes('auth/tenant-isolation') || (impact?.danglingSchemaRefs?.length > 0)) {
    risk = 'high';
    reversibility = (signals.migrationFiles.length || impact?.danglingSchemaRefs?.length) ? 'moderate' : 'easy';
    if (signals.removedAuthGuards.length || signals.authFiles.length) riskReasons.push('auth/permission boundary touched');
    if (signals.migrationFiles.length) riskReasons.push('database migration touched');
    if (spec?.riskSignals.includes('billing/money')) riskReasons.push('billing/money requirement');
    if (impact?.danglingSchemaRefs?.length > 0) riskReasons.push('dangling schema references in live app code');
  } else if (filesBySurface['routes-api']?.length || filesBySurface['data-queries']?.length || signals.deployFiles.length || signals.newEnvVars.length || signals.outboundHosts.length || (impact?.unupdatedCallers?.length > 0)) {
    risk = impact?.unupdatedCallers?.some(c => c.kind === 'removed') ? 'high' : 'medium';
    if (impact?.unupdatedCallers?.length > 0) riskReasons.push('untouched callers outside diff reference changed/removed exports');
    else riskReasons.push('runtime route, query, config, or external integration changed');
  } else {
    riskReasons.push('localized change without schema, auth, or deploy boundary changes');
  }

  // 3. Recommended merge-ability & deployment-safety receipts
  const mergeReceipts = [];
  const deployReceipts = [];
  const postDeployReceipts = [];

  if (signals.removedAuthGuards.length || signals.authFiles.length || spec?.riskSignals.includes('auth/tenant-isolation')) {
    const removedGuardFiles = signals.removedAuthGuards.map(entry => entry.split(':')[0]).filter(Boolean);
    const authScopePaths = [...new Set([
      ...signals.authFiles,
      ...removedGuardFiles,
      ...(!signals.authFiles.length && !removedGuardFiles.length ? (filesBySurface['routes-api'] || []) : []),
    ])];
    mergeReceipts.push({
      type: 'tried-to-break-it',
      priority: 'must-ship',
      disposable: false,
      origin: signals.removedAuthGuards.length || signals.authFiles.length ? 'diff' : 'spec',
      title: 'Unauthorized or cross-tenant caller is refused',
      failureHypothesis: signals.removedAuthGuards.length
        ? `Removed guard (${signals.removedAuthGuards[0]}) lets an unauthorized caller succeed.`
        : 'The changed path checks authentication but misses account/role ownership.',
      trigger: signals.removedAuthGuards.length ? signals.removedAuthGuards : signals.authFiles,
      scopePaths: authScopePaths,
    });
  }

  if (filesBySurface['data-queries']?.length || signals.possibleNPlusOne.length) {
    mergeReceipts.push({
      type: 'compared-it',
      priority: 'must-ship',
      disposable: false,
      origin: 'diff',
      title: 'Real database query results match independently worked fixture expectations',
      failureHypothesis: 'Query filters, joins, signs, or null handling return wrong rows against a real database.',
      trigger: filesBySurface['data-queries'] || signals.possibleNPlusOne,
      scopePaths: filesBySurface['data-queries'] || signals.possibleNPlusOne,
    });
  }

  if (signals.possibleNPlusOne.length || spec?.riskSignals.includes('performance/scale')) {
    mergeReceipts.push({
      type: 'measured-it',
      priority: 'important',
      disposable: true,
      origin: signals.possibleNPlusOne.length ? 'diff' : 'spec',
      title: 'Query count and latency stay bounded on realistic input size',
      failureHypothesis: signals.possibleNPlusOne.length
        ? `Loop over query call in ${signals.possibleNPlusOne.join(', ')} triggers N+1 database queries.`
        : 'Execution scales linearly in queries or exceeds the stated latency budget.',
      trigger: signals.possibleNPlusOne.length ? signals.possibleNPlusOne : ['spec performance requirement'],
      scopePaths: signals.possibleNPlusOne,
    });
  }

  if (filesBySurface['routes-api']?.length || filesBySurface['jobs-async']?.length) {
    mergeReceipts.push({
      type: 'used-it',
      priority: 'must-ship',
      disposable: false,
      origin: 'diff',
      title: 'Changed entrypoint works end-to-end through real composition',
      failureHypothesis: 'Internal logic passes isolated tests, but route/handler wiring or serialization fails end-to-end.',
      trigger: [...(filesBySurface['routes-api'] || []), ...(filesBySurface['jobs-async'] || [])],
      scopePaths: [...(filesBySurface['routes-api'] || []), ...(filesBySurface['jobs-async'] || [])],
    });
  }

  if (signals.swallowedErrors.length || signals.riskyPatterns.length) {
    mergeReceipts.push({
      type: 'tried-to-break-it',
      priority: 'must-ship',
      disposable: true,
      origin: 'diff',
      title: 'Injected failure surfaces cleanly instead of being silently swallowed',
      failureHypothesis: signals.swallowedErrors.length
        ? `Empty catch/except block in ${signals.swallowedErrors.join(', ')} masks a failure and returns success.`
        : `Risky pattern (${signals.riskyPatterns[0]}) allows unsafe input or silent misbehavior.`,
      trigger: [...signals.swallowedErrors, ...signals.riskyPatterns],
      scopePaths: [...new Set([...signals.swallowedErrors, ...signals.riskyPatterns.map(p => p.split(':')[0])])],
    });
  }

  if (signals.hasUiChanges) {
    mergeReceipts.push({
      type: 'looked-at-it',
      priority: 'important',
      disposable: true,
      origin: 'diff',
      title: 'Rendered screen states look right at target viewports with zero console errors',
      failureHypothesis: 'Layout breaks, states clip, or runtime console errors appear when the UI actually renders.',
      trigger: filesBySurface['ui-frontend'] || [],
      scopePaths: filesBySurface['ui-frontend'] || [],
    });
  }

  for (const check of impact?.recommendedChecks || []) {
    const entry = {
      type: check.type,
      priority: check.priority,
      disposable: Boolean(check.disposable),
      origin: check.origin || 'diff',
      title: check.title,
      failureHypothesis: check.failureHypothesis,
      trigger: Array.isArray(check.trigger) ? [...check.trigger] : [],
      scopePaths: Array.isArray(check.scopePaths) ? [...check.scopePaths] : [],
    };
    const targetList = check.phase === 'deploy'
      ? deployReceipts
      : check.phase === 'post-deploy'
        ? postDeployReceipts
        : mergeReceipts;
    if (!targetList.some(existing => existing.title === entry.title)) {
      targetList.push(entry);
    }
  }

  const affectedTestFiles = Array.isArray(impact?.affectedTestFiles) ? impact.affectedTestFiles : [];
  if (affectedTestFiles.length) {
    const targetedTestCmd = buildTargetedTestCommand(inventory, affectedTestFiles);
    const preview = affectedTestFiles.slice(0, 5).join(', ');
    const extra = affectedTestFiles.length > 5 ? ` (+${affectedTestFiles.length - 5} more)` : '';
    const changedProdFiles = changedFiles
      .filter(f => !DOC_FILE_RE.test(f.path) && !TEST_FILE_RE.test(f.path) && !EXAMPLE_FILE_RE.test(f.path) && !METADATA_DATA_FILE_RE.test(f.path))
      .map(f => f.path);
    const affectedScopePaths = [...new Set([...changedProdFiles, ...affectedTestFiles])].sort();
    mergeReceipts.push({
      type: 'ran-it',
      priority: 'must-ship',
      disposable: false,
      origin: 'diff',
      title: formatAffectedTestsTitle(affectedTestFiles),
      failureHypothesis: `Changes regress existing behavior covered by affected test file(s): ${preview}${extra}.`,
      trigger: affectedTestFiles.slice(0, 10),
      scopePaths: affectedScopePaths,
      ...(targetedTestCmd ? { command: targetedTestCmd } : {}),
    });
  }

  const changedCodeFiles = changedFiles
    .filter(f => !DOC_FILE_RE.test(f.path) && !EXAMPLE_FILE_RE.test(f.path) && !METADATA_DATA_FILE_RE.test(f.path))
    .map(f => f.path);
  if (changedCodeFiles.length > 0 && (inventory.typecheckCommand || inventory.buildCommand)) {
    const cmds = [];
    if (inventory.typecheckCommand) cmds.push(inventory.typecheckCommand);
    if (inventory.buildCommand && inventory.buildCommand !== inventory.typecheckCommand) cmds.push(inventory.buildCommand);
    const combinedCmd = cmds.join(' && ');
    const label = inventory.typecheckCommand && inventory.buildCommand && inventory.buildCommand !== inventory.typecheckCommand
      ? 'Local typecheck and build pass'
      : inventory.typecheckCommand
        ? 'Local typecheck passes'
        : 'Local build passes';
    mergeReceipts.push({
      type: 'ran-it',
      priority: 'must-ship',
      disposable: false,
      origin: 'diff',
      title: `${label} (${combinedCmd})`.slice(0, 160),
      failureHypothesis: `Changed code introduces type, import, or compilation errors caught locally by \`${combinedCmd}\`.`,
      trigger: cmds,
      scopePaths: changedCodeFiles,
      command: combinedCmd,
    });
  }

  if (!mergeReceipts.length && signals.hasNonDocCodeChanges) {
    const corePaths = changedFiles.filter(f => !DOC_FILE_RE.test(f.path) && !TEST_FILE_RE.test(f.path)).map(f => f.path);
    mergeReceipts.push({
      type: 'ran-it',
      priority: 'must-ship',
      disposable: false,
      origin: spec ? 'spec' : 'diff',
      title: 'Changed behavior and edge cases pass focused checks',
      failureHypothesis: 'Boundary inputs or error paths return the wrong result.',
      trigger: corePaths.slice(0, 5),
      scopePaths: corePaths,
    });
  } else if (!mergeReceipts.length) {
    mergeReceipts.push({
      type: 'read-it',
      priority: 'important',
      disposable: true,
      origin: 'diff',
      title: 'Documentation or metadata change matches current interfaces',
      failureHypothesis: 'Documented paths, flags, or examples contradict the actual code.',
      trigger: changedFiles.map(f => f.path).slice(0, 5),
      scopePaths: changedFiles.map(f => f.path),
    });
  }

  // Deployment safety receipts
  if (signals.migrationFiles.length || signals.destructiveDdl.length) {
    deployReceipts.push({
      type: 'rehearsed-it',
      priority: 'must-ship',
      disposable: true,
      origin: 'diff',
      title: 'Migration applies cleanly on a representative disposable copy and preserves rolling compatibility',
      failureHypothesis: signals.destructiveDdl.length
        ? `Destructive or locking DDL (${signals.destructiveDdl[0]}) breaks in-flight older instances or fails on existing rows.`
        : 'Migration fails on non-empty existing data or cannot be rolled back / rolled forward safely.',
      trigger: [...signals.destructiveDdl, ...signals.migrationFiles],
      scopePaths: signals.migrationFiles,
    });
  }
  if (signals.deployFiles.length) {
    deployReceipts.push({
      type: 'rehearsed-it',
      priority: 'important',
      disposable: true,
      origin: 'diff',
      title: 'Updated deployment/container config boots cleanly and passes health check in isolation',
      failureHypothesis: 'Container, startup command, port, or deploy config fails to start or misses required runtime tools.',
      trigger: signals.deployFiles,
      scopePaths: signals.deployFiles,
    });
  }
  if (signals.newEnvVars.length || signals.outboundHosts.length || spec?.riskSignals.includes('external-service')) {
    postDeployReceipts.push({
      type: 'watched-it',
      priority: 'important',
      disposable: true,
      origin: signals.newEnvVars.length || signals.outboundHosts.length ? 'diff' : 'spec',
      title: 'First production traffic succeeds with real environment variables, permissions, and external endpoints',
      failureHypothesis: signals.newEnvVars.length
        ? `Production is missing ${signals.newEnvVars.join(', ')} or holds invalid credentials/permissions.`
        : 'Production network egress, IAM permissions, or third-party credentials reject requests after release.',
      trigger: [...signals.newEnvVars, ...signals.outboundHosts],
      scopePaths: [],
    });
  }

  // 4. Low-value / inapplicable exclusions
  const excludedChecks = [];
  let exIdx = 1;
  const pushEX = (category, reason, explanation, extra = {}) => {
    excludedChecks.push({ id: `EX-${exIdx++}`, category, reason, explanation, ...extra });
  };

  if (!signals.hasUiChanges) {
    pushEX('Browser journey and visual captures', 'inapplicable-boundary', 'No UI, template, or stylesheet files changed in this diff.');
  } else {
    pushEX('DOM/CSS/copy presentation unit assertions', 'low-value-presentation', 'Use inspected captures (looked-at-it) for appearance and pure logic tests for state derivation rather than brittle markup/style assertions.');
  }
  if (!signals.migrationFiles.length && !signals.destructiveDdl.length && !signals.deployFiles.length) {
    pushEX('Database migration and deploy-config rehearsal', 'inapplicable-boundary', 'No schema migrations, DDL statements, or deployment manifests changed in this diff.');
  }
  if (!signals.outboundHosts.length && !signals.httpClientFiles.length && !signals.newEnvVars.length && !spec?.riskSignals.includes('external-service')) {
    pushEX('Post-deploy external integration watch', 'inapplicable-boundary', 'No new external network destinations, storage permissions, or environment variables were introduced.');
  }

  // 5. Missing repository verification/telemetry capability gaps
  const capabilityGaps = [];
  let cgIdx = 1;
  const pushCG = (capability, impact, bootstrap) => {
    capabilityGaps.push({ id: `CG-${cgIdx++}`, capability, status: 'open', impact, bootstrap });
  };

  if ((filesBySurface['data-queries']?.length || signals.migrationFiles.length) && !caps.isolatedDatabase.present) {
    pushCG(
      'isolated-database',
      'Database queries or migrations changed, but no isolated test database harness was detected; mocked DB tests cannot prove query or migration correctness.',
      'Add an ephemeral SQLite/Postgres test database fixture (or Docker Compose / Testcontainers test harness) for integration checks.',
    );
  }
  if ((signals.possibleNPlusOne.length || filesBySurface['data-queries']?.length) && !caps.traceCollector.present && !caps.structuredLogs.present) {
    pushCG(
      'query-telemetry',
      'No structured logging or OpenTelemetry instrumentation was detected, so N+1 query bursts and swallowed errors are invisible during test runs.',
      'Wrap the check with `verification-plan tap --max-queries <N> --no-error-logs -- <cmd>` and emit JSONL query events to $VERIFICATION_TELEMETRY_FILE (see docs/playbooks/telemetry-and-logs.md).',
    );
  }
  if ((filesBySurface['routes-api']?.length) && !caps.httpBoundaryHarness.present) {
    pushCG(
      'http-boundary-harness',
      'Route or API handlers changed, but no in-process/isolated HTTP boundary test harness was detected.',
      'Add a minimal real-router HTTP harness (e.g., ephemeral loopback server or framework test client) exercising middleware, auth, and serialization.',
    );
  }
  if (signals.hasUiChanges && !caps.browserHarness.present) {
    pushCG(
      'browser-harness',
      'UI files changed, but no browser automation/capture harness (Playwright/Cypress) was detected.',
      'Add a lightweight Playwright capture script to inspect rendered states and assert zero console/page errors.',
    );
  }
  if ((signals.removedAuthGuards.length || signals.authFiles.length || signals.riskyPatterns.length || signals.possibleNPlusOne.length) && !caps.casework.present) {
    pushCG(
      'casework-adapter',
      'High-risk boundary or refusal logic changed, and no Casework adapter or CLI is configured for systematic boundary/combination falsification.',
      'Generate a starter adapter with `verification-plan casework adapter <stack>` and run boundary/combination checks via https://github.com/PathGuided/casework.',
    );
  }

  return {
    posture: {
      risk,
      rationale: `Inferred from diff (${changedFiles.length} file(s)): ${riskReasons.join('; ')}.`,
      changeTypes: Object.keys(scan.surfaces).length ? Object.keys(scan.surfaces) : ['code-change'],
      boundaries: [
        ...(filesBySurface['routes-api']?.length ? ['http/api'] : []),
        ...(filesBySurface['auth-security']?.length ? ['auth/permissions'] : []),
        ...(filesBySurface['data-queries']?.length ? ['server/database'] : []),
        ...(signals.migrationFiles.length ? ['schema/migration'] : []),
        ...(signals.hasUiChanges ? ['browser/ui'] : []),
        ...(signals.outboundHosts.length ? ['external-network'] : []),
      ],
      impacts: [
        ...(signals.authFiles.length ? ['authorization and tenant isolation'] : []),
        ...(signals.migrationFiles.length ? ['stored data and rolling deploy compatibility'] : []),
        ...(filesBySurface['routes-api']?.length ? ['API callers'] : []),
        ...(signals.hasUiChanges ? ['end users of changed screens'] : []),
      ],
      requiredLayers: [...new Set([
        ...mergeReceipts.map(r => r.type),
        ...deployReceipts.map(r => r.type),
      ])],
      independence: ['expected outcomes derived from spec or hand-worked fixtures, not copied from implementation'],
      environments: [
        'local isolated checkout',
        ...(deployReceipts.length ? ['disposable copy for deploy rehearsal'] : []),
        ...(postDeployReceipts.length ? ['production after release (read-only watch)'] : []),
      ],
      reversibility,
      uncertainty: capabilityGaps.length > 0 ? 'medium' : 'low',
      qaMode: capabilityGaps.some(g => g.capability === 'browser-harness' || g.capability === 'isolated-database')
        ? 'blocked-automation-gap'
        : 'automated',
    },
    mergeReceipts,
    deployReceipts,
    postDeployReceipts,
    changeReceipts,
    excludedChecks,
    capabilityGaps,
  };
}

/**
 * Turn a scan result into a structurally valid v2 evidence-plan.json scaffold
 * ready for an engineer or agent to refine commands and run.
 */
export function scaffoldPlan(scan) {
  const rec = scan.recommendations;
  const defaultCmd = scan.inventory.primaryTestCommand || 'echo "replace with focused check command" && exit 1';
  const reqIds = scan.spec?.requirements?.length ? scan.spec.requirements.map(r => r.id) : ['DIFF-1'];

  const claims = [];
  const failureHypotheses = [];
  const gates = [];

  const allItems = [
    ...rec.mergeReceipts.map(r => ({ ...r, phase: 'merge' })),
    ...rec.deployReceipts.map(r => ({ ...r, phase: 'deploy' })),
    ...rec.postDeployReceipts.map(r => ({ ...r, phase: 'post-deploy' })),
  ];

  allItems.forEach((item, idx) => {
    const n = idx + 1;
    const clId = `CL-${n}`;
    const fhId = `FH-${n}`;
    const evId = `EV-${n}`;
    claims.push({
      id: clId,
      statement: `${item.title}.`,
      phase: item.phase,
      priority: item.priority,
      requirements: [reqIds[Math.min(idx, reqIds.length - 1)]],
      failureHypotheses: [fhId],
      gates: [evId],
    });
    failureHypotheses.push({
      id: fhId,
      statement: item.failureHypothesis,
      origin: item.origin,
      claims: [clId],
      gates: [evId],
    });
    gates.push({
      id: evId,
      title: item.title,
      type: item.type,
      kind: item.phase === 'deploy' ? 'deploy-rehearsal' : item.phase === 'post-deploy' ? 'post-deploy-observation' : 'focused-check',
      description: `Verify: ${item.title}. Triggered by: ${(item.trigger || []).slice(0, 3).join(', ') || 'diff scan'}.`,
      command: item.command || (item.phase === 'post-deploy'
        ? 'echo "observe production metrics/logs after release"'
        : defaultCmd),
      environment: item.phase === 'post-deploy'
        ? 'Production after release (read-only)'
        : 'Local isolated environment',
      independence: 'Expected outcome comes from the specification or independently worked fixtures.',
      effects: item.phase === 'post-deploy' ? 'Reads telemetry; changes nothing.' : 'Runs isolated check; leaves tracked files clean.',
      authorization: item.phase === 'merge' ? 'Local checks only' : 'Release operator',
      artifact: `evidence/ev-${n}.json`,
      phase: item.phase,
      required: true,
      disposable: Boolean(item.disposable),
      ...(item.scopePaths?.length ? { scopePaths: item.scopePaths } : {}),
      claims: [clId],
      rejects: [fhId],
      status: item.phase === 'merge' ? 'planned' : 'pending',
    });
  });

  const specRel = (() => {
    if (!scan.spec) return null;
    const raw = normalizeRel(relative(scan.inventory.root, resolve(scan.spec.path)));
    if (raw && !raw.startsWith('..') && !/^(?:[\\/]|~|[A-Za-z]:[\\/])/.test(raw)) return raw;
    const fallback = normalizeRel(scan.spec.path).split('/').filter(Boolean).pop();
    return fallback || 'spec.md';
  })();

  const plan = {
    version: 2,
    subject: scan.subject,
    ...(specRel ? { spec: specRel } : {}),
    context: {
      summary: `Stacks: ${scan.inventory.stacks.join(', ') || 'unknown'}. Changed files: ${scan.changedFiles.length}. Detected test runners: ${scan.inventory.testRunners.map(r => r.runner).join(', ') || 'none'}.`,
    },
    posture: rec.posture,
    claims,
    failureHypotheses,
    gates,
    changeReceipts: rec.changeReceipts,
    excludedChecks: rec.excludedChecks,
    capabilityGaps: rec.capabilityGaps,
  };

  return plan;
}
