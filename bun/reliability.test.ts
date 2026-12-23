import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "cli.ts");
const EXT = join(import.meta.dir, "extension.ts");
const IPC = join(import.meta.dir, "ipc.ts");
const REG = join(import.meta.dir, "registry.ts");

let home: string;
let tb: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-rel-"));
	tb = join(home, "tb");
	mkdirSync(join(tb, "runtime"), { recursive: true });
	mkdirSync(join(tb, "sock"), { recursive: true });
	writeFileSync(
		join(tb, "bots.json"),
		JSON.stringify({
			version: 1,
			primary: { sessionId: "00000000-0000-4000-8000-000000000000", cwd: home, ternSession: "TernBot" },
			bots: {
				alpha: {
					id: "alpha",
					name: "Alpha",
					preset: "custom",
					icon: "🤖",
					role: "test",
					cwd: home,
					ternSession: "TernBot",
					sessionId: "11111111-1111-4111-8111-111111111111",
					createdAt: "2026-12-23T00:00:00.000Z",
					updatedAt: "2026-12-23T00:00:00.000Z",
					library: [],
				},
			},
		}),
	);
	writeFileSync(join(home, "tern"), "#!/bin/bash\necho '{\"sessions\":[],\"panes\":[]}'\n");
	chmodSync(join(home, "tern"), 0o755);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test("cli.ts snapshot writes >128 KiB JSON completely through a pipe without 64 KiB truncation", async () => {
	// Populate bots.json library so snapshot exceeds macOS's 64 KiB pipe buffer.
	const reg = JSON.parse(readFileSync(join(tb, "bots.json"), "utf8")) as {
		bots: { alpha: { library: unknown[] } };
	};
	reg.bots.alpha.library = Array.from({ length: 120 }, (_, i) => ({
		title: `doc-${i}`,
		pathOrUrl: `/tmp/doc-${i}.md`,
		kind: "file",
		note: `note-${i}-` + "a".repeat(1200),
		createdAt: "2026-12-23T00:00:00.000Z",
	}));
	writeFileSync(join(tb, "bots.json"), JSON.stringify(reg));

	// Pipe through `cat` so stdout hits the kernel 64 KiB pipe buffer (reproduces
	// the truncation bug where `process.stdout.write` + `process.exit(0)` drops >64 KiB).
	const proc = Bun.spawn(["/bin/sh", "-c", 'bun "$1" snapshot | cat', "sh", CLI], {
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, HOME: home, TERNBOT_DIR: tb, TERN_BIN: join(home, "tern") },
	});
	const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	expect(code).toBe(0);
	expect(out.length).toBeGreaterThan(128 * 1024);
	const parsed = JSON.parse(out) as { ok: boolean; bots: Array<{ id: string; library: unknown[] }> };
	expect(parsed.ok).toBe(true);
	expect(parsed.bots.find((b) => b.id === "alpha")?.library.length).toBe(120);
}, 15000);

test("stale socket handle close() never unlinks a replacement live socket, and removeRuntimeRecord checks PID", () => {
	const script = join(home, "inode-check.ts");
	writeFileSync(
		script,
		`
import { existsSync } from "node:fs";
import { sendBotIpc, startBotSocketServer } from ${JSON.stringify(IPC)};
import { readRuntimeRecord, removeRuntimeRecord, writeRuntimeRecord } from ${JSON.stringify(REG)};

const waitPing = async () => {
	for (let i = 0; i < 40; i++) {
		const r = await sendBotIpc("alpha", { type: "ping" }, 200);
		if (r.ok) return r;
	}
	throw new Error("socket never became reachable");
};

const first = startBotSocketServer("alpha", () => ({ ok: true, botId: "alpha", state: "idle" }));
await waitPing();
const second = startBotSocketServer("alpha", () => ({ ok: true, botId: "alpha", state: "working" }));
await waitPing();
// Closing the superseded handle must NOT delete second's socket.
first.close();
const existsAfterFirstClose = existsSync(second.socketPath);
const ping = await sendBotIpc("alpha", { type: "ping" }, 1500);

writeRuntimeRecord({
	botId: "alpha",
	role: "bot",
	sessionId: "11111111-1111-4111-8111-111111111111",
	pid: process.pid,
	cwd: process.cwd(),
	socketPath: second.socketPath,
	state: "working",
	updatedAt: new Date().toISOString(),
});
removeRuntimeRecord("alpha", process.pid + 99999);
const keptForOtherPid = readRuntimeRecord("alpha") !== null;
removeRuntimeRecord("alpha", process.pid);
const removedForSelf = readRuntimeRecord("alpha") === null;

second.close();
const removedAfterOwnerClose = !existsSync(second.socketPath);
console.log(JSON.stringify({ existsAfterFirstClose, pingOk: ping.ok, pingState: ping.state, keptForOtherPid, removedForSelf, removedAfterOwnerClose }));
`,
	);
	const res = Bun.spawnSync(["bun", script], {
		cwd: home,
		env: { ...process.env, HOME: home, TERNBOT_DIR: tb },
		timeout: 15000,
	});
	expect(res.exitCode).toBe(0);
	expect(JSON.parse(res.stdout.toString().trim())).toEqual({
		existsAfterFirstClose: true,
		pingOk: true,
		pingState: "working",
		keptForOtherPid: true,
		removedForSelf: true,
		removedAfterOwnerClose: true,
	});
});

test("duplicate env-launched bot tab stands down and never unlinks the live owner's socket on shutdown", async () => {
	const hostBody = (afterStart: string) => `
import ext from ${JSON.stringify(EXT)};
const handlers: Record<string, (...args: unknown[]) => unknown> = {};
const stub: unknown = new Proxy(function () {}, { get: () => stub, apply: () => stub });
const pi = new Proxy(
	{ on: (e: string, f: (...args: unknown[]) => unknown) => { handlers[e] = f; } },
	{ get: (t, k) => (k in t ? t[k as keyof typeof t] : stub) },
);
ext(pi as Parameters<typeof ext>[0]);
await handlers.session_start({}, { cwd: process.cwd(), agent: { kind: "main" } });
${afterStart}
`;
	const ownerScript = join(home, "owner.ts");
	writeFileSync(ownerScript, hostBody('console.log("OWNER_READY");\nawait new Promise(() => {});'));
	const dupScript = join(home, "dup.ts");
	writeFileSync(dupScript, hostBody('await handlers.session_shutdown({});\nconsole.log("DUP_DONE");\nprocess.exit(0);'));

	const env = { ...process.env, HOME: home, TERNBOT_DIR: tb, TERNBOT_ROLE: "bot", TERNBOT_BOT_ID: "alpha" };
	const owner = Bun.spawn(["bun", ownerScript], { cwd: home, env, stdout: "pipe", stderr: "pipe" });
	try {
		const reader = owner.stdout.getReader();
		let buf = "";
		while (!buf.includes("OWNER_READY")) {
			const { value, done } = await reader.read();
			if (done) break;
			buf += new TextDecoder().decode(value);
		}
		reader.releaseLock();
		expect(existsSync(join(tb, "sock", "alpha.sock"))).toBe(true);
		const ownerRecBefore = JSON.parse(readFileSync(join(tb, "runtime", "alpha.json"), "utf8")) as { pid: number };
		expect(ownerRecBefore.pid).toBe(owner.pid);

		// Even if the runtime record was deleted (e.g. by a transient ping timeout),
		// the duplicate must still probe the socket directly and stand down.
		rmSync(join(tb, "runtime", "alpha.json"), { force: true });

		const dup = Bun.spawnSync(["bun", dupScript], { cwd: home, env, timeout: 15000 });
		expect(dup.exitCode).toBe(0);
		expect(dup.stdout.toString()).toContain("DUP_DONE");

		expect(existsSync(join(tb, "sock", "alpha.sock"))).toBe(true);
		expect(existsSync(join(tb, "runtime", "alpha.json"))).toBe(false);

		const pingCheck = Bun.spawnSync(
			[
				"bun",
				"-e",
				`import { sendBotIpc } from ${JSON.stringify(IPC)}; console.log(JSON.stringify(await sendBotIpc("alpha", { type: "ping" }, 1500)));`,
			],
			{ cwd: home, env, timeout: 10000 },
		);
		expect(JSON.parse(pingCheck.stdout.toString().trim())).toMatchObject({ ok: true, botId: "alpha" });
	} finally {
		owner.kill();
		await owner.exited;
	}
}, 20000);
