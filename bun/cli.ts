#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
	buildPromptText,
	captureClipboardAttachments,
	listRecentAttachableFiles,
	pickHostFiles,
	resolveAttachments,
} from "./attachments.ts";
import { liveSessionFile, matchesBotSession, sessionActivity } from "./feed.ts";
import { sendBotIpc } from "./ipc.ts";
import {
	appendFeedItem,
	createOrUpdateBot,
	isClientId,
	LAUNCHER_PATH,
	loadReceipts,
	markReceipts,
	listLiveRuntimes,
	loadFeed,
	loadRegistry,
	loadThread,
	normalizeBotId,
	PRESETS,
	readRuntimeRecord,
	rememberReplies,
	removeRuntimeRecord,
	resolveBotByToken,
	saveRegistry,
} from "./registry.ts";
import { getSuggestions } from "./suggest.ts";
import type { TernBotAttachment, TernBotFeedItem, TernBotPresetName, TernBotTrace } from "./types.ts";

const [cmd, ...args] = process.argv.slice(2);

function printJson(obj: unknown): void {
	process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const TERN_BIN = process.env.TERN_BIN || join(homedir(), ".local", "bin", "tern");

/** Validates a `--cwd` value; exits with ok:false unless it is an absolute existing directory. */
function requireDirCwd(cwd: string): string {
	let ok = false;
	try {
		ok = isAbsolute(cwd) && statSync(cwd).isDirectory();
	} catch {
		ok = false;
	}
	if (!ok) {
		printJson({ ok: false, error: `--cwd is not an existing absolute directory: ${cwd}` });
		process.exit(1);
	}
	return cwd;
}

type OmpPane = { pane: number; omp_session_file: string; hibernated?: boolean; working?: boolean; quiet_ms?: number };

function inspectTern(windowArgs: string[] = []) {
	try {
		const raw = execFileSync(TERN_BIN, ["inspect", "--json", ...windowArgs], {
			encoding: "utf8", timeout: 3000, maxBuffer: 8 * 1024 * 1024,
		});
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
	} catch {
		return { sessions: ["TernBot"], panes: [] as OmpPane[], inspected: false };
	}
}

// Tern can restore a tab without the bot's IPC channel. Its exact saved
// session permits navigation only, never reading the log or sending input.
function savedChat(panes: OmpPane[], botId: string, sessionId: string) {
	const expected = { botId, sessionId };
	let ternPane: string | undefined;
	for (const pane of panes) {
		if (!matchesBotSession(pane.omp_session_file, expected, botId)) continue;
		if (ternPane || pane.hibernated) return { state: "native", ternPane: null };
		ternPane = String(pane.pane);
	}
	return ternPane ? { state: "native", ternPane } : undefined;
}

function requireClosed(botId: string, sessionId: string): void {
	const { panes, inspected } = inspectTern();
	if (!inspected || savedChat(panes, botId, sessionId)) {
		printJson({ ok: false, error: inspected
			? "This chat is already open in Tern. Continue in its OMP tab."
			: "Could not check open tabs in Tern. No bot was started." });
		process.exit(1);
	}
}

/** A runtime record counts only while its bot answers on its socket: after a reboot its pid can belong to another process. */
async function liveRuntime(botId: string) {
	const rec = readRuntimeRecord(botId);
	if (!rec) return null;
	if ((await sendBotIpc(botId, { type: "ping" }, 1500)).ok) return rec;
	removeRuntimeRecord(botId);
	return null;
}

/** A tab counts as quiet once Tern reports it idle for this long. */
const RECONNECT_QUIET_MS = 60_000;

async function waitFor(check: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
	for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(250)) {
		if (await check()) return true;
	}
	return check();
}

type ReconnectResult =
	| { ok: true; botId: string; alreadyLive?: true; reconnected?: true; block?: string; noTab?: true }
	| { ok: false; botId: string; waiting?: true; error: string };

// A tab Tern restored before TernBot loaded runs the bot's session without its IPC.
// Once the tab is quiet, close it and start the bot again on the same session.
async function reconnectBot(botId: string, sessionId: string, launchIfNoTab: boolean): Promise<ReconnectResult> {
	if (await liveRuntime(botId)) return { ok: true, botId, alreadyLive: true };
	const { panes, inspected } = inspectTern();
	if (!inspected) return { ok: false, botId, error: "Could not check open tabs in Tern." };
	const mine = panes.filter((p) => matchesBotSession(p.omp_session_file, { botId, sessionId }, botId));
	if (mine.length > 1) return { ok: false, botId, error: "This chat is open in more than one tab. Close the extra tabs in Tern." };
	const pane = mine[0];
	if (!pane && !launchIfNoTab) return { ok: true, botId, noTab: true };
	if (pane) {
		if (!pane.hibernated && (pane.working !== false || (pane.quiet_ms ?? 0) < RECONNECT_QUIET_MS)) {
			return { ok: false, botId, waiting: true, error: `@${botId} is busy. TernBot reconnects it after a minute of quiet.` };
		}
		execFileSync(TERN_BIN, ["close", String(pane.pane)], { timeout: 5000, stdio: "ignore" });
		const gone = await waitFor(() => !inspectTern().panes.some((p) => p.pane === pane.pane), 10_000);
		if (!gone) return { ok: false, botId, error: "The old tab did not close. Close it in Tern, then wake the bot." };
	}
	const block = execFileSync(LAUNCHER_PATH, ["bot", botId], { encoding: "utf8", timeout: 15000 }).trim();
	return { ok: true, botId, reconnected: true, block };
}

if (cmd === "reconnect") {
	const bot = resolveBotByToken(args[0] || "", loadRegistry());
	if (!bot) {
		printJson({ ok: false, error: `Unknown bot: ${args[0] || ""}` });
		process.exit(1);
	}
	const res = await reconnectBot(bot.id, bot.sessionId, true);
	printJson(res);
	process.exit(res.ok ? 0 : 1);
}

// After an install, restart every quiet bot so it loads the new extension: idle bots
// with IPC sleep and wake, quiet tabs without IPC reconnect. Busy bots and the caller stay.
if (cmd === "reload") {
	const reg = loadRegistry();
	const self = process.env.TERNBOT_BOT_ID || "";
	const reloaded: string[] = [];
	const skipped: string[] = [];
	for (const bot of Object.values(reg.bots)) {
		if (bot.id === self) {
			skipped.push(`${bot.id}(self)`);
			continue;
		}
		const rec = await liveRuntime(bot.id);
		if (rec) {
			if (rec.state !== "idle") {
				skipped.push(`${bot.id}(${rec.state})`);
				continue;
			}
			await sendBotIpc(bot.id, { type: "sleep", from: "hub" }, 4000);
			const closed = await waitFor(async () => !(await liveRuntime(bot.id)) && !savedChat(inspectTern().panes, bot.id, bot.sessionId), 10_000);
			if (!closed) {
				skipped.push(`${bot.id}(did not sleep)`);
				continue;
			}
		}
		const res = await reconnectBot(bot.id, bot.sessionId, rec !== null);
		if (res.ok && res.reconnected) reloaded.push(bot.id);
		else if (!res.ok) skipped.push(`${bot.id}(${res.waiting ? "busy" : res.error})`);
	}
	printJson({ ok: true, reloaded, skipped });
	process.exit(0);
}

// Opening a chat is navigation only. A stale row must never wake a bot or
// focus the tab of a different session, even after a bot has been relaunched.
if (cmd === "open-chat") {
	const [id, pane, window] = args;
	if (id && /^[a-z0-9_-]+$/.test(id) && pane && /^\d+$/.test(pane)) {
		const reg = loadRegistry();
		const target = id === "primary" ? reg.primary : reg.bots[id];
		const runtime = readRuntimeRecord(id);
		const windowArgs = window === undefined ? [] : ["--window", window];
		const { panes } = inspectTern(windowArgs);
		const allowed = runtime
			? runtime.ternPane === pane && panes.some(p => String(p.pane) === pane && !p.hibernated && liveSessionFile(p.omp_session_file, runtime, id) !== undefined)
			: target && savedChat(panes, id, target.sessionId)?.ternPane === pane;
		if (target && allowed) {
			try {
				const out = execFileSync(TERN_BIN, ["focus", pane, "--json", ...windowArgs], {
					encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"],
				});
				if (String(JSON.parse(out).block) === pane) {
					printJson({ ok: true, botId: id, ternPane: pane });
					process.exit(0);
				}
			} catch {
				// The pane may have closed between inspection and focus.
			}
		}
	}
	printJson({ ok: false, error: "Could not open that OMP tab. Check the refreshed roster or choose the tab in Tern." });
	process.exit(1);
}

if (cmd === "snapshot" || cmd === "roster") {
	const reg = loadRegistry();
	const live = listLiveRuntimes();
	const view = cmd === "snapshot" ? inspectTern() : undefined;
	function connection(id: string, sessionId: string) {
		const rt = live[id];
		if (rt) return { state: rt.state, ternPane: rt.ternPane ?? null, activity: rt.activity ?? null };
		return (view && savedChat(view.panes, id, sessionId)) ?? { state: "sleeping", ternPane: null };
	}
	const bots = Object.values(reg.bots).map((b) => {
		const summary = {
			id: b.id,
			...connection(b.id, b.sessionId),
			ternSession: b.ternSession,
			browserProfile: b.browserProfile ?? `ternbot-${b.id}`,
		};
		if (cmd === "roster") return summary;
		return {
			...summary,
			name: b.name,
			icon: b.icon,
			color: b.color,
			preset: b.preset,
			role: b.role,
			cwd: b.cwd,
			pid: live[b.id]?.pid ?? null,
			autoresearch: b.autoresearch ?? null,
			library: b.library ?? [],
		};
	});
	const primary = {
		...connection("primary", reg.primary.sessionId),
		ternSession: reg.primary.ternSession,
	};
	if (!view) {
		printJson({ ok: true, primary, bots });
		process.exit(0);
	}

	const selected = args[0];
	const runtime = selected ? live[selected] : undefined;
	const bot = selected === "primary" ? null : reg.bots[selected];
	const selectedSession = selected === "primary" ? reg.primary : bot;
	// The hook writes replies of the registered session and its continuations (threadSessionId).
	// For an older hook, copy those from the live file. Show a switched session's replies
	// while that exact pane is connected, never copy them into the registered history.
	let current: TernBotFeedItem[] | undefined;
	// Traces read from the live file: they cover bots whose running hook predates traces.
	let fileReplies: TernBotFeedItem[] = [];
	let liveTrace: TernBotTrace | undefined;
	const hookRecords = runtime?.recordsReplies && (runtime.threadSessionId ?? runtime.sessionId) === selectedSession?.sessionId;
	if (runtime?.ternPane && selectedSession) {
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
		feed.push(...rows.slice(-12));
	}
	if (!selected) feed.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	printJson({
		ok: true,
		sessions: view.sessions,
		primary: { ...reg.primary, ...primary },
		bots,
		feed,
		...(selected && liveTrace ? { live: { botId: selected, trace: liveTrace } } : {}),
		suggestions: getSuggestions(reg),
	});
	process.exit(0);
}

if (cmd === "suggest") {
	// Usage: suggest [--refresh]
	printJson({ ok: true, suggestions: getSuggestions(loadRegistry(), { refresh: args.includes("--refresh") }) });
	process.exit(0);
}

function focusPaneBestEffort(ternPane?: string): void {
	if (!ternPane) return;
	try {
		execFileSync(TERN_BIN, ["focus", ternPane], { timeout: 3000, stdio: "ignore" });
	} catch {
		// best-effort on desktop; remote mobile windows may not be focusable via CLI
	}
}

if (cmd === "spawn-primary") {
	const existing = readRuntimeRecord("primary");
	if (existing) {
		focusPaneBestEffort(existing.ternPane);
		printJson({
			ok: true,
			alreadyLive: true,
			botId: "primary",
			pid: existing.pid,
			ternPane: existing.ternPane ?? null,
		});
		process.exit(0);
	}
	const reg = loadRegistry();
	requireClosed("primary", reg.primary.sessionId);
	reg.primary.ternSession = args[0] || reg.primary.ternSession || "TernBot";
	saveRegistry(reg);
	const out = execFileSync(LAUNCHER_PATH, ["primary", "--session", reg.primary.ternSession], {
		encoding: "utf8",
		timeout: 15000,
	}).trim();
	printJson({ ok: true, block: out, session: reg.primary.ternSession });
	process.exit(0);
}

if (cmd === "create") {
	// Strict create-only: Usage: create <preset> <name> [--session NAME] [--role TEXT] [--cwd ABS] [--dry-run] [goal...]
	const presetRaw = (args[0] || "custom").toLowerCase() as TernBotPresetName;
	const preset: TernBotPresetName = presetRaw in PRESETS ? presetRaw : "custom";
	const rawName = (args[1] || "").trim();
	if (!rawName || rawName.startsWith("--")) {
		printJson({ ok: false, error: "Bot name is required" });
		process.exit(1);
	}
	const id = normalizeBotId(rawName);
	if (!id || id === "primary") {
		printJson({ ok: false, error: "Invalid bot name" });
		process.exit(1);
	}
	const reg = loadRegistry();
	if (reg.bots[id]) {
		printJson({ ok: false, error: `Bot @${id} already exists` });
		process.exit(1);
	}
	let targetSession: string | undefined;
	let customRole: string | undefined;
	let cwd: string | undefined;
	let dryRun = false;
	const rawAttachPaths: string[] = [];
	const goalParts: string[] = [];
	for (let i = 2; i < args.length; i++) {
		if (args[i] === "--session" && args[i + 1]) {
			targetSession = args[i + 1];
			i++;
		} else if (args[i] === "--role" && args[i + 1]) {
			customRole = args[i + 1];
			i++;
		} else if (args[i] === "--cwd" && args[i + 1]) {
			cwd = requireDirCwd(args[i + 1]);
			i++;
		} else if (args[i] === "--attach" && args[i + 1]) {
			rawAttachPaths.push(args[i + 1]);
			i++;
		} else if (args[i].startsWith("--attach=")) {
			rawAttachPaths.push(args[i].slice("--attach=".length));
		} else if (args[i] === "--dry-run") {
			dryRun = true;
		} else {
			goalParts.push(args[i]);
		}
	}
	const resolvedCwd = cwd ?? reg.primary.cwd;
	let attachments: TernBotAttachment[] = [];
	try {
		attachments = resolveAttachments(rawAttachPaths, resolvedCwd);
	} catch (err) {
		printJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
		process.exit(1);
	}
	const goal = goalParts.join(" ").trim();
	const sessionName = targetSession || reg.primary.ternSession || "TernBot";
	const { bot } = createOrUpdateBot({
		name: rawName,
		preset,
		role: customRole || undefined,
		cwd: resolvedCwd,
		ternSession: sessionName,
		goal: goal || undefined,
	});
	if (dryRun) {
		printJson({ ok: true, created: true, dryRun: true, botId: bot.id, session: bot.ternSession, attachments });
		process.exit(0);
	}
	const launchArgs = ["bot", bot.id, "--session", bot.ternSession, "--cwd", bot.cwd];
	for (const att of attachments) {
		if (att.kind === "image") launchArgs.push("--attach", att.path);
	}
	const initialPrompt = attachments.length > 0 ? buildPromptText(null, goal, attachments) : goal;
	if (initialPrompt) launchArgs.push("--prompt", initialPrompt);
	const out = execFileSync(LAUNCHER_PATH, launchArgs, { encoding: "utf8", timeout: 15000 }).trim();
	printJson({ ok: true, created: true, botId: bot.id, session: bot.ternSession, block: out, attachments });
	process.exit(0);
}

if (cmd === "spawn-preset") {
	// Usage: spawn-preset <preset> [name] [--session NAME] [--role TEXT] [--cwd ABS] [goal...]
	const presetRaw = (args[0] || "scout").toLowerCase() as TernBotPresetName;
	const preset: TernBotPresetName = presetRaw in PRESETS ? presetRaw : "custom";
	let name = args[1] && !args[1].startsWith("--") ? args[1] : preset;
	let targetSession: string | undefined;
	let customRole: string | undefined;
	let cwd: string | undefined;
	const restStart = args[1] && !args[1].startsWith("--") ? 2 : 1;
	const goalParts: string[] = [];
	for (let i = restStart; i < args.length; i++) {
		if (args[i] === "--session" && args[i + 1]) {
			targetSession = args[i + 1];
			i++;
		} else if (args[i] === "--role" && args[i + 1]) {
			customRole = args[i + 1];
			i++;
		} else if (args[i] === "--cwd" && args[i + 1]) {
			cwd = requireDirCwd(args[i + 1]);
			i++;
		} else {
			goalParts.push(args[i]);
		}
	}
	const goal = goalParts.join(" ").trim();
	const reg = loadRegistry();
	const sessionName = targetSession || reg.primary.ternSession || "TernBot";
	// If spawning a preset into a non-TernBot project session and name is default preset, scope id cleanly
	if (name === preset && sessionName !== "TernBot") {
		name = `${sessionName}-${preset}`;
	}
	const { bot } = createOrUpdateBot({
		name,
		preset,
		role: customRole || undefined,
		cwd: cwd ?? reg.primary.cwd,
		ternSession: sessionName,
		goal: goal || undefined,
	});
	const existing = await liveRuntime(bot.id);
	if (existing) {
		focusPaneBestEffort(existing.ternPane);
		printJson({
			ok: true,
			alreadyLive: true,
			botId: bot.id,
			pid: existing.pid,
			ternPane: existing.ternPane ?? null,
			session: bot.ternSession,
		});
		process.exit(0);
	}
	requireClosed(bot.id, bot.sessionId);
	const out = execFileSync(LAUNCHER_PATH, ["bot", bot.id], {
		encoding: "utf8",
		timeout: 15000,
	}).trim();
	printJson({ ok: true, botId: bot.id, block: out, session: bot.ternSession });
	process.exit(0);
}

if (cmd === "wake") {
	const botId = args[0] || "";
	const reg = loadRegistry();
	const bot = resolveBotByToken(botId, reg);
	if (!bot) {
		printJson({ ok: false, error: `Unknown bot: ${botId}` });
		process.exit(1);
	}
	const existing = await liveRuntime(bot.id);
	if (existing) {
		focusPaneBestEffort(existing.ternPane);
		printJson({
			ok: true,
			alreadyLive: true,
			botId: bot.id,
			pid: existing.pid,
			ternPane: existing.ternPane ?? null,
		});
		process.exit(0);
	}
	requireClosed(bot.id, bot.sessionId);
	const out = execFileSync(LAUNCHER_PATH, ["bot", bot.id], {
		encoding: "utf8",
		timeout: 15000,
	}).trim();
	printJson({ ok: true, botId: bot.id, block: out });
	process.exit(0);
}

if (cmd === "attach-inspect") {
	let baseCwd: string | undefined;
	const paths: string[] = [];
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--cwd" && args[i + 1]) {
			baseCwd = requireDirCwd(args[i + 1]);
			i++;
		} else {
			paths.push(args[i]);
		}
	}
	try {
		const attachments = resolveAttachments(paths, baseCwd);
		if (attachments.length === 0) {
			printJson({ ok: false, error: "Provide at least one file path" });
			process.exit(1);
		}
		printJson({ ok: true, attachments });
		process.exit(0);
	} catch (err) {
		printJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
		process.exit(1);
	}
}

if (cmd === "attach-pick") {
	let baseCwd: string | undefined;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--cwd" && args[i + 1]) {
			baseCwd = requireDirCwd(args[i + 1]);
			i++;
		}
	}
	try {
		const picked = pickHostFiles(baseCwd);
		printJson({ ok: true, cancelled: picked.cancelled, attachments: picked.attachments });
		process.exit(0);
	} catch (err) {
		printJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
		process.exit(1);
	}
}

if (cmd === "attach-clipboard") {
	try {
		const attachments = captureClipboardAttachments();
		if (attachments.length === 0) {
			printJson({ ok: false, error: "Clipboard does not contain an image or file" });
			process.exit(1);
		}
		printJson({ ok: true, attachments });
		process.exit(0);
	} catch (err) {
		printJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
		process.exit(1);
	}
}

if (cmd === "attach-recent") {
	let botId = "";
	let baseCwd: string | undefined;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--bot" && args[i + 1]) {
			botId = args[i + 1];
			i++;
		} else if (args[i] === "--cwd" && args[i + 1]) {
			baseCwd = requireDirCwd(args[i + 1]);
			i++;
		}
	}
	const reg = loadRegistry();
	const bot = botId && botId !== "primary" ? resolveBotByToken(botId, reg) : null;
	const cwd = baseCwd ?? bot?.cwd ?? reg.primary.cwd;
	const items = listRecentAttachableFiles(cwd, bot?.library);
	printJson({ ok: true, items });
	process.exit(0);
}

if (cmd === "send" || cmd === "stop" || cmd === "sleep") {
	const botId = args[0] || "";
	const rawAttachPaths: string[] = [];
	const textParts: string[] = [];
	let restOnly = false;
	let clientId: string | undefined;
	for (let i = 1; i < args.length; i++) {
		const token = args[i];
		if (!restOnly && token === "--") {
			restOnly = true;
			continue;
		}
		if (!restOnly && cmd === "send" && token === "--client-id") {
			if (!isClientId(args[i + 1])) {
				printJson({ ok: false, error: "--client-id needs 6-40 letters, digits or dashes" });
				process.exit(1);
			}
			clientId = args[++i];
			continue;
		}
		if (!restOnly && cmd === "send" && token === "--attach") {
			if (!args[i + 1]) {
				printJson({ ok: false, error: "--attach requires a file path" });
				process.exit(1);
			}
			rawAttachPaths.push(args[i + 1]);
			i++;
			continue;
		}
		if (!restOnly && cmd === "send" && token.startsWith("--attach=")) {
			rawAttachPaths.push(token.slice("--attach=".length));
			continue;
		}
		textParts.push(token);
	}
	const text = textParts.join(" ").trim();
	const reg = loadRegistry();
	const bot = botId === "primary" ? null : resolveBotByToken(botId, reg);
	if (botId !== "primary" && !bot) {
		printJson({ ok: false, error: `Unknown bot: ${botId}` });
		process.exit(1);
	}
	const targetId = bot ? bot.id : "primary";
	const targetCwd = bot?.cwd ?? reg.primary.cwd;
	const rt = readRuntimeRecord(targetId);

	if (cmd === "stop") {
		if (!rt) {
			printJson({ ok: true, note: `${targetId} is already sleeping.` });
			process.exit(0);
		}
		const res = await sendBotIpc(targetId, { type: "stop", from: "hub", reason: "stop" }, 6000);
		printJson(res);
		process.exit(res.ok ? 0 : 1);
	}

	if (cmd === "sleep") {
		if (!rt) {
			printJson({ ok: true, note: `${targetId} is already sleeping.` });
			process.exit(0);
		}
		const res = await sendBotIpc(targetId, { type: "sleep", from: "hub" }, 4000);
		printJson(res);
		process.exit(res.ok ? 0 : 1);
	}

	let attachments: TernBotAttachment[] = [];
	try {
		attachments = resolveAttachments(rawAttachPaths, targetCwd);
	} catch (err) {
		printJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
		process.exit(1);
	}

	if (!text && attachments.length === 0) {
		printJson({ ok: false, error: "Empty message" });
		process.exit(1);
	}
	const receiptSession = bot?.sessionId ?? reg.primary.sessionId;
	// Written before delivery so a bot that starts its run first can still raise it.
	if (clientId) markReceipts(receiptSession, [clientId], "sent");
	let result;
	if (rt) {
		try {
			result = await sendBotIpc(
				targetId,
				{
					type: "prompt",
					from: "hub",
					text,
					...(attachments.length > 0 ? { attachments } : {}),
					deliverAs: "steer",
				},
				8000,
			);
		} catch {
			printJson({ ok: false, error: `IPC failed for live bot "${targetId}"; delivery unconfirmed` });
			process.exit(1);
		}
		if (result?.ok !== true) {
			const reason = typeof result?.error === "string" && result.error.trim();
			printJson({ ok: false, error: reason || `Delivery unconfirmed for live bot "${targetId}"` });
			process.exit(1);
		}
	} else {
		requireClosed(targetId, (bot ?? reg.primary).sessionId);
		const wakePrompt = attachments.length > 0 ? buildPromptText("hub", text, attachments) : text;
		const launchArgs = targetId === "primary" ? ["primary"] : ["bot", targetId];
		for (const att of attachments) {
			if (att.kind === "image") launchArgs.push("--attach", att.path);
		}
		launchArgs.push("--prompt", wakePrompt);
		try {
			const block = execFileSync(LAUNCHER_PATH, launchArgs, {
				encoding: "utf8",
				timeout: 15000,
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
			result = { ok: true, woke: true, botId: targetId, block, ...(attachments.length > 0 ? { attachments } : {}) };
		} catch {
			printJson({ ok: false, error: `Failed to wake "${targetId}"; delivery unconfirmed` });
			process.exit(1);
		}
	}

	if (clientId) markReceipts(receiptSession, [clientId], "delivered");
	appendFeedItem(receiptSession, {
		...(clientId ? { id: clientId } : {}),
		botId: targetId,
		author: `You → @${targetId}`,
		icon: bot?.icon ?? "✨",
		side: "end",
		text,
		...(attachments.length > 0 ? { attachments } : {}),
		ternSession: bot?.ternSession ?? reg.primary.ternSession,
	});

	printJson(result);
	process.exit(0);
}

if (cmd === "delete") {
	const botId = (args[0] || "").trim();
	if (!botId) {
		printJson({ ok: false, error: "Bot ID required" });
		process.exit(1);
	}
	if (botId.toLowerCase() === "primary" || normalizeBotId(botId) === "primary") {
		printJson({ ok: false, error: "Cannot delete Primary" });
		process.exit(1);
	}
	const reg = loadRegistry();
	const bot = resolveBotByToken(botId, reg);
	if (!bot) {
		printJson({ ok: false, error: `Unknown bot: ${botId}` });
		process.exit(1);
	}
	const rt = readRuntimeRecord(bot.id);
	if (rt) {
		let sleepErr: string | null = null;
		try {
			const res = await sendBotIpc(bot.id, { type: "sleep", from: "hub" }, 4000);
			if (!res.ok) {
				sleepErr = res.error || "Bot refused sleep";
			}
		} catch (err) {
			sleepErr = err instanceof Error ? err.message : String(err);
		}
		if (sleepErr && readRuntimeRecord(bot.id)) {
			printJson({
				ok: false,
				error: `Failed to stop live bot @${bot.id} before delete: ${sleepErr}`,
			});
			process.exit(1);
		}
	}
	delete reg.bots[bot.id];
	saveRegistry(reg);
	printJson({ ok: true, deleted: true, botId: bot.id });
	process.exit(0);
}

if (cmd === "open-hub") {
	// `--pane ID`: the block asking (a phone's fallback Hub block). The Hub opens in that block's
	// session and is focused, so the client showing that session switches to it.
	const paneIdx = args.indexOf("--pane");
	const fromPane = paneIdx >= 0 ? (args[paneIdx + 1] || "").trim() : "";
	type LsBlock = { id?: number | string; command?: string; exited?: number | null };
	type LsSession = { id?: number | string; tabs?: Array<{ blocks?: LsBlock[] }> };
	let sessions: LsSession[] = [];
	try {
		const raw = execFileSync(TERN_BIN, ["ls", "--json"], {
			encoding: "utf8", timeout: 5000, maxBuffer: 8 * 1024 * 1024,
		});
		sessions = (JSON.parse(raw) as { sessions?: LsSession[] }).sessions ?? [];
	} catch {
		// No listing: open a fresh Hub tab in the shown session
	}
	const blocksOf = (s: LsSession) => (s.tabs ?? []).flatMap((t) => t.blocks ?? []);
	const isLiveHub = (b: LsBlock) =>
		(b.exited === null || b.exited === undefined) &&
		typeof b.command === "string" &&
		(b.command.includes("hub-launch.sh") || b.command.includes("/ternbot/hub.ts"));
	const home = fromPane ? sessions.find((s) => blocksOf(s).some((b) => String(b.id) === fromPane)) : undefined;
	// A Hub in another session would leave the asking client where it is.
	const hubs = (home ? [home] : sessions).flatMap(blocksOf).filter(isLiveHub);

	const focus = (block: string) =>
		execFileSync(TERN_BIN, ["focus", block], { encoding: "utf8", timeout: 5000 });
	if (hubs.length > 0) {
		try {
			focus(String(hubs[0].id));
			printJson({ ok: true, opened: true, focused: String(hubs[0].id) });
			process.exit(0);
		} catch {
			// Fall through to opening a new tab if focus fails
		}
	}

	const newTabArgs = ["new", "tab"];
	if (home?.id !== undefined) newTabArgs.push(String(home.id));
	newTabArgs.push(
		"--", "/bin/bash", "-lc",
		'exec "${TERNBOT_HUB_LAUNCH:-$HOME/.omp/agent/ternbot/hub-launch.sh}"',
	);
	try {
		const block = execFileSync(TERN_BIN, newTabArgs, { encoding: "utf8", timeout: 5000 }).trim();
		focus(block);
		printJson({ ok: true, opened: true, block, mode: "daemon-tab" });
		process.exit(0);
	} catch (err) {
		// The window action opens in the Mac window, not the asking block's session, and its
		// last resort is a fallback Hub block that would hand off here again.
		if (fromPane) {
			printJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
			process.exit(1);
		}
		try {
			execFileSync(TERN_BIN, ["ctl", 'carly lua "cx:action(\\"plugin.ternbot.open_hub\\")"'], {
				encoding: "utf8",
				timeout: 5000,
			});
			printJson({ ok: true, opened: true, mode: "window-action" });
			process.exit(0);
		} catch (err) {
			printJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
			process.exit(1);
		}
	}
}

if (cmd === "browser") {
	const botId = (args[0] || "primary").trim();
	const reg = loadRegistry();
	const isPrimary = botId.toLowerCase() === "primary";
	const bot = isPrimary ? null : resolveBotByToken(botId, reg);
	if (!isPrimary && !bot) {
		printJson({ ok: false, error: `Unknown bot: ${botId}` });
		process.exit(1);
	}
	const targetId = bot ? bot.id : "primary";
	const profile = bot ? bot.browserProfile || `ternbot-${bot.id}` : "ternbot-primary";
	const rt = readRuntimeRecord(targetId);
	if (rt) {
		focusPaneBestEffort(rt.ternPane);
	}
	try {
		execFileSync(TERN_BIN, ["ctl", 'carly lua "cx:action(\\"plugin.ternbot.open_bot_browser\\")"'], {
			encoding: "utf8",
			timeout: 5000,
			stdio: "ignore",
		});
	} catch {
		// best-effort; action may not be available in all Tern contexts
	}
	printJson({ ok: true, botId: targetId, profile });
	process.exit(0);
}

printJson({ ok: false, error: `Unknown command: ${cmd ?? ""}` });
process.exit(2);
