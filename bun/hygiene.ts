import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { TERNBOT_DIR } from "./registry.ts";

/** Same cap as the persona insights block in extension.ts. */
export const INSIGHTS_MAX = 4000;
const BLOAT_FRACTION = 0.85;
/** Phrases that usually mean a stored fact or rule is out of date. */
const NEGATION_RE =
	/\b(is down|are down|offline|permanently down|no longer|do not use|do not send|don't use|never use|was cancelled|was canceled|was removed|is disabled|was dropped|cannot|can't|is not|are not)\b/i;
/** Subjects a sentence marks dead or removed: an uppercase name (3+ letters) near a negation phrase. */
const SUBJECT_TOKEN = "([A-Z][A-Z0-9]{2,})\\b";
const NEGATION_WORDS = /(is down|are down|offline|permanently down|no longer|was cancelled|was canceled|was removed|is disabled|was dropped)/i;
const SUBJECT_STOP = new Set([
	"MUST", "NEVER", "ONLY", "ALSO", "THEN", "THIS", "THAT", "WITH", "FROM", "WHEN", "EACH", "EVERY",
	"CLI", "API", "URL", "HTTP", "HTTPS", "JSON", "WASM", "GPU", "CPU", "RAM", "SSD", "README", "AGENTS", "TODO",
	"AND", "THE", "FOR", "NOT", "USE", "ALL", "ANY", "ARE", "BUT", "CAN", "FOR", "HAS", "NOW", "ONE", "OUR",
	"OUT", "SEE", "SET", "TOO", "TWO", "WAS", "WAY", "WHO", "WHY", "YES", "YET", "ADD", "RUN", "SEND", "READ",
]);
const RULE_VERB_RE =
	/\b(use|read|relay|profile|host|run|ssh|prefer|deploy|rely|check|ask|before|connect|point)\b/i;

export type HygieneKind = "replaced" | "dead" | "rule-drift" | "junk" | "bloat";

export type HygieneProposal =
	| { action: "invalidate"; oldId: string; replacementId: string }
	| { action: "edit"; file: string; line: number }
	| { action: "review" };

export interface HygieneItem {
	id: string;
	kind: HygieneKind;
	/** True only for an exact key match where an older row loses to a newer live row in the same bank. */
	auto: boolean;
	bank?: string;
	memoryId?: string;
	key?: string;
	file?: string;
	line?: number;
	summary: string;
	evidence?: string;
	proposal: HygieneProposal;
}

export interface HygienePlan {
	generatedAt: string;
	scope: { banks: string[]; sinceDays?: number; bot?: string; cwd?: string };
	counts: { banks: number; liveRows: number; findings: Record<HygieneKind, number> };
	items: HygieneItem[];
}

export interface ScanOptions {
	banksDir?: string;
	home?: string;
	ternbotDir?: string;
	bot?: string;
	cwd?: string;
	sinceDays?: number;
	checkPrs?: boolean;
	ghResolver?: (repo: string, pr: number) => string | null;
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

/** Uppercase names (3+ chars) that a negation phrase turns dead in this sentence. */
function negationSubjects(text: string): string[] {
	const out = new Set<string>();
	// Keep IPv4 dots from looking like sentence breaks.
	const flat = text.replace(/\s+/g, " ").replace(/(\d)\.(?=\d)/g, "$1_");
	const patterns = [
		new RegExp(`${SUBJECT_TOKEN}[^.!?]{0,60}?${NEGATION_WORDS.source}`, "gi"),
		new RegExp(`(?:no longer (?:has|have|uses?|exists?)|do not (?:use|send|propose|relay)|don't use|never use|avoid)[^.!?]{0,40}?${SUBJECT_TOKEN}`, "gi"),
		new RegExp(`${SUBJECT_TOKEN}[^.!?]{0,40}?no longer`, "gi"),
	];
	for (const re of patterns) {
		for (const m of flat.matchAll(re)) {
			const token = [...m].slice(1).find((g) => typeof g === "string" && /^[A-Z][A-Z0-9]{2,}$/.test(g));
			if (token && !SUBJECT_STOP.has(token)) out.add(token);
		}
	}
	return [...out];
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

function transcriptMentions(db: Database, key: string): number {
	try {
		const row = db
			.query("SELECT COUNT(*) AS n FROM working_memory WHERE source = 'coding-agent-transcript' AND content LIKE ?")
			.get(`%${key}%`) as { n: number } | null;
		return row?.n ?? 0;
	} catch {
		return 0;
	}
}

function defaultGhResolver(repo: string, pr: number): string | null {
	try {
		const out = Bun.spawnSync(["gh", "pr", "view", String(pr), "--repo", repo, "--json", "state"], {
			stdout: "pipe",
			stderr: "ignore",
			timeout: 5000,
		});
		if (out.exitCode !== 0) return null;
		const state = (JSON.parse(out.stdout.toString()) as { state?: string }).state;
		return typeof state === "string" ? state.toUpperCase() : null;
	} catch {
		return null;
	}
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

/** Scans live memory banks read-only and returns findings plus a plan. Never writes anything. */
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
	const items: HygieneItem[] = [];
	let liveRows = 0;
	const add = (item: Omit<HygieneItem, "id">) => {
		items.push({ id: `h${items.length + 1}`, ...item });
	};
	const subjectFacts = new Map<string, { content: string; bank: string; id: string; stamp: string }>();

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

			// Replaced, exact key: safe to retire the older row automatically.
			const byKey = new Map<string, LiveRow[]>();
			for (const row of rows) {
				if (!row.key) continue;
				(byKey.get(row.key) ?? byKey.set(row.key, []).get(row.key)!).push(row);
			}
			const handled = new Set<string>();
			for (const [key, group] of byKey) {
				if (group.length < 2) continue;
				const [newest, ...older] = group;
				const mentions = transcriptMentions(db, key);
				for (const old of older) {
					handled.add(old.id);
					add({
						kind: "replaced",
						auto: true,
						bank: bank.name,
						memoryId: old.id,
						key,
						summary: `Same key \`${key}\`: replace older row ${old.id.slice(0, 8)} with newer ${newest!.id.slice(0, 8)}`,
						evidence: (old.content.split("\n")[0] ?? "").slice(0, 160) + (mentions ? ` · key appears in ${mentions} transcript rows` : ""),
						proposal: { action: "invalidate", oldId: old.id, replacementId: newest!.id },
					});
				}
			}

			// Replaced, conflicting topic: rows about a subject a newer fact marks dead, with opposite polarity; needs a tap.
			const subjectSet = new Set<string>();
			for (const row of rows) for (const subject of negationSubjects(row.content)) subjectSet.add(subject);
			for (const subject of subjectSet) {
				const tokenRe = new RegExp(`\\b${subject}\\b`);
				const group = rows.filter((r) => tokenRe.test(r.content));
				if (group.length < 2) continue;
				const [newest, ...others] = group;
				const newestNeg = NEGATION_RE.test(newest!.content);
				for (const old of others) {
					if (old.id === newest!.id || handled.has(old.id)) continue;
					if (NEGATION_RE.test(old.content) === newestNeg) continue;
					handled.add(old.id);
					add({
						kind: "replaced",
						auto: false,
						bank: bank.name,
						memoryId: old.id,
						summary: `Conflicting rows about ${subject}: newer ${newest!.id.slice(0, 8)} may replace ${old.id.slice(0, 8)}`,
						evidence: old.content.replace(/\s+/g, " ").slice(0, 160),
						proposal: { action: "invalidate", oldId: old.id, replacementId: newest!.id },
					});
				}
			}

			// Dead: a row that cites an explicit owner/repo#N pull request that is merged or closed.
			if (opts.checkPrs) {
				const resolver = opts.ghResolver ?? defaultGhResolver;
				for (const row of rows) {
					for (const m of row.content.matchAll(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\b/g)) {
						const state = resolver(m[1]!, Number(m[2]));
						if (state !== "MERGED" && state !== "CLOSED") continue;
						add({
							kind: "dead",
							auto: false,
							bank: bank.name,
							memoryId: row.id,
							summary: `Row cites ${m[1]}#${m[2]} (${state.toLowerCase()}); it may be dead`,
							evidence: row.content.replace(/\s+/g, " ").slice(0, 160),
							proposal: { action: "review" },
						});
						break;
					}
				}
			}

			// Junk: fact-table rows with no real subject, and instruction fragments.
			let factCount = 0;
			const factExamples: string[] = [];
			try {
				const facts = db.query("SELECT id, key, value FROM memoria_facts").all() as Array<{ id: number; key?: string | null; value?: string | null }>;
				for (const f of facts) {
					const key = (f.key ?? "").trim();
					const value = (f.value ?? "").trim();
					if (key && value.length >= 3) continue;
					factCount++;
					if (factExamples.length < 3) factExamples.push(`fact#${f.id}: ${JSON.stringify(value.slice(0, 40))}`);
				}
			} catch {
				// Old bank without fact tables.
			}
			let instrCount = 0;
			const instrExamples: string[] = [];
			try {
				const instr = db.query("SELECT id, instruction FROM memoria_instructions WHERE active = 1").all() as Array<{ id: number; instruction?: string | null }>;
				for (const r of instr) {
					const text = (r.instruction ?? "").trim();
					if (text.length >= 12 && /[\p{L}\p{N}]{2,}/u.test(text)) continue;
					instrCount++;
					if (instrExamples.length < 3) instrExamples.push(`instr#${r.id}: ${JSON.stringify(text.slice(0, 40))}`);
				}
			} catch {
				// Old bank without instruction table.
			}
			if (factCount > 0 || instrCount > 0) {
				const parts: string[] = [];
				if (factCount > 0) parts.push(`${factCount} junk fact row${factCount === 1 ? "" : "s"}`);
				if (instrCount > 0) parts.push(`${instrCount} instruction fragment${instrCount === 1 ? "" : "s"}`);
				add({
					kind: "junk",
					auto: false,
					bank: bank.name,
					summary: parts.join(" and ") + " (fact tables are read-only in OMP; report only)",
					evidence: [...factExamples, ...instrExamples].join("; ").slice(0, 240),
					proposal: { action: "review" },
				});
			}

			for (const row of rows) {
				for (const subject of negationSubjects(row.content)) {
					const stamp = row.asOf ?? row.timestamp ?? "";
					const prev = subjectFacts.get(subject);
					if (!prev || stamp > prev.stamp) {
						subjectFacts.set(subject, { content: row.content, bank: bank.name, id: row.id, stamp });
					}
				}
			}
		} finally {
			db.close();
		}
	}

	// Rule drift: a rule line in AGENTS.md or rules/*.md names a subject that a newer
	// live fact marks dead or replaced.
	const ruleFiles: string[] = [];
	const agentsPath = join(home, ".omp/agent/AGENTS.md");
	if (existsSync(agentsPath)) ruleFiles.push(agentsPath);
	const rulesDir = join(home, ".omp/agent/rules");
	if (existsSync(rulesDir)) {
		for (const name of readdirSync(rulesDir).sort()) {
			if (name.endsWith(".md")) ruleFiles.push(join(rulesDir, name));
		}
	}
	const seenDrift = new Set<string>();
	for (const file of ruleFiles) {
		let lines: string[];
		try {
			lines = readFileSync(file, "utf8").split("\n");
		} catch {
			continue;
		}
		const rel = relative(home, file) || basename(file);
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]!;
			if (!line.trim() || !RULE_VERB_RE.test(line)) continue;
			for (const [subject, fact] of subjectFacts) {
				if (!new RegExp(`\\b${subject}\\b`).test(line)) continue;
				const dedupe = `${rel}:${i + 1}:${subject}`;
				if (seenDrift.has(dedupe)) continue;
				seenDrift.add(dedupe);
				add({
					kind: "rule-drift",
					auto: false,
					file: rel,
					line: i + 1,
					summary: `Still names ${subject}, which a newer fact contradicts`,
					evidence: fact.content.replace(/\s+/g, " ").slice(0, 160),
					proposal: { action: "edit", file: rel, line: i + 1 },
				});
				break;
			}
		}
	}

	// Bloat: an insights file near the 4,000-char cap.
	const insightsDir = join(ternbotDir, "insights");
	if (existsSync(insightsDir)) {
		for (const name of readdirSync(insightsDir).sort()) {
			if (!name.endsWith(".md")) continue;
			const path = join(insightsDir, name);
			try {
				if (!statSync(path).isFile()) continue;
				const len = readFileSync(path, "utf8").trim().length;
				if (len < INSIGHTS_MAX * BLOAT_FRACTION) continue;
				add({
					kind: "bloat",
					auto: false,
					file: relative(home, path) || join("insights", name),
					summary: `insights/${name} is ${len} of ${INSIGHTS_MAX} chars; merge or move lines out`,
					proposal: { action: "review" },
				});
			} catch {
				// Unreadable file: skip.
			}
		}
	}

	const findings: Record<HygieneKind, number> = { replaced: 0, dead: 0, "rule-drift": 0, junk: 0, bloat: 0 };
	for (const item of items) findings[item.kind]++;
	return {
		generatedAt: now.toISOString(),
		scope: {
			banks: banks.map((b) => b.name),
			...(opts.sinceDays ? { sinceDays: opts.sinceDays } : {}),
			...(opts.bot ? { bot: opts.bot } : {}),
			...(opts.cwd ? { cwd: opts.cwd } : {}),
		},
		counts: { banks: banks.length, liveRows, findings },
		items,
	};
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
 * an audit line that keeps the full old content for rollback.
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

/** Short markdown report for a scan; the JSON plan holds the same items. */
/** Short markdown report for a scan; the JSON plan holds the same items. */
export function renderHygieneReport(plan: HygienePlan): string {
	const lines: string[] = [];
	lines.push("# TernBot memory hygiene");
	lines.push("");
	lines.push(
		`Scanned ${plan.counts.banks} bank${plan.counts.banks === 1 ? "" : "s"} and ${plan.counts.liveRows} live retain row${plan.counts.liveRows === 1 ? "" : "s"} (read-only; nothing changed).`,
	);
	lines.push("");
	if (plan.items.length === 0) {
		lines.push("No findings.");
		return lines.join("\n");
	}
	const autoCount = plan.items.filter((i) => i.auto).length;
	lines.push(
		`Findings: ${plan.counts.findings.replaced} replaced, ${plan.counts.findings.dead} dead, ${plan.counts.findings["rule-drift"]} rule drift, ${plan.counts.findings.junk} junk, ${plan.counts.findings.bloat} bloat.`,
	);
	if (autoCount > 0) lines.push(`${autoCount} replaced row${autoCount === 1 ? "" : "s"} match an exact key and can be retired without asking.`);
	lines.push("");
	const sections: Array<[HygieneKind, string]> = [
		["replaced", "Replaced"],
		["dead", "Dead"],
		["rule-drift", "Rule drift"],
		["junk", "Junk"],
		["bloat", "Bloat"],
	];
	for (const [kind, title] of sections) {
		const group = plan.items.filter((i) => i.kind === kind);
		if (group.length === 0) continue;
		lines.push(`## ${title}`);
		for (const item of group) {
			const where = item.bank ? `\`${item.bank}\`` : item.file ? `\`${item.file}${item.line ? `:${item.line}` : ""}\`` : "";
			const tag = item.auto ? "[auto] " : "";
			lines.push(`- ${tag}${where ? `${where} — ` : ""}${item.summary}${item.evidence ? ` _(${item.evidence})_` : ""}`);
		}
		lines.push("");
	}
	lines.push("Nothing was changed. Apply approved items with `memory_edit invalidate <old> --replacement_id <new>` in a session whose scope sees that bank; rule edits need the owner's OK.");
	return lines.join("\n");
}
