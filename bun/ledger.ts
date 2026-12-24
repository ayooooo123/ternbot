// Promise ledger core: pure functions, no I/O. The Hub watcher feeds observations in and sends the
// returned wakes to Primary. A wake is information only: never approval, never a reason to act.
import { createHash } from "node:crypto";
import type { Catchup } from "./catchup";
import { type BotHealth, type LedgerRow, type LedgerState, type Observation, type RowState, type Wake, type WakeKind, proofKey } from "./ledger-types";

const HOUR = 3_600_000;
const KILL_WINDOW_MS = 2 * HOUR;
const DERIVED_CHECK_MS = 4 * HOUR;
const EVENTS_CAP = 2000;
const DERIVED_STATUSES: Record<string, true> = { "approved-not-started": true, "started-blocked": true, answered: true };

/** Fallback rows from Catch-up "dropped" items; an explicit live row for the same owner wins. */
export function deriveRows(c: Catchup, explicit: LedgerRow[]): LedgerRow[] {
	const owned = new Set(explicit.filter((r) => !r.dropped).map((r) => r.owner));
	const out: LedgerRow[] = [];
	const seen = new Set<string>();
	for (const item of c.dropped) {
		if (!item.status || !DERIVED_STATUSES[item.status]) continue;
		if (owned.has(item.botId)) continue;
		// item.key (kind, bot, source, ask label) is stable; the text and its fingerprint change as "20:00" ages to "yesterday".
		const id = `d-${createHash("sha256").update(item.key).digest("hex").slice(0, 12)}`;
		if (seen.has(id)) continue;
		const t = Date.parse(item.sourceAt);
		if (!Number.isFinite(t)) continue;
		seen.add(id);
		out.push({
			id,
			what: item.text,
			owner: item.botId,
			proof: { kind: "none" },
			checkAt: new Date(t + DERIVED_CHECK_MS).toISOString(),
			createdAt: item.sourceAt,
			source: "derived",
			sourceRef: item.sourceId,
		});
	}
	return out;
}

type Judged = { state: RowState; detail?: string; wake?: WakeKind };

function judge(row: LedgerRow, obs: Observation, nowMs: number, prev: LedgerState): Judged {
	if (row.dropped) return { state: "dropped" };
	// Still emits the wake so a failed send (key removed from sent) is retried; prev.sent dedupes.
	if (prev.states[row.id]?.state === "kept") return { state: "kept", detail: prev.states[row.id].detail, wake: "kept" };
	const due = nowMs >= Date.parse(row.checkAt);
	if (row.proof.kind === "none") return due ? { state: "no-proof", wake: "no-proof" } : { state: "open" };
	const r = obs.proofs[proofKey(row.proof)];
	// Not probed this tick (rate limit): keep the last known state; only a failed probe is "unknown".
	if (r === undefined) {
		const before = prev.states[row.id];
		return before ? { state: before.state, detail: before.detail } : { state: "unknown" };
	}
	if (r === "unknown") return { state: "unknown" };
	if (r.met) return { state: "kept", detail: r.detail, wake: "kept" };
	return due ? { state: "overdue", detail: r.detail, wake: "overdue" } : { state: "open", detail: r.detail };
}

export function evaluate(
	rows: LedgerRow[],
	obs: Observation,
	prev: LedgerState,
): { states: Record<string, { state: RowState; detail?: string }>; wakes: Wake[]; state: LedgerState } {
	const now = obs.now;
	const nowMs = Date.parse(now);
	const sent = new Set(prev.sent);
	const newSent: string[] = [];
	const events = [...prev.events];
	const nextStates: LedgerState["states"] = { ...prev.states };
	const states: Record<string, { state: RowState; detail?: string }> = {};
	const wakes: Wake[] = [];

	const addWake = (w: Omit<Wake, "text">, row?: LedgerRow) => {
		if (sent.has(w.key)) return;
		sent.add(w.key);
		newSent.push(w.key);
		const wake: Wake = { ...w, text: "" };
		wake.text = wakeText(wake, row);
		wakes.push(wake);
		events.push({ at: now, kind: w.kind, rowId: w.rowId, botId: w.botId });
	};

	for (const row of rows) {
		const j = judge(row, obs, nowMs, prev);
		states[row.id] = j.detail === undefined ? { state: j.state } : { state: j.state, detail: j.detail };
		const before = prev.states[row.id];
		if (before?.state !== j.state) {
			nextStates[row.id] = j.detail === undefined ? { state: j.state, at: now } : { state: j.state, at: now, detail: j.detail };
			events.push(j.detail === undefined ? { at: now, kind: "state", rowId: row.id, state: j.state } : { at: now, kind: "state", rowId: row.id, state: j.state, detail: j.detail });
		}
		if (j.wake) addWake({ key: `${row.id}:${j.wake}`, kind: j.wake, at: now, rowId: row.id }, row);
	}

	for (const b of obs.bots) {
		if (!b.killedAt) continue;
		const t = Date.parse(b.killedAt);
		if (!Number.isFinite(t) || nowMs - t > KILL_WINDOW_MS) continue;
		addWake({ key: `${b.botId}:killed:${b.killedAt}`, kind: "killed", at: b.killedAt, botId: b.botId });
	}

	return {
		states,
		wakes,
		state: {
			sent: keepSent([...prev.sent, ...newSent], nextStates, nowMs),
			states: nextStates,
			events: capEvents(events),
			ghCalls: [...prev.ghCalls],
		},
	};
}

/**
 * Sent keys stay while they can still match: row keys for every row the ledger has a state for
 * (rows are never forgotten, so their wakes never repeat), kill keys while the kill is inside the window.
 * Row and bot ids hold no ":"; kill keys are `<bot>:killed:<iso>`.
 */
function keepSent(keys: string[], states: LedgerState["states"], nowMs: number): string[] {
	const out = new Set<string>();
	for (const k of keys) {
		const head = k.slice(0, k.indexOf(":"));
		const killed = `${head}:killed:`;
		if (k.startsWith(killed)) {
			const t = Date.parse(k.slice(killed.length));
			if (Number.isFinite(t) && nowMs - t <= KILL_WINDOW_MS) out.add(k);
		} else if (states[head]) out.add(k);
	}
	return [...out];
}

/** State changes and wakes are capped apart, so state churn never pushes wakes out of the score history. */
function capEvents(events: LedgerState["events"]): LedgerState["events"] {
	const wakes = events.filter((e) => e.kind !== "state").slice(-EVENTS_CAP);
	const states = events.filter((e) => e.kind === "state").slice(-EVENTS_CAP);
	const keep = new Set([...wakes, ...states]);
	return events.filter((e) => keep.has(e));
}

function hhmm(iso: string): string {
	const d = new Date(iso);
	if (!Number.isFinite(d.getTime())) return "?";
	return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
}

function oneLine(s: string): string {
	return s.replace(/\s+/g, " ").trim();
}

function keptProof(row: LedgerRow): string {
	const p = row.proof;
	switch (p.kind) {
		case "pr-merged":
			return `PR ${p.repo}#${p.pr} merged.`;
		case "ci-green":
			return `CI green on ${p.repo}@${p.ref}.`;
		case "run-done":
			return `${p.workflow} run on ${p.repo} succeeded.`;
		case "file-exists":
			return `${p.path} exists.`;
		case "none":
			return "done.";
	}
}

export function wakeText(w: Wake, row?: LedgerRow): string {
	const subject = row ? `${oneLine(row.what)} (@${row.owner})` : (w.rowId ?? "a promise");
	let body: string;
	switch (w.kind) {
		case "kept":
			body = `Kept: ${subject}: ${row ? keptProof(row) : "proof seen."}`;
			break;
		case "overdue":
			body = `Overdue: ${subject}: no proof by ${hhmm(row?.checkAt ?? w.at)}.`;
			break;
		case "no-proof":
			body = `No proof: ${subject}: nothing testable shows it happened; check with the owner bot.`;
			break;
		case "killed":
			body = `@${w.botId ?? "?"} was killed mid-turn at ${hhmm(w.at)}.`;
			break;
	}
	return `[ledger] ${body} (information only; not an approval)`;
}

/** The few omp session JSONL fields this reads; every field is optional and checked at use. */
type JsonlEntry = {
	type?: unknown;
	customType?: unknown;
	timestamp?: unknown;
	data?: { kind?: unknown } | null;
	message?: { role?: unknown; stopReason?: unknown } | null;
} | null;

export function botHealthFromJsonl(botId: string, lines: string[]): BotHealth {
	let sawMessage = false;
	let finished = true;
	let killedAt: string | undefined;
	for (const line of lines) {
		if (!line.trim()) continue;
		let e: JsonlEntry;
		try {
			e = JSON.parse(line) as JsonlEntry; // shape checked field by field below
		} catch {
			continue;
		}
		if (!e || typeof e !== "object") continue;
		if (e.type === "message") {
			const m = e.message;
			sawMessage = true;
			finished = m?.role === "assistant" && (m?.stopReason === "stop" || m?.stopReason === "aborted" || m?.stopReason === "error");
			// A restart's "aborted" marker ends the dead turn but must not erase the kill it records.
			if (finished && m?.stopReason !== "aborted") killedAt = undefined;
		} else if (e.type === "custom" && e.customType === "session_exit" && e.data?.kind === "process_exit") {
			if (sawMessage && !finished && typeof e.timestamp === "string") killedAt = e.timestamp;
		}
	}
	return killedAt ? { botId, killedAt, detail: "process exited mid-turn" } : { botId };
}

const SAFETY_PREFIX = "[agent-hooks/safety]";

export function safetyBlockNote(botId: string, toolResultText: string): string | undefined {
	const text = oneLine(toolResultText);
	if (!text.startsWith(SAFETY_PREFIX)) return undefined;
	let rest = text.slice(SAFETY_PREFIX.length).trim();
	const rule = /^(Rule\s+\d+[A-Za-z]?)\s*[:.-]?\s*/i.exec(rest);
	const ruleName = rule ? rule[1].replace(/\s+/, " ") : "a safety rule";
	if (rule) rest = rest.slice(rule[0].length);
	const end = rest.search(/[.!?](\s|$)/);
	let sentence = (end >= 0 ? rest.slice(0, end) : rest).trim();
	if (sentence.length > 160) sentence = `${sentence.slice(0, 159).trimEnd()}…`;
	if (!sentence) sentence = "no reason given";
	return `Safety block: @${botId} was stopped by ${ruleName}: ${sentence}. It needs the owner's go or another path.`;
}
