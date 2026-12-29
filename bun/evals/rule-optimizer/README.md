# rule-optimizer eval

Fixed synthetic feeds (`feeds/`, 71 rows over 7+ days, `now` pinned in `dataset.json`): 4 planted repeated
corrections (2-4 lines each; `bun-covered` is already in `feeds/insights/primary.md`), 4 one-off corrections,
45 neutral lines, 7 forwards/pastes/bot lines and 3 lines older than 7 days.

In `bun run evals` (`rule-optimizer.eval.test.ts`, deterministic):
- Filter recall = 100% of planted lines: a missed line can never become a rule, so any miss is a real loss.
- Precision >= 0.6: the model step tolerates some noise, but below 0.6 one-offs outnumber repeats and
  grouping cost and false groups grow; 0.6 leaves room for the one-off decoys (current: 12/15 = 0.80).
- Zero forwards/pastes and zero out-of-window lines: those are not the owner's words this week.
- `validate` returns at most 3 proposals and only cites real in-window ids.
- A broken regex stub must make the grader fail.

Manual (`grouping.eval.ts`, uses omp, not in `bun run evals`): n=10 grouping runs; hit rate of the 3 uncovered groups
with a Wilson 95% interval, plus how often the covered group is wrongly proposed.
