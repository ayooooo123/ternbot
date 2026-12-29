import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { corrections, MAX, ownerLines, validate } from "./optimize-rules";

// Reads (never writes) the live feeds; TERNBOT_DIR stays the temp folder that test-guard requires.
const DIR = process.env.REAL_FEEDS_DIR || join(homedir(), ".omp/agent/ternbot");
const real = existsSync(DIR) ? test : test.skip;

real("reads only the owner's own words from the real feeds, never forwards or pasted reports", () => {
  const lines = ownerLines(DIR);
  expect(lines.length).toBeGreaterThan(0);
  for (const l of lines) expect(l.text).not.toMatch(/^\s*\[(from |Forwarded)/);
});

real("the 7-day window drops older owner lines", () => {
  const all = ownerLines(DIR, Date.now(), 3650);
  const week = ownerLines(DIR);
  expect(all.length).toBeGreaterThan(week.length);
});

real("the correction filter keeps pushback and drops plain asks", () => {
  const lines = ownerLines(DIR, Date.now(), 3650);
  const kept = corrections(lines);
  expect(kept.length).toBeGreaterThan(0);
  expect(kept.length).toBeLessThan(lines.length);
  expect(corrections([{ id: "1", bot: "x", at: "", text: "stop rehearsing and do it in parallel" }])).toHaveLength(1);
  expect(corrections([{ id: "1", bot: "x", at: "", text: "make a logo for the app" }])).toHaveLength(0);
});

test("validate drops invented evidence, single quotes, bad targets, and caps at 3", () => {
  const lines = ["a", "b", "c"].map((id) => ({ id, bot: "primary", at: "2026-12-28", text: id }));
  const good = { rule: "Run independent tracks in parallel.", target: "insights/primary.md", evidence: ["a", "b"], count: 2 };
  const out = validate(
    [
      good, good, good, good,
      { ...good, evidence: ["a", "zz"] },
      { ...good, target: "../AGENTS.md" },
      { ...good, rule: "" },
    ],
    lines,
  );
  expect(out).toHaveLength(MAX);
  expect(validate([{ ...good, evidence: ["a", "zz"] }], lines)).toHaveLength(0);
  expect(validate([{ ...good, target: "../AGENTS.md" }], lines)).toHaveLength(0);
  expect(validate("not json", lines)).toHaveLength(0);
});
