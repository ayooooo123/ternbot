// Pure pieces of cross-bot forwarding: target resolution, the one-hop loop guard,
// the provenance marker, and the compact peer roster for specialist prompts.
import { resolveBotByToken } from "./registry.ts";
import type { TernBotRecord, TernBotRegistryFile } from "./types.ts";

export type ForwardTarget = { id: "primary"; bot: null } | { id: string; bot: TernBotRecord };

/** `primary`, `@primary` or `Primary` is always the registered primary; else a registered bot id or name. */
export function resolveTarget(token: string, reg: TernBotRegistryFile): ForwardTarget | null {
	const clean = token.trim().replace(/^@/, "");
	if (clean.toLowerCase() === "primary") return { id: "primary", bot: null };
	const bot = resolveBotByToken(clean, reg);
	return bot ? { id: bot.id, bot } : null;
}

const MARKER = /\[Forwarded from @[a-z0-9_-]+ \(hop=(\d+)\)\]/i;

/** Hops a text has already taken: 0 unless it carries a forward marker. */
export function forwardHop(text: string): number {
	const m = MARKER.exec(text);
	return m ? Math.max(1, Number(m[1])) : 0;
}

export function forwardText(fromId: string, text: string): string {
	return `[Forwarded from @${fromId} (hop=1)]\n${text}`;
}

export type ForwardError = "already_forwarded" | "same_bot" | "unknown_target" | "empty";

/** Max one hop: a forwarded text never moves again, and a bot never forwards to itself. */
export function checkForward(
	fromId: string,
	target: ForwardTarget | null,
	text: string,
	attachmentCount: number,
): ForwardError | null {
	if (!target) return "unknown_target";
	if (target.id === fromId.trim().replace(/^@/, "").toLowerCase()) return "same_bot";
	if (forwardHop(text) >= 1) return "already_forwarded";
	if (!text.trim() && attachmentCount === 0) return "empty";
	return null;
}

export const ROSTER_CAP = 2400;

function firstLine(role: string, max: number): string {
	const line = role.split(/(?<=[.!?])\s|\n/)[0]?.trim() ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** One line per peer (`id: scope`), primary first, the caller left out, capped at ROSTER_CAP chars. */
export function peerRoster(reg: TernBotRegistryFile, selfId: string, cap = ROSTER_CAP): string {
	const lines = ["primary: coordinator; cross-project, ambiguous or multi-bot asks"];
	for (const b of Object.values(reg.bots)) {
		if (b.id === selfId) continue;
		lines.push(`${b.id}: ${firstLine(b.role || b.preset, 68) || b.preset}`);
	}
	let out = "";
	for (const line of lines) {
		const next = out ? `${out}\n${line}` : line;
		if (next.length > cap) break;
		out = next;
	}
	return out;
}

export const MISROUTE_RULE = [
	"Misrouted messages: if an owner message belongs to another bot's project or domain (or is a coordinator or cross-project ask), do not work on it here and do not drop it.",
	"Call `bot_forward` with the owner's verbatim text and every attachment path to the right bot (`primary` if unsure), then reply in one plain line: \"Sent to @<target> (this is <topic>, not mine).\"",
	"If a message mixes your domain and another's, do only your part and forward the rest with its attachments. Never forward a message that already starts with [Forwarded from ...].",
].join("\n");
