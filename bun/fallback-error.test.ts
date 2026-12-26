import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EXT = join(import.meta.dir, "extension.ts");
const IPC = join(import.meta.dir, "ipc.ts");
const SID = "00000000-0000-4000-8000-000000000019";
const QUOTA_ERR = "Monthly usage allowance reached for this provider.";

let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-fallback-"));
	const tb = join(home, "ternbot");
	mkdirSync(join(tb, "runtime"), { recursive: true });
	mkdirSync(join(tb, "sock"), { recursive: true });
	writeFileSync(
		join(tb, "bots.json"),
		JSON.stringify({ version: 1, primary: { sessionId: SID, cwd: home, ternSession: "TernBot" }, bots: {} }),
	);
	writeFileSync(
		join(home, "host.ts"),
		`
// Runtime-selected paths let the isolated temp host script load the repo's extension and IPC modules.
const ext = (await import(process.env.EXT)).default;
const { subscribeBot, sendBotIpc } = await import(process.env.IPC);
const handlers = {}, tools = {};
const stub = new Proxy(function () {}, { get: () => stub, apply: () => stub });
const fire = async (e, ev, ctx) => { for (const f of handlers[e] ?? []) await f(ev, ctx); };
const pi = new Proxy({
	on: (e, f) => (handlers[e] ??= []).push(f),
	registerTool: (d) => (tools[d.name] = d),
	zod: stub,
	sendUserMessage: (c, o) => queueMicrotask(async () => {
		if (!o?.deliverAs) await fire("before_agent_start", { reason: "prompt", systemPrompt: "" }, ctx);
		await fire("message_start", { message: { role: "user", content: c } }, ctx);
	}),
}, { get: (t, k) => (k in t ? t[k] : stub) });
await ext(pi);
const ctx = {
	cwd: process.cwd(),
	agent: { kind: "main" },
	isIdle: () => true,
	hasPendingMessages: () => false,
	sessionManager: { getSessionId: () => process.env.SID, getSessionFile: () => undefined },
};
await fire("session_start", {}, ctx);
const events = [];
const waiters = [];
const waitFor = (pred) => {
	if (events.some(pred)) return Promise.resolve();
	const { promise, resolve } = Promise.withResolvers();
	waiters.push({ pred, resolve });
	return promise;
};
subscribeBot("primary", (ev) => {
	events.push(ev);
	for (let i = waiters.length - 1; i >= 0; i--) {
		if (waiters[i].pred(ev)) waiters.splice(i, 1)[0].resolve();
	}
}, () => {});
await waitFor((e) => e.type === "state" && e.hello === true);

await sendBotIpc("primary", { type: "prompt", from: "hub", clientId: "c1", text: "hello" });
await waitFor((e) => e.type === "accepted" && e.clientId === "c1");
await fire("agent_start", {}, ctx);
await fire("message_start", { message: { role: "assistant", content: [] } }, ctx);
await fire("message_end", {
	message: {
		role: "assistant",
		provider: "provider-a",
		model: "model-a",
		stopReason: "error",
		errorMessage: process.env.ERR,
		content: [],
	},
}, ctx);

if (process.env.MODE === "recovered") {
	await fire("auto_retry_start", { attempt: 1, maxAttempts: 10, delayMs: 0, errorMessage: process.env.ERR }, ctx);
	await fire("agent_end", { willContinue: true, messages: [] }, ctx);
	await waitFor((e) => e.type === "state" && e.activity === "switching model / retrying");
	const midReactions = events.filter((e) => e.type === "reaction" && e.on).map((e) => e.emoji);
	const midStates = events.filter((e) => e.type === "state").map((e) => e.state);
	await fire("agent_start", {}, ctx);
	const content = [{ type: "text", text: "Fallback reply succeeded." }];
	await fire("message_start", { message: { role: "assistant", content: [] } }, ctx);
	await fire("message_end", { message: { role: "assistant", provider: "provider-b", model: "model-b", stopReason: "stop", content } }, ctx);
	await fire("auto_retry_end", { success: true, attempt: 1 }, ctx);
	await fire("agent_end", { messages: [] }, ctx);
	await waitFor((e) => e.type === "reaction" && e.on && e.emoji === "✅");
	console.log(JSON.stringify({
		midReactions,
		midStates,
		finalState: events.filter((e) => e.type === "state").at(-1).state,
		replies: events.filter((e) => e.type === "reply_done").map((e) => e.text),
		finalReactions: events.filter((e) => e.type === "reaction" && e.on).map((e) => e.emoji),
	}));
} else {
	if (process.env.MODE === "exhausted") await fire("auto_retry_end", { success: false, attempt: 1, finalError: process.env.ERR }, ctx);
	await fire("agent_end", { messages: [] }, ctx);
	await waitFor((e) => e.type === "reaction" && e.on && e.emoji === "⚠️");
	console.log(JSON.stringify({
		finalState: events.filter((e) => e.type === "state").at(-1).state,
		replies: events.filter((e) => e.type === "reply_done").map((e) => e.text),
		finalReactions: events.filter((e) => e.type === "reaction" && e.on).map((e) => e.emoji),
	}));
}
process.exit(0);
`,
	);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(mode: "recovered" | "exhausted" | "no-retry") {
	const tb = join(home, "ternbot");
	const res = Bun.spawnSync(["bun", join(home, "host.ts")], {
		cwd: home,
		env: {
			...process.env,
			HOME: home,
			TERNBOT_DIR: tb,
			TERNBOT_ROLE: "primary",
			TERNBOT_BOT_ID: "",
			TERN_PANE: "",
			TERNBOT_IDLE_SLEEP_MS: "60000",
			EXT,
			IPC,
			SID,
			MODE: mode,
			ERR: QUOTA_ERR,
		},
		timeout: 15000,
	});
	const file = join(tb, `feed-${SID}-start.json`);
	const thread = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).map((r: { text: string }) => r.text) : [];
	const log = join(tb, "model-errors.jsonl");
	const logged = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
	return {
		exitCode: res.exitCode,
		stderr: res.stderr.toString(),
		thread,
		logged,
		out: JSON.parse(res.stdout.toString().trim().split("\n").at(-1) || "{}"),
	};
}

test("willContinue fallback recovery stays working without premature ✅ or error bubble, then replies cleanly", () => {
	const res = run("recovered");
	expect(res.exitCode).toBe(0);
	expect(res.out.midReactions).not.toContain("✅");
	expect(res.out.midReactions).not.toContain("⚠️");
	expect(res.out.midStates.at(-1)).toBe("working");
	expect(res.out.replies).toEqual(["Fallback reply succeeded."]);
	expect(res.thread).toEqual(["Fallback reply succeeded."]);
	expect(res.out.finalReactions).toContain("✅");
	expect(res.out.finalReactions).not.toContain("⚠️");
	expect(res.out.finalState).toBe("idle");
	expect(res.logged).toEqual([]);
});

test.each(["exhausted", "no-retry"] as const)("a terminal model error (%s) posts nothing, is logged, and marks ⚠️ not ✅", (mode) => {
	const res = run(mode);
	expect(res.exitCode).toBe(0);
	expect(res.out.replies).toEqual([]);
	expect(res.thread).toEqual([]);
	expect(res.logged).toEqual([
		{ at: expect.any(String), botId: "primary", model: "provider-a/model-a", error: QUOTA_ERR },
	]);
	expect(res.out.finalReactions).toContain("⚠️");
	expect(res.out.finalReactions).not.toContain("✅");
	expect(res.out.finalState).toBe("idle");
});
