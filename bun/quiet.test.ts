import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Loads extension.ts as Primary in a child process with a stub `pi`, runs two turns
// (one silenced with stay_quiet, one normal), and prints the Hub thread it saved.
const EXT = join(import.meta.dir, "extension.ts");
const IPC = join(import.meta.dir, "ipc.ts");
const SID = "01a29743-0000-4000-8000-000000000009";
let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-quiet-"));
	const tb = join(home, "ternbot");
	mkdirSync(join(tb, "runtime"), { recursive: true });
	mkdirSync(join(tb, "sock"), { recursive: true });
	writeFileSync(
		join(tb, "bots.json"),
		JSON.stringify({ version: 1, primary: { sessionId: SID, cwd: home, ternSession: "TernBot" }, bots: {} }),
	);
	writeFileSync(join(home, "host.ts"), `
const ext = (await import(process.env.EXT)).default;
const handlers = {}, tools = {};
const stub = new Proxy(function () {}, { get: () => stub, apply: () => stub });
// Like OMP: a sent prompt starts a user message in the session.
const pi = new Proxy({ on: (e, f) => (handlers[e] ??= []).push(f), registerTool: (d) => (tools[d.name] = d), zod: stub,
	sendUserMessage: (c, o) => setTimeout(async () => { if (!o?.deliverAs) await fire("before_agent_start", { reason: "prompt", systemPrompt: "" }, ctx); await fire("message_start", { message: { role: "user", content: c } }, ctx); }, 5) }, { get: (t, k) => (k in t ? t[k] : stub) });
await ext(pi);
const fire = async (e, ev, ctx) => { for (const f of handlers[e] ?? []) await f(ev, ctx); };
const ctx = { cwd: process.cwd(), agent: { kind: "main" }, isIdle: () => true, hasPendingMessages: () => false,
	sessionManager: { getSessionId: () => process.env.SID, getSessionFile: () => undefined } };
const say = async (text) => {
	const content = [{ type: "text", text }];
	await fire("message_start", { message: { role: "assistant", content: [] } }, ctx);
	await fire("message_update", { message: { role: "assistant", content }, assistantMessageEvent: { type: "text_delta", delta: text, contentIndex: 0, partial: { role: "assistant", content } } }, ctx);
	await Bun.sleep(80);
	await fire("message_end", { message: { role: "assistant", stopReason: "stop", content } }, ctx);
};
await fire("session_start", {}, ctx);
const events = [];
const { subscribeBot, sendBotIpc } = await import(process.env.IPC);
subscribeBot("primary", (ev) => events.push(ev), () => {});
await Bun.sleep(100);
if (process.env.REACT) {
	await sendBotIpc("primary", { type: "prompt", from: "hub", clientId: "c1", text: "ok do it" });
	await fire("agent_start", {}, ctx);
	await fire("before_agent_start", { reason: "prompt", systemPrompt: "" }, ctx);
	await tools.stay_quiet.execute("q0", { reason: "a yes", react: process.env.REACT });
	await fire("agent_end", {}, ctx);
	await Bun.sleep(100);
	console.log(JSON.stringify(events.filter((e) => e.type === "reaction" && e.emoji === process.env.REACT).map((e) => e.clientId + e.emoji + e.by)));
	process.exit(0);
}
await fire("agent_start", {}, ctx);
if (process.env.QUIET === "1") await tools.stay_quiet.execute("q1", { reason: "just thanks" });
await say("You're welcome!");
await fire("agent_end", {}, ctx);
await fire("agent_start", {}, ctx);
await say("Build is green.");
await Bun.sleep(100);
console.log(JSON.stringify(events.filter((e) => e.type === "text_delta" || e.type === "reply_done").map((e) => e.delta ?? e.text)));
process.exit(0);
`);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(quiet: boolean, react = ""): { thread: string[]; pushed: string[] } {
	const tb = join(home, "ternbot");
	const res = Bun.spawnSync(["bun", join(home, "host.ts")], {
		cwd: home,
		env: { ...process.env, HOME: home, TERNBOT_DIR: tb, TERNBOT_ROLE: "primary", TERNBOT_BOT_ID: "", TERN_PANE: "",
			TERNBOT_IDLE_SLEEP_MS: "60000", EXT, IPC, SID, QUIET: quiet ? "1" : "0", REACT: react },
		timeout: 15000,
	});
	const file = join(tb, `feed-${SID}-start.json`);
	const thread = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).map((r: { text: string }) => r.text) : [];
	return { thread, pushed: JSON.parse(res.stdout.toString().trim().split("\n").at(-1) || "[]") };
}

test("stay_quiet drops that turn's reply from the Hub and the push stream; the next turn speaks again", () => {
	const out = run(true);
	expect(out.thread).toEqual(["Build is green."]);
	expect(out.pushed).toEqual(["Build is green.", "Build is green."]);
});

test("stay_quiet with an emoji reacts on the owner's message; words are not a reaction", () => {
	expect(run(true, "👍").pushed).toEqual(["c1👍harness"]);
	expect(run(true, "yes").pushed).toEqual([]);
});

test("without stay_quiet both replies reach the Hub and the push stream", () => {
	const out = run(false);
	expect(out.thread).toEqual(["You're welcome!", "Build is green."]);
	expect(out.pushed).toEqual(["You're welcome!", "You're welcome!", "Build is green.", "Build is green."]);
});
