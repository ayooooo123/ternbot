import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const OSC7577_MAX_BYTES = 8192;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function signOsc7577(body: string, token: string): string {
	const mac = createHash("sha256").update(`${body}:${token}`).digest("hex");
	return `\x1b]7577;${body}:mac=${mac}\x1b\\`;
}

/**
 * Formats an authenticated Tern Program Resume Protocol (OSC 7577) report so
 * Tern relaunches this PTY program across daemon crashes/restarts instead of
 * restoring a bare login shell.
 */
export function formatOsc7577Resume(
	argv: string[],
	token: string,
	opts?: { pid?: number; time?: number; cwd?: string },
): string | null {
	if (!token || argv.length === 0) return null;
	const pid = opts?.pid ?? process.pid;
	const time = opts?.time ?? Math.floor(Date.now() / 1000);
	if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(time) || time <= 0) return null;
	if (argv.some((a) => !a || CONTROL_CHAR_RE.test(a))) return null;
	const encodedArgv = argv.map((a) => Buffer.from(a, "utf8").toString("base64")).join(",");
	let body = `pid=${pid}:time=${time}:argv=${encodedArgv}`;
	const cwd = opts?.cwd;
	if (cwd && isAbsolute(cwd) && !CONTROL_CHAR_RE.test(cwd)) {
		body += `:cwd=${Buffer.from(cwd, "utf8").toString("base64")}`;
	}
	const seq = signOsc7577(body, token);
	return seq.length <= OSC7577_MAX_BYTES ? seq : null;
}

/** Formats an authenticated OSC 7577 clear record for user-initiated quit. */
export function formatOsc7577Clear(
	token: string,
	opts?: { pid?: number; time?: number },
): string | null {
	if (!token) return null;
	const pid = opts?.pid ?? process.pid;
	const time = opts?.time ?? Math.floor(Date.now() / 1000);
	if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(time) || time <= 0) return null;
	return signOsc7577(`pid=${pid}:time=${time}:clear=1`, token);
}

export interface TspNode {
	id: string;
	k: string;
	p?: Record<string, unknown>;
	c?: TspNode[];
}

export interface TspTreeNode {
	key?: string;
	k: string;
	p?: Record<string, unknown>;
	c?: TspTreeNode[];
}

export type TspFrameOp =
	| ["add", string, string, string | null, TspNode]
	| ["del", string]
	| ["set", string, Record<string, unknown>]
	| ["text", string, "replace" | "append", string]
	| ["move", string, string, string | null]
	| ["focus", string];

export interface TspHelloReply {
	v?: number;
	apc?: number;
	credits?: number;
	features?: string[];
	kinds?: string[];
}

export interface TspPastePayload {
	text?: string;
	uriList?: string;
	image?: {
		mime: string;
		bytes: Buffer;
	};
	mimes: string[];
}

export interface TspKeyEvent {
	key: string;
	text?: string;
	ctrl?: boolean;
	alt?: boolean;
	shift?: boolean;
	super?: boolean;
}

export interface TspSessionCallbacks {
	onHello?: (reply: TspHelloReply) => void;
	onEvent?: (ev: Record<string, unknown>) => void;
	onPaste?: (paste: TspPastePayload) => void;
	onKey?: (key: TspKeyEvent) => void;
	onResize?: (cols: number, rows: number) => void;
	onClose?: () => void;
	/** Tern acked frame `seq` at local epoch ms `at` (for latency tracing). */
	onAck?: (seq: number, at: number) => void;
	/** Tern rejected the rebuild too; the screen may be stale until `rebuild()` succeeds. */
	onSyncLost?: (msg: string) => void;
}

export const SURFACE_ID = "p";
const DEFAULT_APC_LIMIT = 65536;
const MAX_SENT_BLOBS = 128;
const PREFERRED_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
const TEXT_MIMES = ["text/uri-list", "text/plain", "text/plain;charset=utf-8"] as const;

export function utf16Splice(
	text: string,
	fromU16: number,
	toU16: number,
	insert: string,
): { text: string; cursor: number } {
	const start = codePointBoundary(text, Math.max(0, Math.min(text.length, Math.floor(fromU16))), false);
	const to = Math.max(0, Math.min(text.length, Math.floor(toU16)));
	const end = to <= Math.floor(fromU16) ? start : codePointBoundary(text, to, true);
	const next = text.slice(0, start) + insert + text.slice(end);
	return { text: next, cursor: start + insert.length };
}

/** Moves `pos` off the middle of a surrogate pair, so a splice never leaves half an emoji. */
function codePointBoundary(text: string, pos: number, forward: boolean): number {
	if (pos <= 0 || pos >= text.length) return pos;
	const lead = text.charCodeAt(pos - 1);
	const trail = text.charCodeAt(pos);
	const inside = lead >= 0xd800 && lead <= 0xdbff && trail >= 0xdc00 && trail <= 0xdfff;
	return inside ? (forward ? pos + 1 : pos - 1) : pos;
}

export function adjacentUtf16Cursor(text: string, cursor: number, forward: boolean): number {
	const pos = Math.max(0, Math.min(text.length, Math.floor(cursor)));
	if (!forward) {
		if (pos <= 0) return 0;
		const prev = text.charCodeAt(pos - 1);
		if (pos >= 2 && prev >= 0xdc00 && prev <= 0xdfff) {
			const lead = text.charCodeAt(pos - 2);
			if (lead >= 0xd800 && lead <= 0xdbff) return pos - 2;
		}
		return pos - 1;
	}
	if (pos >= text.length) return text.length;
	const cur = text.charCodeAt(pos);
	if (pos + 1 < text.length && cur >= 0xd800 && cur <= 0xdbff) {
		const trail = text.charCodeAt(pos + 1);
		if (trail >= 0xdc00 && trail <= 0xdfff) return pos + 2;
	}
	return pos + 1;
}

export function sanitizeIdSegment(raw: string): string {
	const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	return cleaned || "n";
}

export function assignTreeIds(rootId: string, tree: TspTreeNode): TspNode {
	const out: TspNode = { id: rootId, k: tree.k };
	if (tree.p && Object.keys(tree.p).length > 0) {
		const props: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(tree.p)) {
			if (v !== undefined && v !== null) {
				props[k] = v;
			}
		}
		if (Object.keys(props).length > 0) {
			out.p = props;
		}
	}
	if (tree.c && tree.c.length > 0) {
		const used = new Map<string, number>();
		out.c = tree.c.map((child, idx) => {
			const base = child.key ? sanitizeIdSegment(child.key) : `${child.k}-${idx}`;
			const seen = used.get(base) ?? 0;
			used.set(base, seen + 1);
			const seg = seen === 0 ? base : `${base}-${seen}`;
			return assignTreeIds(`${rootId}.${seg}`, child);
		});
		// `avatar` names a child by its key; Tern matches the child's full id.
		const avatar = out.p?.avatar;
		if (typeof avatar === "string") {
			const at = tree.c.findIndex((child) => child.key === avatar);
			if (at >= 0) out.p!.avatar = out.c[at]!.id;
		}
	}
	return out;
}

function jsonEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== typeof b || a === null || b === null) return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!jsonEqual(a[i], b[i])) return false;
		}
		return true;
	}
	if (typeof a === "object" && typeof b === "object") {
		const oa = a as Record<string, unknown>;
		const ob = b as Record<string, unknown>;
		const ka = Object.keys(oa);
		const kb = Object.keys(ob);
		if (ka.length !== kb.length) return false;
		for (const k of ka) {
			if (!Object.prototype.hasOwnProperty.call(ob, k)) return false;
			if (!jsonEqual(oa[k], ob[k])) return false;
		}
		return true;
	}
	return false;
}

/** Kinds whose `text` prop takes the `text` frame op; growing text streams as `append`. */
const TEXT_KINDS: Record<string, true> = { md: true, text: true };

function diffNode(prev: TspNode, next: TspNode, parentId: string, beforeId: string | null, ops: TspFrameOp[]): void {
	if (prev.k !== next.k) {
		ops.push(["del", prev.id]);
		ops.push(["add", next.id, parentId, beforeId, next]);
		return;
	}

	const prevP = prev.p ?? {};
	const nextP = next.p ?? {};
	const patch: Record<string, unknown> = {};
	let hasPatch = false;
	const prevText = prevP.text;
	const nextText = nextP.text;
	const append = TEXT_KINDS[next.k] === true && typeof prevText === "string" && typeof nextText === "string"
		&& nextText.length > prevText.length && nextText.startsWith(prevText);
	for (const [k, v] of Object.entries(nextP)) {
		if (append && k === "text") continue;
		if (!jsonEqual(prevP[k], v)) {
			patch[k] = v;
			hasPatch = true;
		}
	}
	for (const k of Object.keys(prevP)) {
		if (!Object.prototype.hasOwnProperty.call(nextP, k)) {
			patch[k] = null;
			hasPatch = true;
		}
	}
	if (hasPatch) {
		ops.push(["set", next.id, patch]);
	}
	if (append) ops.push(["text", next.id, "append", (nextText as string).slice((prevText as string).length)]);

	const prevChildren = prev.c ?? [];
	const nextChildren = next.c ?? [];
	const prevById = new Map<string, TspNode>();
	for (const child of prevChildren) {
		prevById.set(child.id, child);
	}
	const nextIds = new Set<string>(nextChildren.map((c) => c.id));

	const keptPrevOrder: string[] = [];
	for (const child of prevChildren) {
		if (!nextIds.has(child.id)) {
			ops.push(["del", child.id]);
		} else {
			keptPrevOrder.push(child.id);
		}
	}

	const currentOrder = [...keptPrevOrder];
	for (let i = nextChildren.length - 1; i >= 0; i--) {
		const child = nextChildren[i]!;
		const before = i + 1 < nextChildren.length ? nextChildren[i + 1]!.id : null;
		const existing = prevById.get(child.id);
		if (!existing) {
			ops.push(["add", child.id, next.id, before, child]);
			const insertAt = before === null ? currentOrder.length : currentOrder.indexOf(before);
			currentOrder.splice(insertAt < 0 ? currentOrder.length : insertAt, 0, child.id);
		} else {
			const curIdx = currentOrder.indexOf(child.id);
			const nextCurId = curIdx >= 0 && curIdx + 1 < currentOrder.length ? currentOrder[curIdx + 1]! : null;
			if (nextCurId !== before) {
				ops.push(["move", child.id, next.id, before]);
				if (curIdx >= 0) currentOrder.splice(curIdx, 1);
				const insertAt = before === null ? currentOrder.length : currentOrder.indexOf(before);
				currentOrder.splice(insertAt < 0 ? currentOrder.length : insertAt, 0, child.id);
			}
			diffNode(existing, child, next.id, before, ops);
		}
	}
}

export interface SurfaceRegions {
	main: TspNode;
	dock?: TspNode;
	layer?: TspNode;
}

export function reconcileRegions(
	prev: SurfaceRegions | null,
	next: SurfaceRegions,
	rootId = SURFACE_ID,
): TspFrameOp[] {
	const ops: TspFrameOp[] = [];
	const order: Array<keyof SurfaceRegions> = ["main", "dock", "layer"];
	const present = new Set<string>();
	for (const key of order) {
		const p = prev?.[key];
		const n = next[key];
		if (p && !n) {
			ops.push(["del", p.id]);
		} else if (p) {
			present.add(p.id);
		}
	}
	for (let i = 0; i < order.length; i++) {
		const key = order[i]!;
		const p = prev?.[key];
		const n = next[key];
		if (!n) continue;
		const nextExisting = order.slice(i + 1).find((k) => {
			const sib = next[k];
			return sib !== undefined && present.has(sib.id);
		});
		const beforeId = nextExisting ? next[nextExisting]!.id : null;
		if (!p) {
			ops.push(["add", n.id, rootId, beforeId, n]);
			present.add(n.id);
		} else {
			diffNode(p, n, rootId, beforeId, ops);
		}
	}
	return ops;
}

function encodeB64(input: string | Uint8Array): string {
	return Buffer.from(input).toString("base64");
}

function decodeB64(input: string): Buffer {
	return Buffer.from(input, "base64");
}

function decodeB64Utf8(input: string): string {
	return decodeB64(input).toString("utf8");
}

export function formatOsc5522Read(
	id: string,
	password: string,
	mimes: string[],
	appName = "TernBot Hub",
): string {
	const meta = `5522;type=read:id=${id}:pw=${encodeB64(password)}:name=${encodeB64(appName)}`;
	const payload = encodeB64(mimes.join(" "));
	return `\x1b]${meta};${payload}\x1b\\`;
}

export interface Osc5522Meta {
	type: string;
	status: string;
	id: string;
	mime: string;
	pw: string;
	loc: string;
}

export function parseOsc5522Packet(raw: string): { meta: Osc5522Meta; payload: string } | null {
	if (!raw.startsWith("5522;")) return null;
	const rest = raw.slice(5);
	const semi = rest.indexOf(";");
	const metaStr = semi === -1 ? rest : rest.slice(0, semi);
	const payload = semi === -1 ? "" : rest.slice(semi + 1);
	const meta: Osc5522Meta = { type: "", status: "", id: "", mime: "", pw: "", loc: "" };
	for (const entry of metaStr.split(":")) {
		const eq = entry.indexOf("=");
		if (eq <= 0) continue;
		const k = entry.slice(0, eq);
		const v = entry.slice(eq + 1);
		if (k === "mime" || k === "pw") {
			try {
				meta[k] = decodeB64Utf8(v);
			} catch {
				return null;
			}
		} else if (k === "type" || k === "status" || k === "id" || k === "loc") {
			meta[k] = v;
		}
	}
	return { meta, payload };
}

export function selectPasteReadMimes(offered: string[]): string[] {
	const offeredSet = new Set(offered.map((m) => m.trim()).filter(Boolean));
	const wanted: string[] = [];
	for (const mime of TEXT_MIMES) {
		if (offeredSet.has(mime)) wanted.push(mime);
	}
	for (const imgMime of PREFERRED_IMAGE_MIMES) {
		if (offeredSet.has(imgMime)) {
			wanted.push(imgMime);
			break;
		}
	}
	return wanted;
}

export function formatApcChunks(
	verb: string,
	headerParams: string,
	body: string,
	chunkId: string,
	apcLimit = DEFAULT_APC_LIMIT,
): string[] {
	const prefix = headerParams ? `tsp;${verb};${headerParams};` : `tsp;${verb};`;
	if (prefix.length + body.length <= apcLimit) {
		return [`\x1b_${prefix}${body}\x1b\\`];
	}
	const out: string[] = [];
	let offset = 0;
	let first = true;
	while (offset < body.length) {
		const contParams = first
			? headerParams
				? `${headerParams};c=${chunkId};m=1`
				: `c=${chunkId};m=1`
			: `c=${chunkId};m=1`;
		const lastParams = first
			? headerParams
				? `${headerParams};c=${chunkId}`
				: `c=${chunkId}`
			: `c=${chunkId}`;
		const maxFirst = apcLimit - (`tsp;${verb};${contParams};`).length;
		const remaining = body.length - offset;
		const isLast = remaining <= apcLimit - (`tsp;${verb};${lastParams};`).length;
		if (isLast) {
			const head = `tsp;${verb};${lastParams};`;
			out.push(`\x1b_${head}${body.slice(offset)}\x1b\\`);
			break;
		}
		let cut = Math.max(1, maxFirst);
		// Avoid starting the next chunk with `key=val;` which looks like a TSP header param.
		if (!first || true) {
			const nextSlice = body.slice(offset + cut, offset + cut + 40);
			if (/^[A-Za-z0-9_-]+=[^;]*;/.test(nextSlice) && cut > 8) {
				cut -= 1;
			}
		}
		const head = `tsp;${verb};${contParams};`;
		out.push(`\x1b_${head}${body.slice(offset, offset + cut)}\x1b\\`);
		offset += cut;
		first = false;
	}
	return out;
}

interface ActivePasteRead {
	id: string;
	chunksByMime: Map<string, string[]>;
	offeredMimes: string[];
}

export class TerminalStreamParser {
	private state:
		| "normal"
		| "esc"
		| "apc"
		| "apc_esc"
		| "osc"
		| "osc_esc"
		| "csi"
		| "bracket_paste" = "normal";
	private buf = "";
	private pasteBuf = "";
	private readonly onApc: (body: string) => void;
	private readonly onOsc: (body: string) => void;
	private readonly onCsi: (body: string) => void;
	private readonly onBracketPaste: (text: string) => void;
	private readonly onPlainChar: (ch: string) => void;

	constructor(handlers: {
		onApc: (body: string) => void;
		onOsc: (body: string) => void;
		onCsi: (body: string) => void;
		onBracketPaste: (text: string) => void;
		onPlainChar: (ch: string) => void;
	}) {
		this.onApc = handlers.onApc;
		this.onOsc = handlers.onOsc;
		this.onCsi = handlers.onCsi;
		this.onBracketPaste = handlers.onBracketPaste;
		this.onPlainChar = handlers.onPlainChar;
	}

	/** A lead surrogate that ended the last chunk; it joins the next chunk's first unit. */
	private lead = "";

	feed(chunk: string): void {
		if (this.lead) {
			chunk = this.lead + chunk;
			this.lead = "";
		}
		for (let i = 0; i < chunk.length; i++) {
			let ch = chunk[i]!;
			const code = chunk.charCodeAt(i);
			switch (this.state) {
				case "normal": {
					if (code === 0x1b) {
						this.state = "esc";
					} else if (code >= 0xd800 && code <= 0xdbff) {
						// Emoji arrive as two UTF-16 units; key handlers get the whole code point.
						if (i + 1 >= chunk.length) {
							this.lead = ch;
							return;
						}
						const next = chunk.charCodeAt(i + 1);
						if (next >= 0xdc00 && next <= 0xdfff) {
							ch += chunk[i + 1]!;
							i += 1;
						}
						this.onPlainChar(ch);
					} else {
						this.onPlainChar(ch);
					}
					break;
				}
				case "esc": {
					if (ch === "_") {
						this.buf = "";
						this.state = "apc";
					} else if (ch === "]") {
						this.buf = "";
						this.state = "osc";
					} else if (ch === "[") {
						this.buf = "";
						this.state = "csi";
					} else {
						// Standalone ESC followed by another key
						this.onPlainChar("\x1b");
						this.state = "normal";
						if (code === 0x1b) {
							this.state = "esc";
						} else {
							this.onPlainChar(ch);
						}
					}
					break;
				}
				case "apc": {
					if (code === 0x1b) {
						this.state = "apc_esc";
					} else {
						this.buf += ch;
					}
					break;
				}
				case "apc_esc": {
					if (ch === "\\") {
						const body = this.buf;
						this.buf = "";
						this.state = "normal";
						this.onApc(body);
					} else {
						this.buf += "\x1b" + ch;
						this.state = "apc";
					}
					break;
				}
				case "osc": {
					if (code === 0x07) {
						const body = this.buf;
						this.buf = "";
						this.state = "normal";
						this.onOsc(body);
					} else if (code === 0x1b) {
						this.state = "osc_esc";
					} else {
						this.buf += ch;
					}
					break;
				}
				case "osc_esc": {
					if (ch === "\\") {
						const body = this.buf;
						this.buf = "";
						this.state = "normal";
						this.onOsc(body);
					} else {
						this.buf += "\x1b" + ch;
						this.state = "osc";
					}
					break;
				}
				case "csi": {
					this.buf += ch;
					if (code >= 0x40 && code <= 0x7e) {
						const body = this.buf;
						this.buf = "";
						if (body === "200~") {
							this.pasteBuf = "";
							this.state = "bracket_paste";
						} else {
							this.state = "normal";
							this.onCsi(body);
						}
					}
					break;
				}
				case "bracket_paste": {
					this.pasteBuf += ch;
					if (this.pasteBuf.endsWith("\x1b[201~")) {
						const text = this.pasteBuf.slice(0, -6);
						this.pasteBuf = "";
						this.state = "normal";
						this.onBracketPaste(text);
					}
					break;
				}
			}
		}
	}

	flushPendingEsc(): void {
		if (this.state === "esc") {
			this.state = "normal";
			this.onPlainChar("\x1b");
		}
	}
}

export function decodeCsiKey(body: string): TspKeyEvent | null {
	if (!body) return null;
	const final = body[body.length - 1]!;
	const params = body.slice(0, -1);

	const decodeMods = (modNum: number): Pick<TspKeyEvent, "shift" | "alt" | "ctrl" | "super"> => {
		const bits = Math.max(0, modNum - 1);
		return {
			shift: Boolean(bits & 1),
			alt: Boolean(bits & 2),
			ctrl: Boolean(bits & 4),
			super: Boolean(bits & 8),
		};
	};

	if (final === "u") {
		const parts = params.split(";");
		const codePart = (parts[0] ?? "").split(":")[0] ?? "";
		const cp = Number.parseInt(codePart, 10);
		if (!Number.isFinite(cp)) return null;
		const modPart = (parts[1] ?? "1").split(":")[0] ?? "1";
		const eventPart = (parts[1] ?? "").split(":")[1];
		// Ignore key release events (`:3`)
		if (eventPart === "3") return null;
		const mods = decodeMods(Number.parseInt(modPart, 10) || 1);
		let text: string | undefined;
		if (parts[2]) {
			const cps = parts[2]
				.split(":")
				.map((s) => Number.parseInt(s, 10))
				.filter((n) => Number.isFinite(n) && n > 0);
			if (cps.length > 0) text = String.fromCodePoint(...cps);
		}
		if (cp === 13) return { key: "Enter", ...mods };
		if (cp === 27) return { key: "Escape", ...mods };
		if (cp === 9) return { key: "Tab", ...mods };
		if (cp === 127 || cp === 8) return { key: "Backspace", ...mods };
		if (cp >= 32 && cp <= 0x10ffff) {
			const ch = text ?? String.fromCodePoint(cp);
			return { key: ch, text: mods.ctrl || mods.super || mods.alt ? undefined : ch, ...mods };
		}
		return null;
	}

	const parts = params.split(";");
	const modNum = parts.length >= 2 ? Number.parseInt((parts[1] ?? "1").split(":")[0] ?? "1", 10) || 1 : 1;
	const eventPart = parts.length >= 2 ? (parts[1] ?? "").split(":")[1] : undefined;
	if (eventPart === "3") return null;
	const mods = decodeMods(modNum);

	if (final === "A") return { key: "ArrowUp", ...mods };
	if (final === "B") return { key: "ArrowDown", ...mods };
	if (final === "C") return { key: "ArrowRight", ...mods };
	if (final === "D") return { key: "ArrowLeft", ...mods };
	if (final === "H") return { key: "Home", ...mods };
	if (final === "F") return { key: "End", ...mods };
	if (final === "Z") return { key: "Tab", ...mods, shift: true };
	if (final === "~") {
		const n = Number.parseInt((parts[0] ?? "").split(":")[0] ?? "", 10);
		if (n === 1 || n === 7) return { key: "Home", ...mods };
		if (n === 3) return { key: "Delete", ...mods };
		if (n === 4 || n === 8) return { key: "End", ...mods };
	}
	return null;
}

export class TspSession {
	private readonly cb: TspSessionCallbacks;
	private readonly writeRaw: (s: string) => void;
	private readonly parser: TerminalStreamParser;
	private apcLimit = DEFAULT_APC_LIMIT;
	private credits = 2;
	private inFlight = 0;
	private seq = 0;
	private chunkSeq = 0;
	private pasteReadSeq = 0;
	private prevRegions: SurfaceRegions | null = null;
	/** Tern rejected a frame, so its tree no longer matches `prevRegions`: the next frame rebuilds every region. */
	private resync = false;
	/** A rebuild went out and has no ack yet; a second rejection stops instead of looping. */
	private rebuildInFlight = false;
	private pendingRegions: SurfaceRegions | null = null;
	private pendingFocus: string | null = null;
	private lastFocus: string | null = null;
	private lastTitle = "";
	private closed = false;
	private resumeToken = "";
	private escTimer: NodeJS.Timeout | undefined = undefined;
	private creditTimer: NodeJS.Timeout | undefined = undefined;
	private readonly sentBlobs = new Set<string>();
	private readonly sentBlobOrder: string[] = [];
	private readonly pendingBlobs = new Map<string, { bytes: Uint8Array; mime: string }>();
	private readonly pendingBlobQueries: string[][] = [];
	private readonly pendingPasteEvents = new Map<string, string[]>();
	private readonly activePasteReads = new Map<string, ActivePasteRead>();
	private readonly apcReassembly = new Map<string, string>();
	public cols: number;
	public rows: number;

	/** Sequence number of the last frame sent. */
	get lastSeq(): number {
		return this.seq;
	}

	constructor(cb: TspSessionCallbacks, writeRaw?: (s: string) => void) {
		this.cb = cb;
		this.writeRaw = writeRaw ?? ((s) => process.stdout.write(s));
		this.cols = process.stdout.columns || 120;
		this.rows = process.stdout.rows || 40;
		this.parser = new TerminalStreamParser({
			onApc: (body) => this.handleApc(body),
			onOsc: (body) => this.handleOsc(body),
			onCsi: (body) => {
				const ev = decodeCsiKey(body);
				if (ev) this.cb.onKey?.(ev);
			},
			onBracketPaste: (text) => {
				this.cb.onPaste?.({ text, mimes: ["text/plain"] });
			},
			onPlainChar: (ch) => {
				const code = ch.charCodeAt(0);
				if (code === 0x1b) {
					this.cb.onKey?.({ key: "Escape" });
				} else if (code === 0x0d || code === 0x0a) {
					this.cb.onKey?.({ key: "Enter" });
				} else if (code === 0x09) {
					this.cb.onKey?.({ key: "Tab" });
				} else if (code === 0x7f || code === 0x08) {
					this.cb.onKey?.({ key: "Backspace" });
				} else if (code === 0x03) {
					this.cb.onKey?.({ key: "c", ctrl: true });
				} else if (code === 0x04) {
					this.cb.onKey?.({ key: "d", ctrl: true });
				} else if (code === 0x01) {
					this.cb.onKey?.({ key: "a", ctrl: true });
				} else if (code === 0x05) {
					this.cb.onKey?.({ key: "e", ctrl: true });
				} else if (code === 0x15) {
					this.cb.onKey?.({ key: "u", ctrl: true });
				} else if (code >= 0x20) {
					this.cb.onKey?.({ key: ch, text: ch });
				}
			},
		});
	}

	start(opts: {
		app: string;
		ver: string;
		role: string;
		title: string;
		font?: "sans" | "mono";
		features?: string[];
		stylesheet?: string;
		/** Tern draws the surface in the chat style and treats its pane as an agent. */
		chat?: boolean;
		/** Authenticated OSC 7577 resume command so daemon restarts relaunch this program. */
		resumeArgv?: string[];
		resumeCwd?: string;
		resumeToken?: string;
	}): void {
		const features = opts.features ?? ["edit", "undo", "send"];
		this.resumeToken = opts.resumeToken ?? process.env.OSC7577_TOKEN ?? "";
		if (opts.resumeArgv && opts.resumeArgv.length > 0 && this.resumeToken) {
			const seq = formatOsc7577Resume(opts.resumeArgv, this.resumeToken, { cwd: opts.resumeCwd });
			if (seq) this.writeRaw(seq);
		}
		// 1. TSP hello query
		const hello = JSON.stringify({
			q: "hello",
			v: [1],
			app: opts.app,
			ver: opts.ver,
			features,
		});
		this.sendApc("q", "", hello);

		// 2. Enable Kitty keyboard protocol (disambiguate + text), OSC 5522 paste events, bracketed paste fallback
		this.writeRaw("\x1b[>9u\x1b[?5522h\x1b[?2004h");

		// 3. Open fullscreen TSP surface with plugin.ternbot.hub role so manifest styles apply
		const open = JSON.stringify({
			id: SURFACE_ID,
			mode: "screen",
			title: opts.title,
			role: opts.role,
			font: opts.font ?? "sans",
			closable: true,
			...(opts.chat ? { chat: true } : {}),
		});
		this.sendApc("o", "", open);

		if (opts.stylesheet && opts.stylesheet.trim().length > 0) {
			this.sendApc("s", "", JSON.stringify({ sf: SURFACE_ID, name: "main", css: opts.stylesheet }));
		}
		this.setTitle(opts.title);

		if (process.stdin.isTTY) {
			process.stdin.setRawMode(true);
		}
		process.stdin.setEncoding("utf8");
		process.stdin.resume();
		process.stdin.on("data", (chunk: string) => {
			clearTimeout(this.escTimer);
			this.escTimer = undefined;
			this.parser.feed(chunk);
			// If a bare ESC arrived at the end of a chunk, emit Escape after a brief grace window
			if (chunk.endsWith("\x1b")) {
				this.escTimer = setTimeout(() => {
					this.escTimer = undefined;
					this.parser.flushPendingEsc();
				}, 35);
			}
		});
		process.stdin.on("end", () => {
			this.close(false);
		});
		process.stdout.on("resize", () => {
			this.cols = process.stdout.columns || this.cols;
			this.rows = process.stdout.rows || this.rows;
			this.cb.onResize?.(this.cols, this.rows);
		});
	}

	setTitle(title: string): void {
		const clean = title.replace(/[\x00-\x1f\x7f]/g, "");
		if (clean === this.lastTitle) return;
		this.lastTitle = clean;
		this.writeRaw(`\x1b]2;${clean}\x1b\\`);
	}

	ensureBlob(bytes: Uint8Array, mime: string): string {
		const id = createHash("sha256").update(bytes).digest("hex");
		if (this.sentBlobs.has(id) || this.pendingBlobs.has(id)) return id;

		const blobDir = process.env.TERN_BLOB_DIR;
		if (blobDir) {
			try {
				if (!existsSync(blobDir)) {
					mkdirSync(blobDir, { recursive: true, mode: 0o700 });
				}
				const target = join(blobDir, id);
				if (!existsSync(target)) {
					const tmp = join(blobDir, `${id}.tmp${process.pid}`);
					writeFileSync(tmp, bytes);
					renameSync(tmp, target);
				}
				this.pendingBlobs.set(id, { bytes, mime });
				this.pendingBlobQueries.push([id]);
				this.sendApc("q", "", JSON.stringify({ q: "blobs", ids: [id] }));
				return id;
			} catch {
				this.pendingBlobs.delete(id);
				// Fall back to inline APC blob transport
			}
		}

		this.sendApc("b", `mime=${mime}`, Buffer.from(bytes).toString("base64"));
		this.rememberBlob(id);
		return id;
	}

	private logTspError(ev: Record<string, unknown>): void {
		try {
			const dir = join(process.env.TERNBOT_DIR || join(homedir(), ".omp", "agent", "ternbot"), "runtime");
			if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
			const line = JSON.stringify({
				ts: new Date().toISOString(),
				s: ev.s,
				op: ev.op,
				sheet: ev.sheet,
				msg: ev.msg,
			});
			appendFileSync(join(dir, "hub-tsp.log"), `${line}\n`, { mode: 0o600 });
		} catch {
			// Best-effort diagnostic logging only
		}
	}

	private rememberBlob(id: string): void {
		this.sentBlobs.add(id);
		this.sentBlobOrder.push(id);
		while (this.sentBlobOrder.length > MAX_SENT_BLOBS) {
			const oldest = this.sentBlobOrder.shift();
			if (oldest) this.sentBlobs.delete(oldest);
		}
	}

	/** Sends every region again, so Tern's tree matches ours after a rejected frame. */
	rebuild(): void {
		if (this.closed) return;
		this.resync = true;
		this.rebuildInFlight = true;
		this.pendingRegions ??= this.prevRegions;
		this.flushFrame();
	}

	render(regions: SurfaceRegions, focusId?: string | null): void {
		if (this.closed) return;
		this.pendingRegions = regions;
		if (focusId !== undefined) {
			this.pendingFocus = focusId;
		}
		this.flushFrame();
	}

	private flushFrame(): void {
		if (this.closed || !this.pendingRegions) return;
		if (this.inFlight >= this.credits) {
			if (!this.creditTimer) {
				this.creditTimer = setTimeout(() => {
					this.creditTimer = undefined;
					this.inFlight = 0;
					this.flushFrame();
				}, 250);
			}
			return;
		}
		const next = this.pendingRegions;
		this.pendingRegions = null;
		let ops: TspFrameOp[];
		if (this.resync) {
			this.resync = false;
			this.lastFocus = null;
			const old = this.prevRegions;
			ops = old ? [old.main, old.dock, old.layer].filter((r) => r !== undefined).map((r): TspFrameOp => ["del", r!.id]) : [];
			ops.push(...reconcileRegions(null, next, SURFACE_ID));
		} else {
			ops = reconcileRegions(this.prevRegions, next, SURFACE_ID);
		}
		if (this.pendingFocus && this.pendingFocus !== this.lastFocus) {
			ops.push(["focus", this.pendingFocus]);
			this.lastFocus = this.pendingFocus;
		}
		this.prevRegions = next;
		if (ops.length === 0) return;

		this.seq += 1;
		this.inFlight += 1;
		// A lone surrogate serializes as `\udXXX`, which Tern rejects and so drops the whole frame.
		const payload = JSON.stringify({ sf: SURFACE_ID, s: this.seq, ops }, (_k, v) =>
			typeof v === "string" ? v.toWellFormed() : v,
		);
		this.sendApc("f", "", payload);
	}

	private sendApc(verb: string, params: string, body: string): void {
		if (this.closed) return;
		this.chunkSeq += 1;
		const chunks = formatApcChunks(verb, params, body, `${verb}${this.chunkSeq}`, this.apcLimit);
		for (const chunk of chunks) {
			this.writeRaw(chunk);
		}
	}

	private handleApc(raw: string): void {
		if (!raw.startsWith("tsp;")) return;
		const rest = raw.slice(4);
		const verbEnd = rest.indexOf(";");
		if (verbEnd <= 0) return;
		const verb = rest.slice(0, verbEnd);
		let body = rest.slice(verbEnd + 1);

		// Parse optional header params (`c=<id>;m=1;...`) before JSON payload
		let chunkId: string | null = null;
		let more = false;
		while (true) {
			const match = /^([A-Za-z0-9_-]+)=([^;]*);/.exec(body);
			if (!match) break;
			if (match[1] === "c") chunkId = match[2] ?? null;
			if (match[1] === "m") more = match[2] === "1";
			body = body.slice(match[0].length);
		}
		if (chunkId) {
			const prev = this.apcReassembly.get(chunkId) ?? "";
			const joined = prev + body;
			if (more) {
				this.apcReassembly.set(chunkId, joined);
				return;
			}
			this.apcReassembly.delete(chunkId);
			body = joined;
		}

		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(body) as Record<string, unknown>;
		} catch {
			return;
		}

		if (verb === "r") {
			if (parsed.r === "blobs") {
				const have = new Set(
					Array.isArray(parsed.have) ? parsed.have.filter((v): v is string => typeof v === "string") : [],
				);
				const queried = this.pendingBlobQueries.shift() ?? [];
				for (const id of queried) {
					const pending = this.pendingBlobs.get(id);
					this.pendingBlobs.delete(id);
					if (have.has(id)) {
						this.rememberBlob(id);
					} else if (pending) {
						this.sendApc("b", `mime=${pending.mime}`, Buffer.from(pending.bytes).toString("base64"));
						this.rememberBlob(id);
					}
				}
				return;
			}
			const reply = parsed as TspHelloReply;
			if (typeof reply.apc === "number" && reply.apc >= 4096) {
				this.apcLimit = reply.apc;
			}
			if (typeof reply.credits === "number" && reply.credits >= 1) {
				this.credits = reply.credits;
			}
			this.cb.onHello?.(reply);
			return;
		}

		if (verb === "e") {
			const evName = parsed.ev;
			if (evName === "error") {
				this.logTspError(parsed);
				// A rejected frame left Tern's tree behind ours; later diffs would target
				// nodes Tern never got (Send, editor) and the Hub would look alive but ignore taps.
				if (parsed.op === "f" || (typeof parsed.msg === "string" && parsed.msg.includes(" f body"))) {
					this.inFlight = Math.max(0, this.inFlight - 1);
					if (this.rebuildInFlight) {
						this.rebuildInFlight = false;
						this.cb.onSyncLost?.(typeof parsed.msg === "string" ? parsed.msg : "frame rejected");
					} else {
						this.rebuild();
					}
				}
			}
			if (evName === "ack") {
				this.inFlight = Math.max(0, this.inFlight - 1);
				this.rebuildInFlight = false;
				this.cb.onAck?.(typeof parsed.s === "number" ? parsed.s : this.seq, Date.now());
				clearTimeout(this.creditTimer);
				this.creditTimer = undefined;
				this.flushFrame();
				return;
			}
			if (evName === "resize") {
				const cols = Number(parsed.cols);
				const rows = Number(parsed.rows);
				if (Number.isFinite(cols) && cols > 0) this.cols = cols;
				if (Number.isFinite(rows) && rows > 0) this.rows = rows;
				this.cb.onResize?.(this.cols, this.rows);
				return;
			}
			if (evName === "focus" && typeof parsed.id === "string") {
				this.lastFocus = parsed.id;
			}
			if (evName === "gone") {
				const ids = Array.isArray(parsed.ids) ? parsed.ids : [];
				if (ids.includes(SURFACE_ID)) {
					// `gone` signals terminal/surface loss; keep OSC 7577 so Tern resumes the Hub.
					this.close(false);
					return;
				}
			}
			this.cb.onEvent?.(parsed);
		}
	}

	private handleOsc(raw: string): void {
		const pkt = parseOsc5522Packet(raw);
		if (!pkt || pkt.meta.type !== "read") return;
		const { status, id, mime, pw } = pkt.meta;

		// Case 1: Unsolicited mode-5522 paste event (`id` empty, `pw` carries one-time password)
		if (!id && pw) {
			if (status === "OK") {
				this.pendingPasteEvents.set(pw, []);
				return;
			}
			if (status === "DATA" && mime === ".") {
				const list = pkt.payload ? decodeB64Utf8(pkt.payload).trim().split(/\s+/).filter(Boolean) : [];
				const prev = this.pendingPasteEvents.get(pw) ?? [];
				this.pendingPasteEvents.set(pw, [...prev, ...list]);
				return;
			}
			if (status === "DONE") {
				const offered = this.pendingPasteEvents.get(pw) ?? [];
				this.pendingPasteEvents.delete(pw);
				const wanted = selectPasteReadMimes(offered);
				if (wanted.length === 0) return;
				this.pasteReadSeq += 1;
				const readId = `p${this.pasteReadSeq}`;
				this.activePasteReads.set(readId, {
					id: readId,
					chunksByMime: new Map(),
					offeredMimes: offered,
				});
				this.writeRaw(formatOsc5522Read(readId, pw, wanted));
				return;
			}
			return;
		}

		// Case 2: Response to our OSC 5522 paste read (`id` matches an active read)
		if (id && this.activePasteReads.has(id)) {
			const active = this.activePasteReads.get(id)!;
			if (status === "DATA" && mime) {
				const list = active.chunksByMime.get(mime) ?? [];
				if (pkt.payload) list.push(pkt.payload);
				active.chunksByMime.set(mime, list);
				return;
			}
			if (status === "DONE") {
				this.activePasteReads.delete(id);
				const decoded = new Map<string, Buffer>();
				for (const [m, chunks] of active.chunksByMime.entries()) {
					const bufs = chunks.map((c) => decodeB64(c));
					decoded.set(m, Buffer.concat(bufs));
				}
				const textBuf = decoded.get("text/plain;charset=utf-8") ?? decoded.get("text/plain");
				const uriBuf = decoded.get("text/uri-list");
				let image: { mime: string; bytes: Buffer } | undefined;
				for (const imgMime of PREFERRED_IMAGE_MIMES) {
					const b = decoded.get(imgMime);
					if (b && b.length > 0) {
						image = { mime: imgMime, bytes: b };
						break;
					}
				}
				this.cb.onPaste?.({
					text: textBuf ? textBuf.toString("utf8") : undefined,
					uriList: uriBuf ? uriBuf.toString("utf8") : undefined,
					image,
					mimes: active.offeredMimes,
				});
				return;
			}
			if (status !== "OK") {
				this.activePasteReads.delete(id);
			}
		}
	}

	close(clearResume = false): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.escTimer);
		clearTimeout(this.creditTimer);
		this.escTimer = undefined;
		this.creditTimer = undefined;
		try {
			const clearSeq = clearResume && this.resumeToken ? formatOsc7577Clear(this.resumeToken) : null;
			this.writeRaw(
				`${clearSeq ?? ""}\x1b_tsp;x;${JSON.stringify({ id: SURFACE_ID, keep: false })}\x1b\\\x1b[?5522l\x1b[?2004l\x1b[<u`,
			);
			if (process.stdin.isTTY) {
				process.stdin.setRawMode(false);
			}
		} catch {
			// Ignore stream teardown errors
		}
		this.cb.onClose?.();
	}
}
