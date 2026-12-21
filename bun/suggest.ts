import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, type Stats, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { atomicWriteJson, normalizeBotId, PRESETS, TERNBOT_DIR } from "./registry.ts";
import type { TernBotRegistryFile } from "./types.ts";

export type SuggestionPreset = "lab" | "ship" | "fleet" | "scout";

export interface Suggestion {
	key: string;
	name: string;
	repo: string;
	preset: SuggestionPreset;
	icon: string;
	cwd: string;
	sessions: number;
	reason: string;
}

interface RankedGroup {
	repo: string;
	preset: SuggestionPreset;
	cwd: string;
	sessions: number;
}

interface SuggestionCache {
	version: 1;
	createdAt: number;
	groups: RankedGroup[];
}

const HOME = homedir();
const SESSIONS_ROOT = join(HOME, ".omp", "agent", "sessions");
const PROJECTS = join(HOME, "projects");
const ORCA_WORKSPACES = join(HOME, "orca", "workspaces");
const CACHE_PATH = join(TERNBOT_DIR, "suggestions.json");
const CACHE_TTL_MS = 15 * 60 * 1000;
const WINDOW_DAYS = 21;
const MIN_SESSIONS = 3;
const MAX_SUGGESTIONS = 4;
const HEAD_BYTES = 1500;

const KEYWORDS: Array<[SuggestionPreset, RegExp]> = [
	["lab", /bench|perf|autoresearch|metric|optimi|throughput|latency|measure|eval/gi],
	["ship", /fix|pr ?\d|port|implement|land|release|refactor|add|build|migrat/gi],
	["fleet", /phat|nuc|qotom|unraid|adb|pixel|ci\b|deploy|relay|router|ssh|daemon/gi],
	["scout", /review|research|audit|investigat|design|map|explore|plan|why/gi],
];

const WORK_LABEL: Record<SuggestionPreset, string> = {
	lab: "perf work",
	ship: "PR work",
	fleet: "infra work",
	scout: "review work",
};

const FILE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/;

function fileTimeMs(name: string): number | null {
	const m = FILE_TIME.exec(name);
	if (!m) return null;
	return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]);
}

function readHead(path: string, buf: Buffer): { title: string; cwd: string } | null {
	let fd: number;
	try {
		fd = openSync(path, "r");
	} catch {
		return null;
	}
	let n = 0;
	try {
		n = readSync(fd, buf, 0, HEAD_BYTES, 0);
	} finally {
		closeSync(fd);
	}
	const lines = buf.toString("utf8", 0, n).split("\n", 2);
	let title = "";
	let cwd = "";
	for (const line of lines) {
		try {
			const rec = JSON.parse(line) as { type?: string; title?: string; cwd?: string };
			if (rec.type === "title" && typeof rec.title === "string") title = rec.title;
			if (rec.type === "session") {
				if (typeof rec.cwd === "string") cwd = rec.cwd;
				if (!title && typeof rec.title === "string") title = rec.title;
			}
		} catch {
			// truncated or non-JSON line: ignore
		}
	}
	return cwd ? { title: cleanTitle(title), cwd } : null;
}

function cleanTitle(raw: string): string {
	return raw.replace(/^[\p{Co}\s]+/u, "").replace(/^[\w-]+:\s*/, "").trim();
}

function isDir(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

const repoCache = new Map<string, string | null>();

function repoKeyFor(cwd: string): string | null {
	const cached = repoCache.get(cwd);
	if (cached !== undefined) return cached;
	const key = computeRepoKey(cwd);
	repoCache.set(cwd, key);
	return key;
}

function computeRepoKey(cwd: string): string | null {
	if (cwd.startsWith(`${ORCA_WORKSPACES}/`)) {
		return cwd.slice(ORCA_WORKSPACES.length + 1).split("/")[0] || null;
	}
	if (cwd === PROJECTS) return null;
	if (cwd.startsWith(`${PROJECTS}/`)) {
		const name = cwd.slice(PROJECTS.length + 1).split("/")[0];
		return !name || name === "sparks" ? null : name;
	}
	let dir = cwd;
	while (true) {
		const git = join(dir, ".git");
		let st: Stats | undefined;
		try {
			st = statSync(git);
		} catch {
			st = undefined;
		}
		if (st?.isFile()) {
			// Linked worktree: "gitdir: <root>/.git/worktrees/<name>"
			try {
				const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(git, "utf8"));
				const idx = m ? m[1].indexOf("/.git/") : -1;
				if (m && idx > 0) return basename(m[1].slice(0, idx));
			} catch {
				// unreadable .git file: fall back to this dir
			}
			return basename(dir);
		}
		if (st?.isDirectory()) return basename(dir);
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/** Linked worktree cwd → its main checkout, so a bot never lives in a disposable worktree. */
function mainCheckout(cwd: string): string {
	try {
		const git = join(cwd, ".git");
		if (!statSync(git).isFile()) return cwd;
		const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(git, "utf8"));
		const idx = m ? m[1].indexOf("/.git/") : -1;
		const root = m && idx > 0 ? m[1].slice(0, idx) : "";
		return root && isDir(root) ? root : cwd;
	} catch {
		return cwd;
	}
}

function classify(titles: string[]): SuggestionPreset {
	const scores: Record<SuggestionPreset, number> = { lab: 0, ship: 0, fleet: 0, scout: 0 };
	for (const title of titles) {
		for (const [preset, re] of KEYWORDS) {
			re.lastIndex = 0;
			scores[preset] += title.match(re)?.length ?? 0;
		}
	}
	let best: SuggestionPreset = "ship";
	let bestScore = 0;
	let tie = false;
	for (const [preset, score] of Object.entries(scores) as Array<[SuggestionPreset, number]>) {
		if (score > bestScore) {
			best = preset;
			bestScore = score;
			tie = false;
		} else if (score === bestScore && score > 0) {
			tie = true;
		}
	}
	return bestScore === 0 || tie ? "ship" : best;
}

function scanGroups(): RankedGroup[] {
	const cutoff = Date.now() - WINDOW_DAYS * 86_400_000;
	const buf = Buffer.allocUnsafe(HEAD_BYTES);
	const groups = new Map<string, { titles: string[]; cwds: Array<{ cwd: string; t: number }> }>();
	let dirs: string[];
	try {
		dirs = readdirSync(SESSIONS_ROOT);
	} catch {
		return [];
	}
	for (const d of dirs) {
		if (d === "ternbot" || d.includes("orca-bots") || d.includes("private-tmp")) continue;
		const dirPath = join(SESSIONS_ROOT, d);
		let files: string[];
		try {
			files = readdirSync(dirPath);
		} catch {
			continue;
		}
		for (const f of files) {
			if (!f.endsWith(".jsonl")) continue;
			const t = fileTimeMs(f);
			if (t === null || t < cutoff) continue;
			const head = readHead(join(dirPath, f), buf);
			if (!head) continue;
			const repo = repoKeyFor(head.cwd);
			if (!repo) continue;
			let g = groups.get(repo);
			if (!g) {
				g = { titles: [], cwds: [] };
				groups.set(repo, g);
			}
			if (head.title) g.titles.push(head.title);
			g.cwds.push({ cwd: head.cwd, t });
		}
	}
	const ranked: RankedGroup[] = [];
	for (const [repo, g] of groups) {
		if (g.cwds.length < MIN_SESSIONS) continue;
		let cwd = join(PROJECTS, repo);
		if (!isDir(cwd)) {
			g.cwds.sort((a, b) => b.t - a.t);
			const recent = g.cwds.find((c) => isDir(c.cwd))?.cwd;
			cwd = recent ? mainCheckout(recent) : "";
		}
		if (!cwd) continue;
		ranked.push({ repo, preset: classify(g.titles), cwd, sessions: g.cwds.length });
	}
	ranked.sort((a, b) => b.sessions - a.sessions || a.repo.localeCompare(b.repo));
	return ranked;
}

function loadGroups(refresh: boolean): RankedGroup[] {
	if (!refresh && existsSync(CACHE_PATH)) {
		try {
			const cache = JSON.parse(readFileSync(CACHE_PATH, "utf8")) as SuggestionCache;
			if (cache.version === 1 && Array.isArray(cache.groups) && Date.now() - cache.createdAt < CACHE_TTL_MS) {
				return cache.groups;
			}
		} catch {
			// corrupt cache: rescan
		}
	}
	const groups = scanGroups();
	atomicWriteJson(CACHE_PATH, { version: 1, createdAt: Date.now(), groups } satisfies SuggestionCache);
	return groups;
}

export function getSuggestions(reg: TernBotRegistryFile, opts: { refresh?: boolean } = {}): Suggestion[] {
	const bots = Object.values(reg.bots);
	const out: Suggestion[] = [];
	for (const g of loadGroups(opts.refresh ?? false)) {
		const name = normalizeBotId(`${g.repo}-${g.preset}`);
		if (bots.some((b) => b.id === name || (b.cwd === g.cwd && b.preset === g.preset))) continue;
		out.push({
			key: `${g.repo}:${g.preset}`,
			name,
			repo: g.repo,
			preset: g.preset,
			icon: PRESETS[g.preset].icon,
			cwd: g.cwd,
			sessions: g.sessions,
			reason: `${g.sessions} sessions · ${WINDOW_DAYS}d · mostly ${WORK_LABEL[g.preset]}`,
		});
		if (out.length === MAX_SUGGESTIONS) break;
	}
	return out;
}
