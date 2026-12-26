import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs in child processes: registry.ts fixes HOME and TERNBOT_DIR as it loads.
const DIR = import.meta.dir;
const OLD = "01a29743-0000-4000-8000-000000000001";
const NEW = "01a29743-0000-4000-8000-000000000002";
let home: string;
let newFile: string;

const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString();
const msg = (n: number, role: string, text: string, extra = {}) =>
	JSON.stringify({ type: "message", id: `m${n}`, timestamp: at(n), message: { role, content: [{ type: "text", text }], ...extra } });

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "tb-history-"));
	const tb = join(home, "ternbot");
	const dir = join(home, ".omp/agent/sessions/ternbot/primary");
	for (const d of [join(tb, "runtime"), join(tb, "sock"), dir]) mkdirSync(d, { recursive: true });
	writeFileSync(join(tb, "bots.json"), JSON.stringify({ version: 1, primary: { sessionId: OLD, cwd: home, ternSession: "TernBot" }, bots: {} }));
	const oldLines = [JSON.stringify({ type: "session", id: OLD })];
	for (let i = 0; i < 50; i++) oldLines.push(msg(i, i % 2 ? "assistant" : "user", i % 2 ? `answer ${i}` : `[from @hub] ask ${i} é`, i % 2 ? { stopReason: "stop" } : { attribution: "user" }));
	writeFileSync(join(dir, `2026-01-01T00-00-00-000Z_${OLD}.jsonl`), `${oldLines.join("\n")}\n`);
	newFile = join(dir, `2026-01-02T00-00-00-000Z_${NEW}.jsonl`);
	writeFileSync(newFile, `${[
		JSON.stringify({ type: "session", id: NEW, continuationOf: OLD }),
		msg(49, "assistant", "answer 49", { stopReason: "stop" }), // copied by compaction
		// One line longer than a read chunk.
		JSON.stringify({ type: "message", id: "big", timestamp: at(60), message: { role: "toolResult", toolCallId: "t", content: [{ type: "text", text: "x".repeat(2_500_000) }] } }),
		msg(61, "user", "[from @infra] host is up", { attribution: "agent" }),
		msg(62, "user", "a harness notice", { attribution: "agent" }),
		msg(63, "assistant", "newest", { stopReason: "stop" }),
	].join("\n")}\n`);
	// Another chat in the same folder that does not continue the registered session.
	writeFileSync(join(dir, `2026-01-03T00-00-00-000Z_${OLD.replace(/1$/, "9")}.jsonl`), `${JSON.stringify({ type: "session", id: "other" })}\n${msg(90, "user", "unrelated")}\n`);
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

function child(code: string, args: string[] = [], env: Record<string, string> = {}): unknown {
	const file = join(home, "child.ts");
	writeFileSync(file, code);
	const res = Bun.spawnSync(["bun", file, ...args], {
		cwd: home,
		env: { ...process.env, HOME: home, TERNBOT_DIR: join(home, "ternbot"), TERNBOT_ROLE: "", TERNBOT_BOT_ID: "", TERN_PANE: "", ...env },
		timeout: 15000,
	});
	const out = res.stdout.toString().trim().split("\n").at(-1);
	if (!out) throw new Error(res.stderr.toString());
	return JSON.parse(out);
}

test("pages reach the first message across compacted files, once each and in order", () => {
	const { texts, pages } = child(`
const { openHistory, olderPage } = await import(${JSON.stringify(join(DIR, "history.ts"))});
const c = openHistory(${JSON.stringify(OLD)}, { botId: "primary", author: "Primary", icon: "", ternSession: "" });
let texts = [], pages = 0;
for (let done = false; !done && pages < 20; pages++) { const p = olderPage(c, 20); texts = [...p.rows.map((r) => r.text), ...texts]; done = p.done; }
console.log(JSON.stringify({ texts, pages }));`) as { texts: string[]; pages: number };
	const chat = Array.from({ length: 50 }, (_, i) => (i % 2 ? `answer ${i}` : `ask ${i} é`));
	expect(texts).toEqual([...chat, "[from @infra] host is up", "newest"]);
	expect(pages).toBe(3);
});

test("bot messages never push the owner's own messages out of the feed", () => {
	const rows = child(`
const { appendFeedItem, loadThread, messageSender } = await import(${JSON.stringify(join(DIR, "registry.ts"))});
const base = { botId: "primary", icon: "", side: "end", ternSession: "" };
appendFeedItem("s1", { ...base, author: "You → @primary", text: "my message" });
for (let i = 0; i < 100; i++) appendFeedItem("s1", { ...base, author: i % 2 ? "@infra → @primary" : "You → @primary", text: i % 2 ? "update " + i : "From @infra. UPDATE " + i });
const t = loadThread("s1", "end");
console.log(JSON.stringify([t[0].text, t.length, t.at(-1).text]));`);
	expect(rows).toEqual(["my message", 13, "update 99"]);
});

test("a feed row and its transcript copy show once; the same words on another day stay", () => {
	const texts = child(`
const { mergeHistory } = await import(${JSON.stringify(join(DIR, "hubwire.ts"))});
let n = 0;
const row = (author, text, createdAt, side = "end") => ({ id: "r" + n++, author, text, createdAt, side });
const older = [row("You", "yes", "2026-01-01T00:00:00.000Z"), row("You", "yes", "2026-01-02T00:00:05.000Z"), row("You", "[from @infra] up", "2026-01-02T00:01:00.000Z")];
const feed = [row("You", "yes", "2026-01-02T00:00:00.000Z"), row("@infra → @primary", "up", "2026-01-02T00:01:01.000Z")];
console.log(JSON.stringify(mergeHistory(older, feed).map((r) => r.createdAt)));`);
	expect(texts).toEqual(["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", "2026-01-02T00:01:01.000Z"]);
});

test("a feed row replaces one transcript row only: repeated words and long shared openings stay", () => {
	const out = child(`
const { mergeHistory } = await import(${JSON.stringify(join(DIR, "hubwire.ts"))});
const row = (id, text, sec, side = "end") => ({ id, author: "You", text, createdAt: new Date(Date.UTC(2026, 0, 1) + sec * 1000).toISOString(), side });
const long = "x".repeat(300);
const ids = (o, f) => mergeHistory(o, f).map((r) => r.id);
console.log(JSON.stringify([
	ids([row("t1", "yes", 0), row("t2", "yes", 120)], [row("f2", "yes", 119)]),
	ids([row("t1", long + "a", 0), row("t2", long + "b", 10)], [row("f2", long + "b", 9)]),
	ids([row("a", "same", 0, "start"), row("b", "same", 5, "start")], [row("a", "same", 4, "start")]),
	ids([row("t1", "y".repeat(4096), 0, "start")], [row("f1", "y".repeat(600), 1, "start")]),
]));`);
	expect(out).toEqual([["t1", "f2"], ["t1", "f2"], ["a", "b"], ["f1"]]);
});

test("a line over the size limit keeps its text in bounded memory, and a deleted transcript does not block the rest", () => {
	const dir = join(home, ".omp/agent/sessions/ternbot/huge");
	mkdirSync(dir, { recursive: true });
	const head = JSON.stringify({ type: "session", id: OLD });
	const first = join(dir, `2026-01-01T00-00-00-000Z_${OLD}.jsonl`);
	const gone = join(dir, `2026-01-02T00-00-00-000Z_${NEW}.jsonl`);
	writeFileSync(first, `${[head, msg(1, "user", "before"), msg(2, "toolResult", "z".repeat(20_000_000)),
		JSON.stringify({ type: "message", id: "img", timestamp: at(2), message: { role: "user", content: [{ type: "text", text: "[from @hub] see \"this\"\npicture" }, { type: "image", data: "A".repeat(20_000_000) }], attribution: "user" } }),
		msg(2, "assistant", "h".repeat(20_000_000), { stopReason: "aborted" }),
		msg(3, "user", "after")].join("\n")}\n`);
	writeFileSync(gone, `${[JSON.stringify({ type: "session", id: NEW, continuationOf: OLD }), msg(4, "user", "lost")].join("\n")}\n`);
	const out = child(`
const { rmSync } = await import("node:fs");
const { openHistory, olderPage } = await import(${JSON.stringify(join(DIR, "history.ts"))});
const alloc = Buffer.allocUnsafe; let max = 0;
Buffer.allocUnsafe = (n) => { max = Math.max(max, n); return alloc(n); };
const c = openHistory(${JSON.stringify(OLD)}, { botId: "huge", author: "H", icon: "", ternSession: "" });
rmSync(${JSON.stringify(gone)});
let texts = [], done = false;
for (let i = 0; !done && i < 20; i++) { const p = olderPage(c); texts = [...p.rows.map((r) => r.text), ...texts]; done = p.done; }
console.log(JSON.stringify([texts, done, max <= 8 * 1024 * 1024]));`);
	expect(out).toEqual([["before", "see \"this\"\npicture", "after"], true, true]);
});

test("the owner's Hub message that opens like a bot's stays the owner's", () => {
	const out = child(`
const { isBotTraffic } = await import(${JSON.stringify(join(DIR, "registry.ts"))});
const row = (id, author) => isBotTraffic({ id, side: "end", author, text: "From @infra. Please investigate" });
const uuid = crypto.randomUUID();
console.log(JSON.stringify([row(uuid, "You → @primary"), row("1a2b3c4d", "You → @primary"), row(uuid, "@infra → @primary")]));`);
	expect(out).toEqual([false, true, true]);
});

test("quiet replies never push a real reply out through the older-extension path", () => {
	const out = child(`
const { rememberReplies, loadThread } = await import(${JSON.stringify(join(DIR, "registry.ts"))});
const row = (n, text) => ({ id: "q" + n, botId: "primary", author: "Primary", icon: "", side: "start", ternSession: "", text, createdAt: new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString() });
rememberReplies("s2", [row(0, "real"), ...Array.from({ length: 40 }, (_, i) => row(i + 1, "."))]);
console.log(JSON.stringify([loadThread("s2", "start")[0].text, loadThread("s2", "start").length]));`);
	expect(out).toEqual(["real", 13]);
});

test("only bot-sent rows and replies without a word count as bot traffic", () => {
	const out = child(`
const { isBotTraffic } = await import(${JSON.stringify(join(DIR, "registry.ts"))});
const reply = (text, extra = {}) => isBotTraffic({ side: "start", author: "Primary", text, ...extra });
console.log(JSON.stringify([reply("."), reply(" … "), reply("ok"), reply("👍"), reply("", { approval: { action: "a", draft: "d" } }),
	isBotTraffic({ side: "end", author: "You", text: "." }), isBotTraffic({ side: "end", author: "@infra → @primary", text: "up" })]));`);
	expect(out).toEqual([true, true, false, false, false, false, true]);
});

const HOST = `
const ext = (await import(${JSON.stringify(join(DIR, "extension.ts"))})).default;
const { sendBotIpc } = await import(${JSON.stringify(join(DIR, "ipc.ts"))});
const { readRuntimeRecord } = await import(${JSON.stringify(join(DIR, "registry.ts"))});
const handlers = {}, tools = [];
const stub = new Proxy(function () {}, { get: () => stub, apply: () => stub });
let model = { provider: "p", id: "one" };
const list = [model, { provider: "p", id: "two" }, { provider: "q", id: "nokey" }];
const pi = new Proxy({ on: (e, f) => (handlers[e] ??= []).push(f), registerTool: (d) => tools.push(d.name), zod: stub,
	setModel: async (m) => m.provider === "q" ? false : ((model = m), true) }, { get: (t, k) => (k in t ? t[k] : stub) });
await ext(pi);
const ctx = { cwd: process.cwd(), agent: { kind: "main" }, isIdle: () => true, hasPendingMessages: () => false, models: { list: () => list, current: () => model },
	sessionManager: { getSessionId: () => "x", getSessionFile: () => process.argv[3] } };
for (const f of handlers.session_start ?? []) await f({}, ctx);
`;

test("a pane Tern restored without env is still Primary: tools, identity for its shell, model control", () => {
	const out = child(`${HOST}
const before = await sendBotIpc("primary", { type: "models" });
const set = await sendBotIpc("primary", { type: "set_model", from: "hub", model: "p/two" });
const bad = await sendBotIpc("primary", { type: "set_model", from: "hub", model: "q/nokey" });
const shell = Bun.spawnSync(["sh", "-c", "echo $TERNBOT_ROLE $TERNBOT_BOT_ID"], { env: process.env }).stdout.toString().trim();
console.log(JSON.stringify({ tools: ["stay_quiet", "bot_message", "draft_for_approval", "bot_spawn", "bot_forward"].filter((t) => tools.includes(t)),
	shell, before: [before.model, before.models.length], set: [set.ok, readRuntimeRecord("primary").model], bad: bad.ok }));
process.exit(0);`, ["--restore", newFile]);
	// bot_forward belongs to specialists only.
	expect(out).toEqual({ tools: ["stay_quiet", "bot_message", "draft_for_approval", "bot_spawn"], shell: "primary primary", before: ["p/one", 3], set: [true, "p/two"], bad: false });
});

test("of two copies restored at the same moment, exactly one becomes the bot", async () => {
	const file = join(home, "race.ts");
	writeFileSync(file, `${HOST}
console.log(JSON.stringify([tools.includes("stay_quiet"), process.env.TERNBOT_ROLE || ""]));
await new Promise((r) => setTimeout(r, 4000));
process.exit(0);`);
	const env = { ...process.env, HOME: home, TERNBOT_DIR: join(home, "ternbot"), TERNBOT_ROLE: "", TERNBOT_BOT_ID: "", TERN_PANE: "" };
	const outs = await Promise.all(Array.from({ length: 4 }, async () => {
		const p = Bun.spawn(["bun", file, "--restore", newFile], { cwd: home, env, stdout: "pipe", stderr: "ignore" });
		return JSON.parse((await new Response(p.stdout).text()).trim().split("\n").at(-1)!);
	}));
	expect(outs.filter((o) => o[0] && o[1] === "primary")).toHaveLength(1);
	expect(outs.filter((o) => !o[0] && o[1] === "")).toHaveLength(3);
}, 20_000);

test("a live bot whose socket does not answer keeps its identity; closing it frees the bot", () => {
	const out = child(`
const { claimBot, startBotSocketServer } = await import(${JSON.stringify(join(DIR, "ipc.ts"))});
claimBot("primary");
const handle = startBotSocketServer("primary", () => new Promise(() => {}), () => {});
await Bun.sleep(1500);
const file = ${JSON.stringify(join(home, "copy.ts"))};
await Bun.write(file, ${JSON.stringify(`${HOST}
console.log(JSON.stringify([tools.includes("stay_quiet"), process.env.TERNBOT_ROLE || ""]));
process.exit(0);`)});
const copy = async () => JSON.parse((await new Response(Bun.spawn(["bun", file, "--restore", ${JSON.stringify(newFile)}], { stdout: "pipe" }).stdout).text()).trim().split("\\n").at(-1));
const during = await copy();
handle.close();
console.log(JSON.stringify([during, await copy()]));
process.exit(0);`);
	expect(out).toEqual([[false, ""], [true, "primary"]]);
}, 20_000);

test("a restored process that only starts a subagent frees the bot", () => {
	const out = child(`${HOST.replace('kind: "main"', 'kind: "sub"')}
const probe = Bun.spawnSync(["bun", "-e", 'const { claimBot } = await import(${JSON.stringify(join(DIR, "ipc.ts"))}); console.log(claimBot("primary"))']).stdout.toString().trim();
console.log(JSON.stringify([probe, process.env.TERNBOT_ROLE || ""]));
process.exit(0);`, ["--restore", newFile]);
	expect(out).toEqual(["true", ""]);
});

test("the model does not change while the bot is working", () => {
	const out = child(`${HOST}
ctx.isIdle = () => false;
const res = await sendBotIpc("primary", { type: "set_model", from: "hub", model: "p/two" });
console.log(JSON.stringify([res.ok, model.id]));
process.exit(0);`, ["--restore", newFile]);
	expect(out).toEqual([false, "one"]);
});

test("a second copy of a live bot gets no role tools and no identity", () => {
	const out = child(`
const { startBotSocketServer } = await import(${JSON.stringify(join(DIR, "ipc.ts"))});
startBotSocketServer("primary", async () => ({ ok: true, botId: "primary" }), () => {});
await new Promise((r) => setTimeout(r, 200));
${HOST}
console.log(JSON.stringify([tools.includes("stay_quiet"), tools.includes("bot_spawn"), process.env.TERNBOT_ROLE || ""]));
process.exit(0);`, ["--restore", newFile]);
	expect(out).toEqual([false, false, ""]);
});

test("a chat that is not the bot's session gets no role", () => {
	const other = newFile.replace("2026-01-02", "2026-01-03").replace(NEW, OLD.replace(/1$/, "9"));
	const out = child(`${HOST}
console.log(JSON.stringify([tools.includes("stay_quiet"), process.env.TERNBOT_ROLE || ""]));
process.exit(0);`, ["--restore", other]);
	expect(out).toEqual([false, ""]);
});
