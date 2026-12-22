import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyHygieneRetire, bankNameForCwd, renderHygieneReport, scanHygiene } from "./hygiene.ts";

const NOW = new Date("2026-12-22T12:00:00.000Z");
let home: string;
let banksDir: string;
let ternbotDir: string;
let alphaDir: string;

function createBank(bankDir: string): Database {
	mkdirSync(bankDir, { recursive: true });
	const db = new Database(join(bankDir, "mnemopi.db"));
	db.run("CREATE TABLE working_memory (id TEXT PRIMARY KEY, content TEXT, source TEXT, timestamp TEXT, valid_until TEXT, superseded_by TEXT)");
	db.run("CREATE TABLE memoria_facts (id INTEGER PRIMARY KEY, key TEXT, value TEXT)");
	db.run("CREATE TABLE memoria_instructions (id INTEGER PRIMARY KEY, instruction TEXT, active INTEGER)");
	return db;
}

function retain(db: Database, id: string, content: string, timestamp = "2026-12-15T00:00:00.000Z", validUntil: string | null = null, supersededBy: string | null = null) {
	db.query("INSERT INTO working_memory (id, content, source, timestamp, valid_until, superseded_by) VALUES (?, ?, 'coding-agent-retain', ?, ?, ?)").run(
		id, content, timestamp, validUntil, supersededBy,
	);
}

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-hygiene-"));
	banksDir = join(home, "banks");
	ternbotDir = join(home, "ternbot");
	alphaDir = join(home, "work", "alpha");
	mkdirSync(join(home, ".omp", "agent", "rules"), { recursive: true });
	mkdirSync(join(ternbotDir, "insights"), { recursive: true });
	writeFileSync(
		join(home, ".omp", "agent", "AGENTS.md"),
		[
			"# Rules",
			"- Relay checks: prefer the ZETA relay at relay.example:8174 for status checks.",
			"- Cloud: Before any OMEGA task, use CLI profile `omega`.",
			"- Keep tabs tidy.",
		].join("\n"),
	);
	writeFileSync(
		join(home, ".omp", "agent", "rules", "cloud.md"),
		["# Cloud", "- OMEGA cleanup: read the OMEGA guide before use."].join("\n"),
	);
	writeFileSync(join(ternbotDir, "insights", "bot.md"), `${"x".repeat(3500)}\n`);

	const alpha = createBank(join(banksDir, bankNameForCwd(alphaDir)));
	retain(alpha, "key-old", "key: build.host.order | as_of: 2026-12-20 | source: owner\nBuild host order: host-a first", "2026-12-01T00:00:00.000Z");
	retain(alpha, "key-new", "key: build.host.order | as_of: 2026-12-22 | source: owner\nBuild host order: host-b first", "2026-12-21T00:00:00.000Z");
	retain(alpha, "zeta-old", "Use ZETA relay for status checks", "2026-12-10T00:00:00.000Z");
	retain(alpha, "zeta-new", "ZETA relay is permanently down; do not send checks", "2026-12-21T00:00:00.000Z");
	retain(alpha, "omega-1", "OMEGA account was cancelled", "2026-12-19T00:00:00.000Z");
	retain(alpha, "omega-2", "No longer has an OMEGA account", "2026-12-21T00:00:00.000Z");
	retain(alpha, "dead-1", "Merged in acme/widget#42 and shipped", "2026-12-18T00:00:00.000Z");
	retain(alpha, "expired", "Old expired note", "2026-12-18T00:00:00.000Z", "2000-01-01T00:00:00.000Z");
	retain(alpha, "gone", "Already replaced", "2026-12-18T00:00:00.000Z", null, "other");
	alpha.query("INSERT INTO working_memory (id, content, source, timestamp) VALUES (?, ?, 'coding-agent-transcript', ?)").run(
		"tx1", "we talked about build.host.order", "2026-12-20T00:00:00.000Z",
	);
	alpha.query("INSERT INTO memoria_facts (id, key, value) VALUES (1, '', '')").run();
	alpha.query("INSERT INTO memoria_facts (id, key, value) VALUES (2, 'build.host.order', 'host-b')").run();
	alpha.query("INSERT INTO memoria_instructions (id, instruction, active) VALUES (1, 'todo', 1)").run();
	alpha.query("INSERT INTO memoria_instructions (id, instruction, active) VALUES (2, 'Always run tests before merging', 1)").run();
	alpha.query("INSERT INTO memoria_instructions (id, instruction, active) VALUES (3, 'x', 0)").run();
	alpha.close();

	const beta = createBank(join(banksDir, "beta-bank"));
	retain(beta, "beta-1", "Beta live row about tabs", "2026-12-20T00:00:00.000Z");
	retain(beta, "beta-old", "Ancient row about tabs", "2025-01-01T00:00:00.000Z");
	beta.close();

	writeFileSync(
		join(ternbotDir, "bots.json"),
		JSON.stringify({ version: 1, primary: { sessionId: "p", cwd: alphaDir, ternSession: "TernBot" }, bots: {} }),
	);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function scan(extra: Parameters<typeof scanHygiene>[0] = {}) {
	return scanHygiene({
		home,
		banksDir,
		ternbotDir,
		now: NOW,
		checkPrs: true,
		ghResolver: (repo, pr) => (repo === "acme/widget" && pr === 42 ? "MERGED" : null),
		...extra,
	});
}

test("finds keyed replacements, conflicts, dead PRs, rule drift, junk and bloat; agreeing rows are left alone", () => {
	const before = readFileSync(join(banksDir, bankNameForCwd(alphaDir), "mnemopi.db"));
	const plan = scan();
	const after = readFileSync(join(banksDir, bankNameForCwd(alphaDir), "mnemopi.db"));
	expect(after.equals(before)).toBe(true);

	expect(plan.counts.liveRows).toBe(9);
	expect(plan.counts.findings).toEqual({ replaced: 2, dead: 1, "rule-drift": 3, junk: 1, bloat: 1 });

	const auto = plan.items.filter((i) => i.kind === "replaced" && i.auto);
	expect(auto).toHaveLength(1);
	expect(auto[0]).toMatchObject({
		bank: bankNameForCwd(alphaDir),
		memoryId: "key-old",
		key: "build.host.order",
		proposal: { action: "invalidate", oldId: "key-old", replacementId: "key-new" },
	});
	expect(auto[0]!.evidence).toContain("key appears in 1 transcript rows");

	const manual = plan.items.filter((i) => i.kind === "replaced" && !i.auto);
	expect(manual).toHaveLength(1);
	expect(manual[0]).toMatchObject({ memoryId: "zeta-old", proposal: { action: "invalidate", oldId: "zeta-old", replacementId: "zeta-new" } });
	expect(plan.items.filter((i) => i.kind === "replaced").some((i) => i.evidence?.includes("OMEGA"))).toBe(false);

	const dead = plan.items.find((i) => i.kind === "dead");
	expect(dead).toMatchObject({ memoryId: "dead-1", auto: false });
	expect(dead!.summary).toContain("acme/widget#42 (merged)");

	const drift = plan.items.filter((i) => i.kind === "rule-drift");
	expect(drift.map((i) => `${i.file}:${i.line}`)).toEqual([
		".omp/agent/AGENTS.md:2",
		".omp/agent/AGENTS.md:3",
		".omp/agent/rules/cloud.md:2",
	]);
	expect(drift[0]!.proposal).toEqual({ action: "edit", file: ".omp/agent/AGENTS.md", line: 2 });

	const junk = plan.items.find((i) => i.kind === "junk");
	expect(junk!.summary).toContain("1 junk fact row and 1 instruction fragment");

	const bloat = plan.items.find((i) => i.kind === "bloat");
	expect(bloat!.file).toContain("insights/bot.md");
	expect(bloat!.summary).toContain("3500 of 4000");
});

test("the markdown report is short and states that nothing changed", () => {
	const report = renderHygieneReport(scan());
	expect(report).toContain("# TernBot memory hygiene");
	expect(report).toContain("Scanned 2 banks and 9 live retain rows (read-only; nothing changed).");
	expect(report).toContain("[auto]");
	expect(report).toContain("## Rule drift");
	expect(report).toContain("Nothing was changed.");
	expect(
		renderHygieneReport(scanHygiene({ home, banksDir: join(home, "none"), ternbotDir: join(home, "no-ternbot"), now: NOW })),
	).toContain("No findings.");
});

test("--since limits the rows and --bot limits the scan to that bot's bank", () => {
	const recent = scan({ sinceDays: 30 });
	expect(recent.counts.liveRows).toBe(8);
	expect(recent.items.some((i) => i.memoryId === "beta-old")).toBe(false);

	const only = scan({ bot: "primary" });
	expect(only.counts.banks).toBe(1);
	expect(only.scope.banks).toEqual([bankNameForCwd(alphaDir)]);
	expect(only.items.some((i) => i.bank === "beta-bank")).toBe(false);
});

test("cli.ts hygiene prints the JSON plan and writes an optional --out file", () => {
	const env = { ...process.env, HOME: home, TERNBOT_DIR: ternbotDir };
	const outFile = join(home, "plan.json");
	const res = Bun.spawnSync(
		["bun", join(import.meta.dir, "cli.ts"), "hygiene", "--json", "--banks", banksDir, "--ternbot", ternbotDir, "--since", "30d", "--out", outFile],
		{ env, timeout: 15000 },
	);
	expect(res.exitCode).toBe(0);
	const plan = JSON.parse(res.stdout.toString());
	expect(plan.ok).toBe(true);
	expect(plan.counts.liveRows).toBe(8);
	expect(plan.items.some((i) => i.kind === "replaced" && i.auto)).toBe(true);
	expect(JSON.parse(readFileSync(outFile, "utf8")).counts.liveRows).toBe(8);
});

test("applyHygieneRetire soft-retires one row with a live replacement and audits the full old content", () => {
	const bank = bankNameForCwd(alphaDir);
	const res = applyHygieneRetire({
		banksDir,
		ternbotDir,
		bank,
		oldId: "zeta-old",
		replacementId: "zeta-new",
		summary: "Conflicting rows about ZETA",
		now: NOW,
	});
	expect(res).toMatchObject({ ok: true, oldId: "zeta-old", replacementId: "zeta-new", bank, validUntil: NOW.toISOString() });

	const db = new Database(join(banksDir, bank, "mnemopi.db"), { readonly: true });
	const row = db.query("SELECT valid_until, superseded_by FROM working_memory WHERE id = 'zeta-old'").get() as {
		valid_until: string;
		superseded_by: string;
	};
	db.close();
	expect(row).toEqual({ valid_until: NOW.toISOString(), superseded_by: "zeta-new" });

	const audit = readFileSync(join(ternbotDir, "sweeps.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	expect(audit).toHaveLength(1);
	expect(audit[0]).toMatchObject({
		trigger: "hub-hygiene",
		action: "invalidate",
		bank,
		id: "zeta-old",
		replacement_id: "zeta-new",
		old_content: "Use ZETA relay for status checks",
		summary: "Conflicting rows about ZETA",
	});

	// A retired row is skipped by a fresh scan and cannot be retired twice.
	expect(scan().items.some((i) => i.memoryId === "zeta-old")).toBe(false);
	const again = applyHygieneRetire({
		banksDir,
		ternbotDir,
		bank,
		oldId: "zeta-old",
		replacementId: "zeta-new",
		now: NOW,
	});
	expect(again.ok).toBe(false);

	// The replacement must live in the same bank; failed checks write no audit line.
	const crossBank = applyHygieneRetire({
		banksDir,
		ternbotDir,
		bank,
		oldId: "key-old",
		replacementId: "beta-1",
		now: NOW,
	});
	expect(crossBank.ok).toBe(false);
	expect(readFileSync(join(ternbotDir, "sweeps.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
});

test("cli.ts hygiene-retire retires one row and writes the audit line", () => {
	const env = { ...process.env, HOME: home, TERNBOT_DIR: ternbotDir };
	const bank = bankNameForCwd(alphaDir);
	const res = Bun.spawnSync(
		[
			"bun",
			join(import.meta.dir, "cli.ts"),
			"hygiene-retire",
			"--bank",
			bank,
			"--old",
			"key-old",
			"--new",
			"key-new",
			"--summary",
			"Same key: retire older row",
			"--banks",
			banksDir,
			"--ternbot",
			ternbotDir,
		],
		{ env, timeout: 15000 },
	);
	expect(res.exitCode).toBe(0);
	expect(JSON.parse(res.stdout.toString())).toMatchObject({
		ok: true,
		oldId: "key-old",
		replacementId: "key-new",
		bank,
	});
	const audit = JSON.parse(readFileSync(join(ternbotDir, "sweeps.jsonl"), "utf8").trim());
	expect(audit).toMatchObject({ trigger: "hub-hygiene", action: "invalidate", replacement_id: "key-new" });
	expect(audit.old_content).toContain("Build host order: host-a first");

	const missing = Bun.spawnSync(["bun", join(import.meta.dir, "cli.ts"), "hygiene-retire"], { env, timeout: 15000 });
	expect(missing.exitCode).toBe(2);
	expect(JSON.parse(missing.stdout.toString()).ok).toBe(false);
});
