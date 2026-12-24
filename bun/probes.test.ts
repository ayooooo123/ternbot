import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyLedgerState, type LedgerRow, type LedgerState, type Proof } from "./ledger-types.ts";
import { type GhRunner, probeProofs } from "./probes.ts";

const NOW = new Date("2026-03-01T12:00:00Z");
const tmp = mkdtempSync(join(tmpdir(), "probes-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function row(id: string, proof: Proof, createdAt = "2026-03-01T10:00:00Z"): LedgerRow {
	return { id, what: `task ${id}`, owner: "bot-a", proof, checkAt: "2026-03-01T14:00:00Z", createdAt, source: "explicit" };
}

function fakeGh(reply: (args: string[]) => { ok: boolean; stdout: string } | object): { run: GhRunner; calls: string[][] } {
	const calls: string[][] = [];
	const run: GhRunner = async (args) => {
		calls.push(args);
		const r = reply(args);
		return "ok" in r && "stdout" in r ? (r as { ok: boolean; stdout: string }) : { ok: true, stdout: JSON.stringify(r) };
	};
	return { run, calls };
}

const prReply = (args: string[]) =>
	args[1] === "graphql"
		? { data: { r0: { p0: { merged: true, mergedAt: "2026-03-01T11:00:00Z" }, p1: { merged: false, mergedAt: null } }, r1: { p0: { merged: true, mergedAt: "2026-03-01T11:30:00Z" } } } }
		: { ok: false, stdout: "" };

describe("probeProofs", () => {
	test("all PR rows go in one gh graphql call", async () => {
		const rows = [
			row("a", { kind: "pr-merged", repo: "org/one", pr: 1 }),
			row("b", { kind: "pr-merged", repo: "org/one", pr: 2 }),
			row("c", { kind: "pr-merged", repo: "org/two", pr: 3 }),
		];
		const { run, calls } = fakeGh(prReply);
		const { proofs, ghCalls } = await probeProofs(rows, emptyLedgerState(), NOW, run);
		expect(calls.length).toBe(1);
		expect(calls[0].slice(0, 3)).toEqual(["api", "graphql", "-f"]);
		expect(calls[0][3]).toContain("pullRequest(number: 3)");
		expect(proofs["pr:org/one#1"]).toEqual({ met: true, at: "2026-03-01T11:00:00Z", detail: "PR merged" });
		expect(proofs["pr:org/one#2"]).toMatchObject({ met: false });
		expect(proofs["pr:org/two#3"]).toMatchObject({ met: true });
		expect(ghCalls).toEqual([NOW.toISOString()]);
	});

	test("graphql partial error keeps the PRs that resolved", async () => {
		const rows = [row("a", { kind: "pr-merged", repo: "org/one", pr: 1 }), row("b", { kind: "pr-merged", repo: "org/one", pr: 999 })];
		const { run } = fakeGh(() => ({
			ok: false,
			stdout: JSON.stringify({ data: { r0: { p0: { merged: true, mergedAt: "2026-03-01T11:00:00Z" }, p1: null } }, errors: [{ type: "NOT_FOUND" }] }),
		}));
		const { proofs } = await probeProofs(rows, emptyLedgerState(), NOW, run);
		expect(proofs["pr:org/one#1"]).toMatchObject({ met: true });
		expect(proofs["pr:org/one#999"]).toBe("unknown");
	});

	test("invalid repo is unknown and never reaches gh", async () => {
		const { run, calls } = fakeGh(prReply);
		const { proofs } = await probeProofs([row("a", { kind: "pr-merged", repo: 'x") { y } z("', pr: 1 })], emptyLedgerState(), NOW, run);
		expect(calls.length).toBe(0);
		expect(proofs['pr:x") { y } z("#1']).toBe("unknown");
	});

	test("rate limit: last call under 5 min ago omits keys", async () => {
		const prev: LedgerState = { ...emptyLedgerState(), ghCalls: [new Date(NOW.getTime() - 60_000).toISOString()] };
		const { run, calls } = fakeGh(prReply);
		const { proofs, ghCalls } = await probeProofs([row("a", { kind: "pr-merged", repo: "org/one", pr: 1 })], prev, NOW, run);
		expect(calls.length).toBe(0);
		expect("pr:org/one#1" in proofs).toBe(false);
		expect(ghCalls).toEqual(prev.ghCalls);
	});

	test("rate limit: hourly cap omits keys", async () => {
		const ghCallsPrev = Array.from({ length: 20 }, (_, i) => new Date(NOW.getTime() - (10 + i) * 60_000).toISOString());
		const prev: LedgerState = { ...emptyLedgerState(), ghCalls: ghCallsPrev };
		const { run, calls } = fakeGh(prReply);
		const { proofs } = await probeProofs([row("a", { kind: "ci-green", repo: "org/one", ref: "main" })], prev, NOW, run);
		expect(calls.length).toBe(0);
		expect("ci:org/one@main" in proofs).toBe(false);
	});

	test("calls older than an hour are trimmed and do not count", async () => {
		const prev: LedgerState = { ...emptyLedgerState(), ghCalls: Array(30).fill(new Date(NOW.getTime() - 2 * 3600_000).toISOString()) };
		const { run, calls } = fakeGh(prReply);
		const { ghCalls } = await probeProofs([row("a", { kind: "pr-merged", repo: "org/one", pr: 1 })], prev, NOW, run);
		expect(calls.length).toBe(1);
		expect(ghCalls).toEqual([NOW.toISOString()]);
	});

	test("failed gh call is unknown for its keys only", async () => {
		const rows = [
			row("a", { kind: "ci-green", repo: "org/one", ref: "main" }),
			row("b", { kind: "run-done", repo: "org/one", workflow: "release.yml" }),
		];
		const { run } = fakeGh((args) =>
			args[0] === "api" ? { ok: false, stdout: "" } : [{ status: "completed", conclusion: "success", createdAt: "2026-03-01T11:00:00Z", url: "u" }],
		);
		const { proofs } = await probeProofs(rows, emptyLedgerState(), NOW, run);
		expect(proofs["ci:org/one@main"]).toBe("unknown");
		expect(proofs["run:org/one/release.yml"]).toMatchObject({ met: true, at: "2026-03-01T11:00:00Z" });
	});

	test("ci-green needs every run success and total > 0", async () => {
		const cases: Array<[object, boolean]> = [
			[{ total_count: 0, check_runs: [] }, false],
			[
				{
					total_count: 2,
					check_runs: [
						{ status: "completed", conclusion: "success", completed_at: "2026-03-01T11:00:00Z" },
						{ status: "completed", conclusion: "failure", completed_at: "2026-03-01T11:01:00Z" },
					],
				},
				false,
			],
			[
				{
					total_count: 2,
					check_runs: [
						{ status: "completed", conclusion: "success", completed_at: "2026-03-01T11:00:00Z" },
						{ status: "in_progress", conclusion: null, completed_at: null },
					],
				},
				false,
			],
			[
				{
					total_count: 2,
					check_runs: [
						{ status: "completed", conclusion: "success", completed_at: "2026-03-01T11:00:00Z" },
						{ status: "completed", conclusion: "skipped", completed_at: "2026-03-01T11:05:00Z" },
					],
				},
				true,
			],
		];
		for (const [reply, met] of cases) {
			const { run, calls } = fakeGh(() => reply);
			const { proofs } = await probeProofs([row("a", { kind: "ci-green", repo: "org/one", ref: "main" })], emptyLedgerState(), NOW, run);
			expect(calls[0][1]).toBe("repos/org/one/commits/main/check-runs?per_page=100");
			const r = proofs["ci:org/one@main"];
			expect(r).not.toBe("unknown");
			expect(r !== "unknown" && r.met).toBe(met);
			if (met) expect(r).toMatchObject({ at: "2026-03-01T11:05:00Z" });
		}
	});

	test("run-done ignores runs created before the row", async () => {
		const runs = [
			{ status: "completed", conclusion: "success", createdAt: "2026-03-01T09:00:00Z", url: "old" },
			{ status: "completed", conclusion: "failure", createdAt: "2026-03-01T11:00:00Z", url: "new" },
		];
		const { run, calls } = fakeGh(() => runs);
		const { proofs } = await probeProofs([row("a", { kind: "run-done", repo: "org/one", workflow: "release.yml" })], emptyLedgerState(), NOW, run);
		expect(calls[0]).toContain("release.yml");
		expect(proofs["run:org/one/release.yml"]).toMatchObject({ met: false });
	});

	test("kept, dropped and no-proof rows are not probed", async () => {
		const rows = [
			row("k", { kind: "pr-merged", repo: "org/one", pr: 1 }),
			row("d", { kind: "ci-green", repo: "org/one", ref: "main" }),
			{ ...row("x", { kind: "run-done", repo: "org/one", workflow: "w.yml" }), dropped: true },
			row("n", { kind: "none" }),
		];
		const prev: LedgerState = {
			...emptyLedgerState(),
			states: { k: { state: "kept", at: NOW.toISOString() }, d: { state: "dropped", at: NOW.toISOString() } },
		};
		const { run, calls } = fakeGh(prReply);
		const { proofs } = await probeProofs(rows, prev, NOW, run);
		expect(calls.length).toBe(0);
		expect(proofs).toEqual({});
	});

	test("file-exists uses the filesystem", async () => {
		const big = join(tmp, "big.bin");
		const small = join(tmp, "small.bin");
		writeFileSync(big, Buffer.alloc(100));
		writeFileSync(small, Buffer.alloc(5));
		const rows = [
			row("a", { kind: "file-exists", path: big, minBytes: 50 }),
			row("b", { kind: "file-exists", path: small, minBytes: 50 }),
			row("c", { kind: "file-exists", path: join(tmp, "missing") }),
		];
		const { run, calls } = fakeGh(prReply);
		const { proofs } = await probeProofs(rows, emptyLedgerState(), NOW, run);
		expect(calls.length).toBe(0);
		expect(proofs[`file:${big}`]).toMatchObject({ met: true });
		expect(proofs[`file:${small}`]).toMatchObject({ met: false });
		expect(proofs[`file:${join(tmp, "missing")}`]).toMatchObject({ met: false });
	});
});
