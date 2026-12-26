import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { loadRegistry, loadThread, readRuntimeRecord, SESSIONS_DIR } from "./registry.ts";
import type { TernBotFeedItem } from "./types.ts";

export interface CatchupThread {
	botId: string;
	name: string;
	icon: string;
	state: string;
	activity?: string;
	/** When `state` was recorded; a state recorded after `now` is unknown for that `now`. */
	stateAt?: string;
	cwd?: string;
	items: TernBotFeedItem[];
}

/** What reached Primary: bot reports relayed by the hub and Primary's final replies to the owner. */
export interface PrimaryLog {
	reports: Array<{ botId: string; at: string }>;
	finals: Array<{ at: string; text: string }>;
	/** Untagged "[from @hub] …" reports (bots using `send primary`); matched to a bot by content. */
	hubNotes?: Array<{ at: string; text: string }>;
}

export interface CatchupInput {
	now: Date;
	threads: CatchupThread[];
	primaryLog?: PrimaryLog;
	lastLooked?: string;
	seen?: Record<string, string>;
	dismissed?: Record<string, string>;
	snoozed?: Record<string, string>;
}

export type CatchupKind = "needs" | "dropped" | "moving" | "done";
export type CatchupStatus = "waiting" | "answered" | "approved-not-started" | "started-blocked" | "tried-failed" | "not-passed-on" | "no-reply";

export interface CatchupItem {
	key: string;
	fingerprint: string;
	kind: CatchupKind;
	botId: string;
	project: string;
	sourceId: string;
	sourceAt: string;
	/** One short plain sentence, "Project: outcome". */
	text: string;
	question?: string;
	defaultText?: string;
	answers?: Array<{ label: string; reply: string }>;
	sourceUrl?: string;
	approvedBy?: { at: string; sourceId: string; excerpt: string };
	status?: CatchupStatus;
	stage?: { done: number; total: number; label: string };
}

export interface Catchup {
	needs: CatchupItem[];
	dropped: CatchupItem[];
	moving: CatchupItem[];
	done: CatchupItem[];
}

export const CATCHUP_ROW_CAP = 6;

const HOUR = 3_600_000;
const ASK_HEADER = /^\**\s*(waiting on you|your decision|needs you|decision needed)/i;
const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/;
const APPROVAL = /approved by|owner approval|\bapproved\b/i;
/** Segment-level approval and hold words (rule A). */
const SEG_GO = /\b(yes|go|approved?|approval|merge it|do it|cut|start)\b/i;
const SEG_HOLD = /\b(hold|wait|waits|do not|don'?t|leave|draft|not yet)\b/i;
/** A go that waits for other work to land is not a standing approval. */
const SEG_CONDITIONAL = /\bonce\b.{0,120}?\b(land|lands|landed|merged?|ready|fixed)\b/i;
/** A Primary forward relaying another bot's words, not the owner's. */
const BOT_RELAY = /^\s*(?:\[Forwarded[^\]]*\]\s*)?From @[\w-]+/i;
const MERGED_PR = /\bmerged\b/i;
const MERGED_NOT = /\bmerged\s+(?:the\s+)?(?:new\s+)?(?:latest\s+)?main\s+into\b|\bhalf merged\b/i;
const RELEASED = /\b(v\d+(?:\.\d+)+[\w.-]*|ffi-[\w.*-]+)\b[^.]*\breleased\b|\breleased\s+(v\d+(?:\.\d+)+[\w.-]*|ffi-[\w.*-]+)/i;
const INSTALLED = /\binstalled\b/i;
/** Negated or future outcomes ("not merged or installed", "will be released") are not results. */
const OUTCOME_NOT = /\b(not|never|no|will|once|until)\b|n't\b|\bwhat is installed\b/i;
const NOT_DONE = /\bis open\b|\bopened\b|\bdraft\b|\bwaiting\b|\bstarting\b|^\s*(i'm|i am|now |next:)/i;
const FAILED = /\bfail(ed|s|ure)?\b|\brolled back\b|\brollback\b|\brevert(ed)?\b|\babort(ed)?\b/i;
/** "blocked on X", "stuck behind X", "waiting for X": the clause after it is the reason. */
const BLOCKED = /\b(?:blocked|stuck|held up)\b(?:\s+(?:on|by|behind|until|because(?: of)?))?\s+([^.;\n]{3,60})|\bwaiting (?:on|for)\s+([^.;\n]{3,60})/i;
const WH_QUESTION = /^(who|what|which|when|where|why|how)\b/i;
const URL_RE = /https?:\/\/[^\s)<>\]"'`]+/;
const ACTIONS = new Set(
	"redeploy deploy release ffi merge install publish rollback restart migrate upgrade tag".split(" "),
);
const STOP = new Set(
	"about after again ahead approve approved could default going other owner please right should still their there these thing things those today waiting which where would yes".split(
		" ",
	),
);
const GENERIC_DIRS = new Set(["", "projects", "src", "code", "work", "repos", "dev", "ternbot"]);
const PROJECT_WORDS: Record<string, string> = { peartube: "PearTube", ifunny: "iFunny", ternbot: "TernBot", yt: "YT" };
/** Role suffixes in bot or folder names that are not part of the product name. */
const ROLE_WORDS = new Set("dev coder manager research autoresearch builder bot agent".split(" "));

function stripMd(s: string): string {
	return s
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\*\*|__|`|^#+\s*/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/** Plain owner-facing text: no URLs, SHAs, report labels, @agent names, markdown or raw activity. */
function plain(s: string): string {
	return stripMd(s)
		.replace(new RegExp(URL_RE.source, "g"), "")
		.replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/gi, "")
		.replace(/\b(BLUF|SBAR)\b:?/g, "")
		.replace(/@[A-Za-z0-9_][\w-]*/g, "")
		.replace(/\brunning wait\b/gi, "")
		.replace(/\(\s*\)/g, "")
		.replace(/\s+([,.;:!?])/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

function firstSentence(md: string): string {
	const s = stripMd(md.split("\n").find((l) => l.trim()) ?? "");
	const dot = s.indexOf(". ");
	return dot >= 0 ? s.slice(0, dot + 1) : s;
}

function fingerprint(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function slug(s: string): string {
	return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "x";
}

function clip(s: string, n: number): string {
	return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** Product-style label: known words keep their casing, trailing role words drop. */
function productLabel(s: string): string {
	const toks = s.split(/[-_\s]+/).filter(Boolean);
	while (toks.length > 1 && ROLE_WORDS.has(toks.at(-1)!.toLowerCase())) toks.pop();
	return toks.map((w) => PROJECT_WORDS[w.toLowerCase()] ?? w[0].toUpperCase() + w.slice(1)).join(" ");
}

/** Human project label: the bot's working folder name, else its name. */
export function projectFor(botId: string, cwd?: string, name?: string): string {
	const dir = cwd && cwd !== homedir() ? basename(cwd) : "";
	return productLabel(GENERIC_DIRS.has(dir.toLowerCase()) ? name || botId : dir);
}

function make(
	kind: CatchupKind,
	th: CatchupThread,
	src: TernBotFeedItem,
	slugText: string,
	text: string,
	extra: Partial<CatchupItem> = {},
): CatchupItem {
	const t = clip(plain(text), 90);
	const sourceUrl = URL_RE.exec(src.text ?? "")?.[0];
	return {
		key: `${kind}:${th.botId}:${src.id}:${slug(slugText)}`,
		fingerprint: fingerprint(t),
		kind,
		botId: th.botId,
		project: projectFor(th.botId, th.cwd, th.name),
		sourceId: src.id,
		sourceAt: src.createdAt,
		text: t,
		...(sourceUrl ? { sourceUrl } : {}),
		...extra,
	};
}

const ms = (iso: string) => Date.parse(iso) || 0;
const byTime = (a: TernBotFeedItem, b: TernBotFeedItem) => ms(a.createdAt) - ms(b.createdAt);
const isOwnerTyped = (it: TernBotFeedItem) => /^You\s*(→|->)/.test(it.author);
const isPrimaryFwd = (it: TernBotFeedItem) => /^@primary\s*(→|->)/.test(it.author);

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** Local time words relative to now: "14:05", "last night", "yesterday", or a weekday. */
function when(iso: string, now: Date): string {
	const d = new Date(iso);
	const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
	const days = Math.round((day(now) - day(d)) / (24 * HOUR));
	if (days <= 0) return hhmm(d);
	if (days === 1) return now.getTime() - d.getTime() > 8 * HOUR && (d.getHours() >= 18 || d.getHours() < 6) ? "last night" : "yesterday";
	return d.toLocaleDateString("en-US", { weekday: "short" });
}

/** Clock time for "your <time> ask": HH:MM within a day, else time words. */
function stamp(iso: string, now: Date): string {
	return now.getTime() - ms(iso) < 24 * HOUR ? hhmm(new Date(iso)) : when(iso, now);
}

interface Ask {
	/** True when the bot gave the ask a short bold label. */
	labeled?: boolean;
	label: string;
	question: string;
	body: string;
	defaultText?: string;
}

function parseAsks(text: string): Ask[] {
	const lines = text.split("\n");
	const asks: Ask[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		if (/^\*\*\s*your decision.*\?\s*\*\*$/i.test(line) || /^\*\*\s*your decision[^*]*\*\*.*\?$/i.test(line)) {
			const q = stripMd(line);
			asks.push({ label: "Your decision", question: q, body: q.replace(/^your decision:?\s*/i, "") });
			continue;
		}
		if (!ASK_HEADER.test(line)) continue;
		let j = i + 1;
		while (j < lines.length && !lines[j].trim()) j++;
		for (; j < lines.length; j++) {
			const m = BULLET.exec(lines[j]);
			if (!m) break;
			asks.push(parseBullet(m[1]));
		}
		i = j - 1;
	}
	return asks;
}

function parseBullet(raw: string): Ask {
	let body = raw;
	let defaultText: string | undefined;
	const d = /\bDefault:\s*(.*)$/i.exec(body);
	if (d) {
		defaultText = stripMd(d[1]) || undefined;
		body = body.slice(0, d.index);
	}
	let label = "";
	const lm = /^\*\*([^*]+?):?\*\*:?\s*(.*)$/.exec(body.trim());
	if (lm) {
		label = lm[1].replace(/:$/, "").trim();
		body = lm[2];
	}
	let q = stripMd(body).replace(/[.\s]+$/, "");
	if (!q.endsWith("?")) q += "?";
	if (!label) label = clip(q.replace(/\?$/, ""), 40);
	return { labeled: !!lm, label, question: lm ? `${label}: ${q}` : q, body: q, defaultText };
}

const prNumbers = (s: string) => new Set(s.match(/(?<![\w-])#\d+/g) ?? []);
// One subject, three names: the engine release is the native (ffi) release.
const words = (s: string) =>
	s
		.toLowerCase()
		.replace(/\b(?:engine|ffi)[\s-]+release\b/g, "native release")
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
const distinctive = (s: string) => new Set(words(s).filter((w) => w.length >= 5 && !STOP.has(w) && !ACTIONS.has(w)));
const actionOf = (s: string) => words(s).find((w) => ACTIONS.has(w));

function shares<T>(a: Set<T>, b: Set<T>): number {
	let n = 0;
	for (const t of a) if (b.has(t)) n++;
	return n;
}

/** Same item: same PR number when either names one; else the same action word plus a shared repo/host word. */
function sameTopic(a: string, b: string): boolean {
	const na = prNumbers(a);
	const nb = prNumbers(b);
	if (na.size || nb.size) return shares(na, nb) > 0;
	const act = actionOf(a);
	return !!act && words(b).includes(act) && shares(distinctive(a), distinctive(b)) > 0;
}

/** An owner or Primary message answers an ask unless it names a different PR. */
function answers(msg: string, ask: string): boolean {
	const nm = prNumbers(msg);
	return nm.size === 0 || shares(nm, prNumbers(ask)) > 0;
}

function covers(final: string, project: string, reply: TernBotFeedItem): boolean {
	if (final.toLowerCase().includes(project.toLowerCase())) return true;
	return shares(distinctive(final), distinctive(firstSentence(reply.text))) >= 2;
}

/** Short action name for an ask: its bold label when short, else its PR number and action word. */
function askAction(ask: Ask): string {
	const pr = [...prNumbers(`${ask.label} ${ask.body}`)][0];
	const act = actionOf(`${ask.label} ${ask.body}`);
	let a: string;
	if (ask.labeled && ask.label.length <= 30 && !/^your decision$/i.test(ask.label)) {
		a = /^#\d+$/.test(ask.label) && act ? `${ask.label} ${act}` : ask.label;
	} else a = [pr, act].filter(Boolean).join(" ") || "decision";
	// "ffi" is build jargon: the owner knows it as the engine.
	a = a.replace(/\bffi(?:-[\w.*-]+)?\b/gi, "engine");
	// Lower-case a leading capitalised word ("Redeploy" -> "redeploy"), keep acronyms.
	return /^[A-Z][a-z]/.test(a) ? a[0].toLowerCase() + a.slice(1) : a;
}

/** Owner-origin message split into segments: lines, bullets, numbered items. */
function segments(text: string): string[] {
	return text
		.split(/\n|;\s+/)
		// "do not block / wait for / hold X" pushes X forward; it is neither a hold nor a go.
		// "do not come back to ask" and "without asking" push it forward too.
		.map((s) =>
			stripMd(s)
				.replace(/\b(?:do not|don'?t|never)\s+(?:block|hold|wait|delay)\w*/gi, "")
				.replace(/\b(?:do not|don'?t|never)\s+(?:come back (?:to|and) )?ask\w*(?: again)?|\bwithout asking\b/gi, ""),
		)
		.filter(Boolean);
}

/**
 * Rule A for one owner-origin message: the segment that approves this topic, `null` when a
 * segment on this topic holds it (cancelling earlier approvals), else undefined.
 */
function approvalVerdict(msg: TernBotFeedItem, topic: string): string | null | undefined {
	if (BOT_RELAY.test(msg.text)) return undefined;
	const segs = segments(msg.text).filter((s) => sameTopic(topic, s));
	if (segs.some((s) => SEG_HOLD.test(s) && !SEG_GO.test(s))) return null;
	if (!isOwnerTyped(msg) && !APPROVAL.test(msg.text)) return undefined;
	return segs.find((s) => SEG_GO.test(s) && !SEG_HOLD.test(s) && !SEG_CONDITIONAL.test(s));
}

/** Structured outcome from a bot's final reply; never raw prose. */
function outcome(text: string): string | undefined {
	for (const s of stripMd(text).split(/\n|(?<=[.!])\s+/)) {
		if (OUTCOME_NOT.test(s)) continue;
		if (MERGED_PR.test(s) && !MERGED_NOT.test(s)) {
			const nums = [...prNumbers(s)].slice(0, 2);
			if (nums.length) return nums.length === 1 ? `PR ${nums[0]} merged` : `PRs ${nums.join(" and ")} merged`;
		}
		const rel = RELEASED.exec(s);
		if (rel) {
			const tag = rel[1] ?? rel[2];
			return /^ffi-/i.test(tag) ? "engine release published" : `${tag} released`;
		}
		if (INSTALLED.test(s) && !NOT_DONE.test(s)) return "build installed";
	}
	return undefined;
}

export function computeCatchup(input: CatchupInput): Catchup {
	const now = input.now.getTime();
	// Replay safety: nothing dated after `now` exists yet.
	const past = (it: TernBotFeedItem) => ms(it.createdAt) <= now;
	const seen = input.seen ?? {};
	const primary = input.threads.find((t) => t.botId === "primary");
	const threadReports = (primary?.items ?? []).filter((it) => it.side === "end" && past(it));
	const logReports = (input.primaryLog?.reports ?? []).filter((p) => ms(p.at) <= now);
	const finals = (input.primaryLog?.finals ?? []).filter((f) => ms(f.at) <= now);
	const hubNotes = (input.primaryLog?.hubNotes ?? []).filter((n) => ms(n.at) <= now);
	let needs: CatchupItem[] = [];
	const dropped: CatchupItem[] = [];
	const moving: CatchupItem[] = [];
	let done: CatchupItem[] = [];
	const movingProjects = new Set<string>();

	for (const th of input.threads) {
		if (th.botId === "primary") continue; // Primary coordinates; it is not a project.
		const project = projectFor(th.botId, th.cwd, th.name);
		// A runtime state recorded after `now` says nothing about `now`.
		const state = th.stateAt && ms(th.stateAt) > now ? "unknown" : th.state;
		const items = th.items.filter(past).sort(byTime);
		const ends = items.filter((it) => it.side === "end");
		const replies = items.filter((it) => it.side === "start");
		// Only owner or Primary messages count as answers; peer-bot mail does not.
		const ownerEnds = ends.filter((e) => isOwnerTyped(e) || isPrimaryFwd(e));
		const lastEnd = ownerEnds.at(-1);

		if (state === "working" && !movingProjects.has(project)) {
			movingProjects.add(project);
			const src = items.at(-1) ?? ({ id: "none", createdAt: input.now.toISOString(), text: "" } as TernBotFeedItem);
			moving.push(make("moving", th, src, "working", `${project}: working`));
		}

		// Done: structured outcomes from final replies only (last before the next owner message, or before going idle).
		const since = input.lastLooked ? ms(input.lastLooked) : now - 12 * HOUR;
		let perBot = 0;
		for (let i = items.length - 1; i >= 0 && perBot < 2; i--) {
			const r = items[i];
			if (ms(r.createdAt) <= since) break;
			if (r.side !== "start") continue;
			const next = items[i + 1];
			const final = next ? ownerEnds.includes(next) : state !== "working" && state !== "unknown";
			if (!final) continue;
			const o = outcome(r.text);
			if (!o) continue;
			done.push(make("done", th, r, "done", `${project}: ${o}`));
			perBot++;
		}

		const approvalIds = new Set<string>();
		const recentOwner = ownerEnds.filter((e) => now - ms(e.createdAt) <= 36 * HOUR);
		const askReply = [...replies].reverse().find((r) => parseAsks(r.text).length);
		if (askReply) {
			for (const ask of parseAsks(askReply.text)) {
				const topic = `${ask.label} ${ask.question}`;
				const action = askAction(ask);
				const isThisAsk = (r: TernBotFeedItem) => parseAsks(r.text).some((a) => sameTopic(topic, `${a.label} ${a.question}`));
				const raised = replies.find(isThisAsk) ?? askReply;
				// Latest segment-scoped owner approval within 36h, even if it predates the ask (owner-initiated).
				let approval: TernBotFeedItem | undefined;
				// First go of the unbroken run of approvals: the owner has waited since then.
				let firstApproval: TernBotFeedItem | undefined;
				let seg: string | undefined;
				// Rule B via Primary: a forward segment stating the owner approved this action and it failed / rolled back.
				let failNote: { msg: TernBotFeedItem; seg: string } | undefined;
				for (const e of recentOwner) {
					const v = approvalVerdict(e, topic);
					if (v === null) approval = firstApproval = seg = failNote = undefined;
					else if (v) {
						firstApproval ??= e;
						approval = e;
						seg = v;
						failNote = undefined; // A later go supersedes an earlier failure note (same-message note re-set below).
					}
					if (isPrimaryFwd(e) && !BOT_RELAY.test(e.text)) {
						// Past-tense outcome only: "keep a rollback ready" is a plan, not a failure.
						const s = segments(e.text).find(
							// The segment's own first action must be this one: a relay redeploy note that mentions a release is not about the release.
							(x) =>
								sameTopic(topic, x) &&
								actionOf(x) === actionOf(topic) &&
								/\b(failed|rolled back|reverted|aborted)\b/i.test(x) &&
								/\bapproved\b/i.test(x),
						);
						if (s) failNote = { msg: e, seg: s };
					}
				}
				const fn = failNote;
				// The bot starting a new try after the note also supersedes it.
				const retried =
					fn &&
					replies.some(
						(r) =>
							ms(r.createdAt) > ms(fn.msg.createdAt) &&
							!isThisAsk(r) &&
							(prNumbers(topic).size ? shares(prNumbers(topic), prNumbers(r.text)) > 0 : !!actionOf(topic) && words(r.text).includes(actionOf(topic)!)),
					);
				if (failNote && !retried) {
					approvalIds.add(failNote.msg.id);
					const approvedBy = { at: failNote.msg.createdAt, sourceId: failNote.msg.id, excerpt: clip(plain(failNote.seg), 80) };
					dropped.push(make("dropped", th, failNote.msg, ask.label, `${project}: ${action} tried, failed, rolled back`, { status: "tried-failed", approvedBy }));
					continue;
				}
				if (approval && seg) {
					approvalIds.add(approval.id);
					const approvedBy = { at: approval.createdAt, sourceId: approval.id, excerpt: clip(plain(seg), 80) };
					// The bot's own follow-up only needs the same PR, or the same action word when no PR is named.
					// Re-asking the same question is not a start.
					const nums = prNumbers(topic);
					const act = actionOf(topic);
					const later = replies.filter(
						(r) =>
							ms(r.createdAt) > ms(approval.createdAt) &&
							!isThisAsk(r) &&
							(nums.size ? shares(nums, prNumbers(r.text)) > 0 : !!act && words(r.text).includes(act)),
					);
					// "The code did not fail" is not a failure.
					const failed = later.filter((r) => FAILED.test(r.text.replace(/\b(?:did not|didn'?t|does not|doesn'?t|not|never)\s+fail\w*/gi, ""))).at(-1);
					const blocked = later.at(-1) && BLOCKED.exec(stripMd(later.at(-1)!.text));
					if (failed) {
						dropped.push(make("dropped", th, failed, ask.label, `${project}: ${action} tried, failed, rolled back`, { status: "tried-failed", approvedBy }));
					} else if (blocked) {
						const why = clip(plain(blocked[1] ?? blocked[2] ?? ""), 50);
						dropped.push(make("dropped", th, later.at(-1)!, ask.label, `${project}: ${action} started, blocked${why ? `: ${why}` : ""}`, { status: "started-blocked", approvedBy }));
					} else if (!later.length && input.now.getTime() - ms((firstApproval ?? approval).createdAt) >= 2 * HOUR) {
						// A fresh approval gives the bot time to start before it counts as dropped.
						const first = firstApproval ?? approval;
						dropped.push(make("dropped", th, askReply, ask.label, `${project}: ${action} approved ${when(first.createdAt, input.now)}, not started`, { status: "approved-not-started", approvedBy }));
					}
					continue;
				}
				// An owner or Primary message on this subject after the bot first asked answered it, even
				// without a clear verdict: never ask again. Show the row with Open only.
				if (ownerEnds.some((e) => ms(e.createdAt) > ms(askReply.createdAt) && answers(e.text, topic))) continue;
				const onSubject = ownerEnds.filter((e) => ms(e.createdAt) > ms(raised.createdAt) && segments(e.text).some((s) => sameTopic(topic, s)));
				if (onSubject.length) {
					dropped.push(make("dropped", th, onSubject.at(-1)!, ask.label, `${project}: ${action} answered ${when(onSubject.at(-1)!.createdAt, input.now)}, check progress`, { status: "answered" }));
					continue;
				}
				const choices: Array<{ label: string; reply: string }> = [];
				if (!WH_QUESTION.test(ask.body)) choices.push({ label: "Yes, go", reply: `Re ${ask.label}: yes, go ahead.` });
				if (ask.defaultText || choices.length) choices.push({ label: "Not now", reply: `Re ${ask.label}: not now; do not start it.` });
				needs.push(make("needs", th, askReply, ask.label, `${project}: ${action} waiting since ${when(raised.createdAt, input.now)}`, {
					question: ask.question,
					defaultText: ask.defaultText,
					status: "waiting",
					...(choices.length ? { answers: choices } : {}),
				}));
			}
		}
		for (const r of replies) {
			if (!r.approval || ownerEnds.some((e) => ms(e.createdAt) > ms(r.createdAt))) continue;
			const action = stripMd(r.approval.action);
			needs.push(make("needs", th, r, `approval-${action}`, `${project}: draft waiting since ${when(r.createdAt, input.now)}`, {
				question: `Send: ${action}?`,
				status: "waiting",
				answers: [
					{ label: "Send", reply: `Approved: ${action}. Go ahead exactly as drafted.` },
					{ label: "Cancel", reply: `Cancelled: ${action}. Do not do it.` },
				],
			}));
		}

		// Only the latest owner or Primary message can still be open.
		if (!lastEnd) continue;
		const r = replies.filter((x) => ms(x.createdAt) > ms(lastEnd.createdAt)).at(-1);
		if (r) {
			const age = now - ms(r.createdAt);
			const isAsk = !!r.approval || parseAsks(r.text).length > 0;
			if (r.text.trim().length < 40 || age > 36 * HOUR || isAsk || state === "working") continue;
			if (finals.some((f) => ms(f.at) > ms(r.createdAt) && covers(f.text, project, r))) continue;
			let lost: boolean;
			if (isOwnerTyped(lastEnd)) {
				lost = !seen[th.botId] || ms(seen[th.botId]) < ms(r.createdAt);
			} else {
				const from = ms(r.createdAt) - 2 * 60_000;
				const re = new RegExp(`^@${th.botId.replace(/[^a-zA-Z0-9_-]/g, "")}\\s*(→|->)\\s*@primary`);
				const head = r.text.slice(0, 300);
				const nums = prNumbers(head);
				const dw = distinctive(head);
				lost =
					!logReports.some((p) => p.botId === th.botId && ms(p.at) >= from) &&
					!threadReports.some((e) => re.test(e.author) && ms(e.createdAt) >= from) &&
					!hubNotes.some((n) => ms(n.at) >= from && (shares(nums, prNumbers(n.text)) > 0 || shares(dw, distinctive(n.text)) >= 2));
			}
			if (lost) dropped.push(make("dropped", th, r, "not-passed-on", `${project}: answer to your ${stamp(lastEnd.createdAt, input.now)} ask not passed on`, { status: "not-passed-on" }));
		} else if (isOwnerTyped(lastEnd) && state !== "working" && state !== "unknown" && !approvalIds.has(lastEnd.id)) {
			const age = now - ms(lastEnd.createdAt);
			if (age > 30 * 60_000 && age < 36 * HOUR) {
				dropped.push(make("dropped", th, lastEnd, "no-reply", `${project}: no reply to your ${stamp(lastEnd.createdAt, input.now)} ask`, { status: "no-reply" }));
			}
		}
	}

	const newest = (a: CatchupItem, b: CatchupItem) => ms(b.sourceAt) - ms(a.sourceAt);
	needs = needs.sort(newest).slice(0, 3);
	done = done.sort(newest).slice(0, 5);
	const visible = (it: CatchupItem) =>
		input.dismissed?.[it.key] !== it.fingerprint && !(input.snoozed?.[it.key] && ms(input.snoozed[it.key]) > now);
	return {
		needs: needs.filter(visible),
		dropped: dropped.sort(newest).filter(visible),
		moving: moving.filter(visible),
		done: done.filter(visible),
	};
}

export function catchupRows(c: Catchup, showAll: boolean): { rows: CatchupItem[]; hidden: number; collapsed: boolean; summary: string } {
	// Moving and Done wait behind "Show all"; the title line carries the working count.
	const n = c.moving.length;
	const moving = showAll ? c.moving : [];
	// Needs and Dropped lead; Done waits behind "Show all" so the card stays short on a phone.
	const all = [...c.needs, ...c.dropped, ...moving, ...(showAll ? c.done : [])];
	const rows = showAll ? all : all.slice(0, CATCHUP_ROW_CAP);
	const collapsed = c.needs.length === 0 && c.dropped.length === 0;
	const parts = [
		collapsed ? "Nothing needs you" : "",
		c.needs.length ? `${c.needs.length} need${c.needs.length === 1 ? "s" : ""} you` : "",
		c.dropped.length ? `${c.dropped.length} dropped` : "",
		c.moving.length ? `${c.moving.length} moving` : "",
		c.done.length ? `${c.done.length} done` : "",
	].filter(Boolean);
	const total = c.needs.length + c.dropped.length + n + c.done.length;
	return { rows, hidden: total - rows.length, collapsed, summary: parts.join(" · ") };
}

/** Header icon for the catch-up card; hygiene uses HYGIENE_ICON so the two never share a glyph. */
export const CATCHUP_ICON = "inbox";
export const HYGIENE_ICON = "memory";

/** What a row's Open does: follow the linked PR or page, else jump to the bot's chat. */
export type CatchupOpen = { kind: "url"; href: string } | { kind: "bot"; botId: string };

export function catchupOpenTarget(item: CatchupItem): CatchupOpen {
	return item.sourceUrl ? { kind: "url", href: item.sourceUrl } : { kind: "bot", botId: item.botId };
}

/** Rows grouped by bot, newest bot first, newest item first within a bot. */
export function catchupByBot(rows: CatchupItem[]): Array<{ botId: string; project: string; items: CatchupItem[] }> {
	const groups = new Map<string, { botId: string; project: string; items: CatchupItem[] }>();
	const newest = [...rows].sort((a, b) => b.sourceAt.localeCompare(a.sourceAt));
	for (const it of newest) {
		const g = groups.get(it.botId);
		if (g) g.items.push(it);
		else groups.set(it.botId, { botId: it.botId, project: it.project, items: [it] });
	}
	return [...groups.values()];
}

const REPORT_RE = /^\[from @hub\] \[from @([A-Za-z0-9_-]+)\]/;
let logCache: { path: string; size: number; mtimeMs: number; log: PrimaryLog } | null = null;

export function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((p) => p?.type === "text" && typeof p.text === "string")
		.map((p) => p.text as string)
		.join("\n");
}

/** Parse the Primary session JSONL; cached by file size and mtime. */
export function readPrimaryLog(path: string): PrimaryLog {
	let st: { size: number; mtimeMs: number };
	try {
		st = statSync(path);
	} catch {
		return { reports: [], finals: [] };
	}
	if (logCache && logCache.path === path && logCache.size === st.size && logCache.mtimeMs === st.mtimeMs) return logCache.log;
	const log: PrimaryLog = { reports: [], finals: [], hubNotes: [] };
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.includes("[from @hub]") && !line.includes('"stopReason":"stop"')) continue;
		let rec: { type?: string; timestamp?: string; message?: { role?: string; content?: unknown; stopReason?: string } };
		try {
			rec = JSON.parse(line);
		} catch {
			continue;
		}
		const m = rec.message;
		if (rec.type !== "message" || !m || !rec.timestamp) continue;
		if (m.role === "user") {
			const text = messageText(m.content).trimStart();
			const bot = REPORT_RE.exec(text)?.[1];
			if (bot) log.reports.push({ botId: bot, at: rec.timestamp });
			else if (text.startsWith("[from @hub]")) log.hubNotes!.push({ at: rec.timestamp, text: text.slice(0, 2000) });
		} else if (m.role === "assistant" && m.stopReason === "stop") {
			const parts = Array.isArray(m.content) ? m.content : [];
			if (parts.some((p) => /tool/i.test(String(p?.type)))) continue;
			const text = messageText(m.content);
			if (text) log.finals.push({ at: rec.timestamp, text });
		}
	}
	logCache = { path, size: st.size, mtimeMs: st.mtimeMs, log };
	return log;
}

export function defaultPrimaryJsonl(sessionId: string): string | undefined {
	const dir = join(SESSIONS_DIR, "primary");
	try {
		const f = readdirSync(dir).find((n) => n.endsWith(`_${sessionId}.jsonl`));
		return f ? join(dir, f) : undefined;
	} catch {
		return undefined;
	}
}

export function loadCatchupInput(opts: {
	now?: Date;
	lastLooked?: string;
	seen?: Record<string, string>;
	dismissed?: Record<string, string>;
	snoozed?: Record<string, string>;
	/** Primary session JSONL; defaults to the live Primary session. */
	primaryJsonl?: string;
}): CatchupInput {
	const reg = loadRegistry();
	const bots = [
		{ botId: "primary", name: "Primary", icon: "", sessionId: reg.primary.sessionId, cwd: undefined as string | undefined },
		...Object.values(reg.bots).map((b) => ({ botId: b.id, name: b.name, icon: b.icon, sessionId: b.sessionId, cwd: b.cwd })),
	];
	const read = (sid: string, side: TernBotFeedItem["side"]) => {
		try {
			return loadThread(sid, side);
		} catch {
			return [];
		}
	};
	let primarySid = reg.primary.sessionId;
	const threads: CatchupThread[] = bots.map((b) => {
		const rt = readRuntimeRecord(b.botId);
		if (b.botId === "primary" && rt?.sessionId) primarySid = rt.sessionId;
		const sids = new Set([b.sessionId]);
		if (rt?.threadSessionId) sids.add(rt.threadSessionId);
		const byId = new Map<string, TernBotFeedItem>();
		for (const sid of sids) for (const it of [...read(sid, "end"), ...read(sid, "start")]) byId.set(it.id, it);
		return {
			botId: b.botId,
			name: b.name,
			icon: b.icon,
			state: rt?.state ?? "offline",
			stateAt: rt?.updatedAt,
			activity: rt?.activity,
			cwd: b.cwd,
			items: [...byId.values()],
		};
	});
	const path = opts.primaryJsonl ?? defaultPrimaryJsonl(primarySid);
	return {
		now: opts.now ?? new Date(),
		threads,
		primaryLog: path ? readPrimaryLog(path) : undefined,
		lastLooked: opts.lastLooked,
		seen: opts.seen,
		dismissed: opts.dismissed,
		snoozed: opts.snoozed,
	};
}
