import { describe, expect, test } from "bun:test";
import { emptyLedgerState, type LedgerRow, type LedgerState } from "./ledger-types.ts";
import { parseCheck, parseProofSpec } from "./promises.ts";
import { computeScore, type ScoreInput } from "./score.ts";

const NOW = new Date("2026-06-15T12:00:00.000Z");
const hoursAgo = (h: number): string => new Date(NOW.getTime() - h * 3_600_000).toISOString();

const explicitRow: LedgerRow = {
	id: "p-0a1b2c3d",
	what: "ship the demo build",
	owner: "builder",
	proof: { kind: "run-done", repo: "acme/demo", workflow: "release.yml" },
	checkAt: hoursAgo(30),
	createdAt: hoursAgo(40),
	source: "explicit",
	sourceRef: "feed-1",
};
const derivedRow: LedgerRow = {
	id: "d-feedbeef",
	what: "answer the review",
	owner: "reviewer",
	proof: { kind: "none" },
	checkAt: hoursAgo(20),
	createdAt: hoursAgo(26),
	source: "derived",
	sourceRef: "feed-2",
};

function input(over: Partial<ScoreInput> & { state?: LedgerState } = {}): ScoreInput {
	return { now: NOW, days: 7, state: emptyLedgerState(), rows: [explicitRow, derivedRow], ownerMessages: [], primaryReplies: [], ...over };
}

describe("computeScore", () => {
	test("kept counts only kept events inside the window", () => {
		const state = emptyLedgerState();
		state.events.push(
			{ at: hoursAgo(2), kind: "kept", rowId: explicitRow.id },
			{ at: hoursAgo(24 * 9), kind: "kept", rowId: explicitRow.id },
			{ at: hoursAgo(3), kind: "state", rowId: explicitRow.id, state: "kept" },
		);
		const s = computeScore(input({ state }));
		expect(s.counts.kept).toBe(1);
		expect(s.kept[0]).toEqual({ at: hoursAgo(2), ref: "feed-1", text: "ship the demo build" });
	});

	test("status questions without a recent wake count as asked-first", () => {
		const state = emptyLedgerState();
		state.events.push({ at: hoursAgo(5.5), kind: "kept", rowId: explicitRow.id });
		const s = computeScore(
			input({
				state,
				ownerMessages: [
					{ at: hoursAgo(1), ref: "s.jsonl:10", text: "we have a new build yet?" },
					{ at: hoursAgo(2), ref: "s.jsonl:8", text: "any updates" },
					{ at: hoursAgo(5), ref: "s.jsonl:5", text: "any updates" },
					{ at: hoursAgo(3), ref: "s.jsonl:7", text: "please rename the folder" },
				],
			}),
		);
		expect(s.askedFirst.map((m) => m.ref)).toEqual(["s.jsonl:10", "s.jsonl:8"]);
		expect(s.counts.askedFirst).toBe(2);
	});

	test("a wake 30 minutes before a status question means it was not asked first", () => {
		const state = emptyLedgerState();
		state.events.push({ at: hoursAgo(1.5), kind: "overdue", rowId: explicitRow.id });
		const s = computeScore(input({ state, ownerMessages: [{ at: hoursAgo(1), ref: "s.jsonl:3", text: "we have a new build yet?" }] }));
		expect(s.counts.askedFirst).toBe(0);
	});

	test("explicit overdue rows and admitted wrong claims count as corrected; derived rows do not", () => {
		const state = emptyLedgerState();
		state.events.push(
			{ at: hoursAgo(4), kind: "overdue", rowId: explicitRow.id },
			{ at: hoursAgo(4), kind: "no-proof", rowId: derivedRow.id },
			{ at: hoursAgo(4), kind: "overdue", rowId: derivedRow.id },
		);
		const s = computeScore(
			input({
				state,
				primaryReplies: [
					{ at: hoursAgo(1), ref: "s.jsonl:20", text: "I told you the build was being made, but it hasn't started." },
					{ at: hoursAgo(2), ref: "s.jsonl:18", text: "The build is being made now." },
				],
			}),
		);
		expect(s.counts.corrected).toBe(2);
		expect(s.corrected.map((c) => c.ref)).toEqual(["feed-1", "s.jsonl:20"]);
	});
});

describe("parseProofSpec", () => {
	test("round-trips all five kinds", () => {
		expect(parseProofSpec("pr:acme/demo#42")).toEqual({ kind: "pr-merged", repo: "acme/demo", pr: 42 });
		expect(parseProofSpec("ci:acme/demo@main")).toEqual({ kind: "ci-green", repo: "acme/demo", ref: "main" });
		expect(parseProofSpec("ci:acme/demo@0123abcd")).toEqual({ kind: "ci-green", repo: "acme/demo", ref: "0123abcd" });
		expect(parseProofSpec("run:acme/demo/release-ffi.yml")).toEqual({ kind: "run-done", repo: "acme/demo", workflow: "release-ffi.yml" });
		expect(parseProofSpec("file:/tmp/out/app.bin")).toEqual({ kind: "file-exists", path: "/tmp/out/app.bin" });
		expect(parseProofSpec("file:/tmp/out/app.bin:1024")).toEqual({ kind: "file-exists", path: "/tmp/out/app.bin", minBytes: 1024 });
		expect(parseProofSpec("none")).toEqual({ kind: "none" });
	});

	test("rejects bad specs", () => {
		for (const bad of ["", "pr:acme#1", "pr:acme/demo#0", "pr:acme/demo#x", "ci:acme/demo", "run:acme/demo/release", "file:relative/path", "url:https://example.test", "nothing"]) {
			expect(() => parseProofSpec(bad)).toThrow();
		}
	});
});

describe("parseCheck", () => {
	test("handles relative units and ISO", () => {
		expect(parseCheck("30m", NOW)).toBe("2026-06-15T12:30:00.000Z");
		expect(parseCheck("2h", NOW)).toBe("2026-06-15T14:00:00.000Z");
		expect(parseCheck("1d", NOW)).toBe("2026-06-16T12:00:00.000Z");
		expect(parseCheck("2026-06-20T09:15:00Z", NOW)).toBe("2026-06-20T09:15:00.000Z");
	});

	test("rejects bad specs", () => {
		for (const bad of ["", "soon", "0h", "5w", "2026-13-45T99:00:00Z"]) expect(() => parseCheck(bad, NOW)).toThrow();
	});
});
