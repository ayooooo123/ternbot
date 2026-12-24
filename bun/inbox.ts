// Durable inbox: a message sent to a busy bot waits here, in order, until its text
// shows up in the bot's session. A restart replays what never arrived, so nothing is lost.
// Lives in inbox/, never runtime/: the runtime sweep deletes files it cannot parse as records.
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteJson, TERNBOT_DIR } from "./registry.ts";
import type { TernBotAttachment } from "./types.ts";

export const INBOX_DIR = join(TERNBOT_DIR, "inbox");

export interface InboxEntry {
	/** Unique per message, so two equal texts are two entries. */
	id: string;
	from: string;
	text: string;
	attachments?: TernBotAttachment[];
	attribution: "user" | "agent";
	/** Hub or CLI receipt id: raised to delivered when the text arrives. */
	clientId?: string;
	/** The bot was busy at send time, so this went in as a steer. */
	queued?: boolean;
	/** The text part the session will hold; used to see that it arrived. */
	match: string;
	at: string;
}

export function inboxPath(botKey: string): string {
	return join(INBOX_DIR, `${botKey}.json`);
}

export function loadInbox(botKey: string): InboxEntry[] {
	const p = inboxPath(botKey);
	if (!existsSync(p)) return [];
	try {
		const v = JSON.parse(readFileSync(p, "utf8"));
		return Array.isArray(v) ? (v as InboxEntry[]) : [];
	} catch {
		// Never drop a file we cannot read: move it aside for a human, start a fresh list.
		try {
			renameSync(p, `${p}.unreadable-${Date.now()}`);
		} catch {
			// Another reader moved it first.
		}
		return [];
	}
}

/** The text an entry is matched on changed (an attachment was gone on replay). */
export function rematchInbox(botKey: string, id: string, match: string): void {
	save(botKey, loadInbox(botKey).map((e) => (e.id === id ? { ...e, match } : e)));
}

function save(botKey: string, list: InboxEntry[]): void {
	mkdirSync(INBOX_DIR, { recursive: true });
	atomicWriteJson(inboxPath(botKey), list);
}

/** Appends at the end; never replaces an older entry. */
export function pushInbox(botKey: string, entry: InboxEntry): void {
	save(botKey, [...loadInbox(botKey), entry]);
}

/** Removes the oldest entry whose text arrived in the session and returns it. */
export function settleInbox(botKey: string, arrivedText: string): InboxEntry | undefined {
	const list = loadInbox(botKey);
	const i = list.findIndex((e) => e.match === arrivedText);
	if (i < 0) return undefined;
	const [gone] = list.splice(i, 1);
	save(botKey, list);
	return gone;
}

/** Text of a user message's content (string or blocks). */
export function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		const t = content.find((p) => p && typeof p === "object" && (p as { type?: string }).type === "text") as { text?: string } | undefined;
		return t?.text ?? "";
	}
	return "";
}

const KEYWORD_NOTES: Record<string, string> = {
	ultrathink: "think hard and step by step before you act",
	orchestrate: "split the work into parallel subagent tasks and coordinate them",
	workflowz: "drive the work as a multi-subagent workflow with the task tool",
	jevify: "classify the items in bulk with judge_batch",
	chillax: "this is a quick, light task",
};

/**
 * OMP adds its keyword notices only to a prompt that starts a turn. A steer misses them,
 * so the bot queues this short hidden note just before the message, in the same queue.
 */
export function keywordNotice(text: string): string | undefined {
	const prose = text.replace(/(```|~~~)[\s\S]*?\1/g, " ").replace(/`[^`\n]*`/g, " ");
	const found = Object.keys(KEYWORD_NOTES).filter((k) =>
		new RegExp(`(?<![\\w/\\\\.:-])${k}(?![\\w/\\\\-]|\\.\\w|\\(|::)`).test(prose),
	);
	if (found.length === 0) return undefined;
	return `The next message arrived mid-turn and uses the ${found.join(", ")} keyword${found.length > 1 ? "s" : ""}: ${found
		.map((k) => KEYWORD_NOTES[k])
		.join("; ")}.`;
}
