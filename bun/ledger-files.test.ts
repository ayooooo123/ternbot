import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "tb-ledger-files-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Fresh process per step: TernBot paths are fixed when a module loads.
function run(code: string): string {
	const res = Bun.spawnSync(["bun", "-e", code], { cwd: import.meta.dir, env: { ...process.env, TERNBOT_DIR: dir, TERNBOT_BOT_ID: "" } });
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
