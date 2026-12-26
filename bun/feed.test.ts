import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The Hub shows a live bot's replies from the session file of its pane. Compaction moves a
// running bot to a new file that continues the old one, while Tern still reports the file the
// pane started with. Each test runs cli.ts against a scratch HOME with a fake `tern`.

const CLI = join(import.meta.dir, "cli.ts");
const EXT = join(import.meta.dir, "extension.ts");
const STARTED = "01a29743-0000-4000-8000-000000000001";
const LIVE = "01a29a89-0000-4000-8000-000000000002";
const OTHER = "00000000-0000-4000-8000-000000000000";
let home: string;
let tb: string;
let dir: string;

const fileOf = (id: string) => join(dir, `2026-12-21T00-00-00-000Z_${id}.jsonl`);

function session(id: string, header: Record<string, unknown>, reply?: string): void {
	const lines = [JSON.stringify({ type: "session", id, version: 3, ...header })];
	if (reply) {
		lines.push(JSON.stringify({
			type: "message", id: `m-${id.slice(0, 8)}`, timestamp: new Date().toISOString(),
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] },
		}));
	}
	writeFileSync(fileOf(id), lines.join("\n") + "\n");
}

function register(primarySession: string): void {
	writeFileSync(join(tb, "bots.json"), JSON.stringify({
		version: 1,
		primary: { sessionId: primarySession, cwd: home, ternSession: "TernBot" },
		bots: {},
	}));
}

function runtime(over: Record<string, unknown> = {}): void {
	writeFileSync(join(tb, "runtime", "primary.json"), JSON.stringify({
		botId: "primary", role: "primary", sessionId: LIVE, pid: process.pid, ternPane: "42", cwd: home,
		socketPath: join(tb, "sock", "primary.sock"), recordsReplies: true, state: "idle", updatedAt: new Date().toISOString(),
		...over,
	}));
}

function panes(file?: string): void {
	writeFileSync(join(home, "panes.json"), JSON.stringify({
		sessions: [],
		panes: file ? [{ pane: 42, exited: null, hibernated: false, omp_session_file: file }] : [],
	}));
}

function cli(...args: string[]): Record<string, any> {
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
	mkdirSync(join(tb, "sock"), { recursive: true });
	mkdirSync(dir, { recursive: true });
	register(OTHER);
	runtime();
	panes(fileOf(STARTED));
	writeFileSync(join(home, "tern"), `#!/bin/bash\ncase "$1" in inspect) cat "${home}/panes.json" ;; focus) echo '{"block":'"$2"'}' ;; esac\n`);
	chmodSync(join(home, "tern"), 0o755);
	session(STARTED, {}, "reply before compaction");
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test("snapshot shows replies from the file that continues the pane's session after compaction", () => {
	session(LIVE, { continuationOf: STARTED }, "reply after compaction");
	expect(feedTexts()).toContain("reply after compaction");
});

test("a long reply reaches the Hub whole, matching what streamed", () => {
	const long = `${"word ".repeat(1200)}end of reply`;
	session(LIVE, { continuationOf: STARTED }, long);
	expect(feedTexts()).toContain(long);
});

test("snapshot ignores a runtime session file that does not continue the pane's session", () => {
	session(LIVE, { continuationOf: "01a20000-0000-4000-8000-000000000009" }, "reply from another chain");
	expect(feedTexts()).not.toContain("reply from another chain");
});

test("open-chat focuses the pane of a live bot after compaction", () => {
	session(LIVE, { continuationOf: STARTED });
	expect(cli("open-chat", "primary", "42")).toMatchObject({ ok: true, ternPane: "42" });
});

test("a reply after compaction of the registered session stays in the Hub after the bot stops", () => {
	register(STARTED);
	session(LIVE, { continuationOf: STARTED }, "reply after compaction");
	expect(feedTexts()).toContain("reply after compaction");
	rmSync(join(tb, "runtime", "primary.json"));
	panes();
	expect(feedTexts()).toContain("reply after compaction");
});

test("snapshot does not repeat a reply the harness already wrote to the registered thread", () => {
	register(STARTED);
	runtime({ threadSessionId: STARTED });
	session(LIVE, { continuationOf: STARTED }, "reply after compaction");
	writeFileSync(join(tb, `feed-${STARTED}-start.json`), JSON.stringify([{
		id: "hook0001", botId: "primary", author: "Primary", icon: "", side: "start",
		text: "reply after compaction", ternSession: "TernBot", createdAt: new Date().toISOString(),
	}]));
	expect(feedTexts().filter((t) => t === "reply after compaction")).toHaveLength(1);
});

test("a restored tab on a continued session counts as the open chat, not a sleeping bot", () => {
	register(STARTED);
	rmSync(join(tb, "runtime", "primary.json"));
	session(LIVE, { continuationOf: STARTED });
	panes(fileOf(LIVE));
	expect(cli("snapshot", "primary").primary).toMatchObject({ state: "native", ternPane: "42" });
});

test("a restored tab counts as the open chat after more than 16 compactions", () => {
	register(STARTED);
	rmSync(join(tb, "runtime", "primary.json"));
	let prev = STARTED;
	for (let i = 0; i < 20; i++) {
		const id = `01a2a000-0000-4000-8000-${String(i).padStart(12, "0")}`;
		session(id, { continuationOf: prev });
		prev = id;
	}
	panes(fileOf(prev));
	expect(cli("snapshot", "primary").primary).toMatchObject({ state: "native", ternPane: "42" });
});

// --- Thinking and tool calls -------------------------------------------------------------

let seq = 0;
const at = () => new Date(Date.UTC(2026, 11, 21, 12, 0, seq++)).toISOString();
const assistant = (...content: unknown[]) =>
	({ type: "message", id: `a${seq}`, timestamp: at(), message: { role: "assistant", stopReason: "stop", content } });
const call = (id: string, name: string, args: Record<string, unknown>) => ({ type: "toolCall", id, name, arguments: args });
const result = (id: string, isError: boolean, text: string) =>
	({ type: "message", id: `r${seq}`, timestamp: at(), message: { role: "toolResult", toolCallId: id, toolName: "x", isError, content: [{ type: "text", text }] } });

function sessionLines(id: string, entries: unknown[]): void {
	writeFileSync(fileOf(id), [{ type: "session", id, version: 3 }, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n");
}

// The pane's own file, read directly: the registered session is another one.
function liveFile(entries: unknown[], state = "idle"): Record<string, any> {
	runtime({ sessionId: STARTED, state });
	sessionLines(STARTED, entries);
	return cli("snapshot", "primary");
}

test("a reply carries the thinking and the tool calls of its run, paired with their results", () => {
	const snap = liveFile([
		assistant({ type: "thinking", thinking: "Check the config first." }, call("c1", "read", { path: "src/app.ts", i: "Reading config" })),
		result("c1", false, "file body"),
		assistant(call("c2", "bash", { command: "bun test", i: "Running tests" })),
		result("c2", true, "\nerror: 2 tests failed\nmore output"),
		assistant({ type: "text", text: "Tests fail in app." }, call("c3", "edit", { path: "src/app.ts" })),
	]);
	const reply = snap.feed.find((r: any) => r.text === "Tests fail in app.");
	expect(reply.trace).toEqual({
		thinking: "Check the config first.",
		tools: [
			{ id: "c1", name: "read", target: "src/app.ts", intent: "Reading config", status: "done" },
			{ id: "c2", name: "bash", target: "bun test", intent: "Running tests", status: "error", hint: "error: 2 tests failed" },
		],
	});
	// The call after the reply text belongs to the next run, and an idle bot shows no live work.
	expect(snap.live).toBeUndefined();
});

test("a working bot shows its steps since the last reply, with unfinished calls running", () => {
	const snap = liveFile([
		assistant({ type: "text", text: "On it." }),
		assistant({ type: "thinking", thinking: "Search first." }, call("c1", "grep", { pattern: "TODO" })),
		result("c1", false, "hits"),
		assistant(call("c2", "bash", { command: "make" })),
	], "working");
	expect(snap.live).toEqual({
		botId: "primary",
		trace: {
			thinking: "Search first.",
			tools: [
				{ id: "c1", name: "grep", target: "TODO", status: "done" },
				{ id: "c2", name: "bash", target: "make", status: "running" },
			],
		},
	});
});

test("traces stay small: thinking, tool rows and huge results are capped", () => {
	const calls = Array.from({ length: 30 }, (_, i) => call(`c${i}`, "bash", { command: `echo ${"x".repeat(5000)}` }));
	const snap = liveFile([
		assistant({ type: "thinking", thinking: "t".repeat(50_000) }, ...calls),
		result("c29", true, "y".repeat(500_000)),
		assistant({ type: "text", text: "Done." }),
	]);
	const trace = snap.feed.find((r: any) => r.text === "Done.").trace;
	expect(trace.thinking.length).toBeLessThanOrEqual(1200);
	expect(trace.tools).toHaveLength(16);
	expect(trace.more).toBe(14);
	expect(trace.tools.at(-1)).toMatchObject({ id: "c29", status: "error" });
	expect(trace.tools.at(-1).hint.length).toBeLessThanOrEqual(160);
	expect(JSON.stringify(trace).length).toBeLessThan(6000);
});

test("saved replies without a trace still load, and gain the live file's trace by text", () => {
	register(STARTED);
	runtime({ sessionId: STARTED, threadSessionId: STARTED });
	sessionLines(STARTED, [assistant(call("c1", "read", { path: "a.md" })), result("c1", false, "ok"), assistant({ type: "text", text: "Read it." })]);
	writeFileSync(join(tb, `feed-${STARTED}-start.json`), JSON.stringify([
		{ id: "old00001", botId: "primary", author: "Primary", icon: "", side: "start", text: "Older reply.", ternSession: "TernBot", createdAt: "2026-12-20T00:00:00.000Z" },
		{ id: "hook0001", botId: "primary", author: "Primary", icon: "", side: "start", text: "Read it.", ternSession: "TernBot", createdAt: at() },
	]));
	const feed = cli("snapshot", "primary").feed;
	expect(feed.find((r: any) => r.text === "Older reply.").trace).toBeUndefined();
	expect(feed.find((r: any) => r.text === "Read it.").trace.tools).toEqual([{ id: "c1", name: "read", target: "a.md", status: "done" }]);
});

test("the harness saves a reply's trace and publishes live steps while working", () => {
	register(STARTED);
	const host = join(home, "host.ts");
	writeFileSync(host, `
const ext = (await import(process.env.EXT)).default;
const handlers = {};
const stub = new Proxy(function () {}, { get: () => stub, apply: () => stub });
const pi = new Proxy({ on: (e, f) => (handlers[e] ??= []).push(f) }, { get: (t, k) => (k in t ? t[k] : stub) });
await ext(pi);
const fire = async (e, ev, ctx) => { for (const f of handlers[e] ?? []) await f(ev, ctx); };
const ctx = {
	cwd: process.cwd(), agent: { kind: "main" }, isIdle: () => true, hasPendingMessages: () => false,
	sessionManager: { getSessionId: () => process.env.SID, getSessionFile: () => process.env.SFILE },
};
await fire("session_start", {}, ctx);
await fire("agent_start", {}, ctx);
await fire("message_end", { message: { role: "assistant", content: [{ type: "thinking", thinking: "Plan." }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }] } }, ctx);
await fire("tool_call", { toolCallId: "c1", toolName: "bash", input: { command: "ls" } }, ctx);
const fs = await import("node:fs");
console.log(fs.readFileSync(process.env.RT, "utf8"));
await fire("tool_result", { toolCallId: "c1", toolName: "bash", isError: false, content: [] }, ctx);
await fire("message_end", { message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Listed." }] } }, ctx);
process.exit(0);
`);
	const out = Bun.spawnSync(["bun", host], {
		cwd: home,
		env: {
			...process.env, HOME: home, TERNBOT_DIR: tb, TERNBOT_ROLE: "primary", TERNBOT_BOT_ID: "", TERN_PANE: "",
			TERNBOT_IDLE_SLEEP_MS: "60000", EXT, SID: STARTED, SFILE: fileOf(STARTED), RT: join(tb, "runtime", "primary.json"),
		},
		timeout: 15000,
	});
	const rt = JSON.parse(out.stdout.toString());
	expect(rt.trace).toEqual({ thinking: "Plan.", tools: [{ id: "c1", name: "bash", target: "ls", status: "running" }] });
	const thread = JSON.parse(readFileSync(join(tb, `feed-${STARTED}-start.json`), "utf8"));
	expect(thread.at(-1)).toMatchObject({
		text: "Listed.",
		trace: { thinking: "Plan.", tools: [{ id: "c1", name: "bash", target: "ls", status: "done" }] },
	});
});

test("the harness writes a reply after compaction to the registered session's thread", () => {
	register(STARTED);
	session(LIVE, { continuationOf: STARTED });
	const host = join(home, "host.ts");
	writeFileSync(host, `
const ext = (await import(process.env.EXT)).default;
const handlers = {};
const stub = new Proxy(function () {}, { get: () => stub, apply: () => stub });
const pi = new Proxy({ on: (e, f) => (handlers[e] ??= f) }, { get: (t, k) => (k in t ? t[k] : stub) });
await ext(pi);
const ctx = {
	cwd: process.cwd(), agent: { kind: "main" }, isIdle: () => true, hasPendingMessages: () => false,
	sessionManager: { getSessionId: () => process.env.LIVE, getSessionFile: () => process.env.LIVE_FILE },
};
await handlers.session_start({}, ctx);
handlers.message_end({ message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "reply after compaction" }] } }, ctx);
process.exit(0);
`);
	Bun.spawnSync(["bun", host], {
		cwd: home,
		env: {
			...process.env, HOME: home, TERNBOT_DIR: tb, TERNBOT_ROLE: "primary", TERNBOT_BOT_ID: "", TERN_PANE: "",
			TERNBOT_IDLE_SLEEP_MS: "60000", EXT, LIVE, LIVE_FILE: fileOf(LIVE),
		},
		timeout: 15000,
	});
	const thread = JSON.parse(readFileSync(join(tb, `feed-${STARTED}-start.json`), "utf8")) as Array<{ text: string }>;
	expect(thread.map((r) => r.text)).toEqual(["reply after compaction"]);
});
