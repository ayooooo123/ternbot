import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each test loads extension.ts as bot "pusher" in a child process with a stub `pi` and a
// scratch TERNBOT_DIR, subscribes to it over its real socket, runs a scenario against the
// hook handlers and prints what came back as JSON.

const EXT = join(import.meta.dir, "extension.ts");
const IPC = join(import.meta.dir, "ipc.ts");
const BOT_SESSION = "00000000-0000-4000-8000-000000000001";
let home: string;
let tb: string;

const PRELUDE = `
const ext = (await import(process.env.EXT)).default;
const { subscribeBot, sendBotIpc } = await import(process.env.IPC);
const { createConnection } = await import("node:net");
const handlers = {};
const commands = {};
const cards = [];
const stub = new Proxy(function () {}, { get: () => stub, apply: () => stub });
const base = {
	on: (e, f) => (handlers[e] ??= []).push(f),
	registerCommand: (name, opts) => (commands[name] = opts),
	sendMessage: (m) => cards.push(m.content),
	// Like OMP: a prompt starts a turn (before_agent_start, then its message_start); a steer only lands.
	sendUserMessage: (c, o) =>
		setTimeout(async () => {
			if (!o?.deliverAs) await fire("before_agent_start", { reason: "prompt" });
			await fire("message_start", { message: { role: "user", content: c } });
		}, 5),
	registerTool: undefined,
	zod: undefined,
};
const pi = new Proxy(base, { get: (t, k) => (k in t ? t[k] : stub) });
await ext(pi);
const ctx = {
	cwd: process.cwd(),
	agent: { kind: "main" },
	isIdle: () => true,
	hasPendingMessages: () => false,
	sessionManager: { getSessionId: () => process.env.BOT_SESSION },
};
const fire = async (name, ev = {}) => {
	for (const f of handlers[name] ?? []) await f(ev, ctx);
};
await fire("session_start");
const events = [];
let closed = 0;
const subscribe = () => subscribeBot("pusher", (ev) => events.push(ev), () => closed++);
const textBlock = (text) => ({ type: "text", text });
const update = (delta, content, contentIndex = 0) =>
	fire("message_update", { message: { role: "assistant", content }, assistantMessageEvent: { type: "text_delta", delta, contentIndex, partial: { role: "assistant", content } } });
const done = (out) => {
	console.log(JSON.stringify(out));
	process.exit(0);
};
`;

function run(scenario: string): any {
	const host = join(home, "host.ts");
	writeFileSync(host, `${PRELUDE}\n${scenario}`);
	const res = Bun.spawnSync(["bun", host], {
		cwd: home,
		env: {
			...process.env, HOME: home, TERNBOT_DIR: tb, TERNBOT_ROLE: "bot", TERNBOT_BOT_ID: "pusher",
			EXT, IPC, BOT_SESSION, TERN_PANE: "", TERNBOT_STEER_CONFIRM_MS: "200",
		},
		timeout: 15000,
	});
	const out = res.stdout.toString().trim().split("\n").at(-1) ?? "";
	if (res.exitCode !== 0) throw new Error(`host failed (${res.exitCode}): ${res.stderr.toString()}`);
	return JSON.parse(out);
}

const types = (events: Array<{ type: string }>, keep: string[]) => events.filter((e) => keep.includes(e.type)).map((e) => e.type);

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-push-"));
	tb = join(home, "tb");
	mkdirSync(join(tb, "runtime"), { recursive: true });
	mkdirSync(join(tb, "sock"), { recursive: true });
	const now = new Date().toISOString();
	const bot = (id: string, sessionId: string) => ({
		id, name: id, icon: "", color: "", preset: "custom", role: "",
		cwd: home, sessionId, ternSession: "TernBot", library: [], createdAt: now, updatedAt: now,
	});
	writeFileSync(
		join(tb, "bots.json"),
		JSON.stringify({
			version: 1,
			primary: { sessionId: "00000000-0000-4000-8000-000000000000", cwd: home, ternSession: "TernBot" },
			bots: { pusher: bot("pusher", BOT_SESSION), other: bot("other", "00000000-0000-4000-8000-000000000002") },
		}),
	);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test("directory shows the model the bot actually used, without copying its session", () => {
	const directory = run(`
		ctx.model = { id: "fixture-model" };
		await fire("agent_start");
		const { chatDirectory } = await import(${JSON.stringify(join(import.meta.dir, "snapshot.ts"))});
		done(chatDirectory({ sessions: ["TernBot"], panes: [], inspected: true }));
	`);
	expect(directory.bots.find((bot: { id: string }) => bot.id === "pusher")).toMatchObject({
		state: "working", observedModel: "fixture-model",
	});
	expect(directory).not.toHaveProperty("feed");
});

test("a subscriber first gets a state hello", () => {
	const events = run(`
		subscribe();
		await Bun.sleep(150);
		done(events);
	`);
	expect(events[0]).toMatchObject({ type: "state", hello: true, state: "idle", v: 1, botId: "pusher", sessionId: BOT_SESSION });
});

test("a prompt with a clientId is accepted, shown working, and saved once", () => {
	const out = run(`
		subscribe();
		await Bun.sleep(100);
		const req = { type: "prompt", from: "hub", clientId: "cid-1", text: "hello bot" };
		const res = await sendBotIpc("pusher", req);
		await sendBotIpc("pusher", req);
		// OMP already fired before_agent_start, then message_start, for the prompt (host stub).
		await Bun.sleep(100);
		await fire("agent_start");
		await fire("agent_end");
		await Bun.sleep(100);
		done({ res, events });
	`);
	expect(out.res.accepted).toEqual({ clientId: "cid-1", queued: false });
	const ev = out.events as Array<Record<string, unknown>>;
	const accepted = ev.findIndex((e) => e.type === "accepted");
	// Working at once; accepted (Delivered) only after the text is in the session, and only once.
	expect(ev[accepted]).toMatchObject({ clientId: "cid-1", queued: false });
	expect(ev.findIndex((e) => e.type === "working" && e.phase === "queued")).toBeLessThan(accepted);
	expect(ev.filter((e) => e.type === "accepted")).toHaveLength(1);
	expect(ev.find((e) => e.type === "working" && Array.isArray(e.seen))?.seen).toEqual(["cid-1"]);
	expect(ev.some((e) => e.type === "reaction" && e.clientId === "cid-1" && e.emoji === "✅" && e.on)).toBe(true);
	const thread = JSON.parse(readFileSync(join(tb, `feed-${BOT_SESSION}-end.json`), "utf8"));
	expect(thread.filter((x: { id: string }) => x.id === "cid-1")).toHaveLength(1);
	expect(thread[0]).toMatchObject({ side: "end", text: "hello bot" });
});

test("text streams coalesced, then the tool row, then the reply", () => {
	const ev = run(`
		subscribe();
		await Bun.sleep(100);
		await fire("agent_start");
		await fire("message_start", { message: { role: "assistant", content: [] } });
		await update("Hel", [textBlock("Hel")]);
		await update("lo", [textBlock("Hello")]);
		await update("secret", [{ type: "text", text: "secret", phase: "analysis" }]);
		await fire("tool_call", { toolCallId: "t1", toolName: "read", input: { path: "a.ts" } });
		await Bun.sleep(80);
		const content = [textBlock("Hello"), { type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } }];
		await fire("message_end", { message: { role: "assistant", content, stopReason: "toolUse" } });
		await fire("tool_result", { toolCallId: "t1", isError: false });
		await Bun.sleep(100);
		done(events);
	`) as Array<Record<string, any>>;
	expect(types(ev, ["text_delta", "tool_start", "tool_end", "reply_done"])).toEqual(["text_delta", "tool_start", "reply_done", "tool_end"]);
	const delta = ev.find((e) => e.type === "text_delta");
	expect(delta).toMatchObject({ delta: "Hello", start: true });
	expect(ev.find((e) => e.type === "tool_start")).toMatchObject({ toolCallId: "t1", name: "read", target: "a.ts" });
	expect(ev.find((e) => e.type === "reply_done")).toMatchObject({ msgId: delta.msgId, text: "Hello" });
	const seqs = ev.map((e) => e.seq);
	expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
});

test("a streamed message that ends without public text is dropped", () => {
	const ev = run(`
		subscribe();
		await Bun.sleep(100);
		await fire("agent_start");
		await fire("message_start", { message: { role: "assistant", content: [] } });
		await update("partial", [textBlock("partial")]);
		await Bun.sleep(80);
		await fire("message_end", { message: { role: "assistant", content: [textBlock("partial")], stopReason: "aborted" } });
		await fire("message_start", { message: { role: "assistant", content: [] } });
		await fire("message_end", { message: { role: "assistant", content: [], stopReason: "aborted" } });
		await Bun.sleep(100);
		done(events);
	`) as Array<Record<string, any>>;
	const replies = ev.filter((e) => e.type === "reply_done");
	expect(replies).toHaveLength(1);
	expect(replies[0]).toMatchObject({ text: "", dropped: true, msgId: ev.find((e) => e.type === "text_delta").msgId });
});

test("subscribeBot skips duplicate and older seqs and closes once", () => {
	const out = run(`
		const { createServer } = await import("node:net");
		const { socketPathFor } = await import(process.env.EXT.replace("extension.ts", "registry.ts"));
		const path = socketPathFor("fake");
		const line = (seq) => JSON.stringify({ v: 1, botId: "fake", seq, at: 0, type: "state", state: "idle" }) + "\\n";
		const server = createServer((conn) => {
			conn.once("data", () => {
				conn.write(line(1) + line(2).slice(0, 10));
				setTimeout(() => conn.end(line(2).slice(10) + line(2) + line(1) + "not json\\n" + line(3)), 30);
			});
		});
		await new Promise((r) => server.listen(path, r));
		const got = [];
		let closes = 0;
		const sub = subscribeBot("fake", (ev) => got.push(ev.seq), () => closes++);
		await Bun.sleep(200);
		sub.close();
		done({ got, closes });
	`);
	expect(out).toEqual({ got: [1, 2, 3], closes: 1 });
});

test("a subscriber that stops reading is disconnected", () => {
	const out = run(`
		const { socketPathFor } = await import(process.env.EXT.replace("extension.ts", "registry.ts"));
		const conn = createConnection(socketPathFor("pusher"));
		let ended = false;
		conn.on("close", () => (ended = true));
		conn.on("error", () => {});
		conn.write(JSON.stringify({ type: "subscribe", from: "hub" }) + "\\n");
		conn.pause();
		await Bun.sleep(100);
		const openBeforeFlood = !ended;
		await fire("agent_start");
		await fire("message_start", { message: { role: "assistant", content: [] } });
		const big = "x".repeat(64 * 1024);
		for (let i = 0; i < 12; i++) {
			await update(big, [textBlock(big)]);
			await Bun.sleep(50);
		}
		await Bun.sleep(100);
		let got = "";
		conn.setEncoding("utf8");
		conn.on("data", (c) => (got += c));
		conn.resume();
		await Bun.sleep(300);
		done({ openBeforeFlood, ended, hello: JSON.parse(got.slice(0, got.indexOf("\\n"))).hello === true });
	`);
	expect(out).toEqual({ openBeforeFlood: true, ended: true, hello: true });
});

test("a failed delivery to a live bot is reported, not turned into a wake", () => {
	const out = run(`
		const { writeFileSync } = await import("node:fs");
		const { runtimePathFor } = await import(process.env.EXT.replace("extension.ts", "registry.ts"));
		// Live record, but nothing answers on its socket.
		writeFileSync(runtimePathFor("other"), JSON.stringify({ botId: "other", role: "bot", pid: process.pid, state: "idle" }));
		await commands.bot.handler("send other hi", ctx);
		done(cards);
	`) as string[];
	const card = out.at(-1) ?? "";
	expect(card).toContain("Delivery failed");
	expect(card).not.toContain("Woke");
});
