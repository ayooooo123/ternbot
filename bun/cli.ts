#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, statSync, writeFileSync, writeSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
	buildPromptText,
	captureClipboardAttachments,
	listRecentAttachableFiles,
	pickHostFiles,
	resolveAttachments,
} from "./attachments.ts";
import { liveSessionFile, matchesBotSession } from "./feed.ts";
import { hubApprovals } from "./gate.ts";
import { checkForward, forwardText, resolveTarget } from "./forward.ts";
import { applyHygieneRetire, keepHygiene, renderHygieneReport, restoreHygieneRetire, scanHygiene, sweepHygiene } from "./hygiene.ts";
import { sendBotIpc } from "./ipc.ts";
import type { LedgerRow } from "./ledger-types.ts";
import { loadLedgerState, loadPromises, parseCheck, parseProofSpec, savePromises } from "./promises.ts";
import {
	appendFeedItem,
	createOrUpdateBot,
	installedVersion,
	isClientId,
	LAUNCHER_PATH,
	listLiveRuntimes,
	markReceipts,
	loadRegistry,
	loadThread,
	TERNBOT_DIR,
	normalizeBotId,
	PRESETS,
	readRuntimeRecord,
	removeRuntimeRecord,
	resolveBotByToken,
	saveRegistry,
	socketPathFor,
} from "./registry.ts";
import { computeScore, loadScoreInput } from "./score.ts";
import { buildSnapshot, chatDirectory, inspectTern, savedChat, TERN_BIN } from "./snapshot.ts";
import { getSuggestions } from "./suggest.ts";
import type { TernBotAttachment, TernBotPresetName } from "./types.ts";

const [cmd, ...args] = process.argv.slice(2);

/**
 * Writes synchronously to stdout before an immediate `process.exit()`.
 * `process.stdout.write()` truncates at the 64 KiB macOS pipe buffer when
 * followed by `process.exit(0)` on large snapshots.
 */
function writeStdoutSync(text: string): void {
	const buf = Buffer.from(text, "utf8");
	let off = 0;
	while (off < buf.length) {
		try {
			off += writeSync(1, buf, off, buf.length - off);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code === "EAGAIN") continue;
			if (code === "EPIPE") return;
			throw err;
		}
	}
}

function printJson(obj: unknown): void {
	writeStdoutSync(`${JSON.stringify(obj)}\n`);
}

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
async function liveRuntime(botId: string, sessionId?: string) {
	const rec = readRuntimeRecord(botId);
	if (!rec) return null;
	if ((await sendBotIpc(botId, { type: "ping" }, 1500)).ok) return rec;
	// Keep the runtime record while the bot's Tern tab is still open so launcher.sh
	// keeps its duplicate-launch guard; only clear orphaned/post-reboot records.
	const { panes, inspected } = inspectTern();
	const hasOpenTab =
		inspected &&
		((rec.ternPane ? panes.some((p) => String(p.pane) === rec.ternPane) : false) ||
			(sessionId ? Boolean(savedChat(panes, botId, sessionId)) : false));
	if (!hasOpenTab) removeRuntimeRecord(botId, rec.pid);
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
// Once the tab is quiet, close it and start the bot again on the same session. An owner
// action (`explicit`) needs only an idle tab; automatic reloads also wait for a quiet minute.
async function reconnectBot(botId: string, sessionId: string, launchIfNoTab: boolean, explicit = false): Promise<ReconnectResult> {
	if (await liveRuntime(botId, sessionId)) return { ok: true, botId, alreadyLive: true };
	const { panes, inspected } = inspectTern();
	if (!inspected) return { ok: false, botId, error: "Could not check open tabs in Tern." };
	const mine = panes.filter((p) => matchesBotSession(p.omp_session_file, { botId, sessionId }, botId));
	if (mine.length > 1) return { ok: false, botId, error: "This chat is open in more than one tab. Close the extra tabs in Tern." };
	const pane = mine[0];
	if (!pane && !launchIfNoTab) return { ok: true, botId, noTab: true };
	if (pane) {
		if (!pane.hibernated && (pane.working !== false || (!explicit && (pane.quiet_ms ?? 0) < RECONNECT_QUIET_MS))) {
			return { ok: false, botId, waiting: true, error: `@${botId} is busy. TernBot reconnects it after a minute of quiet.` };
		}
		execFileSync(TERN_BIN, ["close", String(pane.pane)], { timeout: 5000, stdio: "ignore" });
		const gone = await waitFor(() => !inspectTern().panes.some((p) => p.pane === pane.pane), 10_000);
		if (!gone) return { ok: false, botId, error: "The old tab did not close. Close it in Tern, then wake the bot." };
		removeRuntimeRecord(botId);
	}
	const launchArgs = botId === "primary" ? ["primary"] : ["bot", botId];
	const block = execFileSync(LAUNCHER_PATH, launchArgs, { encoding: "utf8", timeout: 15000 }).trim();
	return { ok: true, botId, reconnected: true, block };
}

if (cmd === "reconnect") {
	const reg = loadRegistry();
	const token = (args[0] || "").trim().replace(/^@/, "");
	const target =
		token.toLowerCase() === "primary"
			? { id: "primary", sessionId: reg.primary.sessionId }
			: resolveBotByToken(token, reg);
	if (!target) {
		printJson({ ok: false, error: `Unknown bot: ${args[0] || ""}` });
		process.exit(1);
	}
	const res = await reconnectBot(target.id, target.sessionId, true, true);
	printJson(res);
	process.exit(res.ok ? 0 : 1);
}

// `reload [botId]`: after an install, restart quiet bots so they load the new extension.
// With a bot id (or `primary`) only that bot; without, primary and every bot. A live bot gets
// the `reload` IPC and restarts itself once it does no real work (its own gate decides);
// quiet tabs without IPC reconnect. The caller stays.
if (cmd === "reload") {
	const reg = loadRegistry();
	const self = process.env.TERNBOT_BOT_ID || "";
	const token = (args[0] || "").trim().replace(/^@/, "");
	const only = !token ? null : token.toLowerCase() === "primary" ? "primary" : (resolveBotByToken(token, reg)?.id ?? "");
	if (only === "") {
		printJson({ ok: false, error: `Unknown bot: ${args[0]}. Usage: reload [botId|primary]` });
		process.exit(1);
	}
	const reloaded: string[] = [];
	const skipped: string[] = [];
	const deferred: string[] = [];
	// Primary is never slept by the CLI: it restarts itself on its own session once quiet,
	// so this is safe even when primary runs the reload (it waits for this command to end).
	if ((only === null || only === "primary") && (await liveRuntime("primary"))) {
		const res = await sendBotIpc("primary", { type: "reload", from: "hub" }, 4000);
		(res.ok ? deferred : skipped).push(res.ok ? "primary" : `primary(${res.error})`);
	}
	for (const bot of Object.values(reg.bots)) {
		if (only !== null && bot.id !== only) continue;
		if (bot.id === self) {
			skipped.push(`${bot.id}(self)`);
			continue;
		}
		const rec = await liveRuntime(bot.id);
		if (rec) {
			// Never slept from here: only the bot sees its jobs and subagents, so it decides.
			const res = await sendBotIpc(bot.id, { type: "reload", from: "hub" }, 4000);
			if (!res.ok) skipped.push(`${bot.id}(${res.error})`);
			else (res.deferred ? deferred : reloaded).push(bot.id);
			continue;
		}
		const res = await reconnectBot(bot.id, bot.sessionId, false);
		if (res.ok && res.reconnected) reloaded.push(bot.id);
		else if (!res.ok) skipped.push(`${bot.id}(${res.waiting ? "busy" : res.error})`);
	}
	printJson({ ok: true, reloaded, deferred, skipped });
	process.exit(0);
}

// `versions`: the code version each live bot loaded next to the installed VERSION.
// A bot whose version differs still runs old code; `reload <botId>` restarts it.
if (cmd === "versions") {
	const installed = installedVersion();
	const bots: Record<string, { version: string | null; current: boolean }> = {};
	for (const [id, rt] of Object.entries(listLiveRuntimes())) {
		const version = rt.version ?? null;
		// Same installed bytes count as current even under a newer commit.
		bots[id] = { version, current: installed !== null && version?.split("-").at(-1) === installed.split("-").at(-1) };
	}
	printJson({ ok: true, installed, bots });
	process.exit(0);
}

// `relaunch <botId> <oldPid>`: started detached by a reloading bot. Waits for the old
// process and its tab to close, then starts the bot again on the same session.
if (cmd === "relaunch") {
	const reg = loadRegistry();
	const id = args[0] === "primary" ? "primary" : (resolveBotByToken(args[0] || "", reg)?.id ?? "");
	const oldPid = Number(args[1]);
	if (!id || !Number.isInteger(oldPid)) {
		printJson({ ok: false, error: "usage: relaunch <botId> <oldPid>" });
		process.exit(1);
	}
	const sessionId = id === "primary" ? reg.primary.sessionId : reg.bots[id].sessionId;
	const alive = (pid: number) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};
	const closed = await waitFor(() => !alive(oldPid) && !savedChat(inspectTern().panes, id, sessionId), 30_000);
	if (!closed) {
		printJson({ ok: false, error: `@${id} did not close; wake it from the Hub.` });
		process.exit(1);
	}
	const block = execFileSync(LAUNCHER_PATH, id === "primary" ? ["primary"] : ["bot", id], { encoding: "utf8", timeout: 15000 }).trim();
	printJson({ ok: true, botId: id, relaunched: true, block });
	process.exit(0);
}

// Opening a chat is navigation only. A stale row must never wake a bot or
// focus the tab of a different session, even after a bot has been relaunched.
function focusChat(id: string, pane?: string, window?: string): boolean {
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
					return true;
				}
			} catch {
				// The pane may have closed between inspection and focus.
			}
		}
	}
	return false;
}

if (cmd === "open-chat") {
	const [id, pane, window] = args;
	if (focusChat(id, pane, window)) {
		printJson({ ok: true, botId: id, ternPane: pane });
		process.exit(0);
	}
	printJson({ ok: false, error: "Could not open that OMP tab. Check the refreshed roster or choose the tab in Tern." });
	process.exit(1);
}

if (cmd === "home") {
	const directory = chatDirectory(inspectTern());
	const reg = loadRegistry();
	const live = listLiveRuntimes();
	const inbox: { id: string; botId: string; text: string }[] = [];
	// One destination per conversation. Never send draft contents or tool arguments to the launcher.
	function summary(id: string, sessionId: string) {
		const runtime = live[id];
		const replies = loadThread(sessionId, "start");
		const prompts = loadThread(sessionId, "end");
		const lastActiveAt = [replies.at(-1)?.createdAt, prompts.at(-1)?.createdAt, runtime?.updatedAt].sort().reverse().find(Boolean);
		let pending = 0;
		if (replies.some(row => row.approval)) {
			const rows = replies.concat(prompts).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
			for (const state of hubApprovals(TERNBOT_DIR, rows).values()) if (state === "pending") pending++;
		}
		const text = pending ? `${pending} ${pending === 1 ? "draft" : "drafts"} to review`
			: runtime?.state === "blocked" ? "Waiting for your reply" : undefined;
		if (text) inbox.push({ id, botId: id, text });
		return { lastActiveAt, activity: text ?? (runtime?.state === "working" ? "Working" : undefined) };
	}
	const primary = { ...directory.primary, ...summary("primary", reg.primary.sessionId) };
	const bots = directory.bots.map(bot => ({ ...bot, ...summary(bot.id, reg.bots[bot.id].sessionId) }));
	printJson({ ...directory, primary, bots, inbox });
	process.exit(0);
}

if (cmd === "directory") {
	printJson(chatDirectory(inspectTern()));
	process.exit(0);
}

if (cmd === "snapshot" || cmd === "roster") {
	printJson(buildSnapshot(args[0], cmd === "snapshot" ? inspectTern() : undefined));
	process.exit(0);
}

if (cmd === "hygiene") {
	// Usage: hygiene [--bot <id>] [--cwd DIR] [--since 30d] [--banks DIR] [--ternbot DIR] [--retire-auto] [--json] [--out FILE]
	// Read-only scan of every live memory bank. --retire-auto (the Hub's scan step) retires
	// same-subject same-key pairs, auditing each to sweeps.jsonl, and lists them under `retired`.
	const flag = (name: string): string | undefined => {
		const i = args.indexOf(name);
		return i >= 0 ? args[i + 1] : undefined;
	};
	const sinceRaw = flag("--since");
	const sinceDays = sinceRaw ? Number(/^(\d+)d?$/.exec(sinceRaw)?.[1] ?? NaN) : undefined;
	if (sinceRaw && !(sinceDays && sinceDays > 0)) {
		printJson({ ok: false, error: "--since expects days, for example 30d" });
		process.exit(2);
	}
	const scanOpts = {
		bot: flag("--bot"),
		cwd: flag("--cwd"),
		banksDir: flag("--banks"),
		ternbotDir: flag("--ternbot"),
		sinceDays: sinceDays && sinceDays > 0 ? sinceDays : undefined,
	};
	const plan = args.includes("--retire-auto") ? sweepHygiene(scanOpts) : scanHygiene(scanOpts);
	const outPath = flag("--out");
	if (outPath) writeFileSync(outPath, `${JSON.stringify(plan, null, 2)}\n`);
	if (args.includes("--json")) printJson({ ok: true, ...plan });
	else writeStdoutSync(`${renderHygieneReport(plan)}\n`);
	process.exit(0);
}

if (cmd === "promise") {
	// Usage: promise add --owner <bot> --what <text> --proof <spec> --check <30m|2h|1d|ISO> [--ref <feedId>]
	//        promise list
	//        promise drop <id>
	// Writes only ledger/promises.json; the Hub watcher reads it.
	const [sub, ...rest] = args;
	const flag = (name: string): string | undefined => {
		const i = rest.indexOf(name);
		return i >= 0 ? rest[i + 1] : undefined;
	};
	if (sub === "add") {
		const ownerRaw = (flag("--owner") || "").trim().replace(/^@/, "");
		const what = (flag("--what") || "").trim();
		const proofSpec = flag("--proof");
		const checkSpec = flag("--check");
		if (!ownerRaw || !what || !proofSpec || !checkSpec) {
			printJson({ ok: false, error: "usage: promise add --owner <bot> --what <text> --proof <spec> --check <30m|2h|1d|ISO> [--ref <feedId>]" });
			process.exit(2);
		}
		const owner = ownerRaw.toLowerCase() === "primary" ? "primary" : resolveBotByToken(ownerRaw, loadRegistry())?.id;
		if (!owner) {
			printJson({ ok: false, error: `Unknown bot: ${ownerRaw}` });
			process.exit(1);
		}
		const now = new Date();
		let row: LedgerRow;
		try {
			row = {
				id: `p-${randomBytes(4).toString("hex")}`,
				what: what.replace(/\s+/g, " "),
				owner,
				proof: parseProofSpec(proofSpec),
				checkAt: parseCheck(checkSpec, now),
				createdAt: now.toISOString(),
				source: "explicit",
			};
		} catch (err) {
			printJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
			process.exit(2);
		}
		const ref = flag("--ref");
		if (ref) row.sourceRef = ref;
		savePromises([...loadPromises(), row]);
		printJson({ ok: true, row });
		process.exit(0);
	}
	if (sub === "list") {
		const states = loadLedgerState().states;
		printJson({ ok: true, rows: loadPromises().map((r) => ({ ...r, state: r.dropped ? "dropped" : (states[r.id]?.state ?? "open") })) });
		process.exit(0);
	}
	if (sub === "drop") {
		const id = (rest[0] || "").trim();
		const rows = loadPromises();
		const row = rows.find((r) => r.id === id);
		if (!row) {
			printJson({ ok: false, error: `Unknown promise: ${id}` });
			process.exit(1);
		}
		row.dropped = true;
		savePromises(rows);
		printJson({ ok: true, row });
		process.exit(0);
	}
	printJson({ ok: false, error: "usage: promise add|list|drop" });
	process.exit(2);
}

if (cmd === "score") {
	// Usage: score [--days 7]
	const i = args.indexOf("--days");
	const days = i >= 0 ? Number(args[i + 1]) : 7;
	if (!(days > 0)) {
		printJson({ ok: false, error: "--days expects a positive number" });
		process.exit(2);
	}
	const now = new Date();
	printJson(computeScore(loadScoreInput(now, days)));
	process.exit(0);
}

if (cmd === "hygiene-retire") {
	// Usage: hygiene-retire --bank <name> --old <id> --new <id> [--summary TEXT] [--banks DIR] [--ternbot DIR]
	// Soft-retires one retained row with a live replacement and appends a sweeps.jsonl audit line.
	const flag = (name: string): string | undefined => {
		const i = args.indexOf(name);
		return i >= 0 ? args[i + 1] : undefined;
	};
	const bank = flag("--bank");
	const oldId = flag("--old");
	const replacementId = flag("--new");
	if (!bank || !oldId || !replacementId) {
		printJson({ ok: false, error: "Usage: hygiene-retire --bank <name> --old <id> --new <id>" });
		process.exit(2);
	}
	const result = applyHygieneRetire({
		bank,
		oldId,
		replacementId,
		summary: flag("--summary"),
		banksDir: flag("--banks"),
		ternbotDir: flag("--ternbot"),
	});
	if (!result.ok) {
		printJson(result);
		process.exit(1);
	}
	printJson(result);
	process.exit(0);
}

if (cmd === "hygiene-undo") {
	// Usage: hygiene-undo --bank <name> --old <id> [--banks DIR] [--ternbot DIR]
	// Restores one hub-hygiene retire from its sweeps.jsonl record and keeps it out of later scans.
	const flag = (name: string): string | undefined => {
		const i = args.indexOf(name);
		return i >= 0 ? args[i + 1] : undefined;
	};
	const bank = flag("--bank");
	const oldId = flag("--old");
	if (!bank || !oldId) {
		printJson({ ok: false, error: "Usage: hygiene-undo --bank <name> --old <id>" });
		process.exit(2);
	}
	const result = restoreHygieneRetire({ bank, oldId, banksDir: flag("--banks"), ternbotDir: flag("--ternbot") });
	printJson(result);
	process.exit(result.ok ? 0 : 1);
}

if (cmd === "hygiene-keep") {
	// Usage: hygiene-keep --id <item id> [--ternbot DIR]
	// Records Keep in hygiene-keep.json so rescans skip that same-key pair.
	const i = args.indexOf("--id");
	const id = i >= 0 ? args[i + 1] : undefined;
	if (!id) {
		printJson({ ok: false, error: "Usage: hygiene-keep --id <item id>" });
		process.exit(2);
	}
	const t = args.indexOf("--ternbot");
	keepHygiene([id], t >= 0 ? args[t + 1] : undefined);
	printJson({ ok: true, id });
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
	// Strict create-only: Usage: create <preset> <name> [--session NAME] [--role TEXT] [--cwd ABS] [--model ID] [--dry-run] [goal...]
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
	let model: string | undefined;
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
		} else if (args[i] === "--model" && args[i + 1]) {
			model = args[i + 1].trim() || undefined;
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
		model,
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
	// Usage: spawn-preset <preset> [name] [--session NAME] [--role TEXT] [--cwd ABS] [--model ID] [goal...]
	const presetRaw = (args[0] || "scout").toLowerCase() as TernBotPresetName;
	const preset: TernBotPresetName = presetRaw in PRESETS ? presetRaw : "custom";
	let name = args[1] && !args[1].startsWith("--") ? args[1] : preset;
	let targetSession: string | undefined;
	let customRole: string | undefined;
	let cwd: string | undefined;
	let model: string | undefined;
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
		} else if (args[i] === "--model" && args[i + 1]) {
			model = args[i + 1].trim() || undefined;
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
		model,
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

if (cmd === "model") {
	// Usage: model <bot> [ID | --clear]: show, pin or clear the omp model a bot launches with.
	// A live bot keeps its current model until its next wake, reconnect or relaunch.
	const reg = loadRegistry();
	const bot = resolveBotByToken(args[0] || "", reg);
	if (!bot) {
		printJson({ ok: false, error: `Unknown bot: ${args[0] || ""}` });
		process.exit(1);
	}
	const value = (args[1] || "").trim();
	if (!value) {
		printJson({ ok: true, botId: bot.id, model: bot.model ?? null });
		process.exit(0);
	}
	const { bot: saved } = createOrUpdateBot({ name: bot.id, cwd: bot.cwd, model: value === "--clear" ? null : value });
	printJson({ ok: true, botId: saved.id, model: saved.model ?? null, live: Boolean(await liveRuntime(saved.id)) });
	process.exit(0);
}

if (cmd === "wake") {
	// Usage: wake <bot> [windowKey]. A window key routes every tern call (the launcher's
	// new tab and focus included) to the window that asked, never the first window "".
	const [botId = "", window] = args;
	if (window !== undefined) process.env.TERN_WINDOW_KEY = window;
	const reg = loadRegistry();
	const bot = resolveBotByToken(botId, reg);
	if (!bot) {
		printJson({ ok: false, error: `Unknown bot: ${botId}` });
		process.exit(1);
	}
	const existing = await liveRuntime(bot.id);
	if (existing) {
		if (window !== undefined && !focusChat(bot.id, existing.ternPane, window)) {
			printJson({ ok: false, error: `Could not open @${bot.id} in this window. Refresh Bots and try again.` });
			process.exit(1);
		}
		if (window === undefined) focusPaneBestEffort(existing.ternPane);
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
	if (window === undefined) {
		printJson({ ok: true, botId: bot.id, block: out });
		process.exit(0);
	}
	// Bounded wait for the bot to register its pane, then focus it as open-chat does.
	let ternPane: string | undefined;
	await waitFor(async () => Boolean((ternPane = (await liveRuntime(bot.id, bot.sessionId))?.ternPane)), 15000);
	if (focusChat(bot.id, ternPane, window)) {
		printJson({ ok: true, botId: bot.id, ternPane });
		process.exit(0);
	}
	printJson({ ok: false, error: `@${bot.id} is waking but its OMP tab is not ready yet. Tap it again in a moment.` });
	process.exit(1);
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

// `forward <bot> <text> --from <botId> [--attach PATH]...` is `send` with a provenance marker and a one-hop guard.
if (cmd === "send" || cmd === "forward" || cmd === "stop" || cmd === "sleep") {
	// Inside a bot process the owner label is never ours to use: a bot's `send` is a forward
	// from that bot, and its stop/sleep carry its id. Only the Hub (no TERNBOT_BOT_ID) speaks as "hub".
	// This is a label check, not a security boundary: same-user code can unset the env or write to the socket.
	const selfBot = (process.env.TERNBOT_BOT_ID || "").trim();
	const forwarding = cmd === "forward" || (cmd === "send" && !!selfBot);
	const carries = cmd === "send" || forwarding;
	const botId = args[0] || "";
	let fromId = "";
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
		if (!restOnly && forwarding && token === "--from") {
			const raw = (args[++i] || "").trim().replace(/^@/, "");
			fromId = raw ? normalizeBotId(raw) : "";
			continue;
		}
		if (!restOnly && carries && token === "--attach") {
			if (!args[i + 1]) {
				printJson({ ok: false, error: "--attach requires a file path" });
				process.exit(1);
			}
			rawAttachPaths.push(args[i + 1]);
			i++;
			continue;
		}
		if (!restOnly && carries && token.startsWith("--attach=")) {
			rawAttachPaths.push(token.slice("--attach=".length));
			continue;
		}
		textParts.push(token);
	}
	if (selfBot && forwarding) {
		if (fromId && fromId !== normalizeBotId(selfBot)) {
			printJson({ ok: false, error: `a bot may only send as itself (${selfBot})` });
			process.exit(1);
		}
		fromId = normalizeBotId(selfBot);
	}
	let text = textParts.join(" ").trim();
	const reg = loadRegistry();
	const target = resolveTarget(botId, reg);
	if (forwarding) {
		if (!fromId) {
			printJson({ ok: false, error: "forward needs --from <botId>" });
			process.exit(1);
		}
		const refused = checkForward(fromId, target, text, rawAttachPaths.length);
		if (refused) {
			printJson({ ok: false, error: refused, ...(refused === "unknown_target" ? { target: botId } : {}) });
			process.exit(1);
		}
		text = forwardText(fromId, text);
	}
	if (!target) {
		printJson({ ok: false, error: `Unknown bot: ${botId}` });
		process.exit(1);
	}
	const bot = target.bot;
	const targetId = target.id;
	const sender = forwarding ? fromId : selfBot ? normalizeBotId(selfBot) : "hub";
	// A forwarder passes its own paths; resolve them where it runs, not in the target's folder.
	const targetCwd = forwarding ? process.cwd() : (bot?.cwd ?? reg.primary.cwd);
	const rt = readRuntimeRecord(targetId);

	if (cmd === "stop") {
		if (!rt) {
			printJson({ ok: true, note: `${targetId} is already sleeping.` });
			process.exit(0);
		}
		const res = await sendBotIpc(targetId, { type: "stop", from: sender, reason: "stop" }, 6000);
		printJson(res);
		process.exit(res.ok ? 0 : 1);
	}

	if (cmd === "sleep") {
		if (!rt) {
			printJson({ ok: true, note: `${targetId} is already sleeping.` });
			process.exit(0);
		}
		const res = await sendBotIpc(targetId, { type: "sleep", from: sender }, 4000);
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
	// A live bot without its socket (after an install or a restored tab): reconnect it on its
	// session, wait for the socket, then deliver as usual.
	if (rt && !existsSync(socketPathFor(targetId))) {
		const rc = await reconnectBot(targetId, receiptSession, true, true);
		if (!rc.ok) {
			printJson({ ok: false, waiting: rc.waiting, error: rc.waiting ? `@${targetId} is busy; not sent yet. TernBot reconnects it once its turn ends.` : rc.error });
			process.exit(1);
		}
		if (!(await waitFor(() => existsSync(socketPathFor(targetId)), 20_000))) {
			printJson({ ok: false, error: `@${targetId} restarted but did not come back within 20 s; not sent.` });
			process.exit(1);
		}
	}
	// Written before delivery so a bot that starts its run first can still raise it.
	if (clientId) markReceipts(receiptSession, [clientId], "sent");
	let result;
	if (rt) {
		try {
			result = await sendBotIpc(
				targetId,
				{
					type: "prompt",
					from: sender,
					text,
					...(clientId ? { clientId } : {}),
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
		const wakePrompt = attachments.length > 0 ? buildPromptText(sender, text, attachments) : text;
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

	// A held message is queued in the bot's inbox; the bot raises it to seen when it arrives.
	if (clientId) markReceipts(receiptSession, [clientId], result?.held === true ? "queued" : "delivered");
	appendFeedItem(receiptSession, {
		...(clientId ? { id: clientId } : {}),
		botId: targetId,
		author: forwarding ? `@${fromId} → @${targetId}` : `You → @${targetId}`,
		icon: bot?.icon ?? "✨",
		side: "end",
		text,
		...(attachments.length > 0 ? { attachments } : {}),
		ternSession: bot?.ternSession ?? reg.primary.ternSession,
	});

	printJson(forwarding ? { ...result, forwarded: true, from: fromId } : result);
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
