// Read-only probes for the promise ledger: ask gh (batched, rate limited) and the local disk whether
// each row's proof event happened, and read bot health from session JSONL tails.
// Any failure is "unknown" (never "overdue", never a wake).

import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { botHealthFromJsonl } from "./ledger.ts";
import { type BotHealth, type LedgerRow, type LedgerState, type ProofResult, proofKey } from "./ledger-types.ts";
import { loadRegistry, SESSIONS_DIR } from "./registry.ts";

export type GhRunner = (args: string[]) => Promise<{ ok: boolean; stdout: string }>;

const GH_TIMEOUT_MS = 20_000;
const HOUR_MS = 60 * 60 * 1000;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const REF_RE = /^[\w./-]+$/;
const WORKFLOW_RE = /^[\w.-]+$/;
const TAIL_BYTES = 256 * 1024;

export const defaultGhRunner: GhRunner = async (args) => {
	try {
		const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			proc.kill();
		}, GH_TIMEOUT_MS);
		const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		clearTimeout(timer);
		return { ok: !timedOut && code === 0, stdout };
	} catch {
		return { ok: false, stdout: "" };
	}
};

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

type PrRow = { key: string; owner: string; name: string; pr: number };

function prQuery(prs: PrRow[]): { query: string; paths: Map<string, [string, string]> } {
	const byRepo = new Map<string, PrRow[]>();
	for (const p of prs) {
		const repo = `${p.owner}/${p.name}`;
		const list = byRepo.get(repo) ?? [];
		list.push(p);
		byRepo.set(repo, list);
	}
	const paths = new Map<string, [string, string]>();
	const parts: string[] = [];
	let ri = 0;
	for (const list of byRepo.values()) {
		const ra = `r${ri++}`;
		const { owner, name } = list[0];
		const fields = list.map((p, pi) => {
			paths.set(p.key, [ra, `p${pi}`]);
			return `p${pi}: pullRequest(number: ${p.pr}) { merged mergedAt }`;
		});
		// owner/name are validated against REPO_RE, so JSON.stringify yields a plain quoted literal.
		parts.push(`${ra}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${fields.join(" ")} }`);
	}
	return { query: `query { ${parts.join(" ")} }`, paths };
}

export async function probeProofs(
	rows: LedgerRow[],
	prev: LedgerState,
	now: Date,
	run: GhRunner = defaultGhRunner,
	opts: { minGapMs?: number; hourlyCap?: number } = {},
): Promise<{ proofs: Record<string, ProofResult>; ghCalls: string[] }> {
	const minGapMs = opts.minGapMs ?? 5 * 60 * 1000;
	const hourlyCap = opts.hourlyCap ?? 20;
	const nowMs = now.getTime();
	const ghCalls = prev.ghCalls.filter((t) => {
		const ms = Date.parse(t);
		return Number.isFinite(ms) && nowMs - ms < HOUR_MS;
	});
	const proofs: Record<string, ProofResult> = {};

	const prs = new Map<string, PrRow>();
	const cis = new Map<string, { repo: string; ref: string }>();
	const runs = new Map<string, { repo: string; workflow: string; since: number }>();
	const files = new Map<string, { path: string; minBytes?: number }>();
	for (const row of rows) {
		const st = prev.states[row.id]?.state;
		if (row.dropped || st === "kept" || st === "dropped") continue;
		const p = row.proof;
		const key = proofKey(p);
		switch (p.kind) {
			case "pr-merged":
				if (REPO_RE.test(p.repo) && Number.isSafeInteger(p.pr) && p.pr > 0) {
					const [owner, name] = p.repo.split("/");
					prs.set(key, { key, owner, name, pr: p.pr });
				} else proofs[key] = "unknown";
				break;
			case "ci-green":
				if (REPO_RE.test(p.repo) && REF_RE.test(p.ref)) cis.set(key, { repo: p.repo, ref: p.ref });
				else proofs[key] = "unknown";
				break;
			case "run-done": {
				if (!REPO_RE.test(p.repo) || !WORKFLOW_RE.test(p.workflow)) {
					proofs[key] = "unknown";
					break;
				}
				const created = Date.parse(row.createdAt);
				const since = Number.isFinite(created) ? created : nowMs;
				const cur = runs.get(key);
				runs.set(key, { repo: p.repo, workflow: p.workflow, since: cur ? Math.min(cur.since, since) : since });
				break;
			}
			case "file-exists":
				files.set(key, { path: p.path, minBytes: p.minBytes });
				break;
			case "none":
				break;
		}
	}

	for (const [key, f] of files) proofs[key] = probeFile(f.path, f.minBytes);

	const last = ghCalls.length ? Math.max(...ghCalls.map((t) => Date.parse(t))) : Number.NEGATIVE_INFINITY;
	let ghAllowed = nowMs - last >= minGapMs;
	// Rate limited: keys stay omitted (= unknown). The gap is checked once per tick; the cap per call.
	const gh = async (args: string[], partialOk = false): Promise<unknown> => {
		if (!ghAllowed || ghCalls.length >= hourlyCap) {
			ghAllowed = false;
			return undefined;
		}
		ghCalls.push(now.toISOString());
		const res = await run(args);
		// GraphQL errors (e.g. one missing PR) exit non-zero but still print `data` for the rest.
		return res.ok || partialOk ? (parseJson(res.stdout) ?? null) : null;
	};

	if (prs.size) {
		const { query, paths } = prQuery([...prs.values()]);
		const out = await gh(["api", "graphql", "-f", `query=${query}`], true);
		if (out !== undefined) {
			const data = (out as { data?: Record<string, Record<string, { merged?: unknown; mergedAt?: unknown } | null> | null> } | null)
				?.data;
			for (const [key, [ra, pa]] of paths) {
				const pr = data?.[ra]?.[pa];
				if (!pr || typeof pr.merged !== "boolean") proofs[key] = "unknown";
				else if (pr.merged) proofs[key] = { met: true, at: typeof pr.mergedAt === "string" ? pr.mergedAt : undefined, detail: "PR merged" };
				else proofs[key] = { met: false, detail: "PR not merged" };
			}
		}
	}

	for (const [key, c] of cis) {
		const out = await gh(["api", `repos/${c.repo}/commits/${encodeURIComponent(c.ref)}/check-runs?per_page=100`]);
		if (out === undefined) continue;
		proofs[key] = ciResult(out);
	}

	for (const [key, r] of runs) {
		const out = await gh([
			"run",
			"list",
			"--repo",
			r.repo,
			"--workflow",
			r.workflow,
			"--json",
			"status,conclusion,createdAt,url",
			"--limit",
			"10",
		]);
		if (out === undefined) continue;
		proofs[key] = runResult(out, r.since);
	}

	return { proofs, ghCalls };
}

const CI_OK: Record<string, true> = { success: true, skipped: true, neutral: true };

function ciResult(out: unknown): ProofResult {
	const o = out as { total_count?: unknown; check_runs?: unknown } | null;
	if (!o || !Array.isArray(o.check_runs) || typeof o.total_count !== "number") return "unknown";
	const list = o.check_runs as Array<{ status?: unknown; conclusion?: unknown; completed_at?: unknown }>;
	if (o.total_count <= 0 || list.length === 0) return { met: false, detail: "no check runs" };
	let at: string | undefined;
	for (const r of list) {
		if (r.status !== "completed") return { met: false, detail: "checks still running" };
		if (typeof r.conclusion !== "string" || !Object.hasOwn(CI_OK, r.conclusion)) return { met: false, detail: `check ${String(r.conclusion)}` };
		if (typeof r.completed_at === "string" && (!at || r.completed_at > at)) at = r.completed_at;
	}
	// A partial page (more runs than returned) cannot prove every run passed.
	if (o.total_count > list.length) return "unknown";
	return { met: true, at, detail: "CI green" };
}

function runResult(out: unknown, since: number): ProofResult {
	if (!Array.isArray(out)) return "unknown";
	let at: string | undefined;
	let latestMs = Number.NEGATIVE_INFINITY;
	for (const r of out as Array<{ conclusion?: unknown; createdAt?: unknown; url?: unknown }>) {
		const created = typeof r.createdAt === "string" ? Date.parse(r.createdAt) : Number.NaN;
		if (!Number.isFinite(created) || created < since || r.conclusion !== "success") continue;
		if (created > latestMs) {
			latestMs = created;
			at = r.createdAt as string;
		}
	}
	return at ? { met: true, at, detail: "workflow run succeeded" } : { met: false, detail: "no successful run yet" };
}

function probeFile(path: string, minBytes?: number): ProofResult {
	try {
		const st = statSync(path);
		if (minBytes === undefined) return { met: true, at: st.mtime.toISOString(), detail: "file exists" };
		const nonEmpty = st.isDirectory() ? readdirSync(path).length > 0 : st.size >= minBytes;
		return nonEmpty ? { met: true, at: st.mtime.toISOString(), detail: "file exists" } : { met: false, detail: "file too small" };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return code === "ENOENT" || code === "ENOTDIR" ? { met: false, detail: "file missing" } : "unknown";
	}
}

function tailLines(file: string): string[] {
	const fd = openSync(file, "r");
	try {
		const size = statSync(file).size;
		const start = Math.max(0, size - TAIL_BYTES);
		const buf = Buffer.alloc(size - start);
		const n = readSync(fd, buf, 0, buf.length, start);
		const lines = buf.subarray(0, n).toString("utf8").split("\n");
		if (start > 0) lines.shift(); // first line is cut
		return lines;
	} finally {
		closeSync(fd);
	}
}

export function readBotHealth(_now: Date): BotHealth[] {
	const ids = ["primary", ...Object.keys(loadRegistry().bots).filter((id) => id !== "primary")];
	const out: BotHealth[] = [];
	for (const botId of ids) {
		const dir = join(SESSIONS_DIR, botId);
		let newest: string | undefined;
		let newestMs = Number.NEGATIVE_INFINITY;
		try {
			for (const name of readdirSync(dir)) {
				if (!name.endsWith(".jsonl")) continue;
				const ms = statSync(join(dir, name)).mtimeMs;
				if (ms > newestMs) {
					newestMs = ms;
					newest = join(dir, name);
				}
			}
			out.push(newest ? botHealthFromJsonl(botId, tailLines(newest)) : { botId });
		} catch {
			out.push({ botId });
		}
	}
	return out;
}
