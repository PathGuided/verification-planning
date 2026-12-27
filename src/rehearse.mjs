import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { redactText } from './telemetry.mjs';

const RM_OPTS = { recursive: true, force: true, maxRetries: 3, retryDelay: 100 };
const ROW_RETURNING_RE = /^\s*(?:SELECT|PRAGMA|WITH|VALUES|EXPLAIN)\b|\bRETURNING\b/i;

function stripLeadingSqlTrivia(text) {
  let rest = String(text ?? '');
  while (rest.length > 0) {
    const ws = rest.match(/^\s+/);
    if (ws) {
      rest = rest.slice(ws[0].length);
      continue;
    }
    const lineComment = rest.match(/^--[^\n]*(?:\n|$)/);
    if (lineComment) {
      rest = rest.slice(lineComment[0].length);
      continue;
    }
    const blockComment = rest.match(/^\/\*[\s\S]*?\*\//);
    if (blockComment) {
      rest = rest.slice(blockComment[0].length);
      continue;
    }
    break;
  }
  return rest;
}

export const REHEARSAL_FAILURE_STAGES = Object.freeze([
  'sqlite-unavailable',
  'postgres-unavailable',
  'seed-error',
  'migration-error',
  'prior-compat-broken',
  'post-query-failed',
  'rollback-failed',
]);

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

let sqliteLoader = null;

async function loadDatabaseSync() {
  if (!sqliteLoader) {
    sqliteLoader = import('node:sqlite')
      .then(mod => mod.DatabaseSync ?? null)
      .catch(() => null);
  }
  return sqliteLoader;
}

function inspectTableCounts(db) {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();
  const tables = {};
  let totalRows = 0;
  for (const row of rows) {
    const name = String(row.name);
    const escaped = name.replace(/"/g, '""');
    const countRow = db.prepare(`SELECT COUNT(*) AS count FROM "${escaped}"`).get();
    const count = Number(countRow?.count ?? 0);
    tables[name] = count;
    totalRows += count;
  }
  return { tables, totalRows };
}

function formatTableCounts(tableCounts) {
  const entries = Object.entries(tableCounts);
  if (!entries.length) return 'no user tables';
  return entries.map(([name, count]) => `${name}: ${count}`).join(', ');
}

function runQueryBatch(db, queries, savepointName) {
  if (!queries.length) return [];
  const results = [];
  db.exec(`SAVEPOINT ${savepointName};`);
  try {
    for (const [index, entry] of queries.entries()) {
      const sql = typeof entry === 'string' ? entry : entry?.sql;
      const minRows = typeof entry === 'object' && entry !== null && Number.isInteger(entry.minRows)
        ? entry.minRows
        : null;
      const qStart = performance.now();

      if (typeof sql !== 'string' || !stripLeadingSqlTrivia(sql)) {
        results.push({
          index,
          sql: String(sql ?? ''),
          ok: false,
          rowCount: null,
          changes: null,
          durationMs: 0,
          error: 'Query must contain at least one executable SQL statement',
        });
        continue;
      }

      try {
        let remaining = stripLeadingSqlTrivia(sql);
        let rowCount = 0;
        let changes = 0;
        let lastReturnedRows = false;

        while (remaining.length > 0) {
          const stmt = db.prepare(remaining);
          const stmtSql = typeof stmt.sourceSQL === 'string' && stmt.sourceSQL.length > 0 ? stmt.sourceSQL : remaining;
          const returnsRows = typeof stmt.columns === 'function'
            ? stmt.columns().length > 0
            : ROW_RETURNING_RE.test(stmtSql);

          if (returnsRows) {
            const rows = stmt.all();
            rowCount = rows.length;
            lastReturnedRows = true;
          } else {
            const info = stmt.run();
            changes += Number(info?.changes ?? 0);
            lastReturnedRows = false;
          }

          const consumed = typeof stmt.sourceSQL === 'string' && stmt.sourceSQL.length > 0
            ? stmt.sourceSQL.length
            : remaining.length;
          remaining = stripLeadingSqlTrivia(remaining.slice(consumed));
        }

        if (minRows !== null && (!lastReturnedRows || rowCount < minRows)) {
          throw new Error(`Expected at least ${minRows} row(s), got ${lastReturnedRows ? rowCount : 0}`);
        }
        results.push({
          index,
          sql: redactText(sql.trim()),
          ok: true,
          rowCount,
          changes,
          durationMs: Math.round(performance.now() - qStart),
          error: null,
        });
      } catch (err) {
        results.push({
          index,
          sql: redactText(sql.trim()),
          ok: false,
          rowCount: null,
          changes: null,
          durationMs: Math.round(performance.now() - qStart),
          error: redactText(err?.message || String(err)),
        });
      }
    }
  } finally {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}; RELEASE SAVEPOINT ${savepointName};`);
    } catch { /* ignore savepoint cleanup failure */ }
  }
  return results;
}

function buildResult({
  ok,
  stageFailed,
  error,
  priorResults,
  postResults,
  rollbackOk,
  rollbackPriorResults,
  seededRows,
  tableCounts,
  migrationDurationMs,
  durationMs,
  queryCount,
  spanCount,
  targetEngine,
  hasRollback,
  useTempFile,
  engine = 'sqlite',
  schemaName = null,
  connectionUrlEnv = 'DATABASE_URL',
}) {
  const tableNames = Object.keys(tableCounts);
  const tableSummary = formatTableCounts(tableCounts);
  const priorPassed = priorResults.filter(r => r.ok).length;
  const postPassed = postResults.filter(r => r.ok).length;
  const isPostgres = engine === 'postgres';

  let proof;
  if (ok) {
    const rollbackNote = hasRollback
      ? `; rollback succeeded and ${rollbackPriorResults.filter(r => r.ok).length}/${rollbackPriorResults.length} prior-version quer${rollbackPriorResults.length === 1 ? 'y' : 'ies'} passed after rollback`
      : '';
    const targetCopy = isPostgres
      ? `disposable PostgreSQL schema (${schemaName})`
      : 'disposable SQLite copy';
    proof = `Applied SQL migration in ${migrationDurationMs}ms on ${targetCopy} seeded with ${seededRows} row(s) across ${tableNames.length} table(s) (${tableSummary}); ${priorPassed}/${priorResults.length} prior-version quer${priorResults.length === 1 ? 'y' : 'ies'} passed; ${postPassed}/${postResults.length} post-migration quer${postResults.length === 1 ? 'y' : 'ies'} passed${rollbackNote}.`;
  } else if (isPostgres) {
    proof = `PostgreSQL migration rehearsal failed at ${stageFailed} after ${durationMs}ms (seeded ${seededRows} row(s) across ${tableNames.length} table(s)): ${error}`;
  } else {
    proof = `SQL migration rehearsal failed at ${stageFailed} after ${durationMs}ms (seeded ${seededRows} row(s) across ${tableNames.length} table(s)): ${error}`;
  }

  let boundary;
  if (isPostgres) {
    if (stageFailed === 'postgres-unavailable') {
      boundary = `PostgreSQL rehearsal via psql (${connectionUrlEnv}) could not run (${error}); no dialect, DDL locking, or data compatibility was established.`;
    } else {
      boundary = `Rehearsed on a disposable PostgreSQL schema (${schemaName}) via psql (${connectionUrlEnv}) with ${seededRows} fixture row(s) (${tableSummary}); proves PostgreSQL dialect compatibility on fixture rows, but does not prove production table volume, concurrent load, or lock-wait duration${hasRollback ? '' : '; rollback was not rehearsed'}.`;
    }
  } else {
    const modeNote = useTempFile ? 'disposable temporary SQLite file' : 'disposable in-memory SQLite database';
    boundary = `Rehearsed on a ${modeNote} via node:sqlite with ${seededRows} fixture row(s) (${tableSummary}); SQLite dialect differs from ${targetEngine} and does not prove target-engine DDL locking, concurrent load, index build duration, or production data skew${hasRollback ? '' : '; rollback was not rehearsed'}.`;
  }

  const metrics = {
    seeded_rows: seededRows,
    seeded_tables: tableNames.length,
    migration_ms: migrationDurationMs,
    prior_queries_total: priorResults.length,
    prior_queries_passed: priorPassed,
    post_queries_total: postResults.length,
    post_queries_passed: postPassed,
    ...(hasRollback ? { rollback_ok: rollbackOk ? 1 : 0 } : {}),
  };

  const status = ok
    ? 'passed'
    : (stageFailed === 'sqlite-unavailable' || stageFailed === 'postgres-unavailable' ? 'blocked' : 'failed');
  const summary = ok
    ? `Rehearsal passed in ${durationMs}ms (migration ${migrationDurationMs}ms, ${seededRows} seeded rows, ${priorPassed}/${priorResults.length} prior, ${postPassed}/${postResults.length} post${hasRollback ? ', rollback ok' : ''}).`
    : `Rehearsal failed at ${stageFailed} in ${durationMs}ms: ${error}`;

  return {
    ok,
    engine,
    stageFailed,
    error,
    priorResults,
    postResults,
    rollbackOk,
    rollbackPriorResults,
    seededRows,
    tableCounts,
    migrationDurationMs,
    durationMs,
    receipt: {
      phase: 'deploy',
      type: 'rehearsed-it',
      status,
      proof,
      boundary,
      telemetry: {
        durationMs,
        exitCode: ok ? 0 : 1,
        queryCount,
        errorLogs: ok ? 0 : 1,
        warnLogs: 0,
        spanCount,
        metrics,
        summary,
      },
    },
  };
}

function buildPgEnvFromUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    return null;
  }
  // Pass connection parameters exclusively through libpq env vars (never CLI args).
  const env = { ...process.env };
  for (const key of [
    'PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'PGSSLMODE',
    'PGSSLROOTCERT', 'PGSSLCERT', 'PGSSLKEY', 'PGCONNECT_TIMEOUT', 'PGOPTIONS', 'PGCHANNELBINDING',
  ]) {
    delete env[key];
  }
  const hostParam = parsed.searchParams.get('host');
  if (hostParam) env.PGHOST = hostParam;
  else if (parsed.hostname) env.PGHOST = parsed.hostname.replace(/^\[(.*)\]$/, '$1');
  if (parsed.port) env.PGPORT = parsed.port;
  try {
    const dbName = parsed.pathname ? decodeURIComponent(parsed.pathname.replace(/^\//, '')) : '';
    if (dbName) env.PGDATABASE = dbName;
    if (parsed.username) env.PGUSER = decodeURIComponent(parsed.username);
    if (parsed.password) env.PGPASSWORD = decodeURIComponent(parsed.password);
  } catch {
    return null;
  }
  const paramMap = {
    sslmode: 'PGSSLMODE',
    sslrootcert: 'PGSSLROOTCERT',
    sslcert: 'PGSSLCERT',
    sslkey: 'PGSSLKEY',
    connect_timeout: 'PGCONNECT_TIMEOUT',
    options: 'PGOPTIONS',
    channel_binding: 'PGCHANNELBINDING',
  };
  for (const [param, envKey] of Object.entries(paramMap)) {
    const val = parsed.searchParams.get(param);
    if (val) env[envKey] = val;
  }
  return env;
}

function runPsql(sql, { pgEnv, timeoutMs = 30_000, extraArgs = [] }) {
  const res = spawnSync('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '--pset=pager=off', ...extraArgs], {
    input: sql,
    env: pgEnv,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: timeoutMs,
    windowsHide: true,
  });
  const ok = !res.error && res.status === 0;
  const stderr = redactText((res.stderr || '').trim());
  const stdout = res.stdout || '';
  const error = ok
    ? null
    : redactText(stderr || res.error?.message || stdout.trim() || `psql exited with status ${res.status}`);
  return { ok, stdout, stderr, error, status: res.status };
}

function inspectPgTableCounts(pgEnv, schemaName) {
  const listRes = runPsql(
    `SELECT tablename FROM pg_tables WHERE schemaname = '${schemaName}' ORDER BY tablename;\n`,
    { pgEnv, extraArgs: ['-A', '-t'] },
  );
  if (!listRes.ok) throw new Error(listRes.error);
  const tableNames = listRes.stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  const tables = {};
  let totalRows = 0;
  for (const name of tableNames) {
    const escaped = name.replace(/"/g, '""');
    const cntRes = runPsql(
      `SELECT COUNT(*) FROM "${schemaName}"."${escaped}";\n`,
      { pgEnv, extraArgs: ['-A', '-t'] },
    );
    if (!cntRes.ok) throw new Error(cntRes.error);
    const count = Number(cntRes.stdout.trim() || 0);
    tables[name] = count;
    totalRows += count;
  }
  return { tables, totalRows };
}

function parsePsqlQueryMetrics(stdout) {
  let rowCount = 0;
  let changes = 0;
  let lastReturnedRows = false;
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const rowMatch = /^\((\d+)\s+rows?\)$/.exec(line);
    if (rowMatch) {
      rowCount = Number(rowMatch[1]);
      lastReturnedRows = true;
      continue;
    }
    const insertMatch = /^INSERT\s+\d+\s+(\d+)$/.exec(line);
    if (insertMatch) {
      changes += Number(insertMatch[1]);
      lastReturnedRows = false;
      continue;
    }
    const dmlMatch = /^(?:UPDATE|DELETE|MERGE)\s+(\d+)$/.exec(line);
    if (dmlMatch) {
      changes += Number(dmlMatch[1]);
      lastReturnedRows = false;
    }
  }
  return { rowCount, changes, lastReturnedRows };
}

export function formatPgQueryScript(schemaName, sql) {
  return [
    'BEGIN;',
    `SET LOCAL search_path TO "${schemaName}";`,
    `${String(sql).trim()}\n;`,
    'ROLLBACK;',
    '',
  ].join('\n');
}

function runPgQueryBatch(pgEnv, schemaName, queries) {
  if (!queries.length) return [];
  const results = [];
  for (const [index, entry] of queries.entries()) {
    const sql = typeof entry === 'string' ? entry : entry?.sql;
    const minRows = typeof entry === 'object' && entry !== null && Number.isInteger(entry.minRows)
      ? entry.minRows
      : null;
    const qStart = performance.now();

    if (typeof sql !== 'string' || !stripLeadingSqlTrivia(sql)) {
      results.push({
        index,
        sql: String(sql ?? ''),
        ok: false,
        rowCount: null,
        changes: null,
        durationMs: 0,
        error: 'Query must contain at least one executable SQL statement',
      });
      continue;
    }

    const wrapped = formatPgQueryScript(schemaName, sql);

    const execRes = runPsql(wrapped, { pgEnv, extraArgs: ['--pset=format=unaligned'] });
    const durationMs = Math.round(performance.now() - qStart);
    if (!execRes.ok) {
      results.push({
        index,
        sql: redactText(sql.trim()),
        ok: false,
        rowCount: null,
        changes: null,
        durationMs,
        error: execRes.error,
      });
      continue;
    }

    const { rowCount, changes, lastReturnedRows } = parsePsqlQueryMetrics(execRes.stdout);
    if (minRows !== null && (!lastReturnedRows || rowCount < minRows)) {
      results.push({
        index,
        sql: redactText(sql.trim()),
        ok: false,
        rowCount: null,
        changes: null,
        durationMs,
        error: `Expected at least ${minRows} row(s), got ${lastReturnedRows ? rowCount : 0}`,
      });
      continue;
    }

    results.push({
      index,
      sql: redactText(sql.trim()),
      ok: true,
      rowCount,
      changes,
      durationMs,
      error: null,
    });
  }
  return results;
}

/**
 * Rehearse a SQL migration against a real disposable SQLite database (via Node's
 * built-in `node:sqlite`) or an optional disposable PostgreSQL schema (via `psql`
 * with connection URL read exclusively from `process.env[connectionUrlEnv]`),
 * verifying populated-table seeding, rolling prior-version compatibility (`priorQueries`),
 * new query readiness (`postQueries`), and optional rollback + prior-version re-verification.
 */
export async function rehearseSqlMigration({
  schemaSql = '',
  seedSql = '',
  migrationSql,
  priorQueries = [],
  postQueries = [],
  rollbackSql = null,
  targetEngine = 'target production database',
  useTempFile = false,
  foreignKeys = true,
  requirePopulated = false,
  engine = 'sqlite',
  connectionUrlEnv = 'DATABASE_URL',
  ...extraOptions
} = {}) {
  const start = performance.now();
  const normalizedEngine = String(engine ?? 'sqlite').trim().toLowerCase();
  const priorList = Array.isArray(priorQueries) ? priorQueries : [];
  const postList = Array.isArray(postQueries) ? postQueries : [];
  const hasRollback = rollbackSql !== null && rollbackSql !== undefined;
  const safeEnvName = typeof connectionUrlEnv === 'string' && ENV_VAR_NAME_RE.test(connectionUrlEnv.trim())
    ? connectionUrlEnv.trim()
    : null;

  let priorResults = [];
  let postResults = [];
  let rollbackPriorResults = [];
  let rollbackOk = null;
  let seededRows = 0;
  let tableCounts = {};
  let migrationDurationMs = 0;
  let queryCount = 0;
  let spanCount = 0;
  let schemaName = null;

  const finish = (ok, stageFailed = null, error = null) => buildResult({
    ok,
    stageFailed,
    error,
    priorResults,
    postResults,
    rollbackOk,
    rollbackPriorResults,
    seededRows,
    tableCounts,
    migrationDurationMs,
    durationMs: Math.round(performance.now() - start),
    queryCount,
    spanCount,
    targetEngine,
    hasRollback,
    useTempFile,
    engine: normalizedEngine === 'postgres' ? 'postgres' : 'sqlite',
    schemaName,
    connectionUrlEnv: safeEnvName || 'DATABASE_URL',
  });

  if (normalizedEngine !== 'sqlite' && normalizedEngine !== 'postgres') {
    return finish(
      false,
      'migration-error',
      `Unsupported rehearsal engine "${redactText(String(engine))}"; expected "sqlite" or "postgres".`,
    );
  }

  if (normalizedEngine === 'postgres') {
    if (extraOptions.connectionUrl !== undefined) {
      return finish(
        false,
        'postgres-unavailable',
        'Raw connectionUrl strings are not accepted; pass connectionUrlEnv naming an environment variable instead.',
      );
    }
    if (!safeEnvName) {
      return finish(
        false,
        'postgres-unavailable',
        'connectionUrlEnv must be a valid environment variable name (e.g. DATABASE_URL); raw connection strings are not accepted.',
      );
    }
    const rawUrl = process.env[safeEnvName];
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      return finish(
        false,
        'postgres-unavailable',
        `Environment variable ${safeEnvName} is not set; set ${safeEnvName} to a disposable PostgreSQL URL to rehearse with the postgres engine.`,
      );
    }
    const pgEnv = buildPgEnvFromUrl(rawUrl);
    if (!pgEnv) {
      return finish(
        false,
        'postgres-unavailable',
        `Environment variable ${safeEnvName} must contain a valid postgres:// or postgresql:// connection URL.`,
      );
    }

    const psqlCheck = spawnSync('psql', ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    if (psqlCheck.error || psqlCheck.status !== 0) {
      return finish(
        false,
        'postgres-unavailable',
        'PostgreSQL CLI "psql" was not found on PATH; install PostgreSQL client tools to run Postgres dialect rehearsal.',
      );
    }

    if (typeof migrationSql !== 'string' || !stripLeadingSqlTrivia(migrationSql)) {
      return finish(false, 'migration-error', 'migrationSql must contain at least one executable SQL statement.');
    }

    schemaName = `vp_rehearsal_${randomBytes(6).toString('hex')}`;
    const createRes = runPsql(`CREATE SCHEMA "${schemaName}";\n`, { pgEnv });
    if (!createRes.ok) {
      return finish(
        false,
        'postgres-unavailable',
        `Failed to create isolated rehearsal schema on PostgreSQL (${safeEnvName}): ${createRes.error}`,
      );
    }

    try {
      // Stage 1: Schema + seed on populated tables inside isolated schema.
      spanCount += 1;
      try {
        if (typeof schemaSql !== 'string') throw new Error('schemaSql must be a string');
        if (typeof seedSql !== 'string') throw new Error('seedSql must be a string');
        if (schemaSql.trim()) {
          const r = runPsql(`SET search_path TO "${schemaName}";\n${schemaSql}\n`, { pgEnv });
          if (!r.ok) throw new Error(r.error);
          queryCount += 1;
        }
        if (seedSql.trim()) {
          const r = runPsql(`SET search_path TO "${schemaName}";\n${seedSql}\n`, { pgEnv });
          if (!r.ok) throw new Error(r.error);
          queryCount += 1;
        }
        const counts = inspectPgTableCounts(pgEnv, schemaName);
        tableCounts = counts.tables;
        seededRows = counts.totalRows;
        if (requirePopulated && seededRows === 0) {
          throw new Error('Seed stage populated 0 rows; populate realistic fixture rows before rehearsing migration.');
        }
      } catch (err) {
        return finish(false, 'seed-error', redactText(err?.message || String(err)));
      }

      // Stage 2: Execute migration in a measured phase.
      spanCount += 1;
      const migStart = performance.now();
      const migRes = runPsql(`SET search_path TO "${schemaName}";\n${migrationSql}\n`, { pgEnv });
      migrationDurationMs = Math.round(performance.now() - migStart);
      if (!migRes.ok) {
        return finish(false, 'migration-error', migRes.error);
      }
      queryCount += 1;

      // Stage 3: Verify rolling prior-version compatibility.
      spanCount += 1;
      priorResults = runPgQueryBatch(pgEnv, schemaName, priorList);
      queryCount += priorResults.length;
      const failedPrior = priorResults.find(r => !r.ok);
      if (failedPrior) {
        return finish(false, 'prior-compat-broken', `Prior query #${failedPrior.index + 1} failed: ${failedPrior.error}`);
      }

      // Stage 4: Verify post-migration queries on migrated data.
      spanCount += 1;
      postResults = runPgQueryBatch(pgEnv, schemaName, postList);
      queryCount += postResults.length;
      const failedPost = postResults.find(r => !r.ok);
      if (failedPost) {
        return finish(false, 'post-query-failed', `Post query #${failedPost.index + 1} failed: ${failedPost.error}`);
      }

      // Stage 5: Optional rollback + re-run prior-version queries.
      if (hasRollback) {
        spanCount += 1;
        if (typeof rollbackSql !== 'string' || !stripLeadingSqlTrivia(rollbackSql)) {
          rollbackOk = false;
          return finish(false, 'rollback-failed', 'rollbackSql must contain at least one executable SQL statement when provided.');
        }
        const rbRes = runPsql(`SET search_path TO "${schemaName}";\n${rollbackSql}\n`, { pgEnv });
        if (!rbRes.ok) {
          rollbackOk = false;
          return finish(false, 'rollback-failed', `Rollback SQL failed: ${rbRes.error}`);
        }
        queryCount += 1;

        rollbackPriorResults = runPgQueryBatch(pgEnv, schemaName, priorList);
        queryCount += rollbackPriorResults.length;
        const failedRollbackPrior = rollbackPriorResults.find(r => !r.ok);
        if (failedRollbackPrior) {
          rollbackOk = false;
          return finish(
            false,
            'rollback-failed',
            `Prior query #${failedRollbackPrior.index + 1} failed after rollback: ${failedRollbackPrior.error}`,
          );
        }
        rollbackOk = true;
      }

      return finish(true, null, null);
    } finally {
      try {
        runPsql(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE;\n`, { pgEnv, timeoutMs: 15_000 });
      } catch { /* ignore schema cleanup errors */ }
    }
  }

  const DatabaseSync = await loadDatabaseSync();
  if (!DatabaseSync) {
    return finish(
      false,
      'sqlite-unavailable',
      'Built-in node:sqlite DatabaseSync is unavailable in this Node runtime (requires Node >= 22.19.0).',
    );
  }

  if (typeof migrationSql !== 'string' || !stripLeadingSqlTrivia(migrationSql)) {
    return finish(false, 'migration-error', 'migrationSql must contain at least one executable SQL statement.');
  }

  let tempDir = null;
  let db = null;
  try {
    if (useTempFile) {
      tempDir = mkdtempSync(join(tmpdir(), 'vp-rehearse-'));
      db = new DatabaseSync(join(tempDir, 'rehearsal.sqlite'));
    } else {
      db = new DatabaseSync(':memory:');
    }

    if (foreignKeys) {
      db.exec('PRAGMA foreign_keys = ON;');
    }

    // Stage 1: Schema + seed on populated tables.
    spanCount += 1;
    try {
      if (typeof schemaSql !== 'string') throw new Error('schemaSql must be a string');
      if (typeof seedSql !== 'string') throw new Error('seedSql must be a string');
      if (schemaSql.trim()) {
        db.exec(schemaSql);
        queryCount += 1;
      }
      if (seedSql.trim()) {
        db.exec(seedSql);
        queryCount += 1;
      }
      const counts = inspectTableCounts(db);
      tableCounts = counts.tables;
      seededRows = counts.totalRows;
      if (requirePopulated && seededRows === 0) {
        throw new Error('Seed stage populated 0 rows; populate realistic fixture rows before rehearsing migration.');
      }
    } catch (err) {
      return finish(false, 'seed-error', redactText(err?.message || String(err)));
    }

    // Stage 2: Execute migration in a measured phase.
    spanCount += 1;
    const migStart = performance.now();
    try {
      db.exec(migrationSql);
      queryCount += 1;
      migrationDurationMs = Math.round(performance.now() - migStart);
    } catch (err) {
      migrationDurationMs = Math.round(performance.now() - migStart);
      return finish(false, 'migration-error', redactText(err?.message || String(err)));
    }

    // Stage 3: Verify rolling prior-version compatibility.
    spanCount += 1;
    priorResults = runQueryBatch(db, priorList, 'vp_prior');
    queryCount += priorResults.length;
    const failedPrior = priorResults.find(r => !r.ok);
    if (failedPrior) {
      return finish(false, 'prior-compat-broken', `Prior query #${failedPrior.index + 1} failed: ${failedPrior.error}`);
    }

    // Stage 4: Verify post-migration queries on migrated data.
    spanCount += 1;
    postResults = runQueryBatch(db, postList, 'vp_post');
    queryCount += postResults.length;
    const failedPost = postResults.find(r => !r.ok);
    if (failedPost) {
      return finish(false, 'post-query-failed', `Post query #${failedPost.index + 1} failed: ${failedPost.error}`);
    }

    // Stage 5: Optional rollback + re-run prior-version queries.
    if (hasRollback) {
      spanCount += 1;
      if (typeof rollbackSql !== 'string' || !stripLeadingSqlTrivia(rollbackSql)) {
        rollbackOk = false;
        return finish(false, 'rollback-failed', 'rollbackSql must contain at least one executable SQL statement when provided.');
      }
      try {
        db.exec(rollbackSql);
        queryCount += 1;
      } catch (err) {
        rollbackOk = false;
        return finish(false, 'rollback-failed', `Rollback SQL failed: ${redactText(err?.message || String(err))}`);
      }

      rollbackPriorResults = runQueryBatch(db, priorList, 'vp_rollback_prior');
      queryCount += rollbackPriorResults.length;
      const failedRollbackPrior = rollbackPriorResults.find(r => !r.ok);
      if (failedRollbackPrior) {
        rollbackOk = false;
        return finish(
          false,
          'rollback-failed',
          `Prior query #${failedRollbackPrior.index + 1} failed after rollback: ${failedRollbackPrior.error}`,
        );
      }
      rollbackOk = true;
    }

    return finish(true, null, null);
  } finally {
    try { db?.close(); } catch { /* ignore close errors */ }
    if (tempDir) {
      try { rmSync(tempDir, RM_OPTS); } catch { /* ignore cleanup errors */ }
    }
  }
}

/** Convenience wrapper that loads SQL files from disk and runs `rehearseSqlMigration`. */
export async function rehearseSqlMigrationFiles({
  schemaFile = null,
  seedFile = null,
  migrationFile,
  priorQueries = [],
  postQueries = [],
  rollbackFile = null,
  baseDir = process.cwd(),
  ...options
} = {}) {
  const readOptional = filePath => (filePath ? readFileSync(resolve(baseDir, filePath), 'utf8') : '');
  const migrationSql = migrationFile ? readFileSync(resolve(baseDir, migrationFile), 'utf8') : '';
  const rollbackSql = rollbackFile ? readFileSync(resolve(baseDir, rollbackFile), 'utf8') : null;
  return rehearseSqlMigration({
    schemaSql: readOptional(schemaFile),
    seedSql: readOptional(seedFile),
    migrationSql,
    priorQueries,
    postQueries,
    rollbackSql,
    ...options,
  });
}

/** Attach a `rehearseSqlMigration` receipt onto a named gate in a cloned evidence plan. */
export function applyRehearsalToGate(plan, gateId, rehearsalResult, { commit = null } = {}) {
  const updated = structuredClone(plan);
  const gate = updated.gates?.find(g => g.id === gateId);
  if (!gate) throw new Error(`Gate ${gateId} not found in plan`);
  const receipt = rehearsalResult?.receipt;
  if (!receipt || typeof receipt !== 'object') {
    throw new Error('rehearsalResult must include a receipt object');
  }

  gate.type = receipt.type || 'rehearsed-it';
  gate.status = receipt.status;
  gate.proof = receipt.proof;
  gate.boundary = receipt.boundary;
  if (commit) gate.observedCommit = commit;
  if (receipt.telemetry) gate.telemetry = structuredClone(receipt.telemetry);
  return { updatedPlan: updated, receipt };
}
