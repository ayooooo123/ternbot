// I/O for the promise ledger: explicit rows (ledger/promises.json, written by the CLI) and the
// watcher state (ledger/ledger-state.json, written by the Hub). Loading never throws and never
// rewrites a missing or malformed file.
// Not under runtime/: every *.json there is read as a bot runtime record and deleted when it has no live pid.
import { mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { emptyLedgerState, type LedgerRow, type LedgerState, type Proof } from "./ledger-types.ts";
import { atomicWriteJson, TERNBOT_DIR } from "./registry.ts";

export const LEDGER_DIR = join(TERNBOT_DIR, "ledger");
export const PROMISES_PATH = join(LEDGER_DIR, "promises.json");
export const LEDGER_STATE_PATH = join(LEDGER_DIR, "ledger-state.json");

function writeLedgerJson(path: string, data: unknown): void {
	mkdirSync(LEDGER_DIR, { recursive: true });
	atomicWriteJson(path, data);
}

function readJson(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function validRow(r: unknown): r is LedgerRow {
	return (
		isObj(r) &&
		typeof r.id === "string" &&
		typeof r.what === "string" &&
		typeof r.owner === "string" &&
		typeof r.checkAt === "string" &&
		isObj(r.proof) &&
		typeof r.proof.kind === "string"
	);
}

export function loadPromises(): LedgerRow[] {
	const data = readJson(PROMISES_PATH);
	if (!isObj(data) || !Array.isArray(data.rows)) return [];
	return data.rows.filter(validRow);
}

export function savePromises(rows: LedgerRow[]): void {
	writeLedgerJson(PROMISES_PATH, { rows });
}

export function loadLedgerState(): LedgerState {
	const data = readJson(LEDGER_STATE_PATH);
	const empty = emptyLedgerState();
	if (!isObj(data)) return empty;
	const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
	return {
		sent: strings(data.sent),
		states: isObj(data.states) ? (data.states as LedgerState["states"]) : {},
		events: Array.isArray(data.events) ? (data.events.filter(isObj) as LedgerState["events"]) : [],
		ghCalls: strings(data.ghCalls),
	};
}

export function saveLedgerState(s: LedgerState): void {
	writeLedgerJson(LEDGER_STATE_PATH, s);
}

const REPO = "[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+";
const PR_RE = new RegExp(`^pr:(${REPO})#(\\d+)$`);
const CI_RE = new RegExp(`^ci:(${REPO})@([A-Za-z0-9_./-]+)$`);
const RUN_RE = new RegExp(`^run:(${REPO})/([A-Za-z0-9_.-]+\\.ya?ml)$`);

/** "pr:o/r#1", "ci:o/r@main", "run:o/r/wf.yml", "file:/abs[:minBytes]", "none". Throws on a bad spec. */
export function parseProofSpec(spec: string): Proof {
	const s = spec.trim();
	if (s === "none") return { kind: "none" };
	let m = PR_RE.exec(s);
	if (m) {
		const pr = Number(m[2]);
		if (pr > 0) return { kind: "pr-merged", repo: m[1], pr };
	}
	m = CI_RE.exec(s);
	if (m) return { kind: "ci-green", repo: m[1], ref: m[2] };
	m = RUN_RE.exec(s);
	if (m) return { kind: "run-done", repo: m[1], workflow: m[2] };
	if (s.startsWith("file:")) {
		let path = s.slice(5);
		let minBytes: number | undefined;
		const mb = /:(\d+)$/.exec(path);
		if (mb) {
			minBytes = Number(mb[1]);
			path = path.slice(0, mb.index);
		}
		if (path && isAbsolute(path) && !path.includes("\n")) return minBytes === undefined ? { kind: "file-exists", path } : { kind: "file-exists", path, minBytes };
	}
	throw new Error(`bad proof spec: ${spec} (use pr:owner/repo#N, ci:owner/repo@ref, run:owner/repo/workflow.yml, file:/abs/path[:minBytes] or none)`);
}

/** "30m", "2h", "1d" (relative to now) or an ISO time → ISO. Throws on a bad spec. */
export function parseCheck(spec: string, now: Date): string {
	const s = spec.trim();
	const rel = /^(\d+)([mhd])$/.exec(s);
	if (rel) {
		const n = Number(rel[1]);
		if (n <= 0) throw new Error(`bad check spec: ${spec}`);
		const unit = rel[2] === "m" ? 60_000 : rel[2] === "h" ? 3_600_000 : 86_400_000;
		return new Date(now.getTime() + n * unit).toISOString();
	}
	if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
		const t = Date.parse(s);
		if (Number.isFinite(t)) return new Date(t).toISOString();
	}
	throw new Error(`bad check spec: ${spec} (use 30m, 2h, 1d or an ISO time)`);
}
