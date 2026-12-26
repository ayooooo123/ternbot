#!/usr/bin/env bun
import { createHash, randomUUID } from "node:crypto";
import { existsSync, type FSWatcher, mkdirSync, readFileSync, realpathSync, renameSync, statSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { answerCard, classify, hubApprovals } from "./gate.ts";
import {
	formatByteSize,
	listRecentAttachableFiles,
	MAX_ATTACHMENTS_PER_MESSAGE,
	resolveAttachments,
	saveAttachmentBuffer,
	type RecentAttachableItem,
} from "./attachments.ts";
import {
	CATCHUP_ROW_CAP,
	type Catchup,
	type CatchupItem,
	catchupRows,
	computeCatchup,
	loadCatchupInput,
} from "./catchup.ts";
import { defaultPaths as hivePaths, ingest as hiveIngest } from "./hive.ts";
import { type HistoryCursor, olderPage, openHistory } from "./history.ts";
import type { HygieneItem, HygienePlan } from "./hygiene.ts";
import {
	canRetireHygiene,
	hygieneKindLabel,
	hygieneQueue,
	linkDecision,
	mergeHistory,
	liveTurnView,
	openAsk,
	outboxProps,
	replyVariant,
	runtimeIdFromFile,
	splitReply,
	workingText,
} from "./hubwire.ts";
import { sendBotIpc, subscribeBot } from "./ipc.ts";
import { deriveRows, evaluate, wakeText } from "./ledger.ts";
import type { BotHealth, LedgerState } from "./ledger-types.ts";
import { probeProofs, readBotHealth } from "./probes.ts";
import { wakeResearch } from "./release-wake.ts";
import { loadLedgerState, loadPromises, saveLedgerState } from "./promises.ts";
import {
	applyBotEvent,
	emptyHubLive,
	type HubLive,
	markDelivered,
	markQueued,
	markFailed,
	queueSend,
	removeSend,
	setLink,
} from "./live.ts";
import { isBotTraffic, isPidAlive, listLiveRuntimes, loadRegistry, readRuntimeRecord, rowSender, RUNTIME_DIR, TERNBOT_DIR } from "./registry.ts";
import { buildSnapshot, inspectTernAsync, type TernView } from "./snapshot.ts";
import { connect, type Key, Node, type Session, type ViewInput } from "@stencil-hq/tern";
import {
	adjacentUtf16Cursor,
	formatOsc7577Clear,
	formatOsc7577Resume,
	HubScreen,
	PasteReader,
	type PastePayload,
	paneRows,
	utf16Splice,
} from "./tern-extras.ts";
import type { TernBotAttachment, TernBotFeedItem, TernBotReceipt, TernBotTrace } from "./types.ts";

const HOME = homedir();
const CLI_PATH = join(import.meta.dir, "cli.ts");
const STATE_PATH = join(TERNBOT_DIR, "runtime", "hub-state.json");

/** The cursor one word left or right of `cursor`: past any spaces, then to the word's far edge. */
function wordCursor(text: string, cursor: number, forward: boolean): number {
	let i = cursor;
	if (forward) {
		while (i < text.length && /\s/.test(text[i]!)) i++;
		while (i < text.length && !/\s/.test(text[i]!)) i++;
	} else {
		while (i > 0 && /\s/.test(text[i - 1]!)) i--;
		while (i > 0 && !/\s/.test(text[i - 1]!)) i--;
	}
	return i;
}

// Tern's phone hold listener covers only the `main` region, so a long press in a
// sheet (`layer`) fell through to Tern's pane menu (Kill, Restart…). A sheet's own
// `menu` takes the press first.
const SHEET_ACTIONS = {
	outside: "sheet:close",
	menu: [
		{ id: "sheet:close", label: "Close" },
		{ id: "copy", hidden: true },
	],
};
const MAX_PREVIEW_BYTES = 4 * 1024 * 1024;
const MAX_UNDO_STEPS = 40;

const GROUP_HEADS = ["Needs you", "Working", "Ready", "Not connected", "Sleeping", "Other"] as const;
const PRIORITY: Record<string, number> = {
	blocked: 1,
	working: 2,
	idle: 3,
	native: 4,
	sleeping: 5,
};
const STATUS: Record<string, string> = {
	blocked: "Needs you",
	working: "Working",
	idle: "Ready",
	native: "Not connected",
	sleeping: "Sleeping",
	offline: "Offline",
	connecting: "Connecting…",
};
/** Avatar status dot tone per run state; sleeping and offline draw no dot. */
const PRESENCE: Record<string, string> = {
	blocked: "warning",
	working: "pending",
	idle: "success",
	native: "info",
};
const SYMBOL: Record<string, string> = {
	primary: "sparkle",
	scout: "compass",
	ship: "rocket",
	lab: "activity",
	fleet: "layers",
};

interface Starter {
	label: string;
	text: string;
}

const STARTERS: Record<string, Starter[]> = {
	primary: [
		{
			label: "Today",
			text: "Plan today using only tasks and deadlines I’ve shared in this chat. Pick up to three priorities, the first step and any follow-ups due. Ask about missing details. Don’t open other apps or take action.",
		},
		{ label: "Brief me", text: "Give me a three-line status update." },
		{
			label: "Follow up",
			text: "From this chat, list what I owe people and what I’m waiting on. Draft a short follow-up for the most time-sensitive item. Don’t contact anyone.",
		},
	],
	blocked: [
		{ label: "What’s blocked?", text: "Summarize the blocker in two lines." },
		{ label: "Options", text: "What are my options and which do you recommend?" },
	],
	working: [
		{ label: "Progress", text: "How is the task going?" },
		{ label: "Wrap up", text: "Finish the current step and summarize the result." },
	],
	lab: [
		{ label: "Next run", text: "Run the next iteration." },
		{ label: "Best result", text: "Show the best result so far." },
	],
	ship: [
		{ label: "Changes", text: "Summarize the changes you made." },
		{ label: "Verify", text: "Run the checks for your changes." },
	],
	scout: [
		{ label: "Findings", text: "Summarize the findings with file and line references." },
		{ label: "Next step", text: "What should we check next?" },
	],
	fleet: [
		{ label: "Health check", text: "Check the health of the fleet." },
		{ label: "CI status", text: "Which CI checks need attention?" },
	],
	custom: [
		{ label: "Status", text: "What is the current status?" },
		{ label: "Next step", text: "Propose the next step." },
	],
};

const PRESET_OPTIONS = [
	{ value: "scout", label: "Scout", detail: "Investigate" },
	{ value: "ship", label: "Ship", detail: "Implement" },
	{ value: "lab", label: "Lab", detail: "Experiment" },
	{ value: "fleet", label: "Fleet", detail: "Operations" },
	{ value: "custom", label: "Custom", detail: "Your instructions" },
];

interface BotInfo {
	id: string;
	name: string;
	icon: string;
	color: string;
	preset: string;
	role: string;
	cwd: string;
	ternSession: string;
	ternPane?: string;
	browserProfile?: string;
	state: string;
	activity?: string;
	sessionId?: string;
	model?: string | null;
	pinnedModel?: string | null;
	library?: Array<{ title: string; pathOrUrl: string }>;
}

interface PrimaryInfo {
	sessionId: string;
	cwd: string;
	ternSession: string;
	state: string;
	activity?: string;
	ternPane?: string;
	model?: string | null;
}

interface FeedItem {
	id: string;
	botId: string;
	author: string;
	side: "start" | "end";
	text: string;
	attachments?: TernBotAttachment[];
	createdAt: string;
	receipt?: TernBotReceipt;
	trace?: TernBotTrace;
	approval?: TernBotFeedItem["approval"];
}

const TOOL_ICONS: Record<string, string> = { bash: "terminal", web_search: "globe" };

/** A reply's thinking and tool calls as a Tern `trace`: folded on replies, an open rail while working. */
function traceNode(key: string, trace: TernBotTrace, live: boolean): HubNode | null {
	const lines: Record<string, unknown>[] = [];
	const children: HubNode[] = [];
	if (trace.thinking) {
		const id = `${key}-think`;
		lines.push({ id, icon: "clock", title: live ? "Thinking" : "Thought", status: "done" });
		// Tern pairs content with a line by the child's `key` prop, which uiNode keeps for ids only.
		children.push({ k: "md", key: id, p: { key: id, text: trace.thinking, run: false } });
	}
	if (trace.more) lines.push({ id: `${key}-more`, title: `${trace.more} earlier steps`, status: "done" });
	for (const step of trace.tools ?? []) {
		lines.push({
			id: `${key}-${step.id}`,
			...(TOOL_ICONS[step.name] ? { icon: TOOL_ICONS[step.name] } : {}),
			title: step.name,
			...(step.target ? { target: step.target } : {}),
			...(step.hint ?? step.intent ? { detail: step.hint ?? step.intent } : {}),
			status: step.status,
		});
	}
	if (lines.length === 0) return null;
	const running = live && (trace.tools ?? []).some((s) => s.status === "running");
	return uiNode(
		"trace",
		{
			key,
			role: "tb-trace",
			variant: live ? "rail" : "summary",
			status: running || live ? "running" : (trace.tools ?? []).some((s) => s.status === "error") ? "error" : "done",
			...(live ? { title: "Working" } : { summary: trace.tools?.length ? "Worked" : "Thought" }),
			lines,
		},
		children,
	);
}

/** Retry spacing and cap for a message to a busy bot whose socket is missing. */
const HUB_RECONNECT_RETRY_MS = 15_000;
const HUB_RECONNECT_TRIES = 40;

/** A message the Hub showed at once, before the bot confirmed it. */
interface Outgoing {
	clientId: string;
	botId: string;
	text: string;
	attachments: TernBotAttachment[];
	createdAt: string;
	phase: "sending" | "queued" | "delivered" | "failed";
	error?: string;
	/** Delivery attempts made while the bot was busy reconnecting. */
	tries?: number;
}

type ReceiptView = "sending" | "failed" | TernBotReceipt;

/** Status line and chip for each receipt step; `count: 0` reads as status, not a vote. */
function receiptProps(view: ReceiptView, clientId: string): Record<string, unknown> {
	switch (view) {
		case "sending":
			return { pending: true, status: "Sending…", reactions: [{ text: "🕓", count: 0 }] };
		case "failed":
			return {
				status: "Not delivered",
				reactions: [{ text: "⚠️", count: 0 }],
				actions: [{ act: `retry:${clientId}`, icon: "refresh", title: "Retry" }],
			};
		case "queued":
			return { pending: true, status: "Queued", reactions: [{ text: "🕓", count: 0 }] };
		case "sent":
		case "delivered":
			return { status: "Delivered", reactions: [{ text: "👀", count: 0 }] };
		case "seen":
			return { status: "Seen", reactions: [{ text: "👀", count: 0 }] };
		case "done":
			return { reactions: [{ text: "✅", count: 0 }] };
	}
}

interface Suggestion {
	key: string;
	repo: string;
	cwd: string;
	name: string;
	preset: string;
	reason: string;
}

interface UndoEntry {
	text: string;
	cursor: number;
}

interface Draft {
	text: string;
	cursor: number;
	revision: number;
	attachments: TernBotAttachment[];
	undo: UndoEntry[];
}

interface HubHygieneState {
	plan: HygienePlan | null;
	loading: boolean;
	error: string | null;
	index: number;
	expanded: string | null;
	dismissed: Record<string, boolean>;
	applied: string[];
}

interface HubState {
	primary: PrimaryInfo | null;
	bots: BotInfo[];
	sessions: string[];
	feed: FeedItem[];
	live: { botId: string; trace: TernBotTrace } | null;
	feedFor: string | null;
	suggestions: Suggestion[];
	lastSnapshotRaw: string;
	snapshotError: string | null;
	targetSession: string;
	selected: string;
	selectionVersion: number;
	activeSheet: null | "spawn" | "inspect" | "team" | "attach" | "hygiene";
	confirmDelete: string | null;
	openMenu: string | null;
	drafts: Record<string, Draft>;
	focusedField: "draft" | "attach_path" | "name" | "task" | "role";
	form: Record<"name" | "task" | "role", Draft>;
	attachInput: Draft;
	attachError: string | null;
	recentFiles: RecentAttachableItem[];
	recentLoading: boolean;
	newPreset: string;
	project: Suggestion | null;
	busy: boolean;
	notice: string | null;
	lastError: string | null;
	hygiene: HubHygieneState;
	blobCache: Map<string, string>;
	catchup: CatchupSaved;
	catchupOpen: boolean;
	catchupData: Catchup | null;
	catchupByButton: boolean;
	catchupShowAll: boolean;
}

interface CatchupSaved {
	lastLooked?: string;
	day?: string;
	seen: Record<string, string>;
	dismissed: Record<string, string>;
	snoozed: Record<string, string>;
}

function strMap(v: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (v && typeof v === "object") {
		for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (typeof x === "string") out[k] = x;
	}
	return out;
}

function loadCatchupSaved(v: unknown): CatchupSaved {
	const r = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
	return {
		lastLooked: typeof r.lastLooked === "string" ? r.lastLooked : undefined,
		day: typeof r.day === "string" ? r.day : undefined,
		seen: strMap(r.seen),
		dismissed: strMap(r.dismissed),
		snoozed: strMap(r.snoozed),
	};
}

function localDay(d = new Date()): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function nextMorning(now = new Date()): string {
	const d = new Date(now);
	d.setHours(8, 0, 0, 0);
	if (d <= now) d.setDate(d.getDate() + 1);
	return d.toISOString();
}

const HUB_EXTRA_CSS = `
/* Name over status ("Primary" / "Ready"), never run together; long text ends in an ellipsis. */
.tb-label {
  display: flex;
  flex-direction: column;
  min-width: 0;
  gap: 1px;
}
.tb-name,
.tb-detail {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tb-name {
  font-weight: 550;
}
.tb-detail {
  font-size: 12px;
  color: var(--t3);
}
[data-role="tb-bar"] {
  min-height: 28px;
  padding: 0 2px;
}
[data-role="tb-bar"] .sf-attach {
	width: 30px;
	height: 30px;
	border-radius: 15px;
}
/* Touch clients get Tern's own + (.sf-attach) ahead of ours: keep one. */
.sf-attach ~ [data-role="tb-desktop-attach"] {
	display: none;
}
.tb-bar-hint {
  font-size: 11px;
  color: var(--t3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
`;

// ── Node builder helpers matching tern.ui JSON shapes ─────────────────────

/** The Hub's tree before ids: `key` names a node among its siblings. */
export interface HubNode {
	key?: string;
	k: string;
	p?: Record<string, unknown>;
	c?: HubNode[];
}

function sanitizeKey(raw: string): string {
	return raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "n";
}

/** A lone surrogate makes Tern reject the whole frame; `v` itself when it has none. */
function wellFormed(v: unknown): unknown {
	if (typeof v === "string") return v.isWellFormed() ? v : v.toWellFormed();
	if (Array.isArray(v)) {
		let out: unknown[] | undefined;
		for (let i = 0; i < v.length; i++) {
			const x = wellFormed(v[i]);
			if (x !== v[i]) (out ??= v.slice())[i] = x;
		}
		return out ?? v;
	}
	if (v && typeof v === "object") {
		let out: Record<string, unknown> | undefined;
		for (const k in v) {
			const x = (v as Record<string, unknown>)[k];
			const y = wellFormed(x);
			if (y !== x) (out ??= { ...(v as Record<string, unknown>) })[k] = y;
		}
		return out ?? v;
	}
	return v;
}

/** SDK nodes already built for a Hub node, so an unchanged message is not converted again. */
const built = new WeakMap<HubNode, { key: string | undefined; node: Node }>();

/**
 * The SDK node of a Hub tree. A child's id is its `key` (sanitized; a repeat gets `-1`,
 * `-2`…) or, without one, its index, so the event routing and focus ids below stay
 * stable; a message's `avatar` names its child by key and goes out as the SDK's `avatar` slot.
 */
export function toNode(tree: HubNode, key?: string): Node {
	const hit = built.get(tree);
	if (hit && hit.key === key) return hit.node;
	const props = { ...(tree.p ? (wellFormed(tree.p) as Record<string, unknown>) : {}) };
	// A trace's content keeps its own `key` prop: Tern pairs it with the line of that id.
	if (key !== undefined && props.key === undefined) props.key = key;
	const avatar = typeof props.avatar === "string" ? (props.avatar as string) : undefined;
	const used = new Map<string, number>();
	let slotted = false;
	const children = (tree.c ?? []).map((child) => {
		if (avatar !== undefined && child.key === avatar && !slotted) {
			slotted = true;
			return toNode(child, "avatar");
		}
		if (!child.key) return toNode(child);
		const base = sanitizeKey(child.key);
		const seen = used.get(base) ?? 0;
		used.set(base, seen + 1);
		return toNode(child, seen === 0 ? base : `${base}-${seen}`);
	});
	if (slotted) delete props.avatar;
	const node = new Node(tree.k, props as Record<string, never>, children, undefined, slotted ? ["avatar"] : []);
	built.set(tree, { key, node });
	return node;
}

function span(t: string, s = ""): { t: string; s?: string } {
	return s ? { t, s } : { t };
}

function uiNode(k: string, p?: Record<string, unknown>, c?: HubNode[]): HubNode {
	const key = typeof p?.key === "string" ? p.key : undefined;
	const props: Record<string, unknown> = {};
	if (p) {
		for (const [pk, pv] of Object.entries(p)) {
			if (pk !== "key" && pv !== undefined && pv !== null) {
				props[pk] = pv;
			}
		}
	}
	return {
		key,
		k,
		p: Object.keys(props).length > 0 ? props : undefined,
		c: c && c.length > 0 ? c : undefined,
	};
}

function uiCol(c: HubNode[], p?: Record<string, unknown>): HubNode {
	return uiNode("col", { gap: "sm", ...p }, c);
}

function uiRow(c: HubNode[], p?: Record<string, unknown>): HubNode {
	return uiNode("row", { gap: "sm", ...p }, c);
}

function uiEl(tag: string, p?: Record<string, unknown>, c?: HubNode[]): HubNode {
	return uiNode("el", { tag, ...p }, c);
}

function uiButton(text: string, p?: Record<string, unknown>): HubNode {
	return uiNode("button", { text, ...p });
}

function uiText(spans: Array<{ t: string; s?: string }> | string, p?: Record<string, unknown>): HubNode {
	const list = typeof spans === "string" ? [span(spans)] : spans;
	return uiNode("text", { spans: list, ...p });
}

function uiMd(text: string): HubNode {
	return uiNode("md", { text, run: false });
}

function uiKv(items: Array<[string, string]>): HubNode {
	return uiNode("kv", {
		items: items.map(([k, v]) => ({ k: [span(k)], v: [span(v)] })),
	});
}

// ── State & path helpers ──────────────────────────────────────────────────

function newEmptyDraft(): Draft {
	return { text: "", cursor: 0, revision: 0, attachments: [], undo: [] };
}

function newForm(): Record<"name" | "task" | "role", Draft> {
	return {
		name: newEmptyDraft(),
		task: newEmptyDraft(),
		role: newEmptyDraft(),
	};
}

type SavedDraft = { text: string; cursor: number; attachments: TernBotAttachment[] };

function loadSavedDrafts(raw: unknown): Record<string, Draft> {
	const out: Record<string, Draft> = {};
	if (!raw || typeof raw !== "object") return out;
	for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
		const d = v as Partial<SavedDraft> | null;
		if (!d || typeof d.text !== "string") continue;
		const attachments = Array.isArray(d.attachments)
			? d.attachments.filter((a) => a && typeof a.path === "string" && existsSync(a.path))
			: [];
		if (!d.text && attachments.length === 0) continue;
		const cursor = Math.min(Math.max(0, Number(d.cursor) || 0), d.text.length);
		out[id] = { ...newEmptyDraft(), text: d.text, cursor, attachments };
	}
	return out;
}

function savedDrafts(drafts: Record<string, Draft>): Record<string, SavedDraft> {
	const out: Record<string, SavedDraft> = {};
	for (const [id, d] of Object.entries(drafts)) {
		if (!d.text && d.attachments.length === 0) continue;
		out[id] = { text: d.text, cursor: d.cursor, attachments: d.attachments };
	}
	return out;
}

const HIVE_INTERVAL_MS = 15 * 60 * 1000;
const LEDGER_INTERVAL_MS = 60 * 1000;
const LEDGER_FIRST_MS = 20 * 1000;
const EMPTY_CATCHUP: Catchup = { needs: [], dropped: [], moving: [], done: [] };
const ledgerLogged = new Set<string>();

function logLedgerOnce(kind: string, err: unknown): void {
	if (ledgerLogged.has(kind)) return;
	ledgerLogged.add(kind);
	console.error(`ledger: ${kind} failed: ${err instanceof Error ? err.message : String(err)}`);
}
let hiveMissingLogged = false;

/** One read-only pass of the X likes DB into hive.jsonl; a missing DB logs once and is skipped. */
function runHiveIngest(): void {
	const { dbPath } = hivePaths();
	if (!existsSync(dbPath)) {
		if (!hiveMissingLogged) console.error(`hive: no X likes DB at ${dbPath}; skipping ingest`);
		hiveMissingLogged = true;
		return;
	}
	hiveMissingLogged = false;
	try {
		hiveIngest();
	} catch (err) {
		console.error(`hive: ingest failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}

function loadSavedState(): {
	selected?: string;
	targetSession?: string;
	drafts: Record<string, Draft>;
	catchup: CatchupSaved;
} {
	try {
		if (!existsSync(STATE_PATH)) return { drafts: {}, catchup: loadCatchupSaved(undefined) };
		const raw = JSON.parse(readFileSync(STATE_PATH, "utf8")) as Record<string, unknown>;
		return {
			selected: typeof raw.selected === "string" ? raw.selected : undefined,
			targetSession: typeof raw.targetSession === "string" ? raw.targetSession : undefined,
			drafts: loadSavedDrafts(raw.drafts),
			catchup: loadCatchupSaved(raw.catchup),
		};
	} catch {
		return { drafts: {}, catchup: loadCatchupSaved(undefined) };
	}
}

function saveState(s: HubState): void {
	try {
		mkdirSync(dirname(STATE_PATH), { recursive: true, mode: 0o700 });
		const tmp = `${STATE_PATH}.${process.pid}.tmp`;
		writeFileSync(
			tmp,
			JSON.stringify({
				selected: s.selected,
				targetSession: s.targetSession,
				drafts: savedDrafts(s.drafts),
				catchup: s.catchup,
			}),
			{ mode: 0o600 },
		);
		renameSync(tmp, STATE_PATH);
	} catch {
		// Non-fatal state persistence error
	}
}

function findBot(bots: BotInfo[], id: string): BotInfo | undefined {
	return bots.find((b) => b.id === id);
}

function sortByUrgency(a: BotInfo, b: BotInfo): number {
	const pa = PRIORITY[a.state] ?? GROUP_HEADS.length;
	const pb = PRIORITY[b.state] ?? GROUP_HEADS.length;
	return pa === pb ? a.id.localeCompare(b.id) : pa - pb;
}

function nextUniqueName(bots: BotInfo[], base: string): string {
	const taken = new Set<string>(["primary", ...bots.map((b) => b.id.toLowerCase())]);
	if (!taken.has(base.toLowerCase())) return base;
	for (let i = 2; i < 100; i++) {
		const cand = `${base}-${i}`;
		if (!taken.has(cand.toLowerCase())) return cand;
	}
	return `${base}-new`;
}

function attachmentKey(att: TernBotAttachment): string {
	return createHash("sha256").update(att.path).digest("hex").slice(0, 12);
}

function formatShortTime(iso?: string): string {
	if (!iso || iso.length < 16) return "";
	return iso.slice(11, 16);
}

function targetCwd(s: HubState): string {
	const bot = s.selected !== "primary" ? findBot(s.bots, s.selected) : undefined;
	if (bot?.cwd) return bot.cwd;
	if (s.primary?.cwd) return s.primary.cwd;
	return HOME;
}

const MEDIA_LINK_RE = /\[[^\]]*\]\(<?([^)\s>]+\.(?:mp4|mov|webm|mkv|m4v|mp3|m4a|wav|ogg|flac))>?\)/gi;

/**
 * Local audio and video files a reply links to, resolved against the bot's
 * folder. Only files inside that folder count, so a reply cannot pull in
 * other paths. Tern opens a Markdown link as a file, which reads a video as
 * text; a `media` node plays it instead.
 */
export function mediaLinks(text: string, cwd: string): string[] {
	let root: string;
	try {
		root = realpathSync(cwd);
	} catch {
		return [];
	}
	const out: string[] = [];
	for (const m of text.matchAll(MEDIA_LINK_RE)) {
		const raw = m[1]!;
		if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !raw.startsWith("file://")) continue;
		const p = normalizePathCandidate(raw, cwd);
		if (!p) continue;
		try {
			const real = realpathSync(p);
			if (!(real === root || real.startsWith(root + sep)) || !statSync(real).isFile()) continue;
			if (!out.includes(real)) out.push(real);
		} catch {}
	}
	return out;
}

function splitShellTokens(raw: string): string[] {
	const tokens: string[] = [];
	let i = 0;
	const n = raw.length;
	while (i < n) {
		while (i < n && /\s/.test(raw[i]!)) i++;
		if (i >= n) break;
		const parts: string[] = [];
		const q = raw[i];
		if (q === '"' || q === "'") {
			i++;
			while (i < n) {
				const ch = raw[i]!;
				if (ch === "\\" && q === '"' && i + 1 < n) {
					parts.push(raw[i + 1]!);
					i += 2;
				} else if (ch === q) {
					i++;
					break;
				} else {
					parts.push(ch);
					i++;
				}
			}
		} else {
			while (i < n) {
				const ch = raw[i]!;
				if (/\s/.test(ch)) break;
				if (ch === "\\" && i + 1 < n) {
					parts.push(raw[i + 1]!);
					i += 2;
				} else {
					parts.push(ch);
					i++;
				}
			}
		}
		const tok = parts.join("");
		if (tok.length > 0) tokens.push(tok);
	}
	return tokens;
}

function normalizePathCandidate(token: string, cwd: string): string | null {
	if (token.startsWith("file://")) {
		let rest = token.slice(7);
		if (rest.startsWith("localhost")) rest = rest.slice(9);
		if (!rest.startsWith("/")) return null;
		try {
			return decodeURIComponent(rest);
		} catch {
			return rest;
		}
	}
	if (token.startsWith("~/")) return join(HOME, token.slice(2));
	if (token.startsWith("/")) return token;
	if ((token.includes("/") || token.includes(".")) && cwd) {
		return join(cwd, token);
	}
	return null;
}

export function extractCandidatePathsFromText(raw: string, cwd: string): string[] | null {
	const tokens = splitShellTokens(raw);
	if (tokens.length === 0 || tokens.length > MAX_ATTACHMENTS_PER_MESSAGE) return null;
	const paths: string[] = [];
	for (const tok of tokens) {
		const resolved = normalizePathCandidate(tok, cwd);
		if (!resolved || !existsSync(resolved)) return null;
		paths.push(resolved);
	}
	return paths;
}

function parseUriListPaths(uriList: string): string[] {
	const out: string[] = [];
	for (const rawLine of uriList.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const resolved = normalizePathCandidate(line, HOME);
		if (resolved && existsSync(resolved)) out.push(resolved);
	}
	return out;
}

function setDraft(draft: Draft, text: string, cursor: number, recordUndo = true): void {
	if (recordUndo && draft.text !== text) {
		draft.undo.push({ text: draft.text, cursor: draft.cursor });
		if (draft.undo.length > MAX_UNDO_STEPS) draft.undo.shift();
	}
	if (draft.text !== text) draft.revision += 1;
	draft.text = text;
	draft.cursor = Math.max(0, Math.min(text.length, cursor));
}

function undoDraft(draft: Draft): boolean {
	const prev = draft.undo.pop();
	if (!prev) return false;
	draft.revision += 1;
	draft.text = prev.text;
	draft.cursor = prev.cursor;
	return true;
}

function addAttachmentsToDraft(
	draft: Draft,
	items: TernBotAttachment[],
): { added: number; error: string | null } {
	const existing = new Set(draft.attachments.map((a) => a.path));
	let added = 0;
	for (const att of items) {
		if (!att.path || existing.has(att.path)) continue;
		if (draft.attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
			return {
				added,
				error: `You can attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files per message.`,
			};
		}
		draft.attachments.push(att);
		existing.add(att.path);
		added += 1;
	}
	if (added > 0) draft.revision += 1;
	return { added, error: null };
}

function removeAttachmentFromDraft(draft: Draft, idx: number): boolean {
	if (idx < 0 || idx >= draft.attachments.length) return false;
	draft.attachments.splice(idx, 1);
	draft.revision += 1;
	return true;
}

// ── CLI subprocess runner (async, non-blocking) ───────────────────────────

interface CliResult {
	ok: boolean;
	parsed?: Record<string, unknown>;
	error?: string;
}

async function execCli(args: string[], timeoutMs = 15000): Promise<CliResult> {
	const bunBin = process.execPath || "bun";
	// The Hub speaks as the owner; a bot id inherited from whoever opened the tab must not relabel it.
	const { TERNBOT_BOT_ID: _bot, ...env } = process.env;
	const proc = Bun.spawn([bunBin, CLI_PATH, ...args], {
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const timer = setTimeout(() => {
		try {
			proc.kill();
		} catch {
			// Ignore kill errors
		}
	}, timeoutMs);
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		clearTimeout(timer);
		let parsed: Record<string, unknown> | undefined;
		try {
			const obj = JSON.parse(stdout);
			if (obj && typeof obj === "object") parsed = obj as Record<string, unknown>;
		} catch {
			// Non-JSON stdout
		}
		if (exitCode === 0 && parsed?.ok === true) {
			return { ok: true, parsed };
		}
		const msg =
			(typeof parsed?.error === "string" && parsed.error) ||
			stderr.trim() ||
			stdout.trim() ||
			`Command failed (${exitCode})`;
		return { ok: false, parsed, error: msg };
	} catch (err) {
		clearTimeout(timer);
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

// ── Hub controller ────────────────────────────────────────────────────────

export class TernBotHubApp {
	private readonly s: HubState;
	private screen!: HubScreen;
	private readonly paste = new PasteReader();
	private resumeToken = "";
	/** The last nodes of each message in the thread, with the values they were built from. */
	private messageMemo = new Map<string, { sig: unknown[]; nodes: HubNode[] }>();
	/** History the owner opened for a chat: transcript `rows`, and `aged` feed rows that left the feed since. */
	private older: { botId: string; cursor: HistoryCursor; rows: FeedItem[]; aged: FeedItem[]; done: boolean } | null = null;
	/** Messages other bots sent to this one are hidden until the owner asks. */
	private showBotMessages = false;
	/** Models the bot in the Manage sheet can use; null until it answers. */
	private picker: { botId: string; provider: string; models: string[]; error?: string } | null = null;
	private pollTimer: NodeJS.Timeout | undefined = undefined;
	private snapInFlight = false;
	private outbox: Outgoing[] = [];
	/** Sends to one bot run in order; other bots are not held up. */
	private sendChains = new Map<string, Promise<void>>();
	/** Tern rejected a frame and its rebuild; the dock shows why, with a Reload button. */
	private syncLost = false;
	private unmounted = false;
	/** Push state per bot: streaming turn, working phase, receipts, link. */
	private hub: HubLive = emptyHubLive();
	private links = new Map<string, { sub?: { close(): void }; timer?: NodeJS.Timeout; attempt: number }>();
	private runtimeWatch: FSWatcher | undefined;
	private view: TernView | undefined;
	private renderTimer: NodeJS.Timeout | undefined;
	private snapTimer: NodeJS.Timeout | undefined;

	constructor() {
		const saved = loadSavedState();
		const selected = saved.selected || "primary";
		this.s = {
			primary: null,
			bots: [],
			sessions: ["TernBot"],
			feed: [],
			live: null,
			feedFor: null,
			suggestions: [],
			lastSnapshotRaw: "",
			snapshotError: null,
			targetSession: saved.targetSession || "TernBot",
			selected,
			selectionVersion: 0,
			activeSheet: null,
			confirmDelete: null,
			openMenu: null,
			drafts: { [selected]: newEmptyDraft(), ...saved.drafts },
			focusedField: "draft",
			form: newForm(),
			attachInput: newEmptyDraft(),
			attachError: null,
			recentFiles: [],
			recentLoading: false,
			newPreset: "scout",
			project: null,
			busy: false,
			notice: "Syncing…",
			lastError: null,
			hygiene: { plan: null, loading: false, error: null, index: 0, expanded: null, dismissed: {}, applied: [] },
			blobCache: new Map(),
			catchup: saved.catchup,
			catchupOpen: false,
			catchupData: null,
			catchupByButton: false,
			catchupShowAll: false,
		};
	}

	/** Connects through the SDK; `session` is a test seam. */
	async start(session?: Session): Promise<void> {
		const hubLaunch = process.env.TERNBOT_HUB_LAUNCH || join(import.meta.dir, "hub-launch.sh");
		const resumeArgv = existsSync(hubLaunch) ? [hubLaunch] : [process.execPath, join(import.meta.dir, "hub.ts")];
		this.resumeToken = process.env.OSC7577_TOKEN ?? "";
		const resume = formatOsc7577Resume(resumeArgv, this.resumeToken);
		if (resume && !session) process.stdout.write(resume);
		const s =
			session ??
			(await connect({ app: "ternbot", version: "0.6.1", features: ["edit", "undo", "send"], exitHooks: false }));
		if (!s) {
			process.stderr.write("TernBot Hub needs a Tern pane (TSP)\n");
			process.exit(1);
		}
		this.screen = new HubScreen(s, {
			title: "✨ TernBot Hub",
			role: "plugin.ternbot.hub",
			font: "sans",
			stylesheet: HUB_EXTRA_CSS,
			...(session ? { write: () => {} } : {}),
			onSyncLost: () => {
				this.syncLost = true;
				this.render();
			},
		});
		void this.readInput(s);
		if (session) return this.render();
		const today = localDay();
		if (this.s.catchup.day !== today) {
			this.s.catchupOpen = true;
			this.s.catchup.day = today;
			saveState(this.s);
		}
		this.render();
		void this.refreshSnapshot(true, true);
		this.startLinks();
		this.schedulePoll();
		setTimeout(runHiveIngest, 2000);
		setInterval(runHiveIngest, HIVE_INTERVAL_MS);
		this.ledgerFirst = setTimeout(() => void this.ledgerTick(), LEDGER_FIRST_MS);
		this.ledgerFirst.unref?.();
		this.ledgerTimer = setInterval(() => void this.ledgerTick(), LEDGER_INTERVAL_MS);
		this.ledgerTimer.unref?.();

		process.on("SIGINT", () => this.shutdown(0, true));
		process.on("SIGTERM", () => this.shutdown(0, false));
		process.on("SIGHUP", () => this.shutdown(0, false));
	}

	/** Keys, pastes and the events no node handler took, in order. */
	private async readInput(s: Session): Promise<void> {
		for await (const input of s) {
			if (this.unmounted) return;
			if (input.type === "key") {
				if (input.key.name === "paste") this.handlePaste({ text: input.key.text ?? "", mimes: ["text/plain"] });
				else this.handleKey(input.key);
			} else if (input.type === "clipboard") {
				const got = this.paste.feed(input.bytes);
				if (got.write) this.screen.write(got.write);
				if (got.paste) this.handlePaste(got.paste);
			} else {
				const ev = input.event.raw as Record<string, unknown>;
				if (ev.ev === "resize") this.render();
				else if (this.screen.take(ev, () => this.shutdown(0))) this.handleSurfaceEvent(ev);
			}
		}
		if (!this.unmounted) this.shutdown(0);
	}

	private shutdown(code: number, clearResume = false): void {
		if (this.draftSaveTimer) {
			clearTimeout(this.draftSaveTimer);
			saveState(this.s);
		}
		if (this.unmounted) return;
		this.unmounted = true;
		clearTimeout(this.ledgerFirst);
		clearInterval(this.ledgerTimer);
		clearTimeout(this.pollTimer);
		this.pollTimer = undefined;
		this.runtimeWatch?.close();
		for (const link of this.links.values()) {
			clearTimeout(link.timer);
			link.sub?.close();
		}
		this.links.clear();
		const clear = clearResume ? formatOsc7577Clear(this.resumeToken) : null;
		void this.screen.close(clear).finally(() => process.exit(code));
	}

	private ledgerFirst?: NodeJS.Timeout;
	private ledgerTimer?: NodeJS.Timeout;
	private ledgerBusy = false;
	/** Last ledger state, so dedup and the gh budget hold even when the state file cannot be written. */
	private ledgerMem?: LedgerState;

	/** Promise ledger watcher: probe proofs read-only, wake Primary once per change (information only). */
	private nextReleaseCheck = 0;
	private async ledgerTick(): Promise<void> {
		if (this.ledgerBusy || this.unmounted) return;
		this.ledgerBusy = true;
		try {
			const explicit = loadPromises();
			// Memory after the first tick (holds even if a save failed); disk on start, so a restart keeps dedup.
			const prev = this.ledgerMem ?? loadLedgerState();
			// A kept row no longer covers its owner: the fallback rows come back for that bot.
			const live = explicit.filter((r) => prev.states[r.id]?.state !== "kept");
			const rows = [...explicit, ...deriveRows(this.s.catchupData ?? EMPTY_CATCHUP, live)];
			const now = new Date();
			const { proofs, ghCalls } = await probeProofs(rows, prev, now);
			let bots: BotHealth[] = [];
			try {
				bots = readBotHealth(now);
			} catch (err) {
				logLedgerOnce("bot health", err);
			}
			const nowIso = now.toISOString();
			const { wakes, state } = evaluate(rows, { now: nowIso, proofs, bots }, prev);
			state.ghCalls = ghCalls;
			const byId = new Map(rows.map((r) => [r.id, r]));
			for (const w of wakes) {
				let sent = false;
				try {
					const res = await sendBotIpc(
						"primary",
						{ type: "prompt", from: "ledger", text: wakeText(w, w.rowId ? byId.get(w.rowId) : undefined), deliverAs: "followUp" },
						4000,
					);
					sent = res.ok;
					if (!res.ok) logLedgerOnce("wake send", new Error(res.error ?? "not ok"));
				} catch (err) {
					logLedgerOnce("wake send", err);
				}
				// Not delivered: forget the key so a later tick retries (evaluate re-emits a wake whose key is not sent).
				if (!sent) {
					state.sent = state.sent.filter((k) => k !== w.key);
					// Drop this tick's wake event too, so the retry is scored once.
					const i = state.events.findLastIndex((e) => e.at === nowIso && e.kind === w.kind && e.rowId === w.rowId && e.botId === w.botId);
					if (i >= 0) state.events.splice(i, 1);
				}
			}
			if (now.getTime() >= this.nextReleaseCheck && ghCalls.length < 20 && this.s.bots.some(b => b.id === "ternbot-research")) {
				this.nextReleaseCheck = now.getTime() + 3600_000;
				try {
					await wakeResearch(TERNBOT_DIR, ghCalls, now, async args => (await execCli(args, 45_000)).ok);
				} catch (err) {
					logLedgerOnce("release watcher", err);
				}
			}
			this.ledgerMem = state;
			saveLedgerState(state);
		} catch (err) {
			logLedgerOnce("tick", err);
		} finally {
			this.ledgerBusy = false;
		}
	}

	/** Slow poll: Tern's tabs are only seen by inspect, so it runs while some bot has no link. */
	private schedulePoll(): void {
		if (this.unmounted) return;
		clearTimeout(this.pollTimer);
		this.pollTimer = setTimeout(() => {
			const ids = ["primary", ...this.s.bots.map((b) => b.id)];
			const unlinked = !this.s.lastSnapshotRaw || ids.some((id) => this.hub.bots[id]?.link !== "live");
			if (!unlinked && this.reconnectPending.size === 0) return this.schedulePoll();
			void this.refreshSnapshot(false, true)
				.then(() => this.retryReconnects())
				.finally(() => this.schedulePoll());
		}, 15000);
	}

	/** Coalesces bursts of events into one frame. */
	private scheduleRender(): void {
		if (this.renderTimer || this.unmounted) return;
		this.renderTimer = setTimeout(() => {
			this.renderTimer = undefined;
			if (!this.unmounted) this.render();
		}, 16);
	}

	/** Rebuilds the snapshot in-process (no inspect) soon after state or reply events. */
	private scheduleSnapshot(): void {
		if (this.snapTimer || this.unmounted) return;
		this.snapTimer = setTimeout(() => {
			this.snapTimer = undefined;
			void this.refreshSnapshot(true);
		}, 50);
	}

	private startLinks(): void {
		for (const id of Object.keys(listLiveRuntimes())) this.ensureLink(id);
		try {
			mkdirSync(RUNTIME_DIR, { recursive: true });
			this.runtimeWatch = watch(RUNTIME_DIR, (_ev, file) => {
				const id = runtimeIdFromFile(file);
				if (!id) return;
				const rec = readRuntimeRecord(id);
				if (rec && isPidAlive(rec.pid)) this.ensureLink(rec.botId);
				if (rec || this.hub.bots[id]) this.scheduleSnapshot();
			});
		} catch {
			// No watcher: the slow poll still finds new bots.
		}
	}

	/** Subscribes to a live bot unless a link or a pending reconnect already exists. */
	private ensureLink(id: string): void {
		const link = this.links.get(id);
		if (this.unmounted || link?.sub || link?.timer) return;
		this.connectLink(id, link?.attempt ?? 0);
	}

	private connectLink(id: string, attempt: number): void {
		const link: { sub?: { close(): void }; timer?: NodeJS.Timeout; attempt: number } = { attempt };
		this.links.set(id, link);
		if (this.hub.bots[id]?.link !== "live") this.hub = setLink(this.hub, id, "connecting");
		link.sub = subscribeBot(
			id,
			(ev) => {
				link.attempt = 0;
				const prev = this.hub.bots[id];
				this.hub = applyBotEvent(this.hub, id, ev);
				const accepted = ev.type === "accepted" ? this.outbox.find((o) => o.clientId === ev.clientId) : undefined;
				if (accepted && (accepted.phase === "sending" || accepted.phase === "queued")) accepted.phase = "delivered";
				// State changes and finished replies change the thread file and roster.
				if (ev.type === "reply_done" || (ev.type === "state" && ev.state !== prev?.state)) this.scheduleSnapshot();
				this.scheduleRender();
			},
			() => this.onLinkClose(id, link),
		);
	}

	private onLinkClose(id: string, link: { sub?: { close(): void }; attempt: number }): void {
		link.sub = undefined;
		if (this.unmounted || this.links.get(id) !== link) return;
		const rec = readRuntimeRecord(id);
		const decision = linkDecision(!!rec && isPidAlive(rec.pid), link.attempt);
		if (decision.kind === "sleep") {
			this.links.delete(id);
			this.hub = setLink(this.hub, id, "down");
			const bot = this.hub.bots[id];
			if (bot) this.hub = { bots: { ...this.hub.bots, [id]: { ...bot, turn: undefined, working: undefined, state: "sleeping" } } };
			this.scheduleSnapshot();
			this.scheduleRender();
			return;
		}
		this.hub = setLink(this.hub, id, "down");
		this.scheduleRender();
		const next = { attempt: link.attempt + 1, timer: undefined as NodeJS.Timeout | undefined };
		this.links.set(id, next);
		next.timer = setTimeout(() => {
			if (this.links.get(id) === next) this.connectLink(id, next.attempt);
		}, decision.delayMs);
	}

	private linked(id: string): boolean {
		return this.hub.bots[id]?.link === "live";
	}

	/** Bots waiting for their restored tab to go quiet before a reconnect. */
	private reconnectPending = new Set<string>();
	private reconnectInFlight = false;

	private async reconnect(id: string): Promise<void> {
		if (this.reconnectInFlight) return;
		this.reconnectInFlight = true;
		this.reconnectPending.add(id);
		this.render();
		const res = await execCli(["reconnect", id], 30000);
		this.reconnectInFlight = false;
		if (this.unmounted) return;
		if (!res.ok && res.parsed?.waiting === true) {
			this.render();
			return;
		}
		this.reconnectPending.delete(id);
		if (!res.ok) this.s.lastError = res.error ?? "Reconnect failed";
		this.render();
		await this.refreshSnapshot(true);
	}

	private async retryReconnects(): Promise<void> {
		for (const id of this.reconnectPending) {
			const state = id === "primary" ? this.s.primary?.state : findBot(this.s.bots, id)?.state;
			if (state !== "native") {
				this.reconnectPending.delete(id);
				continue;
			}
			await this.reconnect(id);
		}
	}

	private currentDraft(): Draft {
		let d = this.s.drafts[this.s.selected];
		if (!d) {
			d = newEmptyDraft();
			this.s.drafts[this.s.selected] = d;
		}
		return d;
	}

	private botStates = "";

	private selectBot(id: string, allowMissing = false): void {
		if (id !== "primary" && !allowMissing && !findBot(this.s.bots, id)) return;
		if (this.s.selected !== id) {
			this.s.selected = id;
			this.s.selectionVersion += 1;
			this.s.confirmDelete = null;
		}
		this.s.catchup.seen[id] = new Date().toISOString();
		saveState(this.s);
		if (!this.s.drafts[id]) {
			this.s.drafts[id] = newEmptyDraft();
		}
	}

	private loadOlder(): void {
		const id = this.s.selected;
		const bot = findBot(this.s.bots, id);
		const sessionId = id === "primary" ? this.s.primary?.sessionId : loadRegistry().bots[id]?.sessionId;
		if (!sessionId) return;
		if (this.older?.botId !== id) {
			const target = { botId: id, author: bot?.name ?? "Primary", icon: bot?.icon ?? "✨", ternSession: "" };
			this.older = { botId: id, cursor: openHistory(sessionId, target), rows: [], aged: [], done: false };
		}
		const older = this.older;
		const feed = this.s.feed.filter((f) => f.botId === id);
		// The first pages can repeat the feed; read on until the owner sees something new.
		const visible = () => mergeHistory(older.rows, [...older.aged, ...feed]).filter((r) => this.showBotMessages || !isBotTraffic(r)).length;
		const before = visible();
		try {
			for (let i = 0; i < 5 && !older.done && visible() < before + 10; i++) {
				const page = olderPage(older.cursor);
				older.rows = [...page.rows, ...older.rows];
				older.done = page.done;
			}
		} catch (err) {
			this.s.lastError = `Older messages could not be read: ${err instanceof Error ? err.message : String(err)}`;
		}
		this.render();
	}

	private modelError(error: string | undefined, fallback: string): string {
		return error === "unknown request type" ? "This bot runs older code. Its model can be changed here after its next restart." : error ?? fallback;
	}

	private async loadModels(): Promise<void> {
		const botId = this.s.selected;
		this.picker = null;
		const state = botId === "primary" ? this.s.primary?.state : findBot(this.s.bots, botId)?.state;
		if (!state || state === "sleeping" || state === "native") return;
		const res = await sendBotIpc(botId, { type: "models" }, 4000);
		if (this.unmounted || this.s.selected !== botId) return;
		const models = res.models ?? [];
		this.picker = {
			botId,
			models,
			provider: (res.model ?? models[0] ?? "").split("/")[0]!,
			...(res.ok ? {} : { error: this.modelError(res.error, "No answer") }),
		};
		this.render();
	}

	private async changeModel(model: string): Promise<void> {
		const botId = this.s.selected;
		const res = await sendBotIpc(botId, { type: "set_model", from: "hub", model }, 10_000);
		if (this.unmounted) return;
		if (this.picker?.botId === botId) {
			const { error: _, ...rest } = this.picker;
			this.picker = res.ok ? rest : { ...rest, error: this.modelError(res.error, "The model did not change") };
		}
		await this.refreshSnapshot(true);
	}

	private closeSheet(): void {
		this.s.activeSheet = null;
		this.s.confirmDelete = null;
		this.s.openMenu = null;
		this.s.attachError = null;
		this.s.focusedField = "draft";
	}
	private openHygiene(): void {
		this.s.activeSheet = "hygiene";
		this.s.confirmDelete = null;
		this.s.openMenu = null;
		if (!this.s.hygiene.plan && !this.s.hygiene.loading) void this.scanHygiene();
		else this.render();
	}
	private async scanHygiene(): Promise<void> {
		const h = this.s.hygiene;
		h.loading = true;
		h.error = null;
		h.plan = null;
		h.index = 0;
		h.expanded = null;
		h.dismissed = {};
		h.applied = [];
		this.render();
		const res = await execCli(["hygiene", "--json"], 45_000);
		if (this.unmounted) return;
		h.loading = false;
		if (!res.ok || !res.parsed) {
			h.error = res.error ?? "Hygiene scan failed";
			this.render();
			return;
		}
		const { ok: _ok, ...plan } = res.parsed;
		h.plan = plan as unknown as HygienePlan;
		this.render();
	}
	private hygieneCurrent(): { item: HygieneItem; position: number; total: number } | null {
		const queue = hygieneQueue(this.s.hygiene.plan, this.s.hygiene.dismissed);
		if (queue.length === 0) return null;
		const position = Math.max(1, Math.min(this.s.hygiene.index + 1, queue.length));
		this.s.hygiene.index = position - 1;
		return { item: queue[position - 1]!, position, total: queue.length };
	}
	private keepHygiene(): void {
		const cur = this.hygieneCurrent();
		if (!cur) return;
		this.s.hygiene.dismissed[cur.item.id] = true;
		this.s.hygiene.expanded = null;
		this.render();
	}
	private toggleHygieneEdit(): void {
		const cur = this.hygieneCurrent();
		if (!cur) return;
		this.s.hygiene.expanded = this.s.hygiene.expanded === cur.item.id ? null : cur.item.id;
		this.render();
	}
	private async retireHygiene(): Promise<void> {
		const cur = this.hygieneCurrent();
		if (!cur || !canRetireHygiene(cur.item)) return;
		const item = cur.item;
		const proposal = item.proposal;
		if (proposal.action !== "invalidate" || !item.bank) return;
		const h = this.s.hygiene;
		h.loading = true;
		h.error = null;
		this.render();
		const res = await execCli(
			[
				"hygiene-retire",
				"--bank",
				item.bank,
				"--old",
				proposal.oldId,
				"--new",
				proposal.replacementId,
				"--summary",
				item.summary,
			],
			15_000,
		);
		if (this.unmounted) return;
		h.loading = false;
		if (!res.ok) {
			h.error = res.error ?? "Retire failed";
			this.render();
			return;
		}
		h.dismissed[item.id] = true;
		h.expanded = null;
		h.applied.push(item.summary);
		this.render();
	}

	private computeTitle(): string {
		let live = 0;
		let working = 0;
		let blocked = 0;
		const countState = (st: string) => {
			if (st !== "sleeping") live += 1;
			if (st === "working") working += 1;
			else if (st === "blocked") blocked += 1;
		};
		if (this.s.primary) countState(this.s.primary.state);
		for (const b of this.s.bots) countState(b.state);
		if (blocked > 0) return `✨ Hub · ${blocked} blocked`;
		if (working > 0) return `✨ Hub · ${working} working`;
		if (live > 0) return `✨ Hub · ${live} live`;
		return "✨ TernBot Hub";
	}

	private imageBlob(att: TernBotAttachment): string | undefined {
		if (att.kind !== "image" || !att.path) return undefined;
		if (att.size > MAX_PREVIEW_BYTES) return undefined;
		const key = `${att.path}:${att.size}`;
		const cached = this.s.blobCache.get(key);
		if (cached) return cached;
		try {
			const bytes = readFileSync(att.path);
			if (bytes.length === 0 || bytes.length > MAX_PREVIEW_BYTES) return undefined;
			const id = this.screen.blob(bytes, att.mimeType || "image/png");
			this.s.blobCache.set(key, id);
			if (this.s.blobCache.size > 128) {
				const firstKey = this.s.blobCache.keys().next().value;
				if (firstKey) this.s.blobCache.delete(firstKey);
			}
			return id;
		} catch {
			return undefined;
		}
	}

	/** Builds the snapshot in-process; `inspect` refreshes Tern's tab list first (async). */
	private async refreshSnapshot(force: boolean, inspect = false): Promise<void> {
		if (this.unmounted || (this.snapInFlight && !force)) return;
		const requestedFor = this.s.selected;
		let p: Record<string, unknown>;
		try {
			if (inspect || !this.view) {
				this.snapInFlight = true;
				this.view = await inspectTernAsync();
				this.snapInFlight = false;
				if (this.unmounted) return;
			}
			p = buildSnapshot(requestedFor, this.view) as Record<string, unknown>;
		} catch (err) {
			this.snapInFlight = false;
			if (!this.s.busy) this.s.notice = null;
			this.s.snapshotError = err instanceof Error ? err.message : "Snapshot failed";
			this.render();
			return;
		}
		for (const id of Object.keys(listLiveRuntimes())) this.ensureLink(id);
		const raw = JSON.stringify(p);
		const changed = force || raw !== this.s.lastSnapshotRaw || this.s.snapshotError !== null;
		this.s.lastSnapshotRaw = raw;
		this.s.snapshotError = null;
		if (!this.s.busy) this.s.notice = null;
		this.s.primary = (p.primary as PrimaryInfo) ?? null;
		const bots = Array.isArray(p.bots) ? ([...(p.bots as BotInfo[])]) : [];
		bots.sort(sortByUrgency);
		const prevStates = this.botStates;
		this.botStates = [`primary:${this.s.primary?.state ?? ""}`, ...bots.map((b) => `${b.id}:${b.state}`)].join(",");
		this.s.bots = bots;
		if (this.botStates !== prevStates) this.recomputeCatchup();
		this.s.sessions =
			Array.isArray(p.sessions) && p.sessions.length > 0 ? (p.sessions as string[]) : ["TernBot"];
		const feed = Array.isArray(p.feed) ? (p.feed as FeedItem[]) : [];
		// Rows that leave the feed stay in an opened history, or a gap would grow between the two.
		if (this.older?.botId === requestedFor && this.s.feedFor === requestedFor) {
			const kept = new Set(feed.map((f) => f.id));
			this.older.aged = [...this.older.aged, ...this.s.feed.filter((f) => f.botId === requestedFor)].filter((f) => !kept.has(f.id));
		}
		this.s.feed = feed;
		this.s.live = p.live && typeof p.live === "object" ? (p.live as HubState["live"]) : null;
		this.s.feedFor = requestedFor;
		this.outbox = this.outbox.filter(
			// A queued send already has its feed row (the bot writes it on receipt); the receipt is its status.
			(o) => (o.phase !== "delivered" && o.phase !== "queued") || o.botId !== requestedFor || !this.s.feed.some((f) => f.id === o.clientId),
		);
		// Linked sends get no CLI-written receipt; the live item stays the status until one lands.
		for (const item of this.hub.bots[requestedFor]?.outbox ?? []) {
			if (this.s.feed.some((f) => f.id === item.clientId && f.receipt)) {
				this.hub = removeSend(this.hub, requestedFor, item.clientId);
			}
		}
		this.s.suggestions = Array.isArray(p.suggestions) ? (p.suggestions as Suggestion[]) : [];
		if (!this.s.sessions.includes(this.s.targetSession)) {
			this.s.targetSession = this.s.sessions[0] ?? "TernBot";
		}
		if (this.s.selected !== "primary" && !findBot(this.s.bots, this.s.selected)) {
			this.selectBot("primary", true);
		}
		if (changed) this.render();
	}

	private async runAction(
		args: string[],
		notice: string,
		onSuccess?: (parsed: Record<string, unknown>) => void,
		timeoutMs = 15000,
	): Promise<void> {
		this.s.busy = true;
		this.s.notice = notice;
		this.s.lastError = null;
		this.render();
		const res = await execCli(args, timeoutMs);
		if (this.unmounted) return;
		this.s.busy = false;
		this.s.notice = null;
		if (!res.ok || !res.parsed) {
			this.s.lastError = res.error ?? "Action failed";
			this.render();
			return;
		}
		onSuccess?.(res.parsed);
		this.render();
		await this.refreshSnapshot(true);
	}

	private loadRecentFiles(): void {
		this.s.recentLoading = true;
		this.render();
		try {
			this.s.recentFiles = listRecentAttachableFiles({
				cwd: targetCwd(this.s),
				botId: this.s.selected,
				limit: 12,
			});
		} catch {
			this.s.recentFiles = [];
		}
		this.s.recentLoading = false;
		this.render();
	}

	// The bubble shows in the same frame as the tap; delivery runs behind it.
	private sendDraft(): void {
		const draft = this.currentDraft();
		const text = draft.text.trim();
		const attachments = [...draft.attachments];
		if (!text && attachments.length === 0) return;
		setDraft(draft, "", 0, false);
		draft.attachments = [];
		draft.undo = [];
		this.sendText(text, attachments);
	}

	private recomputeCatchup(): void {
		const c = this.s.catchup;
		try {
			this.s.catchupData = computeCatchup(
				loadCatchupInput({ lastLooked: c.lastLooked, seen: c.seen, dismissed: c.dismissed, snoozed: c.snoozed }),
			);
		} catch {
			this.s.catchupData = null;
		}
		const d = this.s.catchupData;
		const empty = !d || d.needs.length + d.dropped.length + d.moving.length + d.done.length === 0;
		if (empty && !this.s.catchupByButton) this.s.catchupOpen = false;
	}

	private catchupItem(key: string): CatchupItem | undefined {
		const d = this.s.catchupData;
		if (!d) return undefined;
		return [...d.needs, ...d.dropped, ...d.moving, ...d.done].find((i) => i.key === key);
	}

	private dismissCatchup(item: CatchupItem): void {
		this.s.catchup.dismissed[item.key] = item.fingerprint;
		saveState(this.s);
		this.recomputeCatchup();
	}

	private catchupCard(): HubNode | null {
		const d = this.s.catchupData;
		const view = d ? catchupRows(d, this.s.catchupShowAll) : null;
		const quiet = (text: string, key: string, act: string, aria: string, icon?: string): HubNode =>
			uiButton(text, { key, icon, variant: "quiet", shrink: 0, title: aria, aria, actions: { click: act } });
		if (view && view.rows.length > 0 && view.collapsed && !this.s.catchupByButton) {
			return uiRow(
				[
					uiText([span(view.summary, "muted")], { key: "cu-sum", grow: 1, shrink: 1 }),
					quiet("Open", "cu-expand", "cu:expand", "Open catch-up"),
				],
				{ key: "cu-card", gap: "xs" },
			);
		}
		const titles: Record<CatchupItem["kind"], string> = {
			needs: "Needs you",
			dropped: "Dropped",
			moving: "Moving",
			done: "Done since you last looked",
		};
		const body: HubNode[] = [];
		let last: CatchupItem["kind"] | null = null;
		for (const item of view?.rows ?? []) {
			if (item.kind !== last) {
				last = item.kind;
				body.push(uiText([span(titles[item.kind], "muted")], { key: `cu-h-${item.kind}` }));
			}
			body.push(this.catchupRow(item));
		}
		const canLess = this.s.catchupShowAll && (view?.rows.length ?? 0) > CATCHUP_ROW_CAP;
		if (view && (view.hidden > 0 || canLess)) {
			const label = canLess ? "Show less" : `Show all (${view.hidden} more)`;
			body.push(uiRow([quiet(label, "cu-all", "cu:all", label)], { key: "cu-all-row" }));
		}
		if (body.length === 0) {
			if (!this.s.catchupByButton) return null;
			body.push(uiText([span("All caught up", "muted")], { key: "cu-empty" }));
		}
		const head = uiRow(
			[
				uiText([span("Catch-up", "bold"), ...(d?.moving.length ? [span(` · ${d.moving.length} working`, "muted")] : [])], { key: "cu-title", grow: 1 }),
				uiButton("", {
					key: "cu-close",
					icon: "x",
					variant: "quiet",
					shrink: 0,
					title: "Close catch-up",
					aria: "Close catch-up",
					actions: { click: "cu:close" },
				}),
			],
			{ key: "cu-head", gap: "xs" },
		);
		return uiCol([head, ...body], { key: "cu-card", gap: "xs" });
	}

	private catchupRow(item: CatchupItem): HubNode {
		const k = `cu-${item.key}`;
		const small = (text: string, act: string, aria: string, icon?: string): HubNode =>
			uiButton(text, { key: `${k}-${act}`, icon, variant: "quiet", shrink: 0, title: aria, aria, actions: { click: act } });
		const lead = item.stage
			? `${"●".repeat(Math.max(0, item.stage.done))}${"○".repeat(Math.max(0, item.stage.total - item.stage.done))} `
			: "";
		const rowKids: HubNode[] = [
			uiText([span(`${lead}${item.text}`)], { key: `${k}-text`, grow: 1, shrink: 1, basis: 0 }),
			small("Open", `select:${item.botId}`, `Open ${item.project}`),
		];
		if (item.kind !== "moving") {
			rowKids.push(
				small("", `cu:snooze:${item.key}`, "Snooze until tomorrow", "clock"),
				small("", `cu:dismiss:${item.key}`, "Dismiss", "x"),
			);
		}
		const kids: HubNode[] = [uiRow(rowKids, { key: `${k}-row`, gap: "xs" })];
		if (item.kind === "needs") {
			if (item.defaultText) kids.push(uiText([span(`Default: ${item.defaultText}`, "muted")], { key: `${k}-def` }));
			if (item.answers?.length) {
				kids.push(
					uiRow(
						item.answers.map((a, n) => small(a.label, `cu:answer:${item.key}:${n}`, a.label)),
						{ key: `${k}-ans`, gap: "xs", wrap: true },
					),
				);
			}
		}
		return uiCol(kids, { key: k, gap: "none" });
	}

	private sendText(text: string, attachments: TernBotAttachment[] = [], botId = this.s.selected): void {
		const out: Outgoing = {
			clientId: randomUUID(),
			botId,
			text,
			attachments,
			createdAt: new Date().toISOString(),
			phase: "sending",
		};
		this.outbox.push(out);
		this.hub = queueSend(this.hub, out.botId, {
			clientId: out.clientId,
			text,
			attachments,
			createdAt: Date.now(),
			phase: this.linked(out.botId) ? "sending" : "waking",
		});
		this.render();
		this.queueDelivery(out);
	}

	private queueDelivery(out: Outgoing): void {
		const prev = this.sendChains.get(out.botId) ?? Promise.resolve();
		const next = prev.then(() => this.deliver(out));
		this.sendChains.set(out.botId, next);
	}

	/** A linked bot takes the prompt over its socket; sleeping or native bots go through the CLI (wake). */
	private async deliver(out: Outgoing): Promise<void> {
		let ok = false;
		let error: string | undefined;
		let waiting = false;
		let held = false;
		let viaCli = !this.linked(out.botId);
		if (!viaCli) {
			const res = await sendBotIpc(
				out.botId,
				{ type: "prompt", from: "hub", clientId: out.clientId, text: out.text, attachments: out.attachments },
				5000,
			);
			ok = res.ok;
			error = res.error;
			held = res.held === true;
			// The socket went away (install, restart): the CLI reconnects the bot and delivers.
			viaCli = !ok && /^Socket not found/.test(error ?? "");
		}
		if (viaCli) {
			const argv = ["send", out.botId, "--client-id", out.clientId];
			for (const att of out.attachments) argv.push("--attach", att.path);
			if (out.text) argv.push("--", out.text);
			const res = await execCli(argv, 45000);
			ok = res.ok && !!res.parsed;
			error = res.error;
			waiting = res.parsed?.waiting === true;
			held = res.parsed?.held === true;
		}
		if (this.unmounted) return;
		// Busy bot without a socket: keep the bubble sending and try again; give up after ~10 min.
		if (!ok && waiting && (out.tries ?? 0) < HUB_RECONNECT_TRIES) {
			out.tries = (out.tries ?? 0) + 1;
			if (out.botId === this.s.selected) this.s.notice = `Waiting for @${out.botId} to finish its turn…`;
			this.render();
			setTimeout(() => !this.unmounted && this.queueDelivery(out), HUB_RECONNECT_RETRY_MS).unref?.();
			return;
		}
		if (out.botId === this.s.selected && out.tries) this.s.notice = null;
		if (!ok) {
			// The failed bubble keeps the text and offers Retry, so nothing is lost.
			out.phase = "failed";
			out.error = error ?? "Not delivered";
			if (out.botId === this.s.selected) this.s.lastError = out.error;
			this.hub = markFailed(this.hub, out.botId, out.clientId);
			this.render();
			return;
		}
		// Held in the bot's inbox: Queued until its `accepted` event says the text is in the session.
		if (out.phase !== "delivered") out.phase = held ? "queued" : "delivered";
		if (out.botId === this.s.selected) this.s.lastError = null;
		this.hub = held ? markQueued(this.hub, out.botId, out.clientId) : markDelivered(this.hub, out.botId, out.clientId);
		this.render();
		this.ensureLink(out.botId);
		await this.refreshSnapshot(true);
	}

	private createProblem(): string | null {
		const name = this.s.form.name.text.trim();
		const id = name
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.replace(/^-+|-+$/g, "");
		if (!id || name.startsWith("--")) return "Use a name with letters or numbers.";
		if (id === "primary" || findBot(this.s.bots, id)) {
			return `@${id} is already in use. Choose a different name.`;
		}
		if (this.s.form.task.text.trim() === "--dry-run") {
			return "Describe the task instead of passing a CLI option.";
		}
		return null;
	}

	private chooseTemplate(preset: string, project: Suggestion | null): void {
		const field = this.s.form.name;
		const previous = this.s.project ? this.s.project.name : this.s.newPreset;
		if (field.text === "" || field.text === nextUniqueName(this.s.bots, previous)) {
			const name = nextUniqueName(this.s.bots, project ? project.name : preset);
			setDraft(field, name, name.length);
		}
		this.s.project = project;
		this.s.newPreset = preset;
	}

	private async submitCustomCreate(): Promise<void> {
		if (this.s.busy || this.s.activeSheet !== "spawn" || this.s.openMenu || this.createProblem()) {
			return;
		}
		const name = this.s.form.name.text.trim();
		const task = this.s.form.task.text.trim();
		const role = this.s.form.role.text.trim();
		const argv = ["create", this.s.newPreset, name, "--session", this.s.targetSession];
		if (this.s.project) argv.push("--cwd", this.s.project.cwd);
		if (role) argv.push("--role", role);
		if (task) argv.push(task);
		const selection = this.s.selectionVersion;
		await this.runAction(argv, `Creating ${name}…`, (parsed) => {
			this.s.form = newForm();
			this.s.newPreset = "scout";
			this.s.project = null;
			if (this.s.activeSheet === "spawn") {
				this.closeSheet();
				if (this.s.selectionVersion === selection && typeof parsed.botId === "string") {
					this.selectBot(parsed.botId, true);
				}
			}
		});
	}

	private submitAttachPath(): void {
		if (this.s.busy || this.s.activeSheet !== "attach") return;
		const raw = this.s.attachInput.text.trim();
		if (!raw) return;
		const tokens = splitShellTokens(raw);
		if (tokens.length === 0) {
			this.s.attachError = "Enter a file path.";
			this.render();
			return;
		}
		try {
			const resolved = resolveAttachments(tokens, targetCwd(this.s));
			const { error } = addAttachmentsToDraft(this.currentDraft(), resolved);
			if (error) {
				this.s.attachError = error;
			} else {
				setDraft(this.s.attachInput, "", 0, false);
				this.s.attachError = null;
				this.closeSheet();
			}
		} catch (err) {
			this.s.attachError = err instanceof Error ? err.message : String(err);
		}
		this.render();
	}

	private activeFieldDraft(): Draft {
		if (this.s.activeSheet === "attach") return this.s.attachInput;
		if (this.s.activeSheet === "spawn") {
			if (this.s.focusedField === "name" || this.s.focusedField === "task" || this.s.focusedField === "role") {
				return this.s.form[this.s.focusedField];
			}
			return this.s.form.task;
		}
		return this.currentDraft();
	}

	private activeFocusId(): string | null {
		if (this.s.activeSheet === "attach") {
			return "layer.attach-sheet.attach-body.attach-path-field.attach-path-row.attach-path";
		}
		if (this.s.activeSheet === "spawn") {
			const f =
				this.s.focusedField === "name" || this.s.focusedField === "role" ? this.s.focusedField : "task";
			return `layer.spawn-sheet.form.${f}.new-bot-${f}`;
		}
		if (this.s.activeSheet) return null;
		return `dock.compose.recipient-${this.s.selectionVersion}-quick-reply`;
	}

	// ── OSC 5522 / bracketed paste handler (iOS, Android, Web, Mac) ────────

	private handlePaste(paste: PastePayload): void {
		if (this.s.busy) return;
		const canAttach = this.s.activeSheet === null || this.s.activeSheet === "attach";

		// 1. URI list (`text/uri-list` from Finder Cmd+C or desktop file drop)
		if (canAttach && paste.uriList) {
			const paths = parseUriListPaths(paste.uriList);
			if (paths.length > 0) {
				try {
					const resolved = resolveAttachments(paths, targetCwd(this.s));
					const { error } = addAttachmentsToDraft(this.currentDraft(), resolved);
					if (error) {
						if (this.s.activeSheet === "attach") this.s.attachError = error;
						else this.s.lastError = error;
					} else if (this.s.activeSheet === "attach") {
						this.closeSheet();
					}
					this.render();
					return;
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					if (this.s.activeSheet === "attach") this.s.attachError = msg;
					else this.s.lastError = msg;
					this.render();
					return;
				}
			}
		}

		// 2. Image bytes (iPhone Photo Library / Take Photo / iOS Paste / Mac Cmd+V screenshot!)
		if (canAttach && paste.image && paste.image.bytes.length > 0) {
			const plain = (paste.text ?? "").trim();
			// Prefer image whenever text is empty or looks like a single filename/image stub
			if (!plain || !plain.includes("\n")) {
				try {
					const att = saveAttachmentBuffer(paste.image.bytes, paste.image.mime, "photo");
					const { error } = addAttachmentsToDraft(this.currentDraft(), [att]);
					if (error) {
						if (this.s.activeSheet === "attach") this.s.attachError = error;
						else this.s.lastError = error;
					} else {
						this.s.lastError = null;
						if (this.s.activeSheet === "attach") this.closeSheet();
					}
					this.render();
					return;
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					if (this.s.activeSheet === "attach") this.s.attachError = msg;
					else this.s.lastError = msg;
					this.render();
					return;
				}
			}
		}

		// 3. Plain text: check if it's uploaded/dropped local file path(s) (e.g. iOS Choose Files -> ~/.cache/tern/attachments/...)
		const text = paste.text ?? "";
		if (!text) return;

		if (canAttach && this.s.focusedField === "draft") {
			const candidates = extractCandidatePathsFromText(text, targetCwd(this.s));
			if (candidates && candidates.length > 0) {
				try {
					const resolved = resolveAttachments(candidates, targetCwd(this.s));
					const { error } = addAttachmentsToDraft(this.currentDraft(), resolved);
					if (error) this.s.lastError = error;
					else this.s.lastError = null;
					this.render();
					return;
				} catch {
					// Fall through to plain text insertion
				}
			}
		}

		const target = this.activeFieldDraft();
		const sanitized = this.s.focusedField === "draft" ? text : text.replace(/[\r\n]+/g, " ");
		const next = utf16Splice(target.text, target.cursor, target.cursor, sanitized);
		setDraft(target, next.text, next.cursor);
		this.render();
	}

	// ── Keyboard fallback & shortcuts ──────────────────────────────────────

	private handleKey(ev: Key): void {
		if (ev.name === "escape") {
			if (this.s.openMenu) {
				this.s.openMenu = null;
				this.render();
			} else if (this.s.confirmDelete) {
				this.s.confirmDelete = null;
				this.render();
			} else if (this.s.activeSheet) {
				this.closeSheet();
				this.render();
			}
			return;
		}
		if (ev.ctrl && ev.name === "c") {
			const target = this.activeFieldDraft();
			if (target.text.length > 0) {
				setDraft(target, "", 0);
				this.render();
			} else if (this.s.activeSheet) {
				this.closeSheet();
				this.render();
			}
			return;
		}
		if (this.s.busy) return;
		if (this.s.activeSheet && this.s.activeSheet !== "attach" && this.s.activeSheet !== "spawn") return;

		const target = this.activeFieldDraft();
		const isDraft = this.s.activeSheet === null;

		if (ev.name === "enter") {
			if (this.s.activeSheet === "attach") {
				this.submitAttachPath();
				return;
			}
			if (this.s.activeSheet === "spawn") {
				void this.submitCustomCreate();
				return;
			}
			if (ev.shift || ev.alt) {
				const next = utf16Splice(target.text, target.cursor, target.cursor, "\n");
				setDraft(target, next.text, next.cursor);
				this.render();
			} else {
				void this.sendDraft();
			}
			return;
		}

		// Option/Alt word keys: Tern reports ESC b / ESC f as Alt+B / Alt+F, Option+arrows as Alt+Left / Alt+Right.
		const word = ev.alt || ev.meta;
		if (word && (ev.name === "b" || ev.name === "left")) {
			target.cursor = wordCursor(target.text, target.cursor, false);
			this.render();
			return;
		}
		if (word && (ev.name === "f" || ev.name === "right")) {
			target.cursor = wordCursor(target.text, target.cursor, true);
			this.render();
			return;
		}
		if (word && ev.name === "backspace") {
			const next = utf16Splice(target.text, wordCursor(target.text, target.cursor, false), target.cursor, "");
			setDraft(target, next.text, next.cursor);
			this.render();
			return;
		}

		if (ev.name === "backspace") {
			if (target.cursor > 0) {
				const prev = adjacentUtf16Cursor(target.text, target.cursor, false);
				const next = utf16Splice(target.text, prev, target.cursor, "");
				setDraft(target, next.text, next.cursor);
				this.render();
			} else if (isDraft && target.text === "" && target.attachments.length > 0) {
				removeAttachmentFromDraft(target, target.attachments.length - 1);
				this.render();
			}
			return;
		}

		if (ev.name === "delete") {
			if (target.cursor < target.text.length) {
				const after = adjacentUtf16Cursor(target.text, target.cursor, true);
				const next = utf16Splice(target.text, target.cursor, after, "");
				setDraft(target, next.text, next.cursor);
				this.render();
			}
			return;
		}

		if (ev.name === "left") {
			target.cursor = adjacentUtf16Cursor(target.text, target.cursor, false);
			this.render();
			return;
		}
		if (ev.name === "right") {
			target.cursor = adjacentUtf16Cursor(target.text, target.cursor, true);
			this.render();
			return;
		}
		if (ev.name === "home" || (ev.ctrl && ev.name === "a")) {
			target.cursor = 0;
			this.render();
			return;
		}
		if (ev.name === "end" || (ev.ctrl && ev.name === "e")) {
			target.cursor = target.text.length;
			this.render();
			return;
		}
		if (ev.ctrl && ev.name === "u") {
			setDraft(target, target.text.slice(target.cursor), 0);
			this.render();
			return;
		}
		if (ev.text && !ev.ctrl && !ev.meta && !ev.alt) {
			const next = utf16Splice(target.text, target.cursor, target.cursor, ev.text);
			setDraft(target, next.text, next.cursor);
			this.render();
		}
	}

	// ── TSP surface events (`action`, `edit`, `undo`, `send`, `change`, `focus`) ─

	private handleSurfaceEvent(ev: Record<string, unknown>): void {
		const kind = String(ev.ev ?? "");
		const source = String(ev.id ?? "");

		if (kind === "focus") {
			if (source.endsWith(".attach-path")) {
				this.s.focusedField = "attach_path";
			} else {
				const m = /\.new-bot-(name|task|role)$/.exec(source);
				if (m) {
					this.s.focusedField = m[1] as "name" | "task" | "role";
				} else if (source.includes("quick-reply")) {
					this.s.focusedField = "draft";
				}
			}
			return;
		}

		if (kind === "edit") {
			const from = Number(ev.from ?? 0);
			const to = Number(ev.to ?? from);
			const insert = typeof ev.text === "string" ? ev.text : "";
			let target: Draft | null = null;
			let isDraft = false;
			if (source.endsWith(".attach-path") && this.s.activeSheet === "attach" && !this.s.busy) {
				target = this.s.attachInput;
				this.s.focusedField = "attach_path";
				this.s.attachError = null;
			} else {
				const m = /\.new-bot-(name|task|role)$/.exec(source);
				if (m && this.s.activeSheet === "spawn" && !this.s.busy) {
					const field = m[1] as "name" | "task" | "role";
					target = this.s.form[field];
					this.s.focusedField = field;
					this.s.lastError = null;
				} else if (this.s.activeSheet === null && !this.s.busy) {
					target = this.currentDraft();
					this.s.focusedField = "draft";
					isDraft = true;
				}
			}
			if (!target) return;
			const clean = isDraft ? insert : insert.replace(/[\r\n]+/g, " ");
			const next = utf16Splice(target.text, from, to, clean);
			setDraft(target, next.text, next.cursor);
			this.render();
			return;
		}

		if (kind === "undo") {
			if (this.s.busy) return;
			if (undoDraft(this.activeFieldDraft())) {
				this.render();
			}
			return;
		}

		if (kind === "send") {
			if (this.s.activeSheet === "attach") {
				this.submitAttachPath();
			} else if (this.s.activeSheet === "spawn") {
				void this.submitCustomCreate();
			} else {
				void this.sendDraft();
			}
			return;
		}

		if (kind === "change" && this.s.activeSheet === "spawn" && !this.s.busy) {
			const val = typeof ev.value === "string" ? ev.value : "";
			if (source.includes(".preset.")) {
				this.chooseTemplate(val || "scout", this.s.project);
				this.s.openMenu = null;
				this.render();
			} else if (source.includes(".project.")) {
				const proj = this.s.suggestions.find((o) => o.key === val) ?? null;
				this.chooseTemplate(proj ? proj.preset : this.s.newPreset, proj);
				this.s.openMenu = null;
				this.render();
			} else if (source.includes(".session.")) {
				if (val) {
					this.s.targetSession = val;
					saveState(this.s);
				}
				this.s.openMenu = null;
				this.render();
			}
			return;
		}

		if (kind === "select" && this.s.activeSheet === "spawn" && !this.s.busy) {
			const m = /\.form\.(preset|project|session)\./.exec(source);
			if (m) {
				const menuKey = m[1]!;
				this.s.openMenu = this.s.openMenu === menuKey ? null : menuKey;
				this.render();
			}
			return;
		}

		if (this.s.activeSheet === "inspect" && (kind === "select" || kind === "change")) {
			const key = /\.(model-provider|model-id)\./.exec(source)?.[1];
			if (!key || !this.picker) return;
			if (kind === "select") {
				this.s.openMenu = this.s.openMenu === key ? null : key;
			} else {
				this.s.openMenu = null;
				const val = typeof ev.value === "string" ? ev.value : "";
				if (key === "model-provider") this.picker.provider = val;
				else if (val) void this.changeModel(val);
			}
			this.render();
			return;
		}

		if (kind === "activate" && source.endsWith("quick-starters")) {
			if (this.s.busy || this.s.activeSheet !== null) return;
			const [group, idxStr] = String(ev.item ?? "").split(":");
			const starter = group ? STARTERS[group]?.[Number.parseInt(idxStr ?? "", 10)] : undefined;
			if (starter) {
				setDraft(this.currentDraft(), starter.text, starter.text.length);
				this.render();
			}
			return;
		}

		if (kind !== "action") return;
		const act = String(ev.act ?? "");

		// Clear button on inputs
		if (act === "clear") {
			if (source.endsWith(".attach-path")) {
				setDraft(this.s.attachInput, "", 0);
				this.s.attachError = null;
				this.render();
				return;
			}
			const m = /\.new-bot-(name|task|role)$/.exec(source);
			if (m) {
				setDraft(this.s.form[m[1] as "name" | "task" | "role"], "", 0);
				this.render();
				return;
			}
		}

		// Attachment remove (`×` button on composer chip/pill or sheet chip/pill)
		if (act === "remove" && !this.s.busy) {
			const m = /(?:draft|sheet)-att-([0-9a-f]+)/.exec(source);
			if (m) {
				const hash = m[1]!;
				const draft = this.currentDraft();
				const idx = draft.attachments.findIndex((a) => attachmentKey(a) === hash);
				if (idx >= 0 && removeAttachmentFromDraft(draft, idx)) {
					this.s.attachError = null;
					this.render();
				}
			}
			return;
		}

		if (act === "send_draft") {
			this.sendDraft();
			return;
		}
		// A tap acts on its own card, and only while that card is still open.
		const approve = /^approval-(send|always|edit|cancel):(.+)$/.exec(act);
		if (approve) {
			const thread = this.s.feed.filter((f) => f.botId === this.s.selected);
			const item = thread.find((f) => f.id === approve[2]);
			if (!item?.approval || hubApprovals(TERNBOT_DIR, thread).get(item.id) !== "pending") return;
			if (approve[1] === "edit") {
				const text = `Change the draft for ${item.approval.action}:\n${item.approval.draft}`;
				setDraft(this.currentDraft(), text, text.length);
				this.s.focusedField = "draft";
				this.render();
				return;
			}
			const choice = approve[1] === "cancel" ? "cancel" : approve[1] === "always" ? "always" : "send";
			let reply: string;
			try {
				reply = answerCard(TERNBOT_DIR, item, choice);
			} catch {
				this.s.lastError = "Could not save this decision. Refresh the card and check approval settings.";
				this.render();
				return;
			}
			this.sendText(reply);
			return;
		}
		if (act.startsWith("retry:")) {
			const out = this.outbox.find((o) => o.clientId === act.slice(6) && o.phase === "failed");
			if (out) {
				out.phase = "sending";
				out.error = undefined;
				this.hub = queueSend(this.hub, out.botId, {
					clientId: out.clientId,
					text: out.text,
					attachments: out.attachments,
					createdAt: Date.now(),
					phase: this.linked(out.botId) ? "sending" : "waking",
				});
				this.render();
				this.queueDelivery(out);
			}
			return;
		}
		if (act.startsWith("stop:")) {
			void sendBotIpc(act.slice(5), { type: "stop", from: "hub" }).then((res) => {
				if (!res.ok) {
					this.s.lastError = res.error ?? "Stop failed";
					this.render();
				}
			});
			return;
		}
		if (act === "tsp_reload") {
			this.syncLost = false;
			this.screen.rebuild();
			return;
		}
		if (act === "retry_sync") {
			this.s.snapshotError = null;
			this.s.notice = "Syncing…";
			this.render();
			void this.refreshSnapshot(true);
			return;
		}
		if (act === "sheet:close") {
			this.closeSheet();
			this.render();
			return;
		}
		if (act === "hygiene:open") {
			this.openHygiene();
			return;
		}
		if (act === "hygiene:rescan") {
			if (!this.s.hygiene.loading) void this.scanHygiene();
			return;
		}
		if (act === "hygiene:keep") {
			if (!this.s.hygiene.loading) this.keepHygiene();
			return;
		}
		if (act === "hygiene:edit") {
			if (!this.s.hygiene.loading) this.toggleHygieneEdit();
			return;
		}
		if (act === "hygiene:retire") {
			if (!this.s.hygiene.loading) void this.retireHygiene();
			return;
		}
		if (act === "sheet:team") {
			this.s.activeSheet = "team";
			this.s.confirmDelete = null;
			this.s.openMenu = null;
			this.render();
			return;
		}
		if (act === "history:older") {
			this.loadOlder();
			return;
		}
		if (act === "history:bots") {
			this.showBotMessages = !this.showBotMessages;
			this.render();
			return;
		}
		if (act === "sheet:inspect") {
			void this.loadModels();
			this.s.activeSheet = "inspect";
			this.s.confirmDelete = null;
			this.s.openMenu = null;
			this.render();
			return;
		}
		if (act === "sheet:spawn" && !this.s.busy) {
			this.s.activeSheet = "spawn";
			this.s.confirmDelete = null;
			this.s.openMenu = null;
			this.s.lastError = null;
			this.s.focusedField = "task";
			if (!this.s.form.name.text) {
				const defName = nextUniqueName(this.s.bots, this.s.newPreset);
				setDraft(this.s.form.name, defName, defName.length, false);
			}
			this.render();
			return;
		}
		if (act === "sheet:attach" && !this.s.busy) {
			this.s.activeSheet = "attach";
			this.s.confirmDelete = null;
			this.s.openMenu = null;
			this.s.attachError = null;
			this.s.focusedField = "attach_path";
			this.loadRecentFiles();
			return;
		}
		if (act === "attach:pick" && !this.s.busy) {
			const recipient = this.s.selected;
			void this.runAction(
				["attach-pick", "--cwd", targetCwd(this.s)],
				"Choosing files…",
				(parsed) => {
					const items = Array.isArray(parsed.attachments)
						? (parsed.attachments as TernBotAttachment[])
						: [];
					const target = this.s.drafts[recipient] ?? this.currentDraft();
					if (items.length > 0) {
						const { error } = addAttachmentsToDraft(target, items);
						if (error) this.s.attachError = error;
						else this.closeSheet();
					}
				},
				60000,
			);
			return;
		}
		if (act === "attach:add_path" && !this.s.busy) {
			this.submitAttachPath();
			return;
		}
		if (act.startsWith("attach:recent:") && !this.s.busy) {
			const idx = Number.parseInt(act.slice(14), 10);
			const item = this.s.recentFiles[idx];
			if (item) {
				const { error } = addAttachmentsToDraft(this.currentDraft(), [item]);
				if (error) this.s.attachError = error;
				else this.closeSheet();
				this.render();
			}
			return;
		}
		if (act === "cancel_delete") {
			this.s.confirmDelete = null;
			this.render();
			return;
		}
		if (act.startsWith("confirm_delete:")) {
			this.s.confirmDelete = act.slice(15);
			this.render();
			return;
		}
		if (act === "cu:close") {
			this.s.catchupOpen = false;
			this.s.catchupByButton = false;
			this.s.catchupShowAll = false;
			this.s.catchup.lastLooked = new Date().toISOString();
			saveState(this.s);
			this.render();
			return;
		}
		if (act === "cu:expand") {
			this.s.catchupOpen = true;
			this.s.catchupByButton = true;
			this.render();
			return;
		}
		if (act === "cu:all") {
			this.s.catchupShowAll = !this.s.catchupShowAll;
			this.render();
			return;
		}
		if (act === "cu:toggle") {
			if (this.s.catchupOpen && this.catchupCard()) {
				this.s.catchupOpen = false;
				this.s.catchupByButton = false;
				this.s.catchupShowAll = false;
				this.s.catchup.lastLooked = new Date().toISOString();
				saveState(this.s);
			} else {
				this.s.catchupOpen = true;
				this.s.catchupByButton = true;
				this.recomputeCatchup();
			}
			this.render();
			return;
		}
		if (act.startsWith("cu:dismiss:") || act.startsWith("cu:snooze:")) {
			const snooze = act.startsWith("cu:snooze:");
			const item = this.catchupItem(act.slice(snooze ? 10 : 11));
			if (item) {
				if (snooze) {
					this.s.catchup.snoozed[item.key] = nextMorning();
					saveState(this.s);
					this.recomputeCatchup();
				} else this.dismissCatchup(item);
			}
			this.render();
			return;
		}
		if (act.startsWith("cu:answer:")) {
			const m = /^cu:answer:(.+):(\d+)$/.exec(act);
			const item = m ? this.catchupItem(m[1]) : undefined;
			const answer = item?.answers?.[Number(m?.[2])];
			if (item && answer) {
				this.sendText(answer.reply, [], item.botId);
				this.dismissCatchup(item);
			}
			this.render();
			return;
		}
		if (act.startsWith("select:")) {
			const id = act.slice(7);
			this.selectBot(id);
			if (this.s.activeSheet === "team") this.closeSheet();
			this.render();
			void this.refreshSnapshot(true);
			return;
		}
		if (this.s.busy) return;

		if (act === "create_submit") {
			void this.submitCustomCreate();
			return;
		}
		if (act === "spawn:primary") {
			this.closeSheet();
			void this.runAction(["spawn-primary"], "Opening Primary…");
			return;
		}
		if (act.startsWith("chat:")) {
			const [, id, pane] = act.split(":");
			if (id && pane) {
				this.closeSheet();
				void this.runAction(["open-chat", id, pane], "Opening OMP…");
			}
			return;
		}
		if (act.startsWith("wake:")) {
			const id = act.slice(5);
			this.closeSheet();
			void this.runAction(["wake", id], `Waking @${id}…`);
			return;
		}
		if (act.startsWith("reconnect:")) {
			this.closeSheet();
			void this.reconnect(act.slice(10));
			return;
		}
		if (act.startsWith("stop:")) {
			const id = act.slice(5);
			this.closeSheet();
			void this.runAction(["stop", id], `Stopping @${id}…`);
			return;
		}
		if (act.startsWith("sleep:")) {
			const id = act.slice(6);
			this.closeSheet();
			void this.runAction(["sleep", id], `Sleeping @${id}…`);
			return;
		}
		if (act.startsWith("browser:")) {
			const id = act.slice(8);
			this.closeSheet();
			void this.runAction(["browser", id], `Opening browser for @${id}…`);
			return;
		}
		if (act.startsWith("delete:")) {
			const id = act.slice(7);
			this.closeSheet();
			void this.runAction(["delete", id], `Deleting @${id}…`, () => {
				if (this.s.selected === id) this.selectBot("primary", true);
			});
		}
	}

	// ── View rendering (1:1 Hub 0.6.0 parity + native composerPart bar) ───

	/** A bot's mark: a tile seeded by its id, its preset's icon, and a presence dot. */
	private portrait(preset: string, state: string, id = this.s.selected, size = "md", nodeId?: string): HubNode {
		return uiNode("avatar", {
			...(nodeId ? { key: nodeId } : {}),
			variant: "square",
			text: id,
			seed: id,
			icon: SYMBOL[preset] ?? "user",
			size,
			...(PRESENCE[state] ? { status: PRESENCE[state] } : {}),
			title: `@${id} · ${STATUS[state] ?? state}`,
		});
	}

	/** What a working bot does now ("running bash"), from its runtime record. */
	private activityOf(id: string, state: string): string | undefined {
		if (state !== "working") return undefined;
		const info = id === "primary" ? this.s.primary : findBot(this.s.bots, id);
		return info?.activity || undefined;
	}

	private chatAction(id: string, state: string, pane?: string): string | null {
		if (state === "sleeping" || !pane || !/^\d+$/.test(pane)) return null;
		return `chat:${id}:${pane}`;
	}

	private member(
		id: string,
		name: string,
		preset: string,
		state: string,
		session: string,
		pane?: string,
	): HubNode {
		const menu: Record<string, unknown>[] = [{ id: `select:${id}`, label: "Open chat" }];
		const chat = this.chatAction(id, state, pane);
		if (chat) menu.push({ id: chat, label: "Open in OMP tab" });
		if (state === "sleeping") menu.push({ id: `wake:${id}`, label: "Wake" });
		if (state === "native") menu.push({ id: `reconnect:${id}`, label: "Reconnect" });
		menu.push({ id: "copy", hidden: true });
		const selected = this.s.selected === id;
		const draft = this.s.drafts[id];
		const hasDraft = Boolean(draft && (draft.text !== "" || draft.attachments.length > 0));
		const label = `${name} · @${id}`;
		const activity = this.activityOf(id, state);
		const detail = activity ?? (id === "primary" ? `${STATUS[state] ?? state} · ${session}` : session);
		return uiEl(
			"button",
			{
				key: `contact-${id}`,
				class: selected ? "tb-member tb-selected" : "tb-member",
				title: label,
				aria: `${label} · ${STATUS[state] ?? state} · ${session}`,
				attrs: { "aria-pressed": selected },
				actions: { click: `select:${id}`, menu },
			},
			[
				this.portrait(preset, state, id),
				uiEl("div", { class: "tb-label" }, [
					uiEl("span", { class: "tb-name", text: name }),
					uiEl("span", {
						class: hasDraft ? "tb-detail tb-draft" : "tb-detail",
						text: hasDraft ? "Draft" : detail,
					}),
				]),
			],
		);
	}

	private teamNav(): HubNode {
		const primary = this.s.primary;
		const nodes: HubNode[] = [
			this.member(
				"primary",
				"Primary",
				"primary",
				primary?.state ?? "sleeping",
				primary?.ternSession ?? "TernBot",
				primary?.ternPane,
			),
		];
		let last = 0;
		for (const bot of this.s.bots) {
			const group = PRIORITY[bot.state] ?? GROUP_HEADS.length;
			if (group !== last) {
				last = group;
				nodes.push(
					uiEl("div", {
						key: `status-${group}`,
						class: group === 1 ? "tb-group tb-important" : "tb-group",
						text: GROUP_HEADS[group - 1] ?? "Other",
					}),
				);
			}
			nodes.push(
				this.member(bot.id, bot.name, bot.preset, bot.state, bot.ternSession, bot.ternPane),
			);
		}
		return uiCol(nodes, { key: "team-nav", gap: "none" });
	}

	private newBotButton(): HubNode {
		return uiButton("New bot", {
			key: "new-bot",
			icon: "plus",
			disabled: this.s.busy,
			actions: { click: "sheet:spawn" },
		});
	}

	private nextReview(): HubNode | null {
		const ids: string[] = [];
		if (this.s.primary?.state === "blocked") ids.push("primary");
		for (const b of this.s.bots) {
			if (b.state !== "blocked") break;
			ids.push(b.id);
		}
		const curIdx = ids.indexOf(this.s.selected);
		const count = ids.length - (curIdx >= 0 ? 1 : 0);
		if (count <= 0) return null;
		const id = ids[(curIdx + 1) % ids.length]!;
		const bot = findBot(this.s.bots, id);
		const name = bot ? bot.name : "Primary";
		return uiEl(
			"button",
			{
				key: "review",
				class: "tb-review",
				title: `Review ${name}`,
				actions: { click: `select:${id}` },
			},
			[
				uiNode("icon", { name: "bell" }),
				uiEl("span", { class: "tb-review-name", text: count === 1 ? name : `${count} bots` }),
				uiEl("span", { class: "tb-review-reason", text: count === 1 ? "needs you" : "need you" }),
				uiEl("span", { class: "tb-review-next", text: count === 1 ? "Review" : "Next" }),
				uiNode("icon", { name: "chev-r" }),
			],
		);
	}

	private heading(
		name: string,
		preset: string,
		state: string,
		session: string,
		pane?: string,
	): HubNode {
		const cols = this.screen.session.caps.cols;
		// Header buttons go icon-only together below this width (phone-sized panes).
		const compact = cols < 60;
		const connected = this.s.lastSnapshotRaw !== "";
		const switcher = connected;
		const activity = this.activityOf(this.s.selected, state);
		const status = activity ?? STATUS[state] ?? state;
		const identity: HubNode[] = [
			this.portrait(preset, state),
			uiEl("div", { class: "tb-label" }, [
				uiEl("span", { class: "tb-name", text: name }),
				uiEl("span", {
					class: "tb-detail",
					text: !connected || cols < 45 ? status : `${status} · ${session}`,
				}),
			]),
		];
		if (switcher) identity.push(uiNode("icon", { name: "chev" }));
		const items: HubNode[] = [
			uiEl(
				switcher ? "button" : "div",
				{
					key: "identity",
					class: "tb-identity",
					grow: 1,
					shrink: 1,
					basis: 0,
					title: `${name} · @${this.s.selected}`,
					aria: switcher ? `Switch bot · ${name}` : name,
					actions: switcher ? { click: "sheet:team" } : undefined,
				},
				identity,
			),
		];
		if (connected) {
			const asleep = state === "sleeping";
			const act = asleep
				? this.s.selected === "primary"
					? "spawn:primary"
					: `wake:${this.s.selected}`
				: this.chatAction(this.s.selected, state, pane);
			if (act) {
				const hint = asleep ? `Wake ${name}` : "Open the full chat in OMP";
				items.push(
					uiButton(asleep ? (compact ? "" : "Wake") : compact ? "" : "Full chat", {
						key: "full",
						icon: asleep ? "power" : "open",
						variant: "quiet",
						disabled: this.s.busy,
						shrink: 0,
						title: hint,
						aria: hint,
						actions: { click: act },
					}),
				);
			}
			items.push(
				uiButton(compact ? "" : "Catch-up", {
					key: "catchup",
					icon: "sparkle",
					variant: "quiet",
					shrink: 0,
					title: "Catch-up",
					aria: "Catch-up",
					actions: { click: "cu:toggle" },
				}),
			);
			items.push(
				uiButton(compact ? "" : "Hygiene", {
					key: "hygiene",
					icon: "sparkles",
					variant: "quiet",
					disabled: this.s.busy,
					shrink: 0,
					title: "Review memory hygiene",
					aria: "Review memory hygiene",
					actions: { click: "hygiene:open" },
				}),
			);
			items.push(
				uiButton("", {
					key: "manage",
					icon: "more",
					variant: "quiet",
					title: `Manage ${name}`,
					aria: `Manage ${name}`,
					shrink: 0,
					actions: { click: "sheet:inspect" },
				}),
			);
		}
		return uiRow(items, { key: "head", role: "tb-heading", gap: "xs" });
	}

	private attachmentNode(att: TernBotAttachment, key: string, inComposer: boolean): HubNode {
		const blob = this.imageBlob(att);
		const variant = inComposer ? (blob ? "chip" : "pill") : blob ? "tile" : "chip";
		return uiNode("attachment", {
			key,
			variant,
			name: att.name,
			mime: att.mimeType,
			size: att.size,
			path: att.path,
			removable: inComposer && !this.s.busy,
			blob,
		});
	}

	private thread(recipientKey: string, name: string, state: string): HubNode {
		const messages: HubNode[] = [];
		let previous: string | null = null;
		const older = this.older?.botId === this.s.selected ? this.older : null;
		const feed = this.s.feed.filter((item) => item.botId === this.s.selected);
		const shown = older ? mergeHistory(older.rows, [...older.aged, ...feed]) : feed;
		let botMessages = 0;
		const views = new Map<string, ReceiptView>();
		for (const item of shown) if (item.side === "end" && item.receipt) views.set(item.id, item.receipt);
		for (const out of this.outbox) {
			if (out.botId !== this.s.selected) continue;
			// The bot writes the feed row before it confirms, so any send already in the feed shows once.
			// A failed send stays: its bubble carries Retry.
			if (out.phase !== "failed" && shown.some((f) => f.id === out.clientId)) continue;
			shown.push({
				id: out.clientId,
				botId: out.botId,
				author: "You",
				side: "end",
				text: out.text,
				attachments: out.attachments,
				createdAt: out.createdAt,
			});
			views.set(out.clientId, out.phase);
		}
		const approvals = hubApprovals(TERNBOT_DIR, shown);
		const memoNext = new Map<string, { sig: unknown[]; nodes: HubNode[] }>();
		for (const shownItem of shown) {
			// A message another bot sent sits on the bot side under that bot's badge, not as "You".
			const sender = rowSender(shownItem);
			if (isBotTraffic(shownItem)) {
				botMessages += 1;
				if (!this.showBotMessages) continue;
			}
			const item = sender ? { ...shownItem, side: "start" as const, text: sender.body } : shownItem;
			const senderInfo = sender ? (sender.from === "primary" ? this.s.primary : findBot(this.s.bots, sender.from)) : undefined;
			const author = sender
				? `${(senderInfo as BotInfo | undefined)?.icon ? `${(senderInfo as BotInfo).icon} ` : ""}@${sender.from} · bot`
				: item.side === "end" ? "You" : item.author;
			const view = views.get(item.id);
			const avatarId = item.side === "start" && previous !== author ? `av-${item.id}` : undefined;
			const who = sender?.from ?? item.botId;
			const info = avatarId ? (who === "primary" ? this.s.primary : findBot(this.s.bots, who)) : undefined;
			const preset = who === "primary" ? "primary" : (info as BotInfo | undefined)?.preset ?? "custom";
			const pending = item.side === "end" ? this.hub.bots[item.botId]?.outbox.find((o) => o.clientId === item.id) : undefined;
			const approvalState = item.approval ? approvals.get(item.id) : undefined;
			// Everything below reads only these: the same values give the same nodes, which the
			// Hub then hands to the SDK without building them again. Attachments wait on blobs.
			const sig = [shownItem, author, previous, view, avatarId && preset, avatarId && (info?.state ?? "sleeping"), pending && JSON.stringify(pending), approvalState];
			const memo = item.attachments?.length ? undefined : this.messageMemo.get(item.id);
			if (memo && memo.sig.every((v, i) => v === sig[i])) {
				messages.push(...memo.nodes);
				memoNext.set(item.id, memo);
				previous = author;
				continue;
			}
			const first = messages.length;
			const msgChildren: HubNode[] = [];
			if (avatarId) {
				msgChildren.push(this.portrait(preset, info?.state ?? "sleeping", who, "sm", avatarId));
			}
			if (item.attachments && item.attachments.length > 0) {
				const attNodes = item.attachments.map((att, idx) =>
					this.attachmentNode(att, `msg-att-${idx + 1}`, false),
				);
				msgChildren.push(
					uiRow(attNodes, {
						key: `msg-atts-${item.id}`,
						role: "tb-msg-attachments",
						gap: "xs",
						wrap: true,
					}),
				);
			}
			// A finished reply reads as consecutive bubbles, one per paragraph (code, lists, tables whole).
			const parts = item.side === "start" && item.text.trim() ? splitReply(item.text) : [item.text];
			const variant = item.side === "start" ? replyVariant(parts) : "auto";
			if (item.text.trim()) {
				if (item.side === "start" && item.trace) {
					const node = traceNode(`trace-${item.id}`, item.trace, false);
					if (node) msgChildren.push(node);
				}
				msgChildren.push(uiMd(parts[0]!));
				if (item.side === "start") {
					for (const [n, path] of mediaLinks(item.text, targetCwd(this.s)).entries()) {
						msgChildren.push(uiNode("media", { key: `media-${item.id}-${n}`, path, max: { h: "16lines" } }));
					}
				}
			}
			if (msgChildren.length === (avatarId ? 1 : 0)) {
				msgChildren.push(uiMd("(empty message)"));
			}
			messages.push(
				uiNode(
					"message",
					{
						key: `message-${item.id}`,
						variant,
						side: item.side,
						author,
						time: formatShortTime(item.createdAt),
						continued: previous === author,
						...(avatarId ? { avatar: avatarId } : {}),
						...(pending && (!view || (pending.phase !== "delivered" && pending.phase !== "seen"))
							? outboxProps(pending)
							: view
								? receiptProps(view, item.id)
								: {}),
					},
					msgChildren,
				),
			);
			for (let i = 1; i < parts.length; i++) {
				messages.push(
					uiNode(
						"message",
						{ key: `message-${item.id}-${i}`, variant, side: "start", author, continued: true },
						[uiMd(parts[i]!)],
					),
				);
			}
			// Each approval card keeps its own buttons until the owner answers that card.
			if (approvalState === "pending") {
				const scope = classify("bash", item.approval);
				messages.push(
					uiRow(
						[
							uiButton("Send", { key: `approval-send-${item.id}`, icon: "check", variant: "primary", actions: { click: `approval-send:${item.id}` } }),
							...(scope && scope.target !== "unspecified" ? [uiButton("Always allow", { key: `approval-always-${item.id}`, actions: { click: `approval-always:${item.id}` } })] : []),
							uiButton("Edit", { key: `approval-edit-${item.id}`, actions: { click: `approval-edit:${item.id}` } }),
							uiButton("Cancel", { key: `approval-cancel-${item.id}`, icon: "x", variant: "quiet", actions: { click: `approval-cancel:${item.id}` } }),
						],
						{ key: `approval-actions-${item.id}`, role: "tb-approval", gap: "xs", align: "center" },
					),
				);
			} else if (approvalState) {
				const label = approvalState === "approved" ? "Approved" : approvalState === "edited" ? "Edited" : "Cancelled";
				messages.push(uiRow([uiText([span(label, "muted")])], { key: `approval-done-${item.id}`, role: "tb-approval", gap: "xs", align: "center" }));
			}
			memoNext.set(item.id, { sig, nodes: messages.slice(first) });
			previous = author;
		}
		this.messageMemo = memoNext;
		const pushTurn = this.linked(this.s.selected) ? liveTurnView(this.hub.bots[this.s.selected], shown) : null;
		if (pushTurn) {
			const kids: HubNode[] = [];
			const trace = traceNode(`trace-${pushTurn.key}`, pushTurn.trace, pushTurn.streaming);
			if (trace) kids.push(trace);
			const [first, ...rest] = pushTurn.parts;
			if (first !== undefined) kids.push(uiNode("md", { text: first, run: false, stream: pushTurn.streaming && rest.length === 0 }));
			const variant = pushTurn.variant;
			messages.push(
				uiNode(
					"message",
					{ key: `message-${pushTurn.key}`, variant, side: "start", author: name, continued: previous === name },
					kids,
				),
			);
			rest.forEach((part, i) => {
				const last = i === rest.length - 1;
				messages.push(
					uiNode(
						"message",
						{ key: `message-${pushTurn.key}-${i + 1}`, variant, side: "start", author: name, continued: true },
						[uiNode("md", { text: part, run: false, stream: pushTurn.streaming && last })],
					),
				);
			});
		} else if (!this.linked(this.s.selected)) {
			const live = this.s.live?.botId === this.s.selected && this.s.feedFor === this.s.selected ? this.s.live : null;
			const liveNode = live && traceNode("trace-live", live.trace, true);
			if (liveNode) {
				messages.push(uiNode("message", { key: "message-live", variant: "auto", side: "start", author: name }, [liveNode]));
			}
		}

		if (messages.length > 0 || botMessages > 0) {
			const controls: HubNode[] = [];
			if (!older?.done) {
				controls.push(uiButton("Load older messages", { key: "older", icon: "arrow-up", variant: "quiet", size: "sm", actions: { click: "history:older" } }));
			}
			if (botMessages > 0) {
				const label = `${this.showBotMessages ? "Hide" : "Show"} ${botMessages} bot message${botMessages === 1 ? "" : "s"}`;
				controls.push(uiButton(label, { key: "bots", variant: "quiet", size: "sm", actions: { click: "history:bots" } }));
			}
			if (controls.length) messages.unshift(uiRow(controls, { key: "history-controls", gap: "xs", align: "center", wrap: true }));
		}

		if (messages.length === 0) {
			let title = "Start a conversation";
			let text = "Choose a starter or write a message below.";
			if (!this.s.lastSnapshotRaw) {
				title = this.s.snapshotError ? "No connection" : "Getting your team…";
				text = this.s.snapshotError ?? "You can write a draft while you wait.";
			} else if (this.s.feedFor !== this.s.selected) {
				title = this.s.snapshotError ? "Messages unavailable" : "Loading messages…";
				text = name;
			} else if (state === "native") {
				title = "Not connected";
				text = "This tab started before TernBot was connected. Reconnect it to message it here.";
			} else if (state === "sleeping") {
				title = "This bot is asleep";
				text = "Send a message to wake it.";
			} else if (state === "blocked") {
				title = "Waiting for you";
				const ask = openAsk(this.hub.bots[this.s.selected]);
				text = !ask
					? "Open the full chat to see the question."
					: ask.kind === "question"
						? "Answer below."
						: "Approve it in its chat.";
			} else if (state === "working") {
				title = "Work in progress";
				text = "Open the full chat for live output.";
			}
			const empty: HubNode[] = [
				uiNode("icon", { name: "message" }),
				uiEl("div", { class: "tb-title", text: title }),
				uiEl("div", { class: "tb-copy", text }),
			];
			if (state === "offline") {
				empty.push(
					uiButton("Retry", {
						key: "retry-sync",
						variant: "primary",
						actions: { click: "retry_sync" },
					}),
				);
			} else if (this.s.bots.length === 0 && this.s.lastSnapshotRaw) {
				empty.push(this.newBotButton());
			}
			return uiNode(
				"scroll",
				{ key: `${recipientKey}empty`, role: "tb-empty", grow: 1, basis: 0 },
				[uiEl("div", { class: "tb-intro" }, empty)],
			);
		}

		return uiNode(
			"scroll",
			{
				key: `${recipientKey}chat`,
				role: "tb-thread",
				stick: "end",
				grow: 1,
				basis: 0,
				aria: `Recent messages with ${name}`,
				noun: ["message", "messages"],
			},
			messages,
		);
	}

	private composer(
		recipientKey: string,
		name: string,
		state: string,
		preset: string,
	): HubNode {
		const draft = this.currentDraft();
		const hasAttachments = draft.attachments.length > 0;
		const hasContent = draft.text.trim().length > 0 || hasAttachments;
		const idle = draft.text === "" && !hasAttachments;
		const connected = this.s.lastSnapshotRaw !== "";
		const available = connected && state !== "native" && !this.s.busy && this.s.activeSheet === null;
		const dock: HubNode[] = [];

		const working = workingText(this.hub.bots[this.s.selected]);
		const ask = openAsk(this.hub.bots[this.s.selected]);
		if (ask) {
			const pane =
				this.s.selected === "primary" ? this.s.primary?.ternPane : findBot(this.s.bots, this.s.selected)?.ternPane;
			const kids: HubNode[] = [uiNode("md", { key: "ask-text", text: ask.text, run: false })];
			if (ask.kind === "approval" && pane) {
				kids.push(
					uiButton("Open chat", {
						key: "ask-open",
						icon: "external-link",
						actions: { click: `chat:${this.s.selected}:${pane}` },
					}),
				);
			}
			dock.push(
				uiNode(
					"card",
					{ key: "ask-card", role: "tb-ask", tone: "pending", head: ask.kind === "approval" ? "Needs approval" : `${name} asks` },
					kids,
				),
			);
		}
		if (this.s.notice) {
			dock.push(uiNode("shimmer", { key: "progress", text: this.s.notice }));
		} else if (working) {
			dock.push(
				uiRow(
					[
						uiNode("shimmer", { key: "working-text", text: working, grow: 1 }),
						uiButton("Stop", {
							key: "working-stop",
							title: "Stop this turn",
							actions: { click: `stop:${this.s.selected}` },
						}),
					],
					{ key: "working-row", role: "tb-working", gap: "xs", align: "center" },
				),
			);
		} else if (this.syncLost) {
			dock.push(uiRow([
				uiText([span("Tern did not take the last screen update, so this screen may be out of date.", "error")]),
				uiButton("Reload", { key: "tsp-reload", icon: "refresh", size: "sm", actions: { click: "tsp_reload" } }),
			], { key: "sync-lost", gap: "xs", align: "center" }));
		} else if (this.s.lastError) {
			dock.push(uiText([span(this.s.lastError, "error")], { key: "err-note" }));
		} else if (state === "native") {
			const waiting = this.reconnectPending.has(this.s.selected);
			dock.push(
				uiEl("div", { key: "native-note", class: "tb-native" }, [
					uiText([span(waiting
						? "Reconnecting when this tab goes quiet…"
						: "This tab started before TernBot was connected.", "muted")]),
					...(waiting ? [] : [uiButton("Reconnect", {
						key: "native-reconnect",
						title: "Restart this bot on the same chat once its tab is quiet",
						actions: { click: `reconnect:${this.s.selected}` },
					})]),
				]),
			);
		} else if (idle && paneRows() >= 22 && connected) {
			const group = STARTERS[state] ? state : STARTERS[preset] ? preset : "custom";
			dock.push(
				uiNode("suggestions", {
					key: `${recipientKey}quick-starters`,
					variant: "chips",
					items: (STARTERS[group] ?? []).map((st, idx) => ({
						id: `${group}:${idx}`,
						text: st.label,
						detail: st.text,
					})),
				}),
			);
		}

		if (hasAttachments) {
			const pills = draft.attachments.map((att) =>
				this.attachmentNode(att, `draft-att-${attachmentKey(att)}`, true),
			);
			dock.push(
				uiRow(pills, {
					key: `${recipientKey}attach-tray`,
					role: "tb-attachments",
					composerPart: "attachments",
					gap: "xs",
					align: "center",
					wrap: true,
				}),
			);
		}

		const prompt =
			!connected || state === "native"
				? "Draft for "
				: state === "sleeping"
					? "Wake and message "
					: "Message ";
		const placeholder = ask?.kind === "question"
			? ask.placeholder
			: hasAttachments
			? "Add a note or press Send…"
			: name.length > 18
				? state === "sleeping"
					? "Send to wake…"
					: "Write a message…"
				: `${prompt}${name}…`;

		dock.push(
			uiNode("editor", {
				key: `${recipientKey}quick-reply`,
				role: "tb-entry",
				maxLines: paneRows() < 22 ? 2 : 5,
				text: draft.text,
				cursor: draft.cursor,
				placeholder,
				aria: `${prompt}${name}`,
				sendable: available,
				readonly: this.s.activeSheet !== null,
				buttons: [
					{
						act: "send_draft",
						icon: "arrow-up",
						title: `Send to ${name}`,
						variant: "primary",
						disabled: !available || !hasContent,
					},
				],
			}),
		);

		// Native Tern composer bar:
		// - On touch clients (iPhone / iPad / Android / mobile web), Tern mounts `.sf-attach`
		//   (+ -> Photo Library / Take Photo / Choose Files) directly inside this row — identical to `omp`.
		// - On desktop, our `tb-desktop-attach` (+) button opens the Attach sheet; HUB_EXTRA_CSS hides it
		//   wherever Tern's `.sf-attach` leads the row.
		const model = (this.s.selected === "primary" ? this.s.primary : findBot(this.s.bots, this.s.selected))?.model;
		const barHint = hasAttachments
			? `${draft.attachments.length} attached`
			: `@${this.s.selected}${model ? ` · ${model.slice(model.lastIndexOf("/") + 1)}` : ""}`;
		dock.push(
			uiRow(
				[
					uiButton("", {
						key: "desktop-attach",
						role: "tb-desktop-attach",
						icon: "plus",
						variant: "quiet",
						size: "sm",
						title: "Attach file or image",
						aria: "Attach file or image",
						disabled: !available,
						shrink: 0,
						actions: { click: "sheet:attach" },
					}),
					uiEl("span", { key: "bar-hint", class: "tb-bar-hint", text: barHint }),
				],
				{
					key: "composer-bar",
					role: "tb-bar",
					composerPart: "bar",
					hostChips: [],
					responsive: false,
					gap: "xs",
					align: "center",
				},
			),
		);

		const body = uiCol(dock, {
			key: "compose",
			role: "tb-composer",
			composerPart: "composer",
			foldUnfocused: false,
			gap: "sm",
			grow: 1,
			basis: 0,
		});

		return uiCol([body]);
	}

	private attachSheet(): HubNode {
		const draft = this.currentDraft();
		const body: HubNode[] = [];
		if (process.platform === "darwin") {
			body.push(
				uiRow(
					[
						uiButton("Choose files…", {
							key: "attach-pick",
							icon: "folder",
							variant: "primary",
							disabled: this.s.busy,
							actions: { click: "attach:pick" },
						}),
					],
					{ key: "attach-quick", gap: "sm", wrap: true },
				),
			);
		}
		body.push(
			uiNode("field", { key: "attach-path-field", label: "Attach by path" }, [
				uiRow(
					[
						uiNode("input", {
							key: "attach-path",
							aria: "File path to attach",
							text: this.s.attachInput.text,
							cursor: this.s.attachInput.cursor,
							placeholder: "~/Desktop/screenshot.png or relative path…",
							clear: !this.s.busy,
							readonly: this.s.busy,
							grow: 1,
						}),
						uiButton("Add", {
							key: "attach-add-path",
							variant: "primary",
							disabled: this.s.busy || this.s.attachInput.text.trim() === "",
							shrink: 0,
							actions: { click: "attach:add_path" },
						}),
					],
					{ key: "attach-path-row", gap: "xs", align: "center" },
				),
			]),
		);

		if (this.s.attachError) {
			body.push(uiText([span(this.s.attachError, "error")], { key: "attach-err" }));
		}

		if (draft.attachments.length > 0) {
			const queued = draft.attachments.map((att) =>
				this.attachmentNode(att, `sheet-att-${attachmentKey(att)}`, true),
			);
			body.push(
				uiNode(
					"section",
					{
						key: "attach-queued",
						head: `Attached (${draft.attachments.length}/${MAX_ATTACHMENTS_PER_MESSAGE})`,
					},
					[
						uiRow(queued, {
							key: "sheet-att-row",
							role: "tb-attachments",
							gap: "xs",
							align: "center",
							wrap: true,
						}),
					],
				),
			);
		}

		const recentItems = this.s.recentFiles.map((item, idx) => {
			const sourceTag = item.source ? ` · ${item.source}` : "";
			const detail = `${item.kind === "image" ? "image" : "file"} · ${formatByteSize(item.size)}${sourceTag}`;
			return uiNode("item", {
				key: `recent-${idx}`,
				label: item.label ?? item.name,
				detail,
				icon: item.kind === "image" ? "image" : "file",
				actions: { click: `attach:recent:${idx}` },
			});
		});
		const emptyRecent = this.s.recentLoading ? "Scanning recent files…" : "No recent files found.";
		body.push(
			uiNode("section", { key: "attach-recent", head: "Recent files" }, [
				uiNode("list", { key: "recent-list", empty: [span(emptyRecent, "muted")] }, recentItems),
			]),
		);

		return uiCol([
			uiNode(
				"overlay",
				{
					key: "attach-sheet",
					head: "Attach to message",
					modal: true,
					size: "md",
					end: "layer.attach-sheet.close-attach",
					actions: SHEET_ACTIONS,
				},
				[
					uiButton("Done", {
						key: "close-attach",
						size: "sm",
						variant: "quiet",
						actions: { click: "sheet:close" },
					}),
					uiCol(body, { key: "attach-body", gap: "md" }),
				],
			),
		]);
	}

	private spawnSheet(): HubNode {
		const problem = this.createProblem();
		const formInput = (
			field: "name" | "task" | "role",
			label: string,
			placeholder: string,
		): HubNode => {
			const d = this.s.form[field];
			return uiNode("field", { key: field, label }, [
				uiNode("input", {
					key: `new-bot-${field}`,
					aria: label,
					text: d.text,
					cursor: d.cursor,
					placeholder,
					clear: !this.s.busy,
					readonly: this.s.busy,
				}),
			]);
		};
		const menu = (
			key: string,
			label: string,
			value: string,
			options: Array<string | { value: string; label: string; detail?: string }>,
		): HubNode =>
			uiNode("field", { key, label }, [
				uiNode("select", {
					key: "choice",
					aria: label,
					options,
					value,
					open: this.s.openMenu === key,
					disabled: this.s.busy,
				}),
			]);

		const body: HubNode[] = [
			formInput("task", "First task", "Optional. What should the bot do first?"),
			menu("preset", "Preset", this.s.newPreset, PRESET_OPTIONS),
			formInput("name", "Name", "Name your bot"),
		];
		if (this.s.suggestions.length > 0 || this.s.project) {
			const projects = [
				{ value: "", label: "Primary’s folder" },
				...this.s.suggestions.map((o) => ({ value: o.key, label: o.repo, detail: o.preset })),
			];
			body.push(menu("project", "Project", this.s.project ? this.s.project.key : "", projects));
		}
		body.push(menu("session", "Session", this.s.targetSession, this.s.sessions));
		body.push(formInput("role", "Role override", "Optional. Replaces preset instructions"));
		if (this.s.lastError || problem) {
			body.push(uiText([span(this.s.lastError ?? problem ?? "", "error")], { key: "spawn-err" }));
		}
		const startLabel = this.s.form.task.text.trim() ? "Create & send" : "Create bot";
		return uiCol([
			uiNode(
				"overlay",
				{
					key: "spawn-sheet",
					head: "New bot",
					modal: true,
					size: "md",
					end: "layer.spawn-sheet.close-spawn",
					foot: "layer.spawn-sheet.create-actions",
					actions: SHEET_ACTIONS,
				},
				[
					uiButton("Close", {
						key: "close-spawn",
						variant: "quiet",
						actions: { click: "sheet:close" },
					}),
					uiCol(body, { key: "form", gap: "md" }),
					uiRow(
						[
							uiButton(startLabel, {
								key: "submit-custom-bot",
								variant: "primary",
								busy: this.s.busy,
								disabled: this.s.busy || problem !== null,
								actions: { click: "create_submit" },
							}),
						],
						{ key: "create-actions", justify: "end" },
					),
				],
			),
		]);
	}

	private inspectSheet(
		selectedBot: BotInfo | undefined,
		selectedName: string,
		selectedPreset: string,
		selectedState: string,
		selectedSession: string,
	): HubNode {
		const sheetBody: HubNode[] = [
			uiEl("div", { class: "tb-profile" }, [
				this.portrait(selectedPreset, selectedState),
				uiEl("div", { class: "tb-label" }, [
					uiEl("div", { class: "tb-profile-name", text: selectedName }),
					uiEl("div", { class: "tb-detail", text: `@${this.s.selected}` }),
				]),
			]),
			uiKv([
				["Status", STATUS[selectedState] ?? selectedState],
				["Model", (selectedBot ?? this.s.primary)?.model ?? selectedBot?.pinnedModel ?? "Shown when the bot is awake"],
				["Session", selectedSession],
				["Folder", selectedBot?.cwd ?? this.s.primary?.cwd ?? "—"],
			]),
		];
		const picker = this.picker?.botId === this.s.selected ? this.picker : null;
		if (picker) {
			const current = (selectedBot ?? this.s.primary)?.model ?? "";
			const menu = (key: string, label: string, value: string, options: Array<string | { value: string; label: string }>): HubNode =>
				uiNode("field", { key, label }, [
					uiNode("select", { key: "choice", aria: label, options, value, open: this.s.openMenu === key, disabled: this.s.busy }),
				]);
			if (picker.models.length) {
				const prefix = `${picker.provider}/`;
				const inProvider = picker.models.filter((m) => m.startsWith(prefix)).map((m) => ({ value: m, label: m.slice(prefix.length) }));
				sheetBody.push(
					menu("model-provider", "Model provider", picker.provider, [...new Set(picker.models.map((m) => m.split("/")[0]!))]),
					menu("model-id", "Change model", current.startsWith(prefix) ? current : "", inProvider),
				);
			}
			if (picker.error) sheetBody.push(uiText([span(picker.error, "error")], { key: "model-error" }));
		}
		if (selectedBot) {
			const manageBtns: HubNode[] = [
				uiButton("Browser", {
					key: "browser",
					icon: "globe",
					disabled: this.s.busy,
					actions: { click: `browser:${selectedBot.id}` },
				}),
			];
			if (selectedBot.state !== "sleeping" && selectedBot.state !== "native") {
				manageBtns.push(
					uiButton("Stop", {
						key: "stop",
						icon: "stop",
						disabled: this.s.busy,
						actions: { click: `stop:${selectedBot.id}` },
					}),
					uiButton("Sleep", {
						key: "sleep",
						icon: "moon",
						disabled: this.s.busy,
						actions: { click: `sleep:${selectedBot.id}` },
					}),
				);
			}
			sheetBody.push(uiRow(manageBtns, { key: "controls", gap: "sm", wrap: true }));
			if (selectedBot.browserProfile) {
				sheetBody.push(uiKv([["Browser profile", selectedBot.browserProfile]]));
			}
			const library = selectedBot.library ?? [];
			sheetBody.push(
				uiNode("section", { key: "insp-library", head: `Library (${library.length})` }, [
					uiNode(
						"list",
						{ key: "lib-list", empty: [span("No library entries yet.", "muted")] },
						library.map((entry, idx) =>
							uiNode("item", {
								key: `lib-${idx + 1}`,
								label: entry.title,
								detail: entry.pathOrUrl,
							}),
						),
					),
				]),
			);
			if (selectedBot.role) {
				sheetBody.push(
					uiNode(
						"section",
						{ key: "insp-role", head: "Role", collapsible: true, collapsed: true },
						[uiText([span(selectedBot.role, "muted")])],
					),
				);
			}
			if (this.s.confirmDelete === selectedBot.id) {
				sheetBody.push(
					uiNode(
						"card",
						{ key: "confirm", tone: "error", head: "Delete this bot?" },
						[
							uiText("This removes the bot and closes its tab."),
							uiRow(
								[
									uiButton("Cancel", { actions: { click: "cancel_delete" } }),
									uiButton("Delete bot", {
										variant: "danger",
										disabled: this.s.busy,
										actions: { click: `delete:${selectedBot.id}` },
									}),
								],
								{ gap: "sm", wrap: true },
							),
						],
					),
				);
			} else {
				sheetBody.push(
					uiRow(
						[
							uiButton("Delete bot…", {
								icon: "trash",
								variant: "quiet",
								disabled: this.s.busy,
								actions: { click: `confirm_delete:${selectedBot.id}` },
							}),
						],
						{ key: "danger" },
					),
				);
			}
		}

		return uiCol([
			uiNode(
				"overlay",
				{
					key: "inspect-sheet",
					size: "md",
					modal: true,
					head: "Manage bot",
					end: "layer.inspect-sheet.close-inspect",
					actions: SHEET_ACTIONS,
				},
				[
					uiButton("Done", {
						key: "close-inspect",
						size: "sm",
						variant: "quiet",
						actions: { click: "sheet:close" },
					}),
					uiCol(sheetBody, { key: "manage-body", gap: "md" }),
				],
			),
		]);
	}

	private hygieneSheet(): HubNode {
		const h = this.s.hygiene;
		const body: HubNode[] = [];
		if (h.loading) {
			body.push(uiNode("shimmer", { key: "hygiene-loading", text: "Scanning memory banks (read-only)…" }));
		}
		if (h.error) {
			body.push(uiText([span(h.error, "error")], { key: "hygiene-error" }));
		}
		const plan = h.plan;
		if (plan) {
			const total = Object.values(plan.counts.findings).reduce((a, b) => a + b, 0);
			body.push(
				uiText(
					[
						span(
							`Scanned ${plan.counts.banks} bank${plan.counts.banks === 1 ? "" : "s"} and ${plan.counts.liveRows} live row${plan.counts.liveRows === 1 ? "" : "s"} · ${total} finding${total === 1 ? "" : "s"}`,
							"muted",
						),
					],
					{ key: "hygiene-summary" },
				),
			);
			const cur = this.hygieneCurrent();
			if (!cur) {
				body.push(
					uiText([span("All findings reviewed. Nothing else changed.", "muted")], { key: "hygiene-done-note" }),
				);
			} else {
				const item = cur.item;
				const kind = hygieneKindLabel(item.kind);
				const retire = canRetireHygiene(item);
				body.push(
					uiText(
						[span(`${cur.position} of ${cur.total} · ${kind}${item.auto ? " · safe to retire" : ""}`, "muted")],
						{ key: "hygiene-pos" },
					),
				);
				const kids: HubNode[] = [uiText([span(item.summary)], { key: "hygiene-text" })];
				if (item.evidence) {
					kids.push(uiText([span(item.evidence, "muted")], { key: "hygiene-evidence" }));
				}
				if (h.expanded === item.id) {
					const detail: string[] = [];
					if (item.bank) detail.push(`Bank: ${item.bank}`);
					if (item.memoryId) detail.push(`Old row: ${item.memoryId}`);
					if (item.proposal.action === "invalidate") {
						detail.push(`Replacement: ${item.proposal.replacementId}`);
						detail.push("Retire sets valid_until and superseded_by, then writes the full old content to sweeps.jsonl.");
					} else if (item.proposal.action === "edit") {
						detail.push(`Rule file: ${item.proposal.file}:${item.proposal.line}`);
						detail.push("Rules stay manual. Nothing changes unless you edit the file.");
					} else {
						detail.push(
							item.kind === "junk"
								? "Fact-table rows are read-only in OMP. Report only."
								: "Needs manual review. Nothing changes automatically.",
						);
					}
					kids.push(uiText([span(detail.join("\n"), "muted")], { key: "hygiene-detail" }));
				}
				const buttons: HubNode[] = [];
				if (retire) {
					buttons.push(
						uiButton("Retire", {
							key: "hygiene-retire",
							variant: "primary",
							size: "sm",
							disabled: h.loading,
							actions: { click: "hygiene:retire" },
						}),
					);
				}
				buttons.push(
					uiButton("Keep", {
						key: "hygiene-keep",
						variant: "quiet",
						size: "sm",
						disabled: h.loading,
						actions: { click: "hygiene:keep" },
					}),
					uiButton(h.expanded === item.id ? "Hide" : "Edit", {
						key: "hygiene-edit",
						variant: "quiet",
						size: "sm",
						disabled: h.loading,
						actions: { click: "hygiene:edit" },
					}),
				);
				kids.push(uiRow(buttons, { key: "hygiene-buttons", gap: "xs", wrap: true, align: "center" }));
				body.push(
					uiNode(
						"card",
						{ key: "hygiene-card", head: `${kind}${retire ? "" : " · review only"}` },
						kids,
					),
				);
			}
			if (h.applied.length > 0) {
				body.push(
					uiNode(
						"section",
						{ key: "hygiene-applied", head: "Retired this session" },
						h.applied.map((summary, i) =>
							uiText([span(`✓ ${summary}`)], { key: `hygiene-applied-${i}` }),
						),
					),
				);
			}
		}
		body.push(
			uiRow(
				[
					uiButton("Rescan", {
						key: "hygiene-rescan",
						icon: "refresh",
						size: "sm",
						disabled: h.loading,
						actions: { click: "hygiene:rescan" },
					}),
				],
				{ key: "hygiene-actions", gap: "xs", align: "center" },
			),
		);
		return uiCol([
			uiNode(
				"overlay",
				{
					key: "hygiene-sheet",
					size: "md",
					modal: true,
					head: "Memory hygiene",
					end: "layer.hygiene-sheet.close-hygiene",
					actions: SHEET_ACTIONS,
				},
				[
					uiButton("Done", {
						key: "close-hygiene",
						size: "sm",
						variant: "quiet",
						actions: { click: "sheet:close" },
					}),
					uiCol(body, { key: "hygiene-body", gap: "sm" }),
				],
			),
		]);
	}
	private teamSheet(): HubNode {
		return uiCol([
			uiNode(
				"overlay",
				{
					key: "team-sheet",
					size: "md",
					modal: true,
					head: `Team · ${this.s.bots.length + 1}`,
					end: "layer.team-sheet.team-actions",
					actions: SHEET_ACTIONS,
				},
				[
					uiRow(
						[
							this.newBotButton(),
							uiButton("Done", {
								key: "close-team",
								variant: "quiet",
								actions: { click: "sheet:close" },
							}),
						],
						{ key: "team-actions", gap: "xs", align: "center" },
					),
					this.teamNav(),
				],
			),
		]);
	}

	private draftsSaved = "";
	private draftSaveTimer: NodeJS.Timeout | undefined = undefined;

	/** Drafts survive a Hub restart or a plugin reload; written at most every 400 ms. */
	private scheduleDraftSave(): void {
		const now = JSON.stringify(savedDrafts(this.s.drafts));
		if (now === this.draftsSaved) return;
		clearTimeout(this.draftSaveTimer);
		this.draftSaveTimer = setTimeout(() => {
			this.draftsSaved = JSON.stringify(savedDrafts(this.s.drafts));
			saveState(this.s);
		}, 400);
	}

	private render(): void {
		if (this.unmounted) return;
		this.scheduleDraftSave();
		this.screen.setTitle(this.computeTitle());

		const connected = this.s.lastSnapshotRaw !== "";
		const selectedBot = findBot(this.s.bots, this.s.selected);
		const recipientKey = `recipient-${this.s.selectionVersion}-`;
		const selectedState = !connected
			? this.s.snapshotError
				? "offline"
				: "connecting"
			: selectedBot
				? selectedBot.state
				: this.s.selected === "primary" && this.s.primary
					? this.s.primary.state
					: "sleeping";
		const selectedName = selectedBot
			? selectedBot.name
			: this.s.selected === "primary"
				? "Primary"
				: `@${this.s.selected}`;
		const selectedPreset = selectedBot
			? selectedBot.preset
			: this.s.selected === "primary"
				? "primary"
				: "custom";
		const selectedSession = selectedBot
			? selectedBot.ternSession
			: (this.s.primary?.ternSession ?? "TernBot");
		const selectedPane = selectedBot ? selectedBot.ternPane : this.s.primary?.ternPane;

		const conversation: HubNode[] = [
			this.heading(selectedName, selectedPreset, selectedState, selectedSession, selectedPane),
		];
		if (connected) {
			const review = this.nextReview();
			if (review) conversation.push(review);
		}
		conversation.push(this.thread(recipientKey, selectedName, selectedState));

		const convoCol = uiCol(conversation, {
			key: "conversation",
			role: "tb-convo",
			gap: "none",
			grow: 1,
		});

		const card = this.s.catchupOpen ? this.catchupCard() : null;
		const mainTree = uiCol(card ? [card, convoCol] : [convoCol]);

		const dockTree = this.composer(recipientKey, selectedName, selectedState, selectedPreset);

		let layerTree: HubNode | undefined;
		if (this.s.activeSheet === "spawn") {
			layerTree = this.spawnSheet();
		} else if (this.s.activeSheet === "attach") {
			layerTree = this.attachSheet();
		} else if (this.s.activeSheet === "inspect") {
			layerTree = this.inspectSheet(
				selectedBot,
				selectedName,
				selectedPreset,
				selectedState,
				selectedSession,
			);
		} else if (this.s.activeSheet === "team" && connected) {
			layerTree = this.teamSheet();
		} else if (this.s.activeSheet === "hygiene") {
			layerTree = this.hygieneSheet();
		}

		const view: ViewInput = {
			main: toNode(mainTree),
			dock: toNode(dockTree),
			layer: layerTree ? toNode(layerTree) : undefined,
		};
		this.screen.render(view, this.activeFocusId());
	}
}

if (import.meta.main) {
	void new TernBotHubApp().start();
}
