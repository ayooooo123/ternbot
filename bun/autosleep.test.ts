import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Loads extension.ts as a bot in a child process with a stub `pi`, a scratch
// TERNBOT_DIR and a short idle timeout, then reports whether the bot slept.
// Real time on purpose: sleeping ends the process (process.exit), which fake
// timers cannot observe, so the host waits a short window past the timeout.

const EXT = join(import.meta.dir, "extension.ts");
const CLI = join(import.meta.dir, "cli.ts");
let home: string;
let tb: string;

const HOST = `
const ext = (await import(process.env.EXT)).default;
const handlers = {};
const stub = new Proxy(function () {}, { get: () => stub, apply: () => stub });
const pi = new Proxy({ on: (e, f) => (handlers[e] = f) }, { get: (t, k) => (k in t ? t[k] : stub) });
await ext(pi);
const child = process.env.CHILD === "1" ? Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" }) : null;
const ctx = { cwd: process.cwd(), agent: { kind: "main" }, isIdle: () => true, hasPendingMessages: () => false };
await handlers.session_start({}, ctx);
await Bun.sleep(Number(process.env.WATCH_MS));
console.log("awake");
child?.kill();
process.exit(3);
`;

function runBot(child: boolean): { code: number | null; out: string } {
	const host = join(home, "host.ts");
	writeFileSync(host, HOST);
	const res = Bun.spawnSync(["bun", host], {
		cwd: home,
		env: {
			...process.env, HOME: home, TERNBOT_DIR: tb, TERNBOT_ROLE: "bot", TERNBOT_BOT_ID: "napper",
			TERNBOT_IDLE_SLEEP_MS: "400", EXT, CHILD: child ? "1" : "0", WATCH_MS: "1500", TERN_PANE: "",
		},
		timeout: 15000,
	});
	return { code: res.exitCode, out: res.stdout.toString() };
}

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-autosleep-"));
	tb = join(home, "tb");
	mkdirSync(join(tb, "runtime"), { recursive: true });
	mkdirSync(join(tb, "sock"), { recursive: true });
	const now = new Date().toISOString();
	writeFileSync(
		join(tb, "bots.json"),
		JSON.stringify({
			version: 1,
			primary: { sessionId: "00000000-0000-4000-8000-000000000000", cwd: home, ternSession: "TernBot" },
			bots: {
				napper: {
					id: "napper", name: "napper", icon: "", color: "", preset: "custom", role: "",
					cwd: home, sessionId: "00000000-0000-4000-8000-000000000001", ternSession: "TernBot",
					library: [], createdAt: now, updatedAt: now,
				},
			},
		}),
	);
	writeFileSync(join(tb, "launcher.sh"), `#!/bin/bash\necho "launch $*" >> "${home}/calls.log"\necho 999\n`);
	chmodSync(join(tb, "launcher.sh"), 0o755);
	writeFileSync(join(home, "tern"), "#!/bin/bash\necho '{\"sessions\":[],\"panes\":[]}'\n");
	chmodSync(join(home, "tern"), 0o755);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test("an idle bot sleeps after the timeout and a message wakes it", () => {
	const { code, out } = runBot(false);
	expect(out).not.toContain("awake");
	expect(code).toBe(0);
	expect(existsSync(join(tb, "runtime", "napper.json"))).toBe(false);

	Bun.spawnSync(["bun", CLI, "send", "napper", "hello"], {
		env: { ...process.env, HOME: home, TERNBOT_DIR: tb, TERN_BIN: join(home, "tern") },
		timeout: 30000,
	});
	expect(readFileSync(join(home, "calls.log"), "utf8")).toContain("launch bot napper");
});

test("a bot with a running child process stays awake", () => {
	const { code, out } = runBot(true);
	expect(out).toContain("awake");
	expect(code).toBe(3);
}, 15000);
