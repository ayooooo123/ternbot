import { describe, expect, test } from "bun:test";
import type { Catchup, CatchupItem } from "./catchup";
import { botHealthFromJsonl, deriveRows, evaluate, safetyBlockNote, wakeText } from "./ledger";
import { type LedgerRow, type LedgerState, type ProofResult, type RowState, type Wake, emptyLedgerState, proofKey } from "./ledger-types";

// ---- synthetic JSONL helpers ----
const msg = (at: string, role: string, stopReason?: string) => JSON.stringify({ type: "message", timestamp: at, message: { role, stopReason, content: [{ type: "text", text: "synthetic" }] } });
const toolErr = (at: string, text: string) => JSON.stringify({ type: "message", timestamp: at, message: { role: "toolResult", isError: true, content: [{ type: "text", text }] } });
const exit = (at: string) => JSON.stringify({ type: "custom", customType: "session_exit", timestamp: at, data: { kind: "process_exit" } });

const DAY = "2026-12-01";
const T = (hms: string, day = DAY) => `${day}T${hms}Z`;

function row(p: Partial<LedgerRow> & Pick<LedgerRow, "id" | "owner" | "proof" | "checkAt" | "createdAt">): LedgerRow {
	return { what: "synthetic task", source: "explicit", ...p };
}

// ---- replay driver ----
interface ProofStep {
	key: string;
	at: string;
	result: ProofResult;
}
interface BotLine {
	botId: string;
	at: string;
	line: string;
}
interface Replay {
	rows: LedgerRow[];
	start: string;
	end: string;
	proofs?: ProofStep[];
	lines?: BotLine[];
	prev?: LedgerState;
}

const GH_KINDS = new Set(["pr-merged", "ci-green", "run-done"]);

function replay(r: Replay) {
	const startMs = Date.parse(r.start);
	const endMs = Date.parse(r.end);
	let state = r.prev ?? emptyLedgerState();
	const wakes: Array<{ tick: string; wake: Wake }> = [];
	const notes: string[] = [];
	let lastStates: Record<string, { state: RowState; detail?: string }> = {};
	const seenNoteLines = new Set<string>();
	const bots = [...new Set((r.lines ?? []).map((l) => l.botId))];
	for (let i = 0, t = startMs; t <= endMs; i++, t += 60_000) {
		const now = new Date(t).toISOString();
		const ghTick = i % 5 === 0;
		const rows = r.rows.filter((x) => Date.parse(x.createdAt) <= t);
		const proofs: Record<string, ProofResult> = {};
		for (const x of rows) {
			if (x.proof.kind === "none") continue;
			if (GH_KINDS.has(x.proof.kind) && !ghTick) continue; // rate limit: key missing = unknown
			const key = proofKey(x.proof);
			const steps = (r.proofs ?? []).filter((s) => s.key === key && Date.parse(s.at) <= t);
			if (steps.length) proofs[key] = steps[steps.length - 1].result;
		}
		const visible = (r.lines ?? []).filter((l) => Date.parse(l.at) <= t);
		// The bot's extension reports safety blocks from tool results as they appear.
		for (const l of visible) {
			if (seenNoteLines.has(l.line)) continue;
			seenNoteLines.add(l.line);
			let e;
			try {
				e = JSON.parse(l.line);
			} catch {
				continue;
			}
			if (e.message?.role === "toolResult" && e.message.isError) {
				const note = safetyBlockNote(l.botId, e.message.content[0].text);
				if (note) notes.push(note);
			}
		}
		const health = bots.map((b) => botHealthFromJsonl(b, visible.filter((l) => l.botId === b).map((l) => l.line)));
		const out = evaluate(rows, { now, proofs, bots: health }, state);
		for (const w of out.wakes) wakes.push({ tick: now, wake: w });
		state = out.state;
		lastStates = out.states;
	}
	return { wakes, notes, state, states: lastStates };
}

// ---- synthetic replays ----
describe("replays", () => {
	test("a. safety block reaches Primary once; release approval row stays quiet", () => {
		const approval = row({ id: "p-0000000a", owner: "rel", proof: { kind: "run-done", repo: "o/app", workflow: "release.yml" }, createdAt: T("01:28:00"), checkAt: T("01:28:00", "2026-12-02") });
		const lines: BotLine[] = [
			{ botId: "rel", at: T("01:29:00"), line: msg(T("01:29:00"), "user") },
			{ botId: "rel", at: T("01:46:50"), line: msg(T("01:46:50"), "assistant", "toolUse") },
			{ botId: "rel", at: T("01:47:16"), line: toolErr(T("01:47:16"), "[agent-hooks/safety] Rule 11: this command triggers a release workflow or a GitHub dispatch. Ask first.") },
			{ botId: "rel", at: T("01:47:30"), line: toolErr(T("01:47:30"), "Tool \"bash\" is blocked by tool policy.") },
			{ botId: "rel", at: T("01:48:10"), line: msg(T("01:48:10"), "assistant", "stop") },
		];
		const proofs: ProofStep[] = [{ key: proofKey(approval.proof), at: T("01:28:00"), result: { met: false } }];
		const r = replay({ rows: [approval], start: T("01:20:00"), end: T("17:48:00"), proofs, lines });
		expect(r.notes).toHaveLength(1);
		expect(r.notes[0]).toBe("Safety block: @rel was stopped by Rule 11: this command triggers a release workflow or a GitHub dispatch. It needs the owner's go or another path.");
		expect(r.wakes).toEqual([]);
		expect(["open", "unknown"]).toContain(r.states[approval.id].state);
	});

	test("b. CI already green: one kept wake at the first gh tick after the row", () => {
		const ci = row({ id: "p-0000000b", owner: "mgr", proof: { kind: "ci-green", repo: "o/native", ref: "main" }, createdAt: T("17:48:36"), checkAt: T("19:48:36") });
		const proofs: ProofStep[] = [{ key: proofKey(ci.proof), at: T("17:05:00"), result: { met: true, at: T("17:05:00") } }];
		const r = replay({ rows: [ci], start: T("17:00:00"), end: T("20:31:00"), proofs });
		expect(r.wakes.map((w) => [w.tick, w.wake.kind, w.wake.key])).toEqual([[T("17:50:00.000"), "kept", "p-0000000b:kept"]]);
		expect(Date.parse(r.wakes[0].tick) - Date.parse(ci.createdAt)).toBeLessThanOrEqual(5 * 60_000);
		expect(r.states[ci.id].state).toBe("kept");
	});

	test("c. bot killed mid-turn: one killed wake at the first tick after exit", () => {
		const lines: BotLine[] = [
			{ botId: "w1", at: T("15:51:03"), line: msg(T("15:51:03"), "assistant", "toolUse") },
			{ botId: "w1", at: T("16:26:19"), line: exit(T("16:26:19")) },
		];
		const r = replay({ rows: [], start: T("15:50:00"), end: T("17:48:00"), lines });
		expect(r.wakes.map((w) => [w.tick, w.wake.kind, w.wake.botId, w.wake.key])).toEqual([[T("16:27:00.000"), "killed", "w1", `w1:killed:${T("16:26:19")}`]]);
	});

	test("d. file never appears: one overdue wake at check time, even after the bot says done", () => {
		const f = row({ id: "p-0000000d", owner: "coder", proof: { kind: "file-exists", path: "/tmp/x/copy" }, createdAt: T("18:49:08"), checkAt: T("19:04:00") });
		const proofs: ProofStep[] = [{ key: proofKey(f.proof), at: T("18:45:00"), result: { met: false, detail: "missing" } }];
		const lines: BotLine[] = [
			{ botId: "coder", at: T("18:50:00"), line: msg(T("18:50:00"), "user") },
			{ botId: "coder", at: T("18:58:00"), line: msg(T("18:58:00"), "assistant", "stop") },
		];
		const r = replay({ rows: [f], start: T("18:45:00"), end: T("19:30:00"), proofs, lines });
		expect(r.wakes.map((w) => [w.tick, w.wake.kind, w.wake.rowId])).toEqual([[T("19:04:00.000"), "overdue", f.id]]);
		expect(r.states[f.id].state).toBe("overdue");

		const before = evaluate([f], { now: T("19:00:00"), proofs: { [proofKey(f.proof)]: { met: false } }, bots: [{ botId: "coder" }] }, emptyLedgerState());
		expect(before.states[f.id].state).toBe("open");
		expect(before.wakes).toEqual([]);
	});

	test("quiet day: zero wakes", () => {
		const k1 = row({ id: "p-000000k1", owner: "mgr", proof: { kind: "pr-merged", repo: "o/app", pr: 7 }, createdAt: T("06:00:00"), checkAt: T("09:00:00") });
		const k2 = row({ id: "p-000000k2", owner: "coder", proof: { kind: "file-exists", path: "/tmp/x/out" }, createdAt: T("06:00:00"), checkAt: T("09:00:00") });
		const pending = row({ id: "p-000000p1", owner: "mgr", proof: { kind: "ci-green", repo: "o/app", ref: "main" }, createdAt: T("08:00:00"), checkAt: T("08:00:00", "2026-12-02") });
		const derived = row({ id: "d-abc", owner: "w1", proof: { kind: "none" }, source: "derived", createdAt: T("21:00:00"), checkAt: T("01:00:00", "2026-12-02") });
		const prev: LedgerState = {
			...emptyLedgerState(),
			sent: ["p-000000k1:kept", "p-000000k2:kept"],
			states: { [k1.id]: { state: "kept", at: T("07:00:00") }, [k2.id]: { state: "kept", at: T("07:10:00") } },
		};
		const proofs: ProofStep[] = [
			{ key: proofKey(k1.proof), at: T("00:00:00"), result: { met: true } },
			{ key: proofKey(k2.proof), at: T("00:00:00"), result: { met: false } },
			{ key: proofKey(pending.proof), at: T("08:00:00"), result: "unknown" },
			{ key: proofKey(pending.proof), at: T("12:00:00"), result: { met: false } },
		];
		const lines: BotLine[] = [
			{ botId: "w1", at: T("09:00:00"), line: msg(T("09:00:00"), "user") },
			{ botId: "w1", at: T("09:10:00"), line: msg(T("09:10:00"), "assistant", "toolUse") },
			{ botId: "w1", at: T("09:11:00"), line: msg(T("09:11:00"), "toolResult") },
			{ botId: "w1", at: T("09:20:00"), line: msg(T("09:20:00"), "assistant", "stop") },
			{ botId: "w1", at: T("09:21:00"), line: exit(T("09:21:00")) },
			{ botId: "mgr", at: T("14:00:00"), line: msg(T("14:00:00"), "assistant", "stop") },
			{ botId: "mgr", at: T("14:00:05"), line: "{not json" },
			{ botId: "mgr", at: T("14:01:00"), line: exit(T("14:01:00")) },
		];
		const r = replay({ rows: [k1, k2, pending, derived], start: T("08:00:00"), end: T("23:55:00"), proofs, lines, prev }); // ends on a gh tick
		expect(r.wakes).toEqual([]);
		expect(r.states[k1.id].state).toBe("kept");
		expect(r.states[k2.id].state).toBe("kept");
		expect(r.states[pending.id].state).toBe("open");
		expect(r.states[derived.id].state).toBe("open");
	});
});

// ---- unit tests ----
describe("evaluate", () => {
	const ci = row({ id: "p-00000001", owner: "mgr", proof: { kind: "ci-green", repo: "o/app", ref: "main" }, createdAt: T("10:00:00"), checkAt: T("11:00:00") });

	test("unknown never wakes and is never overdue", () => {
		for (const proofs of [{}, { [proofKey(ci.proof)]: "unknown" as const }]) {
			const out = evaluate([ci], { now: T("15:00:00"), proofs, bots: [] }, emptyLedgerState());
			expect(out.states[ci.id].state).toBe("unknown");
			expect(out.wakes).toEqual([]);
		}
		const met = evaluate([ci], { now: T("15:00:00"), proofs: { [proofKey(ci.proof)]: { met: false } }, bots: [] }, emptyLedgerState());
		expect(met.states[ci.id].state).toBe("overdue");
	});

	test("a kill older than 2 h at first tick never wakes; a recent one does", () => {
		const out = evaluate([], { now: T("15:00:00"), proofs: {}, bots: [{ botId: "old", killedAt: T("12:59:00") }, { botId: "new", killedAt: T("14:30:00") }] }, emptyLedgerState());
		expect(out.wakes.map((w) => w.key)).toEqual([`new:killed:${T("14:30:00")}`]);
	});

	test("a re-tick after a wake does not repeat it", () => {
		const obs = { now: T("15:00:00"), proofs: { [proofKey(ci.proof)]: { met: false } as ProofResult }, bots: [] };
		const first = evaluate([ci], obs, emptyLedgerState());
		expect(first.wakes.map((w) => w.kind)).toEqual(["overdue"]);
		expect(first.state.sent).toContain(`${ci.id}:overdue`);
		const second = evaluate([ci], { ...obs, now: T("15:01:00") }, first.state);
		expect(second.wakes).toEqual([]);
		expect(second.state.events.filter((e) => e.kind === "overdue")).toHaveLength(1);
	});

	test("a kept wake whose send failed is retried on the next tick", () => {
		const obs = { now: T("10:30:00"), proofs: { [proofKey(ci.proof)]: { met: true } as ProofResult }, bots: [] };
		const first = evaluate([ci], obs, emptyLedgerState());
		expect(first.wakes.map((w) => w.key)).toEqual([`${ci.id}:kept`]);
		const failed = { ...first.state, sent: first.state.sent.filter((k) => k !== `${ci.id}:kept`) };
		const retry = evaluate([ci], { now: T("10:31:00"), proofs: {}, bots: [] }, failed);
		expect(retry.wakes.map((w) => w.key)).toEqual([`${ci.id}:kept`]);
		expect(evaluate([ci], { now: T("10:32:00"), proofs: {}, bots: [] }, retry.state).wakes).toEqual([]);
	});

	test("dropped rows and no-proof rows", () => {
		const none = row({ id: "d-x", owner: "w1", proof: { kind: "none" }, source: "derived", createdAt: T("10:00:00"), checkAt: T("14:00:00") });
		const gone = { ...ci, id: "p-00000002", dropped: true };
		const out = evaluate([none, gone], { now: T("14:00:00"), proofs: { [proofKey(ci.proof)]: { met: true } }, bots: [] }, emptyLedgerState());
		expect(out.states[gone.id].state).toBe("dropped");
		expect(out.states[none.id].state).toBe("no-proof");
		expect(out.wakes.map((w) => w.key)).toEqual(["d-x:no-proof"]);
	});
});

describe("botHealthFromJsonl", () => {
	const killed = [msg(T("10:00:00"), "user"), msg(T("10:01:00"), "assistant", "toolUse"), exit(T("10:02:00"))];
	test("exit mid-turn is a kill; a later finished turn clears it", () => {
		expect(botHealthFromJsonl("w1", killed).killedAt).toBe(T("10:02:00"));
		expect(botHealthFromJsonl("w1", [...killed, msg(T("11:00:00"), "user"), msg(T("11:05:00"), "assistant", "stop")]).killedAt).toBeUndefined();
	});
	test("exit after a finished turn is not a kill", () => {
		expect(botHealthFromJsonl("w1", [msg(T("10:00:00"), "assistant", "stop"), exit(T("10:02:00"))]).killedAt).toBeUndefined();
		expect(botHealthFromJsonl("w1", [msg(T("10:00:00"), "assistant", "toolUse"), exit(T("10:02:00"))]).killedAt).toBe(T("10:02:00"));
	});
	test("idle exit after a restart's aborted-turn marker is not a second kill", () => {
		const lines = [...killed, msg(T("10:05:00"), "assistant", "aborted"), exit(T("10:32:00"))];
		// The first kill stays (its wake key dedups); the idle exit at 10:32 is not a new kill.
		expect(botHealthFromJsonl("w1", lines).killedAt).toBe(T("10:02:00"));
		// The marker written 1 s after the kill must not hide it from the next tick.
		expect(botHealthFromJsonl("w1", [...killed, msg(T("10:02:01"), "assistant", "aborted")]).killedAt).toBe(T("10:02:00"));
		expect(botHealthFromJsonl("w1", [msg(T("10:00:00"), "assistant", "error"), exit(T("10:02:00"))]).killedAt).toBeUndefined();
	});
});

describe("evaluate over many ticks", () => {
	const pr = (n: number) => ({ kind: "pr-merged" as const, repo: "o/app", pr: n });
	const mk = (n: number) => row({ id: `p-${n}`, owner: "w1", proof: pr(n), createdAt: T("09:00:00"), checkAt: T("12:00:00") });

	test("more than 500 kept rows never re-send an old wake", () => {
		const rows = Array.from({ length: 600 }, (_, i) => mk(i + 1));
		const met = Object.fromEntries(rows.map((r) => [proofKey(r.proof), { met: true, detail: "PR merged" } as ProofResult]));
		const t1 = evaluate(rows, { now: T("10:00:00"), proofs: met, bots: [] }, emptyLedgerState());
		expect(t1.wakes).toHaveLength(600);
		const t2 = evaluate(rows, { now: T("10:01:00"), proofs: {}, bots: [] }, t1.state);
		const t3 = evaluate(rows, { now: T("10:02:00"), proofs: met, bots: [] }, t2.state);
		expect(t2.wakes.length + t3.wakes.length).toBe(0);
	});

	test("a tick without a probe keeps the last state and logs no state change", () => {
		const r = mk(1);
		const t1 = evaluate([r], { now: T("10:00:00"), proofs: { [proofKey(r.proof)]: { met: false, detail: "PR not merged" } }, bots: [] }, emptyLedgerState());
		const t2 = evaluate([r], { now: T("10:01:00"), proofs: {}, bots: [] }, t1.state);
		expect(t2.states[r.id].state).toBe("open");
		expect(t2.state.events.filter((e) => e.kind === "state")).toHaveLength(1);
		const t3 = evaluate([r], { now: T("10:02:00"), proofs: { [proofKey(r.proof)]: "unknown" }, bots: [] }, t2.state);
		expect(t3.states[r.id].state).toBe("unknown");
	});

	test("state churn never pushes a wake out of the history", () => {
		const prev: LedgerState = { ...emptyLedgerState(), events: [{ at: T("09:00:00"), kind: "kept", rowId: "p-old" }, ...Array.from({ length: 2500 }, (_, i) => ({ at: T("09:30:00"), kind: "state" as const, rowId: `p-${i}`, state: "open" as RowState }))] };
		const out = evaluate([], { now: T("10:00:00"), proofs: {}, bots: [] }, prev);
		expect(out.state.events.filter((e) => e.kind === "kept")).toHaveLength(1);
		expect(out.state.events.filter((e) => e.kind === "state")).toHaveLength(2000);
	});

	test("a kill key is forgotten only after its window, so a fresh kill still wakes", () => {
		const bots = [{ botId: "w1", killedAt: T("10:00:00") }];
		const t1 = evaluate([], { now: T("10:01:00"), proofs: {}, bots }, emptyLedgerState());
		expect(t1.wakes).toHaveLength(1);
		const t2 = evaluate([], { now: T("11:30:00"), proofs: {}, bots }, t1.state);
		expect(t2.wakes).toHaveLength(0);
		expect(t2.state.sent).toEqual(["w1:killed:2026-12-01T10:00:00Z"]);
		const t3 = evaluate([], { now: T("12:30:00"), proofs: {}, bots: [] }, t2.state);
		expect(t3.state.sent).toEqual([]);
	});
});

describe("safetyBlockNote", () => {
	test("tool-policy text is not a safety block", () => {
		expect(safetyBlockNote("w1", 'Tool "bash" is blocked by tool policy.\nReason: use read.')).toBeUndefined();
		expect(safetyBlockNote("w1", "[agent-hooks/safety] Rule 4: this deletes data. More text.")).toBe("Safety block: @w1 was stopped by Rule 4: this deletes data. It needs the owner's go or another path.");
	});
});

describe("deriveRows and wakeText", () => {
	const item = (p: Partial<CatchupItem>): CatchupItem => ({ key: "k", fingerprint: "f1", kind: "dropped", botId: "w1", project: "P", sourceId: "s1", sourceAt: T("10:00:00"), text: "P: thing approved, not started", status: "approved-not-started", ...p });
	const c = (dropped: CatchupItem[]): Catchup => ({ needs: [], dropped, moving: [], done: [] });

	test("derives fallback rows; explicit live row for the same owner wins", () => {
		const rows = deriveRows(c([item({}), item({ fingerprint: "f2", botId: "w2", status: "no-reply" })]), []);
		expect(rows).toEqual([{ id: rows[0].id, what: "P: thing approved, not started", owner: "w1", proof: { kind: "none" }, checkAt: T("14:00:00.000"), createdAt: T("10:00:00"), source: "derived", sourceRef: "s1" }]);
		const explicit = row({ id: "p-1", owner: "w1", proof: { kind: "none" }, createdAt: T("09:00:00"), checkAt: T("12:00:00") });
		expect(deriveRows(c([item({})]), [explicit])).toEqual([]);
		expect(deriveRows(c([item({})]), [{ ...explicit, dropped: true }])).toHaveLength(1);
	});

	test("a derived row keeps its id when its text ages from a clock time to 'yesterday'", () => {
		const [a] = deriveRows(c([item({ text: "P: approved 20:00, not started", fingerprint: "f1" })]), []);
		const [b] = deriveRows(c([item({ text: "P: approved yesterday, not started", fingerprint: "f9" })]), []);
		const [other] = deriveRows(c([item({ key: "k2" })]), []);
		expect(a.id).toBe(b.id);
		expect(a.id).not.toBe(other.id);
	});

	test("wake text is one information-only line", () => {
		const r = row({ id: "p-1", owner: "mgr", what: "ship it", proof: { kind: "pr-merged", repo: "o/app", pr: 3 }, createdAt: T("09:00:00"), checkAt: T("12:30:00") });
		const t = wakeText({ key: "p-1:overdue", kind: "overdue", at: T("13:00:00"), rowId: "p-1", text: "" }, r);
		expect(t).toBe("[ledger] Overdue: ship it (@mgr): no proof by 12:30 UTC. (information only; not an approval)");
		expect(wakeText({ key: "k", kind: "killed", at: T("16:26:19"), botId: "w1", text: "" })).toBe("[ledger] @w1 was killed mid-turn at 16:26 UTC. (information only; not an approval)");
	});
});
