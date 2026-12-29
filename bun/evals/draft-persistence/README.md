# draft-persistence

What: composer drafts (`savedDrafts`/`loadSavedDrafts` in hub.ts) and unsent messages (durable inbox, inbox.ts) survive a Hub restart.
Dataset: `dataset.json`, 23 fixed cases (emoji, newlines, CRLF, 10k chars, empty, attachments incl. a missing file, two bots, edit-after-send, duplicate texts).
Grader: save -> fresh read of the same temp dir -> restore; every draft and unsent message must equal the input byte-for-byte, keep order and cursor, with no duplicates. Empty drafts and missing attachment files are expected to be dropped.
Threshold: 100% of cases.
Why: one lost draft is the owner's top complaint class, and this code is deterministic, so there is no noise to allow for; any miss is a real bug.
Self-check: a broken restore that drops the last line must score below 100%.
Run: `cd bun && bun run test evals/draft-persistence/draft-persistence.eval.test.ts`
