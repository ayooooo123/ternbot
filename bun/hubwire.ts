// Pure pieces of the Hub's push wiring: link backoff, live-turn render model and the
// reply splitter. No TSP, no sockets, so tests drive them directly.
import type { HygieneItem, HygieneKind, HygienePlan } from "./hygiene.ts";
import type { BotLive, LiveTool, LiveTurn, OutboxItem } from "./live.ts";
import { statusLine } from "./live.ts";
import { messageSender } from "./registry.ts";
import type { TernBotFeedItem, TernBotTrace } from "./types.ts";

export const LINK_MIN_MS = 250;
export const LINK_MAX_MS = 5000;

const DUPLICATE_MS = 10 * 60_000;

/**
 * Older transcript rows and the live feed as one thread, oldest first. Each feed row replaces at
 * most one transcript row: the one with its id, else the nearest with the same side and text
 * within ten minutes (the owner's messages have different ids in the two places).
 */
export function mergeHistory<T extends { id: string; side: "start" | "end"; text: string; author: string; createdAt: string }>(older: T[], feed: T[]): T[] {
	const body = (row: T) => (messageSender(row.author, row.text)?.body ?? row.text).trim();
	const left = new Set(older);
	const ids = new Map(older.map((row) => [row.id, row]));
	const unmatched = feed.filter((row) => {
		const copy = ids.get(row.id);
		return !copy || !left.delete(copy);
	});
	const byStart = new Map<string, T[]>();
	const key = (row: T) => `${row.side} ${body(row).slice(0, 200)}`;
	for (const row of left) {
		const k = key(row);
		const list = byStart.get(k);
		if (list) list.push(row);
		else byStart.set(k, [row]);
	}
	for (const row of unmatched) {
		const text = body(row);
		let best: T | undefined;
		let gap = DUPLICATE_MS;
		for (const copy of byStart.get(key(row)) ?? []) {
			const away = Math.abs(Date.parse(copy.createdAt) - Date.parse(row.createdAt));
			if (away < gap && left.has(copy) && sameText(text, body(copy))) {
				best = copy;
				gap = away;
			}
		}
		if (best) left.delete(best);
	}
	return [...left, ...feed].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Equal, or one is the other cut at a storage limit (600 characters in old feeds, 4096 in history). */
function sameText(a: string, b: string): boolean {
	const [short, long] = a.length < b.length ? [a, b] : [b, a];
	return short === long || (short.length >= 590 && long.startsWith(short));
}

/** Delay before reconnect attempt `attempt` (0-based): 250 ms doubling to 5 s. */
/** The prompt a tap on an approval card sends back to the bot that drafted it. */
export function approvalReply(decision: "send" | "cancel", action: string, cardId: string): string {
	return decision === "send"
		? `Approved: ${action}. Go ahead exactly as drafted. (card ${cardId})`
		: `Cancelled: ${action}. Do not do it. (card ${cardId})`;
}

export type ApprovalState = "pending" | "approved" | "edited" | "cancelled";

/** What an owner message does to the draft card `id`, if anything. Send and Cancel name the card. */
function answerFor(text: string, action: string, id: string): ApprovalState | null {
	if (text === approvalReply("send", action, id)) return "approved";
	if (text === approvalReply("cancel", action, id)) return "cancelled";
	// Answers saved before replies named their card, so old cards stay closed.
	if (text === `Approved: ${action}. Go ahead exactly as drafted.`) return "approved";
	if (text === `Cancelled: ${action}. Do not do it.`) return "cancelled";
	if (text.startsWith(`Change the draft for ${action}:`)) return "edited";
	return null;
}

/**
 * State of every approval card in a thread, by row id. Only the owner's own Send / Edit /
 * Cancel reply (a row the Hub wrote as "You → …") closes a card; Send and Cancel close only the
 * card they name, Edit the oldest open card with that action. Bot or forwarded rows never do.
 * Derived from the saved thread, so it survives snapshots and reloads.
 */
export function approvalStates(items: readonly Pick<TernBotFeedItem, "id" | "side" | "text" | "approval" | "author">[]): Map<string, ApprovalState> {
	const states = new Map<string, ApprovalState>();
	const open: { id: string; action: string }[] = [];
	for (const item of items) {
		if (item.side === "start" && item.approval) {
			states.set(item.id, "pending");
			open.push({ id: item.id, action: item.approval.action });
		} else if (item.side === "end" && /^You\b/.test(item.author)) {
			for (let i = 0; i < open.length; i++) {
				const answer = answerFor(item.text, open[i]!.action, open[i]!.id);
				if (!answer) continue;
				states.set(open[i]!.id, answer);
				open.splice(i, 1);
				break;
			}
		}
	}
	return states;
}

export function linkDelay(attempt: number): number {
	return Math.min(LINK_MIN_MS * 2 ** Math.max(0, attempt), LINK_MAX_MS);
}

export type LinkDecision = { kind: "retry"; delayMs: number } | { kind: "sleep" };

/** After a link closes: retry while the runtime's process lives, else the bot is asleep. */
export function linkDecision(pidAlive: boolean, attempt: number): LinkDecision {
	return pidAlive ? { kind: "retry", delayMs: linkDelay(attempt) } : { kind: "sleep" };
}

/** Runtime record file name → bot id, or null for anything else in the directory. */
export function runtimeIdFromFile(file: string | null | undefined): string | null {
	// hub-state.json is the Hub's own saved state, not a bot record.
	if (!file || !file.endsWith(".json") || file.startsWith(".") || file === "hub-state.json") return null;
	return file.slice(0, -5) || null;
}

function toolTrace(tools: readonly LiveTool[]): TernBotTrace {
	return {
		tools: tools.map((t) => ({
			id: t.toolCallId,
			name: t.name,
			...(t.target ? { target: t.target } : {}),
			status: t.status,
		})),
	};
}

export interface LiveTurnView {
	key: string;
	trace: TernBotTrace;
	text: string;
	/** Bubbles laid out exactly as the finished feed row will be, so the handoff never reflows. */
	parts: string[];
	variant: "bubble" | "auto";
	streaming: boolean;
}

/**
 * The start-side bubble for a bot's live turn, or null when there is none or the thread
 * already holds the finished reply (same id or same text).
 */
export function liveTurnView(
	bot: BotLive | undefined,
	feed: ReadonlyArray<{ id: string; side: string; text: string }>,
): LiveTurnView | null {
	const turn: LiveTurn | undefined = bot?.turn;
	if (!turn) return null;
	if (!turn.streaming) {
		const text = turn.text.trim();
		if (feed.some((f) => f.side === "start" && (f.id === turn.msgId || (text && f.text.trim() === text)))) return null;
	}
	if (!turn.text && turn.tools.length === 0) return null;
	const parts = turn.text.trim() ? splitReply(turn.text) : [];
	return {
		// Same key as the feed row that replaces it (`message-<msgId>`), so the node updates in place.
		key: turn.msgId || "turn-pending",
		trace: toolTrace(turn.tools),
		text: turn.text,
		parts,
		variant: replyVariant(parts),
		streaming: turn.streaming,
	};
}

const PHASE_TEXT: Record<string, string> = {
	queued: "Queued…",
	thinking: "Thinking…",
	tools: "Using tools…",
	writing: "Writing…",
};

/** Dock row text while the bot works, or null when it does not. */
export function workingText(bot: BotLive | undefined): string | null {
	if (!bot || bot.link !== "live") return null;
	const working = bot.working ?? (bot.turn?.streaming ? { phase: "writing" as const } : undefined);
	if (!working && bot.state !== "working") return null;
	if (working && "activity" in working && working.activity) return working.activity;
	return PHASE_TEXT[working?.phase ?? "thinking"] ?? "Working…";
}

/**
 * A blocked bot's open question or approval, as the Hub shows it. A question is
 * answered from the composer: omp closes an open `ask` when a message arrives and
 * the bot reads that message. An approval only resolves in the bot's own chat.
 */
export function openAsk(
	bot: BotLive | undefined,
): { kind: "question" | "approval"; text: string; placeholder: string } | null {
	const ask = bot?.link === "live" ? bot.ask : undefined;
	if (!ask) return null;
	if (ask.kind === "approval") {
		return { kind: "approval", text: "Waiting for your approval in its chat.", placeholder: "Message…" };
	}
	return { kind: "question", text: ask.text?.trim() || "It asked you a question.", placeholder: "Type your answer…" };
}

/** Pending hygiene cards: every finding the owner has not kept or retired in this session. */
export function hygieneQueue(plan: HygienePlan | null, dismissed: Record<string, boolean>): HygieneItem[] {
	return (plan?.items ?? []).filter((item) => !dismissed[item.id]);
}

/** Only a same-bank invalidate proposal with a distinct replacement can be retired from the Hub. */
export function canRetireHygiene(item: HygieneItem): boolean {
	return item.proposal.action === "invalidate" && !!item.bank && item.proposal.oldId !== item.proposal.replacementId;
}

/** Owner-facing kind label for a hygiene card. */
export function hygieneKindLabel(kind: HygieneKind): string {
	switch (kind) {
		case "replaced":
			return "Replaced";
		case "dead":
			return "Dead";
		case "rule-drift":
			return "Rule drift";
		case "junk":
			return "Junk";
		default:
			return "Insights";
	}
}

/** Message props for a pending send: status line, receipt chips, Retry when it failed. */
/** Message props for a pending send: status line, receipt chips, Retry when it failed. */
export function outboxProps(item: OutboxItem): Record<string, unknown> {
	const pending = item.phase === "sending" || item.phase === "waking";
	return {
		...(pending ? { pending: true } : {}),
		status: statusLine(item.phase),
		reactions: item.reactions.length
			? item.reactions.map((r) => ({ text: r.text, count: 0 }))
			: [{ text: item.phase === "failed" ? "⚠️" : "🕓", count: 0 }],
		...(item.phase === "failed" ? { actions: [{ act: `retry:${item.clientId}`, icon: "refresh", title: "Retry" }] } : {}),
	};
}

export const MAX_BUBBLES = 6;

/**
 * Chat-sized replies read as texts: bubbles. Long or code-bearing replies stay prose, where
 * wide tables and code blocks have room.
 */
export function replyVariant(parts: string[]): "bubble" | "auto" {
	return parts.every((p) => p.length <= 400 && !FENCE.test(p) && !TABLE.test(p)) ? "bubble" : "auto";
}

const FENCE = /^\s*(```|~~~)/;
const LIST = /^\s*(?:[-*+]|\d+[.)])\s/;
const TABLE = /^\s*\|/;

type BlockKind = "text" | "list" | "table" | "code";

/**
 * Splits a reply into chat bubbles at blank-line paragraph breaks. Fenced code stays whole
 * (blank lines inside included); adjacent list or table paragraphs merge into one bubble.
 * At most `cap` bubbles: the rest joins the last.
 */
export function splitReply(text: string, cap = MAX_BUBBLES): string[] {
	const blocks: { kind: BlockKind; lines: string[] }[] = [];
	let cur: { kind: BlockKind; lines: string[] } | null = null;
	let fence: string | null = null;
	for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
		if (fence) {
			cur!.lines.push(line);
			if (line.trim().startsWith(fence)) fence = null;
			continue;
		}
		const open = FENCE.exec(line);
		if (open) {
			if (!cur || cur.kind !== "code") {
				cur = { kind: "code", lines: [] };
				blocks.push(cur);
			}
			cur.lines.push(line);
			fence = open[1]!;
			continue;
		}
		if (!line.trim()) {
			cur = null;
			continue;
		}
		if (!cur) {
			const kind: BlockKind = LIST.test(line) ? "list" : TABLE.test(line) ? "table" : "text";
			const prev = blocks.at(-1);
			// A loose list (blank lines between items) or an indented continuation stays one bubble.
			if (prev && prev.kind === "list" && (kind === "list" || /^\s{2,}\S/.test(line))) {
				prev.lines.push("", line);
				cur = prev;
				continue;
			}
			if (prev && prev.kind === "table" && kind === "table") {
				prev.lines.push("", line);
				cur = prev;
				continue;
			}
			cur = { kind, lines: [] };
			blocks.push(cur);
		} else if (cur.kind === "code") {
			// Text right after a closing fence starts its own paragraph.
			cur = { kind: LIST.test(line) ? "list" : TABLE.test(line) ? "table" : "text", lines: [] };
			blocks.push(cur);
		}
		cur.lines.push(line);
	}
	const parts = blocks.map((b) => b.lines.join("\n").trimEnd()).filter((p) => p.trim());
	if (parts.length <= cap) return parts.length ? parts : [text];
	return [...parts.slice(0, cap - 1), parts.slice(cap - 1).join("\n\n")];
}
