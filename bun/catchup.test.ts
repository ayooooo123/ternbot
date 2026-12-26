import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CATCHUP_ICON,
	type Catchup,
	type CatchupItem,
	type CatchupThread,
	catchupByBot,
	catchupOpenTarget,
	catchupRows,
	computeCatchup,
	HYGIENE_ICON,
	readPrimaryLog,
} from "./catchup.ts";
import type { TernBotFeedItem } from "./types.ts";

const NOW = new Date("2026-03-10T12:00:00Z");
let seq = 0;
const at = (minAgo: number) => new Date(NOW.getTime() - minAgo * 60_000).toISOString();

function item(botId: string, side: "start" | "end", author: string, text: string, minAgo: number, extra: Partial<TernBotFeedItem> = {}): TernBotFeedItem {
	return { id: `m${++seq}`, botId, author, icon: "", side, text, ternSession: "s", createdAt: at(minAgo), ...extra };
}

function thread(botId: string, items: TernBotFeedItem[], state = "idle", activity?: string): CatchupThread {
	return { botId, name: botId, icon: "", state, activity, items };
}

const all = (c: Catchup) => [...c.needs, ...c.dropped, ...c.moving, ...c.done];

describe("catch-up Open and layout", () => {
	const row = (botId: string, sourceAt: string, extra: Partial<CatchupItem> = {}): CatchupItem => ({
		key: `${botId}-${sourceAt}`,
		fingerprint: "f",
		kind: "done",
		botId,
		project: botId,
		sourceId: "s",
		sourceAt,
		text: `${botId}: x`,
		...extra,
	});

	test("Open goes to the bot chat, or to the linked URL", () => {
		expect(catchupOpenTarget(row("alpha", at(5)))).toEqual({ kind: "bot", botId: "alpha" });
		expect(catchupOpenTarget(row("alpha", at(5), { sourceUrl: "https://example.test/pr/1" }))).toEqual({ kind: "url", href: "https://example.test/pr/1" });
	});

	test("rows group by bot, newest first", () => {
		const groups = catchupByBot([row("a", at(30)), row("b", at(10)), row("a", at(5)), row("b", at(60))]);
		expect(groups.map((g) => g.botId)).toEqual(["a", "b"]);
		expect(groups[0].items.map((i) => i.sourceAt)).toEqual([at(5), at(30)]);
		expect(groups[1].items.map((i) => i.sourceAt)).toEqual([at(10), at(60)]);
	});

	test("catch-up and hygiene icons differ", () => {
		expect(CATCHUP_ICON).not.toBe(HYGIENE_ICON);
	});
});
const LONG = "The widget build finished cleanly and all checks passed on the test branch.";

describe("dropped: answer not passed on", () => {
	const fwd = item("alpha", "end", "@primary → @alpha", "[Forwarded from @primary (hop=1)] From the owner: please check the widget build.", 120);
	const reply = item("alpha", "start", "@alpha", LONG, 100);

	test("forwarded ask with unreported reply -> one dropped item", () => {
		const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("alpha", [fwd, reply])] });
		expect(out.dropped).toHaveLength(1);
		expect(out.dropped[0].text).toMatch(/^Alpha: answer to your \d\d:\d\d ask not passed on$/);
		expect(out.dropped[0].status).toBe("not-passed-on");
		expect(out.dropped[0].sourceId).toBe(reply.id);
	});

	test("report that reached the Primary session -> none", () => {
		const dir = mkdtempSync(join(tmpdir(), "catchup-"));
		const path = join(dir, "primary.jsonl");
		const lines = [
			{ type: "message", timestamp: at(99), message: { role: "user", content: [{ type: "text", text: "[from @hub] [from @alpha] widget build done" }] } },
			{ type: "message", timestamp: at(98), message: { role: "assistant", content: [{ type: "toolCall", name: "x" }], stopReason: "toolUse" } },
		];
		writeFileSync(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
		const primaryLog = readPrimaryLog(path);
		expect(primaryLog.reports).toEqual([{ botId: "alpha", at: at(99) }]);
		const out = computeCatchup({ now: NOW, primaryLog, threads: [thread("primary", []), thread("alpha", [fwd, reply])] });
		expect(out.dropped).toHaveLength(0);
	});

	test("untagged hub report closes the item only when it matches the reply", () => {
		const prReply = item("alpha", "start", "@alpha", "I merged PR #47 into the plugin branch and checked both test messages.", 100);
		const input = { now: NOW, threads: [thread("primary", []), thread("alpha", [fwd, prReply])] };
		const match = { reports: [], finals: [], hubNotes: [{ at: at(99), text: "[from @hub] Job 1 done. PR #47 is in." }] };
		const other = { reports: [], finals: [], hubNotes: [{ at: at(99), text: "[from @hub] Unrelated status from somewhere." }] };
		expect(computeCatchup({ ...input, primaryLog: match }).dropped).toHaveLength(0);
		expect(computeCatchup({ ...input, primaryLog: other }).dropped).toHaveLength(1);
	});

	test("open item closes once a Primary final reply covers it", () => {
		const primaryLog = { reports: [], finals: [{ at: at(50), text: "The widget build finished cleanly; all checks passed." }] };
		const input = { primaryLog, threads: [thread("primary", []), thread("alpha", [fwd, reply])] };
		expect(computeCatchup({ ...input, now: new Date(NOW.getTime() - 60 * 60_000) }).dropped).toHaveLength(1);
		expect(computeCatchup({ ...input, now: NOW }).dropped).toHaveLength(0);
	});
});

describe("approval (rule A)", () => {
	const ask = item("beta", "start", "@beta", "**Waiting on you**\n- **#1041:** who may take the device for the test? Default: I wait.", 300);

	test("owner approving a different PR with shared words is not an approval", () => {
		const other = item("beta", "end", "You → @beta", "Approved: #1051 may take the device for the test run.", 200);
		const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("beta", [ask, other])] });
		expect(out.dropped.filter((d) => d.approvedBy)).toHaveLength(0);
		expect(out.needs).toHaveLength(1);
		expect(out.needs[0].status).toBe("waiting");
		expect(out.needs[0].approvedBy).toBeUndefined();
		expect(out.needs[0].answers?.some((a) => /yes/i.test(a.label))).toBe(false);
	});

	test("owner message naming the same PR after the ask -> approvedBy", () => {
		const ask2 = item("beta", "start", "@beta", "**Waiting on you**\n- **#1051:** may I merge the lint job? Default: I hold.", 300);
		const ok = item("beta", "end", "You → @beta", "yes, merge #1051", 200);
		const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("beta", [ask2, ok])] });
		expect(out.needs).toHaveLength(0);
		expect(out.dropped).toHaveLength(1);
		expect(out.dropped[0].status).toBe("approved-not-started");
		expect(out.dropped[0].approvedBy?.sourceId).toBe(ok.id);
		expect(out.dropped[0].text).toStartWith("Beta: #1051 merge approved");
	});

	test("approval is segment-scoped: a hold on one PR does not borrow another PR's yes", () => {
		const ask2 = item("beta", "start", "@beta", "**Waiting on you**\n- **#1041:** may I mark it ready? Default: I wait.\n- **#1051:** may I merge the lint job? Default: I hold.", 300);
		const msg = item("beta", "end", "You → @beta", "1. #1041: the device is offline, leave in draft\n2. #1051: yes, merge it", 200);
		const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("beta", [ask2, msg])] });
		const approved = out.dropped.filter((d) => d.approvedBy);
		expect(approved).toHaveLength(1);
		expect(approved[0].text).toStartWith("Beta: #1051 merge approved");
		expect(approved[0].approvedBy?.excerpt).toContain("#1051");
		expect(all(out).some((i) => i.text.includes("#1041") && i.approvedBy)).toBe(false);
	});

	test("an approval phrase written by a bot is not owner approval", () => {
		const ask4 = item("relay", "start", "@relay", "**Waiting on you**\n- **Redeploy:** may I redeploy the relay server? Default: I wait.", 300);
		const relayed = item("relay", "end", "@primary → @relay", "[Forwarded from @primary (hop=1)] From @scout (the owner already approved the relay server redeploy): go ahead.", 200);
		const botSays = item("relay", "start", "@relay", "Noted: the relay server redeploy, which the owner has approved, is next.", 150);
		const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("relay", [ask4, relayed, botSays])] });
		expect(all(out).some((i) => i.approvedBy)).toBe(false);
	});

	test("an approved action the bot started but is blocked on says so and why", () => {
		const ask6 = item("relay", "start", "@relay", "**Waiting on you**\n- **Redeploy:** may I redeploy the relay server? Default: I wait.", 400);
		const go = item("relay", "end", "You → @relay", "Redeploy the relay server: yes, go.", 300);
		const stuck = item("relay", "start", "@relay", "Started the relay server redeploy, but it is blocked on the peer check fix.", 200);
		const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("relay", [ask6, go, stuck])] });
		expect(out.dropped.map((d) => [d.status, d.text])).toContainEqual(["started-blocked", "Relay: redeploy started, blocked: the peer check fix"]);
		expect(out.dropped.some((d) => d.status === "approved-not-started")).toBe(false);
	});

	test("a re-asked engine release that Primary already approved as the ffi release never asks again", () => {
		const ask = item("tube", "start", "@tube", "**Waiting on you**\n- **Engine release:** may I cut the engine release? Default: I do not start it.", 900);
		const go = item("tube", "end", "@primary -> @tube", "[Forwarded from @primary (hop=1)] FFI RELEASE: GO NOW. The owner approved the native release; do not come back to ask.", 600);
		const reask = item("tube", "start", "@tube", "**Waiting on you**\n- **Engine release:** may I cut the engine release? Default: I do not start it.", 300);
		const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("tube", [ask, go, reask])] });
		expect(out.needs).toHaveLength(0);
		expect(out.dropped.map((d) => d.status)).toEqual(["approved-not-started"]);
		expect(all(out).some((i) => i.answers?.length)).toBe(false);
	});

	test("control: a real unanswered ask still shows with Yes, go and Not now", () => {
		const ask = item("tube", "start", "@tube", "**Waiting on you**\n- **Engine release:** may I cut the engine release? Default: I do not start it.", 300);
		const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("tube", [ask])] });
		expect(out.needs.map((n) => n.answers?.map((a) => a.label))).toEqual([["Yes, go", "Not now"]]);
	});

	test("an owner go conditional on other work landing is not a standing approval", () => {
		const ask5 = item("relay", "start", "@relay", "**Waiting on you**\n- **Redeploy:** may I redeploy the relay server? Default: I wait.", 100);
		const cond = item("relay", "end", "You → @relay", "Approved: redeploy the relay server once the network fixes land.", 300);
		const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("relay", [cond, ask5])] });
		expect(out.needs.map((n) => n.status)).toEqual(["waiting"]);
		expect(all(out).some((i) => i.approvedBy)).toBe(false);
	});

	test("Primary forward reporting an approved try that failed -> tried-failed, not approved-not-started", () => {
		const ask7 = item("relay", "start", "@relay", "**Waiting on you**\n- **Relay redeploy:** may I redeploy the relay server? Default: no redeploy.", 300);
		const hold = item("relay", "end", "@primary → @relay", "[Forwarded from @primary (hop=1)] Answers:\n5. RELAY REDEPLOY: still hold.", 200);
		const note = item(
			"relay",
			"end",
			"@primary → @relay",
			"[Forwarded from @primary (hop=1)] Correction: the owner approved the relay server redeploy yesterday, and your first try failed its check and was rolled back. A second try is a GO once the network fix lands.",
			100,
		);
		const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("relay", [ask7, hold, note])] });
		expect(out.needs).toHaveLength(0);
		expect(out.dropped).toHaveLength(1);
		expect(out.dropped[0].status).toBe("tried-failed");
		expect(out.dropped[0].text).toBe("Relay: relay redeploy tried, failed, rolled back");
		expect(out.dropped[0].approvedBy?.sourceId).toBe(note.id);

		// A later owner go, or the bot starting a second try, supersedes the failure note.
		const go = item("relay", "end", "You → @relay", "relay server redeploy: yes, go", 50);
		const later = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("relay", [ask7, hold, note, go])] });
		expect(later.dropped.some((d) => d.status === "tried-failed")).toBe(false);
		const retry = item("relay", "start", "@relay", "Starting the second relay redeploy try now.", 50);
		const retried = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("relay", [ask7, hold, note, retry])] });
		expect(retried.dropped.some((d) => d.status === "tried-failed")).toBe(false);
	});

	test("owner approval before the ask (owner-initiated) still counts", () => {
		const ok = item("relay", "end", "You → @relay", "Approved: cut the new ffi release for the relay server.", 600);
		const ask6 = item("relay", "start", "@relay", "**Waiting on you**\n- **ffi release:** may I start the ffi release for the relay server? Default: I wait.", 100);
		const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("relay", [ok, ask6])] });
		expect(out.dropped).toHaveLength(1);
		expect(out.dropped[0].status).toBe("approved-not-started");
		expect(out.dropped[0].approvedBy?.sourceId).toBe(ok.id);
		expect(out.dropped[0].text).toMatch(/^Relay: engine release approved (\d\d:\d\d|last night|yesterday), not started$/);
	});

	test("approved, then tried and rolled back -> tried-failed", () => {
		const ask3 = item("relay", "start", "@relay", "**Waiting on you**\n- **Redeploy:** may I redeploy the relay server? Default: I wait.", 300);
		const ok = item("relay", "end", "You → @relay", "yes, redeploy the relay server", 200);
		const fail = item("relay", "start", "@relay", "Update: redeploy failed, rolled back to the old build.", 150);
		const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("relay", [ask3, ok, fail])] });
		const tried = out.dropped.find((d) => d.status === "tried-failed");
		expect(tried?.text).toBe("Relay: redeploy tried, failed, rolled back");
		expect(tried?.approvedBy?.sourceId).toBe(ok.id);
		expect(out.dropped.some((d) => d.status === "approved-not-started")).toBe(false);
	});
});

test("items dated after now are ignored, and runtime recorded after now is unknown", () => {
	const ask = item("theta", "start", "@theta", "**Waiting on you**\n- **#7:** may I merge the docs fix? Default: I hold.", 60);
	const futureOk = item("theta", "end", "You → @theta", "yes, merge #7", -30);
	const futureDone = item("theta", "start", "@theta", "I merged PR #7.", -40);
	const th = { ...thread("theta", [ask, futureOk, futureDone], "working"), stateAt: at(-50) };
	const out = computeCatchup({ now: NOW, threads: [thread("primary", []), th] });
	for (const i of all(out)) expect(Date.parse(i.sourceAt)).toBeLessThanOrEqual(NOW.getTime());
	expect(out.needs.map((n) => n.status)).toEqual(["waiting"]);
	expect(out.dropped).toHaveLength(0);
	expect(out.done).toHaveLength(0);
	expect(out.moving).toHaveLength(0);
});

test("peer-bot mail after the reply does not hide a dropped item", () => {
	const fwd = item("eta", "end", "@primary → @eta", "[Forwarded from @primary (hop=1)] From the owner: please check the widget build.", 120);
	const reply = item("eta", "start", "@eta", LONG, 100);
	const peer = item("eta", "end", "@scout → @eta", "[Forwarded from @scout (hop=1)] unrelated note", 90);
	const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("eta", [fwd, reply, peer])] });
	expect(out.dropped).toHaveLength(1);
	expect(out.dropped[0].sourceId).toBe(reply.id);
});

test("ask answered by a newer owner message -> nothing", () => {
	const ask = item("gamma", "start", "@gamma", "**Waiting on you**\n- **#9:** may I deploy the preview? Default: I wait.", 200);
	const answer = item("gamma", "end", "You → @gamma", "no, hold off for now", 10);
	const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("gamma", [ask, answer])] });
	expect(out.needs).toHaveLength(0);
});

describe("dismiss and snooze", () => {
	const mk = (text: string) => {
		const ask = item("delta", "start", "@delta", `**Waiting on you**\n- **Q:** ${text} Default: no.`, 60);
		return { now: NOW, threads: [thread("primary", []), thread("delta", [ask])] };
	};
	test("same fingerprint hides, changed text reshows, snooze hides", () => {
		const input = mk("may I rename the module?");
		const first = computeCatchup(input).needs[0];
		expect(computeCatchup({ ...input, dismissed: { [first.key]: first.fingerprint } }).needs).toHaveLength(0);
		expect(computeCatchup({ ...input, dismissed: { [first.key]: "000000000000" } }).needs).toHaveLength(1);
		expect(computeCatchup({ ...input, snoozed: { [first.key]: at(-60) } }).needs).toHaveLength(0);
		expect(computeCatchup({ ...input, snoozed: { [first.key]: at(60) } }).needs).toHaveLength(1);
	});
});

test("needs capped at 3, newest first", () => {
	const ask = item("eps", "start", "@eps", "**Waiting on you**\n- **A:** may I do a? Default: no.\n- **B:** may I do b?\n- **C:** may I do c?", 50);
	const approvals = [10, 20].map((m) => item("eps", "start", "@eps", "draft ready", m, { approval: { action: `post note ${m}`, draft: "x" } }));
	const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("eps", [ask, ...approvals])] });
	expect(out.needs).toHaveLength(3);
	expect(out.needs[0].question).toBe("Send: post note 10?");
	expect(out.needs[0].answers?.[0].reply).toBe("Approved: post note 10. Go ahead exactly as drafted.");
});

test("done: structured outcome from the final reply only", () => {
	const open = item("zeta", "start", "@zeta", "PR #12 is open and waiting for review.", 50);
	const interim = item("zeta", "start", "@zeta", "I'm merging the fix now. Next: deploy.", 40);
	const merged = item("zeta", "start", "@zeta", "Merged PR #12. See https://example.test/pr/12 for details.", 30);
	const out = computeCatchup({ now: NOW, lastLooked: at(120), threads: [thread("primary", []), thread("zeta", [open, interim, merged])] });
	expect(out.done).toHaveLength(1);
	expect(out.done[0].sourceId).toBe(merged.id);
	expect(out.done[0].text).toBe("Zeta: PR #12 merged");
	expect(out.done[0].sourceUrl).toBe("https://example.test/pr/12");
	// Still working: the same reply is not final yet.
	const busy = computeCatchup({ now: NOW, lastLooked: at(120), threads: [thread("primary", []), thread("zeta", [open, interim, merged], "working", "thinking")] });
	expect(busy.done).toHaveLength(0);
	expect(busy.moving.map((m) => m.text)).toEqual(["Zeta: working"]);
	expect(busy.moving[0].stage).toBeUndefined();
});

test("done: merging main into a PR is not a result; the Primary thread is never a project row", () => {
	const into = item("zeta", "start", "@zeta", "The worker merged main into #1029 without force. Tests pass.", 30);
	const out = computeCatchup({ now: NOW, threads: [thread("primary", [item("primary", "start", "@primary", "I merged PR #5.", 20)], "working"), thread("zeta", [into])] });
	expect(out.done).toHaveLength(0);
	expect(out.moving).toHaveLength(0);
	const real = item("zeta", "start", "@zeta", "I merged PR #1029 after green checks.", 30);
	expect(computeCatchup({ now: NOW, threads: [thread("zeta", [real])] }).done.map((d) => d.text)).toEqual(["Zeta: PR #1029 merged"]);
	const negated = item("zeta", "start", "@zeta", "PR #1029 is ready. It is not merged or installed yet.", 30);
	expect(computeCatchup({ now: NOW, threads: [thread("zeta", [negated])] }).done).toHaveLength(0);
});

test("text is plain: no URL, SHA, BLUF, @name or raw activity", () => {
	const fwd = item("kappa", "end", "@primary → @kappa", "[Forwarded from @primary (hop=1)] check build", 120);
	const reply = item("kappa", "start", "@kappa", "**BLUF:** @scout says build a1b2c3d4e5 is green at https://example.test/run/1 and nothing else.", 100);
	const done = item("zeta", "start", "@zeta", "BLUF: merged PR #12 (commit 9f8e7d6c5b) for @scout via https://example.test/pr/12", 30);
	const out = computeCatchup({
		now: NOW,
		threads: [
			thread("primary", []),
			thread("kappa", [fwd, reply]),
			thread("zeta", [done]),
			thread("lambda", [item("lambda", "start", "@lambda", "**BLUF:** working on it, see https://example.test", 5)], "working", "running wait"),
			thread("mu", [item("mu", "start", "@mu", "**Waiting on you**\n- **#88:** may I merge the @scout fix a1b2c3d4e5? Default: I hold.", 20)]),
		],
	});
	const texts = all(out).map((i) => i.text);
	expect(texts.length).toBeGreaterThanOrEqual(4);
	const TEMPLATES = [
		/^[A-Z][\w ]*: answer to your [\w: ]+ ask not passed on$/,
		/^[A-Z][\w ]*: no reply to your [\w: ]+ ask$/,
		/^[A-Z][\w ]*: [#\w -]+ waiting since [\w: ]+$/,
		/^[A-Z][\w ]*: [#\w -]+ approved [\w: ]+, not started$/,
		/^[A-Z][\w ]*: [#\w -]+ tried, failed, rolled back$/,
		/^[A-Z][\w ]*: working$/,
		/^[A-Z][\w ]*: (PRs? #\d+( and #\d+)? merged|[\w.-]+ released|ffi release published|build installed)$/,
	];
	for (const t of texts) {
		expect(TEMPLATES.some((re) => re.test(t))).toBe(true);
		expect(t).not.toMatch(/https?:\/\//);
		expect(t).not.toMatch(/\b[0-9a-f]{7,}\b/i);
		expect(t).not.toMatch(/BLUF/);
		expect(t).not.toMatch(/@\w/);
		expect(t).not.toMatch(/running wait/);
		expect(t.length).toBeLessThanOrEqual(90);
	}
});

describe("catchupRows", () => {
	const fake = (kind: CatchupItem["kind"], i: number): CatchupItem => ({
		key: `${kind}${i}`,
		fingerprint: "f",
		kind,
		botId: "b",
		project: "P",
		sourceId: `s${i}`,
		sourceAt: at(i),
		text: `P: ${kind} ${i}`,
	});
	const c: Catchup = {
		done: [fake("done", 1), fake("done", 2)],
		moving: [fake("moving", 3), fake("moving", 4)],
		dropped: [fake("dropped", 5), fake("dropped", 6)],
		needs: [fake("needs", 7), fake("needs", 8), fake("needs", 9)],
	};

	test("caps at 6 in needs, dropped, moving, done order", () => {
		const r = catchupRows(c, false);
		expect(r.rows.map((x) => x.key)).toEqual(["needs7", "needs8", "needs9", "dropped5", "dropped6"]);
		expect(r.hidden).toBe(4);
		expect(r.collapsed).toBe(false);
		const full = catchupRows(c, true);
		expect(full.rows).toHaveLength(9);
		expect(full.hidden).toBe(0);
	});

	test("collapsed with a one-line summary when nothing needs the owner", () => {
		const r = catchupRows({ ...c, needs: [], dropped: [] }, false);
		expect(r.collapsed).toBe(true);
		expect(r.summary).toBe("Nothing needs you · 2 moving · 2 done");
	});
});
