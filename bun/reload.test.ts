import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Loads extension.ts as primary in a child process with a stub `pi`, then runs
// `cli.ts reload` from inside it, as primary does after an install.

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
const ctx = { cwd: process.cwd(), agent: { kind: "main" }, isIdle: () => true, hasPendingMessages: () => false };
await handlers.session_start({}, ctx);
const run = Bun.spawn(["bun", process.env.CLI, "reload"], { stdout: "pipe", stderr: "ignore" });
const out = await new Response(run.stdout).text();
await run.exited;
console.log("RESULT " + out.trim());
await Bun.sleep(300);
console.log("awake");
process.exit(3);
`;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-reload-"));
	tb = join(home, "tb");
	mkdirSync(join(tb, "runtime"), { recursive: true });
	mkdirSync(join(tb, "sock"), { recursive: true });
	writeFileSync(
		join(tb, "bots.json"),
		JSON.stringify({
			version: 1,
			primary: { sessionId: "00000000-0000-4000-8000-000000000000", cwd: home, ternSession: "TernBot" },
			bots: {},
		}),
	);
	writeFileSync(join(tb, "launcher.sh"), `#!/bin/bash\necho "launch $*" >> "${home}/calls.log"\necho 999\n`);
	chmodSync(join(tb, "launcher.sh"), 0o755);
	writeFileSync(join(home, "tern"), "#!/bin/bash\necho '{\"sessions\":[],\"panes\":[]}'\n");
	chmodSync(join(home, "tern"), 0o755);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test("primary running reload defers its own restart until its command ends", () => {
	const host = join(home, "host.ts");
	writeFileSync(host, HOST);
	const res = Bun.spawnSync(["bun", host], {
		cwd: home,
		env: {
			...process.env, HOME: home, TERNBOT_DIR: tb, TERNBOT_ROLE: "primary", TERNBOT_BOT_ID: "primary",
			TERN_BIN: join(home, "tern"), EXT, CLI, TERN_PANE: "",
		},
		timeout: 20000,
	});
	const out = res.stdout.toString();
	const line = out.split("\n").find((l) => l.startsWith("RESULT "));
	// The reload command is primary's own child process, so the restart waits: deferred, not run.
	expect(JSON.parse(line!.slice(7))).toMatchObject({ ok: true, deferred: ["primary"] });
	expect(out).toContain("awake");
	expect(existsSync(join(home, "calls.log"))).toBe(false);
}, 25000);
