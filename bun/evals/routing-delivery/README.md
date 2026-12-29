# routing-delivery

Fixed 34-message dataset: plain sends, retries after a sender timeout, duplicate clientIds,
forwards with attachments, re-forwards of `[Forwarded from` text, unknown and self targets.

Grader: each accepted message lands exactly once in the right bot's inbox, every refusal
returns its exact error, and no delivered text carries hop > 1.

Threshold: 100% exactly-once. A duplicate or a lost message is a wrong action, and the
code under test is deterministic (no model, no randomness), so any miss is a bug, not noise.

Scope: the socket handler in extension.ts is not driven; the eval calls its real pieces:
forward.ts, inbox.ts (temp dir) and `isDuplicateSend`, the handler's retry check.

Self-checks: a stubbed dedup and a hop-2 delivery must make the grader fail.
