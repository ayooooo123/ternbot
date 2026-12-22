import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// `cli.ts snapshot` and the in-process `buildSnapshot` must print the same JSON
// (the Lua host and the Hub both parse it). Scratch HOME/TERNBOT_DIR, fake `tern`.

const CLI = join(import.meta.dir, "cli.ts");
const SNAPSHOT = join(import.meta.dir, "snapshot.ts");
const SESSION = "b7825601-0000-4000-8000-000000000002";
let home: string;
let tb: string;

const env = () => ({ ...process.env, HOME: home, TERNBOT_DIR: tb, TERN_BIN: join(home, "tern"), TERNBOT_BOT_ID: "" });

function panes(list: Array<Record<string, unknown>>): void {
	writeFileSync(join(home, "panes.json"), JSON.stringify({ sessions: [{ name: "Work" }], panes: list }));
}

const pane = (over: Record<string, unknown> = {}) => ({
	pane: 42,
	exited: null,
	omp_session_file: join(home, ".omp/agent/sessions/ternbot/memeget", `2026-12-21T00-00-00-000Z_${SESSION}.jsonl`),
	...over,
});

function cli(...args: string[]): unknown {
	return JSON.parse(Bun.spawnSync(["bun", CLI, ...args], { env: env() }).stdout.toString());
}

function inProcess(selected: string | undefined, withView: boolean): unknown {
	const code = `import { buildSnapshot, inspectTern } from ${JSON.stringify(SNAPSHOT)};
process.stdout.write(JSON.stringify(buildSnapshot(${JSON.stringify(selected)}, ${withView ? "inspectTern()" : "undefined"})));`;
	const out = Bun.spawnSync(["bun", "-e", code], { env: env() });
	return JSON.parse(out.stdout.toString());
}

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-snapshot-"));
	tb = join(home, "tb");
	mkdirSync(join(tb, "runtime"), { recursive: true });
	const now = "2026-12-21T00:00:00.000Z";
	writeFileSync(
		join(tb, "bots.json"),
		JSON.stringify({
			version: 1,
			primary: { sessionId: "00000000-0000-4000-8000-000000000000", cwd: home, ternSession: "TernBot" },
			bots: {
				memeget: {
					id: "memeget", name: "memeget", icon: "🐸", color: "", preset: "custom", role: "r",
					cwd: home, sessionId: SESSION, ternSession: "TernBot", library: [], createdAt: now, updatedAt: now,
				},
			},
		}),
	);
	writeFileSync(join(home, "tern"), `#!/bin/bash\n[ "$1" = inspect ] && cat "${home}/panes.json"\n`);
	chmodSync(join(home, "tern"), 0o755);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test("cli snapshot, selected snapshot and roster match buildSnapshot", () => {
	panes([pane()]);
	const all = cli("snapshot");
	expect(all).toMatchObject({ ok: true, sessions: ["TernBot", "Work"], bots: [{ id: "memeget", state: "native", ternPane: "42" }] });
	expect(all).toEqual(inProcess(undefined, true));
	expect(cli("snapshot", "memeget")).toEqual(inProcess("memeget", true));
	expect(cli("roster")).toEqual(inProcess(undefined, false));
});

test("a single hibernated tab keeps its pane and is marked hibernated", () => {
	panes([pane({ hibernated: true })]);
	const snap = cli("snapshot") as { bots: Array<Record<string, unknown>> };
	expect(snap.bots[0]).toMatchObject({ state: "native", ternPane: "42", hibernated: true });
	expect(snap).toEqual(inProcess(undefined, true));
});

test("two tabs on one session give no pane", () => {
	panes([pane(), pane({ pane: 43 })]);
	const snap = cli("snapshot") as { bots: Array<Record<string, unknown>> };
	expect(snap.bots[0]).toMatchObject({ state: "native", ternPane: null });
	expect(snap.bots[0]!.hibernated).toBeUndefined();
});
