import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'dist',
  'build',
  'target',
  '.tox',
  '.pytest_cache',
  '.mypy_cache',
]);

const NODE_FILE_RE = /\.(?:mjs|cjs|js|ts|mts|cts)$/i;
const PYTHON_FILE_RE = /\.py$/i;
const NODE_MARKERS = new Set(['package.json', 'tsconfig.json']);
const PYTHON_MARKERS = new Set(['pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg', 'Pipfile']);

function scanDirForMarkers(dir, state) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const subdirs = [];
  for (const entry of entries) {
    const name = entry.name;
    if (entry.isFile()) {
      if (!state.node && (NODE_MARKERS.has(name) || NODE_FILE_RE.test(name))) state.node = true;
      if (!state.python && (PYTHON_MARKERS.has(name) || PYTHON_FILE_RE.test(name))) state.python = true;
      if (state.node && state.python) return [];
    } else if (entry.isDirectory()) {
      if (!name.startsWith('.') && !IGNORED_DIRS.has(name)) subdirs.push(join(dir, name));
    }
  }
  return subdirs;
}

function detectRuntimes(cwd) {
  const root = resolve(cwd);
  if (!existsSync(root)) return [];

  const state = { node: false, python: false };
  const subdirs = scanDirForMarkers(root, state);

  if (!state.node || !state.python) {
    for (const sub of subdirs.slice(0, 40)) {
      scanDirForMarkers(sub, state);
      if (state.node && state.python) break;
    }
  }

  const detected = [];
  if (state.node) detected.push('node');
  if (state.python) detected.push('python');
  return detected;
}

function resolveTargetRuntimes(runtime, cwd) {
  if (runtime === false || runtime === 'none') return [];
  if (runtime === 'auto' || runtime === undefined || runtime === null) return detectRuntimes(cwd);
  if (runtime === 'node') return ['node'];
  if (runtime === 'python') return ['python'];
  if (runtime === 'both' || runtime === 'all') return ['node', 'python'];
  throw new Error(`Unsupported auto-probe runtime: ${String(runtime)}`);
}

const NODE_PRELOAD_SOURCE = `import dc from 'node:diagnostics_channel';
import { appendFileSync } from 'node:fs';
import { format } from 'node:util';

const GUARD = Symbol.for('vp.autoProbe.node.installed');
if (!globalThis[GUARD]) {
  globalThis[GUARD] = true;

  const SECRET_PATTERNS = [
    /\\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\\b/g,
    /\\bglpat-[A-Za-z0-9_-]{16,}\\b/g,
    /\\bxox[abps]-[A-Za-z0-9-]{10,}\\b/g,
    /\\b(?:sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|pk_(?:live|test)_[A-Za-z0-9]{12,})\\b/g,
    /\\b(?:AKIA|ASIA)[0-9A-Z]{16}\\b/g,
    /\\beyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b/g,
    /\\bBearer\\s+[A-Za-z0-9._~+/=-]{8,}\\b/gi,
    /\\bBasic\\s+[A-Za-z0-9+/=]{8,}\\b/gi,
  ];
  const URL_CRED_RE = /([a-z][a-z0-9+.-]*:\\/\\/)([^\\s/@"'<>]+)@/gi;
  const SENSITIVE_QUERY_RE = /(^|[?&\\s,;])(token|access_token|refresh_token|api_key|apikey|key|secret|password|sig|signature|auth|session|jwt|cookie)=([^&#\\s,;]+)/gi;

  const redact = text => {
    let out = String(text ?? '');
    out = out.replace(URL_CRED_RE, '$1[redacted]@');
    out = out.replace(SENSITIVE_QUERY_RE, '$1$2=[redacted]');
    for (const re of SECRET_PATTERNS) out = out.replace(re, '[redacted]');
    return out;
  };

  const normalizeHost = raw => {
    if (typeof raw !== 'string') return '';
    let h = raw.trim().toLowerCase();
    if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
    if (h.endsWith('.')) h = h.slice(0, -1);
    return h;
  };

  const emit = event => {
    try {
      const target = process.env.VERIFICATION_TELEMETRY_FILE;
      if (!target) return;
      appendFileSync(target, JSON.stringify(event) + '\\n', 'utf8');
    } catch {
      /* never interfere with target process */
    }
  };

  const isInternalTelemetryEndpoint = (protocol, host, port) => {
    for (const raw of [process.env.VERIFICATION_TELEMETRY_URL, process.env.OTEL_EXPORTER_OTLP_ENDPOINT]) {
      if (!raw) continue;
      try {
        const u = new URL(raw);
        const uHost = normalizeHost(u.hostname);
        const uPort = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
        if (u.protocol === protocol && uHost === host && uPort === port) return true;
      } catch {
        /* ignore */
      }
    }
    return false;
  };

  const pendingByReq = new WeakMap();
  const pendingSet = new Set();

  const flushHttpEntry = (entry, extra = {}) => {
    if (!entry || entry.emitted) return;
    entry.emitted = true;
    pendingSet.delete(entry);
    const ev = {
      kind: 'http.out',
      host: entry.host,
      port: entry.port,
      method: entry.method,
      path: entry.path,
      duration_ms: Math.max(0, Math.round(performance.now() - entry.start)),
      name: \`http.out \${entry.method} \${entry.host}\`,
    };
    const status = extra.status ?? entry.status;
    if (typeof status === 'number') ev.status = status;
    if (extra.isError) ev.isError = true;
    emit(ev);
  };

  const parseUndiciRequest = req => {
    if (!req || typeof req !== 'object') return null;
    const rawPath = typeof req.path === 'string' ? req.path : '/';
    const rawOrigin = typeof req.origin === 'string' ? req.origin : '';
    let parsed = null;
    if (/^https?:\\/\\//i.test(rawPath)) {
      try { parsed = new URL(rawPath); } catch { /* ignore */ }
    }
    if (!parsed && rawOrigin) {
      try { parsed = new URL(rawPath || '/', rawOrigin); } catch { /* ignore */ }
    }
    if (!parsed) return null;
    const host = normalizeHost(parsed.hostname);
    if (!host) return null;
    const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
    if (isInternalTelemetryEndpoint(parsed.protocol, host, port)) return null;
    return {
      host,
      port,
      method: String(req.method || 'GET').toUpperCase(),
      path: redact(\`\${parsed.pathname || '/'}\${parsed.search || ''}\`).slice(0, 500),
    };
  };

  const parseHttpClientRequest = req => {
    if (!req || typeof req !== 'object') return null;
    const rawPath = typeof req.path === 'string' ? req.path : '/';
    const protocol = req.protocol === 'https:' ? 'https:' : 'http:';
    let parsed = null;
    if (/^https?:\\/\\//i.test(rawPath)) {
      try { parsed = new URL(rawPath); } catch { /* ignore */ }
    }
    if (!parsed) {
      let hostHeader = '';
      try {
        const hdr = typeof req.getHeader === 'function' ? req.getHeader('host') : null;
        if (typeof hdr === 'string') hostHeader = hdr;
      } catch { /* ignore */ }
      const hostFallback = typeof req.host === 'string' ? req.host : '';
      const authority = hostHeader || hostFallback;
      if (authority) {
        const formatted = authority.includes(':') && !authority.startsWith('[') && authority.indexOf(':') !== authority.lastIndexOf(':')
          ? \`[\${authority}]\`
          : authority;
        try { parsed = new URL(rawPath || '/', \`\${protocol}//\${formatted}\`); } catch { /* ignore */ }
      }
    }
    if (!parsed) return null;
    const host = normalizeHost(parsed.hostname);
    if (!host) return null;
    const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
    if (isInternalTelemetryEndpoint(parsed.protocol, host, port)) return null;
    return {
      host,
      port,
      method: String(req.method || 'GET').toUpperCase(),
      path: redact(\`\${parsed.pathname || '/'}\${parsed.search || ''}\`).slice(0, 500),
    };
  };

  try {
    dc.subscribe('undici:request:create', msg => {
      try {
        const req = msg?.request;
        const info = parseUndiciRequest(req);
        if (!info || !req) return;
        const entry = { ...info, start: performance.now(), status: undefined, emitted: false };
        pendingByReq.set(req, entry);
        pendingSet.add(entry);
      } catch { /* ignore */ }
    });
    dc.subscribe('undici:request:headers', msg => {
      try {
        const entry = msg?.request ? pendingByReq.get(msg.request) : null;
        if (entry && typeof msg?.response?.statusCode === 'number') {
          entry.status = msg.response.statusCode;
        }
      } catch { /* ignore */ }
    });
    dc.subscribe('undici:request:trailers', msg => {
      try {
        const entry = msg?.request ? pendingByReq.get(msg.request) : null;
        if (entry) flushHttpEntry(entry);
      } catch { /* ignore */ }
    });
    dc.subscribe('undici:request:error', msg => {
      try {
        const entry = msg?.request ? pendingByReq.get(msg.request) : null;
        if (entry) flushHttpEntry(entry, { isError: true });
      } catch { /* ignore */ }
    });
  } catch { /* ignore */ }

  try {
    dc.subscribe('http.client.request.start', msg => {
      try {
        const req = msg?.request;
        const info = parseHttpClientRequest(req);
        if (!info || !req) return;
        const entry = { ...info, start: performance.now(), status: undefined, emitted: false };
        pendingByReq.set(req, entry);
        pendingSet.add(entry);
      } catch { /* ignore */ }
    });
    dc.subscribe('http.client.response.finish', msg => {
      try {
        const entry = msg?.request ? pendingByReq.get(msg.request) : null;
        if (entry) {
          const status = typeof msg?.response?.statusCode === 'number' ? msg.response.statusCode : undefined;
          flushHttpEntry(entry, { status });
        }
      } catch { /* ignore */ }
    });
    dc.subscribe('http.client.request.error', msg => {
      try {
        const entry = msg?.request ? pendingByReq.get(msg.request) : null;
        if (entry) flushHttpEntry(entry, { isError: true });
      } catch { /* ignore */ }
    });
  } catch { /* ignore */ }

  let inConsoleError = false;
  const origConsoleError = console.error;
  if (typeof origConsoleError === 'function') {
    console.error = function patchedConsoleError(...args) {
      if (!inConsoleError) {
        inConsoleError = true;
        try {
          const msg = redact(format(...args)).slice(0, 1000);
          emit({ kind: 'log', level: 'error', msg });
        } catch {
          /* ignore */
        } finally {
          inConsoleError = false;
        }
      }
      return origConsoleError.apply(this, args);
    };
  }

  const formatErrorReason = err => {
    try {
      if (err instanceof Error) return redact(err.message || err.name || 'Error').slice(0, 1000);
      return redact(format(err)).slice(0, 1000);
    } catch {
      return 'unknown error';
    }
  };

  const seenErrors = new WeakSet();
  const NONE = Symbol('none');
  let lastRethrown = NONE;

  const onUncaughtExceptionMonitor = (err, origin) => {
    try {
      if (err && typeof err === 'object' && seenErrors.has(err)) return;
      if (lastRethrown !== NONE && err === lastRethrown) {
        lastRethrown = NONE;
        return;
      }
      if (err && typeof err === 'object') seenErrors.add(err);
      const name = origin === 'unhandledRejection' ? 'process.unhandledRejection' : 'process.uncaughtException';
      const msg = formatErrorReason(err);
      emit({ kind: 'log', level: 'error', msg });
      emit({ kind: 'span', name, isError: true, duration_ms: 0 });
    } catch { /* ignore */ }
  };

  const onUnhandledRejection = reason => {
    try {
      if (reason && typeof reason === 'object') seenErrors.add(reason);
      const msg = formatErrorReason(reason);
      emit({ kind: 'log', level: 'error', msg });
      emit({ kind: 'span', name: 'process.unhandledRejection', isError: true, duration_ms: 0 });
    } catch { /* ignore */ }

    const nonFatalMode = process.execArgv.some(arg =>
      arg === '--unhandled-rejections=warn'
      || arg === '--unhandled-rejections=none'
      || arg === '--unhandled-rejections=warn-with-error-code');
    if (nonFatalMode) return;

    const otherListeners = process.listeners('unhandledRejection').filter(fn => fn !== onUnhandledRejection);
    if (otherListeners.length === 0) {
      lastRethrown = reason;
      process.nextTick(() => {
        throw reason;
      });
    }
  };

  process.on('uncaughtExceptionMonitor', onUncaughtExceptionMonitor);
  process.on('unhandledRejection', onUnhandledRejection);

  const processStart = performance.now();
  process.on('exit', () => {
    for (const entry of [...pendingSet]) flushHttpEntry(entry);
    emit({
      kind: 'span',
      name: 'node.process',
      duration_ms: Math.max(0, Math.round(performance.now() - processStart)),
    });
  });
}
`;

const PYTHON_SITECUSTOMIZE_SOURCE = `import importlib.util
import json
import os
import re
import sys
import threading
import time
import urllib.parse


def _vp_chain_other_sitecustomize():
    try:
        here = os.path.normcase(os.path.realpath(os.path.dirname(__file__)))
        for entry in list(sys.path):
            if not entry:
                continue
            try:
                cand_dir = os.path.normcase(os.path.realpath(entry))
            except Exception:
                continue
            if cand_dir == here:
                continue
            cand = os.path.join(entry, "sitecustomize.py")
            if os.path.isfile(cand):
                spec = importlib.util.spec_from_file_location("_vp_chained_sitecustomize", cand)
                if spec and spec.loader:
                    mod = importlib.util.module_from_spec(spec)
                    spec.loader.exec_module(mod)
                break
    except Exception:
        pass


_vp_chain_other_sitecustomize()

if not getattr(sys, "_vp_auto_probe_installed", False):
    setattr(sys, "_vp_auto_probe_installed", True)

    _VP_LOCK = threading.Lock()
    _VP_URL_CRED_RE = re.compile(r'''([a-z][a-z0-9+.-]*://)([^\\s/@"'<>]+)@''', re.IGNORECASE)
    _VP_SENSITIVE_QUERY_RE = re.compile(
        r"(^|[?&\\s,;])(token|access_token|refresh_token|api_key|apikey|key|secret|password|sig|signature|auth|session|jwt|cookie)=([^&#\\s,;]+)",
        re.IGNORECASE,
    )
    _VP_SECRET_PATTERNS = (
        re.compile(r"\\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})\\b"),
        re.compile(r"\\bglpat-[A-Za-z0-9_-]{16,}\\b"),
        re.compile(r"\\bxox[abps]-[A-Za-z0-9-]{10,}\\b"),
        re.compile(r"\\b(?:sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|pk_(?:live|test)_[A-Za-z0-9]{12,})\\b"),
        re.compile(r"\\b(?:AKIA|ASIA)[0-9A-Z]{16}\\b"),
        re.compile(r"\\beyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b"),
        re.compile(r"\\bBearer\\s+[A-Za-z0-9._~+/=-]{8,}\\b", re.IGNORECASE),
        re.compile(r"\\bBasic\\s+[A-Za-z0-9+/=]{8,}\\b", re.IGNORECASE),
    )

    def _vp_redact(text):
        try:
            out = str(text)
            out = _VP_URL_CRED_RE.sub(r"\\1[redacted]@", out)
            out = _VP_SENSITIVE_QUERY_RE.sub(r"\\1\\2=[redacted]", out)
            for pat in _VP_SECRET_PATTERNS:
                out = pat.sub("[redacted]", out)
            return out
        except Exception:
            return ""

    def _vp_emit(event):
        try:
            target = os.environ.get("VERIFICATION_TELEMETRY_FILE")
            if not target:
                return
            line = json.dumps(event, separators=(",", ":")) + "\\n"
            with _VP_LOCK:
                with open(target, "a", encoding="utf-8") as fh:
                    fh.write(line)
        except Exception:
            pass

    def _vp_is_internal_telemetry(scheme, host, port):
        for env_key in ("VERIFICATION_TELEMETRY_URL", "OTEL_EXPORTER_OTLP_ENDPOINT"):
            raw = os.environ.get(env_key)
            if not raw:
                continue
            try:
                parsed = urllib.parse.urlparse(raw)
                p_host = (parsed.hostname or "").lower().rstrip(".")
                p_port = parsed.port or (443 if parsed.scheme == "https" else 80)
                if parsed.scheme == scheme and p_host == host and p_port == port:
                    return True
            except Exception:
                pass
        return False

    def _vp_format_log_msg(msg, args):
        try:
            text = str(msg)
            if args:
                fmt_args = args[0] if (len(args) == 1 and isinstance(args[0], dict)) else args
                text = text % fmt_args
            return text
        except Exception:
            return f"{msg} {args}" if args else str(msg)

    # 1. Hook logging.Logger.error and logging.Logger.critical
    try:
        import logging as _vp_logging

        _vp_orig_error = _vp_logging.Logger.error
        _vp_orig_critical = _vp_logging.Logger.critical

        def _vp_logger_error(self, msg, *args, **kwargs):
            try:
                formatted = _vp_redact(_vp_format_log_msg(msg, args))[:1000]
                _vp_emit({"kind": "log", "level": "error", "msg": formatted})
            except Exception:
                pass
            return _vp_orig_error(self, msg, *args, **kwargs)

        def _vp_logger_critical(self, msg, *args, **kwargs):
            try:
                formatted = _vp_redact(_vp_format_log_msg(msg, args))[:1000]
                _vp_emit({"kind": "log", "level": "error", "msg": formatted})
            except Exception:
                pass
            return _vp_orig_critical(self, msg, *args, **kwargs)

        _vp_logging.Logger.error = _vp_logger_error
        _vp_logging.Logger.critical = _vp_logger_critical
    except Exception:
        pass

    # 2. Hook sqlite3.connect with connection/cursor subclasses emitting db.query events
    try:
        import sqlite3 as _vp_sqlite3

        _vp_orig_sqlite_connect = _vp_sqlite3.connect

        def _vp_make_cursor_cls(base_cls):
            class _VPCursor(base_cls):
                def execute(self, sql, *args, **kwargs):
                    t0 = time.perf_counter()
                    is_err = False
                    try:
                        return super().execute(sql, *args, **kwargs)
                    except Exception:
                        is_err = True
                        raise
                    finally:
                        ev = {
                            "kind": "db.query",
                            "sql": _vp_redact(sql)[:500],
                            "duration_ms": round((time.perf_counter() - t0) * 1000, 2),
                        }
                        if is_err:
                            ev["isError"] = True
                        _vp_emit(ev)

                def executemany(self, sql, *args, **kwargs):
                    t0 = time.perf_counter()
                    is_err = False
                    try:
                        return super().executemany(sql, *args, **kwargs)
                    except Exception:
                        is_err = True
                        raise
                    finally:
                        ev = {
                            "kind": "db.query",
                            "sql": _vp_redact(sql)[:500],
                            "duration_ms": round((time.perf_counter() - t0) * 1000, 2),
                        }
                        if is_err:
                            ev["isError"] = True
                        _vp_emit(ev)

                def executescript(self, sql_script, *args, **kwargs):
                    t0 = time.perf_counter()
                    is_err = False
                    try:
                        return super().executescript(sql_script, *args, **kwargs)
                    except Exception:
                        is_err = True
                        raise
                    finally:
                        ev = {
                            "kind": "db.query",
                            "sql": _vp_redact(sql_script)[:500],
                            "duration_ms": round((time.perf_counter() - t0) * 1000, 2),
                        }
                        if is_err:
                            ev["isError"] = True
                        _vp_emit(ev)

            return _VPCursor

        _VPDefaultCursor = _vp_make_cursor_cls(_vp_sqlite3.Cursor)
        _VP_CURSOR_CACHE = {_vp_sqlite3.Cursor: _VPDefaultCursor}

        def _vp_wrap_cursor_factory(factory):
            if factory is None:
                return _VPDefaultCursor
            if isinstance(factory, type) and issubclass(factory, _vp_sqlite3.Cursor):
                wrapped = _VP_CURSOR_CACHE.get(factory)
                if wrapped is None:
                    wrapped = _vp_make_cursor_cls(factory)
                    _VP_CURSOR_CACHE[factory] = wrapped
                return wrapped
            return factory

        def _vp_make_connection_cls(base_cls):
            class _VPConnection(base_cls):
                def cursor(self, factory=None):
                    if factory is None:
                        return super().cursor(_VPDefaultCursor)
                    return super().cursor(_vp_wrap_cursor_factory(factory))

            return _VPConnection

        _VPDefaultConnection = _vp_make_connection_cls(_vp_sqlite3.Connection)
        _VP_CONN_CACHE = {_vp_sqlite3.Connection: _VPDefaultConnection}

        def _vp_sqlite_connect(*args, **kwargs):
            try:
                if "factory" in kwargs:
                    fac = kwargs["factory"]
                    if isinstance(fac, type) and issubclass(fac, _vp_sqlite3.Connection):
                        wrapped = _VP_CONN_CACHE.get(fac)
                        if wrapped is None:
                            wrapped = _vp_make_connection_cls(fac)
                            _VP_CONN_CACHE[fac] = wrapped
                        kwargs["factory"] = wrapped
                elif len(args) < 6:
                    kwargs["factory"] = _VPDefaultConnection
            except Exception:
                pass
            return _vp_orig_sqlite_connect(*args, **kwargs)

        _vp_sqlite3.connect = _vp_sqlite_connect
    except Exception:
        pass

    # 3. Hook urllib.request.urlopen to emit http.out events
    try:
        import urllib.error as _vp_urllib_error
        import urllib.request as _vp_urllib_request

        _vp_orig_urlopen = _vp_urllib_request.urlopen

        def _vp_urlopen(url, *args, **kwargs):
            t0 = time.perf_counter()
            raw_url = getattr(url, "full_url", None) or str(url)
            method = "GET"
            try:
                if hasattr(url, "get_method"):
                    method = url.get_method() or "GET"
                elif (len(args) >= 1 and args[0] is not None) or (kwargs.get("data") is not None):
                    method = "POST"
            except Exception:
                pass

            status = None
            is_err = False
            try:
                resp = _vp_orig_urlopen(url, *args, **kwargs)
                status = getattr(resp, "status", None)
                if status is None and hasattr(resp, "getcode"):
                    try:
                        status = resp.getcode()
                    except Exception:
                        pass
                return resp
            except _vp_urllib_error.HTTPError as exc:
                status = getattr(exc, "code", None)
                is_err = bool(status and status >= 500)
                raise
            except Exception:
                is_err = True
                raise
            finally:
                try:
                    parsed = urllib.parse.urlparse(raw_url)
                    host = (parsed.hostname or "").lower().rstrip(".")
                    if parsed.scheme in ("http", "https") and host:
                        port = parsed.port or (443 if parsed.scheme == "https" else 80)
                        path = parsed.path or "/"
                        if parsed.query:
                            path = f"{path}?{parsed.query}"
                        if not _vp_is_internal_telemetry(parsed.scheme, host, port):
                            ev = {
                                "kind": "http.out",
                                "host": host,
                                "port": port,
                                "method": str(method).upper(),
                                "path": _vp_redact(path)[:500],
                                "duration_ms": round((time.perf_counter() - t0) * 1000, 2),
                            }
                            if status is not None:
                                ev["status"] = int(status)
                            if is_err:
                                ev["isError"] = True
                            _vp_emit(ev)
                except Exception:
                    pass

        _vp_urllib_request.urlopen = _vp_urlopen
    except Exception:
        pass
`;

/**
 * Prepare zero-edit runtime telemetry probes (Node `--import` preload and/or
 * Python `sitecustomize.py` via `PYTHONPATH`) in temporary directories.
 * Call `cleanup()` in a `finally` block once child processes have exited.
 */
export function prepareAutoProbes({
  runtime = 'auto',
  cwd = process.cwd(),
  telemetryFile = null,
  baseEnv = process.env,
} = {}) {
  const active = resolveTargetRuntimes(runtime, cwd);
  const env = {};
  if (telemetryFile) {
    env.VERIFICATION_TELEMETRY_FILE = resolve(telemetryFile);
  }

  const tempDirs = [];
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const dir of tempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore cleanup errors */
      }
    }
  };

  try {
    if (active.includes('node')) {
      const nodeDir = mkdtempSync(join(tmpdir(), 'vp-probe-node-'));
      tempDirs.push(nodeDir);
      const preloadPath = join(nodeDir, 'preload.mjs');
      writeFileSync(preloadPath, NODE_PRELOAD_SOURCE, 'utf8');

      const importFlag = `--import ${pathToFileURL(preloadPath).href}`;
      const existingNodeOptions = baseEnv?.NODE_OPTIONS ? String(baseEnv.NODE_OPTIONS).trim() : '';
      env.NODE_OPTIONS = existingNodeOptions ? `${existingNodeOptions} ${importFlag}` : importFlag;
    }

    if (active.includes('python')) {
      const pyDir = mkdtempSync(join(tmpdir(), 'vp-probe-py-'));
      tempDirs.push(pyDir);
      const siteCustomizePath = join(pyDir, 'sitecustomize.py');
      writeFileSync(siteCustomizePath, PYTHON_SITECUSTOMIZE_SOURCE, 'utf8');

      const existingPythonPath = baseEnv?.PYTHONPATH ? String(baseEnv.PYTHONPATH) : '';
      env.PYTHONPATH = existingPythonPath ? `${pyDir}${delimiter}${existingPythonPath}` : pyDir;
    }
  } catch (err) {
    cleanup();
    throw err;
  }

  return { active, env, cleanup };
}
