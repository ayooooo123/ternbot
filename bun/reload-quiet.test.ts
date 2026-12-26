import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { isIdleHelperProcess } from "./extension.ts";

// Loads an installed copy of extension.ts in a child process with a stub `pi`, gives it the
// children and state a scenario names, then asks it to reload over IPC. A reload that runs hands
// off to `cli.ts relaunch`, which calls the launcher stub; one that waits never does.
let home: string;
let tb: string;

const HOST = `
const ext = (await import(process.env.EXT)).default;
const { sendBotIpc } = await import(process.env.IPC);
const load = async () => {
	const handlers = {};
	const stub = new Proxy(function () {}, { get: () => stub, apply: () => stub });
	const pi = new Proxy({ on: (e, f) => (handlers[e] = f) }, { get: (t, k) => (k in t ? t[k] : stub) });
	await ext(pi);
	return handlers;
};
const main = await load();
const ctx = { cwd: process.cwd(), agent: { kind: "main" }, isIdle: () => true, hasPendingMessages: () => false };
if (process.env.JOBS) ctx.getAsyncJobSnapshot = () => (process.env.JOBS === "null" ? null : { running: JSON.parse(process.env.JOBS), recent: [] });
if (process.env.SESSION_ID) ctx.sessionManager = { getSessionId: () => process.env.SESSION_ID };
await main.session_start({}, ctx);
const pids = [];
// "cat" with an open stdin waits forever and shows exactly argv0 in ps.
const child = (argv0) => pids.push(Bun.spawn(["bash", "-c", 'exec -a "$0" cat', argv0], { stdin: "pipe", stdout: "ignore", stderr: "ignore" }).pid);
for (const s of process.env.SCENARIO.split(",")) {
	if (s === "kernels") {
		child("python3 -u /tmp/omp-python-runner-abc/runner-1.py");
		child("/Library/Application Support/Tern/omp/versions/19.8.14 __omp_worker_js_eval_process");
		child("ssh -MNf -o ControlPath=/tmp/cm-%r host");
		child("/opt/omp/omp-capture-helper --pid 1");
	}
	if (s === "bash") child("bash -c long-job");
	if (s === "subagent") await (await load()).session_start({}, { cwd: process.cwd(), agent: { kind: "sub" } });
}
require("node:fs").writeFileSync(process.env.PIDS, pids.join("\\n"));
await Bun.sleep(300);
if (process.env.MODE === "serve") {
	console.log("READY");
	await Bun.sleep(20000);
	process.exit(3);
}
const res = await sendBotIpc("primary", { type: "reload", from: "hub" }, 4000);
console.log("RESULT " + JSON.stringify(res));
await Bun.sleep(4000);
console.log("awake");
process.exit(3);
`;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-reloadq-"));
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
	// Installed as install.sh does: the bot reads VERSION beside its extension and a reload
	// starts `$TERNBOT_DIR/cli.ts relaunch`.
	for (const f of readdirSync(import.meta.dir)) {
		if (f.endsWith(".ts") && !f.endsWith(".test.ts")) copyFileSync(join(import.meta.dir, f), join(tb, f));
	}
	writeFileSync(join(home, "tern"), "#!/bin/bash\necho '{\"sessions\":[],\"panes\":[]}'\n");
	chmodSync(join(home, "tern"), 0o755);
});

afterEach(() => {
	const pidFile = join(home, "pids");
	if (existsSync(pidFile)) {
		for (const p of readFileSync(pidFile, "utf8").split("\n").filter(Boolean)) {
			try {
				process.kill(Number(p));
			} catch {
				// already gone
			}
		}
	}
	rmSync(home, { recursive: true, force: true });
});

const env = (extra: Record<string, string> = {}) => ({
	...process.env, HOME: home, TERNBOT_DIR: tb, TERNBOT_ROLE: "primary", TERNBOT_BOT_ID: "primary",
	TERN_BIN: join(home, "tern"), EXT: join(tb, "extension.ts"), CLI: join(tb, "cli.ts"), IPC: join(tb, "ipc.ts"),
	TERN_PANE: "", PIDS: join(home, "pids"),
	TERNBOT_RELOAD_POLL_MS: "200", TERNBOT_REPLAY_DELAY_MS: "60000", ...extra,
});

/** Runs the host; returns its IPC reply and whether the launcher relaunched primary. */
async function scenario(name: string, extra: Record<string, string> = {}): Promise<{ res: { ok: boolean; deferred?: boolean; waiting?: string }; relaunched: boolean; exitCode: number | null }> {
	writeFileSync(join(home, "host.ts"), HOST);
	const res = Bun.spawnSync(["bun", join(home, "host.ts")], { cwd: home, env: env({ SCENARIO: name, ...extra }), timeout: 20000 });
	const line = res.stdout.toString().split("\n").find((l) => l.startsWith("RESULT "));
	const log = join(home, "calls.log");
	// The detached relaunch waits for the old process to end, then calls the launcher.
	// Real processes and the real clock: the relaunch is a separate detached process.
	if (res.exitCode === 0) for (let i = 0; i < 40 && !existsSync(log); i++) await Bun.sleep(250);
	return { res: JSON.parse(line!.slice(7)), relaunched: existsSync(log) && readFileSync(log, "utf8").includes("launch primary"), exitCode: res.exitCode };
}

test("idle bot whose only children are eval kernels and ssh masters reloads on its session", async () => {
	const { res, relaunched, exitCode } = await scenario("kernels");
	expect(res.ok).toBe(true);
	expect(exitCode).toBe(0);
	// Same session: the launcher starts `primary`, which resumes primary's registered session.
	expect(readFileSync(join(home, "calls.log"), "utf8").trim()).toBe("launch primary");
	expect(relaunched).toBe(true);
}, 30000);

test("a running bash child blocks the reload", async () => {
	const { res, relaunched } = await scenario("kernels,bash");
	expect(res).toMatchObject({ ok: true, deferred: true });
	expect(relaunched).toBe(false);
}, 30000);

test("a running OMP background job blocks the reload, whatever the children", async () => {
	const { res, relaunched } = await scenario("kernels", { JOBS: JSON.stringify([{ id: "bg1", type: "bash" }]) });
	expect(res).toMatchObject({ ok: true, deferred: true });
	expect(relaunched).toBe(false);
}, 30000);

test("a null job snapshot (no job manager) still lets a bash child block the reload", async () => {
	const { res, relaunched } = await scenario("kernels,bash", { JOBS: "null" });
	expect(res).toMatchObject({ ok: true, deferred: true });
	expect(relaunched).toBe(false);
}, 30000);

const writeDaemonDb = (rows: Array<{ owner: string; pid: number | null; hold: string }>) => {
	const dir = join(home, ".omp", "run", "daemon");
	mkdirSync(dir, { recursive: true });
	const db = new Database(join(dir, "daemon.db"));
	db.run("CREATE TABLE units (id TEXT PRIMARY KEY, label TEXT NOT NULL, policy TEXT NOT NULL, pid INTEGER, owner TEXT)");
	rows.forEach((r, i) => db.run("INSERT INTO units VALUES (?, ?, ?, ?, ?)", [`u${i}`, `svc${i}`, JSON.stringify({ hold: r.hold }), r.pid, r.owner]));
	db.close();
};

test("a running service this session leases blocks the reload; others' and stopped ones do not", async () => {
	writeDaemonDb([
		{ owner: "sess-1", pid: 4242, hold: "leases" },
		{ owner: "sess-2", pid: 4243, hold: "leases" },
		{ owner: "sess-1", pid: null, hold: "leases" },
	]);
	const { res, relaunched } = await scenario("none", { SESSION_ID: "sess-1" });
	expect(res).toMatchObject({ ok: true, deferred: true, waiting: "service svc0 is running" });
	expect(relaunched).toBe(false);
}, 30000);

test("another session's service does not block the reload", async () => {
	writeDaemonDb([{ owner: "sess-2", pid: 4243, hold: "leases" }]);
	const { res, relaunched } = await scenario("none", { SESSION_ID: "sess-1" });
	expect(res.ok).toBe(true);
	expect(relaunched).toBe(true);
}, 30000);

test("an unreadable service list defers the reload and says why", async () => {
	mkdirSync(join(home, ".omp", "run", "daemon"), { recursive: true });
	writeFileSync(join(home, ".omp", "run", "daemon", "daemon.db"), "not a database");
	const { res, relaunched } = await scenario("none", { SESSION_ID: "sess-1" });
	expect(res).toMatchObject({ ok: true, deferred: true });
	expect(res.waiting).toContain("could not read OMP's service list");
	expect(relaunched).toBe(false);
}, 30000);

test("cli reload of a live idle bot with a bash job and a subagent leaves it running", async () => {
	const reg = JSON.parse(readFileSync(join(tb, "bots.json"), "utf8"));
	reg.bots.alpha = { id: "alpha", name: "Alpha", sessionId: "11111111-1111-4111-8111-111111111111", cwd: home };
	writeFileSync(join(tb, "bots.json"), JSON.stringify(reg));
	writeFileSync(join(home, "host.ts"), HOST);
	const host = Bun.spawn(["bun", join(home, "host.ts")], {
		cwd: home,
		env: env({ SCENARIO: "bash,subagent", MODE: "serve", TERNBOT_ROLE: "bot", TERNBOT_BOT_ID: "alpha" }),
		stdout: "pipe",
		stderr: "ignore",
	});
	try {
		const reader = host.stdout.getReader();
		for (let out = ""; !out.includes("READY"); ) out += new TextDecoder().decode((await reader.read()).value);
		const res = Bun.spawnSync(["bun", join(tb, "cli.ts"), "reload", "alpha"], { cwd: home, env: env({ TERNBOT_BOT_ID: "" }) });
		expect(JSON.parse(res.stdout.toString())).toEqual({ ok: true, reloaded: [], deferred: ["alpha"], skipped: [] });
		// Real processes: give a wrong sleep or relaunch time to happen.
		await Bun.sleep(1500);
		expect(host.exitCode).toBeNull();
		expect(existsSync(join(home, "calls.log"))).toBe(false);
	} finally {
		host.kill();
	}
}, 30000);

test("a live subagent blocks the reload", async () => {
	const { res, relaunched } = await scenario("subagent");
	expect(res).toMatchObject({ ok: true, deferred: true });
	expect(relaunched).toBe(false);
}, 30000);

test("a held inbox message blocks the reload", async () => {
	mkdirSync(join(tb, "inbox"), { recursive: true });
	writeFileSync(
		join(tb, "inbox", "primary.json"),
		JSON.stringify([{ id: "m1", from: "hub", text: "hi", attribution: "user", match: "hi", at: new Date().toISOString() }]),
	);
	const { res, relaunched } = await scenario("none");
	expect(res).toMatchObject({ ok: true, deferred: true });
	expect(relaunched).toBe(false);
}, 30000);

test("idle helper classification", () => {
	for (const idle of [
		"ssh: /tmp/cm-host [mux]",
		"/usr/bin/ssh -N -o ControlMaster=auto -o ControlPersist=600 host",
		"ssh -MNf -o ControlPath=/tmp/cm-%r host",
		"ssh -M -N -p 2222 host",
		"python3 -u /tmp/omp-python-runner-x/runner-1.py",
		"/opt/omp __omp_worker_js_eval_process",
		"/opt/omp/omp-agent-cursor",
		"/Library/Application Support/Tern/omp/versions/19.8.14 __omp_worker_js_eval_process",
		"/usr/bin/python3 -u /var/tmp/my dir/omp-python-runner-x/runner-1.py",
	]) {
		expect(isIdleHelperProcess(idle)).toBe(true);
	}
	for (const work of [
		"ssh host 'cmake -DCMAKE_BUILD_TYPE=Release .. && make'",
		"ssh -oBatchMode=yes host ./long-build.sh",
		"ssh host git log -M",
		"ssh host du -BM /x",
		"ssh -o ControlMaster=auto host ./long-build.sh",
		"ssh -M host ./long-build.sh",
		"ssh -MN host ./long-build.sh",
		"ssh host uptime",
		"bun run server.ts",
		"python3 /work/runner.py --omp-python-runner-x/runner-1.py-like",
	]) {
		expect(isIdleHelperProcess(work)).toBe(false);
	}
});

test("reload with a bot id targets only that bot; versions shows loaded vs installed", () => {
	// Beside the loaded extension, as install.sh writes it.
	writeFileSync(join(tb, "VERSION"), "abc123\n");
	const reg = JSON.parse(readFileSync(join(tb, "bots.json"), "utf8"));
	reg.bots.alpha = { id: "alpha", name: "Alpha", sessionId: "11111111-1111-4111-8111-111111111111", cwd: home };
	writeFileSync(join(tb, "bots.json"), JSON.stringify(reg));
	const host = `
const ext = (await import(process.env.EXT)).default;
const handlers = {};
const stub = new Proxy(function () {}, { get: () => stub, apply: () => stub });
const pi = new Proxy({ on: (e, f) => (handlers[e] = f) }, { get: (t, k) => (k in t ? t[k] : stub) });
await ext(pi);
await handlers.session_start({}, { cwd: process.cwd(), agent: { kind: "main" }, isIdle: () => true, hasPendingMessages: () => false });
const cli = async (...a) => {
	const p = Bun.spawn(["bun", process.env.CLI, ...a], { stdout: "pipe", stderr: "ignore", env: { ...process.env, TERNBOT_BOT_ID: "" } });
	const out = await new Response(p.stdout).text();
	await p.exited;
	return out.trim();
};
console.log("ALPHA " + (await cli("reload", "alpha")));
console.log("VERSIONS " + (await cli("versions")));
console.log("UNKNOWN " + (await cli("reload", "nobody")));
const { sendBotIpc } = await import(process.env.IPC);
console.log("PING " + JSON.stringify(await sendBotIpc("primary", { type: "ping" }, 4000)));
console.log("SNAPSHOT " + (await cli("snapshot")));
// Last: it restarts primary once this command ends.
console.log("PRIMARY " + (await cli("reload", "primary")));
process.exit(3);
`;
	writeFileSync(join(home, "host.ts"), host);
	const res = Bun.spawnSync(["bun", join(home, "host.ts")], { cwd: home, env: env(), timeout: 20000 });
	const lines = res.stdout.toString().split("\n");
	const get = (k: string) => JSON.parse(lines.find((l) => l.startsWith(`${k} `))!.slice(k.length + 1));
	// Primary is live and quiet, yet `reload alpha` leaves it alone.
	expect(get("ALPHA")).toEqual({ ok: true, reloaded: [], deferred: [], skipped: [] });
	expect(get("VERSIONS")).toEqual({ ok: true, installed: "abc123", bots: { primary: { version: "abc123", current: true } } });
	expect(get("UNKNOWN")).toMatchObject({ ok: false });
	expect(get("PING")).toMatchObject({ ok: true, botId: "primary", version: "abc123" });
	const snap = get("SNAPSHOT");
	expect(snap.installedVersion).toBe("abc123");
	expect(snap.primary.version).toBe("abc123");
	// `primary` is allowed as an id and reaches only primary.
	expect(get("PRIMARY")).toEqual({ ok: true, reloaded: [], deferred: ["primary"], skipped: [] });
}, 30000);
