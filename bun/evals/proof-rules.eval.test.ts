// Meta-eval: turns recurring proof-review verdicts into checks over every bun/evals/*/ folder.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const evalsDir = import.meta.dir;

/** Returns problems for one eval folder; empty means it follows the proof rules. */
export function checkEvalFolder(dir: string): string[] {
	const name = dir.split("/").pop();
	const problems: string[] = [];
	const readme = join(dir, "README.md");
	if (!existsSync(readme)) problems.push(`${name}: missing README.md`);
	else if (!/threshold|\d+(?:\.\d+)?\s*%|[<>]=?\s*\d/i.test(readFileSync(readme, "utf8"))) problems.push(`${name}: README.md names no threshold`);
	const tests = readdirSync(dir).filter(f => f.endsWith(".eval.test.ts"));
	if (!tests.length) problems.push(`${name}: no *.eval.test.ts`);
	else if (!tests.some(f => /\b(?:test|it)(?:\.\w+)?\(\s*(["'`])[^"'`]*(?:broken|mutat)/i.test(readFileSync(join(dir, f), "utf8"))))
		problems.push(`${name}: no test named with 'broken' or 'mutat' (negative control)`);
	const dataset = join(dir, "dataset.json");
	if (existsSync(dataset)) {
		let data: unknown;
		try { data = JSON.parse(readFileSync(dataset, "utf8")); } catch { problems.push(`${name}: dataset.json is not valid JSON`); return problems; }
		const cases = Array.isArray(data) ? data : data && typeof data === "object" && "cases" in data ? data.cases : undefined;
		if (!Array.isArray(cases) || !cases.length) problems.push(`${name}: dataset.json has no cases`);
		else {
			const seen = new Set<unknown>();
			for (const [i, c] of cases.entries()) {
				const id = c && typeof c === "object" && "id" in c ? c.id : undefined;
				if (id === undefined || id === null || id === "") problems.push(`${name}: case ${i} has no id`);
				else if (seen.has(id)) problems.push(`${name}: duplicate case id ${String(id)}`);
				seen.add(id);
			}
		}
	}
	return problems;
}

const folders = readdirSync(evalsDir).filter(f => statSync(join(evalsDir, f)).isDirectory());

describe("proof rules: every eval can fail and never passes on missing input", () => {
	test("at least one eval folder exists", () => expect(folders.length).toBeGreaterThan(0));
	for (const f of folders) test(f, () => expect(checkEvalFolder(join(evalsDir, f))).toEqual([]));
});

test("broken folder (no README, no negative control, empty dataset) is rejected", () => {
	const dir = join(mkdtempSync(join(tmpdir(), "proof-rules-")), "bad-eval");
	mkdirSync(dir);
	writeFileSync(join(dir, "bad-eval.eval.test.ts"), 'test("works", () => {});');
	writeFileSync(join(dir, "dataset.json"), '{"cases":[]}');
	const problems = checkEvalFolder(dir);
	expect(problems).toContain("bad-eval: missing README.md");
	expect(problems.some(p => p.includes("negative control"))).toBe(true);
	expect(problems).toContain("bad-eval: dataset.json has no cases");
	writeFileSync(join(dir, "dataset.json"), '[{"id":"a"},{"id":"a"}]');
	expect(checkEvalFolder(dir)).toContain("bad-eval: duplicate case id a");
});

test("a verdict binds exact bytes: approval decisions are keyed by a sha256 fingerprint", () => {
	const gate = readFileSync(join(evalsDir, "..", "gate.ts"), "utf8");
	expect(gate).toMatch(/type Decision = \{[^}]*\bkey: string/);
	expect(gate).toMatch(/fingerprint = [^\n]*createHash\('sha256'\)/);
	expect(gate).toMatch(/key === key && c\.state === 'approved'|decisions\.get\(fingerprint\(/);
});
