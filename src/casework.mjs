export const CASEWORK_CHECK_KINDS = Object.freeze(['boundary', 'optional-dir', 'integers', 'combinations']);
export const CASEWORK_ADAPTER_LANGUAGES = Object.freeze(['node', 'python', 'go', 'rust', 'elixir']);

/**
 * Translate a `casework --json` output payload into gate receipt fields
 * (`status`, `proof`, `boundary`, `telemetry`, and optional `falsified` hint).
 */
export function parseCaseworkResult(raw) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Casework result must be a JSON object');
  }

  const rawStatus = String(data.status || '').toLowerCase();
  const status = rawStatus === 'passed'
    ? 'passed'
    : rawStatus === 'failed'
      ? 'failed'
      : 'blocked';

  const scope = typeof data.scope === 'string' && data.scope.trim() ? data.scope.trim().toLowerCase() : null;
  const checkKind = typeof data.check === 'string' && data.check.trim() ? data.check.trim().toLowerCase() : null;
  const reproduced = typeof data.reproduced === 'string' && data.reproduced.trim() ? data.reproduced.trim() : null;
  const casesRun = Number.isInteger(data.combinations?.run)
    ? data.combinations.run
    : Number.isInteger(data.cases)
      ? data.cases
      : null;
  const totalCombos = Number.isInteger(data.combinations?.total) ? data.combinations.total : null;
  const caseId = typeof data.id === 'string' && data.id.trim() ? data.id.trim() : null;
  const checkLabel = checkKind ? `Casework ${checkKind}` : 'Casework';
  const scopeNote = scope ? ` (scope: ${scope})` : '';

  const proofParts = [];
  if (status === 'passed') {
    if (casesRun !== null && totalCombos !== null) {
      proofParts.push(`${checkLabel} passed ${casesRun}/${totalCombos} combinations${scopeNote}.`);
    } else if (casesRun !== null) {
      proofParts.push(`${checkLabel} passed ${casesRun} case${casesRun === 1 ? '' : 's'}${scopeNote}.`);
    } else {
      proofParts.push(`${checkLabel} check passed${scopeNote}.`);
    }
  } else if (status === 'failed') {
    const inputText = data.input !== undefined ? JSON.stringify(data.input) : 'unspecified input';
    const needed = Array.isArray(data.needed) && data.needed.length ? ` needed=[${data.needed.join(', ')}]` : '';
    const cause = data.cause ? ` cause=${data.cause}` : '';
    const repro = reproduced ? ` reproduced=${reproduced}` : '';
    const reason = data.reason || data.diagnostic || '';
    proofParts.push(`${checkLabel} reproduced failure${caseId ? ` (${caseId})` : ''} on input ${inputText}${needed}${cause}${repro}${reason ? `: ${String(reason).slice(0, 140)}` : ''}.`);
  } else {
    const reason = data.reason || data.diagnostic || rawStatus || 'inconclusive';
    proofParts.push(`${checkLabel} did not complete (${rawStatus || 'inconclusive'}): ${String(reason).slice(0, 160)}.`);
  }

  let boundary;
  if (scope === 'complete') {
    boundary = 'Exhausted all declared inputs/combinations in this Casework check; abuses or input shapes outside that search space were not tested.';
  } else if (scope === 'replay') {
    boundary = 'Replayed the saved counterexample and control only; run `casework recheck` to cover the full boundary or combinations again.';
  } else if (scope === 'sampled') {
    boundary = `Sampled ${casesRun ?? 'a bounded subset of'} inputs${totalCombos ? ` of ${totalCombos}` : ''}; unsampled combinations and unnamed abuse classes were not tested.`;
  } else {
    boundary = `Covers only the ${casesRun !== null ? `${casesRun} ` : ''}${checkKind ? `${checkKind} ` : ''}inputs exercised by this Casework invocation; unnamed failure modes remain untested.`;
  }

  return {
    type: 'tried-to-break-it',
    status,
    scope,
    caseId,
    casesRun,
    totalCombos,
    proof: proofParts.join(' '),
    boundary,
    metrics: {
      ...(casesRun !== null ? { casework_cases: casesRun } : {}),
      ...(totalCombos !== null ? { casework_total_combinations: totalCombos } : {}),
    },
  };
}

/** Apply a parsed `casework --json` result onto a named gate inside a cloned plan. */
export function applyCaseworkToGate(plan, gateId, rawResult, { commit = null } = {}) {
  const updated = structuredClone(plan);
  const gate = updated.gates?.find(g => g.id === gateId);
  if (!gate) throw new Error(`Gate ${gateId} not found in plan`);

  const mapped = parseCaseworkResult(rawResult);
  gate.type = 'tried-to-break-it';
  gate.status = mapped.status;
  gate.proof = mapped.proof;
  gate.boundary = mapped.boundary;
  if (commit) gate.observedCommit = commit;
  if (Object.keys(mapped.metrics).length > 0) {
    gate.telemetry = {
      ...(gate.telemetry || {}),
      metrics: { ...(gate.telemetry?.metrics || {}), ...mapped.metrics },
      summary: mapped.proof,
    };
  }
  return { updatedPlan: updated, mapped };
}

/** Build a Casework JSON recipe object suitable for `casework run <file.json>`. */
export function generateCaseworkRecipe({ kind, command, options = {} }) {
  if (!CASEWORK_CHECK_KINDS.includes(kind)) {
    throw new Error(`Unsupported Casework kind "${kind}"; expected one of ${CASEWORK_CHECK_KINDS.join(', ')}`);
  }
  if (!Array.isArray(command) || !command.length || !command.every(c => typeof c === 'string' && c.length > 0)) {
    throw new Error('Casework recipe command must be a non-empty array of strings');
  }
  return { kind, command, ...options };
}

/**
 * Generate a minimal, telemetry-aware Casework JSON Lines adapter starter
 * for Node, Python, Go, Rust, or Elixir.
 */
export function generateCaseworkAdapter(language) {
  const lang = String(language || '').toLowerCase();
  if (lang === 'node' || lang === 'js' || lang === 'ts') {
    return `#!/usr/bin/env node
// Minimal Casework JSONL adapter with optional verification-plan telemetry emission.
// Run via: casework check combinations --vary role=owner,other --vary refund=0,1 -- node adapter.mjs
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const telemetryFile = process.env.VERIFICATION_TELEMETRY_FILE || null;
const emit = event => {
  if (telemetryFile) appendFileSync(telemetryFile, JSON.stringify(event) + '\\n');
};

async function evaluate(input) {
  // Replace with your real boundary call (function, HTTP route, or isolated DB query).
  const start = performance.now();
  emit({ kind: 'span', name: 'casework.evaluate', duration_ms: Math.round(performance.now() - start) });
  if (input === null || input === undefined) return { ok: false, reason: 'null input' };
  return { ok: true };
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const { id, input } = JSON.parse(line);
  try {
    const verdict = await evaluate(input);
    process.stdout.write(JSON.stringify({ id, ok: Boolean(verdict.ok), ...(verdict.reason ? { reason: verdict.reason } : {}) }) + '\\n');
  } catch (err) {
    emit({ kind: 'log', level: 'error', msg: err.message });
    process.stdout.write(JSON.stringify({ id, ok: false, reason: err.message }) + '\\n');
  }
}
`;
  }

  if (lang === 'python' || lang === 'py') {
    return `#!/usr/bin/env python3
"""Minimal Casework JSONL adapter with optional verification-plan telemetry emission."""
import json
import os
import sys
import time

TELEMETRY_FILE = os.environ.get("VERIFICATION_TELEMETRY_FILE")

def emit(event):
    if TELEMETRY_FILE:
        with open(TELEMETRY_FILE, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(event) + "\\n")

def evaluate(value):
    # Replace with your real boundary call (handler, service, or isolated DB query).
    started = time.perf_counter()
    emit({"kind": "span", "name": "casework.evaluate", "duration_ms": round((time.perf_counter() - started) * 1000, 2)})
    if value is None:
        return False, "null input"
    return True, None

for raw in sys.stdin:
    if not raw.strip():
        continue
    req = json.loads(raw)
    try:
        ok, reason = evaluate(req["input"])
        reply = {"id": req["id"], "ok": bool(ok)}
        if reason:
            reply["reason"] = reason
    except Exception as exc:
        emit({"kind": "log", "level": "error", "msg": str(exc)})
        reply = {"id": req["id"], "ok": False, "reason": str(exc)}
    sys.stdout.write(json.dumps(reply) + "\\n")
    sys.stdout.flush()
`;
  }

  if (lang === 'go') {
    return `// Minimal Casework JSONL adapter with optional verification-plan telemetry emission.
package main

import (
\t"bufio"
\t"encoding/json"
\t"os"
)

type request struct {
\tID    int64 ` + '`json:"id"`' + `
\tInput any   ` + '`json:"input"`' + `
}

type response struct {
\tID     int64  ` + '`json:"id"`' + `
\tOK     bool   ` + '`json:"ok"`' + `
\tReason string ` + '`json:"reason,omitempty"`' + `
}

func emitTelemetry(event map[string]any) {
\tpath := os.Getenv("VERIFICATION_TELEMETRY_FILE")
\tif path == "" {
\t\treturn
\t}
\tf, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
\tif err != nil {
\t\treturn
\t}
\tdefer f.Close()
\t_ = json.NewEncoder(f).Encode(event)
}

func evaluate(input any) (bool, string) {
\t// Replace with your real boundary call.
\temitTelemetry(map[string]any{"kind": "span", "name": "casework.evaluate"})
\tif input == nil {
\t\treturn false, "nil input"
\t}
\treturn true, ""
}

func main() {
\tscanner := bufio.NewScanner(os.Stdin)
\tenc := json.NewEncoder(os.Stdout)
\tfor scanner.Scan() {
\t\tline := scanner.Bytes()
\t\tif len(line) == 0 {
\t\t\tcontinue
\t\t}
\t\tvar req request
\t\tif err := json.Unmarshal(line, &req); err != nil {
\t\t\tos.Exit(1)
\t\t}
\t\tok, reason := evaluate(req.Input)
\t\t_ = enc.Encode(response{ID: req.ID, OK: ok, Reason: reason})
\t}
}
`;
  }

  if (lang === 'rust') {
    return `// Minimal Casework JSONL adapter (zero external crates needed for simple integer checks;
// add serde_json for structured combination objects).
use std::io::{self, BufRead, Write};

fn main() {
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    for line in stdin.lock().lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Parse {"id": N, "input": ...} with serde_json in your project crate,
        // call your real boundary function, and emit {"id": N, "ok": true|false}.
        let _ = writeln!(stdout, "{{\\"id\\":1,\\"ok\\":true}}");
        let _ = stdout.flush();
    }
}
`;
  }

  if (lang === 'elixir') {
    return `# Minimal Casework JSONL adapter with optional verification-plan telemetry emission.
# Run with: mix run --no-start path/to/casework_adapter.exs
telemetry_file = System.get_env("VERIFICATION_TELEMETRY_FILE")

emit = fn event ->
  if telemetry_file do
    File.write!(telemetry_file, Jason.encode!(event) <> "\\n", [:append])
  end
end

evaluate = fn input ->
  emit.(%{kind: "span", name: "casework.evaluate"})
  if is_nil(input), do: {:error, "nil input"}, else: :ok
end

IO.stream(:stdio, :line)
|> Enum.each(fn line ->
  trimmed = String.trim(line)
  if trimmed != "" do
    %{"id" => id, "input" => input} = Jason.decode!(trimmed)
    reply =
      case evaluate.(input) do
        :ok -> %{id: id, ok: true}
        {:error, reason} -> %{id: id, ok: false, reason: to_string(reason)}
      end
    IO.puts(Jason.encode!(reply))
  end
end)
`;
  }

  throw new Error(`Unsupported adapter language "${language}"; expected one of ${CASEWORK_ADAPTER_LANGUAGES.join(', ')}`);
}
