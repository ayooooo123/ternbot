import { expect, test } from "bun:test";
import type { CatchupItem } from "./catchup.ts";
import { catchupRow } from "./hub.ts";

type N = { k: string; p?: Record<string, unknown>; c?: N[] };
const walk = (n: N): N[] => [n, ...(n.c ?? []).flatMap(walk)];

const needs: CatchupItem = {
	key: "k1",
	fingerprint: "f",
	kind: "needs",
	botId: "alpha",
	project: "Alpha",
	sourceId: "s",
	sourceAt: "2026-03-10T12:00:00Z",
	text: "Alpha: pick a name",
	defaultText: "keep the old one",
	answers: [{ label: "Yes", reply: "yes" }, { label: "No", reply: "no" }],
};

test("a needs row with answers is one truncated line with only Open", () => {
	const nodes = walk(catchupRow(needs) as N);
	const buttons = nodes.filter((n) => n.k === "button");
	expect(buttons.map((b) => b.p?.actions)).toEqual([{ click: "cu:open:k1" }]);
	const texts = nodes.filter((n) => n.k === "text");
	expect(texts).toHaveLength(1);
	expect(texts[0].p).toMatchObject({ lines: 1, truncate: "end" });
});

test("a row with a source URL opens it through href", () => {
	const nodes = walk(catchupRow({ ...needs, sourceUrl: "https://example.test/pr/1" }) as N);
	expect(nodes.find((n) => n.k === "button")?.p?.href).toBe("https://example.test/pr/1");
});
