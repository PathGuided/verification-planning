# Examples

These plans describe an invented feature, a monthly invoice export. No product, customer or result here is real.

| File | What it shows |
| --- | --- |
| [`plan.json`](invoice-export/plan.json) | A valid plan: five claims, how each could be false, and the check that would catch it. |
| [`filled.json`](invoice-export/filled.json) | The same plan after a run, with one failure, one stale result and one pass that says nothing. |
| [`broken.json`](invoice-export/broken.json) | The same plan with five deliberate mistakes for the validator to report. |

```sh
node src/cli.mjs validate examples/invoice-export/plan.json
node src/cli.mjs validate examples/invoice-export/broken.json   # exits 1
node src/cli.mjs show examples/invoice-export/filled.json --commit 9d1c4e7a52b8f0364ae1c97d5b20f8e6413a7c05
```
