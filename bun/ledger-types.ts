// Shared types for the promise ledger: what the owner asked for or approved, who owns it, and the
// observable event that proves it is done. A wake tells Primary something changed. It is information
// only: it never counts as approval and never starts a merge, release, deploy or send.

/** The observable event that proves a promise is kept. */
export type Proof =
	/** A pull request is merged. `repo` is "owner/name". */
	| { kind: "pr-merged"; repo: string; pr: number }
	/** Every check run on the head of `ref` (branch or SHA) finished with success. */
	| { kind: "ci-green"; repo: string; ref: string }
	/** A run of `workflow` (file name, e.g. "release-ffi.yml") created after the row finished with success. */
	| { kind: "run-done"; repo: string; workflow: string }
	/** A local file or directory exists (non-empty when `minBytes` is set). */
	| { kind: "file-exists"; path: string; minBytes?: number }
	/** Nothing a watcher can test. Such a row is never "kept". */
	| { kind: "none" };

export type RowState =
	/** Waiting for the proof; check time not reached. */
	| "open"
	/** The proof event happened. */
	| "kept"
	/** The check time passed and the proof does not exist. */
	| "overdue"
	/** No testable proof: never kept; wakes once at the check time. */
	| "no-proof"
	/** The probe could not answer (gh failed, rate limit, unreadable). Never wakes, never "overdue". */
	| "unknown"
	/** Primary or the owner dropped it. */
	| "dropped";

export interface LedgerRow {
	/** Stable id: "p-<8 hex>" for explicit rows, "d-<catchup fingerprint>" for derived ones. */
	id: string;
	/** One plain line: what the owner asked for or approved. */
	what: string;
	/** Bot id that owns the work ("primary" allowed). */
	owner: string;
	proof: Proof;
	/** ISO time: when the watcher next judges "no progress". */
	checkAt: string;
	createdAt: string;
	/** "explicit" rows come from `cli.ts promise add`; "derived" ones from Catch-up items (fallback). */
	source: "explicit" | "derived";
	/** Feed item id or JSONL pointer the row came from, for score links. */
	sourceRef?: string;
	/** Explicit rows only: set by `cli.ts promise drop`. */
	dropped?: boolean;
}

/** runtime/promises.json: written only by the CLI (`promise add|drop`). */
export interface PromisesFile {
	rows: LedgerRow[];
}

/** One probe answer. "unknown" when the probe failed or was skipped by the rate limit. */
export type ProofResult = { met: true; at?: string; detail?: string } | { met: false; detail?: string } | "unknown";

/** Per-bot health read from local files only (runtime record, pid, session JSONL tail). */
export interface BotHealth {
	botId: string;
	/** The bot's process exited while a turn was unfinished. `at` = exit time. */
	killedAt?: string;
	/** Detail for the wake text, e.g. "process exited mid-turn". */
	detail?: string;
}

/** Everything the watcher saw in one tick. */
export interface Observation {
	now: string;
	/** Keyed by `proofKey(proof)`. Missing key = not probed this tick (treated as "unknown"). */
	proofs: Record<string, ProofResult>;
	bots: BotHealth[];
}

export type WakeKind = "kept" | "overdue" | "no-proof" | "killed";

export interface Wake {
	/** Dedupe key: one wake per change, never repeated (row id or bot id + kind + event time). */
	key: string;
	kind: WakeKind;
	at: string;
	rowId?: string;
	botId?: string;
	/** One plain line for Primary. Must say it is information only. */
	text: string;
}

/** runtime/ledger-state.json: written only by the Hub watcher. */
export interface LedgerState {
	/** Wake keys already sent. */
	sent: string[];
	/** Last judged state per row id, for score history. */
	states: Record<string, { state: RowState; at: string; detail?: string }>;
	/** Append-only history the weekly score reads (capped to the last 2000 entries). */
	events: Array<{ at: string; kind: WakeKind | "state"; rowId?: string; botId?: string; state?: RowState; detail?: string }>;
	/** gh budget: ISO times of recent gh calls (rate limit window). */
	ghCalls: string[];
}

export function proofKey(p: Proof): string {
	switch (p.kind) {
		case "pr-merged":
			return `pr:${p.repo}#${p.pr}`;
		case "ci-green":
			return `ci:${p.repo}@${p.ref}`;
		case "run-done":
			return `run:${p.repo}/${p.workflow}`;
		case "file-exists":
			return `file:${p.path}`;
		case "none":
			return "none";
	}
}

export function emptyLedgerState(): LedgerState {
	return { sent: [], states: {}, events: [], ghCalls: [] };
}
