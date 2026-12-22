import { expect, test } from "bun:test";
import { assignTreeIds, reconcileRegions, type TspNode } from "./tsp.ts";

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
