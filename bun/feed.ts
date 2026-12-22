import { closeSync, constants, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { continuesSession, SESSIONS_DIR } from "./registry.ts";
import type { TernBotFeedItem, TernBotRuntimeRecord, TernBotToolStep, TernBotTrace } from "./types.ts";

// Caps keep every saved reply and every Hub poll small: a trace is at most a few KB.
export const TRACE_THINKING_MAX = 1200;
export const TRACE_TOOLS_MAX = 16;
export const TRACE_FIELD_MAX = 120;
export const TRACE_HINT_MAX = 160;

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const TARGET_KEYS = ["path", "command", "query", "pattern", "url", "file", "code"];

/** One tool call as a short row: no raw arguments beyond its target and intent label. */
export function toolStep(id: string, name: string, args: unknown): TernBotToolStep {
	const step: TernBotToolStep = { id: String(id).slice(0, 80), name: clip(name || "tool", 40), status: "running" };
	if (args && typeof args === "object" && !Array.isArray(args)) {
		const a = args as Record<string, unknown>;
		const key = TARGET_KEYS.find((k) => typeof a[k] === "string" && a[k]);
		if (key) step.target = clip(a[key] as string, TRACE_FIELD_MAX);
		if (typeof a.i === "string" && a.i.trim()) step.intent = clip(a.i, TRACE_FIELD_MAX);
	}
	return step;
}

function firstLine(content: unknown): string | undefined {
	const text = typeof content === "string"
		? content
		: Array.isArray(content) ? content.find((b) => b?.type === "text" && typeof b.text === "string")?.text : undefined;
	const line = typeof text === "string" ? text.split("\n").find((l) => l.trim()) : undefined;
	return line ? clip(line, TRACE_HINT_MAX) : undefined;
}

/**
 * Collects the thinking and tool calls of a run, in order. A public reply closes the
 * steps before it into that reply's trace; steps after the last reply stay pending.
 * Both the session-file reader and the live harness hooks feed it.
 */
export class TraceBuilder {
	private thinking: string[] = [];
	private tools: TernBotToolStep[] = [];
	private more = 0;

	private addThinking(text: string): void {
		const t = text.trim();
		if (t) this.thinking.push(t);
	}

	addCall(id: string, name: string, args: unknown): void {
		if (this.tools.some((s) => s.id === id)) return;
		this.tools.push(toolStep(id, name, args));
		if (this.tools.length > TRACE_TOOLS_MAX) {
			this.tools.shift();
			this.more += 1;
		}
	}

	addResult(id: string, isError: boolean, content?: unknown): void {
		const step = this.tools.find((s) => s.id === id);
		if (!step) return;
		step.status = isError ? "error" : "done";
		const hint = isError ? firstLine(content) : undefined;
		if (hint) step.hint = hint;
	}

	/** Feeds one assistant message; returns the closed trace when it carries a public reply. */
	addMessage(message: unknown): { text: string; trace?: TernBotTrace } | null {
		const text = publicReply(message);
		const content = message && typeof message === "object" && "content" in message ? message.content : undefined;
		const blocks = Array.isArray(content) ? content : [];
		// Steps before the reply text belong to the reply; calls after it start the next run.
		let closed: TernBotTrace | undefined;
		let replied = !text;
		for (const block of blocks) {
			if (block?.type === "thinking" && typeof block.thinking === "string") this.addThinking(block.thinking);
			else if (block?.type === "toolCall" && typeof block.id === "string") this.addCall(block.id, block.name, block.arguments);
			else if (block?.type === "text" && !replied) {
				replied = true;
				closed = this.take();
			}
		}
		if (!text) return null;
		return { text, ...(closed ? { trace: closed } : {}) };
	}

	/** The steps since the last reply, without clearing them. */
	pending(): TernBotTrace | undefined {
		if (!this.thinking.length && !this.tools.length) return undefined;
		const trace: TernBotTrace = {};
		const thought = this.thinking.join("\n\n");
		if (thought) trace.thinking = thought.length > TRACE_THINKING_MAX ? `${thought.slice(0, TRACE_THINKING_MAX - 1)}…` : thought;
		if (this.tools.length) trace.tools = this.tools.map((s) => ({ ...s }));
		if (this.more) trace.more = this.more;
		return trace;
	}

	private take(): TernBotTrace | undefined {
		const trace = this.pending();
		this.thinking = [];
		this.tools = [];
		this.more = 0;
		return trace;
	}
}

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
		if (!isPublicTextBlock(block)) continue;
		parts.push(block.text);
	}
	return parts.join("\n").trim();
}

/** A text block the user may see: not a hidden reasoning or analysis phase. */
export function isPublicTextBlock(block: unknown): block is { type: "text"; text: string } {
	if (!block || typeof block !== "object") return false;
	const b = block as { type?: unknown; text?: unknown; phase?: unknown; textSignature?: unknown };
	if (b.type !== "text" || typeof b.text !== "string") return false;
	if (b.phase != null && b.phase !== "commentary" && b.phase !== "final_answer") return false;
	if (typeof b.textSignature === "string" && b.textSignature.startsWith("{")) {
		try {
			const tag = JSON.parse(b.textSignature).phase;
			if (tag != null && tag !== "commentary" && tag !== "final_answer") return false;
		} catch {
			return false;
		}
	}
	return true;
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
	return sessionActivity(file, runtime, target).replies;
}

const REPLY_LIMIT = 12;

/** The newest replies of a live session file with their traces, and the steps after the last reply. */
export function sessionActivity(
	file: string, runtime: TernBotRuntimeRecord, target: Pick<TernBotFeedItem, "botId" | "author" | "icon" | "ternSession">,
): { replies: TernBotFeedItem[]; pending?: TernBotTrace } {
	const none = { replies: [] };
	if (!matchesBotSession(file, runtime, target.botId)) return none;
	let fd: number;
	try {
		fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
	} catch (err) {
		if (["ENOENT", "ELOOP", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "")) return [];
		throw err;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) return none;
		// Start at the newest complete record. A tool dump must not make every Hub poll read the entire log.
		const start = Math.max(0, stat.size - 2 * 1024 * 1024);
		const tail = Buffer.allocUnsafe(stat.size - start);
		const size = readSync(fd, tail, 0, tail.length, start);
		if (size === 0) return none;
		// Walk back to one reply past the limit (the boundary of the oldest kept reply's run),
		// then replay forward so each tool result meets its call.
		type Rec = { kind: "assistant"; entry: any } | { kind: "result"; id: string; isError: boolean; content?: unknown };
		const recs: Rec[] = [];
		let replies = 0;
		let end = tail.lastIndexOf(10, size - 1);
		while (end > 0 && replies <= REPLY_LIMIT) {
			const prev = tail.lastIndexOf(10, end - 1);
			if (prev < 0 && start > 0) break;
			const line = tail.subarray(prev + 1, end);
			end = prev;
			if (line.includes('"toolResult"')) {
				// Results can be huge: read the id and error flag without parsing the output.
				const head = line.subarray(0, 64 * 1024).toString();
				const id = /"toolCallId":"([^"]+)"/.exec(head)?.[1];
				if (!id || !head.includes('"role":"toolResult"')) continue;
				const isError = /"isError":true/.test(line.toString());
				let content: unknown;
				if (isError) {
					// The first text of the output, decoded from the head only.
					const raw = /"text":"((?:[^"\\]|\\.){0,2000})/.exec(head)?.[1]?.replace(/\\u?[0-9a-fA-F]{0,3}$|\\$/, "");
					try { content = raw === undefined ? undefined : JSON.parse(`"${raw}"`); } catch { content = raw; }
				}
				recs.push({ kind: "result", id, isError, content });
				continue;
			}
			if (!line.includes('"assistant"')) continue;
			let entry;
			try { entry = JSON.parse(line.toString()); } catch { continue; }
			if (entry?.type !== "message" || typeof entry.id !== "string" || entry.message?.role !== "assistant") continue;
			recs.push({ kind: "assistant", entry });
			if (publicReply(entry.message)) replies += 1;
		}
		const builder = new TraceBuilder();
		const result: TernBotFeedItem[] = [];
		for (const rec of recs.reverse()) {
			if (rec.kind === "result") {
				builder.addResult(rec.id, rec.isError, rec.content);
				continue;
			}
			const { entry } = rec;
			const reply = builder.addMessage(entry.message);
			if (!reply || !Number.isFinite(Date.parse(entry.timestamp))) continue;
			result.push({
				...target, id: entry.id, createdAt: entry.timestamp, text: reply.text.slice(0, 4096), side: "start",
				...(reply.trace ? { trace: reply.trace } : {}),
			});
		}
		const pending = builder.pending();
		return { replies: result.slice(-REPLY_LIMIT), ...(pending ? { pending } : {}) };
	} finally {
		closeSync(fd);
	}
}
