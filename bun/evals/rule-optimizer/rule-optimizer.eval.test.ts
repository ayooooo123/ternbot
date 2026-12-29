// Deterministic eval for optimize-rules.ts: feed filter, correction regex and proposal validation.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { apply, corrections, MAX, ownerLines, ruleHash, validate, type OwnerLine } from "../../optimize-rules";
import ds from "./dataset.json";

const FEEDS = join(import.meta.dir, "feeds");
const NOW = Date.parse(ds.now);
const planted = Object.values(ds.planted as Record<string, string[]>).flat();

type Report = { recall: number; precision: number; leaked: string[]; outOfWindow: string[]; pass: boolean };

export function grade(filter: (l: OwnerLine[]) => OwnerLine[]): Report {
  const lines = ownerLines(FEEDS, NOW, ds.days);
  const got = new Set(lines.map((l) => l.id));
  const picked = new Set(filter(lines).map((l) => l.id));
  const hit = planted.filter((id) => picked.has(id)).length;
  const recall = hit / planted.length;
  const precision = picked.size ? hit / picked.size : 0;
  const leaked = ds.ignored.filter((id) => got.has(id));
  const outOfWindow = ds.old.filter((id) => got.has(id));
  const pass = recall >= ds.thresholds.recall && precision >= ds.thresholds.precision && !leaked.length && !outOfWindow.length;
  return { recall, precision, leaked, outOfWindow, pass };
}

test("filter meets recall 100% and precision >= 0.6, no forwards, window respected", () => {
  const r = grade(corrections);
  expect(r).toMatchObject({ leaked: [], outOfWindow: [], pass: true });
  expect(r.recall).toBe(1);
});

function refIds(ref: string): string[] {
  const [key, sub] = ref.split(".");
  const v = (ds as Record<string, unknown>)[key];
  return (sub ? (v as Record<string, string[]>)[sub] : v) as string[]; // dataset.json shape is fixed above
}
for (const c of ds.cases)
  test(`case ${c.id}`, () => {
    const lines = ownerLines(FEEDS, NOW, ds.days);
    const got = new Set(lines.map((l) => l.id));
    const picked = new Set(corrections(lines).map((l) => l.id));
    const ids = refIds(c.ref);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      if (c.kind === "planted") expect(picked.has(id)).toBe(true);
      else if (c.kind === "oneoff") expect(got.has(id)).toBe(true);
      else expect(got.has(id)).toBe(false);
    }
  });

test("grader fails a broken correction regex", () => {
  const broken = (ls: OwnerLine[]) => ls.filter((l) => /\bnever\b/i.test(l.text));
  expect(grade(broken).pass).toBe(false);
});

test("validate caps at MAX and drops invented evidence", () => {
  const lines = ownerLines(FEEDS, NOW, ds.days);
  const g = ds.planted as Record<string, string[]>;
  const ok = (ev: string[], count = ev.length) => ({ rule: "Do the thing.", target: "insights/primary.md", evidence: ev, count });
  const raw = [
    ok(g.parallel, 4), ok(g["no-confirm"]), ok(g["home-path"]), ok(g["bun-covered"], 1), ok([g.parallel[0], g.parallel[1]], 2),
    ok(["fake1", "fake2"], 9), // invented ids only
    ok([g.parallel[0], "fake3"], 9), // one real id
    { ...ok(g.parallel, 8), target: "../AGENTS.md" },
    ok(ds.old.slice(0, 2), 9), // outside window
    ok([g["no-confirm"][0], "fake9", g["no-confirm"][1]], 20), // top-ranked: survives, fake id stripped
  ];
  const out = validate(raw, lines);
  expect(out.length).toBe(MAX);
  const known = new Set(lines.map((l) => l.id));
  for (const p of out) for (const id of p.evidence) expect(known.has(id)).toBe(true);
  // The count is the number of checked ids, never the model's claim (the "20x" entry has 2 real ids).
  expect(out[0]).toMatchObject({ evidence: g.parallel.slice(0, 3), count: 4 });
  for (const p of out) expect(p.count).toBeLessThanOrEqual(raw.find((r) => r.evidence[0] === p.evidence[0])!.evidence.length);
  expect(validate([ok([g["no-confirm"][0], "fake9", g["no-confirm"][1]], 20)], lines)[0].count).toBe(2);
});

test("apply writes only the approved rule, only inside insights (broken binding is refused)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ro-apply-"));
  mkdirSync(join(dir, "insights"));
  const a = { rule: "Rule A.", target: "insights/primary.md", evidence: [], count: 2 };
  const file = join(dir, "p.json");
  writeFileSync(file, JSON.stringify([a]));
  const approved = ruleHash(a);
  // A later run rewrote the file: the old card's hash no longer matches, so nothing is written.
  writeFileSync(file, JSON.stringify([{ ...a, rule: "Rule B." }]));
  expect(() => apply(file, 0, approved, dir)).toThrow("does not match");
  writeFileSync(file, JSON.stringify([a]));
  expect(apply(file, 0, approved, dir)).toBe("added to insights/primary.md");
  expect(readFileSync(join(dir, "insights/primary.md"), "utf8")).toContain("- Rule A.");
  const out = { ...a, target: "../AGENTS.md" };
  writeFileSync(file, JSON.stringify([out]));
  expect(() => apply(file, 0, ruleHash(out), dir)).toThrow("outside insights");
});
