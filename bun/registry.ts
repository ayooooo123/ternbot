import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type {
	TernBotFeedItem,
	TernBotLibraryItem,
	TernBotReceipt,
	TernBotPresetName,
	TernBotRecord,
	TernBotRegistryFile,
	TernBotRuntimeRecord,
} from "./types.ts";

export const TERNBOT_DIR = process.env.TERNBOT_DIR || join(homedir(), ".omp", "agent", "ternbot");

/** The code version install.sh last installed (`<commit>-<content hash>`), or null. */
export function installedVersion(): string | null {
	try {
		return readFileSync(join(TERNBOT_DIR, "VERSION"), "utf8").trim() || null;
	} catch {
		return null;
	}
}
export const BOTS_PATH = join(TERNBOT_DIR, "bots.json");
export const FEED_PATH = join(TERNBOT_DIR, "feed.json");
export const RUNTIME_DIR = join(TERNBOT_DIR, "runtime");
export const SOCK_DIR = join(TERNBOT_DIR, "sock");
export const SESSIONS_DIR = join(homedir(), ".omp", "agent", "sessions", "ternbot");
export const LAUNCHER_PATH = join(TERNBOT_DIR, "launcher.sh");
export const EXTENSION_PATH = join(TERNBOT_DIR, "extension.ts");

/** Machine-specific prompt rules (hosts, devices) live in an untracked
 * `host.json` beside the data, so the tracked sources stay generic. */
const HOST_RULES: Record<string, string> = (() => {
	try {
		return JSON.parse(readFileSync(join(TERNBOT_DIR, "host.json"), "utf8"));
	} catch {
		return {};
	}
})();
export function hostRule(key: string, fallback: string): string {
	const v = HOST_RULES[key];
	return typeof v === "string" && v ? v : fallback;
}

export interface PresetTemplate {
	preset: TernBotPresetName;
	icon: string;
	color: string;
	role: string;
	toolProfile: string[] | null;
	defaultMaxIterations?: number;
	defaultMaxTimeSeconds?: number;
	defaultRunTimeoutSeconds?: number;
}

export const PRESETS: Record<TernBotPresetName, PresetTemplate> = {
	lab: {
		preset: "lab",
		icon: "🔬",
		color: "emerald",
		role: [
			"Autonomous optimization & benchmark specialist running OMP's built-in /autoresearch mode.",
			"Always stay on your assigned autoresearch/* branch.",
			"Every init_experiment call MUST set max_iterations (default 15).",
			hostRule("labOffload", "Heavy builds and benchmarks MUST run on the configured build host, never on this machine."),
		].join(" "),
		// MUST be null/unrestricted so built-in /autoresearch and its 4 experiment tools load.
		toolProfile: null,
		defaultMaxIterations: 15,
		defaultMaxTimeSeconds: 3600,
		defaultRunTimeoutSeconds: 600,
	},
	ship: {
		preset: "ship",
		icon: "🔨",
		color: "amber",
		role: [
			"Implementation engineer: smallest change that fully solves the task.",
			"Work only in a feature branch or an ovnfs checkout; open or update PRs, never push to or merge main.",
			"Verify on the exact head SHA you report.",
			"End every result with Checked vs Not checked.",
		].join(" "),
		toolProfile: null,
	},
	fleet: {
		preset: "fleet",
		icon: "📡",
		color: "cyan",
		role: [
			hostRule("fleetScope", "Fleet ops for the configured hosts, test devices, and CI."),
			hostRule("fleetDevice", "Use only the designated test device, never a production phone."),
			"Reuse the SSH ControlMaster and batch SSH calls into one round trip.",
			"No destructive or paid change without explicit approval.",
		].join(" "),
		toolProfile: null,
	},
	scout: {
		preset: "scout",
		icon: "🧠",
		color: "indigo",
		role: [
			"Read-only deep tracer and code synthesizer.",
			"Trace behavior end to end and cite every claim with file:line or URL.",
			"Answer mobile-first: BLUF, concise, no edits.",
		].join(" "),
		toolProfile: ["read", "grep", "glob", "find", "web_search"],
	},
	custom: {
		preset: "custom",
		icon: "🤖",
		color: "slate",
		role: "Dedicated specialist bot. Keep replies concise, actionable, and mobile-friendly.",
		toolProfile: null,
	},
};

export function ensureDirs(): void {
	mkdirSync(TERNBOT_DIR, { recursive: true });
	mkdirSync(RUNTIME_DIR, { recursive: true });
	mkdirSync(SOCK_DIR, { recursive: true });
	mkdirSync(SESSIONS_DIR, { recursive: true });
}

export function atomicWriteJson(filePath: string, data: unknown): void {
	ensureDirs();
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
	renameSync(tmp, filePath);
}

export function normalizeBotId(raw: string): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return cleaned || `bot-${Date.now().toString(36)}`;
}

export function defaultRegistry(cwd = join(homedir(), "projects"), ternSession = "TernBot"): TernBotRegistryFile {
	return {
		version: 1,
		primary: {
			sessionId: randomUUID().toLowerCase(),
			cwd,
			ternSession,
		},
		bots: {},
	};
}

export function loadRegistry(fallbackCwd?: string): TernBotRegistryFile {
	ensureDirs();
	if (!existsSync(BOTS_PATH)) {
		const initial = defaultRegistry(fallbackCwd);
		atomicWriteJson(BOTS_PATH, initial);
		return initial;
	}
	try {
		const parsed = JSON.parse(readFileSync(BOTS_PATH, "utf8")) as TernBotRegistryFile;
		if (!parsed || typeof parsed !== "object" || !parsed.primary || !parsed.bots) {
			throw new Error("malformed registry");
		}
		return parsed;
	} catch {
		const recovered = defaultRegistry(fallbackCwd);
		atomicWriteJson(BOTS_PATH, recovered);
		return recovered;
	}
}

export function saveRegistry(reg: TernBotRegistryFile): void {
	atomicWriteJson(BOTS_PATH, reg);
}

export function createOrUpdateBot(opts: {
	name: string;
	preset?: TernBotPresetName;
	role?: string;
	cwd: string;
	ternSession?: string;
	goal?: string;
	maxIterations?: number;
	maxTimeSeconds?: number;
	/** omp model selector; `null` clears a pinned model. */
	model?: string | null;
}): { bot: TernBotRecord; created: boolean } {
	const reg = loadRegistry(opts.cwd);
	const id = normalizeBotId(opts.name);
	const existing = reg.bots[id];
	const now = new Date().toISOString();
	if (existing) {
		if (opts.role) existing.role = opts.role;
		if (opts.cwd) existing.cwd = opts.cwd;
		if (opts.ternSession) existing.ternSession = opts.ternSession;
		if (opts.model === null) delete existing.model;
		else if (opts.model) existing.model = opts.model;
		if (existing.preset === "lab" && opts.goal) {
			existing.autoresearch = {
				goal: opts.goal,
				branch: existing.autoresearch?.branch ?? `autoresearch/${id}`,
				maxIterations: opts.maxIterations ?? existing.autoresearch?.maxIterations ?? 15,
				maxTimeSeconds: opts.maxTimeSeconds ?? existing.autoresearch?.maxTimeSeconds ?? 3600,
				runTimeoutSeconds: existing.autoresearch?.runTimeoutSeconds ?? 600,
			};
		}
		existing.updatedAt = now;
		saveRegistry(reg);
		return { bot: existing, created: false };
	}

	const presetKey: TernBotPresetName = opts.preset && opts.preset in PRESETS ? opts.preset : "custom";
	const tpl = PRESETS[presetKey];
	const bot: TernBotRecord = {
		id,
		name: opts.name.trim() || id,
		icon: tpl.icon,
		color: tpl.color,
		preset: presetKey,
		role: opts.role?.trim() || tpl.role,
		cwd: opts.cwd,
		sessionId: randomUUID().toLowerCase(),
		ternSession: opts.ternSession || reg.primary.ternSession || "TernBot",
		toolProfile: tpl.toolProfile ? [...tpl.toolProfile] : null,
		browserProfile: `ternbot-${id}`,
		...(opts.model ? { model: opts.model } : {}),
		library: [],
		createdAt: now,
		updatedAt: now,
	};

	if (presetKey === "lab") {
		bot.autoresearch = {
			// Empty goal = launch idle; launcher.sh auto-starts /autoresearch only on an explicit goal.
			goal: opts.goal?.trim() || "",
			branch: `autoresearch/${id}`,
			maxIterations: opts.maxIterations ?? tpl.defaultMaxIterations ?? 15,
			maxTimeSeconds: opts.maxTimeSeconds ?? tpl.defaultMaxTimeSeconds ?? 3600,
			runTimeoutSeconds: tpl.defaultRunTimeoutSeconds ?? 600,
		};
	}

	reg.bots[id] = bot;
	saveRegistry(reg);
	return { bot, created: true };
}

export function addLibraryItem(
	botId: string,
	item: Omit<TernBotLibraryItem, "id" | "createdAt">,
): TernBotLibraryItem | null {
	const reg = loadRegistry();
	const bot = reg.bots[botId];
	if (!bot) return null;
	const entry: TernBotLibraryItem = {
		id: randomUUID().slice(0, 8),
		title: item.title,
		pathOrUrl: item.pathOrUrl,
		kind: item.kind,
		createdAt: new Date().toISOString(),
	};
	bot.library.unshift(entry);
	bot.library = bot.library.slice(0, 100);
	bot.updatedAt = entry.createdAt;
	saveRegistry(reg);
	return entry;
}

export function socketPathFor(botId: string): string {
	ensureDirs();
	return join(SOCK_DIR, `${normalizeBotId(botId)}.sock`);
}

export function runtimePathFor(botId: string): string {
	ensureDirs();
	return join(RUNTIME_DIR, `${normalizeBotId(botId)}.json`);
}

export function writeRuntimeRecord(rec: TernBotRuntimeRecord): void {
	atomicWriteJson(runtimePathFor(rec.botId), rec);
}

export function removeRuntimeRecord(botId: string, expectedPid?: number): void {
	const p = runtimePathFor(botId);
	try {
		if (expectedPid !== undefined && existsSync(p)) {
			const rec = JSON.parse(readFileSync(p, "utf8")) as { pid?: unknown };
			if (typeof rec?.pid === "number" && rec.pid !== expectedPid) return;
		}
		rmSync(p, { force: true });
	} catch {
		// ignore
	}
}

export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export function readRuntimeRecord(botId: string): TernBotRuntimeRecord | null {
	const p = runtimePathFor(botId);
	if (!existsSync(p)) return null;
	try {
		const rec = JSON.parse(readFileSync(p, "utf8")) as TernBotRuntimeRecord;
		if (!rec || !isPidAlive(rec.pid)) {
			rmSync(p, { force: true });
			return null;
		}
		return rec;
	} catch {
		return null;
	}
}

export function listLiveRuntimes(): Record<string, TernBotRuntimeRecord> {
	ensureDirs();
	const out: Record<string, TernBotRuntimeRecord> = {};
	for (const file of readdirSync(RUNTIME_DIR)) {
		// hub-state.json is the Hub's saved state; reading it as a record would delete it.
		if (!file.endsWith(".json") || file === "hub-state.json") continue;
		const id = file.slice(0, -5);
		const rec = readRuntimeRecord(id);
		if (rec) out[id] = rec;
	}
	return out;
}

function sessionHeader(file: string): { id?: string; continuationOf?: string } | null {
	let fd: number;
	try {
		fd = openSync(file, "r");
	} catch {
		return null;
	}
	try {
		const buf = Buffer.alloc(16 * 1024);
		const lines = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString("utf8").split("\n").slice(0, 4);
		for (const line of lines) {
			try {
				const rec = JSON.parse(line);
				if (rec?.type === "session") return rec;
			} catch {
				// a cut line holds no header
			}
		}
		return null;
	} finally {
		closeSync(fd);
	}
}

// Compaction starts a new file whose header continues the old session. True when
// `file` is session `id` or continues it through files in the same folder. A long-lived
// bot compacts without limit, so the walk ends only at the chain's root or a repeated file.
export function continuesSession(file: string, id: string): boolean {
	const dir = dirname(file);
	const seen = new Set<string>();
	let names: string[] | null = null;
	for (let path: string | undefined = file; path && !seen.has(path); ) {
		seen.add(path);
		const head = sessionHeader(path);
		if (head?.id === id) return true;
		const prev = head?.continuationOf;
		if (!prev || !/^[0-9a-f-]{36}$/.test(prev)) return false;
		names ??= readdirSync(dir);
		const name = names.find((n) => n.endsWith(`_${prev}.jsonl`));
		path = name ? join(dir, name) : undefined;
	}
	return false;
}

// Tern restores a tab with its command line but not its environment, so a
// restored bot knows itself only by its session: a file in the bot's folder
// that is its registered session or continues it.
export function identityForSessionFile(
	reg: TernBotRegistryFile,
	file: string | undefined,
): { role: "primary" | "bot"; botId: string } | null {
	if (!file || dirname(dirname(file)) !== SESSIONS_DIR) return null;
	const botId = basename(dirname(file));
	const registered = botId === "primary" ? reg.primary.sessionId : reg.bots[botId]?.sessionId;
	if (!registered || !continuesSession(file, registered)) return null;
	return { role: botId === "primary" ? "primary" : "bot", botId };
}

export function resolveBotByToken(token: string, reg: TernBotRegistryFile): TernBotRecord | null {
	const norm = normalizeBotId(token);
	if (reg.bots[norm]) return reg.bots[norm];
	const lower = token.trim().toLowerCase();
	for (const bot of Object.values(reg.bots)) {
		if (bot.name.toLowerCase() === lower) return bot;
	}
	return null;
}

// The CLI and the bot are separate writers. Never let one replace the other's
// messages, or traffic in a busy chat evict a different chat's entire history.
function threadPath(sessionId: string, side: TernBotFeedItem["side"]): string {
	if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) throw new Error("Invalid TernBot session id");
	return join(TERNBOT_DIR, `feed-${sessionId}-${side}.json`);
}

export function loadFeed(file = FEED_PATH): TernBotFeedItem[] {
	if (!existsSync(file)) return [];
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		return Array.isArray(parsed) ? (parsed as TernBotFeedItem[]) : [];
	} catch {
		return [];
	}
}

export function loadThread(sessionId: string, side: TernBotFeedItem["side"]): TernBotFeedItem[] {
	return loadFeed(threadPath(sessionId, side));
}

// Receipts: the CLI writes "sent" before delivery and "delivered" on the
// socket ack; the bot's extension moves them to "seen" when a run starts and
// "done" when it ends. Ranks only rise, so the two writers cannot undo each other.
const RECEIPT_RANK: Record<TernBotReceipt, number> = { sent: 0, queued: 1, delivered: 2, seen: 3, done: 4 };

export function isClientId(id: unknown): id is string {
	return typeof id === "string" && /^[a-zA-Z0-9-]{6,40}$/.test(id);
}

function receiptsPath(sessionId: string): string {
	if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) throw new Error("Invalid TernBot session id");
	return join(TERNBOT_DIR, `receipts-${sessionId}.json`);
}

export function loadReceipts(sessionId: string): Record<string, TernBotReceipt> {
	try {
		const parsed = JSON.parse(readFileSync(receiptsPath(sessionId), "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

/**
 * Raises `ids` to `to`. With `ids` null (a run's start or end), raises every receipt below `to`
 * except a queued one (only its arrival raises it); a `done` sweep closes only receipts already seen.
 */
export function markReceipts(sessionId: string, ids: string[] | null, to: TernBotReceipt): void {
	const all = loadReceipts(sessionId);
	let changed = false;
	for (const id of ids ?? Object.keys(all)) {
		const cur = all[id];
		if (cur !== undefined && RECEIPT_RANK[cur] >= RECEIPT_RANK[to]) continue;
		if (cur === undefined && ids === null) continue;
		// A queued message is still only in the bot's inbox: only its arrival raises it.
		if (cur === "queued" && ids === null) continue;
		// A run's end closes only what that run saw: a send the bot has not answered yet stays open.
		if (ids === null && to === "done" && cur !== "seen") continue;
		delete all[id];
		all[id] = to;
		changed = true;
	}
	if (!changed) return;
	const keys = Object.keys(all);
	const kept = Object.fromEntries(keys.slice(-50).map((k) => [k, all[k]]));
	atomicWriteJson(receiptsPath(sessionId), kept);
}

// Older running bots don't write this file. Keep what the Hub already recovered
// when a large tool result pushes a public reply outside the next bounded read.
export function rememberReplies(sessionId: string, incoming: TernBotFeedItem[]): void {
	if (!incoming.length) return;
	const saved = loadThread(sessionId, "start");
	const last = saved.at(-1);
	const added = last ? incoming.filter(row => row.createdAt >= last.createdAt && !saved.some(x => x.id === row.id)) : incoming;
	if (added.length) atomicWriteJson(threadPath(sessionId, "start"), trimThread(saved.concat(added)));
}

// `[from @hub]`, `[from @x]`, `[Forwarded from @x (hop=1)]` and a leading `From @x:` / `From @x.`.
const SENDER_PREFIX = /^\s*(?:\[from @([\w-]+)\]|\[Forwarded from @([\w-]+)(?: \(hop=\d+\))?\]|From @([\w-]+)\s*(?::|—|-|\.|,)\s)\s*/;

/**
 * Who really sent an owner-side ("end") thread row: the bot named by the author
 * (`@x → @y`) or by the outermost non-hub `[from @x]` prefix, else the owner (null).
 * `body` drops every leading sender prefix; stored text stays unchanged.
 */
export function messageSender(author: string, text: string): { from: string; body: string } | null {
	let from = /^@([\w-]+) →/.exec(author)?.[1] ?? null;
	let body = text;
	for (let m = SENDER_PREFIX.exec(body); m; m = SENDER_PREFIX.exec(body)) {
		const id = m[1] ?? m[2] ?? m[3]!;
		if (!from && id !== "hub") from = id;
		body = body.slice(m[0].length);
	}
	if (!from || from === "hub") return null;
	return { from, body };
}

/**
 * The bot that sent a row, or null for the owner's own. The Hub gives each message it sends a full
 * UUID as id; such a row is the owner's even when its words start with "From @x.".
 */
export function rowSender(row: Pick<TernBotFeedItem, "id" | "side" | "author" | "text">): ReturnType<typeof messageSender> {
	if (row.side !== "end" || (/^[0-9a-f-]{36}$/i.test(row.id) && !row.author.startsWith("@"))) return null;
	return messageSender(row.author, row.text);
}

/** A row the owner has no use for: a bot's message, or a reply with no word in it (a bare "." ends a turn). */
export function isBotTraffic(row: Pick<TernBotFeedItem, "id" | "side" | "author" | "text" | "approval" | "attachments">): boolean {
	if (row.side === "end") return rowSender(row) !== null;
	return !row.approval && !row.attachments?.length && /^[\s.…·-]*$/.test(row.text);
}

/** Rows kept per side of a chat; older ones are read from the transcript (history.ts). */
const THREAD_ROWS = 30;

/** The newest rows, counting bot messages apart so a busy bot never pushes out the owner's own. */
function trimThread(rows: TernBotFeedItem[]): TernBotFeedItem[] {
	let owner = 0;
	let bots = 0;
	return rows
		.toReversed()
		.filter((row) => (isBotTraffic(row) ? ++bots <= 12 : ++owner <= THREAD_ROWS))
		.reverse();
}

export function appendFeedItem(
	sessionId: string,
	item: Omit<TernBotFeedItem, "id" | "createdAt"> & { id?: string },
): TernBotFeedItem {
	const file = threadPath(sessionId, item.side);
	const list = loadFeed(file);
	// A retried or duplicate write with the same id is a no-op.
	const known = item.id ? list.find((x) => x.id === item.id) : undefined;
	if (known) return known;
	const entry: TernBotFeedItem = {
		...item,
		id: item.id ?? randomUUID().slice(0, 8),
		createdAt: new Date().toISOString(),
	};
	list.push(entry);
	atomicWriteJson(file, trimThread(list));
	return entry;
}
