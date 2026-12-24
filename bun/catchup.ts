import { createHash } from "node:crypto";
import { loadRegistry, loadThread, readRuntimeRecord } from "./registry.ts";
import type { TernBotFeedItem } from "./types.ts";

export interface CatchupThread {
	botId: string;
	name: string;
	icon: string;
	state: string;
	activity?: string;
	items: TernBotFeedItem[];
}

export interface CatchupInput {
	now: Date;
	threads: CatchupThread[];
	lastLooked?: string;
	seen?: Record<string, string>;
	dismissed?: Record<string, string>;
	snoozed?: Record<string, string>;
}

export type CatchupKind = "needs" | "dropped" | "moving" | "done";

export interface CatchupItem {
	key: string;
	fingerprint: string;
	kind: CatchupKind;
	botId: string;
	sourceId: string;
	sourceAt: string;
	text: string;
	question?: string;
	defaultText?: string;
	answers?: Array<{ label: string; reply: string }>;
	url?: string;
	stage?: { done: number; total: number; label: string };
}

export interface Catchup {
	needs: CatchupItem[];
	dropped: CatchupItem[];
	moving: CatchupItem[];
	done: CatchupItem[];
}

const HOUR = 3_600_000;
const ASK_HEADER = /^\**\s*(waiting on you|your decision|needs you|decision needed)/i;
const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/;
/** The owner's short name as relayed prompts spell it ("APPROVED BY <name>"); optional, never stored in the repo. */
const OWNER = (process.env.TERNBOT_OWNER_NAME ?? "").replace(/[^A-Za-z0-9]/g, "");
const APPROVAL = /owner approval|\bapproved\b/i;
const OWNER_MENTION = new RegExp(`\\bowner\\b${OWNER ? `|\\b${OWNER}\\b` : ""}`, "i");
const DONE_WORDS = /\b(merged|released|shipped|done|installed|fixed|is open)\b/i;
const URL_RE = /https?:\/\/[^\s)<>\]"'`]+/;
const STOP = new Set(
	"the and you may must start for its new now from with this that your default not don i me will can should after".split(" "),
);

function stripMd(s: string): string {
	return s
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\*\*|__|`/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function firstSentence(md: string): string {
	const plain = stripMd(md.split("\n").find((l) => l.trim()) ?? "");
	const dot = plain.indexOf(". ");
	const s = dot >= 0 ? plain.slice(0, dot + 1) : plain;
	return s.length > 140 ? `${s.slice(0, 139)}…` : s;
}

function fingerprint(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function slug(s: string): string {
	return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "x";
}

function clip(s: string, n = 140): string {
	return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function make(
	kind: CatchupKind,
	botId: string,
	src: TernBotFeedItem,
	slugText: string,
	text: string,
	extra: Partial<CatchupItem> = {},
): CatchupItem {
	const t = clip(text);
	return {
		key: `${kind}:${botId}:${src.id}:${slug(slugText)}`,
		fingerprint: fingerprint(t),
		kind,
		botId,
		sourceId: src.id,
		sourceAt: src.createdAt,
		text: t,
		...extra,
	};
}

const ms = (iso: string) => Date.parse(iso) || 0;
const byTime = (a: TernBotFeedItem, b: TernBotFeedItem) => ms(a.createdAt) - ms(b.createdAt);
const isOwnerTyped = (it: TernBotFeedItem) => /^You\s*(→|->)/.test(it.author);
/** Primary forwards on the owner's behalf, so its relays count as the owner's asks. */
const isOwnerOrigin = (it: TernBotFeedItem) => isOwnerTyped(it) || /^@primary\b/.test(it.author) || OWNER_MENTION.test(it.text);

interface Ask {
	label: string;
	question: string;
	defaultText?: string;
}

function parseAsks(text: string): Ask[] {
	const lines = text.split("\n");
	const asks: Ask[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		if (/^\*\*\s*your decision.*\?\s*\*\*$/i.test(line) || /^\*\*\s*your decision[^*]*\*\*.*\?$/i.test(line)) {
			asks.push({ label: "Your decision", question: stripMd(line) });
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
	return { label, question: lm ? `${label}: ${q}` : q, defaultText };
}

function tokens(s: string): Set<string> {
	const out = new Set<string>();
	for (const w of s.toLowerCase().split(/[^a-z0-9#\-]+/)) {
		if (!w || STOP.has(w)) continue;
		if (w.length >= 3 || /[0-9#-]/.test(w)) out.add(w);
	}
	return out;
}

function overlap(a: Set<string>, b: Set<string>): number {
	let n = 0;
	for (const t of a) if (b.has(t)) n++;
	return n;
}

function stageFor(activity?: string): { done: number; total: number; label: string } {
	const a = (activity ?? "").toLowerCase();
	const done = /think/.test(a) ? 1 : /writ|repl/.test(a) ? 3 : a ? 2 : 1;
	return { done, total: 3, label: activity || "working" };
}

export function computeCatchup(input: CatchupInput): Catchup {
	const now = input.now.getTime();
	const seen = input.seen ?? {};
	const primary = input.threads.find((t) => t.botId === "primary");
	const reports = (primary?.items ?? []).filter((it) => it.side === "end");
	let needs: CatchupItem[] = [];
	const dropped: CatchupItem[] = [];
	const moving: CatchupItem[] = [];
	let done: CatchupItem[] = [];

	for (const th of input.threads) {
		const items = [...th.items].sort(byTime);
		const ends = items.filter((it) => it.side === "end");
		const replies = items.filter((it) => it.side === "start");
		// Only owner or Primary messages count as answers; peer-bot mail does not.
		const lastEnd = ends.filter((e) => isOwnerTyped(e) || /^@primary\s*(→|->)/.test(e.author)).at(-1);
		const answeredAfter = (r: TernBotFeedItem) => !!lastEnd && ms(lastEnd.createdAt) > ms(r.createdAt);

		if (th.state === "working") moving.push(make("moving", th.botId, items.at(-1) ?? ({ id: "none", createdAt: input.now.toISOString() } as TernBotFeedItem), "stage", `@${th.name} ${stageFor(th.activity).label}`, { stage: stageFor(th.activity) }));

		const since = input.lastLooked ? ms(input.lastLooked) : now - 12 * HOUR;
		let perBot = 0;
		for (const r of [...replies].reverse()) {
			if (perBot >= 2 || ms(r.createdAt) <= since) break;
			const url = URL_RE.exec(r.text)?.[0];
			if (!url || !DONE_WORDS.test(r.text)) continue;
			done.push(make("done", th.botId, r, "done", firstSentence(r.text), { url }));
			perBot++;
		}

		if (th.botId === "primary") continue;

		// 1 + 2a: needs from the latest ask reply.
		const askReply = [...replies].reverse().find((r) => parseAsks(r.text).length);
		if (askReply) {
			const approvals = ends.filter((e) => ms(e.createdAt) < ms(askReply.createdAt) && APPROVAL.test(e.text)).map((e) => tokens(e.text));
			for (const ask of parseAsks(askReply.text)) {
				const tk = tokens(ask.question);
				if (approvals.some((a) => overlap(a, tk) >= 2)) {
					dropped.push(make("dropped", th.botId, askReply, ask.label, `Approved earlier, still waiting: ${ask.question}`));
					continue;
				}
				if (answeredAfter(askReply)) continue;
				needs.push(make("needs", th.botId, askReply, ask.label, ask.question, {
					question: ask.question,
					defaultText: ask.defaultText,
					answers: [
						{ label: "Yes, go", reply: `Re ${ask.label}: yes, go ahead.` },
						{ label: "Keep default", reply: `Re ${ask.label}: keep your default.` },
					],
				}));
			}
		}
		for (const r of replies) {
			if (!r.approval || answeredAfter(r)) continue;
			const action = stripMd(r.approval.action);
			needs.push(make("needs", th.botId, r, `approval-${action}`, `Send: ${action}?`, {
				question: `Send: ${action}?`,
				answers: [
					{ label: "Send", reply: `Approved: ${action}. Go ahead exactly as drafted.` },
					{ label: "Cancel", reply: `Cancelled: ${action}. Do not do it.` },
				],
			}));
		}

		// 2b / 2c: only the latest end item can still be open.
		if (!lastEnd || !isOwnerOrigin(lastEnd)) continue;
		const after = replies.filter((r) => ms(r.createdAt) > ms(lastEnd.createdAt));
		const r = after.at(-1);
		if (r) {
			const age = now - ms(r.createdAt);
			const isAsk = !!r.approval || parseAsks(r.text).length > 0;
			if (r.text.trim().length < 40 || age > 36 * HOUR || isAsk || th.state === "working") continue;
			let lost: boolean;
			if (isOwnerTyped(lastEnd)) {
				lost = !seen[th.botId] || ms(seen[th.botId]) < ms(r.createdAt);
			} else {
				const re = new RegExp(`^@${th.botId.replace(/[^a-zA-Z0-9_-]/g, "")}\\s*(→|->)\\s*@primary`);
				lost = !reports.some((e) => re.test(e.author) && ms(e.createdAt) >= ms(r.createdAt) - 60_000);
			}
			if (lost) dropped.push(make("dropped", th.botId, r, "not-passed-on", `@${th.name} answered, not passed on: ${firstSentence(r.text)}`));
		} else if (isOwnerTyped(lastEnd) && th.state !== "working") {
			const age = now - ms(lastEnd.createdAt);
			if (age > 30 * 60_000 && age < 36 * HOUR) {
				dropped.push(make("dropped", th.botId, lastEnd, "no-reply", `No reply yet from @${th.name}: ${stripMd(lastEnd.text).slice(0, 80)}`));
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

export function loadCatchupInput(opts: {
	now?: Date;
	lastLooked?: string;
	seen?: Record<string, string>;
	dismissed?: Record<string, string>;
	snoozed?: Record<string, string>;
}): CatchupInput {
	const reg = loadRegistry();
	const bots = [
		{ botId: "primary", name: "Primary", icon: "", sessionId: reg.primary.sessionId },
		...Object.values(reg.bots).map((b) => ({ botId: b.id, name: b.name, icon: b.icon, sessionId: b.sessionId })),
	];
	const read = (sid: string, side: TernBotFeedItem["side"]) => {
		try {
			return loadThread(sid, side);
		} catch {
			return [];
		}
	};
	const threads: CatchupThread[] = bots.map((b) => {
		const rt = readRuntimeRecord(b.botId);
		const sids = new Set([b.sessionId]);
		if (rt?.threadSessionId) sids.add(rt.threadSessionId);
		const byId = new Map<string, TernBotFeedItem>();
		for (const sid of sids) for (const it of [...read(sid, "end"), ...read(sid, "start")]) byId.set(it.id, it);
		return { botId: b.botId, name: b.name, icon: b.icon, state: rt?.state ?? "offline", activity: rt?.activity, items: [...byId.values()] };
	});
	return { now: opts.now ?? new Date(), threads, lastLooked: opts.lastLooked, seen: opts.seen, dismissed: opts.dismissed, snoozed: opts.snoozed };
}
