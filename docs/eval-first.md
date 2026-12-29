# Eval first

Add the eval before you build the feature. This page is for every bot in the fleet.

## What an eval is

An eval is three things ([evaldriven.org](https://evaldriven.org/)):

- **Dataset:** fixed cases. Same input every run.
- **Grader:** code that scores each result as pass or fail.
- **Harness:** the test that feeds the cases to the feature and applies the grader.

## The 6 steps

1. **Write the cases.** Put them in `dataset.json`. Include a broken case: a fake or damaged feature that must fail.
2. **Write the grader.** Make it deterministic. Seed any randomness. Use no network, model calls or live Hub in `bun run evals`.
   Use a model judge only for taste. Run it by hand, apart from `bun run evals`. Report `n` and a 95% Wilson interval.
3. **Pick the threshold.** Write the number and the reason in `README.md`.
4. **Watch it fail** on the broken case. A grader that never fails proves nothing.
5. **Build the feature** until it passes. Do not lower the threshold to get there.
6. **Run it on the exact head.** The maker runs `cd bun && bun run evals` on the PR's exact head SHA and puts the result in the PR. The reviewer reruns it on the same SHA before an ACCEPT. Exit code 0 means every eval passed; any other code means a failure.

Run your own file while you work:

```sh
cd bun && bun run test evals/<name>/<name>.eval.test.ts
```

Tests use a temp `TERNBOT_DIR`. Never point an eval at live data.

## Folder layout

```text
bun/evals/<name>/
  dataset.json           fixed cases, including the broken one
  <name>.eval.test.ts    harness and grader
  README.md              15 lines max: threshold and why
```

## Every manual review is a missing eval

A reviewer gives the same verdict twice? Turn it into a rule test.
The next run then checks it, and nobody has to.
Example: `bun/evals/proof-rules.eval.test.ts`.

## Examples in TernBot

- `bun/evals/draft-persistence/`: drafts and unsent messages survive a Hub restart.
- `bun/evals/routing-delivery/`: each accepted message arrives exactly once, and refusals return the right error.
- `bun/evals/approvals/`: which commands get an approval card. 13 outward commands are known misses (see its README).
- `bun/evals/rule-optimizer/`: repeated corrections are found, and one-off noise is limited.
