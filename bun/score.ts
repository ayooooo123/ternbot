// Weekly promise score: kept promises, times the owner had to ask first, and corrections.
// computeScore is pure and regex-only (no model); loadScoreInput reads local files.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { defaultPrimaryJsonl, messageText } from "./catchup.ts";
import { messageSender } from "./hubwire.ts";
import type { LedgerRow, LedgerState } from "./ledger-types.ts";
import { loadLedgerState, loadPromises } from "./promises.ts";
import { loadRegistry, readRuntimeRecord } from "./registry.ts";

export interface ScoreItem {
	at: string;
	ref: string;
	text: string;
}

export interface Score {
	since: string;
	until: string;
	kept: ScoreItem[];
	askedFirst: ScoreItem[];
	corrected: ScoreItem[];
	counts: { kept: number; askedFirst: number; corrected: number };
}

export interface ScoreInput {
	now: Date;
	days: number;
	state: LedgerState;
	rows: LedgerRow[];
	ownerMessages: ScoreItem[];
	primaryReplies: ScoreItem[];
}

/** Owner questions that ask where something stands. */
const STATUS_RES = [
	/\byet\s*\?/i,
	/\bany\s+(updates?|news|progress)\b/i,
	/\bstatus\s*\?/i,
	/\b(is|are)\s+(it|this|that|they|the\s+[\w./-]+|[\w./-]+)(\s+[\w./-]+)?\s+(done|ready|finished|merged|built|live|out|up)\b[^?]*\?/i,
	/\bwhere\s+are\s+we\b/i,
	/\bhow('s|\s+is)\s+(it|that|the\s+[\w./-]+)\s+going\b/i,
];

/** Primary admitting an earlier claim was wrong. */
const CORRECTION_RES = [
	/\bI\s+told\s+you\b[^.!?\n]*\bbut\b[^.!?\n]*\b(hasn['’]?t|has\s+not|hadn['’]?t|didn['’]?t|did\s+not|wasn['’]?t|was\s+not|isn['’]?t|is\s+not|never)\b/i,
	/\bI\s+was\s+wrong\b/i,
	/(^|\n)\s*correction\s*:/i,
];

const WAKE_KINDS = new Set(["kept", "overdue", "no-proof", "killed"]);
const ASK_LOOKBACK_MS = 2 * 3_600_000;

export function computeScore(input: ScoreInput): Score {
	const until = input.now.getTime();
	const since = until - input.days * 86_400_000;
	const inWindow = (at: string): boolean => {
		const t = Date.parse(at);
		return t >= since && t <= until;
	};
	const byId = new Map(input.rows.map((r) => [r.id, r]));
	const kept: ScoreItem[] = [];
	const corrected: ScoreItem[] = [];
	const wakeTimes: number[] = [];
	for (const e of input.state.events) {
		if (WAKE_KINDS.has(e.kind)) wakeTimes.push(Date.parse(e.at));
		if (!inWindow(e.at)) continue;
		const row = e.rowId ? byId.get(e.rowId) : undefined;
		const ref = row?.sourceRef ?? e.rowId ?? "";
		const text = row?.what ?? e.detail ?? "";
		if (e.kind === "kept") kept.push({ at: e.at, ref, text });
		else if ((e.kind === "overdue" || e.kind === "no-proof") && e.rowId) {
			const explicit = row ? row.source === "explicit" : e.rowId.startsWith("p-");
			if (explicit) corrected.push({ at: e.at, ref, text: `${e.kind}: ${text}` });
		}
	}
	const askedFirst = input.ownerMessages.filter((m) => {
		if (!inWindow(m.at) || !STATUS_RES.some((re) => re.test(m.text))) return false;
		const t = Date.parse(m.at);
		return !wakeTimes.some((w) => w <= t && w >= t - ASK_LOOKBACK_MS);
	});
	for (const r of input.primaryReplies) {
		if (inWindow(r.at) && CORRECTION_RES.some((re) => re.test(r.text))) corrected.push(r);
	}
	corrected.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
	return {
		since: new Date(since).toISOString(),
		until: new Date(until).toISOString(),
		kept,
		askedFirst,
		corrected,
		counts: { kept: kept.length, askedFirst: askedFirst.length, corrected: corrected.length },
	};
}

const HUB_PREFIX_RE = /^(?:\[from @hub\]\s*)+/;

/** Reads ledger state, explicit rows and the live Primary session JSONL. Missing files yield empty input. */
export function loadScoreInput(now: Date, days: number): ScoreInput {
	const ownerMessages: ScoreItem[] = [];
	const primaryReplies: ScoreItem[] = [];
	let sid: string | undefined;
	try {
		sid = readRuntimeRecord("primary")?.sessionId ?? loadRegistry().primary.sessionId;
	} catch {
		sid = undefined;
	}
	const path = sid ? defaultPrimaryJsonl(sid) : undefined;
	let lines: string[] = [];
	if (path) {
		try {
			lines = readFileSync(path, "utf8").split("\n");
		} catch {
			lines = [];
		}
	}
	const file = path ? basename(path) : "";
	lines.forEach((line, i) => {
		if (!line.includes('"message"')) return;
		let rec: { type?: string; timestamp?: string; message?: { role?: string; content?: unknown; stopReason?: string } };
		try {
			rec = JSON.parse(line);
		} catch {
			return;
		}
		const m = rec.message;
		if (rec.type !== "message" || !m || typeof rec.timestamp !== "string") return;
		const ref = `${file}:${i + 1}`;
		if (m.role === "user") {
			const text = messageText(m.content).trimStart();
			// Owner text arrives with a `[from @hub]` prefix, or bare when typed in the tab or when it wakes Primary.
			if (!text || messageSender("", text)) return;
			const body = text.replace(HUB_PREFIX_RE, "").trimStart();
			if (/^(Approved|Cancelled):/.test(body)) return;
			ownerMessages.push({ at: rec.timestamp, ref, text: body.slice(0, 2000) });
		} else if (m.role === "assistant" && m.stopReason === "stop") {
			const text = messageText(m.content).trim();
			if (text) primaryReplies.push({ at: rec.timestamp, ref, text: text.slice(0, 4000) });
		}
	});
	return { now, days, state: loadLedgerState(), rows: loadPromises(), ownerMessages, primaryReplies };
}
