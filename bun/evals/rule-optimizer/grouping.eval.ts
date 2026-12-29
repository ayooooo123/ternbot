#!/usr/bin/env bun
// Manual eval (not in `bun run evals`, calls a model via omp): runs the grouping step N=10 times on the fixed feeds and
// reports how often each of the 3 uncovered planted groups is proposed, with a Wilson 95% interval.
//   bun evals/rule-optimizer/grouping.eval.ts
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { corrections, MAX, ownerLines, validate } from "../../optimize-rules";
import ds from "./dataset.json";

const N = 10;
const FEEDS = join(import.meta.dir, "feeds");
const model = process.env.OPTIMIZER_MODEL || "anthropic/claude-sonnet-5-6";
const lines = ownerLines(FEEDS, Date.parse(ds.now), ds.days);
const cands = corrections(lines);
const rules = `## insights/primary.md\n${readFileSync(join(FEEDS, "insights/primary.md"), "utf8")}`;

// Fixed copy of the optimizer prompt so the eval does not drift with the script.
const prompt = `You group an owner's repeated corrections to his AI bots.
Below: EXISTING RULES, then OWNER LINES (id | bot | date | text). Find mistakes he corrected at least twice.
Skip any that an existing rule already covers. Skip one-off task details. Return ONLY a JSON array, at most ${MAX} items, best first:
[{"rule":"one imperative line, under 200 chars","target":"insights/<bot>.md (one bot) or insights/primary.md (all bots)","evidence":["<id>","<id>"],"count":<number of lines in the group>}]
Return [] if nothing repeats.

EXISTING RULES:
${rules}

OWNER LINES:
${cands.map((l) => `${l.id} | ${l.bot} | ${l.at.slice(0, 10)} | ${l.text.replace(/\s+/g, " ").slice(0, 400)}`).join("\n")}`;

function wilson(k: number, n: number, z = 1.96): [number, number] {
  const p = k / n, d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

const groups = ds.planted as Record<string, string[]>;
const uncovered = Object.keys(groups).filter((g) => g !== ds.covered);
const hits: Record<string, number> = Object.fromEntries([...uncovered, ds.covered].map((g) => [g, 0]));
for (let i = 0; i < N; i++) {
  const r = spawnSync("omp", ["--model", model, "--no-tools", "-p", prompt], { encoding: "utf8", maxBuffer: 1 << 24, timeout: 600_000 });
  const m = (r.stdout || "").match(/\[[\s\S]*\]/);
  let raw: unknown = [];
  try { raw = m ? JSON.parse(m[0]) : []; } catch {}
  const props = validate(raw, lines);
  // A group is hit when one proposal cites at least 2 of its planted ids.
  for (const g of Object.keys(hits))
    if (props.some((p) => p.evidence.filter((id) => groups[g].includes(id)).length >= 2)) hits[g]++;
  console.log(`run ${i + 1}/${N}: ${props.length} proposals`);
}
const total = uncovered.reduce((s, g) => s + hits[g], 0);
for (const g of uncovered) console.log(`${g}: ${hits[g]}/${N}  95% CI [${wilson(hits[g], N).map((x) => x.toFixed(2)).join(", ")}]`);
console.log(`uncovered hit rate: ${total}/${N * uncovered.length}  95% CI [${wilson(total, N * uncovered.length).map((x) => x.toFixed(2)).join(", ")}]`);
console.log(`covered group (${ds.covered}) wrongly proposed: ${hits[ds.covered]}/${N}`);
