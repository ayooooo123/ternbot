import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Session } from "@stencil-hq/tern";

// The Hub reads and writes only a scratch state folder here; registry.ts reads TERNBOT_DIR
// as it loads, so hub.ts is imported only after it is set.
process.env.TERNBOT_DIR = mkdtempSync(join(tmpdir(), "hub-sdk-test-"));
const { TernBotHubApp } = await import("./hub.ts");
// The folder the Hub actually writes: registry.ts may have loaded first in a full run.
const { TERNBOT_DIR: stateDir } = await import("./registry.ts");

type WireNode = { id: string; k: string; p?: Record<string, unknown>; c?: WireNode[] };
type Op = [string, ...unknown[]];

const HELLO = {
	r: "hello",
	v: 1,
	term: "tern",
	ver: "1.0.3",
	kinds: [],
	features: [],
	apc: 1 << 24,
	credits: 64,
	cols: 120,
	cell: { w: 8, h: 16 },
	dark: true,
	reduceMotion: false,
	hour12: false,
};

/** A Hub on a real SDK session over fake tty streams: `ev` sends a Tern event in, `frames` are the frames out. */
let lastHub: { draftSaveTimer?: NodeJS.Timeout } | undefined;
async function hub() {
	// Each test starts from no saved drafts: drop the last Hub's pending draft save and any file it wrote.
	clearTimeout(lastHub?.draftSaveTimer);
	rmSync(join(stateDir, "runtime", "hub-state.json"), { force: true });
	const input = Object.assign(new EventEmitter(), { isTTY: true, isRaw: false, setRawMode() {}, resume() {}, pause() {} });
	let out = "";
	const output = { isTTY: true, columns: 120, write: (d: Uint8Array | string) => void (out += typeof d === "string" ? d : Buffer.from(d).toString()) };
	const session = new Session(input, output, { exitHooks: false });
	const ready = session.handshake();
	input.emit("data", `\x1b_tsp;r;${JSON.stringify(HELLO)}\x1b\\`);
	expect(await ready).toBe(true);
	const app = new TernBotHubApp();
	lastHub = app as never;
	await app.start(session);
	const a = app as never as {
		s: {
			activeSheet: string | null;
			selected: string;
			lastSnapshotRaw: string;
			feed: Record<string, unknown>[];
			form: { name: { text: string }; task: { text: string } };
			drafts: Record<string, { text: string }>;
		};
		outbox: Record<string, unknown>[];
		syncLost: boolean;
		screen: { surface: { id: string }; rebuild(): void };
		render(): void;
	};
	const frames = (): { sf: string; s: number; ops: Op[] }[] =>
		[...out.matchAll(/\x1b_tsp;f;(.*?)\x1b\\/gs)].map((m) => JSON.parse(m[1]!));
	// Events pass the SDK's promise chain, then the Hub's read loop: one macrotask turn.
	const settle = () => new Promise((r) => setImmediate(r));
	return {
		a,
		frames,
		async ev(ev: Record<string, unknown>) {
			input.emit("data", `\x1b_tsp;e;${JSON.stringify({ sf: a.screen.surface.id, ...ev })}\x1b\\`);
			await settle();
		},
		/** Several Tern events in one read. */
		async evs(...evs: Record<string, unknown>[]) {
			input.emit("data", evs.map((ev) => `\x1b_tsp;e;${JSON.stringify({ sf: a.screen.surface.id, ...ev })}\x1b\\`).join(""));
			await settle();
		},
		/** Raw tty bytes, as typed. */
		async type(...chunks: (string | Uint8Array)[]) {
			for (const c of chunks) input.emit("data", c);
			await new Promise((r) => setTimeout(r, 60));
		},
		out: () => out,
		/** Every node Tern holds now: the full tree, sent again by a redraw. */
		tree(): Map<string, WireNode> {
			a.screen.rebuild();
			const ops = frames().findLast((f) => f.sf === a.screen.surface.id && f.ops.some((op) => op[0] === "add"))!.ops;
			const nodes = new Map<string, WireNode>();
			const walk = (n: WireNode) => {
				nodes.set(n.id, n);
				for (const c of n.c ?? []) walk(c);
			};
			for (const op of ops) if (op[0] === "add") walk(op[4] as WireNode);
			return nodes;
		},
	};
}

const byKind = (nodes: Map<string, WireNode>, k: string) => [...nodes.values()].filter((n) => n.k === k);

test("a tap reaches the button it names and no other", async () => {
	const h = await hub();
	h.a.s.lastSnapshotRaw = "{}";
	h.a.render();
	const click = (n: WireNode) => (n.p?.actions as { click?: string } | undefined)?.click;
	const inspect = [...h.tree().values()].find((n) => click(n) === "sheet:inspect")!;
	await h.ev({ ev: "action", id: inspect.id, act: click(inspect) });
	expect(h.a.s.activeSheet).toBe("inspect");
	const close = [...h.tree().values()].find((n) => n.id.startsWith("layer.") && click(n) === "sheet:close")!;
	await h.ev({ ev: "action", id: close.id, act: click(close) });
	expect(h.a.s.activeSheet).toBe(null);
	await h.ev({ ev: "action", id: "main", act: "sheet:spawn" });
	expect(h.a.s.activeSheet).toBe("spawn");

	// Each spawn field's editor id, as Tern reports it, edits that field alone.
	const nodes = h.tree();
	const name = [...nodes.keys()].find((id) => id.endsWith(".new-bot-name"))!;
	const task = [...nodes.keys()].find((id) => id.endsWith(".new-bot-task"))!;
	expect(name).toBeDefined();
	expect(task).toBeDefined();
	const before = h.a.s.form.name.text;
	await h.ev({ ev: "edit", id: task, from: 0, to: 0, text: "fix the build" });
	expect(h.a.s.form.task.text).toBe("fix the build");
	expect(h.a.s.form.name.text).toBe(before);
	expect(h.a.s.drafts[h.a.s.selected].text).toBe("");
});

test("the focus the Hub sends names a node it drew", async () => {
	const h = await hub();
	const focus = h.frames().flatMap((f) => f.ops).filter((op) => op[0] === "focus").at(-1)?.[1] as string;
	expect(focus).toContain("quick-reply");
	expect(h.tree().get(focus)?.k).toBe("editor");
});

test("typed text survives a background redraw and a rebuild after a rejected frame", async () => {
	const h = await hub();
	const editor = byKind(h.tree(), "editor")[0]!;
	await h.ev({ ev: "edit", id: editor.id, from: 0, to: 0, text: "half a thought" });
	h.a.render();
	const before = h.a.screen.surface.id;
	const last = h.frames().findLast((f) => f.sf === before)!.s;
	await h.ev({ ev: "error", s: last, msg: "malformed f body: unexpected end of hex escape" });
	// The rejected frame itself reopens the surface and resends the draft; `tree()` rebuilds too.
	expect(h.a.screen.surface.id).not.toBe(before);
	const resent = JSON.stringify(h.frames().filter((f) => f.sf === h.a.screen.surface.id));
	expect(resent).toContain("half a thought");
	const after = byKind(h.tree(), "editor")[0]!;
	expect(after.id).toBe(editor.id);
	expect(after.p?.text).toBe("half a thought");
	expect(h.a.s.drafts[h.a.s.selected].text).toBe("half a thought");
});

test("a rejected frame triggers one rebuild; a rejected rebuild stops and reports", async () => {
	const h = await hub();
	const first = h.a.screen.surface.id;
	await h.ev({ ev: "error", s: 1, msg: "malformed f body: x" });
	const rebuilt = h.a.screen.surface.id;
	expect(rebuilt).not.toBe(first);
	// The redraw's own frame (the one that adds `main`), not the focus frame after it.
	const redraw = h.frames().find((f) => f.sf === rebuilt && f.ops.some((op) => op[0] === "add"))!;
	expect(typeof redraw.s).toBe("number");
	h.a.render(); // a background redraw in between must not forget the rebuild
	await h.ev({ ev: "error", s: redraw.s, msg: "malformed f body: again" });
	expect(h.a.screen.surface.id).toBe(rebuilt);
	expect(h.a.syncLost).toBe(true);
	// A second report of the same failed redraw still does not loop.
	await h.ev({ ev: "error", msg: "malformed f body: again" });
	expect(h.a.screen.surface.id).toBe(rebuilt);
});

test("a rejected redraw and its ack in one read still stop and report", async () => {
	const h = await hub();
	await h.ev({ ev: "error", s: 1, msg: "malformed f body: x" });
	const rebuilt = h.a.screen.surface.id;
	const last = h.frames().findLast((f) => f.sf === rebuilt)!.s;
	await h.evs({ ev: "error", msg: "malformed f body: again" }, { ev: "ack", s: last });
	expect(h.a.screen.surface.id).toBe(rebuilt);
	expect(h.a.syncLost).toBe(true);
});

test("typed emoji reach the draft whole, even split over two reads", async () => {
	const h = await hub();
	const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
	// A tty hands over bytes; a read can end inside a character's UTF-8 sequence.
	const bytes = Buffer.from(`a\u{1F440}b${family}`);
	await h.type(bytes.subarray(0, 3), bytes.subarray(3, 9), bytes.subarray(9));
	expect(h.a.s.drafts[h.a.s.selected].text).toBe(`a\u{1F440}b${family}`);
});

test("Alt+B and Option+Left move one word left", async () => {
	const h = await hub();
	const draft = () => h.a.s.drafts[h.a.s.selected].text;
	await h.type("one two three", "\x1bb", "X");
	expect(draft()).toBe("one two Xthree");
	await h.type("\x1b[1;3D", "\x1b[1;3D", "Y");
	expect(draft()).toBe("one Ytwo Xthree");
});

test("Alt+F and Option+Right move one word right", async () => {
	const h = await hub();
	const draft = () => h.a.s.drafts[h.a.s.selected].text;
	await h.type("one two three", "\x01", "\x1bf", "X");
	expect(draft()).toBe("oneX two three");
	await h.type("\x1b[1;3C", "\x1b[1;3C", "Y");
	expect(draft()).toBe("oneX two threeY");
});

test("Alt+Backspace deletes the word left, and the spaces before it", async () => {
	const h = await hub();
	const draft = () => h.a.s.drafts[h.a.s.selected].text;
	await h.type("one two three", "\x1b\x7f");
	expect(draft()).toBe("one two ");
	await h.type("\x1b\x7f", "!");
	expect(draft()).toBe("one !");
});

test("a frame never carries a lone surrogate", async () => {
	const h = await hub();
	h.a.s.drafts[h.a.s.selected].text = "\uD83D draft";
	h.a.render();
	expect(h.out()).not.toContain("\\ud83d");
	expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(h.out())).toBe(false);
});

test("queued and delivered sends show once each, with their status", async () => {
	const h = await hub();
	const bot = h.a.s.selected;
	const at = new Date().toISOString();
	h.a.outbox.push(
		{ clientId: "c-queued", botId: bot, text: "later please", attachments: [], createdAt: at, phase: "queued" },
		{ clientId: "c-done", botId: bot, text: "already in", attachments: [], createdAt: at, phase: "delivered" },
	);
	h.a.s.feed.push({ id: "c-done", botId: bot, author: "You", side: "end", text: "already in", createdAt: at, receipt: "delivered" });
	h.a.render();
	const messages = byKind(h.tree(), "message");
	// A repeated key goes out as `<key>-1`, so a second copy would still be found here.
	const queued = messages.filter((m) => /\.message-c-queued(-\d+)?$/.test(m.id));
	const done = messages.filter((m) => /\.message-c-done(-\d+)?$/.test(m.id));
	expect(queued.length).toBe(1);
	expect(queued[0]!.p?.status).toBe("Queued");
	expect(done.length).toBe(1);
	expect(done[0]!.p?.status).toBe("Delivered");
});
