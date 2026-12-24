#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { RECEIPT_TYPES, renderPlan, validatePlan } from './index.mjs';

const USAGE = `usage:
  verification-plan validate <plan.json>...
  verification-plan show <plan.json> [--commit <sha>]
  verification-plan types`;

function run(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { commit: { type: 'string' } } });
  const [action, ...files] = positionals;
  if (action === 'types' && !files.length) {
    for (const type of RECEIPT_TYPES) console.log(`${type.id}\n  shows          ${type.shows}\n  does not show  ${type.limit}`);
    return 0;
  }
  if (!(action === 'validate' && files.length) && !(action === 'show' && files.length === 1)) {
    console.error(USAGE);
    return 2;
  }
  let failed = false;
  for (const file of files) {
    const plan = JSON.parse(readFileSync(file, 'utf8'));
    const { ok, problems, counts } = validatePlan(plan);
    if (!ok) {
      failed = true;
      console.error(`${file}: ${problems.length} problem${problems.length === 1 ? '' : 's'}`);
      for (const { at, message } of problems) console.error(`  ${at}: ${message}`);
    } else if (action === 'show') console.log(renderPlan(plan, { commit: values.commit ?? null }));
    else console.log(`${file}: valid (${counts.requirements} requirements, ${counts.claims} claims, ${counts.failureHypotheses} failure hypotheses, ${counts.gates} gates)`);
  }
  return failed ? 1 : 0;
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
