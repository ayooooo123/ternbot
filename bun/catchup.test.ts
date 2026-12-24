import { describe, expect, test } from "bun:test";
import { type CatchupThread, computeCatchup } from "./catchup.ts";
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

const LONG = "The widget build finished cleanly and all checks passed on the test branch.";

describe("dropped: answer not passed on", () => {
	const fwd = item("alpha", "end", "@primary → @alpha", "[Forwarded from @primary (hop=1)] From the owner: please check the widget build.", 120);
	const reply = item("alpha", "start", "@alpha", LONG, 100);

	test("forwarded ask with unreported reply -> one dropped item", () => {
		const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("alpha", [fwd, reply])] });
		expect(out.dropped).toHaveLength(1);
		expect(out.dropped[0].text).toStartWith("@alpha answered, not passed on: The widget build finished cleanly");
		expect(out.dropped[0].sourceId).toBe(reply.id);
	});

	test("later report to primary -> none", () => {
		const report = item("primary", "end", "@alpha → @primary", "widget build done", 99);
		const out = computeCatchup({ now: NOW, threads: [thread("primary", [report]), thread("alpha", [fwd, reply])] });
		expect(out.dropped).toHaveLength(0);
	});
});

test("approved earlier, still waiting; unrelated bullet stays in needs", () => {
	const approval = item("beta", "end", "@primary → @beta", "[Forwarded from @primary (hop=1)] owner approved: cut the gadget release v7 now.", 300);
	const ask = item(
		"beta",
		"start",
		"@beta",
		"Status update.\n\n**Waiting on you**\n- **Release:** may I cut the gadget release v7? Default: I hold it.\n- **#42:** may I merge the `lint.yml` job? Default: I hold the merge.",
		200,
	);
	const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("beta", [approval, ask])] });
	expect(out.dropped).toHaveLength(1);
	expect(out.dropped[0].text).toStartWith("Approved earlier, still waiting: Release:");
	expect(out.needs).toHaveLength(1);
	expect(out.needs[0].question).toBe("#42: may I merge the lint.yml job?");
	expect(out.needs[0].defaultText).toBe("I hold the merge.");
	expect(out.needs[0].answers?.[0].reply).toBe("Re #42: yes, go ahead.");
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
	const answer = item("gamma", "end", "You → @gamma", "yes deploy it", 10);
	const out = computeCatchup({ now: NOW, threads: [thread("primary", []), thread("gamma", [ask, answer])] });
	expect(out.needs).toHaveLength(0);
	expect(out.dropped).toHaveLength(0);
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

test("moving stage for working bot; done carries url and respects lastLooked", () => {
	const old = item("zeta", "start", "@zeta", "PR merged: https://example.test/pr/1 all good.", 600);
	const fresh = item("zeta", "start", "@zeta", "**Fixed** the parser. See https://example.test/pr/2 for details.", 30);
	const out = computeCatchup({
		now: NOW,
		lastLooked: at(120),
		threads: [thread("primary", []), thread("zeta", [old, fresh], "working", "running bash")],
	});
	expect(out.moving).toHaveLength(1);
	expect(out.moving[0].stage).toEqual({ done: 2, total: 3, label: "running bash" });
	expect(out.moving[0].text).toBe("@zeta running bash");
	expect(out.done).toHaveLength(1);
	expect(out.done[0].url).toBe("https://example.test/pr/2");
	expect(out.done[0].text).toBe("Fixed the parser.");
});
