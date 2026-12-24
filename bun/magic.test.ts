import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A message to a busy bot is never held back: it goes in at once as a steer (keyword
// messages get a hidden notice), waits in a durable inbox until the session shows it,
// and a restart replays what never arrived.
const EXT = join(import.meta.dir, "extension.ts");
const IPC = join(import.meta.dir, "ipc.ts");
const SID = "01a29743-0000-4000-8000-00000000000c";
let home: string;

// MODE=consume: the harness takes each steer into the session (message_start) at once.
// MODE=stall: it never does (a long tool call), then the process exits.
// MODE=restart: a fresh process; the session already holds SEEN.
const HOST = `
const ext = (await import(process.env.EXT)).default;
const handlers = {}, sent = [];
const mode = process.env.MODE;
const fire = async (e, ev, ctx) => { for (const f of handlers[e] ?? []) await f(ev, ctx); };
const stub = new Proxy(function () {}, { get: () => stub, apply: () => stub });
let ctx;
const record = (c, o, kind) => {
	const text = typeof c === "string" ? c : c.find?.((p) => p.type === "text")?.text;
	sent.push({ kind, text, as: o?.deliverAs ?? "prompt", by: o?.attribution });
	if (kind === "user" && mode === "consume") setTimeout(() => fire("message_start", { message: { role: "user", content: c } }, ctx), 5);
};
const pi = new Proxy({ on: (e, f) => (handlers[e] ??= []).push(f), registerTool: () => {}, zod: stub,
	sendUserMessage: (c, o) => record(c, o, "user"),
	sendMessage: (m, o) => sent.push({ kind: "notice", text: m.content, as: o?.deliverAs, hidden: m.display === false }) },
	{ get: (t, k) => (k in t ? t[k] : stub) });
await ext(pi);
const stamp = (at) => ({ type: "message", timestamp: at, message: { role: "user", content: process.env.SEEN } });
// SEEN arrived after the send (it counts); SEEN_OLD: the same words, sent long before (they do not).
const entries = process.env.SEEN ? [stamp(process.env.SEEN_OLD ? "2026-01-01T00:00:00.000Z" : new Date().toISOString())] : [];
let idle = true;
ctx = { cwd: process.cwd(), agent: { kind: process.env.SUB ? "sub" : "main" }, isIdle: () => idle, hasPendingMessages: () => false,
	sessionManager: { getSessionId: () => process.env.SID, getSessionFile: () => undefined, getEntries: () => entries } };
await fire("session_start", {}, ctx);
await Bun.sleep(mode === "restart" ? 400 : 50);
if (process.env.SUB) await fire("agent_end", {}, ctx);
await Bun.sleep(50);
const { sendBotIpc } = await import(process.env.IPC);
const replies = [];
if (mode !== "restart") {
	await fire("agent_start", {}, ctx);
	const cid = (n) => (process.env.CLIENT ? { clientId: "c" + n } : {});
	replies.push(await sendBotIpc("primary", { type: "prompt", from: "hub", text: "orchestrate: fix the three bugs", ...cid(1) }, 8000));
	replies.push(await sendBotIpc("primary", { type: "prompt", from: "bot", text: "ultrathink about the cache", ...cid(2) }, 8000));
	replies.push(await sendBotIpc("primary", { type: "prompt", from: "hub", text: "plain note", ...cid(3) }, 8000));
	replies.push(await sendBotIpc("primary", { type: "sleep", from: "hub" }, 8000));
}
const extra = {};
// MODE=late: the long tool call ends and the session takes every held steer.
if (mode === "late") {
	extra.before = JSON.parse(require("node:fs").readFileSync(process.env.RECEIPTS, "utf8"));
	for (const s of sent.filter((x) => x.kind === "user")) await fire("message_start", { message: { role: "user", content: s.text } }, ctx);
}
// MODE=busyend: the turn ends but the session is not idle yet; the replay must wait for idle.
if (mode === "busyend") {
	idle = false;
	const n = sent.length;
	await fire("agent_end", {}, ctx);
	await Bun.sleep(400);
	extra.whileBusy = sent.length - n;
	idle = true;
	await Bun.sleep(600);
	extra.afterIdle = sent.slice(n).filter((x) => x.kind === "user").map((x) => x.as);
}
console.log(JSON.stringify({ sent, replies, ...extra }));
process.exit(0);
`;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-magic-"));
	const tb = join(home, "ternbot");
	mkdirSync(join(tb, "runtime"), { recursive: true });
	mkdirSync(join(tb, "sock"), { recursive: true });
	writeFileSync(
		join(tb, "bots.json"),
		JSON.stringify({ version: 1, primary: { sessionId: SID, cwd: home, ternSession: "TernBot" }, bots: {} }),
	);
	writeFileSync(join(home, "host.ts"), HOST);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(mode: string, seen = "", extra: Record<string, string> = {}) {
	const tb = join(home, "ternbot");
	const res = Bun.spawnSync(["bun", join(home, "host.ts")], {
		cwd: home,
		env: { ...process.env, HOME: home, TERNBOT_DIR: tb, TERNBOT_ROLE: "primary", TERNBOT_BOT_ID: "", TERN_PANE: "",
			TERNBOT_IDLE_SLEEP_MS: "60000", TERNBOT_STEER_CONFIRM_MS: "300", TERNBOT_REPLAY_DELAY_MS: "100", EXT, IPC, SID, MODE: mode, SEEN: seen, ...extra },
		timeout: 20000,
	});
	return JSON.parse(res.stdout.toString().trim().split("\n").at(-1) || "{}");
}
const users = (sent: { kind: string }[]) => sent.filter((s) => s.kind === "user");
const inbox = () => {
	const p = join(home, "ternbot", "inbox", "primary.json");
	return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : [];
};

test("keyword messages from the owner and a bot to a busy bot go in at once, in order, with a hidden notice", () => {
	const out = run("consume");
	expect(users(out.sent)).toEqual([
		{ kind: "user", text: "[from @hub] orchestrate: fix the three bugs", as: "steer", by: "user" },
		{ kind: "user", text: expect.stringContaining("ultrathink about the cache"), as: "steer", by: "agent" },
		{ kind: "user", text: "[from @hub] plain note", as: "steer", by: "user" },
	]);
	// Each notice goes just before its own message, in the same steer queue, so both drain in one
	// poll: the notice never interrupts a tool batch or forces a turn of its own.
	const kinds = out.sent.map((s: { kind: string; text: string }) => (s.kind === "notice" ? `note:${/orchestrate|ultrathink/.exec(s.text)?.[0]}` : s.text.slice(0, 22)));
	expect(kinds).toEqual(["note:orchestrate", "[from @hub] orchestrat", "note:ultrathink", expect.stringContaining("ultrathink"), "[from @hub] plain note"]);
	expect(out.sent.filter((s: { kind: string }) => s.kind === "notice").map((s: { as: string; hidden: boolean }) => [s.as, s.hidden])).toEqual([["steer", true], ["steer", true]]);
	expect(out.replies.slice(0, 3).map((r: { delivered: boolean }) => r.delivered)).toEqual([true, true, true]);
	expect(inbox()).toEqual([]);
	expect(out.replies[3]).toMatchObject({ ok: true, state: "sleeping" });
});

test("a steer the session has not taken is delivered:false, held:true, and stays on disk in order", () => {
	const out = run("stall");
	expect(users(out.sent)).toHaveLength(3);
	expect(out.replies.slice(0, 3)).toEqual([
		expect.objectContaining({ ok: true, delivered: false, held: true }),
		expect.objectContaining({ ok: true, delivered: false, held: true }),
		expect.objectContaining({ ok: true, delivered: false, held: true }),
	]);
	expect(out.replies[3]).toMatchObject({ ok: false, error: "held messages pending" });
	expect(inbox().map((e: { text: string }) => e.text)).toEqual(["orchestrate: fix the three bugs", "ultrathink about the cache", "plain note"]);
});

test("a restart replays every held message in order, skips one the session already holds, and loses nothing", () => {
	run("stall");
	const out = run("restart", "[from @hub] plain note");
	expect(users(out.sent).map((s: { text: string; as: string }) => [s.text, s.as])).toEqual([
		["[from @hub] orchestrate: fix the three bugs", "prompt"],
		[expect.stringContaining("ultrathink about the cache"), "followUp"],
	]);
	// Replayed, not yet in the session: still on disk, and sent once only (start-up, not again at agent_end).
	expect(inbox().map((e: { text: string }) => e.text)).toEqual(["orchestrate: fix the three bugs", "ultrathink about the cache"]);
});

test("a held message with the same words as an older session message is still replayed", () => {
	run("stall");
	const out = run("restart", "[from @hub] plain note", { SEEN_OLD: "1" });
	expect(users(out.sent).map((s: { text: string }) => s.text.slice(0, 22))).toEqual(["[from @hub] orchestrat", expect.stringContaining("ultrathink"), "[from @hub] plain note"]);
});

test("a held message is queued, never delivered, until the session takes it; then its receipt is delivered", () => {
	const receipts = join(home, "ternbot", `receipts-${SID}.json`);
	writeFileSync(receipts, JSON.stringify({ c1: "sent", c2: "sent", c3: "sent" }));
	const out = run("late", "", { CLIENT: "1", RECEIPTS: receipts });
	expect(out.replies.slice(0, 3).map((r: { delivered: boolean; held: boolean }) => [r.delivered, r.held])).toEqual([[false, true], [false, true], [false, true]]);
	// The bot itself never says delivered while the text is only in its inbox.
	expect(out.before).toEqual({ c1: "sent", c2: "sent", c3: "sent" });
	expect(JSON.parse(readFileSync(receipts, "utf8"))).toEqual({ c1: "delivered", c2: "delivered", c3: "delivered" });
	expect(inbox()).toEqual([]);
});

test("after a turn ends, a dropped steer is replayed only once the session is idle, as a prompt", () => {
	const out = run("busyend");
	expect(out.whileBusy).toBe(0);
	expect(out.afterIdle).toEqual(["prompt", "followUp", "followUp"]);
});

test("a subagent never replays its parent's inbox", () => {
	run("stall");
	const out = run("restart", "", { SUB: "1" });
	expect(users(out.sent)).toEqual([]);
	expect(inbox()).toHaveLength(3);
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
