import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "tb-ledger-files-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Fresh process per step: TernBot paths are fixed when a module loads.
function run(code: string): string {
	const res = Bun.spawnSync(["bun", "-e", code], { cwd: import.meta.dir, env: { ...process.env, HOME: dir, TERNBOT_DIR: dir, TERNBOT_BOT_ID: "" } });
	return res.stdout.toString().trim();
}

test("the runtime-record sweep never deletes the ledger's promises or state", () => {
	run(`
		const p = await import("./promises.ts");
		const t = await import("./ledger-types.ts");
		p.savePromises([{ id: "p-1", what: "x", owner: "primary", proof: { kind: "none" }, checkAt: "2026-01-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z", source: "explicit" }]);
		p.saveLedgerState({ ...t.emptyLedgerState(), sent: ["k"] });
	`);
	const out = run(`
		const r = await import("./registry.ts");
		r.listLiveRuntimes();
		const p = await import("./promises.ts");
		console.log(JSON.stringify([p.loadPromises().length, p.loadLedgerState().sent]));
	`);
	expect(JSON.parse(out)).toEqual([1, ["k"]]);
});

test("score counts bare and hub-labelled owner text, never relayed bot text", () => {
	const sid = "00000000-0000-4000-8000-0000000000aa";
	writeFileSync(join(dir, "bots.json"), JSON.stringify({ version: 1, primary: { sessionId: sid, cwd: dir, ternSession: "t" }, bots: {} }));
	const sessions = join(dir, ".omp", "agent", "sessions", "ternbot", "primary");
	mkdirSync(sessions, { recursive: true });
	const user = (at: string, text: string) => JSON.stringify({ type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text }] } });
	writeFileSync(
		join(sessions, `x_${sid}.jsonl`),
		[
			user("2026-06-15T10:00:00Z", "any updates"),
			user("2026-06-15T10:01:00Z", "[from @hub] is the build done?"),
			user("2026-06-15T10:02:00Z", "[from @hub] [from @builder] report: merged"),
			user("2026-06-15T10:03:00Z", "[Forwarded from @builder (hop=1)] status"),
			user("2026-06-15T10:04:00Z", "[from @hub] Approved: merge PR 3. Go ahead exactly as drafted."),
		].join("\n"),
	);
	const out = run(`
		const s = await import("./score.ts");
		console.log(JSON.stringify(s.loadScoreInput(new Date("2026-06-15T12:00:00Z"), 7).ownerMessages.map((m) => m.text)));
	`);
	expect(JSON.parse(out)).toEqual(["any updates", "is the build done?"]);
});
