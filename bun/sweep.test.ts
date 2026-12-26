import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Loads extension.ts as Primary in a child process with a stub `pi`, sends one Hub
// prompt, and prints: what the bot was given, the persona tail it built, the sweep
// log it wrote, and the Hub thread it saved.
const EXT = join(import.meta.dir, "extension.ts");
const IPC = join(import.meta.dir, "ipc.ts");
const SID = "01a29743-0000-4000-8000-00000000000a";
let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-sweep-"));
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
const ext = (await import(process.env.EXT)).default;
const handlers = {}, tools = {};
const stub = new Proxy(function () {}, { get: () => stub, apply: () => stub });
const sent = [];
const pi = new Proxy({ on: (e, f) => (handlers[e] ??= []).push(f), registerTool: (d) => (tools[d.name] = d), zod: stub, sendUserMessage: (c, o) => { sent.push(c); setTimeout(async () => { if (!o?.deliverAs) startSys.push(await built()); await fire("message_start", { message: { role: "user", content: c } }, ctx); }, 5); } }, { get: (t, k) => (k in t ? t[k] : stub) });
await ext(pi);
const fire = async (e, ev, ctx) => { for (const f of handlers[e] ?? []) await f(ev, ctx); };
// The system prompt a turn starts with, from the same before_agent_start OMP fires.
const startSys = [];
const built = async () => (await Promise.all((handlers.before_agent_start ?? []).map((f) => f({ reason: "prompt", systemPrompt: "" }, ctx)))).map((r) => r && r.systemPrompt ? r.systemPrompt.join("\\n") : "").join("\\n");
const ctx = { cwd: process.cwd(), agent: { kind: "main" }, isIdle: () => true, hasPendingMessages: () => false,
	sessionManager: { getSessionId: () => process.env.SID, getSessionFile: () => undefined } };
await fire("session_start", {}, ctx);
const { subscribeBot, sendBotIpc } = await import(process.env.IPC);
const pushed = [];
subscribeBot("primary", (ev) => pushed.push(ev), () => {});
await Bun.sleep(100);
await sendBotIpc("primary", { type: "prompt", from: "hub", clientId: "c1", text: process.env.TEXT });
await fire("agent_start", {}, ctx);
await Bun.sleep(50);
const sys = startSys[0] ?? "";
	if (process.env.LOG === "1") {
		await tools.sweep_log.execute("s1", { action: "invalidate", summary: "Replaced 1 old note about build host order", key: "build.host.order", old_id: "mem-old-001", replacement_id: "mem-new-002", old_preview: "host-a first" });
		await tools.sweep_log.execute("s2", { action: "propose-rule", summary: "1 rule change proposed" });
	}
	if (process.env.DRAFT === "1") {
		await tools.draft_for_approval.execute("d1", { action: "email to Sam", draft: "Hi Sam, Friday works." }, undefined, undefined, ctx);
		await tools.draft_for_approval.execute("d2", { action: "release", draft: "Ship", command: "gh release create v2" }, undefined, undefined, ctx);
	}
	await fire("agent_end", {}, ctx);
	await Bun.sleep(100);
	if (process.env.SECOND) {
		await sendBotIpc("primary", { type: "prompt", from: "hub", clientId: "c2", text: process.env.SECOND });
		await fire("agent_start", {}, ctx);
		await fire("before_agent_start", { reason: "prompt", systemPrompt: "" }, ctx);
		await tools.sweep_log.execute("s3", { action: "insight", summary: "Second turn action" });
		await fire("agent_end", {}, ctx);
		await Bun.sleep(100);
	}
	console.log(JSON.stringify({ sent, sys, pushed: pushed.filter((e) => e.type === "reply_done").map((e) => e.text) }));
process.exit(0);
`,
	);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(text: string, log = false, second = ""): { sent: string[]; sys: string; sweeps: any[]; thread: string[]; pushed: string[] } {
	const tb = join(home, "ternbot");
	const res = Bun.spawnSync(["bun", join(home, "host.ts")], {
		cwd: home,
		env: {
			...process.env,
			HOME: home,
			TERNBOT_DIR: tb,
			TERNBOT_ROLE: "primary",
			TERNBOT_BOT_ID: "",
			TERNBOT_IDLE_SLEEP_MS: "60000",
			TERNBOT_STEER_CONFIRM_MS: "200",
			EXT,
			IPC,
			SID,
			TEXT: text,
			SECOND: second,
			LOG: log ? "1" : "0",
			DRAFT: process.env.TB_TEST_DRAFT ?? "0",
		},
		timeout: 15000,
	});
	const last = res.stdout.toString().trim().split("\n").at(-1) || "{}";
	const out = JSON.parse(last);
	const sweepsPath = join(tb, "sweeps.jsonl");
	const file = join(tb, `feed-${SID}-start.json`);
	return {
		...out,
		sweeps: existsSync(sweepsPath) ? readFileSync(sweepsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [],
		thread: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).map((r: { text: string }) => r.text) : [],
	};
}

test("/correct turns the owner's message into the sweep prompt and nudges the persona tail", () => {
	const out = run("/correct The build host order is host-b first");
	expect(out.sent.join("\n")).toContain("[Owner correction] The build host order is host-b first");
	expect(out.sent.join("\n")).toContain("memory_edit invalidate <id> --replacement_id <new-id>");
	expect(out.sent.join("\n")).not.toContain("/correct");
	expect(out.sys).toContain("[TernBot Correction]");
});

test("a correction phrase nudges the tail without rewriting the message; a plain message does not", () => {
	const phrase = run("The relay host is down, we dropped it");
	expect(phrase.sys).toContain("[TernBot Correction]");
	expect(phrase.sent.join("\n")).not.toContain("[Owner correction]");
	const plain = run("what is the build host order?");
	expect(plain.sys).not.toContain("[TernBot Correction]");
	expect(plain.sys).toContain("[TernBot Primary Thread]");
});

test("sweep_log writes sweeps.jsonl and posts one 🧹 receipt row for the run", () => {
	const out = run("ok", true);
	expect(out.sweeps).toHaveLength(2);
	expect(out.sweeps[0]).toMatchObject({
		trigger: "tool",
		action: "invalidate",
		key: "build.host.order",
		id: "mem-old-001",
		replacement_id: "mem-new-002",
		old_preview: "host-a first",
	});
	expect(out.sweeps[0].ts).toMatch(/^\d{4}-\d\d-\d\dT/);
	const receipts = out.thread.filter((t) => t.startsWith("🧹 "));
	expect(receipts).toEqual(["🧹 Replaced 1 old note about build host order · 1 rule change proposed"]);
	expect(out.pushed).toContain("🧹 Replaced 1 old note about build host order · 1 rule change proposed");
});

test("draft_for_approval saves an approval card to the Hub thread and pushes it live", () => {
	process.env.TB_TEST_DRAFT = "1";
	try {
		const out = run("draft the email to Sam");
		const text = "**Approve: email to Sam**\n\nHi Sam, Friday works.";
		expect(out.pushed).toContain(text);
		expect(out.pushed).toContain("**Approve: release**\n\nShip\n\n```sh\ngh release create v2\n```\n\n**This can't be undone**");
		const rows = JSON.parse(readFileSync(join(home, "ternbot", `feed-${SID}-start.json`), "utf8"));
		expect(rows.find((r: { text: string }) => r.text === text)?.approval).toEqual({ action: "email to Sam", draft: "Hi Sam, Friday works." });
	} finally {
		delete process.env.TB_TEST_DRAFT;
	}
});

test("sweeps.jsonl records the trigger that started the run, and a later plain turn is a tool sweep", () => {
	const command = run("/correct The build host order is host-b first", true, "ok thanks");
	expect(command.sweeps.map((s) => s.trigger)).toEqual(["command", "command", "tool"]);
	rmSync(join(home, "ternbot", "sweeps.jsonl"), { force: true });
	const phrase = run("The relay host is down, we dropped it", true);
	expect(phrase.sweeps.map((s) => s.trigger)).toEqual(["phrase", "phrase"]);
});
