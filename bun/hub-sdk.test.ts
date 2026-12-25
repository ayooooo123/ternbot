import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { Session } from "@stencil-hq/tern";

// The Hub reads and writes only a scratch state folder here; registry.ts reads TERNBOT_DIR
// as it loads, so hub.ts is imported only after it is set.
process.env.TERNBOT_DIR = mkdtempSync(join(tmpdir(), "hub-sdk-test-"));
const { TernBotHubApp } = await import("./hub.ts");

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
async function hub() {
	const input = Object.assign(new EventEmitter(), { isTTY: true, isRaw: false, setRawMode() {}, resume() {}, pause() {} });
	let out = "";
	const output = { isTTY: true, columns: 120, write: (d: Uint8Array | string) => void (out += typeof d === "string" ? d : Buffer.from(d).toString()) };
	const session = new Session(input, output, { exitHooks: false });
	const ready = session.handshake();
	input.emit("data", `\x1b_tsp;r;${JSON.stringify(HELLO)}\x1b\\`);
	expect(await ready).toBe(true);
	const app = new TernBotHubApp();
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
		screen: { surface: { id: string }; rebuild(): void };
		render(): void;
	};
	const frames = (): { sf: string; ops: Op[] }[] =>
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
	await h.ev({ ev: "error", s: 1, op: 0, msg: "unknown id x" });
	// The rejected frame itself reopens the surface and resends the draft; `tree()` rebuilds too.
	expect(h.a.screen.surface.id).not.toBe(before);
	const resent = JSON.stringify(h.frames().filter((f) => f.sf === h.a.screen.surface.id));
	expect(resent).toContain("half a thought");
	const after = byKind(h.tree(), "editor")[0]!;
	expect(after.id).toBe(editor.id);
	expect(after.p?.text).toBe("half a thought");
	expect(h.a.s.drafts[h.a.s.selected].text).toBe("half a thought");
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
