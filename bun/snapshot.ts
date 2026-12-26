import { execFile, execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { liveSessionFile, matchesBotSession, sessionActivity } from "./feed.ts";
import {
	installedVersion,
	listLiveRuntimes,
	loadFeed,
	loadReceipts,
	loadRegistry,
	loadThread,
	rememberReplies,
} from "./registry.ts";
import { getSuggestions } from "./suggest.ts";
import type { TernBotFeedItem, TernBotTrace } from "./types.ts";

export const TERN_BIN = process.env.TERN_BIN || join(homedir(), ".local", "bin", "tern");

export type OmpPane = { pane: number; omp_session_file: string; hibernated?: boolean; working?: boolean; quiet_ms?: number };
export type TernView = { sessions: string[]; panes: OmpPane[]; inspected: boolean };

const INSPECT_OPTS = { encoding: "utf8" as const, timeout: 3000, maxBuffer: 8 * 1024 * 1024 };
const FALLBACK_VIEW = (): TernView => ({ sessions: ["TernBot"], panes: [], inspected: false });

function parseInspect(raw: string): TernView {
	const parsed = JSON.parse(raw) as {
		sessions?: Array<{ name?: string }>;
		panes?: Array<Partial<OmpPane> & { exited?: number | null }>;
	};
	const names = (parsed.sessions ?? [])
		.map((s) => s.name)
		.filter((n): n is string => typeof n === "string" && n.length > 0 && n !== "TernBot");
	const panes = parsed.panes?.filter((p): p is OmpPane =>
		p.exited == null && typeof p.pane === "number" && typeof p.omp_session_file === "string");
	return { sessions: ["TernBot", ...names], panes: panes ?? [], inspected: panes !== undefined };
}

export function inspectTern(windowArgs: string[] = []): TernView {
	try {
		return parseInspect(execFileSync(TERN_BIN, ["inspect", "--json", ...windowArgs], INSPECT_OPTS));
	} catch {
		return FALLBACK_VIEW();
	}
}

/** Same as `inspectTern`, without blocking the event loop. */
export function inspectTernAsync(windowArgs: string[] = []): Promise<TernView> {
	const { promise, resolve } = Promise.withResolvers<TernView>();
	execFile(TERN_BIN, ["inspect", "--json", ...windowArgs], INSPECT_OPTS, (err, out) => {
		if (err) return resolve(FALLBACK_VIEW());
		try {
			resolve(parseInspect(out));
		} catch {
			resolve(FALLBACK_VIEW());
		}
	});
	return promise;
}

// Tern can restore a tab without the bot's IPC channel. Its exact saved
// session permits navigation only, never reading the log or sending input.
// A single hibernated tab keeps its pane and says so; two matching tabs give no pane.
export function savedChat(panes: OmpPane[], botId: string, sessionId: string) {
	const expected = { botId, sessionId };
	let found: OmpPane | undefined;
	for (const pane of panes) {
		if (!matchesBotSession(pane.omp_session_file, expected, botId)) continue;
		if (found) return { state: "native", ternPane: null };
		found = pane;
	}
	if (!found) return undefined;
	return found.hibernated
		? { state: "native", ternPane: String(found.pane), hibernated: true }
		: { state: "native", ternPane: String(found.pane) };
}

function roster(view: TernView | undefined, directory = false) {
	const reg = loadRegistry();
	const live = listLiveRuntimes();
	function connection(id: string, sessionId: string) {
		const rt = live[id];
		if (rt) return {
			state: rt.state, ternPane: rt.ternPane ?? null,
			...(directory ? {} : { activity: rt.activity ?? null }),
			version: rt.version ?? null, model: rt.model ?? null,
			...(rt.observedModel ? { observedModel: rt.observedModel } : {}),
		};
		return (view && savedChat(view.panes, id, sessionId)) ?? { state: "sleeping", ternPane: null };
	}
	const bots = Object.values(reg.bots).map((b) => {
		const summary = {
			id: b.id,
			...connection(b.id, b.sessionId),
			ternSession: b.ternSession,
			browserProfile: b.browserProfile ?? `ternbot-${b.id}`,
		};
		if (directory) return { ...summary, name: b.name, icon: b.icon, preset: b.preset };
		if (!view) return summary;
		return {
			...summary,
			name: b.name,
			icon: b.icon,
			color: b.color,
			preset: b.preset,
			role: b.role,
			cwd: b.cwd,
			pinnedModel: b.model ?? null,
			pid: live[b.id]?.pid ?? null,
			autoresearch: b.autoresearch ?? null,
			library: b.library ?? [],
		};
	});
	const primary = {
		...connection("primary", reg.primary.sessionId),
		ternSession: reg.primary.ternSession,
	};
	return { reg, live, primary, bots };
}

/** A chat switcher needs pane identity, not a copy of the conversation. */
export function chatDirectory(view: TernView) {
	const { primary, bots } = roster(view, true);
	return { ok: true, primary, bots, sessions: view.sessions };
}

/** The JSON `cli.ts snapshot` prints (or `roster` when `view` is undefined). */
export function buildSnapshot(selected: string | undefined, view: TernView | undefined) {
	const { reg, live, primary, bots } = roster(view);
	const installed = installedVersion();
	if (!view) return { ok: true, installedVersion: installed, primary, bots };

	const runtime = selected ? live[selected] : undefined;
	const bot = selected === "primary" || !selected ? null : reg.bots[selected];
	const selectedSession = selected === "primary" ? reg.primary : bot;
	// The hook writes replies of the registered session and its continuations (threadSessionId).
	// For an older hook, copy those from the live file. Show a switched session's replies
	// while that exact pane is connected, never copy them into the registered history.
	let current: TernBotFeedItem[] | undefined;
	// Traces read from the live file: they cover bots whose running hook predates traces.
	let fileReplies: TernBotFeedItem[] = [];
	let liveTrace: TernBotTrace | undefined;
	const hookRecords = runtime?.recordsReplies && (runtime.threadSessionId ?? runtime.sessionId) === selectedSession?.sessionId;
	if (selected && runtime?.ternPane && selectedSession) {
		const paneFile = view.panes.find(p => !p.hibernated && String(p.pane) === runtime.ternPane)?.omp_session_file;
		const file = paneFile && liveSessionFile(paneFile, runtime, selected);
		if (file) {
			const activity = sessionActivity(file, runtime, {
				botId: selected,
				author: bot?.name ?? "Primary",
				icon: bot?.icon ?? "✨",
				ternSession: selectedSession.ternSession,
			});
			fileReplies = activity.replies;
			liveTrace = activity.pending;
			if (hookRecords) {
				// The hook already saves these replies; only their traces are needed.
			} else if (matchesBotSession(file, { botId: selected, sessionId: selectedSession.sessionId }, selected)) {
				rememberReplies(selectedSession.sessionId, fileReplies);
			} else current = fileReplies;
		}
	}
	// The harness's own record is fresher than the file between a tool call and the next message.
	if (runtime?.trace) liveTrace = runtime.trace;
	if (runtime?.state !== "working" && runtime?.state !== "blocked") liveTrace = undefined;

	const previous = loadFeed();
	const feed: typeof previous = [];
	const targets = selected ? [selected] : ["primary", ...Object.keys(reg.bots)];
	for (const id of targets) {
		const target = id === "primary" ? reg.primary : reg.bots[id];
		if (!target?.sessionId) continue;
		const replies = loadThread(target.sessionId, "start");
		if (id === selected && current) replies.push(...current);
		const receipts = loadReceipts(target.sessionId);
		const sent = loadThread(target.sessionId, "end").map((row) =>
			receipts[row.id] ? { ...row, receipt: receipts[row.id] } : row,
		);
		if (id === selected) {
			for (const [i, row] of replies.entries()) {
				if (row.trace) continue;
				const match = fileReplies.find((r) => r.trace && (r.id === row.id || r.text === row.text));
				if (match) replies[i] = { ...row, trace: match.trace };
			}
		}
		const rows = replies.concat(sent);
		for (const row of previous) {
			if (row.botId !== id) continue;
			// Running older extensions still write a truncated copy at agent_end.
			if (row.side === "start" && replies.some(r => r.createdAt <= row.createdAt && r.text.slice(0, 600) === row.text)) continue;
			rows.push(row);
		}
		rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
		// The open chat shows every kept row; a listing of all chats stays short.
		feed.push(...(selected ? rows : rows.slice(-12)));
	}
	if (!selected) feed.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	return {
		ok: true,
		installedVersion: installed,
		sessions: view.sessions,
		primary: { ...reg.primary, ...primary },
		bots,
		feed,
		...(selected && liveTrace ? { live: { botId: selected, trace: liveTrace } } : {}),
		suggestions: getSuggestions(reg),
	};
}
