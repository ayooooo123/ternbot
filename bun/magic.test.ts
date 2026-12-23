import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// OMP adds magic-keyword notices only to a prompt that starts a turn (agent-session
// `prompt()`); a queued steer/follow-up skips them. The bot holds a keyword message
// that arrives mid-turn and sends it as its own prompt once idle.
const EXT = join(import.meta.dir, "extension.ts");
const IPC = join(import.meta.dir, "ipc.ts");
const SID = "01a29743-0000-4000-8000-00000000000c";
let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-magic-"));
	const tb = join(home, "ternbot");
	mkdirSync(join(tb, "runtime"), { recursive: true });
	mkdirSync(join(tb, "sock"), { recursive: true });
	writeFileSync(
		join(tb, "bots.json"),
		JSON.stringify({ version: 1, primary: { sessionId: SID, cwd: home, ternSession: "TernBot" }, bots: {} }),
	);
	writeFileSync(join(home, "host.ts"), `
const ext = (await import(process.env.EXT)).default;
const handlers = {}, sent = [];
const stub = new Proxy(function () {}, { get: () => stub, apply: () => stub });
const pi = new Proxy({ on: (e, f) => (handlers[e] ??= []).push(f), registerTool: () => {}, zod: stub,
	sendUserMessage: (c, o) => sent.push({ text: typeof c === "string" ? c : c.find((p) => p.type === "text")?.text, as: o?.deliverAs ?? "prompt", by: o?.attribution }) },
	{ get: (t, k) => (k in t ? t[k] : stub) });
await ext(pi);
const fire = async (e, ev, ctx) => { for (const f of handlers[e] ?? []) await f(ev, ctx); };
const ctx = { cwd: process.cwd(), agent: { kind: "main" }, isIdle: () => true, hasPendingMessages: () => false,
	sessionManager: { getSessionId: () => process.env.SID, getSessionFile: () => undefined } };
await fire("session_start", {}, ctx);
const { sendBotIpc } = await import(process.env.IPC);
await fire("agent_start", {}, ctx);
await sendBotIpc("primary", { type: "prompt", from: "hub", text: "plain note" });
await sendBotIpc("primary", { type: "prompt", from: "hub", text: "orchestrate: fix the three bugs" });
await sendBotIpc("primary", { type: "prompt", from: "bot", text: "ultrathink about the cache" });
const during = sent.slice();
const slept = await sendBotIpc("primary", { type: "sleep", from: "hub" });
await fire("agent_end", {}, ctx);
await Bun.sleep(100);
await fire("agent_end", {}, ctx);
await Bun.sleep(100);
console.log(JSON.stringify({ during, after: sent, slept }));
process.exit(0);
`);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

test("a keyword message that arrives mid-turn waits and then starts its own prompt; others steer at once", () => {
	const tb = join(home, "ternbot");
	const res = Bun.spawnSync(["bun", join(home, "host.ts")], {
		cwd: home,
		env: { ...process.env, HOME: home, TERNBOT_DIR: tb, TERNBOT_ROLE: "primary", TERNBOT_BOT_ID: "", TERN_PANE: "",
			TERNBOT_IDLE_SLEEP_MS: "60000", EXT, IPC, SID },
		timeout: 15000,
	});
	const out = JSON.parse(res.stdout.toString().trim().split("\n").at(-1) || "{}");
	expect(out.during).toEqual([{ text: "[from @hub] plain note", as: "steer", by: "user" }]);
	expect(out.after.slice(1)).toEqual([
		{ text: "[from @hub] orchestrate: fix the three bugs", as: "prompt", by: "user" },
		{ text: expect.stringContaining("ultrathink about the cache"), as: "prompt", by: "agent" },
	]);
	expect(out.slept).toMatchObject({ ok: false, error: "held messages pending" });
});

test("primary must delegate execution; specialists do not get that rule", async () => {
	const { buildPersonaTail } = await import("./extension.ts");
	expect(buildPersonaTail("primary", "primary")).toContain("never run it inline");
	expect(buildPersonaTail("bot", "scout")).not.toContain("never run it inline");
});

test("hasMagicKeyword follows OMP's standalone lowercase prose rule", async () => {
	const { hasMagicKeyword } = await import("./extension.ts");
	for (const t of ["orchestrate: go", "please ultrathink.", "\"workflowz\" these", "jevify the list", "chillax"]) expect(hasMagicKeyword(t)).toBe(true);
	for (const t of ["Orchestrate it", "orchestrated", "orchestrate.ts", "foo::orchestrate", "orchestrate()", "`ultrathink`", "a-jevify", "src/chillax"])
		expect(hasMagicKeyword(t)).toBe(false);
});
