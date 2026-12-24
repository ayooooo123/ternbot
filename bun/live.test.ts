import { expect, test } from "bun:test";
import {
	applyBotEvent,
	emptyHubLive,
	type HubLive,
	markDelivered,
	markFailed,
	markQueued,
	queueSend,
	REACTION_WINDOW_MS,
	setLink,
	statusLine,
} from "./live.ts";
import type { TernBotEvent, TernBotEventLine } from "./types.ts";

const BOT = "memeget";
const T0 = 1_000_000;
let seq = 0;

function line(ev: TernBotEvent, over: Partial<TernBotEventLine> = {}): TernBotEventLine {
	return { ...ev, v: 1, botId: BOT, seq: ++seq, at: T0 + 100, ...over } as TernBotEventLine;
}

function play(hub: HubLive, ...evs: TernBotEvent[]): HubLive {
	return evs.reduce((h, ev) => applyBotEvent(h, BOT, line(ev)), hub);
}

const sent = () => queueSend(emptyHubLive(), BOT, { clientId: "c1", text: "hi", createdAt: T0 });
const item = (hub: HubLive) => hub.bots[BOT]!.outbox[0]!;
const emojis = (hub: HubLive) => item(hub).reactions.map((r) => r.text);

test("statusLine follows phase", () => {
	expect(["sending", "waking", "delivered", "seen", "failed"].map((p) => statusLine(p as never))).toEqual([
		"Sending…", "Waking…", "Delivered", "Seen", "Not delivered",
	]);
});

test("queueSend shows a sending bubble; markFailed fails it; markDelivered adds 👀", () => {
	const hub = sent();
	expect(item(hub)).toMatchObject({ clientId: "c1", phase: "sending", reactions: [] });
	expect(item(queueSend(emptyHubLive(), BOT, { clientId: "c1", text: "", createdAt: T0, phase: "waking" })).phase).toBe("waking");
	expect(item(markFailed(hub, BOT, "c1")).phase).toBe("failed");
	expect(item(markDelivered(hub, BOT, "c1"))).toMatchObject({ phase: "delivered", reactions: [{ text: "👀", count: 1 }] });
});

test("accepted delivers with 👀, working.seen marks seen, link goes live", () => {
	let hub = play(sent(), { type: "accepted", clientId: "c1", queued: false });
	expect(item(hub).phase).toBe("delivered");
	expect(emojis(hub)).toEqual(["👀"]);
	expect(hub.bots[BOT]!.link).toBe("live");
	hub = play(hub, { type: "working", since: T0, phase: "thinking", seen: ["c1"] });
	expect(item(hub).phase).toBe("seen");
	expect(hub.bots[BOT]!.working).toEqual({ phase: "thinking", since: T0, activity: undefined });
	expect(setLink(hub, BOT, "down").bots[BOT]!.link).toBe("down");
});

test("a held send shows Queued, not Delivered, until the bot's accepted event", () => {
	let hub = markQueued(sent(), BOT, "c1");
	expect(item(hub)).toMatchObject({ phase: "queued", reactions: [] });
	expect(statusLine(item(hub).phase)).toBe("Queued");
	hub = play(hub, { type: "accepted", clientId: "c1", queued: true });
	expect(item(hub)).toMatchObject({ phase: "delivered", reactions: [{ text: "👀", count: 1 }] });
	// A late held reply never takes back a delivery the bot already confirmed.
	expect(item(markQueued(hub, BOT, "c1")).phase).toBe("delivered");
});

test("✅ replaces 👀, ⚠️ adds, off removes", () => {
	let hub = play(sent(), { type: "accepted", clientId: "c1", queued: false });
	hub = play(hub, { type: "reaction", clientId: "c1", emoji: "⚠️", on: true, by: "harness" });
	expect(emojis(hub)).toEqual(["👀", "⚠️"]);
	hub = play(hub, { type: "reaction", clientId: "c1", emoji: "✅", on: true, by: "harness" });
	expect(emojis(hub)).toEqual(["⚠️", "✅"]);
	hub = play(hub, { type: "reaction", clientId: "c1", emoji: "⚠️", on: false, by: "harness" });
	expect(emojis(hub)).toEqual(["✅"]);
});

test("a model reaction more than 3 s after the send is dropped", () => {
	const hub = applyBotEvent(sent(), BOT, line(
		{ type: "reaction", clientId: "c1", emoji: "🎉", on: true, by: "model" },
		{ at: T0 + REACTION_WINDOW_MS + 1 },
	));
	expect(emojis(hub)).toEqual([]);
	const ok = applyBotEvent(sent(), BOT, line({ type: "reaction", clientId: "c1", emoji: "🎉", on: true, by: "model" }));
	expect(emojis(ok)).toEqual(["🎉"]);
});

test("a stay_quiet reaction sent at turn end survives past the 3 s window", () => {
	const hub = applyBotEvent(sent(), BOT, line(
		{ type: "reaction", clientId: "c1", emoji: "👍", on: true, by: "harness" },
		{ at: T0 + REACTION_WINDOW_MS + 60_000 },
	));
	expect(emojis(hub)).toEqual(["👍"]);
});

test("stale and duplicate seq lines are ignored", () => {
	const first = line({ type: "accepted", clientId: "c1", queued: false });
	const hub = applyBotEvent(sent(), BOT, first);
	expect(applyBotEvent(hub, BOT, first)).toBe(hub);
	expect(applyBotEvent(hub, BOT, line({ type: "working", since: T0, phase: "tools" }, { seq: first.seq - 1 }))).toBe(hub);
});

test("text deltas stream into the live turn with tool rows; reply_done finalizes", () => {
	let hub = play(emptyHubLive(),
		{ type: "tool_start", toolCallId: "t1", name: "bash", target: "bun test" },
		{ type: "tool_start", toolCallId: "t2", name: "read" },
		{ type: "tool_end", toolCallId: "t1", ok: true, took: 1200 },
		{ type: "tool_end", toolCallId: "t2", ok: false, took: 5 },
		{ type: "text_delta", msgId: "m1", delta: "Hel", start: true },
		{ type: "text_delta", msgId: "m1", delta: "lo" },
	);
	expect(hub.bots[BOT]!.turn).toEqual({
		msgId: "m1",
		text: "Hello",
		streaming: true,
		tools: [
			{ toolCallId: "t1", name: "bash", target: "bun test", status: "done", took: 1200 },
			{ toolCallId: "t2", name: "read", target: undefined, status: "error", took: 5 },
		],
	});
	hub = play(hub, { type: "reply_done", msgId: "m1", text: "Hello!" });
	expect(hub.bots[BOT]!.turn).toMatchObject({ msgId: "m1", text: "Hello!", streaming: false });
	// A later message starts a fresh bubble.
	hub = play(hub, { type: "text_delta", msgId: "m2", delta: "Next", start: true });
	expect(hub.bots[BOT]!.turn).toEqual({ msgId: "m2", text: "Next", streaming: true, tools: [] });
});

test("reply_done dropped removes the streamed bubble", () => {
	const hub = play(emptyHubLive(),
		{ type: "text_delta", msgId: "m1", delta: "secret", start: true },
		{ type: "reply_done", msgId: "m1", text: "", dropped: true },
	);
	expect(hub.bots[BOT]!.turn).toBeUndefined();
});

test("ask opens and closes", () => {
	let hub = play(emptyHubLive(), { type: "ask", kind: "question", toolCallId: "q", text: "Which?", open: true });
	expect(hub.bots[BOT]!.ask).toEqual({ kind: "question", toolCallId: "q", text: "Which?" });
	hub = play(hub, { type: "ask", kind: "question", toolCallId: "q", open: false });
	expect(hub.bots[BOT]!.ask).toBeUndefined();
});

test("hello state replays the in-flight turn and delivers unseen ids, even with a lower seq", () => {
	let hub = play(sent(), { type: "working", since: T0, phase: "tools" });
	hub = applyBotEvent(hub, BOT, line({
		type: "state",
		state: "working",
		hello: true,
		activity: "Running bun test",
		unseen: ["c1"],
		turn: {
			since: T0,
			msgId: "m9",
			text: "Partial",
			tools: [{ toolCallId: "t1", name: "bash", ok: true }, { toolCallId: "t2", name: "read" }],
			unseen: ["c1"],
		},
	}, { seq: 1 }));
	const bot = hub.bots[BOT]!;
	expect(bot.seq).toBe(1);
	expect(bot.turn).toEqual({
		msgId: "m9",
		text: "Partial",
		streaming: true,
		tools: [
			{ toolCallId: "t1", name: "bash", target: undefined, status: "done" },
			{ toolCallId: "t2", name: "read", target: undefined, status: "running" },
		],
	});
	expect(bot.working).toMatchObject({ activity: "Running bun test", since: T0 });
	expect(item(hub)).toMatchObject({ phase: "delivered", reactions: [{ text: "👀" }] });
});

test("an idle state clears working", () => {
	let hub = play(emptyHubLive(), { type: "working", since: T0, phase: "writing" });
	hub = play(hub, { type: "state", state: "idle" });
	expect(hub.bots[BOT]!.working).toBeUndefined();
	expect(hub.bots[BOT]!.state).toBe("idle");
});
