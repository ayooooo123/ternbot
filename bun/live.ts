// Pure Hub-side state for instant push: outbox receipts, the streaming turn and link
// state per bot. Every transition is a function of (state, event), so tests need no TSP.
import type { TernBotAttachment, TernBotEventLine, TernBotRunState, TernBotWorkPhase } from "./types.ts";

export type OutboxPhase = "sending" | "waking" | "queued" | "delivered" | "seen" | "failed";

export interface Reaction {
	text: string;
	count?: number;
	on?: boolean;
}

export interface OutboxItem {
	clientId: string;
	text: string;
	attachments?: TernBotAttachment[];
	createdAt: number;
	phase: OutboxPhase;
	reactions: Reaction[];
}

export interface LiveTool {
	toolCallId: string;
	name: string;
	target?: string;
	status: "running" | "done" | "error";
	took?: number;
}

export interface LiveTurn {
	/** Empty until the first `text_delta` names the message. */
	msgId: string;
	text: string;
	streaming: boolean;
	tools: LiveTool[];
}

export type LinkState = "connecting" | "live" | "down";

export interface BotLive {
	outbox: OutboxItem[];
	turn?: LiveTurn;
	link: LinkState;
	/** Highest event seq applied; lines at or below it are duplicates. */
	seq: number;
	state?: TernBotRunState;
	working?: { phase: TernBotWorkPhase; activity?: string; since: number };
	ask?: { kind: "approval" | "question"; toolCallId?: string; text?: string };
}

export interface HubLive {
	bots: Record<string, BotLive>;
}

/** A model-picked reaction this long after the send is stale and dropped. */
export const REACTION_WINDOW_MS = 3000;

const EYES = "👀";
const DONE = "✅";

export function emptyHubLive(): HubLive {
	return { bots: {} };
}

const STATUS: Record<OutboxPhase, string> = {
	sending: "Sending…",
	waking: "Waking…",
	queued: "Queued",
	delivered: "Delivered",
	seen: "Seen",
	failed: "Not delivered",
};

export function statusLine(phase: OutboxPhase): string {
	return STATUS[phase];
}

function withBot(hub: HubLive, botId: string, fn: (bot: BotLive) => BotLive): HubLive {
	return { ...hub, bots: { ...hub.bots, [botId]: fn(hub.bots[botId] ?? { outbox: [], link: "connecting", seq: 0 }) } };
}

function mapItems(bot: BotLive, ids: readonly string[], fn: (item: OutboxItem) => OutboxItem): BotLive {
	if (!ids.length) return bot;
	return { ...bot, outbox: bot.outbox.map((item) => (ids.includes(item.clientId) ? fn(item) : item)) };
}

function addReaction(reactions: Reaction[], emoji: string): Reaction[] {
	return reactions.some((r) => r.text === emoji) ? reactions : [...reactions, { text: emoji, count: 1 }];
}

/** The bot took the prompt: Delivered, with the Hub's own 👀 (no round trip). */
function deliver(item: OutboxItem): OutboxItem {
	if (item.phase === "delivered" || item.phase === "seen") return item;
	return { ...item, phase: "delivered", reactions: addReaction(item.reactions, EYES) };
}

function see(item: OutboxItem): OutboxItem {
	return item.phase === "seen" ? item : { ...deliver(item), phase: "seen" };
}

/** Step 1 of a send: the bubble shows before any await. */
export function queueSend(
	hub: HubLive,
	botId: string,
	item: { clientId: string; text: string; attachments?: TernBotAttachment[]; createdAt: number; phase?: "sending" | "waking" },
): HubLive {
	const next: OutboxItem = { ...item, phase: item.phase ?? "sending", reactions: [] };
	return withBot(hub, botId, (bot) => ({ ...bot, outbox: [...bot.outbox.filter((o) => o.clientId !== item.clientId), next] }));
}

/** The prompt request returned ok (the same transition as an `accepted` event). */
export function markDelivered(hub: HubLive, botId: string, clientId: string): HubLive {
	return withBot(hub, botId, (bot) => mapItems(bot, [clientId], deliver));
}

/** The bot holds the prompt in its inbox, not yet in its session; `accepted` raises it later. */
export function markQueued(hub: HubLive, botId: string, clientId: string): HubLive {
	return withBot(hub, botId, (bot) =>
		mapItems(bot, [clientId], (item) => (item.phase === "sending" || item.phase === "waking" ? { ...item, phase: "queued" } : item)),
	);
}

export function markFailed(hub: HubLive, botId: string, clientId: string): HubLive {
	return withBot(hub, botId, (bot) => mapItems(bot, [clientId], (item) => ({ ...item, phase: "failed" })));
}

/** Drops an outbox item once the thread file holds it (same id). */
export function removeSend(hub: HubLive, botId: string, clientId: string): HubLive {
	return withBot(hub, botId, (bot) => ({ ...bot, outbox: bot.outbox.filter((o) => o.clientId !== clientId) }));
}

export function setLink(hub: HubLive, botId: string, link: LinkState): HubLive {
	return withBot(hub, botId, (bot) => ({ ...bot, link }));
}

export function applyBotEvent(hub: HubLive, botId: string, ev: TernBotEventLine): HubLive {
	const hello = ev.type === "state" && ev.hello === true;
	const prev = hub.bots[botId];
	// A hello opens a fresh stream (possibly a new bot process, seq restarting).
	if (prev && !hello && ev.seq <= prev.seq) return hub;
	return withBot(hub, botId, (bot) => reduce({ ...bot, seq: ev.seq, link: "live" }, ev));
}

function reduce(bot: BotLive, ev: TernBotEventLine): BotLive {
	switch (ev.type) {
		case "accepted":
			return mapItems(bot, [ev.clientId], deliver);
		case "working":
			return mapItems(
				{ ...bot, working: { phase: ev.phase, activity: ev.activity, since: ev.since } },
				ev.seen ?? [],
				see,
			);
		case "text_delta": {
			const cur = bot.turn;
			if (ev.start || !cur?.streaming || (cur.msgId && cur.msgId !== ev.msgId)) {
				const tools = cur?.streaming && !cur.msgId ? cur.tools : [];
				return { ...bot, turn: { msgId: ev.msgId, text: ev.delta, streaming: true, tools } };
			}
			return { ...bot, turn: { ...cur, msgId: ev.msgId, text: cur.text + ev.delta } };
		}
		case "tool_start": {
			const turn = bot.turn?.streaming ? bot.turn : { msgId: "", text: "", streaming: true, tools: [] };
			if (turn.tools.some((t) => t.toolCallId === ev.toolCallId)) return bot;
			const tool: LiveTool = { toolCallId: ev.toolCallId, name: ev.name, target: ev.target, status: "running" };
			return { ...bot, turn: { ...turn, tools: [...turn.tools, tool] } };
		}
		case "tool_end": {
			if (!bot.turn) return bot;
			const tools = bot.turn.tools.map((t) =>
				t.toolCallId === ev.toolCallId ? { ...t, status: ev.ok ? "done" as const : "error" as const, took: ev.took } : t,
			);
			return { ...bot, turn: { ...bot.turn, tools } };
		}
		case "ask":
			return { ...bot, ask: ev.open ? { kind: ev.kind, toolCallId: ev.toolCallId, text: ev.text } : undefined };
		case "reply_done":
			if (ev.dropped) return { ...bot, turn: undefined };
			return { ...bot, turn: { ...(bot.turn ?? { tools: [] }), msgId: ev.msgId, text: ev.text, streaming: false } };
		case "state": {
			let next: BotLive = { ...bot, state: ev.state };
			if (ev.state !== "working" && ev.state !== "blocked") next.working = undefined;
			else if (ev.activity !== undefined) {
				next.working = { phase: bot.working?.phase ?? "thinking", since: bot.working?.since ?? ev.at, activity: ev.activity };
			}
			if (ev.hello) {
				const t = ev.turn;
				if (t) {
					next.turn = {
						msgId: t.msgId ?? "",
						text: t.text,
						streaming: true,
						tools: t.tools.map((x) => ({
							toolCallId: x.toolCallId,
							name: x.name,
							target: x.target,
							status: x.ok === undefined ? "running" : x.ok ? "done" : "error",
						})),
					};
					next.working ??= { phase: t.text ? "writing" : "thinking", since: t.since, activity: ev.activity };
				} else if (next.turn?.streaming) next.turn = undefined;
				next = mapItems(next, ev.unseen ?? t?.unseen ?? [], deliver);
			}
			return next;
		}
		case "reaction":
			return mapItems(bot, [ev.clientId], (item) => {
				if (ev.by === "model" && ev.at - item.createdAt > REACTION_WINDOW_MS) return item;
				if (!ev.on) return { ...item, reactions: item.reactions.filter((r) => r.text !== ev.emoji) };
				const base = ev.emoji === DONE ? item.reactions.filter((r) => r.text !== EYES) : item.reactions;
				return { ...item, reactions: addReaction(base, ev.emoji) };
			});
	}
}
