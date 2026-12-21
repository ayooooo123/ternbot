import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each test runs cli.ts against a scratch HOME and TERNBOT_DIR with a fake `tern`
// (panes from panes.json, `close` logged) and a fake launcher (launches logged).

const CLI = join(import.meta.dir, "cli.ts");
const SESSION = "b7825601-0000-4000-8000-000000000001";
let home: string;
let tb: string;
let log: string;

function panes(list: Array<Record<string, unknown>>): void {
	writeFileSync(join(home, "panes.json"), JSON.stringify({ sessions: [], panes: list }));
}

function pane(over: Record<string, unknown> = {}) {
	return {
		pane: 42,
		exited: null,
		omp_session_file: join(home, ".omp/agent/sessions/ternbot/memeget", `2026-12-21T00-00-00-000Z_${SESSION}.jsonl`),
		working: false,
		quiet_ms: 120_000,
		...over,
	};
}

function cli(...args: string[]): Record<string, unknown> {
	const out = Bun.spawnSync(["bun", CLI, ...args], {
		env: { ...process.env, HOME: home, TERNBOT_DIR: tb, TERN_BIN: join(home, "tern"), TERNBOT_BOT_ID: "" },
	});
	return JSON.parse(out.stdout.toString());
}

const logged = (): string[] => {
	try {
		return readFileSync(log, "utf8").split("\n").filter(Boolean);
	} catch {
		return [];
	}
};

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-reconnect-"));
	tb = join(home, "tb");
	log = join(home, "calls.log");
	mkdirSync(join(tb, "runtime"), { recursive: true });
	mkdirSync(join(tb, "sock"), { recursive: true });
	const now = new Date().toISOString();
	writeFileSync(
		join(tb, "bots.json"),
		JSON.stringify({
			version: 1,
			primary: { sessionId: "00000000-0000-4000-8000-000000000000", cwd: home, ternSession: "TernBot" },
			bots: {
				memeget: {
					id: "memeget", name: "memeget", icon: "", color: "", preset: "custom", role: "",
					cwd: home, sessionId: SESSION, ternSession: "TernBot", library: [], createdAt: now, updatedAt: now,
				},
			},
		}),
	);
	writeFileSync(
		join(home, "tern"),
		`#!/bin/bash\ncase "$1" in\n inspect) cat "${home}/panes.json" ;;\n close) echo "close $2" >> "${log}"; echo '{"sessions":[],"panes":[]}' > "${home}/panes.json" ;;\n *) ;;\nesac\n`,
	);
	writeFileSync(join(tb, "launcher.sh"), `#!/bin/bash\necho "launch $*" >> "${log}"\necho 999\n`);
	chmodSync(join(home, "tern"), 0o755);
	chmodSync(join(tb, "launcher.sh"), 0o755);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test("reconnect closes a quiet tab that has no IPC and starts the bot on its session", () => {
	panes([pane()]);
	const res = cli("reconnect", "memeget");
	expect(res).toMatchObject({ ok: true, reconnected: true });
	expect(logged()).toEqual(["close 42", "launch bot memeget"]);
});

test("reconnect never closes a working tab", () => {
	panes([pane({ working: true, quiet_ms: 500_000 })]);
	expect(cli("reconnect", "memeget")).toMatchObject({ ok: false, waiting: true });
	panes([pane({ working: false, quiet_ms: 5_000 })]);
	expect(cli("reconnect", "memeget")).toMatchObject({ ok: false, waiting: true });
	expect(logged()).toEqual([]);
});

test("reload reconnects a quiet tab of a registered bot that has no runtime record", () => {
	panes([pane()]);
	expect(cli("reload")).toMatchObject({ ok: true, reloaded: ["memeget"] });
	expect(logged()).toEqual(["close 42", "launch bot memeget"]);
});

test("wake ignores a stale runtime record whose pid is alive but whose socket does not answer", () => {
	panes([]);
	writeFileSync(
		join(tb, "runtime", "memeget.json"),
		JSON.stringify({ botId: "memeget", role: "bot", sessionId: SESSION, pid: process.pid, cwd: home, socketPath: join(tb, "sock", "memeget.sock"), state: "idle", updatedAt: new Date().toISOString() }),
	);
	const res = cli("wake", "memeget");
	expect(res.alreadyLive).toBeUndefined();
	expect(logged()).toEqual(["launch bot memeget"]);
});
