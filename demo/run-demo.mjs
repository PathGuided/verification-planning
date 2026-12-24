// Offline walkthrough: no API key, no network, nothing executed from the plans.
import { readFileSync } from 'node:fs';
import { RECEIPT_TYPES, renderPlan, validatePlan } from '../src/index.mjs';

const COMMIT = '9d1c4e7a52b8f0364ae1c97d5b20f8e6413a7c05';
const load = name => JSON.parse(readFileSync(new URL(`../examples/invoice-export/${name}`, import.meta.url), 'utf8'));
const heading = text => console.log(`\n${text}\n${'-'.repeat(text.length)}`);

heading('1. A plan written before the code: each claim names how it could be false');
const plan = load('plan.json');
const { counts } = validatePlan(plan);
for (const claim of plan.claims) {
  const failure = plan.failureHypotheses.find(item => item.id === claim.failureHypotheses[0]);
  const gate = plan.gates.find(item => item.id === claim.gates[0]);
  console.log(`${claim.statement}\n  could be false if  ${failure.statement}\n  caught by          ${gate.title} (${RECEIPT_TYPES.find(type => type.id === gate.type).label.toLowerCase()})`);
}
console.log(`\nValid: ${counts.claims} claims, ${counts.failureHypotheses} failure hypotheses, ${counts.gates} checks.`);

heading('2. The same plan with five mistakes: the validator names each one');
for (const { at, message } of validatePlan(load('broken.json')).problems) console.log(`${at}: ${message}`);

heading('3. After a run: what needs a look comes first');
console.log(renderPlan(load('filled.json'), { commit: COMMIT }));
