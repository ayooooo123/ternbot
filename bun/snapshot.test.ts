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

test("phone directory returns the last observed model without chat, tools or private bot details", () => {
	panes([pane()]);
	writeFileSync(join(tb, "runtime/memeget.json"), JSON.stringify({
		botId: "memeget", pid: process.pid, sessionId: SESSION, ternPane: "42", state: "working",
		observedModel: "test-model", activity: "private action", trace: { text: "private trace" },
	}));
	const directory = cli("directory") as { bots: Record<string, unknown>[] };
	expect(directory.bots[0]).toMatchObject({ id: "memeget", name: "memeget", state: "working", observedModel: "test-model", ternPane: "42" });
	for (const key of ["activity", "trace", "library", "cwd", "role"]) expect(directory.bots[0]).not.toHaveProperty(key);
	for (const key of ["feed", "suggestions", "receipts"]) expect(directory).not.toHaveProperty(key);
});

test("Home counts conversations needing review without copying draft content or tools", () => {
	panes([]);
	writeFileSync(join(tb, "runtime/memeget.json"), JSON.stringify({
		botId: "memeget", pid: process.pid, sessionId: SESSION, state: "blocked", activity: "private tool",
	}));
	const createdAt = "2026-12-21T10:00:00.000Z";
	writeFileSync(join(tb, `feed-${SESSION}-start.json`), JSON.stringify(["a", "b"].map(id => ({
		id, createdAt, side: "start", text: "private draft", approval: { action: "Review https://example.test", draft: "private draft" },
	}))));
	const home = cli("home");
	expect(home).toMatchObject({ inbox: [{ botId: "memeget", text: "2 drafts to review" }], bots: [{ lastActiveAt: createdAt }] });
	expect(JSON.stringify(home)).not.toMatch(/private|example\.test/);
});

test("a restored chat opens only the registered pane and preserves the phone's empty window key", () => {
	panes([pane({ hibernated: true })]);
	writeFileSync(join(home, "tern"), `#!/bin/bash
if [[ $1 == inspect ]]; then cat "$HOME/panes.json"
elif [[ $1 == focus && $2 == 42 && $3 == --json && $4 == --window && $# == 5 && $5 == "" ]]; then
  echo '{"block":42}'
else exit 1; fi
`);
	expect(cli("directory")).toMatchObject({ bots: [{ state: "native", ternPane: "42", hibernated: true }] });
	expect(cli("open-chat", "memeget", "42", "")).toMatchObject({ ok: true });
	panes([pane({ omp_session_file: pane().omp_session_file.replace(SESSION, "00000000-0000-4000-8000-000000000003") })]);
	expect(cli("open-chat", "memeget", "42", "")).toMatchObject({ ok: false });
	panes([pane(), pane({ pane: 43 })]);
	expect(cli("directory")).toMatchObject({ bots: [{ state: "native", ternPane: null }] });
	expect(cli("open-chat", "memeget", "42", "")).toMatchObject({ ok: false });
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
