#!/usr/bin/env bun
// Nightly rule optimizer, run by hand: finds owner corrections that repeat in the last 7 days of Hub feeds and
// proposes at most 3 rules, each as an approval card. Nothing is written until the owner approves a card.
//
//   bun optimize-rules.ts            dry run: print tonight's candidates
//   bun optimize-rules.ts --propose  send each candidate as a draft_for_approval card
//   bun optimize-rules.ts apply <file.json> <n>   append proposal n to its target (the card's approved command)
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

const DIR = process.env.TERNBOT_DIR || join(homedir(), ".omp/agent/ternbot");
const AGENTS = join(homedir(), ".omp/agent/AGENTS.md");
const DAY = 86_400_000;
export const MAX = 3;

export type OwnerLine = { id: string; bot: string; at: string; text: string };
export type Proposal = { rule: string; target: string; evidence: string[]; count: number };

// Owner turns pushing back, repeating an order or correcting a fact. Pasted reports and forwards are not his words.
const CORRECTION =
  /\b(no[,.!]|not |don'?t|do not|stop|again|already|i said|i told|why (did|are|is|do)|wrong|instead|should(n'?t)?|always|never|from now on|by default|you (make|decide)|in parallel|parallel|use .+ as|that'?s not|still)\b/i;
const PASTED = /^\s*(\[from |\[Forwarded|```|<)/;

export function ownerLines(dir = DIR, now = Date.now(), days = 7): OwnerLine[] {
  const out: OwnerLine[] = [];
  for (const f of readdirSync(dir)) {
    if (!/^feed-.*-end\.json$/.test(f)) continue;
    let rows: unknown;
    try { rows = JSON.parse(readFileSync(join(dir, f), "utf8")); } catch { continue; }
    if (!Array.isArray(rows)) continue;
    for (const r of rows as Array<Record<string, unknown> | null>) {
      const author = String(r?.author || "");
      const text = String(r?.text || "").trim();
      if (!author.startsWith("You")) continue;
      const at = String(r?.createdAt || "");
      if (!(now - Date.parse(at) <= days * DAY)) continue;
      if (!text || PASTED.test(text) || text.length > 1500) continue;
      out.push({ id: String(r?.id), bot: author.split("@")[1]?.trim() || "primary", at, text });
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

export const corrections = (lines: OwnerLine[]) => lines.filter((l) => CORRECTION.test(l.text));

export function existingRules(dir = DIR): string {
  const ins = join(dir, "insights");
  const parts = existsSync(ins) ? readdirSync(ins).map((f) => `## insights/${f}\n${readFileSync(join(ins, f), "utf8")}`) : [];
  if (existsSync(AGENTS)) parts.push(`## AGENTS.md\n${readFileSync(AGENTS, "utf8")}`);
  return parts.join("\n");
}

// Keeps only proposals that cite real owner lines from at least 2 turns, target an insights file, and fit the cap.
export function validate(raw: unknown, lines: OwnerLine[]): Proposal[] {
  const byId = new Map(lines.map((l) => [l.id, l]));
  const list = Array.isArray(raw) ? raw : [];
  const ok: Proposal[] = [];
  for (const p of list as Array<Record<string, unknown> | null>) {
    const evidence = [...new Set((Array.isArray(p?.evidence) ? p.evidence : []).map(String))].filter((id) => byId.has(id));
    const target = String(p?.target || "");
    const rule = String(p?.rule || "").trim().replace(/\s+/g, " ");
    if (evidence.length < 2 || !rule || rule.length > 300) continue;
    if (!/^insights\/[a-z0-9-]+\.md$/.test(target)) continue;
    // The count shown to the owner is the number of checked lines, never the model's own number.
    ok.push({ rule, target, evidence: evidence.slice(0, 3), count: evidence.length });
  }
  return ok.sort((a, b) => b.count - a.count).slice(0, MAX);
}

const PROMPT = (cands: OwnerLine[], rules: string) => `You group an owner's repeated corrections to his AI bots.
Below: EXISTING RULES, then OWNER LINES (id | bot | date | text). Find mistakes he corrected at least twice.
Skip any that an existing rule already covers. Skip one-off task details. Return ONLY a JSON array, at most ${MAX} items, best first:
[{"rule":"one imperative line, under 200 chars","target":"insights/<bot>.md (one bot) or insights/primary.md (all bots)","evidence":["<id>","<id>"],"count":<number of lines in the group>}]
Return [] if nothing repeats.

EXISTING RULES:
${rules}

OWNER LINES:
${cands.map((l) => `${l.id} | ${l.bot} | ${l.at.slice(0, 10)} | ${l.text.replace(/\s+/g, " ").slice(0, 400)}`).join("\n")}`;

function group(cands: OwnerLine[], rules: string): unknown {
  const model = process.env.OPTIMIZER_MODEL || "anthropic/claude-sonnet-5-6";
  const r = spawnSync("omp", ["--model", model, "--no-tools", "-p", PROMPT(cands, rules)], { encoding: "utf8", maxBuffer: 1 << 24, timeout: 600_000 });
  const m = (r.stdout || "").match(/\[[\s\S]*\]/);
  if (!m) throw new Error(`grouping gave no JSON: ${(r.stderr || r.stdout || "").slice(0, 300)}`);
  return JSON.parse(m[0]);
}

// Binds an approval to the exact target and rule text the card showed.
export const ruleHash = (p: Pick<Proposal, "rule" | "target">) => createHash("sha256").update(`${p.target}\n${p.rule}`).digest("hex");

// Appends proposal n only if it still matches the approved hash and its target is an insights file inside dir.
export function apply(file: string, n: number, hash: string, dir = DIR): string {
  const p: Proposal | undefined = JSON.parse(readFileSync(file, "utf8"))[n];
  if (!p || ruleHash(p) !== hash) throw new Error("proposal does not match the approved card");
  const base = resolve(dir, "insights");
  const target = resolve(dir, p.target);
  if (!/^insights\/[a-z0-9-]+\.md$/.test(p.target) || !target.startsWith(base + sep)) throw new Error(`target outside insights: ${p.target}`);
  if (existsSync(target) && readFileSync(target, "utf8").includes(p.rule)) return "already there";
  appendFileSync(target, `\n- ${p.rule}\n`);
  return `added to ${p.target}`;
}

const quote = (l: OwnerLine) => `"${l.text.replace(/\s+/g, " ").slice(0, 160)}" (${l.at.slice(0, 10)}, to @${l.bot})`;

function main(argv: string[]) {
  if (argv[0] === "apply") return console.log(apply(argv[1], Number(argv[2]), argv[3]));
  const lines = ownerLines();
  const cands = corrections(lines);
  const props = validate(group(cands, existingRules()), lines);
  const byId = new Map(lines.map((l) => [l.id, l]));
  console.log(`${lines.length} owner lines in 7 days, ${cands.length} corrections, ${props.length} proposals`);
  // One file per run, so a later run never changes what an earlier card points at.
  const file = join(DIR, `rule-proposals-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  if (argv.includes("--propose")) writeFileSync(file, JSON.stringify(props, null, 2));
  props.forEach((p, i) => {
    const ev = p.evidence.map((id) => `  - ${quote(byId.get(id)!)}`).join("\n");
    const card = `Add to ${p.target}:\n- ${p.rule}\n\nYou said (${p.count}x this week):\n${ev}`;
    console.log(`\n#${i + 1} ${card}`);
    if (!argv.includes("--propose")) return;
    const args = ["--action", `rule for ${p.target}`, "--draft", card, "--command", `bun ${import.meta.path} apply ${file} ${i} ${ruleHash(p)}`];
    const r = spawnSync("draft_for_approval", args, { stdio: "inherit" });
    if (r.error || r.status !== 0) {
      // draft_for_approval exists only inside an agent's shell; print the call so that agent can send it.
      console.error(`card not sent (${r.error?.message || `exit ${r.status}`}); run: draft_for_approval ${args.map((a) => JSON.stringify(a)).join(" ")}`);
      process.exitCode = 1;
    }
  });
}

if (import.meta.main) main(process.argv.slice(2));
