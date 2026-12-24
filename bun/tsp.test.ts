import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
	adjacentUtf16Cursor,
	assignTreeIds,
	formatOsc7577Clear,
	formatOsc7577Resume,
	reconcileRegions,
	TspSession,
	type TspKeyEvent,
	type TspNode,
	utf16Splice,
} from "./tsp.ts";

// Error logs from these sessions go to a scratch folder, never the live runtime.
const LOG_DIR = mkdtempSync(join(tmpdir(), "tsp-test-"));
process.env.TERNBOT_DIR = LOG_DIR;

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function session(cb: ConstructorParameters<typeof TspSession>[0] = {}) {
	const chunks: string[] = [];
	const s = new TspSession(cb, (c) => chunks.push(c));
	s.start({ app: "ternbot", ver: "0", role: "plugin.ternbot.hub", title: "Hub" });
	const inner = s as never as { handleApc(r: string): void; parser: { feed(c: string): void } };
	return {
		s,
		chunks,
		apc: (ev: Record<string, unknown>) => inner.handleApc(`tsp;e;${JSON.stringify(ev)}`),
		feed: (c: string) => inner.parser.feed(c),
	};
}

function typed(...input: string[]): string[] {
	const keys: TspKeyEvent[] = [];
	const t = session({ onKey: (k) => keys.push(k) });
	for (const c of input) t.feed(c);
	t.s.close(false);
	return keys.map((k) => k.text ?? "");
}

const regions = (label: string) => ({
	main: { id: "main", k: "col", c: [{ id: "send", k: "button", p: { label } }] },
}) as never;

test("a message's avatar key resolves to the avatar child's full id", () => {
	const node = assignTreeIds("main.thread", {
		k: "message",
		p: { avatar: "av-1" },
		c: [{ k: "avatar", key: "av-1" }, { k: "md", p: { text: "hi" } }],
	});
	expect(node.p?.avatar).toBe(node.c![0]!.id);
	expect(node.c![0]!.id).toBe("main.thread.av-1");
});

const md = (text: string, extra: Record<string, unknown> = {}): TspNode =>
	({ id: "m", k: "md", p: { text, ...extra } }) as TspNode;
const main = (child: TspNode): { main: TspNode } => ({ main: { id: "main", k: "col", c: [child] } as TspNode });

test("growing md text streams as a text append, other props still set", () => {
	const ops = reconcileRegions(main(md("Hello", { stream: true })), main(md("Hello, world", { stream: false })));
	expect(ops).toEqual([
		["set", "m", { stream: false }],
		["text", "m", "append", ", world"],
	]);
});

test("growing text alone sends only the append", () => {
	expect(reconcileRegions(main(md("a")), main(md("abc")))).toEqual([["text", "m", "append", "bc"]]);
});

test("rewritten text is a whole-prop set", () => {
	expect(reconcileRegions(main(md("Hello")), main(md("Help")))).toEqual([["set", "m", { text: "Help" }]]);
});

test("non-text kinds never append", () => {
	const btn = (text: string) => ({ id: "b", k: "button", p: { text } }) as TspNode;
	expect(reconcileRegions(main(btn("Go")), main(btn("Gone")))).toEqual([["set", "b", { text: "Gone" }]]);
});

test("OSC 7577 resume and clear sequences match Tern's signed wire format", () => {
	const token = "test-secret-token";
	const seq = formatOsc7577Resume(["/tmp/hub-launch.sh", "--flag"], token, {
		pid: 4242,
		time: 1700000000,
		cwd: "/tmp/work",
	});
	expect(seq).not.toBeNull();
	const a0 = Buffer.from("/tmp/hub-launch.sh").toString("base64");
	const a1 = Buffer.from("--flag").toString("base64");
	const cwd = Buffer.from("/tmp/work").toString("base64");
	const body = `pid=4242:time=1700000000:argv=${a0},${a1}:cwd=${cwd}`;
	const mac = createHash("sha256").update(`${body}:${token}`).digest("hex");
	expect(seq).toBe(`\x1b]7577;${body}:mac=${mac}\x1b\\`);

	const clear = formatOsc7577Clear(token, { pid: 4242, time: 1700000001 });
	const clearBody = "pid=4242:time=1700000001:clear=1";
	const clearMac = createHash("sha256").update(`${clearBody}:${token}`).digest("hex");
	expect(clear).toBe(`\x1b]7577;${clearBody}:mac=${clearMac}\x1b\\`);

	expect(formatOsc7577Resume(["/tmp/bad\narg"], token)).toBeNull();
	expect(formatOsc7577Resume([], token)).toBeNull();
});

test("TspSession emits OSC 7577 on start and clears only on explicit user close", () => {
	const chunks: string[] = [];
	const s1 = new TspSession({}, (s) => chunks.push(s));
	s1.start({
		app: "ternbot",
		ver: "0.6.1",
		role: "plugin.ternbot.hub",
		title: "Hub",
		resumeArgv: ["/tmp/hub-launch.sh"],
		resumeToken: "tok-1",
	});
	expect(chunks.join("")).toContain("\x1b]7577;");
	expect(chunks.join("")).toContain(":argv=");
	chunks.length = 0;
	// Daemon restart / SIGHUP / SIGTERM preserves resume record.
	s1.close(false);
	expect(chunks.join("")).not.toContain(":clear=1");

	const chunks2: string[] = [];
	const s2 = new TspSession({}, (s) => chunks2.push(s));
	s2.start({
		app: "ternbot",
		ver: "0.6.1",
		role: "plugin.ternbot.hub",
		title: "Hub",
		resumeArgv: ["/tmp/hub-launch.sh"],
		resumeToken: "tok-2",
	});
	chunks2.length = 0;
	// Explicit user close clears resume record.
	s2.close(true);
	expect(chunks2.join("")).toContain(":clear=1");
});

test("a typed emoji reaches the key handler as one whole character", () => {
	expect(typed("\u{1F440} hi")).toEqual(["\u{1F440}", " ", "h", "i"]);
});

test("an emoji split over two stdin chunks still arrives whole", () => {
	expect(typed("a\uD83D", "\uDC40b")).toEqual(["a", "\u{1F440}", "b"]);
});

test("family and skin-tone emoji arrive as whole code points that rebuild the text", () => {
	const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
	const wave = "\u{1F44B}\u{1F3FD}";
	const keys = typed(family.slice(0, 3), family.slice(3), wave);
	expect(keys.join("")).toBe(family + wave);
	for (const k of keys) expect(LONE.test(k)).toBe(false);
});

test("a native edit or Backspace beside an emoji never leaves half of it", () => {
	const text = "a\u{1F440}b";
	// An edit range that ends inside the pair removes the whole emoji.
	expect(utf16Splice(text, 1, 2, "").text).toBe("ab");
	// An insert at the middle of the pair goes before it.
	expect(utf16Splice(text, 2, 2, "x").text).toBe("ax\u{1F440}b");
	const back = adjacentUtf16Cursor(text, 3, false);
	expect(utf16Splice(text, back, 3, "").text).toBe("ab");
});

test("a frame never carries a lone surrogate", () => {
	const t = session();
	t.s.render(regions("\uD83D draft"));
	const out = t.chunks.join("");
	expect(out).not.toContain("\\ud83d");
	expect(LONE.test(out)).toBe(false);
	t.s.close(false);
});

test("a rejected frame triggers one rebuild; a rejected rebuild stops and reports", () => {
	let lost = 0;
	const t = session({ onSyncLost: () => lost++ });
	t.s.render(regions("Send"));
	t.apc({ ev: "ack", s: 1 });
	t.s.render(regions("Send now"));
	t.chunks.length = 0;
	t.apc({ ev: "error", msg: "malformed f body: unexpected end of hex escape" });
	const out = t.chunks.join("");
	expect(out).toContain('["del","main"]');
	expect(out).toContain('["add","main"');
	t.chunks.length = 0;
	t.apc({ ev: "error", msg: "malformed f body: again" });
	expect(t.chunks.join("")).not.toContain('"f"');
	expect(t.chunks.join("")).not.toContain("tsp;f;");
	expect(lost).toBe(1);
	expect(readFileSync(join(LOG_DIR, "runtime", "hub-tsp.log"), "utf8")).toContain("again");
	t.s.close(false);
});
