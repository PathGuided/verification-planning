import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { connect as netConnect, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEgressProxy } from '../src/egress-proxy.mjs';
import { prepareAutoProbes } from '../src/probes.mjs';
import { createTelemetryCollector } from '../src/telemetry.mjs';

function readJsonl(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

async function startUpstreamHttpServer() {
  const received = [];
  const server = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      received.push({ method: req.method, url: req.url, headers: { ...req.headers }, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, body }));
    });
  });
  await new Promise((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(0, '127.0.0.1', () => resolveReady());
  });
  server.unref();
  const { port } = server.address();
  const close = async () => {
    server.closeAllConnections?.();
    await new Promise(resolveClose => server.close(() => resolveClose()));
  };
  return { port, url: `http://127.0.0.1:${port}`, received, close };
}

async function startEchoTcpServer() {
  const sockets = new Set();
  const server = createNetServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.on('data', chunk => {
      socket.write(Buffer.concat([Buffer.from('ECHO:'), chunk]));
    });
  });
  await new Promise((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(0, '127.0.0.1', () => resolveReady());
  });
  server.unref();
  const { port } = server.address();
  const close = async () => {
    for (const s of [...sockets]) {
      try { s.destroy(); } catch { /* ignore */ }
    }
    sockets.clear();
    await new Promise(resolveClose => server.close(() => resolveClose()));
  };
  return { port, close };
}

function sendViaHttpProxy(proxyPort, { method = 'GET', targetUrl, headers = {}, body = null }) {
  return new Promise((resolveRes, rejectRes) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: proxyPort,
      method,
      path: targetUrl,
      headers,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        resolveRes({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', rejectRes);
    if (body) req.write(body);
    req.end();
  });
}

function sendConnectRequest(proxyPort, authority, tunnelPayload = null) {
  return new Promise((resolveRes, rejectRes) => {
    const socket = netConnect({ host: '127.0.0.1', port: proxyPort });
    let buffer = '';
    let headerDone = false;
    let statusLine = '';
    let tunnelData = '';
    let finished = false;

    const done = value => {
      if (finished) return;
      finished = true;
      if (!socket.destroyed) socket.destroy();
      resolveRes(value);
    };

    socket.once('error', err => {
      if (finished) return;
      if (headerDone) {
        done({ statusLine, tunnelData });
      } else {
        finished = true;
        rejectRes(err);
      }
    });

    socket.once('connect', () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });

    socket.on('data', chunk => {
      const text = chunk.toString('utf8');
      if (!headerDone) {
        buffer += text;
        const sep = buffer.indexOf('\r\n\r\n');
        if (sep >= 0) {
          headerDone = true;
          const headPart = buffer.slice(0, sep);
          statusLine = headPart.split('\r\n')[0];
          const rest = buffer.slice(sep + 4);
          if (rest) tunnelData += rest;
          if (statusLine.includes(' 200 ') && tunnelPayload) {
            socket.write(tunnelPayload);
          } else if (!statusLine.includes(' 200 ')) {
            // Wait for proxy to close socket cleanly on 403/400/502
          }
        }
      } else {
        tunnelData += text;
        if (tunnelPayload && tunnelData.includes(`ECHO:${tunnelPayload}`)) {
          done({ statusLine, tunnelData });
        }
      }
    });

    socket.once('close', () => {
      done({ statusLine: statusLine || buffer.split('\r\n')[0], tunnelData });
    });
  });
}

function findPython3Command() {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    const res = spawnSync(cmd, ['-c', 'import sys; assert sys.version_info >= (3, 8)'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    if (res.status === 0) return cmd;
  }
  return null;
}

function runChild(command, args, { cwd, env, timeoutMs = 15_000 } = {}) {
  return new Promise((resolveChild, rejectChild) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    }, timeoutMs);
    timer.unref();
    child.once('error', err => {
      clearTimeout(timer);
      rejectChild(err);
    });
    child.once('close', code => {
      clearTimeout(timer);
      resolveChild({ status: typeof code === 'number' ? code : 1, stdout, stderr });
    });
  });
}

test('createEgressProxy sets proxy env, forwards HTTP, strips hop headers, blocks egress, and redacts query secrets', async () => {
  const upstream = await startUpstreamHttpServer();
  const seenEvents = [];
  const proxy = await createEgressProxy({
    blockEgress: true,
    onEvent: ev => seenEvents.push(ev),
  });

  try {
    assert.match(proxy.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      assert.equal(proxy.env[key], proxy.url);
    }
    assert.equal(proxy.env.NO_PROXY, 'localhost,127.0.0.1,::1');
    assert.equal(proxy.env.no_proxy, 'localhost,127.0.0.1,::1');

    // Localhost is allowed even with blockEgress: true and is not recorded as external egress
    const localRes = await sendViaHttpProxy(proxy.port, {
      method: 'POST',
      targetUrl: `${upstream.url}/echo?ok=1`,
      headers: {
        'content-type': 'text/plain',
        'proxy-authorization': 'Basic dXNlcjpzZWNyZXQ=',
      },
      body: 'hello-proxy',
    });
    assert.equal(localRes.statusCode, 200);
    const parsedBody = JSON.parse(localRes.body);
    assert.equal(parsedBody.method, 'POST');
    assert.equal(parsedBody.url, '/echo?ok=1');
    assert.equal(parsedBody.body, 'hello-proxy');
    assert.equal(upstream.received[0].headers['proxy-authorization'], undefined);
    assert.equal(proxy.getEvents().length, 0);

    // Non-local HTTP egress is blocked with 403 and redacted
    const blockedRes = await sendViaHttpProxy(proxy.port, {
      method: 'GET',
      targetUrl: 'http://blocked.example.test/v1/items?api_key=supersecret&keep=yes',
    });
    assert.equal(blockedRes.statusCode, 403);

    const events = proxy.getEvents();
    assert.equal(events.length, 1);
    assert.equal(seenEvents.length, 1);
    assert.equal(events[0].kind, 'http.out');
    assert.equal(events[0].host, 'blocked.example.test');
    assert.equal(events[0].port, 80);
    assert.equal(events[0].method, 'GET');
    assert.equal(events[0].path, '/v1/items?api_key=[redacted]&keep=yes');
    assert.doesNotMatch(events[0].path, /supersecret/);
    assert.equal(events[0].status, 403);
    assert.equal(events[0].blocked, true);
    assert.equal(typeof events[0].duration_ms, 'number');

    // Self-loop requests targeting the proxy itself are rejected cleanly with 400
    const loopRes = await sendViaHttpProxy(proxy.port, {
      method: 'GET',
      targetUrl: `${proxy.url}/loop`,
    });
    assert.equal(loopRes.statusCode, 400);
  } finally {
    await proxy.close();
    await proxy.close(); // idempotent
    await upstream.close();
  }
});

test('createEgressProxy enforces allowHosts on HTTP forwarding and records allowed + blocked requests', async () => {
  const upstream = await startUpstreamHttpServer();
  const proxy = await createEgressProxy({
    allowLocalhost: false,
    allowHosts: ['127.0.0.1'],
  });

  try {
    const allowedRes = await sendViaHttpProxy(proxy.port, {
      method: 'GET',
      targetUrl: `${upstream.url}/allowed?token=mysecret&page=2`,
    });
    assert.equal(allowedRes.statusCode, 200);

    const deniedRes = await sendViaHttpProxy(proxy.port, {
      method: 'GET',
      targetUrl: 'http://stray.example.test/leak',
    });
    assert.equal(deniedRes.statusCode, 403);

    const events = proxy.getEvents();
    assert.equal(events.length, 2);
    assert.equal(events[0].host, '127.0.0.1');
    assert.equal(events[0].port, upstream.port);
    assert.equal(events[0].status, 200);
    assert.equal(events[0].blocked, false);
    assert.equal(events[0].path, '/allowed?token=[redacted]&page=2');

    assert.equal(events[1].host, 'stray.example.test');
    assert.equal(events[1].port, 80);
    assert.equal(events[1].status, 403);
    assert.equal(events[1].blocked, true);
  } finally {
    await proxy.close();
    await upstream.close();
  }
});

test('createEgressProxy supports HTTPS CONNECT tunneling, host capture, blockEgress, and allowHosts', async () => {
  const echo = await startEchoTcpServer();
  const blockingProxy = await createEgressProxy({ blockEgress: true });
  const allowListProxy = await createEgressProxy({
    allowLocalhost: false,
    allowHosts: ['127.0.0.1', '*.trusted.example.test'],
  });

  try {
    // Blocked non-local CONNECT returns 403 Forbidden and closes socket
    const blocked = await sendConnectRequest(blockingProxy.port, 'exfil.example.test:443');
    assert.equal(blocked.statusLine, 'HTTP/1.1 403 Forbidden');
    const blockedEvents = blockingProxy.getEvents();
    assert.equal(blockedEvents.length, 1);
    assert.equal(blockedEvents[0].kind, 'http.out');
    assert.equal(blockedEvents[0].host, 'exfil.example.test');
    assert.equal(blockedEvents[0].port, 443);
    assert.equal(blockedEvents[0].method, 'CONNECT');
    assert.equal(blockedEvents[0].status, 403);
    assert.equal(blockedEvents[0].blocked, true);

    // Localhost CONNECT succeeds under default allowLocalhost: true and tunnels bytes
    const localTunnel = await sendConnectRequest(blockingProxy.port, `127.0.0.1:${echo.port}`, 'ping-local');
    assert.equal(localTunnel.statusLine, 'HTTP/1.1 200 Connection Established');
    assert.equal(localTunnel.tunnelData, 'ECHO:ping-local');
    assert.equal(blockingProxy.getEvents().length, 1); // localhost not recorded

    // allowHosts proxy allows 127.0.0.1 tunnel and records it (since allowLocalhost: false)
    const allowedTunnel = await sendConnectRequest(allowListProxy.port, `127.0.0.1:${echo.port}`, 'ping-allowed');
    assert.equal(allowedTunnel.statusLine, 'HTTP/1.1 200 Connection Established');
    assert.equal(allowedTunnel.tunnelData, 'ECHO:ping-allowed');

    // Wildcard suffix does not match partial domain bypass or unrelated host
    const deniedSuffix = await sendConnectRequest(allowListProxy.port, 'evil-trusted.example.test:443');
    assert.equal(deniedSuffix.statusLine, 'HTTP/1.1 403 Forbidden');

    const deniedLocal = await sendConnectRequest(allowListProxy.port, `localhost:${echo.port}`);
    assert.equal(deniedLocal.statusLine, 'HTTP/1.1 403 Forbidden');

    const events = allowListProxy.getEvents();
    assert.equal(events.length, 3);
    assert.equal(events[0].host, '127.0.0.1');
    assert.equal(events[0].port, echo.port);
    assert.equal(events[0].method, 'CONNECT');
    assert.equal(events[0].status, 200);
    assert.equal(events[0].blocked, false);

    assert.equal(events[1].host, 'evil-trusted.example.test');
    assert.equal(events[1].blocked, true);

    assert.equal(events[2].host, 'localhost');
    assert.equal(events[2].blocked, true);
  } finally {
    await blockingProxy.close();
    await allowListProxy.close();
    await echo.close();
  }
});

test('prepareAutoProbes detects runtimes, preserves existing NODE_OPTIONS/PYTHONPATH, and cleans up temp dirs', () => {
  const emptyDir = mkdtempSync(join(tmpdir(), 'vp-empty-'));
  const nodeDir = mkdtempSync(join(tmpdir(), 'vp-node-'));
  const pyDir = mkdtempSync(join(tmpdir(), 'vp-py-'));
  const polyDir = mkdtempSync(join(tmpdir(), 'vp-poly-'));

  try {
    writeFileSync(join(nodeDir, 'app.mjs'), 'export const x = 1;\n', 'utf8');
    writeFileSync(join(pyDir, 'pyproject.toml'), '[project]\nname = "demo"\n', 'utf8');
    writeFileSync(join(polyDir, 'package.json'), '{"name":"poly"}\n', 'utf8');
    writeFileSync(join(polyDir, 'requirements.txt'), 'requests==2.32.0\n', 'utf8');

    const emptyProbe = prepareAutoProbes({ runtime: 'auto', cwd: emptyDir, telemetryFile: join(emptyDir, 't.jsonl') });
    assert.deepEqual(emptyProbe.active, []);
    assert.equal(emptyProbe.env.NODE_OPTIONS, undefined);
    assert.equal(emptyProbe.env.PYTHONPATH, undefined);
    emptyProbe.cleanup();

    const nodeProbe = prepareAutoProbes({
      runtime: 'auto',
      cwd: nodeDir,
      telemetryFile: join(nodeDir, 't.jsonl'),
      baseEnv: { NODE_OPTIONS: '--trace-warnings' },
    });
    let nodePreloadDir = null;
    try {
      assert.deepEqual(nodeProbe.active, ['node']);
      assert.match(nodeProbe.env.NODE_OPTIONS, /^--trace-warnings --import file:\/\/\/.+\/preload\.mjs$/);
      const importUrl = nodeProbe.env.NODE_OPTIONS.split('--import ')[1];
      const preloadFile = fileURLToPath(importUrl);
      nodePreloadDir = dirname(preloadFile);
      assert.equal(existsSync(preloadFile), true);
    } finally {
      nodeProbe.cleanup();
      nodeProbe.cleanup(); // idempotent
    }
    assert.equal(existsSync(nodePreloadDir), false);

    const pyProbe = prepareAutoProbes({
      runtime: 'auto',
      cwd: pyDir,
      telemetryFile: join(pyDir, 't.jsonl'),
      baseEnv: { PYTHONPATH: '/existing/site' },
    });
    let pyTempDir = null;
    try {
      assert.deepEqual(pyProbe.active, ['python']);
      const parts = pyProbe.env.PYTHONPATH.split(delimiter);
      assert.equal(parts.length, 2);
      assert.equal(parts[1], '/existing/site');
      pyTempDir = parts[0];
      assert.equal(existsSync(join(pyTempDir, 'sitecustomize.py')), true);
    } finally {
      pyProbe.cleanup();
    }
    assert.equal(existsSync(pyTempDir), false);

    const polyProbe = prepareAutoProbes({ runtime: 'auto', cwd: polyDir, baseEnv: {} });
    try {
      assert.deepEqual(polyProbe.active, ['node', 'python']);
      assert.ok(polyProbe.env.NODE_OPTIONS);
      assert.ok(polyProbe.env.PYTHONPATH);
    } finally {
      polyProbe.cleanup();
    }

    assert.throws(() => prepareAutoProbes({ runtime: 'ruby', cwd: emptyDir }), /Unsupported auto-probe runtime/);
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
    rmSync(nodeDir, { recursive: true, force: true });
    rmSync(pyDir, { recursive: true, force: true });
    rmSync(polyDir, { recursive: true, force: true });
  }
});

test('Node auto-probe captures console.error, http.get, fetch, and swallowed/fatal errors on unmodified scripts', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'vp-node-e2e-'));
  const upstream = await startUpstreamHttpServer();
  const proxy = await createEgressProxy({ blockEgress: true });
  const collector = await createTelemetryCollector();
  let probes = null;

  try {
    const scriptPath = join(workDir, 'unmodified.mjs');
    writeFileSync(scriptPath, `
import http from 'node:http';

console.error('payment failed with Bearer eyJhbGciOi.payload12345.sig67890 and api_key=mysecret123');

await new Promise((resolve, reject) => {
  http.get(${JSON.stringify(`${upstream.url}/from-http?token=httpsecret`)}, res => {
    res.resume();
    res.on('end', resolve);
  }).on('error', reject);
});

const fetchRes = await fetch(${JSON.stringify(`${upstream.url}/from-fetch?api_key=fetchsecret`)}, {
  method: 'POST',
  body: 'ping',
});
await fetchRes.text();

await new Promise((resolve, reject) => {
  http.get({
    host: '127.0.0.1',
    port: ${proxy.port},
    path: 'http://stray.example.test/v1/export?secret=proxysecret',
  }, res => {
    res.resume();
    res.on('end', resolve);
  }).on('error', reject);
});

process.on('unhandledRejection', () => {});
Promise.reject(new Error('swallowed async failure'));
await new Promise(r => setTimeout(r, 30));
`, 'utf8');

    probes = prepareAutoProbes({
      runtime: 'auto',
      cwd: workDir,
      telemetryFile: collector.jsonlPath,
      baseEnv: {},
    });
    assert.deepEqual(probes.active, ['node']);

    const run = await runChild(process.execPath, [scriptPath], {
      cwd: workDir,
      env: { ...process.env, ...collector.env, ...probes.env },
      timeoutMs: 15_000,
    });
    assert.equal(run.status, 0, `expected exit 0, stderr: ${run.stderr}`);
    assert.match(run.stderr, /payment failed/);

    const events = readJsonl(collector.jsonlPath);
    const errorLogs = events.filter(e => e.kind === 'log' && e.level === 'error');
    const httpOut = events.filter(e => e.kind === 'http.out');
    const spans = events.filter(e => e.kind === 'span');

    assert.ok(errorLogs.some(e => e.msg.includes('payment failed')));
    assert.ok(errorLogs.every(e => !/eyJhbGciOi|mysecret123/.test(e.msg)), 'secrets in console.error must be redacted');
    assert.ok(errorLogs.some(e => e.msg.includes('swallowed async failure')));

    const httpGetEv = httpOut.find(e => e.path === '/from-http?token=[redacted]');
    assert.ok(httpGetEv, `missing http.get event in ${JSON.stringify(httpOut)}`);
    assert.equal(httpGetEv.host, '127.0.0.1');
    assert.equal(httpGetEv.port, upstream.port);
    assert.equal(httpGetEv.status, 200);

    const fetchEv = httpOut.find(e => e.path === '/from-fetch?api_key=[redacted]');
    assert.ok(fetchEv, `missing fetch event in ${JSON.stringify(httpOut)}`);
    assert.equal(fetchEv.host, '127.0.0.1');
    assert.equal(fetchEv.method, 'POST');
    assert.equal(fetchEv.status, 200);

    const proxiedEv = httpOut.find(e => e.host === 'stray.example.test');
    assert.ok(proxiedEv, `missing proxied outbound host in ${JSON.stringify(httpOut)}`);
    assert.equal(proxiedEv.path, '/v1/export?secret=[redacted]');
    assert.equal(proxiedEv.status, 403);

    assert.ok(spans.some(s => s.name === 'process.unhandledRejection' && s.isError === true));
    assert.ok(spans.some(s => s.name === 'node.process' && typeof s.duration_ms === 'number'));

    // Verify telemetry collector ingests the zero-edit JSONL cleanly
    const digest = await collector.finalize({ exitCode: run.status, durationMs: 50 });
    assert.ok(digest.logs.errors >= 2);
    assert.deepEqual(digest.outboundHosts, ['stray.example.test']);
    assert.ok(digest.anomalies.some(a => a.kind === 'swallowed-error'));

    // Also verify unhandled rejections without an app listener STILL crash with non-zero exit
    const fatalTelemetry = join(workDir, 'fatal.jsonl');
    const fatalScript = join(workDir, 'fatal.mjs');
    writeFileSync(fatalScript, 'Promise.reject(new Error("fatal unhandled boom"));\n', 'utf8');
    const fatalRun = await runChild(process.execPath, [fatalScript], {
      cwd: workDir,
      env: { ...process.env, ...probes.env, VERIFICATION_TELEMETRY_FILE: fatalTelemetry },
      timeoutMs: 15_000,
    });
    assert.notEqual(fatalRun.status, 0, 'unhandled rejection without app listener must remain fatal');
    const fatalEvents = readJsonl(fatalTelemetry);
    assert.ok(fatalEvents.some(e => e.kind === 'log' && e.level === 'error' && e.msg.includes('fatal unhandled boom')));
    assert.ok(fatalEvents.some(e => e.kind === 'span' && e.name === 'process.unhandledRejection' && e.isError === true));
    assert.equal(
      fatalEvents.filter(e => e.kind === 'log' && e.msg.includes('fatal unhandled boom')).length,
      1,
      'fatal unhandled rejection should not be double-logged',
    );

    // Also verify uncaughtExceptionMonitor captures fatal throws without suppressing exit
    const uncaughtTelemetry = join(workDir, 'uncaught.jsonl');
    const uncaughtScript = join(workDir, 'uncaught.mjs');
    writeFileSync(uncaughtScript, 'setTimeout(() => { throw new Error("sync uncaught boom"); }, 0);\n', 'utf8');
    const uncaughtRun = await runChild(process.execPath, [uncaughtScript], {
      cwd: workDir,
      env: { ...process.env, ...probes.env, VERIFICATION_TELEMETRY_FILE: uncaughtTelemetry },
      timeoutMs: 15_000,
    });
    assert.notEqual(uncaughtRun.status, 0, 'uncaught exception must remain fatal');
    const uncaughtEvents = readJsonl(uncaughtTelemetry);
    assert.ok(uncaughtEvents.some(e => e.kind === 'log' && e.level === 'error' && e.msg.includes('sync uncaught boom')));
    assert.ok(uncaughtEvents.some(e => e.kind === 'span' && e.name === 'process.uncaughtException' && e.isError === true));
  } finally {
    probes?.cleanup();
    await collector.close();
    await proxy.close();
    await upstream.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Python auto-probe injects sitecustomize.py capturing logging, sqlite3 queries, and urllib http.out', async t => {
  const workDir = mkdtempSync(join(tmpdir(), 'vp-py-e2e-'));
  const collector = await createTelemetryCollector();
  let probes = null;
  let upstream = null;
  let proxy = null;

  try {
    const scriptPath = join(workDir, 'app.py');
    writeFileSync(scriptPath, 'print("placeholder")\n', 'utf8');

    probes = prepareAutoProbes({
      runtime: 'auto',
      cwd: workDir,
      telemetryFile: collector.jsonlPath,
      baseEnv: { PYTHONPATH: '/custom/pypath' },
    });
    assert.deepEqual(probes.active, ['python']);
    const pyEntries = probes.env.PYTHONPATH.split(delimiter);
    assert.equal(pyEntries[1], '/custom/pypath');
    assert.equal(existsSync(join(pyEntries[0], 'sitecustomize.py')), true);

    const pythonCmd = findPython3Command();
    if (!pythonCmd) {
      t.skip('python3 is not available on this host');
      return;
    }

    upstream = await startUpstreamHttpServer();
    proxy = await createEgressProxy({ blockEgress: true });

    writeFileSync(scriptPath, `
import logging
import sqlite3
import urllib.error
import urllib.request

log = logging.getLogger("demo")
log.error("sync failed for user=%s token=%s", "alice", "ghp_1234567890abcdef1234567890")
log.critical("critical threshold exceeded")

conn = sqlite3.connect(":memory:")
assert isinstance(conn, sqlite3.Connection)
conn.execute("CREATE TABLE items (id INT, name TEXT)")
conn.executemany("INSERT INTO items VALUES (?, ?)", [(1, "alpha"), (2, "beta")])
cur = conn.cursor()
assert isinstance(cur, sqlite3.Cursor)
rows = cur.execute("SELECT id, name FROM items WHERE id = ?", (1,)).fetchall()
assert rows == [(1, "alpha")], f"unexpected rows: {rows}"
conn.close()

with urllib.request.urlopen(${JSON.stringify(`${upstream.url}/py-ok?api_key=pysecret`)}) as resp:
    assert resp.status == 200
    body = resp.read().decode("utf-8")
    assert '"ok":true' in body or '"ok": true' in body

blocked_status = None
try:
    urllib.request.urlopen("http://blocked.py.test/v1/export?token=toksecret")
except urllib.error.HTTPError as err:
    blocked_status = err.code
assert blocked_status == 403, f"expected 403 from egress proxy, got {blocked_status}"
`, 'utf8');

    const run = await runChild(pythonCmd, [scriptPath], {
      cwd: workDir,
      env: { ...process.env, ...collector.env, ...proxy.env, ...probes.env },
      timeoutMs: 15_000,
    });
    assert.equal(run.status, 0, `python script failed (status=${run.status}):\nstdout=${run.stdout}\nstderr=${run.stderr}`);

    const events = readJsonl(collector.jsonlPath);
    const errorLogs = events.filter(e => e.kind === 'log' && e.level === 'error');
    const queries = events.filter(e => e.kind === 'db.query');
    const httpOut = events.filter(e => e.kind === 'http.out');

    assert.equal(errorLogs.length, 2);
    assert.ok(errorLogs.some(e => e.msg.includes('sync failed for user=alice')));
    assert.ok(errorLogs.every(e => !e.msg.includes('ghp_1234567890')), 'secrets in Python logs must be redacted');
    assert.ok(errorLogs.some(e => e.msg.includes('critical threshold exceeded')));

    assert.equal(queries.length, 3);
    assert.ok(queries.some(q => q.sql.includes('CREATE TABLE items')));
    assert.ok(queries.some(q => q.sql.includes('INSERT INTO items')));
    assert.ok(queries.some(q => q.sql.includes('SELECT id, name FROM items')));

    const okHttp = httpOut.find(e => e.host === '127.0.0.1' && e.path === '/py-ok?api_key=[redacted]');
    assert.ok(okHttp, `missing local urllib http.out in ${JSON.stringify(httpOut)}`);
    assert.equal(okHttp.status, 200);

    const blockedHttp = httpOut.find(e => e.host === 'blocked.py.test');
    assert.ok(blockedHttp, `missing blocked urllib http.out in ${JSON.stringify(httpOut)}`);
    assert.equal(blockedHttp.path, '/v1/export?token=[redacted]');
    assert.equal(blockedHttp.status, 403);

    const proxyEvents = proxy.getEvents();
    assert.ok(proxyEvents.some(e => e.host === 'blocked.py.test' && e.blocked === true && e.status === 403));

    const digest = await collector.finalize({ exitCode: run.status, durationMs: 50 });
    assert.equal(digest.queries.count, 3);
    assert.equal(digest.logs.errors, 2);
    assert.deepEqual(digest.outboundHosts, ['blocked.py.test']);
    assert.ok(digest.anomalies.some(a => a.kind === 'swallowed-error'));
  } finally {
    const pyTempDir = probes?.env?.PYTHONPATH?.split(delimiter)[0];
    probes?.cleanup();
    if (pyTempDir) assert.equal(existsSync(pyTempDir), false);
    await collector.close();
    if (proxy) await proxy.close();
    if (upstream) await upstream.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});
