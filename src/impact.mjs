import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'target', '.venv', 'venv',
  '_build', 'deps', 'vendor', '.next', '.nuxt', 'coverage', '.cache', '.pytest_cache',
]);

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|spec|specs|e2e)\/|\.(?:test|spec)\.[a-z0-9]+$|(?:^|\/)(?:test[-_][^/]+|[^/]+_test)\.[a-z0-9]+$/i;
const DOC_FILE_RE = /\.(?:md|mdx|txt|rst|adoc)$|(?:^|\/)(?:README|CHANGELOG|LICENSE|NOTICE|PROVENANCE)(?:\.[a-z0-9]+)?$/i;
const EXAMPLE_FILE_RE = /(?:^|\/)(?:examples?|demos?|fixtures?|samples?)\//i;
const MIGRATION_FILE_RE = /(?:^|\/)(?:migrations?|migrate|alembic\/versions|db\/migrate|priv\/repo\/migrations|flyway|liquibase)\/|\.sql$/i;
const DEPLOY_FILE_RE = /(?:^|\/)(?:Dockerfile|Containerfile|docker-compose[^/]*|compose[^/]*\.ya?ml|fly\.toml|Procfile|Makefile|Justfile|render\.ya?ml|vercel\.json|netlify\.toml|deploy\/|infra\/|terraform\/|k8s\/|kubernetes\/|helm\/|charts\/|\.github\/workflows\/|\.gitlab-ci\.ya?ml)/i;
const DEP_FILE_RE = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|pyproject\.toml|requirements[^/]*\.txt|poetry\.lock|uv\.lock|Pipfile(?:\.lock)?|go\.mod|go\.sum|Cargo\.toml|Cargo\.lock|mix\.exs|mix\.lock|Gemfile(?:\.lock)?|pom\.xml|build\.gradle(?:\.kts)?)$/i;
const CONFIG_FILE_RE = /(?:^|\/)(?:\.[^/]+|[^/]+\.(?:config|conf|rc)\.[a-z0-9]+|(?:ts|js)config(?:\.[^/]+)?\.json|setup\.py|conftest\.py|manage\.py|build\.rs|vite\.config\.[a-z0-9]+|vitest\.config\.[a-z0-9]+|jest\.config\.[a-z0-9]+|webpack\.config\.[a-z0-9]+|rollup\.config\.[a-z0-9]+|eslint\.config\.[a-z0-9]+|prettier\.config\.[a-z0-9]+|playwright\.config\.[a-z0-9]+|cypress\.config\.[a-z0-9]+|tailwind\.config\.[a-z0-9]+|postcss\.config\.[a-z0-9]+|next\.config\.[a-z0-9]+|nuxt\.config\.[a-z0-9]+|svelte\.config\.[a-z0-9]+|astro\.config\.[a-z0-9]+|babel\.config\.[a-z0-9]+)$|\.(?:json|jsonc|ya?ml|toml|ini|cfg|conf|env|xml|properties|lock|css|scss|sass|less|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|map|prisma|graphql|gql|proto)$|\.d\.[cm]?ts$/i;

const JS_TS_EXTS = new Set(['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx']);
const PRODUCTION_CODE_EXTS = new Set([
  ...JS_TS_EXTS,
  'py', 'go', 'rs', 'ex', 'rb', 'java', 'kt', 'php', 'cs', 'vue', 'svelte',
]);
const SCAN_CODE_EXTS = new Set([
  ...PRODUCTION_CODE_EXTS,
  'exs', 'heex', 'erb', 'prisma', 'graphql', 'gql',
]);

const GENERIC_METHOD_NAMES = new Set([
  'get', 'set', 'has', 'add', 'delete', 'clear', 'push', 'pop', 'shift', 'unshift',
  'map', 'filter', 'reduce', 'forEach', 'find', 'some', 'every', 'includes', 'slice',
  'splice', 'split', 'join', 'trim', 'match', 'replace', 'test', 'exec', 'keys',
  'values', 'entries', 'toString', 'valueOf', 'then', 'catch', 'finally', 'close',
  'open', 'read', 'write', 'send', 'emit', 'on', 'off', 'once', 'log', 'warn', 'error',
  'info', 'debug', 'format', 'parse', 'stringify', 'resolve', 'reject', 'all', 'race',
  'create', 'update', 'remove', 'start', 'stop', 'run', 'init', 'new', 'default',
  'clone', 'len', 'is_empty', 'ok', 'err', 'unwrap', 'append', 'extend', 'items',
  'copy', 'count', 'index', 'sort', 'reverse',
]);

const GENERIC_STEMS = new Set([
  'index', 'mod', 'lib', 'main', 'app', 'init', '__init__', 'utils', 'util',
  'helpers', 'helper', 'types', 'constants', 'errors', 'common', 'base', 'core',
]);

const INDEX_STEMS = new Set(['index', '__init__', 'mod']);

const NON_RUNNABLE_TEST_SUPPORT_RE = /(?:^|\/)(?:support|helpers?|fixtures?|mocks?|__mocks__|stubs?|fakes?|factories|screens?|snapshots?|__snapshots__|testdata|test_helpers?|test_support|common)\/|(?:^|\/)(?:conftest\.py|test_helper\.exs|spec_helper\.rb|setupTests?\.[a-z0-9]+|setup[-_]?tests?\.[a-z0-9]+|vitest\.setup\.[a-z0-9]+|jest\.setup\.[a-z0-9]+|mod\.rs|lib\.rs)$/i;

function isRunnableTestFile(relPath) {
  const rel = normalizeRel(relPath);
  if (!isTestFile(rel)) return false;
  if (NON_RUNNABLE_TEST_SUPPORT_RE.test(rel)) return false;
  const ext = normalizeExt(rel);
  if (ext === 'ex' || ext === 'exs') return /_test\.exs$/i.test(rel);
  if (ext === 'go') return /_test\.go$/i.test(rel);
  if (ext === 'py') return /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/i.test(rel);
  if (JS_TS_EXTS.has(ext)) {
    return /(?:\.(?:test|spec)|(?:^|\/)(?:test[-_][^/]+|[^/]+[-_]test))\.(?:m?js|cjs|jsx|m?ts|cts|tsx)$/i.test(rel);
  }
  if (ext === 'rs') {
    return /(?:^|\/)tests\/(?:[^/]+\.rs|[^/]+\/main\.rs)$/i.test(rel)
      || /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.rs$/i.test(rel);
  }
  if (ext === 'rb') return /_(?:test|spec)\.rb$/i.test(rel);
  return /(?:\.(?:test|spec)|(?:^|\/)(?:test[-_][^/]+|[^/]+[-_]test)|(?:Test|Tests|Spec))\.[a-z0-9]+$/i.test(rel);
}

const GENERIC_SQL_IDENTS = new Set([
  'id', 'name', 'type', 'status', 'data', 'value', 'state', 'key', 'code', 'text',
  'body', 'meta', 'info', 'count', 'index', 'order', 'group', 'user', 'date', 'time',
  'url', 'path', 'size', 'flag', 'mode', 'kind', 'role', 'note', 'title', 'label',
  'level', 'score', 'total', 'error', 'result', 'items', 'item', 'row', 'rows',
]);

const SQL_CONTEXT_RE = /\b(?:SELECT|INSERT|UPDATE|DELETE|FROM|JOIN|WHERE|SET|GROUP\s+BY|ORDER\s+BY|RETURNING|INTO|VALUES|HAVING|ALTER\s+TABLE|CREATE\s+TABLE|DROP\s+TABLE)\b/i;

const normalizeRel = value => String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '');

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeExt(ext) {
  const raw = String(ext ?? '').trim().toLowerCase();
  if (!raw) return '';
  const dot = raw.lastIndexOf('.');
  return dot >= 0 ? raw.slice(dot + 1) : raw;
}

function languageFamily(fileOrExt) {
  const ext = normalizeExt(fileOrExt);
  if (JS_TS_EXTS.has(ext) || ext === 'vue' || ext === 'svelte') return 'js';
  if (ext === 'py') return 'py';
  if (ext === 'go') return 'go';
  if (ext === 'rs') return 'rs';
  if (ext === 'ex' || ext === 'exs' || ext === 'heex') return 'ex';
  if (ext === 'sql') return 'sql';
  return ext || 'other';
}

function hasIgnoredSegment(relPath) {
  return normalizeRel(relPath).split('/').some(seg => IGNORED_DIRS.has(seg));
}

function isProductionCodeFile(relPath) {
  const rel = normalizeRel(relPath);
  if (!rel || hasIgnoredSegment(rel)) return false;
  if (TEST_FILE_RE.test(rel) || DOC_FILE_RE.test(rel) || EXAMPLE_FILE_RE.test(rel)) return false;
  if (MIGRATION_FILE_RE.test(rel) || DEPLOY_FILE_RE.test(rel) || DEP_FILE_RE.test(rel) || CONFIG_FILE_RE.test(rel)) return false;
  return PRODUCTION_CODE_EXTS.has(normalizeExt(rel));
}

function isSupportedSymbolFile(relPath) {
  if (!isProductionCodeFile(relPath)) return false;
  const ext = normalizeExt(relPath);
  return JS_TS_EXTS.has(ext) || ext === 'py' || ext === 'go' || ext === 'rs' || ext === 'ex';
}

function isCallerCandidateFile(relPath) {
  const rel = normalizeRel(relPath);
  if (!rel || hasIgnoredSegment(rel)) return false;
  if (DOC_FILE_RE.test(rel) || EXAMPLE_FILE_RE.test(rel)) return false;
  if (DEP_FILE_RE.test(rel) || DEPLOY_FILE_RE.test(rel) || CONFIG_FILE_RE.test(rel)) return false;
  return SCAN_CODE_EXTS.has(normalizeExt(rel));
}

function isAppCodeFileForSchema(relPath) {
  const rel = normalizeRel(relPath);
  if (!rel || hasIgnoredSegment(rel)) return false;
  if (MIGRATION_FILE_RE.test(rel) || DOC_FILE_RE.test(rel) || EXAMPLE_FILE_RE.test(rel) || TEST_FILE_RE.test(rel)) return false;
  if (DEP_FILE_RE.test(rel) || DEPLOY_FILE_RE.test(rel)) return false;
  const ext = normalizeExt(rel);
  if (ext === 'prisma' || ext === 'graphql' || ext === 'gql') return true;
  if (CONFIG_FILE_RE.test(rel)) return false;
  return SCAN_CODE_EXTS.has(ext);
}

function isTestFile(relPath) {
  const rel = normalizeRel(relPath);
  if (!rel || hasIgnoredSegment(rel)) return false;
  if (DOC_FILE_RE.test(rel) || EXAMPLE_FILE_RE.test(rel)) return false;
  return TEST_FILE_RE.test(rel);
}

function safeGit(repoDir, args, { allowFail = false, input = undefined, encoding = 'utf8' } = {}) {
  const res = spawnSync('git', ['-C', repoDir, ...args], {
    encoding,
    input,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 20_000,
    windowsHide: true,
  });
  if (res.error) {
    if (allowFail) return null;
    throw new Error(`git ${args.join(' ')} failed: ${res.error.message}`);
  }
  if (res.status !== 0) {
    if (allowFail) return null;
    const errText = Buffer.isBuffer(res.stderr)
      ? res.stderr.toString('utf8')
      : String(res.stderr || res.stdout || '');
    throw new Error(`git ${args.join(' ')} failed: ${errText.trim()}`);
  }
  return res.stdout;
}

function readTextSafe(filePath, maxBytes = 512 * 1024) {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buf = readFileSync(filePath);
    if (buf.includes(0)) return null;
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

function readGitFiles(repoDir, ref, paths, maxBytes = 512 * 1024) {
  const result = new Map();
  if (!ref || !paths.length) return result;

  const uniquePaths = [...new Set(paths.map(normalizeRel).filter(Boolean))];
  const CHUNK_SIZE = 200;

  for (let start = 0; start < uniquePaths.length; start += CHUNK_SIZE) {
    const chunk = uniquePaths.slice(start, start + CHUNK_SIZE);
    const stdinText = `${chunk.map(p => `${ref}:${p}`).join('\n')}\n`;
    const buf = safeGit(repoDir, ['cat-file', '--batch'], {
      allowFail: true,
      input: stdinText,
      encoding: null,
    });
    if (!Buffer.isBuffer(buf)) continue;

    let offset = 0;
    for (const relPath of chunk) {
      if (offset >= buf.length) break;
      const nl = buf.indexOf(0x0a, offset);
      if (nl === -1) break;
      const header = buf.subarray(offset, nl).toString('utf8').replace(/\r$/, '');
      offset = nl + 1;

      if (header.endsWith(' missing') || header.endsWith(' ambiguous')) {
        result.set(relPath, null);
        continue;
      }

      const parts = header.split(' ');
      const type = parts[1];
      const size = Number.parseInt(parts[2], 10);
      if (!Number.isFinite(size) || size < 0 || offset + size > buf.length) break;

      const contentBuf = buf.subarray(offset, offset + size);
      offset += size;
      if (offset < buf.length && buf[offset] === 0x0a) offset += 1;

      if (type !== 'blob' || size > maxBytes || contentBuf.includes(0)) {
        result.set(relPath, null);
      } else {
        result.set(relPath, contentBuf.toString('utf8'));
      }
    }
  }

  return result;
}

function parseNameStatusZ(raw) {
  const files = [];
  if (!raw) return files;
  const tokens = raw.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const statusTok = tokens[i++];
    if (!statusTok) continue;
    const code = statusTok[0];
    if (code === 'R' || code === 'C') {
      const oldPath = normalizeRel(tokens[i++]);
      const newPath = normalizeRel(tokens[i++]);
      if (code === 'R' && oldPath) files.push({ status: 'D', path: oldPath });
      if (newPath) files.push({ status: 'A', path: newPath });
    } else {
      const filePath = normalizeRel(tokens[i++]);
      if (filePath) files.push({ status: code, path: filePath });
    }
  }
  return files;
}

function parseNullList(raw) {
  if (!raw) return [];
  return raw.split('\0').map(normalizeRel).filter(Boolean);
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
      if (base.trim() !== head) {
        return { mode: 'range', base: candidate, baseSha: base.trim(), head: 'HEAD', headSha: head };
      }
    }
  }

  const hasParent = safeGit(repoDir, ['rev-parse', '--verify', 'HEAD~1'], { allowFail: true });
  if (hasParent) {
    const head = (safeGit(repoDir, ['rev-parse', 'HEAD'], { allowFail: true }) || '').trim();
    return { mode: 'range', base: 'HEAD~1', baseSha: hasParent.trim(), head: 'HEAD', headSha: head };
  }

  return { mode: 'working-tree', base: 'HEAD', head: 'working-tree' };
}

function resolveRangeAndRepoState(root, { base = null, head = 'HEAD', workingTree = false } = {}) {
  safeGit(root, ['rev-parse', '--git-dir']);

  let rangeMode;
  let resolvedBase = base;
  let resolvedHead = head;
  let baseSha = null;
  let headSha = null;

  if (workingTree) {
    rangeMode = 'working-tree';
    resolvedBase = base || 'HEAD';
    resolvedHead = 'working-tree';
    if (base) {
      baseSha = safeGit(root, ['rev-parse', '--verify', resolvedBase]).trim();
    } else {
      baseSha = (safeGit(root, ['rev-parse', '--verify', resolvedBase], { allowFail: true }) || '').trim() || null;
    }
  } else if (base !== null && base !== undefined) {
    rangeMode = 'range';
    resolvedBase = base;
    resolvedHead = head || 'HEAD';
    const verifiedBase = safeGit(root, ['rev-parse', '--verify', resolvedBase]).trim();
    headSha = safeGit(root, ['rev-parse', '--verify', resolvedHead]).trim();
    const mergeBase = (safeGit(root, ['merge-base', verifiedBase, headSha], { allowFail: true }) || '').trim();
    baseSha = mergeBase && mergeBase !== headSha ? mergeBase : verifiedBase;
  } else if (head && head !== 'HEAD') {
    rangeMode = 'range';
    resolvedHead = head;
    headSha = safeGit(root, ['rev-parse', '--verify', resolvedHead]).trim();
    resolvedBase = `${resolvedHead}~1`;
    baseSha = (safeGit(root, ['rev-parse', '--verify', resolvedBase], { allowFail: true }) || '').trim() || null;
  } else {
    const inferred = inferDefaultRange(root);
    rangeMode = inferred.mode;
    resolvedBase = inferred.base;
    resolvedHead = inferred.head;
    baseSha = inferred.baseSha ?? ((safeGit(root, ['rev-parse', '--verify', resolvedBase], { allowFail: true }) || '').trim() || null);
    headSha = inferred.headSha ?? (rangeMode === 'working-tree'
      ? null
      : ((safeGit(root, ['rev-parse', '--verify', 'HEAD'], { allowFail: true }) || '').trim() || null));
  }

  let changedFiles = [];
  let liveFiles = [];

  if (rangeMode === 'working-tree') {
    if (baseSha) {
      changedFiles = parseNameStatusZ(
        safeGit(root, ['diff', '--name-status', '--no-renames', '-z', baseSha], { allowFail: true }) || '',
      );
    }
    const untracked = parseNullList(
      safeGit(root, ['ls-files', '--others', '--exclude-standard', '-z'], { allowFail: true }) || '',
    );
    const seenChanged = new Set(changedFiles.map(f => f.path));
    for (const file of untracked) {
      if (!seenChanged.has(file)) {
        changedFiles.push({ status: 'A', path: file });
        seenChanged.add(file);
      }
    }

    const tracked = parseNullList(safeGit(root, ['ls-files', '-z'], { allowFail: true }) || '');
    const liveSet = new Set();
    for (const file of [...tracked, ...untracked]) {
      if (!hasIgnoredSegment(file) && existsSync(join(root, file))) {
        liveSet.add(file);
      }
    }
    liveFiles = [...liveSet].sort();
  } else {
    if (baseSha && headSha) {
      changedFiles = parseNameStatusZ(
        safeGit(root, ['diff', '--name-status', '--no-renames', '-z', baseSha, headSha]),
      );
    } else if (headSha && !baseSha) {
      const treeFiles = parseNullList(safeGit(root, ['ls-tree', '-r', '--name-only', '-z', headSha]));
      changedFiles = treeFiles.map(path => ({ status: 'A', path }));
    }
    if (headSha) {
      liveFiles = parseNullList(safeGit(root, ['ls-tree', '-r', '--name-only', '-z', headSha]))
        .filter(f => !hasIgnoredSegment(f))
        .sort();
    }
  }

  return {
    range: {
      mode: rangeMode,
      base: baseSha || resolvedBase,
      head: rangeMode === 'working-tree' ? 'working-tree' : (headSha || resolvedHead),
      baseRef: resolvedBase,
      headRef: rangeMode === 'working-tree' ? 'working-tree' : resolvedHead,
    },
    baseSha,
    headSha,
    changedFiles,
    liveFiles,
  };
}

/**
 * Mask comments (and optionally string literal interiors) with spaces while preserving
 * exact character offsets and newlines so line numbers and index slices align 1:1 with source.
 */
function maskSource(source, family, { maskStrings = false } = {}) {
  const text = String(source ?? '');
  const out = [];
  const n = text.length;
  let i = 0;

  const pushSpace = ch => {
    out.push(ch === '\n' ? '\n' : ' ');
  };

  const isHashLang = family === 'py' || family === 'ex';
  const isSql = family === 'sql';
  const isRust = family === 'rs';
  const isJs = family === 'js';

  const tplBraceStack = [];

  while (i < n) {
    const ch = text[i];
    const next = i + 1 < n ? text[i + 1] : '';

    // Close JS template interpolation `${...}` and resume template string
    if (isJs && tplBraceStack.length > 0) {
      if (ch === '{') {
        tplBraceStack[tplBraceStack.length - 1] += 1;
        out.push(ch);
        i += 1;
        continue;
      }
      if (ch === '}') {
        if (tplBraceStack[tplBraceStack.length - 1] === 0) {
          tplBraceStack.pop();
          out.push(ch);
          i += 1;
          while (i < n) {
            const tc = text[i];
            if (tc === '\\' && i + 1 < n) {
              if (maskStrings) {
                pushSpace(tc);
                pushSpace(text[i + 1]);
              } else {
                out.push(tc, text[i + 1]);
              }
              i += 2;
              continue;
            }
            if (tc === '$' && i + 1 < n && text[i + 1] === '{') {
              tplBraceStack.push(0);
              out.push('$', '{');
              i += 2;
              break;
            }
            if (tc === '`') {
              out.push(tc);
              i += 1;
              break;
            }
            if (maskStrings) pushSpace(tc);
            else out.push(tc);
            i += 1;
          }
          continue;
        }
        tplBraceStack[tplBraceStack.length - 1] -= 1;
        out.push(ch);
        i += 1;
        continue;
      }
    }

    // Line comments
    if (isHashLang && ch === '#') {
      while (i < n && text[i] !== '\n') {
        pushSpace(text[i]);
        i += 1;
      }
      continue;
    }

    if (isSql && ch === '-' && next === '-') {
      while (i < n && text[i] !== '\n') {
        pushSpace(text[i]);
        i += 1;
      }
      continue;
    }

    if (!isHashLang && !isSql && ch === '/' && next === '/' && (i === 0 || text[i - 1] !== '\\')) {
      while (i < n && text[i] !== '\n') {
        pushSpace(text[i]);
        i += 1;
      }
      continue;
    }

    // JS regex literal `/pattern/flags` (cannot span raw newlines)
    if (isJs && ch === '/' && next !== '/' && next !== '*') {
      let prevIdx = out.length - 1;
      while (prevIdx >= 0 && (out[prevIdx] === ' ' || out[prevIdx] === '\t')) prevIdx -= 1;
      const prevChar = prevIdx >= 0 ? out[prevIdx] : '';
      let isRegexStart = prevIdx < 0 || '([{,;:=!?&|^~+-*%<>\n'.includes(prevChar);
      if (!isRegexStart && /[A-Za-z0-9_$]/.test(prevChar)) {
        let wordEnd = prevIdx;
        let wordStart = prevIdx;
        while (wordStart > 0 && /[A-Za-z0-9_$]/.test(out[wordStart - 1])) wordStart -= 1;
        const prevWord = out.slice(wordStart, wordEnd + 1).join('');
        isRegexStart = /^(?:return|throw|case|in|of|typeof|void|delete|await|yield|else|do|new)$/.test(prevWord);
      }
      if (isRegexStart) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n && text[j] !== '\n') {
          if (text[j] === '\\' && j + 1 < n && text[j + 1] !== '\n') {
            j += 2;
            continue;
          }
          if (text[j] === '[') inClass = true;
          else if (text[j] === ']' && inClass) inClass = false;
          else if (text[j] === '/' && !inClass) {
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed) {
          out.push('/');
          for (let k = i + 1; k < j; k += 1) {
            if (maskStrings) pushSpace(text[k]);
            else out.push(text[k]);
          }
          out.push('/');
          i = j + 1;
          while (i < n && /[a-z]/i.test(text[i])) {
            out.push(text[i]);
            i += 1;
          }
          continue;
        }
      }
    }

    // Block comments /* ... */
    if (!isHashLang && ch === '/' && next === '*' && (i === 0 || text[i - 1] !== '\\')) {
      pushSpace(ch);
      pushSpace(next);
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (isRust && text[i] === '/' && i + 1 < n && text[i + 1] === '*') {
          depth += 1;
          pushSpace(text[i]);
          pushSpace(text[i + 1]);
          i += 2;
        } else if (text[i] === '*' && i + 1 < n && text[i + 1] === '/') {
          depth -= 1;
          pushSpace(text[i]);
          pushSpace(text[i + 1]);
          i += 2;
        } else {
          pushSpace(text[i]);
          i += 1;
        }
      }
      continue;
    }

    // Triple-quoted strings in Python / Elixir
    if (isHashLang && (ch === '"' || ch === "'") && text[i + 1] === ch && text[i + 2] === ch) {
      const q = ch;
      out.push(q, q, q);
      i += 3;
      while (i < n) {
        if (text[i] === '\\' && i + 1 < n) {
          if (maskStrings) {
            pushSpace(text[i]);
            pushSpace(text[i + 1]);
          } else {
            out.push(text[i], text[i + 1]);
          }
          i += 2;
          continue;
        }
        if (text[i] === q && text[i + 1] === q && text[i + 2] === q) {
          out.push(q, q, q);
          i += 3;
          break;
        }
        if (maskStrings) pushSpace(text[i]);
        else out.push(text[i]);
        i += 1;
      }
      continue;
    }

    // JS template literal `...`
    if (isJs && ch === '`') {
      out.push(ch);
      i += 1;
      while (i < n) {
        const tc = text[i];
        if (tc === '\\' && i + 1 < n) {
          if (maskStrings) {
            pushSpace(tc);
            pushSpace(text[i + 1]);
          } else {
            out.push(tc, text[i + 1]);
          }
          i += 2;
          continue;
        }
        if (tc === '$' && i + 1 < n && text[i + 1] === '{') {
          tplBraceStack.push(0);
          out.push('$', '{');
          i += 2;
          break;
        }
        if (tc === '`') {
          out.push(tc);
          i += 1;
          break;
        }
        if (maskStrings) pushSpace(tc);
        else out.push(tc);
        i += 1;
      }
      continue;
    }

    // Go raw strings `...`
    if (family === 'go' && ch === '`') {
      out.push(ch);
      i += 1;
      while (i < n) {
        if (text[i] === '`') {
          out.push('`');
          i += 1;
          break;
        }
        if (maskStrings) pushSpace(text[i]);
        else out.push(text[i]);
        i += 1;
      }
      continue;
    }

    // Rust single-quote lifetimes ('a, 'static) vs char literals ('x', '\n')
    if (isRust && ch === "'") {
      const charMatch = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\\n])'/.exec(text.slice(i, i + 16));
      if (charMatch) {
        const lit = charMatch[0];
        if (maskStrings) {
          out.push("'");
          for (let k = 1; k < lit.length - 1; k += 1) pushSpace(lit[k]);
          out.push("'");
        } else {
          out.push(lit);
        }
        i += lit.length;
      } else {
        out.push(ch);
        i += 1;
      }
      continue;
    }

    // SQL single-quoted string literals ('...' with '' escape); double quotes are identifiers in SQL!
    if (isSql) {
      if (ch === "'") {
        out.push(ch);
        i += 1;
        while (i < n) {
          if (text[i] === "'" && text[i + 1] === "'") {
            if (maskStrings) {
              pushSpace("'");
              pushSpace("'");
            } else {
              out.push("'", "'");
            }
            i += 2;
            continue;
          }
          if (text[i] === "'") {
            out.push("'");
            i += 1;
            break;
          }
          if (maskStrings) pushSpace(text[i]);
          else out.push(text[i]);
          i += 1;
        }
        continue;
      }
      out.push(ch);
      i += 1;
      continue;
    }

    // Regular single or double quoted strings in non-SQL languages
    if (ch === '"' || ch === "'") {
      const q = ch;
      out.push(q);
      i += 1;
      while (i < n) {
        if (text[i] === '\\' && i + 1 < n) {
          if (maskStrings) {
            pushSpace(text[i]);
            pushSpace(text[i + 1]);
          } else {
            out.push(text[i], text[i + 1]);
          }
          i += 2;
          continue;
        }
        if (text[i] === q) {
          out.push(q);
          i += 1;
          break;
        }
        if (text[i] === '\n') {
          out.push('\n');
          i += 1;
          break;
        }
        if (maskStrings) pushSpace(text[i]);
        else out.push(text[i]);
        i += 1;
      }
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join('');
}

function lineNumberAt(text, index) {
  let line = 1;
  const limit = Math.min(index, text.length);
  for (let i = 0; i < limit; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function skipWs(text, index) {
  let i = index;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  return i;
}

function readBalanced(text, openIndex, openChar, closeChar, { respectQuotes = false } = {}) {
  if (openIndex < 0 || openIndex >= text.length || text[openIndex] !== openChar) return null;
  let depth = 0;
  let i = openIndex;
  const n = text.length;

  while (i < n) {
    const ch = text[i];
    if (respectQuotes && (ch === '"' || ch === "'" || ch === '`')) {
      const q = ch;
      i += 1;
      while (i < n) {
        if (text[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        if (text[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (openChar === '<' && ch === '=' && text[i + 1] === '>') {
      i += 2;
      continue;
    }
    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return { start: openIndex, end: i, inner: text.slice(openIndex + 1, i) };
      }
    }
    i += 1;
  }
  return null;
}

function findClassBodyBrace(codeOnly, startIdx) {
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  for (let i = startIdx; i < codeOnly.length; i += 1) {
    const ch = codeOnly[i];
    const next = i + 1 < codeOnly.length ? codeOnly[i + 1] : '';
    if (ch === '=' && next === '>') {
      i += 1;
      continue;
    }
    if (ch === '<') angle += 1;
    else if (ch === '>' && angle > 0) angle -= 1;
    else if (ch === '(') paren += 1;
    else if (ch === ')' && paren > 0) paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']' && bracket > 0) bracket -= 1;
    else if (ch === ';' && angle === 0 && paren === 0 && bracket === 0) return -1;
    else if (ch === '{' && angle === 0 && paren === 0 && bracket === 0) return i;
  }
  return -1;
}

function splitTopLevelParams(paramsText, { trackAngles = true, isRust = false } = {}) {
  const trimmed = String(paramsText ?? '').trim();
  if (!trimmed) return [];

  const parts = [];
  let current = '';
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  let i = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i];
    const next = i + 1 < trimmed.length ? trimmed[i + 1] : '';

    if (isRust && ch === "'") {
      const charMatch = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\\n])'/.exec(trimmed.slice(i, i + 16));
      if (charMatch) {
        current += charMatch[0];
        i += charMatch[0].length;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      current += ch;
      i += 1;
      while (i < trimmed.length) {
        current += trimmed[i];
        if (trimmed[i] === '\\' && i + 1 < trimmed.length) {
          current += trimmed[i + 1];
          i += 2;
          continue;
        }
        if (trimmed[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (trackAngles && ((ch === '=' && next === '>') || (ch === '-' && next === '>') || (ch === '<' && (next === '=' || next === '-' || next === '<')) || (ch === '>' && (next === '=' || next === '>')))) {
      current += ch + next;
      i += 2;
      continue;
    }

    if (ch === '(') paren += 1;
    else if (ch === ')' && paren > 0) paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']' && bracket > 0) bracket -= 1;
    else if (ch === '{') brace += 1;
    else if (ch === '}' && brace > 0) brace -= 1;
    else if (trackAngles && ch === '<' && paren === 0 && bracket === 0 && brace === 0) {
      const prev = i > 0 ? trimmed[i - 1] : '';
      if (/[A-Za-z0-9_$:]/.test(prev)) angle += 1;
    } else if (trackAngles && ch === '>' && angle > 0) {
      angle -= 1;
    }

    if (ch === ',' && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
      const item = current.trim();
      if (item) parts.push(item);
      current = '';
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  if (trackAngles && angle > 0) {
    return splitTopLevelParams(paramsText, { trackAngles: false, isRust });
  }

  const tail = current.trim();
  if (tail) parts.push(tail);
  return parts;
}

function normalizeParamToken(token) {
  return token
    .replace(/\s+/g, ' ')
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s*\)\s*/g, ')')
    .replace(/\s*\[\s*/g, '[')
    .replace(/\s*\]\s*/g, ']')
    .replace(/\s*\{\s*/g, '{ ')
    .replace(/\s*\}\s*/g, ' }')
    .replace(/\{\s+\}/g, '{}')
    .replace(/\s*,\s*/g, ', ')
    .replace(/(?<!:)\s*:(?!:)\s*/g, ': ')
    .replace(/\s*=>\s*/g, ' => ')
    .replace(/(?<![!<>=])\s*=\s*(?![=>])/g, ' = ')
    .replace(/,\s*([}\]])/g, ' $1')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseParams(paramsText, { dropLeadingSelf = false, dropPythonSelf = false, isRust = false } = {}) {
  let params = splitTopLevelParams(paramsText, { isRust }).map(normalizeParamToken).filter(Boolean);
  if (dropLeadingSelf && params.length > 0 && /^(?:&(?:'\w+\s+)?(?:mut\s+)?|mut\s+)?self\b/.test(params[0])) {
    params = params.slice(1);
  }
  if (dropPythonSelf && params.length > 0 && /^(?:self|cls)\b/.test(params[0])) {
    params = params.slice(1);
  }
  const arityParams = params.filter(p => p !== '/' && p !== '*');
  return {
    params,
    arity: arityParams.length,
    normalized: `(${params.join(', ')})`,
  };
}

function computeBraceDepthMap(codeOnly) {
  const depths = new Int32Array(codeOnly.length);
  let depth = 0;
  for (let i = 0; i < codeOnly.length; i += 1) {
    depths[i] = depth;
    const ch = codeOnly[i];
    if (ch === '{') depth += 1;
    else if (ch === '}' && depth > 0) depth -= 1;
  }
  return depths;
}

function extractClassConstructor(codeBody, commentBody) {
  let depth = 0;
  for (let i = 0; i < codeBody.length; i += 1) {
    const ch = codeBody[i];
    if (ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === '}') {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (depth !== 0) continue;
    if (codeBody.startsWith('constructor', i)) {
      const prev = i > 0 ? codeBody[i - 1] : '';
      const afterWord = codeBody[i + 'constructor'.length] || '';
      if (!/[A-Za-z0-9_$]/.test(prev) && !/[A-Za-z0-9_$]/.test(afterWord)) {
        const parenIdx = skipWs(codeBody, i + 'constructor'.length);
        if (codeBody[parenIdx] === '(') {
          const bal = readBalanced(codeBody, parenIdx, '(', ')');
          if (bal) return parseParams(commentBody.slice(bal.start + 1, bal.end));
        }
      }
    }
  }
  return null;
}

function findTopLevelEquals(codeOnly, startIdx) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  for (let i = startIdx; i < codeOnly.length; i += 1) {
    const ch = codeOnly[i];
    const next = i + 1 < codeOnly.length ? codeOnly[i + 1] : '';
    if (ch === '=' && next === '>') {
      i += 1;
      continue;
    }
    if (ch === '(') paren += 1;
    else if (ch === ')' && paren > 0) paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']' && bracket > 0) bracket -= 1;
    else if (ch === '{') brace += 1;
    else if (ch === '}' && brace > 0) brace -= 1;
    else if (ch === '<') angle += 1;
    else if (ch === '>' && angle > 0) angle -= 1;
    else if (ch === ';' && paren === 0 && bracket === 0 && brace === 0) return -1;
    else if (ch === '=' && paren === 0 && bracket === 0 && brace === 0 && angle === 0 && next !== '=') {
      return i;
    }
  }
  return -1;
}

function hasArrowAfterParams(codeOnly, afterCloseParenIdx) {
  let i = skipWs(codeOnly, afterCloseParenIdx);
  if (codeOnly.startsWith('=>', i)) return true;
  if (codeOnly[i] !== ':') return false;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  i += 1;
  while (i < codeOnly.length) {
    const ch = codeOnly[i];
    const next = i + 1 < codeOnly.length ? codeOnly[i + 1] : '';
    if (ch === '=' && next === '>' && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
      return true;
    }
    if (ch === '(') paren += 1;
    else if (ch === ')' && paren > 0) paren -= 1;
    else if (ch === '[') bracket += 1;
    else if (ch === ']' && bracket > 0) bracket -= 1;
    else if (ch === '{') brace += 1;
    else if (ch === '}' && brace > 0) brace -= 1;
    else if (ch === '<') angle += 1;
    else if (ch === '>' && angle > 0) angle -= 1;
    else if ((ch === ';' || (ch === '=' && next !== '>')) && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
      return false;
    }
    i += 1;
  }
  return false;
}

function parseJsFunctionAfterEquals(codeOnly, commentOnly, eqIdx) {
  let idx = skipWs(codeOnly, eqIdx + 1);
  let isAsync = false;
  if (/^async\b/.test(codeOnly.slice(idx))) {
    const afterAsync = skipWs(codeOnly, idx + 5);
    if (
      codeOnly[afterAsync] === '('
      || codeOnly[afterAsync] === '<'
      || /^function\b/.test(codeOnly.slice(afterAsync))
      || /^[A-Za-z_$]\w*\s*=>/.test(codeOnly.slice(afterAsync))
    ) {
      isAsync = true;
      idx = afterAsync;
    }
  }

  // `= [async] function [*]? [name] [<T>] (params)`
  const fnKw = /^function\b\s*\*?\s*(?:[A-Za-z_$]\w*)?/.exec(codeOnly.slice(idx));
  if (fnKw) {
    let pIdx = skipWs(codeOnly, idx + fnKw[0].length);
    if (codeOnly[pIdx] === '<') {
      const gen = readBalanced(codeOnly, pIdx, '<', '>');
      if (gen) pIdx = skipWs(codeOnly, gen.end + 1);
    }
    if (codeOnly[pIdx] === '(') {
      const bal = readBalanced(codeOnly, pIdx, '(', ')');
      if (bal) {
        const parsed = parseParams(commentOnly.slice(bal.start + 1, bal.end));
        return {
          kind: 'function',
          signature: `${isAsync ? 'async ' : ''}${parsed.normalized}`,
          params: parsed.params,
          arity: parsed.arity,
        };
      }
    }
    return null;
  }

  // `= [async] [<T>] (params) [: Ret] =>`
  let pIdx = idx;
  if (codeOnly[pIdx] === '<') {
    const gen = readBalanced(codeOnly, pIdx, '<', '>');
    if (gen) pIdx = skipWs(codeOnly, gen.end + 1);
  }
  if (codeOnly[pIdx] === '(') {
    const bal = readBalanced(codeOnly, pIdx, '(', ')');
    if (bal && hasArrowAfterParams(codeOnly, bal.end + 1)) {
      const parsed = parseParams(commentOnly.slice(bal.start + 1, bal.end));
      return {
        kind: 'function',
        signature: `${isAsync ? 'async ' : ''}${parsed.normalized}`,
        params: parsed.params,
        arity: parsed.arity,
      };
    }
    return null;
  }

  // `= [async] param =>`
  const singleParam = /^([A-Za-z_$]\w*)\s*=>/.exec(codeOnly.slice(idx));
  if (singleParam) {
    const parsed = parseParams(singleParam[1]);
    return {
      kind: 'function',
      signature: `${isAsync ? 'async ' : ''}${parsed.normalized}`,
      params: parsed.params,
      arity: parsed.arity,
    };
  }

  return null;
}

function extractJsTsSymbols(source) {
  const commentOnly = maskSource(source, 'js', { maskStrings: false });
  const codeOnly = maskSource(source, 'js', { maskStrings: true });
  const depths = computeBraceDepthMap(codeOnly);
  const byName = new Map();
  const localDecls = new Map();

  // 1. Collect top-level local declarations to resolve `export { name }` and `export default name`
  const localFnRe = /(?:^|[;\n])\s*(async\s+)?function\s*\*?\s*([A-Za-z_$]\w*)/g;
  for (const m of codeOnly.matchAll(localFnRe)) {
    const matchStart = m.index + m[0].search(/\S/);
    if (depths[matchStart] !== 0) continue;
    const prefixBefore = codeOnly.slice(Math.max(0, matchStart - 24), matchStart);
    if (/\bexport\s+(?:default\s+)?$/.test(prefixBefore)) continue;
    const isAsync = Boolean(m[1]);
    const name = m[2];
    let pIdx = skipWs(codeOnly, m.index + m[0].length);
    if (codeOnly[pIdx] === '<') {
      const gen = readBalanced(codeOnly, pIdx, '<', '>');
      if (gen) pIdx = skipWs(codeOnly, gen.end + 1);
    }
    if (codeOnly[pIdx] !== '(') continue;
    const bal = readBalanced(codeOnly, pIdx, '(', ')');
    if (!bal) continue;
    const parsed = parseParams(commentOnly.slice(bal.start + 1, bal.end));
    localDecls.set(name, {
      name,
      kind: 'function',
      signature: `${isAsync ? 'async ' : ''}${parsed.normalized}`,
      params: parsed.params,
      arity: parsed.arity,
      line: lineNumberAt(codeOnly, matchStart),
    });
  }

  const localVarRe = /(?:^|[;\n])\s*(?:const|let|var)\s+([A-Za-z_$]\w*)/g;
  for (const m of codeOnly.matchAll(localVarRe)) {
    const matchStart = m.index + m[0].search(/\S/);
    if (depths[matchStart] !== 0) continue;
    const prefixBefore = codeOnly.slice(Math.max(0, matchStart - 16), matchStart);
    if (/\bexport\s+$/.test(prefixBefore)) continue;
    const eqIdx = findTopLevelEquals(codeOnly, m.index + m[0].length);
    if (eqIdx === -1) continue;
    const fnInfo = parseJsFunctionAfterEquals(codeOnly, commentOnly, eqIdx);
    if (!fnInfo) continue;
    localDecls.set(m[1], {
      name: m[1],
      ...fnInfo,
      line: lineNumberAt(codeOnly, matchStart),
    });
  }

  const localClassRe = /(?:^|[;\n])\s*(?:abstract\s+)?class\s+([A-Za-z_$]\w*)/g;
  for (const m of codeOnly.matchAll(localClassRe)) {
    const matchStart = m.index + m[0].search(/\S/);
    if (depths[matchStart] !== 0) continue;
    const prefixBefore = codeOnly.slice(Math.max(0, matchStart - 24), matchStart);
    if (/\bexport\s+(?:default\s+)?$/.test(prefixBefore)) continue;
    const braceIdx = findClassBodyBrace(codeOnly, m.index + m[0].length);
    let ctor = null;
    if (braceIdx !== -1) {
      const bal = readBalanced(codeOnly, braceIdx, '{', '}');
      if (bal) ctor = extractClassConstructor(bal.inner, commentOnly.slice(bal.start + 1, bal.end));
    }
    const name = m[1];
    localDecls.set(name, {
      name,
      kind: 'class',
      signature: ctor ? `class ${name}${ctor.normalized}` : `class ${name}`,
      params: ctor ? ctor.params : [],
      arity: ctor ? ctor.arity : null,
      line: lineNumberAt(codeOnly, matchStart),
    });
  }

  // 2. Direct `export [default] [async] function [*]? [name] [<T>] (params)`
  const exportFnRe = /(?:^|[;\n])\s*export\s+(?:default\s+)?(?:declare\s+)?(async\s+)?function\s*\*?\s*([A-Za-z_$]\w*)?/g;
  for (const m of codeOnly.matchAll(exportFnRe)) {
    const matchStart = m.index + m[0].search(/\S/);
    if (depths[matchStart] !== 0) continue;
    const isAsync = Boolean(m[1]);
    const name = m[2] || 'default';
    let pIdx = skipWs(codeOnly, m.index + m[0].length);
    if (codeOnly[pIdx] === '<') {
      const gen = readBalanced(codeOnly, pIdx, '<', '>');
      if (gen) pIdx = skipWs(codeOnly, gen.end + 1);
    }
    if (codeOnly[pIdx] !== '(') continue;
    const bal = readBalanced(codeOnly, pIdx, '(', ')');
    if (!bal) continue;
    const parsed = parseParams(commentOnly.slice(bal.start + 1, bal.end));
    byName.set(name, {
      name,
      kind: 'function',
      signature: `${isAsync ? 'async ' : ''}${parsed.normalized}`,
      params: parsed.params,
      arity: parsed.arity,
      line: lineNumberAt(codeOnly, matchStart),
    });
  }

  // 3. Direct `export const|let|var name [: Type] = [async] (params) =>` or `= [async] function(params)`
  const exportVarRe = /(?:^|[;\n])\s*export\s+(?:const|let|var)\s+([A-Za-z_$]\w*)/g;
  for (const m of codeOnly.matchAll(exportVarRe)) {
    const matchStart = m.index + m[0].search(/\S/);
    if (depths[matchStart] !== 0) continue;
    const eqIdx = findTopLevelEquals(codeOnly, m.index + m[0].length);
    if (eqIdx === -1) continue;
    const fnInfo = parseJsFunctionAfterEquals(codeOnly, commentOnly, eqIdx);
    if (!fnInfo) continue;
    byName.set(m[1], {
      name: m[1],
      ...fnInfo,
      line: lineNumberAt(codeOnly, matchStart),
    });
  }

  // 4. Direct `export [default] [abstract] class Name`
  const exportClassRe = /(?:^|[;\n])\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$]\w*)/g;
  for (const m of codeOnly.matchAll(exportClassRe)) {
    const matchStart = m.index + m[0].search(/\S/);
    if (depths[matchStart] !== 0) continue;
    const name = m[1];
    const braceIdx = findClassBodyBrace(codeOnly, m.index + m[0].length);
    let ctor = null;
    if (braceIdx !== -1) {
      const bal = readBalanced(codeOnly, braceIdx, '{', '}');
      if (bal) ctor = extractClassConstructor(bal.inner, commentOnly.slice(bal.start + 1, bal.end));
    }
    byName.set(name, {
      name,
      kind: 'class',
      signature: ctor ? `class ${name}${ctor.normalized}` : `class ${name}`,
      params: ctor ? ctor.params : [],
      arity: ctor ? ctor.arity : null,
      line: lineNumberAt(codeOnly, matchStart),
    });
  }

  // 5. Named export list `export { localName, foo as bar }` (excluding re-exports `from '...'`)
  const exportListRe = /(?:^|[;\n])\s*export\s*\{([^}]+)\}(?!\s*from\b)/g;
  for (const m of codeOnly.matchAll(exportListRe)) {
    const matchStart = m.index + m[0].search(/\S/);
    if (depths[matchStart] !== 0) continue;
    for (const part of m[1].split(',')) {
      const spec = part.trim();
      if (!spec || spec.startsWith('type ')) continue;
      const asMatch = /^([A-Za-z_$]\w*)(?:\s+as\s+([A-Za-z_$]\w*))?$/.exec(spec);
      if (!asMatch) continue;
      const localName = asMatch[1];
      const exportName = asMatch[2] || localName;
      const decl = localDecls.get(localName);
      if (decl && !byName.has(exportName)) {
        byName.set(exportName, {
          ...decl,
          name: exportName,
          signature: decl.kind === 'class' && exportName !== localName
            ? decl.signature.replace(`class ${localName}`, `class ${exportName}`)
            : decl.signature,
        });
      }
    }
  }

  // 6. `export default existingName;`
  const exportDefaultIdRe = /(?:^|[;\n])\s*export\s+default\s+([A-Za-z_$]\w*)\s*(?:;|$|\n)/g;
  for (const m of codeOnly.matchAll(exportDefaultIdRe)) {
    const matchStart = m.index + m[0].search(/\S/);
    if (depths[matchStart] !== 0) continue;
    const localName = m[1];
    const decl = localDecls.get(localName);
    if (decl && !byName.has(localName)) {
      byName.set(localName, decl);
    }
  }

  return [...byName.values()].sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
}

function extractPythonSymbols(source) {
  const commentOnly = maskSource(source, 'py', { maskStrings: false });
  const codeOnly = maskSource(source, 'py', { maskStrings: true });
  const byName = new Map();

  // Top-level (column 0) public `def` / `async def`
  const defRe = /^(async\s+)?def\s+([A-Za-z]\w*)\s*\(/gm;
  for (const m of codeOnly.matchAll(defRe)) {
    const isAsync = Boolean(m[1]);
    const name = m[2];
    const parenIdx = m.index + m[0].length - 1;
    const bal = readBalanced(codeOnly, parenIdx, '(', ')');
    if (!bal) continue;
    const parsed = parseParams(commentOnly.slice(bal.start + 1, bal.end));
    byName.set(name, {
      name,
      kind: 'function',
      signature: `${isAsync ? 'async ' : ''}${parsed.normalized}`,
      params: parsed.params,
      arity: parsed.arity,
      line: lineNumberAt(codeOnly, m.index),
    });
  }

  // Top-level (column 0) public `class Name` (checking indented `def __init__`)
  const classRe = /^class\s+([A-Za-z]\w*)\b[^\n:]*:/gm;
  for (const m of codeOnly.matchAll(classRe)) {
    const name = m[1];
    const line = lineNumberAt(codeOnly, m.index);
    const bodyStart = m.index + m[0].length;
    const restCode = codeOnly.slice(bodyStart);
    const nextTop = /\n(?=[^\s\n])/.exec(restCode);
    const bodyEnd = nextTop ? bodyStart + nextTop.index : codeOnly.length;
    const classCodeBody = codeOnly.slice(bodyStart, bodyEnd);
    const classCommentBody = commentOnly.slice(bodyStart, bodyEnd);

    let ctor = null;
    const initMatch = /^\s+def\s+__init__\s*\(/m.exec(classCodeBody);
    if (initMatch) {
      const pIdx = initMatch.index + initMatch[0].length - 1;
      const bal = readBalanced(classCodeBody, pIdx, '(', ')');
      if (bal) ctor = parseParams(classCommentBody.slice(bal.start + 1, bal.end), { dropPythonSelf: true });
    }

    byName.set(name, {
      name,
      kind: 'class',
      signature: ctor ? `class ${name}${ctor.normalized}` : `class ${name}`,
      params: ctor ? ctor.params : [],
      arity: ctor ? ctor.arity : null,
      line,
    });
  }

  return [...byName.values()].sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
}

function extractGoSymbols(source) {
  const commentOnly = maskSource(source, 'go', { maskStrings: false });
  const codeOnly = maskSource(source, 'go', { maskStrings: true });
  const byName = new Map();

  // Exported package functions: `func Name[T any](params)`
  const fnRe = /^func\s+([A-Z][A-Za-z0-9_]*)/gm;
  for (const m of codeOnly.matchAll(fnRe)) {
    const name = m[1];
    let pIdx = skipWs(codeOnly, m.index + m[0].length);
    if (codeOnly[pIdx] === '[') {
      const typeParams = readBalanced(codeOnly, pIdx, '[', ']');
      if (typeParams) pIdx = skipWs(codeOnly, typeParams.end + 1);
    }
    if (codeOnly[pIdx] !== '(') continue;
    const bal = readBalanced(codeOnly, pIdx, '(', ')');
    if (!bal) continue;
    const parsed = parseParams(commentOnly.slice(bal.start + 1, bal.end));
    byName.set(name, {
      name,
      kind: 'function',
      signature: parsed.normalized,
      params: parsed.params,
      arity: parsed.arity,
      line: lineNumberAt(codeOnly, m.index),
    });
  }

  // Exported receiver methods: `func (r *Recv) Name(params)`
  const methodRe = /^func\s*\([^)]+\)\s*([A-Z][A-Za-z0-9_]*)/gm;
  for (const m of codeOnly.matchAll(methodRe)) {
    const name = m[1];
    if (byName.has(name)) continue;
    const pIdx = skipWs(codeOnly, m.index + m[0].length);
    if (codeOnly[pIdx] !== '(') continue;
    const bal = readBalanced(codeOnly, pIdx, '(', ')');
    if (!bal) continue;
    const parsed = parseParams(commentOnly.slice(bal.start + 1, bal.end));
    byName.set(name, {
      name,
      kind: 'function',
      signature: parsed.normalized,
      params: parsed.params,
      arity: parsed.arity,
      line: lineNumberAt(codeOnly, m.index),
    });
  }

  return [...byName.values()].sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
}

function extractRustSymbols(source) {
  const commentOnly = maskSource(source, 'rs', { maskStrings: false });
  const codeOnly = maskSource(source, 'rs', { maskStrings: true });
  const byName = new Map();

  const fnRe = /(?:^|\n)[ \t]*pub(?:\s*\([^)]*\))?\s+(?:(?:const|unsafe|extern(?:\s+"[^"]*")?)\s+)*(async\s+)?(?:(?:const|unsafe|extern(?:\s+"[^"]*")?)\s+)*fn\s+([A-Za-z_]\w*)/g;
  for (const m of codeOnly.matchAll(fnRe)) {
    const matchStart = m.index + m[0].search(/\S/);
    const isAsync = Boolean(m[1]);
    const name = m[2];
    let pIdx = skipWs(codeOnly, m.index + m[0].length);
    if (codeOnly[pIdx] === '<') {
      const gen = readBalanced(codeOnly, pIdx, '<', '>');
      if (gen) pIdx = skipWs(codeOnly, gen.end + 1);
    }
    if (codeOnly[pIdx] !== '(') continue;
    const bal = readBalanced(codeOnly, pIdx, '(', ')');
    if (!bal) continue;
    const parsed = parseParams(commentOnly.slice(bal.start + 1, bal.end), { dropLeadingSelf: true, isRust: true });
    byName.set(name, {
      name,
      kind: 'function',
      signature: `${isAsync ? 'async ' : ''}${parsed.normalized}`,
      params: parsed.params,
      arity: parsed.arity,
      line: lineNumberAt(codeOnly, matchStart),
    });
  }

  return [...byName.values()].sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
}

function extractElixirSymbols(source) {
  const commentOnly = maskSource(source, 'ex', { maskStrings: false });
  const codeOnly = maskSource(source, 'ex', { maskStrings: true });
  const byName = new Map();

  const defRe = /(?:^|\n)[ \t]*def(?:delegate)?[ \t]+([a-z_][A-Za-z0-9_?!]*)/g;
  for (const m of codeOnly.matchAll(defRe)) {
    const matchStart = m.index + m[0].search(/\S/);
    const name = m[1];
    if (byName.has(name)) continue;

    const afterNameIdx = m.index + m[0].length;
    const nextNonSpace = skipWs(codeOnly, afterNameIdx);
    if (codeOnly[afterNameIdx] === '(') {
      const bal = readBalanced(codeOnly, afterNameIdx, '(', ')');
      if (!bal) continue;
      const parsed = parseParams(commentOnly.slice(bal.start + 1, bal.end));
      byName.set(name, {
        name,
        kind: 'function',
        signature: parsed.normalized,
        params: parsed.params,
        arity: parsed.arity,
        line: lineNumberAt(codeOnly, matchStart),
      });
    } else if (/^(?:do\b|,|when\b)/.test(codeOnly.slice(nextNonSpace))) {
      byName.set(name, {
        name,
        kind: 'function',
        signature: '()',
        params: [],
        arity: 0,
        line: lineNumberAt(codeOnly, matchStart),
      });
    }
  }

  return [...byName.values()].sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
}

/**
 * Extract exported/public symbols and normalized signatures from a source file.
 * Supports JS/TS, Python, Go, Rust, and Elixir.
 */
export function extractSymbols(source, ext) {
  if (typeof source !== 'string' || !source.trim()) return [];
  const norm = normalizeExt(ext);
  if (JS_TS_EXTS.has(norm)) return extractJsTsSymbols(source);
  if (norm === 'py') return extractPythonSymbols(source);
  if (norm === 'go') return extractGoSymbols(source);
  if (norm === 'rs') return extractRustSymbols(source);
  if (norm === 'ex' || norm === 'exs') return extractElixirSymbols(source);
  return [];
}

const SQL_IDENT = '(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_$]*)';
const SQL_QUALIFIED_IDENT = `(?:${SQL_IDENT}\\s*\\.\\s*)?${SQL_IDENT}`;

function unquoteSqlIdent(raw) {
  const parts = String(raw ?? '').trim().split('.').map(p => p.trim()).filter(Boolean);
  if (!parts.length) return '';
  const leaf = parts[parts.length - 1];
  if ((leaf.startsWith('"') && leaf.endsWith('"'))
    || (leaf.startsWith('`') && leaf.endsWith('`'))
    || (leaf.startsWith('[') && leaf.endsWith(']'))) {
    return leaf.slice(1, -1).trim();
  }
  return leaf;
}

function stripDownMigrationSection(sql) {
  const hasUpMarker = /^\s*--\s*(?:\+goose\s+Up|migrate:up)\b/im.test(sql);
  if (!hasUpMarker) return sql;
  const downMatch = /^\s*--\s*(?:\+goose\s+Down|migrate:down)\b/im.exec(sql);
  return downMatch ? sql.slice(0, downMatch.index) : sql;
}

function parseSqlDdlIdentifiers(cleanSql) {
  const results = [];
  const seen = new Set();
  const add = entry => {
    if (!entry.identifier) return;
    const key = `${entry.ddlKind}:${(entry.table || '').toLowerCase()}:${entry.identifier.toLowerCase()}:${(entry.replacement || '').toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push(entry);
  };

  const statements = cleanSql.split(';');
  const dropTableRe = new RegExp(`\\bDROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(${SQL_QUALIFIED_IDENT}(?:\\s*,\\s*${SQL_QUALIFIED_IDENT})*)`, 'gi');
  const alterTableHeaderRe = new RegExp(`\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${SQL_QUALIFIED_IDENT})\\b`, 'i');
  const renameTableRe = new RegExp(`\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${SQL_QUALIFIED_IDENT})\\s+RENAME\\s+(?:TO|AS)\\s+(${SQL_QUALIFIED_IDENT})`, 'gi');
  const mysqlRenameTableRe = new RegExp(`\\bRENAME\\s+TABLE\\s+(${SQL_QUALIFIED_IDENT})\\s+TO\\s+(${SQL_QUALIFIED_IDENT})`, 'gi');
  const dropColRe = new RegExp(`\\bDROP\\s+COLUMN\\s+(?:IF\\s+EXISTS\\s+)?(${SQL_IDENT})`, 'gi');
  const renameColRe = new RegExp(`\\bRENAME\\s+COLUMN\\s+(${SQL_IDENT})\\s+TO\\s+(${SQL_IDENT})`, 'gi');
  const renameColShortRe = new RegExp(`\\bRENAME\\s+(?!(?:TO|AS|TABLE|COLUMN|CONSTRAINT|INDEX|KEY|TRIGGER|RULE|POLICY)\\b)(${SQL_IDENT})\\s+TO\\s+(${SQL_IDENT})`, 'gi');

  for (const stmt of statements) {
    if (!stmt.trim()) continue;

    // 1. DROP TABLE [IF EXISTS] t1 [, t2 ...]
    for (const m of stmt.matchAll(dropTableRe)) {
      const listRaw = m[1].replace(/\b(?:CASCADE|RESTRICT)\b.*$/i, '');
      for (const item of listRaw.split(',')) {
        const table = unquoteSqlIdent(item);
        if (table) {
          add({ ddlKind: 'drop-table', identifier: table, table, replacement: null });
        }
      }
    }

    // 2. ALTER TABLE <old> RENAME TO <new> / RENAME TABLE <old> TO <new>
    for (const re of [renameTableRe, mysqlRenameTableRe]) {
      for (const m of stmt.matchAll(re)) {
        const oldTable = unquoteSqlIdent(m[1]);
        const newTable = unquoteSqlIdent(m[2]);
        if (oldTable && oldTable.toLowerCase() !== newTable.toLowerCase()) {
          add({ ddlKind: 'rename-table', identifier: oldTable, table: oldTable, replacement: newTable || null });
        }
      }
    }

    const alterHeader = alterTableHeaderRe.exec(stmt);
    const owningTable = alterHeader ? unquoteSqlIdent(alterHeader[1]) : null;

    // 3. DROP COLUMN [IF EXISTS] <c>
    for (const m of stmt.matchAll(dropColRe)) {
      const col = unquoteSqlIdent(m[1]);
      if (col) {
        add({ ddlKind: 'drop-column', identifier: col, table: owningTable, replacement: null });
      }
    }

    // 4. RENAME COLUMN <old> TO <new>
    let foundExplicitRenameCol = false;
    for (const m of stmt.matchAll(renameColRe)) {
      foundExplicitRenameCol = true;
      const oldCol = unquoteSqlIdent(m[1]);
      const newCol = unquoteSqlIdent(m[2]);
      if (oldCol && oldCol.toLowerCase() !== newCol.toLowerCase()) {
        add({ ddlKind: 'rename-column', identifier: oldCol, table: owningTable, replacement: newCol || null });
      }
    }

    // Shorthand `ALTER TABLE t RENAME old_col TO new_col`
    if (owningTable && !foundExplicitRenameCol) {
      for (const m of stmt.matchAll(renameColShortRe)) {
        const oldCol = unquoteSqlIdent(m[1]);
        const newCol = unquoteSqlIdent(m[2]);
        if (oldCol && oldCol.toLowerCase() !== newCol.toLowerCase()) {
          add({ ddlKind: 'rename-column', identifier: oldCol, table: owningTable, replacement: newCol || null });
        }
      }
    }
  }

  return results;
}

/**
 * Extract dropped or renamed table and column identifiers from SQL DDL statements:
 * DROP TABLE [IF EXISTS], DROP COLUMN [IF EXISTS], RENAME COLUMN <old> TO <new>,
 * and ALTER TABLE <old> RENAME TO <new>.
 */
export function extractDroppedSchemaIdentifiers(sql) {
  if (typeof sql !== 'string' || !sql.trim()) return [];
  const forwardSql = stripDownMigrationSection(sql);
  const clean = maskSource(forwardSql, 'sql', { maskStrings: true });
  return parseSqlDdlIdentifiers(clean);
}

function extractMigrationIdentifiers(source, filePath) {
  const ext = normalizeExt(filePath);
  if (ext === 'sql') return extractDroppedSchemaIdentifiers(source);
  const fam = languageFamily(filePath);
  const commentStripped = maskSource(source, fam, { maskStrings: false });
  return parseSqlDdlIdentifiers(commentStripped);
}

function isCommentOrRegexDefLine(rawLine, maskedLine) {
  if (!maskedLine || !maskedLine.trim()) return true;
  const trimmed = rawLine.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('--')) {
    return true;
  }
  if (/\b(?:const|let|var)\s+[A-Z0-9_]+\s*=\s*\/|re:\s*\//.test(trimmed)) return true;
  return false;
}

function fileDefinesSymbolLocally(maskedCode, symbol, family) {
  const esc = escapeRegExp(symbol);
  if (family === 'js') {
    return new RegExp(`(?:^|[;\\n])\\s*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function\\s*\\*?\\s*${esc}\\b|class\\s+${esc}\\b|(?:const|let|var)\\s+${esc}\\s*=)`).test(maskedCode);
  }
  if (family === 'py') {
    return new RegExp(`^\\s*(?:(?:async\\s+)?def\\s+${esc}\\b|class\\s+${esc}\\b)`, 'm').test(maskedCode);
  }
  if (family === 'go') {
    return new RegExp(`^func\\s+(?:\\([^)]+\\)\\s*)?${esc}\\b`, 'm').test(maskedCode);
  }
  if (family === 'rs') {
    return new RegExp(`^\\s*(?:pub(?:\\s*\\([^)]*\\))?\\s+)?(?:(?:const|async|unsafe)\\s+)*fn\\s+${esc}\\b`, 'm').test(maskedCode);
  }
  if (family === 'ex') {
    return new RegExp(`^\\s*defp?\\s+${esc}\\b`, 'm').test(maskedCode);
  }
  return false;
}

function fileImportsModule(commentStrippedCode, sourceFile, family) {
  const ext = extname(sourceFile);
  const base = basename(sourceFile);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const parentDir = basename(dirname(sourceFile));
  const stemIsGeneric = GENERIC_STEMS.has(stem.toLowerCase());
  const targetStem = stemIsGeneric && parentDir && parentDir !== '.'
    ? parentDir
    : stem;
  if (!targetStem) return false;
  const escStem = escapeRegExp(targetStem);
  const escBase = escapeRegExp(base);
  const qualifiedBase = parentDir && parentDir !== '.' ? `${parentDir}/${base}` : base;

  if (family === 'js') {
    return new RegExp(`(?:from|require\\s*\\(|import\\s*\\()\\s*['"\`][^'"\`]*(?:^|[/.])${escStem}(?:/${escapeRegExp(stem)})?(?:\\.[a-z0-9]+)?['"\`]`).test(commentStrippedCode)
      || new RegExp(`['"\`][^'"\`]*${stemIsGeneric ? escapeRegExp(qualifiedBase) : escBase}['"\`]`).test(commentStrippedCode);
  }
  if (family === 'py') {
    return new RegExp(`\\b(?:from|import)\\s+[\\w.]*\\b${escStem}\\b`).test(commentStrippedCode);
  }
  if (family === 'rs') {
    return new RegExp(`\\b(?:use|mod)\\s+[\\w:]*\\b${escStem}\\b`).test(commentStrippedCode);
  }
  if (family === 'ex') {
    const pascal = targetStem.split(/[_-]+/).map(s => (s ? s[0].toUpperCase() + s.slice(1) : '')).join('');
    return new RegExp(`\\b(?:alias|import|use|require)\\b[^\\n]*\\b${escapeRegExp(pascal)}\\b`).test(commentStrippedCode);
  }
  if (family === 'go') {
    return new RegExp(`["\`][^"\`]*/${escStem}["\`]`).test(commentStrippedCode);
  }
  return false;
}

function findImportRefs(rawLines, commentStripped, symbol, family) {
  const esc = escapeRegExp(symbol);
  const lines = new Set();
  const aliases = new Set();

  if (family === 'js') {
    const importFromRe = /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?(\*\s+as\s+[A-Za-z_$]\w*|\{[^};]*\}|[A-Za-z_$]\w*(?:\s*,\s*(?:\{[^};]*\}|\*\s+as\s+[A-Za-z_$]\w*))?)\s+from\s*['"`][^'"`]+['"`]/g;
    for (const m of commentStripped.matchAll(importFromRe)) {
      const clause = m[1];
      const clauseStart = m.index + m[0].indexOf(clause);
      const symRe = new RegExp(`\\b${esc}\\b(?:\\s+as\\s+([A-Za-z_$]\\w*))?`, 'g');
      for (const sm of clause.matchAll(symRe)) {
        lines.add(lineNumberAt(commentStripped, clauseStart + sm.index));
        if (sm[1]) aliases.add(sm[1]);
      }
    }
    const reqRe = /(?:^|[;\n])\s*(?:const|let|var)\s+([^=\n;]+)=\s*require\s*\(/g;
    for (const m of commentStripped.matchAll(reqRe)) {
      const lhs = m[1];
      const lhsStart = m.index + m[0].indexOf(lhs);
      const symRe = new RegExp(`\\b${esc}\\b(?:\\s*:\\s*([A-Za-z_$]\\w*))?`, 'g');
      for (const sm of lhs.matchAll(symRe)) {
        lines.add(lineNumberAt(commentStripped, lhsStart + sm.index));
        if (sm[1]) aliases.add(sm[1]);
      }
    }
  } else if (family === 'py') {
    const fromImportRe = /^[ \t]*from\s+[^\n]+?\s+import\s+(?:\([\s\S]*?\)|[^\n]+)/gm;
    for (const m of commentStripped.matchAll(fromImportRe)) {
      const importPartStart = m[0].indexOf('import') + 6;
      const importPart = m[0].slice(importPartStart);
      const symRe = new RegExp(`\\b${esc}\\b(?:\\s+as\\s+([A-Za-z_]\\w*))?`, 'g');
      for (const sm of importPart.matchAll(symRe)) {
        lines.add(lineNumberAt(commentStripped, m.index + importPartStart + sm.index));
        if (sm[1]) aliases.add(sm[1]);
      }
    }
  } else if (family === 'rs') {
    const useRe = /(?:^|\n)[ \t]*use\s+[^;]+;/g;
    for (const m of commentStripped.matchAll(useRe)) {
      const symRe = new RegExp(`(?:::|\\{|,)\\s*(${esc})\\b(?:\\s+as\\s+([A-Za-z_]\\w*))?`, 'g');
      for (const sm of m[0].matchAll(symRe)) {
        lines.add(lineNumberAt(commentStripped, m.index + sm.index + sm[0].indexOf(sm[1])));
        if (sm[2]) aliases.add(sm[2]);
      }
    }
  } else if (family === 'ex') {
    const exImportRe = /(?:^|\n)[ \t]*import\s+[^\n]+/g;
    for (const m of commentStripped.matchAll(exImportRe)) {
      const symRe = new RegExp(`\\b${esc}\\s*:`, 'g');
      for (const sm of m[0].matchAll(symRe)) {
        lines.add(lineNumberAt(commentStripped, m.index + sm.index));
      }
    }
  }

  return {
    lines: [...lines].filter(ln => ln >= 1 && ln <= rawLines.length).sort((a, b) => a - b),
    aliases: [...aliases],
  };
}

function isDeclarationLineForSymbol(maskedLine, symbol, family) {
  const esc = escapeRegExp(symbol);
  if (family === 'js') {
    return new RegExp(`\\b(?:function\\s*\\*?\\s*${esc}\\s*[(<]|class\\s+${esc}\\b|(?:const|let|var)\\s+${esc}\\s*=)`).test(maskedLine);
  }
  if (family === 'py') {
    return new RegExp(`^\\s*(?:(?:async\\s+)?def\\s+${esc}\\s*\\(|class\\s+${esc}\\b)`).test(maskedLine);
  }
  if (family === 'go') {
    return new RegExp(`^\\s*func\\s+(?:\\([^)]+\\)\\s*)?${esc}\\s*[[(]`).test(maskedLine);
  }
  if (family === 'rs') {
    return new RegExp(`\\bfn\\s+${esc}\\s*[(<]`).test(maskedLine);
  }
  if (family === 'ex') {
    return new RegExp(`^\\s*def(?:p|delegate|macro|macrop)?\\s+${esc}\\b`).test(maskedLine);
  }
  return false;
}

function lineHasCallToSymbol(maskedLine, symbol, { allowMemberCall, allowBareCall }) {
  const esc = escapeRegExp(symbol);
  const callRe = new RegExp(`(^|[^A-Za-z0-9_$])(\\.|::)?(${esc})\\s*\\(`, 'g');
  for (const m of maskedLine.matchAll(callRe)) {
    const memberOp = m[2] || '';
    if (memberOp === '.') {
      if (allowMemberCall) return true;
    } else if (allowBareCall || memberOp === '::') {
      return true;
    }
  }
  return false;
}

function computeSymbolChanges(changedFiles, baseContents, headContents) {
  const symbolChanges = [];

  for (const entry of changedFiles) {
    if (entry.status !== 'M' && entry.status !== 'D') continue;
    if (!isSupportedSymbolFile(entry.path)) continue;

    const beforeSource = baseContents.get(entry.path);
    if (!beforeSource) continue;
    const afterSource = entry.status === 'D' ? null : (headContents.get(entry.path) ?? null);

    const ext = extname(entry.path);
    const beforeSymbols = extractSymbols(beforeSource, ext);
    if (!beforeSymbols.length) continue;

    const afterSymbols = afterSource ? extractSymbols(afterSource, ext) : [];
    const afterByName = new Map(afterSymbols.map(s => [s.name, s]));

    for (const before of beforeSymbols) {
      const after = afterByName.get(before.name);
      if (!after) {
        symbolChanges.push({
          file: entry.path,
          symbol: before.name,
          kind: 'removed',
          beforeSignature: before.signature,
          afterSignature: null,
          beforeArity: before.arity,
          afterArity: null,
        });
      } else if (before.arity !== after.arity || before.signature !== after.signature) {
        symbolChanges.push({
          file: entry.path,
          symbol: before.name,
          kind: 'signature-changed',
          beforeSignature: before.signature,
          afterSignature: after.signature,
          beforeArity: before.arity,
          afterArity: after.arity,
        });
      }
    }
  }

  return symbolChanges;
}

function findUnupdatedCallers(symbolChanges, untouchedFiles, headContents) {
  if (!symbolChanges.length || !untouchedFiles.length) return [];

  const changesByFamily = new Map();
  for (const change of symbolChanges) {
    if (!change.symbol || change.symbol === 'default') continue;
    const fam = languageFamily(change.file);
    if (!changesByFamily.has(fam)) changesByFamily.set(fam, []);
    changesByFamily.get(fam).push(change);
  }

  const callers = [];
  const MAX_PER_FILE_SYMBOL = 5;
  const MAX_TOTAL = 200;

  for (const callerFile of untouchedFiles) {
    if (callers.length >= MAX_TOTAL) break;
    const fam = languageFamily(callerFile);
    const familyChanges = changesByFamily.get(fam);
    if (!familyChanges?.length) continue;

    const raw = headContents.get(callerFile);
    if (!raw) continue;

    const relevant = familyChanges.filter(c => c.file !== callerFile && raw.includes(c.symbol));
    if (!relevant.length) continue;

    const commentStripped = maskSource(raw, fam, { maskStrings: false });
    const fullMasked = maskSource(raw, fam, { maskStrings: true });
    const rawLines = raw.split(/\r?\n/);
    const commentLines = commentStripped.split(/\r?\n/);
    const maskedLines = fullMasked.split(/\r?\n/);

    for (const change of relevant) {
      if (callers.length >= MAX_TOTAL) break;
      const { symbol, file: sourceFile, kind } = change;

      const { lines: importLines, aliases } = findImportRefs(rawLines, commentStripped, symbol, fam);
      const importsSym = importLines.length > 0;
      const importsMod = fileImportsModule(commentStripped, sourceFile, fam);
      const sameGoPkg = fam === 'go' && dirname(callerFile) === dirname(sourceFile);
      const definesLocally = !importsSym && fileDefinesSymbolLocally(fullMasked, symbol, fam);

      if (definesLocally && !importsMod && !sameGoPkg) continue;

      const isGeneric = GENERIC_METHOD_NAMES.has(symbol);
      const allowMemberCall = !isGeneric || importsSym || importsMod || sameGoPkg;
      const allowBareCall = (!isGeneric || importsSym || importsMod || sameGoPkg) && !definesLocally;
      const callNames = [symbol, ...aliases];

      const callLineNumbers = [];
      for (let idx = 0; idx < rawLines.length; idx += 1) {
        const rLine = rawLines[idx];
        const mLine = maskedLines[idx] ?? '';
        const cLine = commentLines[idx] ?? '';
        if (isCommentOrRegexDefLine(rLine, cLine)) continue;
        if (isDeclarationLineForSymbol(mLine, symbol, fam)) continue;
        const matchedCall = callNames.some(callName => lineHasCallToSymbol(mLine, callName, {
          allowMemberCall: callName === symbol ? allowMemberCall : true,
          allowBareCall: callName === symbol ? allowBareCall : true,
        }));
        if (matchedCall) callLineNumbers.push(idx + 1);
      }

      const matchedLines = new Set();
      let recorded = 0;
      const pushMatch = lineNum => {
        if (recorded >= MAX_PER_FILE_SYMBOL || callers.length >= MAX_TOTAL) return;
        if (matchedLines.has(lineNum)) return;
        matchedLines.add(lineNum);
        callers.push({
          symbol,
          sourceFile,
          kind,
          callerFile,
          line: lineNum,
          snippet: rawLines[lineNum - 1].trim().slice(0, 160),
        });
        recorded += 1;
      };

      if (kind === 'removed') {
        for (const ln of [...importLines, ...callLineNumbers].sort((a, b) => a - b)) {
          pushMatch(ln);
        }
      } else {
        for (const ln of callLineNumbers) pushMatch(ln);
        if (callLineNumbers.length === 0) {
          for (const ln of importLines) pushMatch(ln);
        }
      }
    }
  }

  return callers;
}

function findUntestedModules(changedFiles, testFiles, headContents) {
  const candidates = changedFiles
    .filter(e => (e.status === 'A' || e.status === 'M') && isProductionCodeFile(e.path))
    .map(e => e.path);

  if (!candidates.length) return [];

  const preparedTests = [];
  for (const tf of testFiles) {
    const raw = headContents.get(tf);
    if (!raw) continue;
    const fam = languageFamily(tf);
    const commentStripped = maskSource(raw, fam, { maskStrings: false });
    preparedTests.push({ file: tf, family: fam, commentStripped });
  }

  const untested = [];

  for (const prodFile of candidates) {
    const source = headContents.get(prodFile);
    if (!source || !source.trim()) continue;

    const ext = extname(prodFile);
    const fam = languageFamily(prodFile);

    // Rust modules with inline #[cfg(test)] test blocks are self-tested.
    if (fam === 'rs') {
      const maskedRust = maskSource(source, 'rs', { maskStrings: true });
      if (/#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/.test(maskedRust)) continue;
    }

    const symbols = extractSymbols(source, ext).map(s => s.name).filter(s => s !== 'default');
    const base = basename(prodFile);
    const stem = ext ? base.slice(0, -ext.length) : base;
    const noExtPath = ext ? prodFile.slice(0, -ext.length) : prodFile;
    const parentDir = basename(dirname(prodFile));

    // Thin Phoenix *_html.ex view modules (embed_templates with zero custom functions,
    // or paired with a matching *_controller_test.exs) are covered by their controller tests.
    if (fam === 'ex' && /_html\.ex$/i.test(prodFile)) {
      const maskedEx = maskSource(source, 'ex', { maskStrings: false });
      if (symbols.length === 0 && /\bembed_templates\b/.test(maskedEx)) continue;
      const controllerBase = base.replace(/_html\.ex$/i, '_controller');
      const controllerTestRe = new RegExp(`(?:^|/)${escapeRegExp(controllerBase)}_test\\.exs$`, 'i');
      if (preparedTests.some(tf => controllerTestRe.test(tf.file))) continue;
    }

    const stemIsGeneric = GENERIC_STEMS.has(stem.toLowerCase());
    const stemRe = !stemIsGeneric && stem.length >= 2
      ? new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(stem)}(?![A-Za-z0-9_])`, fam === 'ex' ? 'i' : '')
      : null;
    const pathHints = [prodFile, noExtPath];
    if (!stemIsGeneric) {
      pathHints.push(base);
    } else if (parentDir && parentDir !== '.') {
      pathHints.push(`${parentDir}/${stem}`, `${parentDir}/${base}`);
    }
    const elixirPascal = fam === 'ex'
      ? (stemIsGeneric && parentDir && parentDir !== '.' ? parentDir : stem)
        .split(/[_-]+/)
        .map(s => (s ? s[0].toUpperCase() + s.slice(1) : ''))
        .join('')
      : null;
    const elixirModRe = elixirPascal && elixirPascal.length >= 2
      ? new RegExp(`\\b${escapeRegExp(elixirPascal)}\\b`)
      : null;

    const symbolRes = symbols
      .filter(s => s.length >= 2 && !GENERIC_METHOD_NAMES.has(s))
      .map(s => new RegExp(`\\b${escapeRegExp(s)}\\b`));

    let referenced = false;

    for (const tf of preparedTests) {
      const text = tf.commentStripped;

      if (pathHints.some(hint => text.includes(hint))) {
        referenced = true;
        break;
      }

      if (tf.family !== fam) continue;

      if (stemRe && stemRe.test(text)) {
        referenced = true;
        break;
      }
      if (elixirModRe && elixirModRe.test(text)) {
        referenced = true;
        break;
      }
      if (symbolRes.some(re => re.test(text))) {
        referenced = true;
        break;
      }
    }

    if (!referenced) {
      untested.push({
        file: prodFile,
        exportedSymbols: symbols,
      });
    }
  }

  return untested;
}

function testImportsChangedModule(commentStrippedCode, prodFile, family) {
  const ext = extname(prodFile);
  const base = basename(prodFile);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const parentDir = basename(dirname(prodFile));
  const stemLower = stem.toLowerCase();
  const stemIsGeneric = GENERIC_STEMS.has(stemLower);
  const isIndexStem = INDEX_STEMS.has(stemLower);

  if (!stemIsGeneric || isIndexStem) {
    if (fileImportsModule(commentStrippedCode, prodFile, family)) return true;
    if (family === 'js' && !stemIsGeneric) {
      const sideEffectRe = new RegExp(
        `(?:^|[;\\n])\\s*import\\s*['"\`][^'"\`]*(?:^|[/.])${escapeRegExp(stem)}(?:\\.[a-z0-9]+)?['"\`]`,
      );
      if (sideEffectRe.test(commentStrippedCode)) return true;
    }
    return false;
  }

  // Generic non-index stem (e.g. src/utils.mjs, app/helpers.py): require explicit module segment
  // rather than matching the parent directory name alone.
  const escStem = escapeRegExp(stem);
  const escParent = parentDir && parentDir !== '.' ? escapeRegExp(parentDir) : null;
  if (family === 'js') {
    const seg = escParent ? `(?:${escParent}/${escStem}|\\./${escStem})` : escStem;
    return new RegExp(
      `(?:from|require\\s*\\(|import\\s*\\(|(?:^|[;\\n])\\s*import)\\s*['"\`][^'"\`]*(?:^|/)${seg}(?:\\.[a-z0-9]+)?['"\`]`,
    ).test(commentStrippedCode);
  }
  if (family === 'py') {
    if (escParent && new RegExp(`\\b(?:from|import)\\s+[\\w.]*\\b${escParent}\\.${escStem}\\b`).test(commentStrippedCode)) {
      return true;
    }
    return new RegExp(`\\bfrom\\s+${escStem}\\s+import\\b`).test(commentStrippedCode);
  }
  if (family === 'rs') {
    return new RegExp(`\\b(?:use|mod)\\s+[\\w:]*\\b${escStem}\\b`).test(commentStrippedCode);
  }
  if (family === 'ex') {
    const pascal = stem.split(/[_-]+/).map(s => (s ? s[0].toUpperCase() + s.slice(1) : '')).join('');
    return new RegExp(`\\b(?:alias|import|use|require)\\b[^\\n]*\\b${escapeRegExp(pascal)}\\b`).test(commentStrippedCode);
  }
  if (family === 'go') {
    return escParent
      ? new RegExp(`["\`][^"\`]*/${escParent}["\`]`).test(commentStrippedCode)
      : false;
  }
  return false;
}

function findAffectedTestFiles(changedFiles, testFiles, baseContents, headContents) {
  const candidates = changedFiles
    .filter(e => (e.status === 'A' || e.status === 'M' || e.status === 'D') && isProductionCodeFile(e.path));

  const runnableTests = testFiles.filter(isRunnableTestFile);
  if (!candidates.length || !runnableTests.length) return [];

  const preparedTests = [];
  for (const tf of runnableTests) {
    const raw = headContents.get(tf);
    if (!raw) continue;
    const fam = languageFamily(tf);
    const commentStripped = maskSource(raw, fam, { maskStrings: false });
    preparedTests.push({ file: tf, family: fam, dir: dirname(tf), commentStripped });
  }
  if (!preparedTests.length) return [];

  const affected = new Set();

  for (const entry of candidates) {
    const prodFile = entry.path;
    const ext = extname(prodFile);
    const fam = languageFamily(prodFile);
    const prodDir = dirname(prodFile);
    const base = basename(prodFile);
    const stem = ext ? base.slice(0, -ext.length) : base;
    const noExtPath = ext ? prodFile.slice(0, -ext.length) : prodFile;
    const parentDir = basename(prodDir);
    const stemIsGeneric = GENERIC_STEMS.has(stem.toLowerCase());

    const headSource = entry.status !== 'D' ? headContents.get(prodFile) : null;
    const baseSource = entry.status !== 'A' ? baseContents.get(prodFile) : null;
    const symbolSet = new Set();
    if (headSource) {
      for (const s of extractSymbols(headSource, ext)) {
        if (s.name && s.name !== 'default') symbolSet.add(s.name);
      }
    }
    if (baseSource) {
      for (const s of extractSymbols(baseSource, ext)) {
        if (s.name && s.name !== 'default') symbolSet.add(s.name);
      }
    }

    const pathHints = [prodFile, noExtPath];
    if (!stemIsGeneric) {
      pathHints.push(base);
    } else if (parentDir && parentDir !== '.') {
      pathHints.push(`${parentDir}/${stem}`, `${parentDir}/${base}`);
    }

    const elixirPascal = fam === 'ex'
      ? (stemIsGeneric && parentDir && parentDir !== '.' ? parentDir : stem)
        .split(/[_-]+/)
        .map(s => (s ? s[0].toUpperCase() + s.slice(1) : ''))
        .join('')
      : null;
    const elixirModRe = elixirPascal && elixirPascal.length >= 2
      ? new RegExp(`\\b${escapeRegExp(elixirPascal)}\\b`)
      : null;
    const phoenixControllerTestRe = fam === 'ex' && /_html\.ex$/i.test(prodFile)
      ? new RegExp(`(?:^|/)${escapeRegExp(base.replace(/_html\.ex$/i, '_controller'))}_test\\.exs$`, 'i')
      : null;

    const symbolRes = [...symbolSet]
      .filter(s => s.length >= 2 && !GENERIC_METHOD_NAMES.has(s))
      .map(s => new RegExp(`\\b${escapeRegExp(s)}\\b`));

    for (const tf of preparedTests) {
      if (affected.has(tf.file)) continue;
      const text = tf.commentStripped;

      if (pathHints.some(hint => text.includes(hint))) {
        affected.add(tf.file);
        continue;
      }

      if (tf.family !== fam) continue;

      if (fam === 'go' && tf.dir === prodDir) {
        affected.add(tf.file);
        continue;
      }
      if (phoenixControllerTestRe && phoenixControllerTestRe.test(tf.file)) {
        affected.add(tf.file);
        continue;
      }
      if (testImportsChangedModule(text, prodFile, fam)) {
        affected.add(tf.file);
        continue;
      }
      if (elixirModRe && elixirModRe.test(text)) {
        affected.add(tf.file);
        continue;
      }
      if (symbolRes.some(re => re.test(text))) {
        affected.add(tf.file);
      }
    }
  }

  return [...affected].sort();
}

function findDanglingSchemaRefs(changedFiles, appCodeFiles, baseContents, headContents) {
  const droppedEntries = [];

  for (const entry of changedFiles) {
    if (entry.status !== 'A' && entry.status !== 'M') continue;
    if (DOC_FILE_RE.test(entry.path) || EXAMPLE_FILE_RE.test(entry.path) || TEST_FILE_RE.test(entry.path)) continue;
    if (!MIGRATION_FILE_RE.test(entry.path)) continue;

    const headSql = headContents.get(entry.path);
    if (!headSql) continue;

    const headIdents = extractMigrationIdentifiers(headSql, entry.path);
    if (!headIdents.length) continue;

    let netIdents = headIdents;
    if (entry.status === 'M') {
      const baseSql = baseContents.get(entry.path);
      if (baseSql) {
        const priorKeys = new Set(
          extractMigrationIdentifiers(baseSql, entry.path).map(
            d => `${d.ddlKind}:${(d.table || '').toLowerCase()}:${d.identifier.toLowerCase()}`,
          ),
        );
        netIdents = headIdents.filter(
          d => !priorKeys.has(`${d.ddlKind}:${(d.table || '').toLowerCase()}:${d.identifier.toLowerCase()}`),
        );
      }
    }

    for (const ident of netIdents) {
      droppedEntries.push({
        migrationFile: entry.path,
        ddlKind: ident.ddlKind,
        identifier: ident.identifier,
        table: ident.table,
        replacement: ident.replacement,
      });
    }
  }

  if (!droppedEntries.length || !appCodeFiles.length) return [];

  const dangling = [];
  const MAX_PER_FILE_IDENT = 5;
  const MAX_TOTAL = 200;

  for (const codeFile of appCodeFiles) {
    if (dangling.length >= MAX_TOTAL) break;
    const raw = headContents.get(codeFile);
    if (!raw) continue;

    const lowerRaw = raw.toLowerCase();
    const relevant = droppedEntries.filter(d => lowerRaw.includes(d.identifier.toLowerCase()));
    if (!relevant.length) continue;

    const fam = languageFamily(codeFile);
    const commentStripped = maskSource(raw, fam, { maskStrings: false });
    const rawLines = raw.split(/\r?\n/);
    const commentLines = commentStripped.split(/\r?\n/);

    for (const drop of relevant) {
      if (dangling.length >= MAX_TOTAL) break;
      const identRe = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(drop.identifier)}(?![A-Za-z0-9_])`, 'i');
      const isGeneric = drop.identifier.length <= 3 || GENERIC_SQL_IDENTS.has(drop.identifier.toLowerCase());
      const fileHasTableContext = drop.table
        ? new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(drop.table)}(?![A-Za-z0-9_])`, 'i').test(commentStripped)
        : false;
      const tableQualRe = drop.table
        ? new RegExp(`\\b${escapeRegExp(drop.table)}\\s*\\.\\s*${escapeRegExp(drop.identifier)}\\b`, 'i')
        : null;

      let recorded = 0;
      for (let idx = 0; idx < rawLines.length; idx += 1) {
        if (recorded >= MAX_PER_FILE_IDENT || dangling.length >= MAX_TOTAL) break;
        const rLine = rawLines[idx];
        const cLine = commentLines[idx] ?? '';
        if (isCommentOrRegexDefLine(rLine, cLine)) continue;
        if (!identRe.test(cLine)) continue;

        if (isGeneric) {
          const lineHasSql = SQL_CONTEXT_RE.test(cLine) || (tableQualRe ? tableQualRe.test(cLine) : false);
          if (!lineHasSql && !fileHasTableContext) continue;
          if (!lineHasSql && !SQL_CONTEXT_RE.test(commentStripped)) continue;
        }

        dangling.push({
          migrationFile: drop.migrationFile,
          ddlKind: drop.ddlKind,
          identifier: drop.identifier,
          codeFile,
          line: idx + 1,
          snippet: rLine.trim().slice(0, 160),
        });
        recorded += 1;
      }
    }
  }

  return dangling;
}

function buildImpactRecommendations({ unupdatedCallers, untestedModules, danglingSchemaRefs }) {
  const changeReceipts = [];
  const recommendedChecks = [];
  let crIdx = 1;

  const pushCR = (category, status, summary, items = []) => {
    changeReceipts.push({
      id: `CR-${crIdx++}`,
      category,
      status,
      summary,
      ...(items.length ? { items } : {}),
    });
  };

  if (unupdatedCallers.length) {
    const hasRemoved = unupdatedCallers.some(c => c.kind === 'removed');
    const items = unupdatedCallers.slice(0, 20).map(
      c => `${c.callerFile}:${c.line} -> ${c.symbol} (${c.kind} in ${c.sourceFile})`,
    );
    pushCR(
      'scope-drift',
      hasRemoved ? 'blocked' : 'attention',
      `${unupdatedCallers.length} untouched caller reference(s) outside the diff still target removed or signature-changed exports.`,
      items,
    );

    const first = unupdatedCallers[0];
    recommendedChecks.push({
      phase: 'merge',
      type: 'used-it',
      priority: 'must-ship',
      disposable: false,
      origin: 'diff',
      title: 'Untouched callers work against changed or removed exports',
      failureHypothesis: `Untouched caller ${first.callerFile}:${first.line} still references ${first.symbol} (${first.kind} in ${first.sourceFile}) and fails when invoked.`,
      trigger: unupdatedCallers.slice(0, 10).map(c => `${c.callerFile}:${c.line} (${c.symbol})`),
      scopePaths: [...new Set([
        ...unupdatedCallers.map(c => c.callerFile),
        ...unupdatedCallers.map(c => c.sourceFile),
      ])],
    });
  }

  if (danglingSchemaRefs.length) {
    const items = danglingSchemaRefs.slice(0, 20).map(
      r => `${r.codeFile}:${r.line} references ${r.identifier} (${r.ddlKind} in ${r.migrationFile})`,
    );
    pushCR(
      'schema-and-migrations',
      'blocked',
      `${danglingSchemaRefs.length} live app code reference(s) still point to dropped or renamed schema identifiers.`,
      items,
    );

    const first = danglingSchemaRefs[0];
    recommendedChecks.push({
      phase: 'deploy',
      type: 'rehearsed-it',
      priority: 'must-ship',
      disposable: true,
      origin: 'diff',
      title: 'Migrated schema remains compatible with live application queries',
      failureHypothesis: `Live code at ${first.codeFile}:${first.line} still references "${first.identifier}" after ${first.ddlKind} in ${first.migrationFile}.`,
      trigger: danglingSchemaRefs.slice(0, 10).map(r => `${r.codeFile}:${r.line} (${r.identifier})`),
      scopePaths: [...new Set([
        ...danglingSchemaRefs.map(r => r.migrationFile),
        ...danglingSchemaRefs.map(r => r.codeFile),
      ])],
    });
  }

  if (untestedModules.length) {
    const items = untestedModules.slice(0, 20).map(
      m => (m.exportedSymbols.length ? `${m.file} (exports: ${m.exportedSymbols.slice(0, 5).join(', ')})` : m.file),
    );
    pushCR(
      'test-integrity',
      'attention',
      `${untestedModules.length} changed production module(s) have zero referencing test files.`,
      items,
    );

    recommendedChecks.push({
      phase: 'merge',
      type: 'tried-to-break-it',
      priority: 'important',
      disposable: false,
      origin: 'diff',
      title: 'Changed production modules have focused behavioral and failure-path tests',
      failureHypothesis: `Changed module(s) (${untestedModules.slice(0, 3).map(m => m.file).join(', ')}) have zero referencing tests, leaving regressions and error paths unexercised.`,
      trigger: untestedModules.slice(0, 10).map(m => m.file),
      scopePaths: untestedModules.map(m => m.file),
    });
  }

  return { changeReceipts, recommendedChecks };
}

/**
 * Perform cross-file semantic diff impact analysis on a Git repository:
 * 1. Exported symbol & signature diff (removed / signature-changed)
 * 2. Untouched callers outside the diff referencing changed/removed exports
 * 3. Orphan untested changed production modules
 * 4. DDL-to-code cross-references for dropped/renamed schema identifiers
 * 5. Structured changeReceipts and recommendedChecks ready for scan.mjs to merge
 */
export function analyzeDiffImpact(repoDir, { base = null, head = 'HEAD', workingTree = false } = {}) {
  const root = resolve(repoDir);
  const { range, baseSha, headSha, changedFiles, liveFiles } = resolveRangeAndRepoState(root, {
    base,
    head,
    workingTree,
  });

  if (!changedFiles.length) {
    return {
      range,
      symbolChanges: [],
      unupdatedCallers: [],
      untestedModules: [],
      affectedTestFiles: [],
      danglingSchemaRefs: [],
      changeReceipts: [],
      recommendedChecks: [],
    };
  }

  const changedFileSet = new Set(changedFiles.map(f => f.path));

  const basePathsToRead = [];
  for (const entry of changedFiles) {
    if (entry.status === 'M' || entry.status === 'D') {
      if (
        isSupportedSymbolFile(entry.path)
        || (MIGRATION_FILE_RE.test(entry.path) && !EXAMPLE_FILE_RE.test(entry.path) && !DOC_FILE_RE.test(entry.path))
      ) {
        basePathsToRead.push(entry.path);
      }
    }
  }

  const untouchedCallerFiles = liveFiles.filter(f => !changedFileSet.has(f) && isCallerCandidateFile(f));
  const testFiles = liveFiles.filter(isTestFile);
  const appCodeFiles = liveFiles.filter(isAppCodeFileForSchema);
  const changedLivePaths = changedFiles
    .filter(e => e.status === 'A' || e.status === 'M')
    .filter(
      e => isProductionCodeFile(e.path)
        || (MIGRATION_FILE_RE.test(e.path) && !EXAMPLE_FILE_RE.test(e.path) && !DOC_FILE_RE.test(e.path)),
    )
    .map(e => e.path);

  const headPathsToRead = [...new Set([
    ...changedLivePaths,
    ...untouchedCallerFiles,
    ...testFiles,
    ...appCodeFiles,
  ])];

  const baseContents = baseSha ? readGitFiles(root, baseSha, basePathsToRead) : new Map();
  let headContents;
  if (range.mode === 'working-tree') {
    headContents = new Map();
    for (const rel of headPathsToRead) {
      headContents.set(rel, readTextSafe(join(root, rel)));
    }
  } else {
    headContents = headSha ? readGitFiles(root, headSha, headPathsToRead) : new Map();
  }

  const symbolChanges = computeSymbolChanges(changedFiles, baseContents, headContents);
  const unupdatedCallers = findUnupdatedCallers(symbolChanges, untouchedCallerFiles, headContents);
  const untestedModules = findUntestedModules(changedFiles, testFiles, headContents);
  const affectedTestFiles = findAffectedTestFiles(changedFiles, testFiles, baseContents, headContents);
  const danglingSchemaRefs = findDanglingSchemaRefs(changedFiles, appCodeFiles, baseContents, headContents);
  const { changeReceipts, recommendedChecks } = buildImpactRecommendations({
    unupdatedCallers,
    untestedModules,
    danglingSchemaRefs,
  });

  return {
    range,
    symbolChanges,
    unupdatedCallers,
    untestedModules,
    affectedTestFiles,
    danglingSchemaRefs,
    changeReceipts,
    recommendedChecks,
  };
}
