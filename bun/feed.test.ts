import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The Hub shows a live bot's replies from the session file of its pane. Compaction moves a
// running bot to a new file that continues the old one, while Tern still reports the file the
// pane started with. Each test runs cli.ts against a scratch HOME with a fake `tern`.

const CLI = join(import.meta.dir, "cli.ts");
const STARTED = "01a29743-0000-4000-8000-000000000001";
const LIVE = "01a29a89-0000-4000-8000-000000000002";
let home: string;
let tb: string;
let dir: string;

function session(id: string, header: Record<string, unknown>, reply?: string): void {
	const lines = [JSON.stringify({ type: "session", id, version: 3, ...header })];
	if (reply) {
		lines.push(JSON.stringify({
			type: "message", id: `m-${id.slice(0, 8)}`, timestamp: new Date().toISOString(),
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] },
		}));
	}
	writeFileSync(join(dir, `2026-12-21T00-00-00-000Z_${id}.jsonl`), lines.join("\n") + "\n");
}

function cli(...args: string[]): Record<string, unknown> {
	const out = Bun.spawnSync(["bun", CLI, ...args], {
		env: { ...process.env, HOME: home, TERNBOT_DIR: tb, TERN_BIN: join(home, "tern"), TERNBOT_BOT_ID: "" },
	});
	return JSON.parse(out.stdout.toString());
}

function feedTexts(): string[] {
	return (cli("snapshot", "primary").feed as Array<{ text: string }>).map((r) => r.text);
}

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-feed-"));
	tb = join(home, "tb");
	dir = join(home, ".omp/agent/sessions/ternbot/primary");
	mkdirSync(join(tb, "runtime"), { recursive: true });
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(tb, "bots.json"), JSON.stringify({
		version: 1,
		primary: { sessionId: "00000000-0000-4000-8000-000000000000", cwd: home, ternSession: "TernBot" },
		bots: {},
	}));
	writeFileSync(join(tb, "runtime", "primary.json"), JSON.stringify({
		botId: "primary", role: "primary", sessionId: LIVE, pid: process.pid, ternPane: "42", cwd: home,
		socketPath: join(tb, "sock", "primary.sock"), recordsReplies: true, state: "idle", updatedAt: new Date().toISOString(),
	}));
	writeFileSync(join(home, "panes.json"), JSON.stringify({
		sessions: [],
		panes: [{ pane: 42, exited: null, hibernated: false, omp_session_file: join(dir, `2026-12-21T00-00-00-000Z_${STARTED}.jsonl`) }],
	}));
	writeFileSync(join(home, "tern"), `#!/bin/bash\ncase "$1" in inspect) cat "${home}/panes.json" ;; focus) echo '{"block":'"$2"'}' ;; esac\n`);
	chmodSync(join(home, "tern"), 0o755);
	session(STARTED, {}, "reply before compaction");
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test("snapshot shows replies from the file that continues the pane's session after compaction", () => {
	session(LIVE, { continuationOf: STARTED }, "reply after compaction");
	expect(feedTexts()).toContain("reply after compaction");
});

test("snapshot ignores a runtime session file that does not continue the pane's session", () => {
	session(LIVE, { continuationOf: "01a20000-0000-4000-8000-000000000009" }, "reply from another chain");
	expect(feedTexts()).not.toContain("reply from another chain");
});

test("open-chat focuses the pane of a live bot after compaction", () => {
	session(LIVE, { continuationOf: STARTED });
	expect(cli("open-chat", "primary", "42")).toMatchObject({ ok: true, ternPane: "42" });
});
