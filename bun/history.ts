// Older Hub messages, read on demand from a bot's omp transcripts. The feed files keep only
// the newest rows; the transcripts keep everything, so nothing else has to be stored.
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { publicReply } from "./feed.ts";
import { continuesSession, SESSIONS_DIR } from "./registry.ts";
import type { TernBotFeedItem } from "./types.ts";

const CHUNK = 1024 * 1024;
const TEXT_MAX = 4096;
/** One page reads at most this much, so a transcript full of tool output cannot freeze the Hub. */
const PAGE_BYTES = 48 * 1024 * 1024;
/** A longer line holds large tool output or images; only the text at its start is read. */
const LINE_MAX = 8 * 1024 * 1024;
const PREVIEW_BYTES = 64 * 1024;

export interface HistoryCursor {
	target: Pick<TernBotFeedItem, "botId" | "author" | "icon" | "ternSession">;
	/** Each transcript with the bytes not read yet and the rows read but not returned, oldest first. */
	files: Array<{ path: string; end: number; rows: TernBotFeedItem[]; skipping?: boolean }>;
	seen: Set<string>;
}

/** A cursor at the end of every transcript that belongs to the bot's registered session. */
export function openHistory(sessionId: string, target: HistoryCursor["target"]): HistoryCursor {
	const dir = join(SESSIONS_DIR, target.botId);
	let names: string[] = [];
	try {
		names = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
	} catch {
		// the bot has never run
	}
	const files = names
		.map((n) => join(dir, n))
		.filter((path) => path.endsWith(`_${sessionId}.jsonl`) || continuesSession(path, sessionId))
		.map((path) => ({ path, end: -1, rows: [] }));
	return { target, files, seen: new Set() };
}

function rowFrom(line: Buffer, target: HistoryCursor["target"]): TernBotFeedItem | null {
	// Tool output can be megabytes; the role sits near the start, so skip it without parsing.
	const head = line.subarray(0, 4096).toString("latin1");
	if (!head.includes('"type":"message"') || head.includes('"role":"toolResult"')) return null;
	let entry: { type?: string; id?: string; timestamp?: string; message?: { role?: string; content?: unknown; attribution?: string } };
	try {
		entry = JSON.parse(line.toString("utf8"));
	} catch {
		return null;
	}
	const { message, id, timestamp } = entry;
	if (entry.type !== "message" || !message || typeof id !== "string" || !Number.isFinite(Date.parse(timestamp ?? ""))) return null;
	const base = { id, createdAt: timestamp!, icon: target.icon, botId: target.botId, ternSession: target.ternSession };
	if (message.role === "assistant") {
		const text = publicReply(message);
		return text ? { ...base, author: target.author, side: "start", text: text.slice(0, TEXT_MAX) } : null;
	}
	if (message.role !== "user") return null;
	const raw = typeof message.content === "string"
		? message.content
		: Array.isArray(message.content)
			? message.content.map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")).filter(Boolean).join("\n")
			: "";
	// Agent text with no sender is a harness notice, not a chat message.
	if (message.attribution === "agent" && !raw.startsWith("[from @")) return null;
	const text = raw.replace(/^\[from @hub\]\s*/, "").trim();
	return text ? { ...base, author: `You → @${target.botId}`, side: "end", text: text.slice(0, TEXT_MAX) } : null;
}

/**
 * The owner's message in a line too long to parse, from its first bytes: omp writes the text before
 * any image. A bot's reply stays out, because what marks it as hidden can sit past the cut.
 */
function rowFromHead(head: string, target: HistoryCursor["target"]): TernBotFeedItem | null {
	const field = (name: string) => new RegExp(`"${name}":"((?:[^"\\\\]|\\\\.)*)`).exec(head)?.[1];
	const raw = field("text") ?? field("content");
	if (!head.includes('"message":{"role":"user"') || raw === undefined) return null;
	let text: string;
	try {
		// The cut can fall inside a \u escape.
		text = JSON.parse(`"${raw.replace(/\\u[0-9a-fA-F]{0,3}$/, "")}"`) as string;
	} catch {
		return null;
	}
	return rowFrom(Buffer.from(JSON.stringify({ type: "message", id: field("id"), timestamp: field("timestamp"), message: { role: "user", content: text } })), target);
}

/** Reads one more chunk of a transcript, backward; returns the bytes read. */
function readBack(file: HistoryCursor["files"][number], target: HistoryCursor["target"]): number {
	let fd: number;
	try {
		fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		file.end = 0; // deleted since the cursor opened; the other files still have history
		return 0;
	}
	try {
		if (file.end < 0) file.end = fstatSync(fd).size;
		if (file.skipping) {
			// Inside an oversized line: look for the newline before it.
			const start = Math.max(0, file.end - CHUNK);
			const buf = Buffer.allocUnsafe(file.end - start);
			const got = readSync(fd, buf, 0, buf.length, start);
			const nl = buf.subarray(0, got).lastIndexOf(10);
			file.end = nl < 0 ? start : start + nl + 1;
			file.skipping = nl < 0 && start > 0;
			if (!file.skipping) {
				const head = Buffer.allocUnsafe(PREVIEW_BYTES);
				const row = rowFromHead(head.subarray(0, readSync(fd, head, 0, PREVIEW_BYTES, file.end)).toString("utf8"), target);
				if (row) file.rows.unshift(row);
			}
			return got;
		}
		let total = 0;
		// A line longer than the chunk needs a larger one.
		for (let size = CHUNK; ; size *= 2) {
			const start = Math.max(0, file.end - size);
			const buf = Buffer.allocUnsafe(file.end - start);
			const got = readSync(fd, buf, 0, buf.length, start);
			total += got;
			const from = start === 0 ? 0 : buf.indexOf(10) + 1;
			if (start > 0 && (from === 0 || from >= got)) {
				if (size < LINE_MAX) continue;
				file.end = start;
				file.skipping = true;
				return total;
			}
			const rows: TernBotFeedItem[] = [];
			for (let at = from; at < got; ) {
				const nl = buf.indexOf(10, at);
				const stop = nl < 0 || nl >= got ? got : nl;
				const row = rowFrom(buf.subarray(at, stop), target);
				if (row) rows.push(row);
				at = stop + 1;
			}
			file.rows = rows.concat(file.rows);
			file.end = start + from;
			return total;
		}
	} finally {
		closeSync(fd);
	}
}

/** The next older page, oldest row first. `done` means the start of the chat was reached. */
export function olderPage(cursor: HistoryCursor, limit = 40): { rows: TernBotFeedItem[]; done: boolean } {
	const out: TernBotFeedItem[] = [];
	let budget = PAGE_BYTES;
	while (out.length < limit) {
		// The newest row overall is known only once every file has one ready.
		const dry = cursor.files.find((f) => f.rows.length === 0 && f.end !== 0);
		if (dry) {
			if (budget <= 0) return { rows: out.reverse(), done: false };
			budget -= readBack(dry, cursor.target);
			continue;
		}
		let newest: HistoryCursor["files"][number] | undefined;
		for (const f of cursor.files) {
			if (f.rows.length && (!newest || f.rows.at(-1)!.createdAt > newest.rows.at(-1)!.createdAt)) newest = f;
		}
		if (!newest) return { rows: out.reverse(), done: true };
		const row = newest.rows.pop()!;
		// Compaction can copy entries into the next file.
		if (cursor.seen.has(row.id)) continue;
		cursor.seen.add(row.id);
		out.push(row);
	}
	return { rows: out.reverse(), done: false };
}
