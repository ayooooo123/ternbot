import { closeSync, constants, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { continuesSession, SESSIONS_DIR } from "./registry.ts";
import type { TernBotFeedItem, TernBotRuntimeRecord } from "./types.ts";

// One completed public message can precede more tool calls in the same run.
export function publicReply(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const { role, content, stopReason, phase } = message as {
		role?: string; content?: unknown; stopReason?: string; phase?: string;
	};
	if (role !== "assistant" || stopReason === "error" || stopReason === "aborted") return "";
	if (phase != null && phase !== "commentary" && phase !== "final_answer") return "";
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block?.type !== "text" || typeof block.text !== "string") continue;
		if (block.phase != null && block.phase !== "commentary" && block.phase !== "final_answer") continue;
		if (typeof block.textSignature === "string" && block.textSignature.startsWith("{")) {
			try {
				const tag = JSON.parse(block.textSignature).phase;
				if (tag != null && tag !== "commentary" && tag !== "final_answer") continue;
			} catch {
				continue;
			}
		}
		parts.push(block.text);
	}
	return parts.join("\n").trim();
}

// A file of the bot's session: in the bot's folder, and the session itself or a file
// that continues it after compaction.
export function matchesBotSession(file: string, expected: Pick<TernBotRuntimeRecord, "botId" | "sessionId">, botId: string): boolean {
	if (expected.botId !== botId || !/^[a-z0-9_-]+$/.test(botId) || dirname(file) !== join(SESSIONS_DIR, botId)) return false;
	return basename(file).endsWith(`_${expected.sessionId}.jsonl`) || continuesSession(file, expected.sessionId);
}

// Tern reports the session file a pane started with. After compaction the bot writes a
// newer file that continues it; return that file only when it is the bot's live session
// and continues the pane's own, looking in the bot's folder and nowhere else.
export function liveSessionFile(
	paneFile: string, runtime: Pick<TernBotRuntimeRecord, "botId" | "sessionId">, botId: string,
): string | undefined {
	if (matchesBotSession(paneFile, runtime, botId)) return paneFile;
	const dir = dirname(paneFile);
	const paneSession = /_([0-9a-f-]{36})\.jsonl$/.exec(basename(paneFile))?.[1];
	if (!paneSession || runtime.botId !== botId || dir !== join(SESSIONS_DIR, botId)) return undefined;
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return undefined;
	}
	const name = names.find((n) => n.endsWith(`_${runtime.sessionId}.jsonl`));
	const file = name && join(dir, name);
	return file && matchesBotSession(file, runtime, botId) && continuesSession(file, paneSession) ? file : undefined;
}

// A bot already running at install time has not loaded the message_end hook.
// Only inspect its live session file (see liveSessionFile), never enumerate a session store.
export function activeReplies(
	file: string, runtime: TernBotRuntimeRecord, target: Pick<TernBotFeedItem, "botId" | "author" | "icon" | "ternSession">,
): TernBotFeedItem[] {
	if (!matchesBotSession(file, runtime, target.botId)) return [];
	let fd: number;
	try {
		fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (err) {
		if (["ENOENT", "ELOOP", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "")) return [];
		throw err;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) return [];
		const result: TernBotFeedItem[] = [];
		// Start at the newest complete record. A tool dump must not make every Hub poll read the entire log.
		const start = Math.max(0, stat.size - 2 * 1024 * 1024);
		const tail = Buffer.allocUnsafe(stat.size - start);
		const size = readSync(fd, tail, 0, tail.length, start);
		if (size === 0) return [];
		let end = tail.lastIndexOf(10, size - 1);
		while (end > 0 && result.length < 12) {
			const prev = tail.lastIndexOf(10, end - 1);
			if (prev < 0 && start > 0) break;
			const line = tail.subarray(prev + 1, end);
			end = prev;
			if (!line.includes('"assistant"')) continue;
			let entry;
			try { entry = JSON.parse(line.toString()); } catch { continue; }
			if (entry?.type !== "message" || typeof entry.id !== "string") continue;
			const text = publicReply(entry.message);
			if (!text || !Number.isFinite(Date.parse(entry.timestamp))) continue;
			result.push({ ...target, id: entry.id, createdAt: entry.timestamp, text: text.slice(0, 4096), side: "start" });
		}
		return result.reverse();
	} finally {
		closeSync(fd);
	}
}
