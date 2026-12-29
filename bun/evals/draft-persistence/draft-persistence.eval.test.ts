// Eval: composer drafts and unsent (inbox) messages survive a Hub restart byte-for-byte, none duplicated.
// Fixed dataset, deterministic grader, no randomness. Threshold: 100% (see README.md).
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Draft, loadSavedDrafts, savedDrafts } from "../../hub.ts";
import { loadInbox, pushInbox, settleInbox } from "../../inbox.ts";
import { TERNBOT_DIR } from "../../registry.ts";
import type { TernBotAttachment } from "../../types.ts";
import dataset from "./dataset.json";

type Text = string | { repeat: string; times: number };
type AttRef = string | { name: string; missing: true };
interface Case {
	id: string;
	drafts?: Record<string, { text: Text; cursor: number; attachments?: AttRef[] }>;
	inbox?: Record<string, { text: Text; attachments?: AttRef[] }[]>;
	settle?: Record<string, string[]>;
	expectCursor?: Record<string, number>;
}
type Restore = (raw: unknown) => Record<string, Draft>;

const THRESHOLD = 1.0;
const cases = dataset.cases as Case[];
const ROOT = join(TERNBOT_DIR, "evals-draft-persistence");

const text = (t: Text) => (typeof t === "string" ? t : t.repeat.repeat(t.times));
const same = (a: string, b: string) => Buffer.from(a, "utf8").equals(Buffer.from(b, "utf8"));

function attachments(dir: string, refs: AttRef[] = []): { all: TernBotAttachment[]; kept: TernBotAttachment[] } {
	const all: TernBotAttachment[] = [];
	const kept: TernBotAttachment[] = [];
	for (const r of refs) {
		const name = typeof r === "string" ? r : r.name;
		const a: TernBotAttachment = { path: join(dir, name), name, mimeType: "application/octet-stream", size: 3, kind: "file" };
		all.push(a);
		if (typeof r === "string") {
			writeFileSync(a.path, "abc");
			kept.push(a);
		}
	}
	return { all, kept };
}

/** Runs one case through save -> restart (fresh read of the same dir) -> restore; returns failures. */
function grade(c: Case, restore: Restore): string[] {
	const fails: string[] = [];
	const dir = join(ROOT, c.id);
	mkdirSync(dir, { recursive: true });

	// Drafts: same shape and path discipline as Hub saveState/loadSavedState.
	const live: Record<string, Draft> = {};
	const want: Record<string, { text: string; cursor: number; attachments: TernBotAttachment[] }> = {};
	for (const [bot, d] of Object.entries(c.drafts ?? {})) {
		const t = text(d.text);
		const { all, kept } = attachments(dir, d.attachments);
		live[bot] = { text: t, cursor: d.cursor, revision: 7, attachments: all, undo: [] };
		if (t || kept.length) want[bot] = { text: t, cursor: c.expectCursor?.[bot] ?? d.cursor, attachments: kept };
	}
	const statePath = join(dir, "hub-state.json");
	writeFileSync(statePath, JSON.stringify({ drafts: savedDrafts(live) }));
	const saved: unknown = JSON.parse(readFileSync(statePath, "utf8"));
	const got = restore(saved && typeof saved === "object" && "drafts" in saved ? saved.drafts : undefined);
	const gotKeys = Object.keys(got).sort();
	if (gotKeys.join() !== Object.keys(want).sort().join()) fails.push(`draft bots ${gotKeys} != ${Object.keys(want)}`);
	for (const [bot, w] of Object.entries(want)) {
		const g = got[bot];
		if (!g) continue;
		if (!same(g.text, w.text)) fails.push(`draft ${bot} text differs (${g.text.length} vs ${w.text.length} chars)`);
		if (g.cursor !== w.cursor) fails.push(`draft ${bot} cursor ${g.cursor} != ${w.cursor}`);
		if (JSON.stringify(g.attachments) !== JSON.stringify(w.attachments)) fails.push(`draft ${bot} attachments differ`);
	}

	// Unsent messages: durable inbox on disk; settle = sent and arrived.
	for (const [bot, msgs] of Object.entries(c.inbox ?? {})) {
		const key = `${c.id}-${bot}`;
		const expected = msgs.map((m, i) => ({
			id: `${key}-${i}`,
			from: "owner",
			text: text(m.text),
			attachments: attachments(dir, m.attachments).all,
			attribution: "user" as const,
			match: text(m.text),
			at: "2026-01-01T00:00:00.000Z",
		}));
		for (const e of expected) pushInbox(key, e);
		for (const s of c.settle?.[bot] ?? []) {
			const i = expected.findIndex((e) => e.match === s);
			if (!settleInbox(key, s) || i < 0) fails.push(`inbox ${bot} could not settle "${s}"`);
			else expected.splice(i, 1);
		}
		const after = loadInbox(key); // restart: fresh read from disk
		const ids = after.map((e) => e.id);
		if (new Set(ids).size !== ids.length) fails.push(`inbox ${bot} has duplicates`);
		if (after.length !== expected.length) fails.push(`inbox ${bot} has ${after.length} entries, want ${expected.length}`);
		expected.forEach((e, i) => {
			const g = after[i];
			if (!g || g.id !== e.id || !same(g.text, e.text) || JSON.stringify(g.attachments) !== JSON.stringify(e.attachments))
				fails.push(`inbox ${bot}[${i}] differs`);
		});
	}
	return fails;
}

function run(restore: Restore) {
	const results = cases.map((c) => ({ id: c.id, fails: grade(c, restore) }));
	return { results, passRate: results.filter((r) => r.fails.length === 0).length / results.length };
}

describe("eval: draft-persistence", () => {
	test("dataset is fixed and big enough", () => {
		expect(cases.length).toBeGreaterThanOrEqual(20);
		expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
	});

	test(`current code meets threshold ${THRESHOLD * 100}%`, () => {
		const { results, passRate } = run(loadSavedDrafts);
		expect(results.filter((r) => r.fails.length)).toEqual([]);
		expect(passRate).toBeGreaterThanOrEqual(THRESHOLD);
	});

	test("grader fails a broken restore that drops the last line", () => {
		const broken: Restore = (raw) => {
			const out = loadSavedDrafts(raw);
			for (const d of Object.values(out)) d.text = d.text.includes("\n") ? d.text.slice(0, d.text.lastIndexOf("\n")) : d.text;
			return out;
		};
		const { results, passRate } = run(broken);
		expect(passRate).toBeLessThan(THRESHOLD);
		expect(results.find((r) => r.id === "newlines")?.fails.length).toBeGreaterThan(0);
	});
});
