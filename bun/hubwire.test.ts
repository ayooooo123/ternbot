import { describe, expect, test } from "bun:test";
import type { HygieneItem, HygienePlan } from "./hygiene.ts";

import { messageSender } from "./registry.ts";

describe("messageSender", () => {
	test("owner messages stay the owner's, including a bare [from @hub] prefix", () => {
		expect(messageSender("You → @primary", "fix the build")).toBeNull();
		expect(messageSender("You → @primary", "[from @hub] fix the build")).toBeNull();
	});
	test("a [from @bot] prefix names the bot and leaves a clean body", () => {
		expect(messageSender("You → @primary", "[from @infra] host is up")).toEqual({ from: "infra", body: "host is up" });
	});
	test("nested hub, forward and From prefixes all strip; the first bot wins", () => {
		expect(messageSender("You → @primary", "[from @hub] [Forwarded from @opp-finder (hop=1)] From @opp-finder: 3 leads")).toEqual({
			from: "opp-finder",
			body: "3 leads",
		});
	});
	test("a forward author names the sender even without a prefix", () => {
		expect(messageSender("@peartube-manager → @tern", "please rebase")).toEqual({ from: "peartube-manager", body: "please rebase" });
	});
	test("text that only mentions a bot mid-sentence is not a bot message", () => {
		expect(messageSender("You", "ask [from @infra] later")).toBeNull();
	});
});
import {
	approvalReply,
	canRetireHygiene,
	hygieneKindLabel,
	hygieneQueue,
	linkDecision,
	approvalStates,
	linkDelay,
	liveTurnView,
	openAsk,
	outboxProps,
	replyVariant,
	runtimeIdFromFile,
	splitReply,
	workingText,
} from "./hubwire.ts";
import { applyBotEvent, emptyHubLive, type HubLive, queueSend } from "./live.ts";
import type { TernBotEvent } from "./types.ts";

describe("openAsk", () => {
	const live = (ask?: unknown) => ({ link: "live", ask }) as never;
	test("a live bot's open question shows its text and an answer prompt", () => {
		expect(openAsk(live({ kind: "question", text: "Which branch?" }))).toEqual({
			kind: "question",
			text: "Which branch?",
			placeholder: "Type your answer…",
		});
	});
	test("an approval points to the chat; nothing shows without an open ask or link", () => {
		expect(openAsk(live({ kind: "approval" }))?.kind).toBe("approval");
		expect(openAsk(live())).toBeNull();
		expect(openAsk({ link: "connecting", ask: { kind: "question" } } as never)).toBeNull();
	});
});

describe("replyVariant", () => {
	test("short texts are bubbles; code, tables or long parts stay prose", () => {
		expect(replyVariant(splitReply("On it.\n\nBack in a bit."))).toBe("bubble");
		expect(replyVariant(splitReply("Look:\n\n```ts\nx()\n```"))).toBe("auto");
		expect(replyVariant(splitReply("| a | b |\n|---|---|"))).toBe("auto");
		expect(replyVariant(["x".repeat(401)])).toBe("auto");
	});
});

let seq = 0;
function feed(hub: HubLive, ...evs: TernBotEvent[]): HubLive {
	for (const ev of evs) hub = applyBotEvent(hub, "b", { ...ev, v: 1, botId: "b", seq: ++seq, at: 1000 } as never);
	return hub;
}

describe("splitReply", () => {
	test("splits paragraphs into bubbles", () => {
		expect(splitReply("Hi there.\n\nSecond one.\n\n\nThird.")).toEqual(["Hi there.", "Second one.", "Third."]);
	});

	test("keeps fenced code whole, blank lines included", () => {
		const code = "```ts\nconst a = 1;\n\nconst b = 2;\n```";
		expect(splitReply(`Look:\n\n${code}\n\nDone.`)).toEqual(["Look:", code, "Done."]);
	});

	test("keeps a loose list and a table whole", () => {
		const list = "- one\n\n- two\n  more\n\n1. three";
		const table = "| a | b |\n|---|---|\n| 1 | 2 |";
		expect(splitReply(`Intro\n\n${list}\n\n${table}`)).toEqual(["Intro", list, table]);
	});

	test("caps bubbles, joining the rest into the last", () => {
		const parts = splitReply(Array.from({ length: 9 }, (_, i) => `p${i}`).join("\n\n"));
		expect(parts).toHaveLength(6);
		expect(parts[5]).toBe("p5\n\np6\n\np7\n\np8");
	});

	test("one paragraph stays one bubble", () => {
		expect(splitReply("Just this.\nOn two lines.")).toEqual(["Just this.\nOn two lines."]);
	});
});

describe("link backoff", () => {
	test("doubles from 250 ms to a 5 s cap", () => {
		expect([0, 1, 2, 3, 4, 5, 9].map(linkDelay)).toEqual([250, 500, 1000, 2000, 4000, 5000, 5000]);
	});

	test("retries while the pid lives, sleeps when it is gone", () => {
		expect(linkDecision(true, 2)).toEqual({ kind: "retry", delayMs: 1000 });
		expect(linkDecision(false, 0)).toEqual({ kind: "sleep" });
	});

	test("maps runtime file names to bot ids", () => {
		expect(runtimeIdFromFile("scout.json")).toBe("scout");
		expect(runtimeIdFromFile("scout.sock")).toBeNull();
		expect(runtimeIdFromFile(".tmp.json")).toBeNull();
		expect(runtimeIdFromFile("hub-state.json")).toBeNull();
		expect(runtimeIdFromFile(null)).toBeNull();
	});
});

describe("live turn render model", () => {
	test("tools then streamed text share one bubble keyed by msgId", () => {
		let hub = feed(
			emptyHubLive(),
			{ type: "tool_start", toolCallId: "t1", name: "read", target: "a.ts" },
			{ type: "tool_end", toolCallId: "t1", ok: true, took: 5 },
			{ type: "text_delta", msgId: "m1", delta: "Hel", start: true },
		);
		hub = feed(hub, { type: "text_delta", msgId: "m1", delta: "lo" });
		const view = liveTurnView(hub.bots.b, []);
		expect(view).toEqual({
			key: "m1",
			trace: { tools: [{ id: "t1", name: "read", target: "a.ts", status: "done" }] },
			text: "Hello",
			parts: ["Hello"],
			variant: "bubble",
			streaming: true,
		});
	});

	test("streamed bubbles only grow, and the finished feed row keeps the same layout", () => {
		const deltas = ["Intro line.", "\n\nSecond para", "graph here.\n\n- one\n", "- two\n\nDone."];
		const full = deltas.join("");
		// What the owner sees: (key, text) bubbles, live turn while it exists, else the feed row.
		type Bubble = { key: string; text: string; variant: string };
		const render = (hub: HubLive, rows: { id: string; side: string; text: string }[]): Bubble[] => {
			const out: Bubble[] = [];
			for (const r of rows) {
				const parts = splitReply(r.text);
				const variant = replyVariant(parts);
				parts.forEach((t, i) => out.push({ key: i ? `${r.id}-${i}` : r.id, text: t, variant }));
			}
			const v = liveTurnView(hub.bots.b, rows);
			v?.parts.forEach((t, i) => out.push({ key: i ? `${v.key}-${i}` : v.key, text: t, variant: v.variant }));
			return out;
		};
		let hub = emptyHubLive();
		const frames: Bubble[][] = [];
		deltas.forEach((delta, i) => {
			hub = feed(hub, { type: "text_delta", msgId: "m1", delta, ...(i === 0 ? { start: true } : {}) });
			frames.push(render(hub, []));
		});
		hub = feed(hub, { type: "reply_done", msgId: "m1", text: full });
		frames.push(render(hub, []));
		frames.push(render(hub, [{ id: "m1", side: "start", text: full }]));
		for (let i = 1; i < frames.length; i++) {
			const [prev, next] = [frames[i - 1]!, frames[i]!];
			expect(next.length).toBeGreaterThanOrEqual(prev.length);
			prev.forEach((b, j) => {
				expect(next[j]!.key).toBe(b.key);
				expect(next[j]!.text.startsWith(b.text)).toBe(true);
			});
		}
		const last = frames.at(-1)!;
		expect(frames.at(-2)).toEqual(last);
		expect(last.map((b) => b.text).join("\n\n")).toBe(full);
	});

	test("reply_done ends the stream with authoritative text, then the thread copy replaces it", () => {
		const hub = feed(
			emptyHubLive(),
			{ type: "text_delta", msgId: "m1", delta: "Hel", start: true },
			{ type: "reply_done", msgId: "m1", text: "Hello!" },
		);
		expect(liveTurnView(hub.bots.b, [])).toMatchObject({ text: "Hello!", streaming: false });
		expect(liveTurnView(hub.bots.b, [{ id: "m1", side: "start", text: "Hello!" }])).toBeNull();
	});

	test("a dropped reply removes the bubble", () => {
		const hub = feed(
			emptyHubLive(),
			{ type: "text_delta", msgId: "m1", delta: "x", start: true },
			{ type: "reply_done", msgId: "m1", text: "", dropped: true },
		);
		expect(liveTurnView(hub.bots.b, [])).toBeNull();
	});

	test("working row shows activity while linked and working", () => {
		const hub = feed(emptyHubLive(), { type: "working", since: 1, phase: "tools", activity: "running bash" });
		expect(workingText(hub.bots.b)).toBe("running bash");
		expect(workingText(feed(hub, { type: "state", state: "idle" } as TernBotEvent).bots.b)).toBeNull();
	});

	test("pending send shows the live status line", () => {
		const hub = queueSend(emptyHubLive(), "b", { clientId: "c1", text: "hi", createdAt: 0, phase: "waking" });
		expect(outboxProps(hub.bots.b!.outbox[0]!)).toMatchObject({ pending: true, status: "Waking…" });
	});
});

describe("hygiene cards", () => {
	const item = (over: Partial<HygieneItem> = {}): HygieneItem => ({
		id: "h1",
		kind: "replaced",
		auto: false,
		bank: "bank-a",
		summary: "summary",
		proposal: { action: "invalidate", oldId: "old", replacementId: "new" },
		...over,
	});

	test("queue hides kept cards and keeps the scan order", () => {
		const plan = { items: [item({ id: "h1" }), item({ id: "h2" }), item({ id: "h3" })] } as HygienePlan;
		expect(hygieneQueue(plan, { h2: true }).map((i) => i.id)).toEqual(["h1", "h3"]);
		expect(hygieneQueue(null, {})).toEqual([]);
	});

	test("only a same-bank invalidate with a distinct replacement can retire", () => {
		expect(canRetireHygiene(item())).toBe(true);
		expect(canRetireHygiene(item({ bank: undefined }))).toBe(false);
		expect(canRetireHygiene(item({ proposal: { action: "invalidate", oldId: "same", replacementId: "same" } }))).toBe(false);
		expect(canRetireHygiene(item({ proposal: { action: "review" } }))).toBe(false);
		expect(canRetireHygiene(item({ proposal: { action: "edit", file: ".omp/agent/AGENTS.md", line: 1 } }))).toBe(false);
	});

	test("kind labels match the Hub cards", () => {
		expect(hygieneKindLabel("replaced")).toBe("Replaced");
		expect(hygieneKindLabel("dead")).toBe("Dead");
		expect(hygieneKindLabel("rule-drift")).toBe("Rule drift");
		expect(hygieneKindLabel("junk")).toBe("Junk");
		expect(hygieneKindLabel("bloat")).toBe("Insights");
	});
});

describe("approval cards", () => {
	let n = 0;
	const row = (side: "start" | "end", text = "hi", approval?: { action: string; draft: string }, author = side === "end" ? "You → @x" : "@x") => ({ id: `r${++n}`, side, text, approval, author });
	const card = (action: string) => row("start", `**Approve: ${action}**`, { action, draft: "d" });
	test("new owner and bot messages after a card leave it open", () => {
		const a = card("email to Sam");
		const s = approvalStates([a, row("end", "also check the logs"), row("end", "[from @infra] host up"), row("start", "ok")]);
		expect(s.get(a.id)).toBe("pending");
	});
	test("answering one card closes only that card", () => {
		const a = card("email to Sam");
		const b = card("merge PR #36");
		const s = approvalStates([a, b, row("end", approvalReply("send", "merge PR #36", b.id))]);
		expect(s.get(b.id)).toBe("approved");
		expect(s.get(a.id)).toBe("pending");
		const t = approvalStates([a, b, row("end", approvalReply("cancel", "email to Sam", a.id)), row("end", "Change the draft for merge PR #36:\nd2")]);
		expect([t.get(a.id), t.get(b.id)]).toEqual(["cancelled", "edited"]);
	});
	test("state comes from the saved thread, so a reload gives the same buttons", () => {
		const a = card("email to Sam");
		const saved = JSON.parse(JSON.stringify([a, row("end", "unrelated")]));
		expect(approvalStates(saved).get(a.id)).toBe("pending");
		const answered = JSON.parse(JSON.stringify([a, row("end", approvalReply("send", "email to Sam", a.id))]));
		expect(approvalStates(answered).get(a.id)).toBe("approved");
	});
	test("send and cancel replies name the action, the card, and say what to do", () => {
		expect(approvalReply("send", "merge PR #36", "c1")).toBe("Approved: merge PR #36. Go ahead exactly as drafted. (card c1)");
		expect(approvalReply("cancel", "merge PR #36", "c1")).toBe("Cancelled: merge PR #36. Do not do it. (card c1)");
	});
	test("only the owner's reply for this card closes it", () => {
		const a = card("merge PR #36");
		const b = card("merge PR #36");
		const byBot = row("end", approvalReply("send", "merge PR #36", a.id), undefined, "@infra → @x");
		expect(approvalStates([a, byBot]).get(a.id)).toBe("pending");
		const s = approvalStates([a, b, row("end", approvalReply("send", "merge PR #36", b.id))]);
		expect([s.get(a.id), s.get(b.id)]).toEqual(["pending", "approved"]);
	});
});
