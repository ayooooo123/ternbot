import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyHygieneRetire,
	bankNameForCwd,
	keepHygiene,
	renderHygieneReport,
	restoreHygieneRetire,
	sameSubject,
	scanHygiene,
	sweepHygiene,
} from "./hygiene.ts";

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
	retain(alpha, "port-old", "key: svc.port | as_of: 2026-12-10\nDashboard listens on 8080 behind nginx", "2026-12-10T00:00:00.000Z");
	retain(alpha, "port-new", "key: svc.port | as_of: 2026-12-21\nRelay socket moved to 9443 for TLS", "2026-12-21T00:00:00.000Z");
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
	return scanHygiene({ home, banksDir, ternbotDir, now: NOW, ...extra });
}

function liveState(id: string) {
	const db = new Database(join(banksDir, bankNameForCwd(alphaDir), "mnemopi.db"), { readonly: true });
	const row = db.query("SELECT valid_until, superseded_by FROM working_memory WHERE id = ?").get(id);
	db.close();
	return row;
}

test("scan is read-only and finds only same-key pairs; conflicts, dead PRs, rule drift, junk and insights never appear", () => {
	const before = readFileSync(join(banksDir, bankNameForCwd(alphaDir), "mnemopi.db"));
	const plan = scan();
	const after = readFileSync(join(banksDir, bankNameForCwd(alphaDir), "mnemopi.db"));
	expect(after.equals(before)).toBe(true);

	expect(plan.counts).toMatchObject({ liveRows: 11, sameKey: 2, kept: 0 });
	expect(plan.items.map((i) => [i.oldId, i.newId, i.auto])).toEqual([
		["key-old", "key-new", true],
		["port-old", "port-new", false],
	]);
	expect(plan.items[0]).toMatchObject({
		id: `${bankNameForCwd(alphaDir)}:key-old:key-new`,
		key: "build.host.order",
		oldText: expect.stringContaining("host-a first"),
		newText: expect.stringContaining("host-b first"),
	});
	expect(Object.keys(plan.items[0]!).sort()).toEqual(["auto", "bank", "id", "key", "newId", "newText", "oldId", "oldText"]);
});

test("same subject means half the shorter fact's words recur; a reused key for a different fact asks", () => {
	expect(sameSubject("key: a\nBuild host order: host-a first", "key: a\nBuild host order: host-b first")).toBe(true);
	expect(sameSubject("key: a\nDashboard listens on 8080 behind nginx", "key: a\nRelay socket moved to 9443 for TLS")).toBe(false);
	expect(sameSubject("key: a", "key: a\nanything")).toBe(true);
});

test("the scan step retires same-subject pairs, leaves reused keys as asks, and Undo restores from sweeps.jsonl", () => {
	const bank = bankNameForCwd(alphaDir);
	const swept = sweepHygiene({ home, banksDir, ternbotDir, now: NOW });
	expect(swept.retired).toEqual([{ bank, oldId: "key-old", newId: "key-new", key: "build.host.order" }]);
	expect(swept.items.map((i) => i.oldId)).toEqual(["port-old"]);
	expect(liveState("key-old")).toEqual({ valid_until: NOW.toISOString(), superseded_by: "key-new" });
	expect(liveState("port-old")).toEqual({ valid_until: null, superseded_by: null });
	const audit = JSON.parse(readFileSync(join(ternbotDir, "sweeps.jsonl"), "utf8").trim());
	expect(audit).toMatchObject({ action: "invalidate", id: "key-old", old_content: expect.stringContaining("host-a first") });

	expect(restoreHygieneRetire({ banksDir, ternbotDir, bank, oldId: "key-old", now: NOW })).toEqual({ ok: true, bank, oldId: "key-old" });
	expect(liveState("key-old")).toEqual({ valid_until: null, superseded_by: null });
	const lines = readFileSync(join(ternbotDir, "sweeps.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
	expect(lines[1]).toMatchObject({ action: "restore", id: "key-old", replacement_id: "key-new" });

	// The restored fact stays live: the next scan step neither retires nor asks about it.
	const again = sweepHygiene({ home, banksDir, ternbotDir, now: NOW });
	expect(again.retired).toEqual([]);
	expect(again.items.map((i) => i.oldId)).toEqual(["port-old"]);
	expect(liveState("key-old")).toEqual({ valid_until: null, superseded_by: null });
	// A second Undo has nothing to restore.
	expect(restoreHygieneRetire({ banksDir, ternbotDir, bank, oldId: "key-old", now: NOW }).ok).toBe(false);
});

test("Undo puts back an earlier expiry the retire replaced", () => {
	const bank = bankNameForCwd(alphaDir);
	const db = new Database(join(banksDir, bank, "mnemopi.db"));
	db.query("UPDATE working_memory SET valid_until = '2027-06-01T00:00:00.000Z' WHERE id = 'key-old'").run();
	db.close();
	sweepHygiene({ home, banksDir, ternbotDir, now: NOW });
	expect(restoreHygieneRetire({ banksDir, ternbotDir, bank, oldId: "key-old", now: NOW }).ok).toBe(true);
	expect(liveState("key-old")).toEqual({ valid_until: "2027-06-01T00:00:00.000Z", superseded_by: null });
});

test("Keep persists in TERNBOT_DIR across rescans and a new replacement asks again", () => {
	const item = scan().items.find((i) => i.oldId === "port-old")!;
	keepHygiene([item.id], ternbotDir);
	const rescan = scan();
	expect(rescan.items.some((i) => i.oldId === "port-old")).toBe(false);
	expect(rescan.counts).toMatchObject({ sameKey: 2, kept: 1 });
	expect(JSON.parse(readFileSync(join(ternbotDir, "hygiene-keep.json"), "utf8")).kept).toEqual([item.id]);

	const db = new Database(join(banksDir, bankNameForCwd(alphaDir), "mnemopi.db"));
	retain(db, "port-newer", "key: svc.port | as_of: 2026-12-22\nRelay socket moved to 9444", "2026-12-22T00:00:00.000Z");
	db.close();
	expect(scan().items.filter((i) => i.oldId === "port-old").map((i) => i.newId)).toEqual(["port-newer"]);
});

test("the markdown report is short and states that nothing changed", () => {
	const report = renderHygieneReport(scan());
	expect(report).toContain("# TernBot memory hygiene");
	expect(report).toContain("Scanned 2 banks and 11 live retain rows (read-only; nothing changed).");
	expect(report).toContain("[auto]");
	expect(report).toContain("[ask]");
	expect(
		renderHygieneReport(scanHygiene({ home, banksDir: join(home, "none"), ternbotDir: join(home, "no-ternbot"), now: NOW })),
	).toContain("No findings.");
});

test("--since limits the rows and --bot limits the scan to that bot's bank", () => {
	const recent = scan({ sinceDays: 30 });
	expect(recent.counts.liveRows).toBe(10);

	const only = scan({ bot: "primary" });
	expect(only.counts.banks).toBe(1);
	expect(only.scope.banks).toEqual([bankNameForCwd(alphaDir)]);
	expect(only.items.some((i) => i.bank === "beta-bank")).toBe(false);
});

test("cli.ts hygiene --retire-auto, hygiene-undo and hygiene-keep drive the Hub flow", () => {
	const env = { ...process.env, HOME: home, TERNBOT_DIR: ternbotDir };
	const bank = bankNameForCwd(alphaDir);
	const cli = (...a: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "cli.ts"), ...a], { env, timeout: 15000 });
	const swept = cli("hygiene", "--json", "--retire-auto", "--banks", banksDir, "--ternbot", ternbotDir);
	expect(swept.exitCode).toBe(0);
	const out = JSON.parse(swept.stdout.toString());
	expect(out.retired).toEqual([{ bank, oldId: "key-old", newId: "key-new", key: "build.host.order" }]);
	expect(out.items.map((i: { oldId: string }) => i.oldId)).toEqual(["port-old"]);
	expect(cli("hygiene-undo", "--bank", bank, "--old", "key-old", "--banks", banksDir, "--ternbot", ternbotDir).exitCode).toBe(0);
	expect(liveState("key-old")).toEqual({ valid_until: null, superseded_by: null });
	expect(cli("hygiene-keep", "--id", out.items[0].id, "--ternbot", ternbotDir).exitCode).toBe(0);
	expect(scan().items).toEqual([]);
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
	expect(plan.counts.liveRows).toBe(10);
	expect(plan.items.some((i: { auto: boolean }) => i.auto)).toBe(true);
	expect(JSON.parse(readFileSync(outFile, "utf8")).counts.liveRows).toBe(10);
	expect(liveState("key-old")).toEqual({ valid_until: null, superseded_by: null });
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
	expect(scan().items.some((i) => i.oldId === "zeta-old")).toBe(false);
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
