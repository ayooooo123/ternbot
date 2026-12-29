// Routing/delivery eval: every message reaches the right bot exactly once, refusals refuse, no hop > 1.
// The real send path is a socket handler in extension.ts; this drives its pure parts instead:
// resolveTarget/checkForward/forwardText (forward.ts), the real inbox (inbox.ts, temp TERNBOT_DIR)
// and isDuplicateSend, the retry check the "prompt" handler calls. No sockets, no randomness.
import { expect, test } from "bun:test";
import { isDuplicateSend } from "../../extension.ts";
import { checkForward, forwardHop, forwardText, resolveTarget } from "../../forward.ts";
import { type InboxEntry, loadInbox, pushInbox, settleInbox } from "../../inbox.ts";
import type { TernBotRecord, TernBotRegistryFile } from "../../types.ts";
import data from "./dataset.json";

type Case = {
	name: string;
	kind: "send" | "forward";
	from: string;
	to: string;
	text: string;
	clientId: string;
	attachments?: string[];
	sends?: number;
	arrivedBeforeRetry?: boolean;
	expect: string;
};
type Delivery = { bot: string; clientId: string; text: string; attachments: string[]; seq: number; settled: boolean };
type Push = typeof pushInbox;
type RunResult = { outcome: Map<string, string>; deliveries: Delivery[] };
type DupRule = (arrived: Set<string>, botKey: string, clientId: string) => boolean;

const THRESHOLD = 1; // 100% exactly-once: see README.

const reg = {
	version: 1,
	primary: { sessionId: "p", cwd: "~", ternSession: "TernBot" },
	bots: Object.fromEntries(
		data.bots.map((id) => [id, { id, name: id, icon: "", color: "", preset: "custom", role: id, cwd: "~", sessionId: `s-${id}`, ternSession: "TernBot", library: [], createdAt: "", updatedAt: "" } as TernBotRecord]),
	),
} as unknown as TernBotRegistryFile;

let runNo = 0;

// Never deletes anything: each run writes fresh inbox keys under the guarded temp TERNBOT_DIR.
function run(cases: Case[], isDup: DupRule, push: Push = pushInbox): RunResult {
	const run_ = ++runNo;
	const arrived = new Map<string, Set<string>>();
	const outcome = new Map<string, string>();
	const deliveries: Delivery[] = [];
	const boxes = new Map<string, string>();
	let seq = 0;
	const record = (bot: string, e: InboxEntry, settled: boolean) =>
		deliveries.push({ bot, clientId: e.clientId ?? "", text: e.text, attachments: (e.attachments ?? []).map((a) => a.path), seq: Number(e.id), settled });
	for (const c of cases) {
		const target = resolveTarget(c.to, reg);
		const atts = c.attachments ?? [];
		const err = c.kind === "forward" ? checkForward(c.from, target, c.text, atts.length) : target ? null : "unknown_target";
		if (err || !target) {
			outcome.set(c.name, err ?? "unknown_target");
			continue;
		}
		const text = c.kind === "forward" ? forwardText(c.from, c.text) : c.text;
		const box = `eval-routing-${run_}-${target.id}`;
		boxes.set(box, target.id);
		const seen = arrived.get(target.id) ?? new Set<string>();
		arrived.set(target.id, seen);
		let first = "";
		for (let attempt = 0; attempt < (c.sends ?? 1); attempt++) {
			if (isDup(seen, box, c.clientId)) {
				first ||= "duplicate";
				continue;
			}
			first ||= "delivered";
			push(box, {
				id: String(++seq), from: c.from, text, attribution: c.from === "hub" ? "user" : "agent",
				clientId: c.clientId, match: text, at: "2026-01-01T00:00:00.000Z",
				...(atts.length ? { attachments: atts.map((path) => ({ path })) as never } : {}),
			});
			// Sender times out after the bot already has it: the text lands in the session before the retry.
			if (c.arrivedBeforeRetry) {
				const gone = settleInbox(box, text);
				if (gone) {
					record(target.id, gone, true);
					if (gone.clientId) seen.add(gone.clientId);
				}
			}
		}
		outcome.set(c.name, first);
	}
	// Graded from what the inbox actually persisted or settled, not from what was pushed.
	for (const [box, bot] of boxes) for (const e of loadInbox(box)) record(bot, e, false);
	return { outcome, deliveries };
}

/** Returns the failing case names; empty means every case is exactly-once, routed and guarded. */
function grade(cases: Case[], r: RunResult): string[] {
	const fails: string[] = [];
	for (const c of cases) {
		const got = r.outcome.get(c.name);
		const target = resolveTarget(c.to, reg)?.id;
		const mine = r.deliveries.filter((d) => d.clientId === c.clientId);
		const ok =
			got === c.expect &&
			mine.every((d) => d.bot === target && forwardHop(d.text) <= 1 && d.attachments.join("|") === (c.attachments ?? []).join("|")) &&
			(c.expect === "delivered" || c.expect === "duplicate" ? mine.length === 1 : mine.length === 0);
		if (!ok) fails.push(`${c.name}: got ${got}, ${mine.length} deliveries`);
	}
	// Held entries keep send order per bot.
	const held = r.deliveries.filter((d) => !d.settled);
	for (const [i, d] of held.entries()) {
		const prev = held.slice(0, i).findLast((p) => p.bot === d.bot);
		if (prev && prev.seq > d.seq) fails.push(`order: ${d.clientId} before ${prev.clientId} at ${d.bot}`);
	}
	return fails;
}

const cases = data.cases as Case[];

test(`routing-delivery: >= ${THRESHOLD * 100}% exactly-once over ${cases.length} cases`, () => {
	expect(cases.length).toBeGreaterThanOrEqual(30);
	const fails = grade(cases, run(cases, isDuplicateSend));
	expect(fails).toEqual([]);
	expect((cases.length - fails.length) / cases.length).toBeGreaterThanOrEqual(THRESHOLD);
});

test("grader catches a broken dedup (retries re-sent)", () => {
	const fails = grade(cases, run(cases, () => false));
	expect(fails.some((f) => f.startsWith("retry-arrived-0:"))).toBe(true);
	expect(fails.some((f) => f.startsWith("dup-b:"))).toBe(true);
});

test("grader catches a hop-2 forward", () => {
	const r = run(cases, isDuplicateSend);
	const d = r.deliveries.find((x) => x.clientId === "c17")!;
	d.text = `[Forwarded from @x (hop=2)]\n${d.text}`;
	expect(grade(cases, r)).toContain("fwd-0: got delivered, 1 deliveries");
});

test("grader catches a dropped inbox entry and a stripped attachment", () => {
	const drop: Push = (key, e) => (e.clientId === "c13" ? undefined : pushInbox(key, e));
	expect(grade(cases, run(cases, isDuplicateSend, drop))).toContain("att-0: got delivered, 0 deliveries");
	const strip: Push = (key, e) => pushInbox(key, e.clientId === "c15" ? { ...e, attachments: undefined } : e);
	expect(grade(cases, run(cases, isDuplicateSend, strip))).toContain("fwd-att: got delivered, 1 deliveries");
});
