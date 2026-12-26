import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { TERNBOT_DIR } from "./registry.ts";

/** Longest fact text a hygiene card carries. */
const TEXT_MAX = 600;
/** Owner choices that survive rescans: item ids the owner kept (or restored with Undo). */
export const KEEP_FILE = "hygiene-keep.json";
/** Words too common to say two facts share a subject. */
const STOP_WORDS = new Set([
	"the", "and", "for", "are", "was", "with", "from", "that", "this", "use", "not", "but", "has", "have",
	"its", "into", "only", "when", "then", "than", "now", "first", "also", "via", "per", "all", "any",
]);
/** Share of the shorter fact's words the other must contain to count as the same subject. */
const SAME_SUBJECT_OVERLAP = 0.5;

/**
 * One same-key pair: an older live fact and the newest live fact with the same `key:` in one bank.
 * `id` is stable across scans (bank, old row, new row), so a Keep still matches after a rescan.
 */
export interface HygieneItem {
	id: string;
	/** True when both texts share a subject, so the Hub's scan step retires the older one without asking. */
	auto: boolean;
	bank: string;
	key: string;
	oldId: string;
	newId: string;
	oldText: string;
	newText: string;
}

export interface HygienePlan {
	generatedAt: string;
	scope: { banks: string[]; sinceDays?: number; bot?: string; cwd?: string };
	counts: { banks: number; liveRows: number; sameKey: number; kept: number };
	items: HygieneItem[];
}

export interface RetiredFact {
	bank: string;
	oldId: string;
	newId: string;
	key: string;
}

export interface ScanOptions {
	banksDir?: string;
	home?: string;
	ternbotDir?: string;
	bot?: string;
	cwd?: string;
	sinceDays?: number;
	now?: Date;
}

interface LiveRow {
	id: string;
	content: string;
	key?: string;
	asOf?: string;
	timestamp?: string;
}

/** The Mnemopi per-project bank id for a cwd (same formula as the coding agent). */
export function bankNameForCwd(cwd: string): string {
	const root = resolve(cwd || ".");
	const name = basename(root).replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "default";
	return `${name}-${Bun.hash(root).toString(36)}`;
}

function parseKey(content: string): { key?: string; asOf?: string } {
	const m = /^key:\s*([^\s|]+)\s*(?:\|\s*as_of:\s*([0-9]{4}-[0-9]{2}-[0-9]{2}))?/im.exec(content.trim());
	return m ? { key: m[1], asOf: m[2] } : {};
}

function subjectWords(content: string): Set<string> {
	const body = content.replace(/^key:.*$/im, "");
	const words = body.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
	return new Set(words.filter((w) => !STOP_WORDS.has(w)));
}

/**
 * Same-key facts refer to the same thing when at least half the shorter text's content words
 * (3+ letters, outside a small stop list, `key:` line ignored) also appear in the other text,
 * or when either text has no words beyond its key line. Anything else is a reused key: the owner decides.
 */
export function sameSubject(oldText: string, newText: string): boolean {
	const a = subjectWords(oldText);
	const b = subjectWords(newText);
	if (a.size === 0 || b.size === 0) return true;
	let shared = 0;
	for (const w of a) if (b.has(w)) shared++;
	return shared / Math.min(a.size, b.size) >= SAME_SUBJECT_OVERLAP;
}

function isLive(validUntil: string | null | undefined, now: Date): boolean {
	if (!validUntil) return true;
	const t = Date.parse(validUntil);
	return Number.isFinite(t) ? t > now.getTime() : true;
}

function newerFirst(a: LiveRow, b: LiveRow): number {
	const ka = a.asOf ?? a.timestamp ?? "";
	const kb = b.asOf ?? b.timestamp ?? "";
	return kb.localeCompare(ka) || b.id.localeCompare(a.id);
}

function readLiveRows(db: Database, now: Date, since?: Date): LiveRow[] {
	const rows = db
		.query(
			"SELECT id, content, timestamp, valid_until FROM working_memory WHERE source = 'coding-agent-retain' AND superseded_by IS NULL",
		)
		.all() as Array<{ id: string; content: string; timestamp?: string | null; valid_until?: string | null }>;
	const out: LiveRow[] = [];
	for (const r of rows) {
		if (!isLive(r.valid_until, now)) continue;
		if (since) {
			const t = Date.parse(r.timestamp ?? "");
			if (!Number.isFinite(t) || t < since.getTime()) continue;
		}
		const { key, asOf } = parseKey(r.content);
		out.push({ id: r.id, content: r.content, ...(key ? { key } : {}), ...(asOf ? { asOf } : {}), ...(r.timestamp ? { timestamp: r.timestamp } : {}) });
	}
	return out.sort(newerFirst);
}

/** The cwd a bot runs in, from bots.json in the TernBot folder. */
function readBotCwd(ternbotDir: string, botId: string): string | undefined {
	try {
		const reg = JSON.parse(readFileSync(join(ternbotDir, "bots.json"), "utf8")) as {
			primary?: { cwd?: string };
			bots?: Record<string, { cwd?: string }>;
		};
		return botId === "primary" ? reg.primary?.cwd : reg.bots?.[botId]?.cwd;
	} catch {
		return undefined;
	}
}

function listBankFiles(banksDir: string): Array<{ name: string; path: string }> {
	if (!existsSync(banksDir)) return [];
	const out: Array<{ name: string; path: string }> = [];
	for (const name of readdirSync(banksDir).sort()) {
		const path = join(banksDir, name, "mnemopi.db");
		if (existsSync(path)) out.push({ name, path });
	}
	return out;
}

export function hygieneItemId(bank: string, oldId: string, newId: string): string {
	return `${bank}:${oldId}:${newId}`;
}

/** Item ids the owner kept; a missing or broken file means none. */
export function readKept(ternbotDir: string = TERNBOT_DIR): Set<string> {
	try {
		const data = JSON.parse(readFileSync(join(ternbotDir, KEEP_FILE), "utf8")) as { kept?: unknown };
		return new Set(Array.isArray(data.kept) ? data.kept.filter((k): k is string => typeof k === "string") : []);
	} catch {
		return new Set();
	}
}

/** Records Keep for these item ids so later scans skip them. */
export function keepHygiene(ids: string[], ternbotDir: string = TERNBOT_DIR): void {
	const kept = readKept(ternbotDir);
	for (const id of ids) kept.add(id);
	mkdirSync(ternbotDir, { recursive: true });
	writeFileSync(join(ternbotDir, KEEP_FILE), `${JSON.stringify({ version: 1, kept: [...kept].sort() }, null, 2)}\n`);
}

/** Scans live memory banks read-only for same-key pairs the owner has not kept. Never writes anything. */
export function scanHygiene(opts: ScanOptions = {}): HygienePlan {
	const home = opts.home ?? homedir();
	const banksDir = opts.banksDir ?? join(home, ".omp/agent/memories/mnemopi/banks");
	const ternbotDir = opts.ternbotDir ?? TERNBOT_DIR;
	const now = opts.now ?? new Date();
	const since = opts.sinceDays && opts.sinceDays > 0 ? new Date(now.getTime() - opts.sinceDays * 86_400_000) : undefined;
	let filterBank: string | undefined;
	if (opts.bot) {
		const cwd = opts.cwd ?? readBotCwd(ternbotDir, opts.bot);
		if (cwd) filterBank = bankNameForCwd(cwd);
	} else if (opts.cwd) {
		filterBank = bankNameForCwd(opts.cwd);
	}
	const allBanks = listBankFiles(banksDir);
	const banks = filterBank ? allBanks.filter((b) => b.name === filterBank) : allBanks;
	const keptIds = readKept(ternbotDir);
	const items: HygieneItem[] = [];
	let liveRows = 0;
	let sameKey = 0;
	let kept = 0;

	for (const bank of banks) {
		let db: Database;
		try {
			db = new Database(bank.path, { readonly: true });
		} catch {
			continue;
		}
		try {
			const rows = readLiveRows(db, now, since);
			liveRows += rows.length;
			const byKey = new Map<string, LiveRow[]>();
			for (const row of rows) {
				if (!row.key) continue;
				(byKey.get(row.key) ?? byKey.set(row.key, []).get(row.key)!).push(row);
			}
			for (const [key, group] of byKey) {
				const [newest, ...older] = group;
				for (const old of older) {
					sameKey++;
					const id = hygieneItemId(bank.name, old.id, newest!.id);
					if (keptIds.has(id)) {
						kept++;
						continue;
					}
					items.push({
						id,
						auto: sameSubject(old.content, newest!.content),
						bank: bank.name,
						key,
						oldId: old.id,
						newId: newest!.id,
						oldText: old.content.slice(0, TEXT_MAX),
						newText: newest!.content.slice(0, TEXT_MAX),
					});
				}
			}
		} finally {
			db.close();
		}
	}

	return {
		generatedAt: now.toISOString(),
		scope: {
			banks: banks.map((b) => b.name),
			...(opts.sinceDays ? { sinceDays: opts.sinceDays } : {}),
			...(opts.bot ? { bot: opts.bot } : {}),
			...(opts.cwd ? { cwd: opts.cwd } : {}),
		},
		counts: { banks: banks.length, liveRows, sameKey, kept },
		items,
	};
}

/**
 * The Hub's scan step: scans, then retires every auto item (each retire writes its full old text
 * to sweeps.jsonl). Returns the remaining asks plus what was retired, for the receipt row.
 */
export function sweepHygiene(opts: ScanOptions = {}): HygienePlan & { retired: RetiredFact[] } {
	const plan = scanHygiene(opts);
	const retired: RetiredFact[] = [];
	const asks: HygieneItem[] = [];
	for (const item of plan.items) {
		const res = item.auto
			? applyHygieneRetire({
					home: opts.home,
					banksDir: opts.banksDir,
					ternbotDir: opts.ternbotDir,
					bank: item.bank,
					oldId: item.oldId,
					replacementId: item.newId,
					summary: `Same key ${item.key}: newer fact replaces it`,
					now: opts.now,
				})
			: null;
		if (res?.ok) retired.push({ bank: item.bank, oldId: item.oldId, newId: item.newId, key: item.key });
		else asks.push(item);
	}
	return { ...plan, items: asks, retired };
}

export interface RetireOptions {
	home?: string;
	banksDir?: string;
	ternbotDir?: string;
	bank: string;
	oldId: string;
	replacementId: string;
	summary?: string;
	now?: Date;
}

export interface RetireResult {
	ok: boolean;
	error?: string;
	oldId?: string;
	replacementId?: string;
	validUntil?: string;
	bank?: string;
	key?: string;
}

/**
 * Soft-retires one live retained row with a live replacement in the same bank.
 * Writes the same valid_until/superseded_by pair as mnemopi's invalidate, then appends
 * an audit line that keeps the full old content (and its old valid_until) for Undo.
 */
export function applyHygieneRetire(opts: RetireOptions): RetireResult {
	const home = opts.home ?? homedir();
	const banksDir = opts.banksDir ?? join(home, ".omp/agent/memories/mnemopi/banks");
	const ternbotDir = opts.ternbotDir ?? TERNBOT_DIR;
	if (!/^[A-Za-z0-9_-]+$/.test(opts.bank)) return { ok: false, error: "Invalid bank name" };
	if (!opts.oldId || !opts.replacementId) return { ok: false, error: "Missing old or replacement id" };
	if (opts.oldId === opts.replacementId) return { ok: false, error: "Old and replacement ids are the same" };
	const dbPath = join(banksDir, opts.bank, "mnemopi.db");
	if (!existsSync(dbPath)) return { ok: false, error: `Bank database not found: ${opts.bank}` };
	const nowIso = (opts.now ?? new Date()).toISOString();
	let db: Database;
	try {
		db = new Database(dbPath);
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
	try {
		db.exec("PRAGMA busy_timeout = 5000");
		type Row = {
			id: string;
			content: string;
			source?: string | null;
			timestamp?: string | null;
			valid_until?: string | null;
			superseded_by?: string | null;
		};
		const select = db.prepare(
			"SELECT id, content, source, timestamp, valid_until, superseded_by FROM working_memory WHERE id = ?",
		);
		const old = select.get(opts.oldId) as Row | null;
		if (!old) return { ok: false, error: `Old row not found in ${opts.bank}: ${opts.oldId}` };
		if (old.superseded_by) return { ok: false, error: `Old row is already superseded: ${opts.oldId}` };
		if (old.source !== "coding-agent-retain") return { ok: false, error: "Old row is not a retained fact" };
		if (old.valid_until && old.valid_until <= nowIso) return { ok: false, error: "Old row is already expired" };
		const rep = select.get(opts.replacementId) as Row | null;
		if (!rep) return { ok: false, error: `Replacement row not found in ${opts.bank}: ${opts.replacementId}` };
		if (rep.superseded_by) return { ok: false, error: "Replacement row is already superseded" };
		if (rep.source !== "coding-agent-retain") return { ok: false, error: "Replacement row is not a retained fact" };
		if (rep.valid_until && rep.valid_until <= nowIso) return { ok: false, error: "Replacement row is already expired" };
		const { key } = parseKey(old.content);
		const audit = {
			ts: nowIso,
			trigger: "hub-hygiene",
			action: "invalidate",
			bank: opts.bank,
			id: old.id,
			replacement_id: opts.replacementId,
			...(key ? { key } : {}),
			preview: old.content.replace(/\s+/g, " ").slice(0, 160),
			old_content: old.content,
			...(opts.summary ? { summary: opts.summary } : {}),
			source: old.source,
			...(old.timestamp ? { timestamp: old.timestamp } : {}),
			...(old.valid_until ? { prev_valid_until: old.valid_until } : {}),
		};
		db.exec("BEGIN IMMEDIATE");
		try {
			const res = db
				.prepare("UPDATE working_memory SET valid_until = ?, superseded_by = ? WHERE id = ? AND superseded_by IS NULL")
				.run(nowIso, opts.replacementId, opts.oldId);
			if (res.changes !== 1) throw new Error("Old row changed while retiring it");
			mkdirSync(ternbotDir, { recursive: true });
			appendFileSync(join(ternbotDir, "sweeps.jsonl"), `${JSON.stringify(audit)}\n`);
			db.exec("COMMIT");
		} catch (err) {
			try {
				db.exec("ROLLBACK");
			} catch {
				// Transaction already closed.
			}
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
		return {
			ok: true,
			oldId: old.id,
			replacementId: opts.replacementId,
			validUntil: nowIso,
			bank: opts.bank,
			...(key ? { key } : {}),
		};
	} finally {
		db.close();
	}
}

export interface RestoreOptions {
	home?: string;
	banksDir?: string;
	ternbotDir?: string;
	bank: string;
	oldId: string;
	now?: Date;
}

export interface RestoreResult {
	ok: boolean;
	error?: string;
	bank?: string;
	oldId?: string;
}

/**
 * Undoes one hub-hygiene retire from its sweeps.jsonl record: puts back the row's old valid_until,
 * clears superseded_by, appends a restore line, and records Keep so the next scan leaves it alone.
 */
export function restoreHygieneRetire(opts: RestoreOptions): RestoreResult {
	const home = opts.home ?? homedir();
	const banksDir = opts.banksDir ?? join(home, ".omp/agent/memories/mnemopi/banks");
	const ternbotDir = opts.ternbotDir ?? TERNBOT_DIR;
	if (!/^[A-Za-z0-9_-]+$/.test(opts.bank)) return { ok: false, error: "Invalid bank name" };
	type Audit = { trigger?: string; action?: string; bank?: string; id?: string; replacement_id?: string; prev_valid_until?: string };
	let lines: string[];
	try {
		lines = readFileSync(join(ternbotDir, "sweeps.jsonl"), "utf8").split("\n");
	} catch {
		return { ok: false, error: "No sweeps.jsonl to restore from" };
	}
	let record: Audit | undefined;
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const a = JSON.parse(line) as Audit;
			if (a.trigger === "hub-hygiene" && a.action === "invalidate" && a.bank === opts.bank && a.id === opts.oldId) record = a;
		} catch {
			// Another writer's line.
		}
	}
	if (!record?.replacement_id) return { ok: false, error: `No retire record for ${opts.oldId}` };
	const dbPath = join(banksDir, opts.bank, "mnemopi.db");
	if (!existsSync(dbPath)) return { ok: false, error: `Bank database not found: ${opts.bank}` };
	let db: Database;
	try {
		db = new Database(dbPath);
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
	try {
		db.exec("PRAGMA busy_timeout = 5000");
		db.exec("BEGIN IMMEDIATE");
		try {
			const res = db
				.prepare("UPDATE working_memory SET valid_until = ?, superseded_by = NULL WHERE id = ? AND superseded_by = ?")
				.run(record.prev_valid_until ?? null, opts.oldId, record.replacement_id);
			if (res.changes !== 1) throw new Error("Row is no longer retired by this sweep");
			const restore = {
				ts: (opts.now ?? new Date()).toISOString(),
				trigger: "hub-hygiene",
				action: "restore",
				bank: opts.bank,
				id: opts.oldId,
				replacement_id: record.replacement_id,
			};
			appendFileSync(join(ternbotDir, "sweeps.jsonl"), `${JSON.stringify(restore)}\n`);
			db.exec("COMMIT");
		} catch (err) {
			try {
				db.exec("ROLLBACK");
			} catch {
				// Transaction already closed.
			}
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	} finally {
		db.close();
	}
	keepHygiene([hygieneItemId(opts.bank, opts.oldId, record.replacement_id)], ternbotDir);
	return { ok: true, bank: opts.bank, oldId: opts.oldId };
}

/** Short markdown report for a scan; the JSON plan holds the same items. */
export function renderHygieneReport(plan: HygienePlan): string {
	const lines: string[] = ["# TernBot memory hygiene", ""];
	lines.push(
		`Scanned ${plan.counts.banks} bank${plan.counts.banks === 1 ? "" : "s"} and ${plan.counts.liveRows} live retain row${plan.counts.liveRows === 1 ? "" : "s"} (read-only; nothing changed).`,
	);
	lines.push(`Same-key pairs: ${plan.counts.sameKey} (${plan.counts.kept} kept).`);
	if (plan.items.length === 0) {
		lines.push("", "No findings.");
		return lines.join("\n");
	}
	lines.push("");
	for (const item of plan.items) {
		lines.push(`- ${item.auto ? "[auto]" : "[ask]"} \`${item.bank}\` key \`${item.key}\`: ${item.oldId.slice(0, 8)} → ${item.newId.slice(0, 8)}`);
	}
	lines.push("", "Nothing was changed. The Hub retires [auto] pairs on its scan; [ask] pairs wait for Retire or Keep.");
	return lines.join("\n");
}
