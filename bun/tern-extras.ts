// What the Hub needs beyond @stencil-hq/tern 1.0.3: OSC 7577 resume, OSC 5522 paste reads,
// TERN_BLOB_DIR blob drops, UTF-16 draft helpers, row count, and a redraw after a rejected frame.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { type Session, type Surface, ViewError, type ViewInput } from "@stencil-hq/tern";

// ── OSC 7577: Tern relaunches the Hub after a daemon restart ─────────────

const OSC7577_MAX_BYTES = 8192;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function signOsc7577(body: string, token: string): string {
	const mac = createHash("sha256").update(`${body}:${token}`).digest("hex");
	return `\x1b]7577;${body}:mac=${mac}\x1b\\`;
}

/** The signed resume report: Tern runs `argv` again in this pane after a restart. */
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

/** The signed clear record, for a quit the user asked for. */
export function formatOsc7577Clear(token: string, opts?: { pid?: number; time?: number }): string | null {
	if (!token) return null;
	const pid = opts?.pid ?? process.pid;
	const time = opts?.time ?? Math.floor(Date.now() / 1000);
	if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(time) || time <= 0) return null;
	return signOsc7577(`pid=${pid}:time=${time}:clear=1`, token);
}

// ── UTF-16 draft editing ──────────────────────────────────────────────────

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

// ── OSC 5522: paste events, read requests and decoding ───────────────────

export interface PastePayload {
	text?: string;
	uriList?: string;
	image?: { mime: string; bytes: Buffer };
	mimes: string[];
}

const PREFERRED_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
const TEXT_MIMES = ["text/uri-list", "text/plain", "text/plain;charset=utf-8"] as const;

const b64 = (input: string | Uint8Array): string => Buffer.from(input).toString("base64");

function formatOsc5522Read(id: string, password: string, mimes: string[], appName = "TernBot Hub"): string {
	return `\x1b]5522;type=read:id=${id}:pw=${b64(password)}:name=${b64(appName)};${b64(mimes.join(" "))}\x1b\\`;
}

interface Osc5522Meta {
	type: string;
	status: string;
	id: string;
	mime: string;
	pw: string;
}

/** Parses a packet as the SDK hands it over: the bytes after `5522;`. */
function parseOsc5522Packet(raw: string): { meta: Osc5522Meta; payload: string } | null {
	const semi = raw.indexOf(";");
	const metaStr = semi === -1 ? raw : raw.slice(0, semi);
	const payload = semi === -1 ? "" : raw.slice(semi + 1);
	const meta: Osc5522Meta = { type: "", status: "", id: "", mime: "", pw: "" };
	for (const entry of metaStr.split(":")) {
		const eq = entry.indexOf("=");
		if (eq <= 0) continue;
		const k = entry.slice(0, eq);
		const v = entry.slice(eq + 1);
		if (k === "mime" || k === "pw") meta[k] = Buffer.from(v, "base64").toString("utf8");
		else if (k === "type" || k === "status" || k === "id") meta[k] = v;
	}
	return meta.type ? { meta, payload } : null;
}

function selectPasteReadMimes(offered: string[]): string[] {
	const offeredSet = new Set(offered.map((m) => m.trim()).filter(Boolean));
	const wanted: string[] = TEXT_MIMES.filter((m) => offeredSet.has(m));
	const image = PREFERRED_IMAGE_MIMES.find((m) => offeredSet.has(m));
	if (image) wanted.push(image);
	return wanted;
}

/**
 * Turns OSC 5522 packets into pastes: a paste event (no `id`) lists its MIME types, then
 * `feed` returns the read request to write; the read's data packets end in one payload.
 */
export class PasteReader {
	private seq = 0;
	private readonly offers = new Map<string, string[]>();
	private readonly reads = new Map<string, { chunks: Map<string, string[]>; offered: string[] }>();

	feed(bytes: Uint8Array): { write?: string; paste?: PastePayload } {
		const pkt = parseOsc5522Packet(Buffer.from(bytes).toString("utf8"));
		if (!pkt || pkt.meta.type !== "read") return {};
		const { status, id, mime, pw } = pkt.meta;
		if (!id && pw) {
			if (status === "OK") this.offers.set(pw, []);
			else if (status === "DATA" && mime === ".") {
				const list = pkt.payload ? Buffer.from(pkt.payload, "base64").toString("utf8").trim().split(/\s+/) : [];
				this.offers.get(pw)?.push(...list.filter(Boolean));
			} else if (status === "DONE") {
				const offered = this.offers.get(pw) ?? [];
				this.offers.delete(pw);
				const wanted = selectPasteReadMimes(offered);
				if (wanted.length === 0) return {};
				this.seq += 1;
				const readId = `p${this.seq}`;
				this.reads.set(readId, { chunks: new Map(), offered });
				return { write: formatOsc5522Read(readId, pw, wanted) };
			}
			return {};
		}
		const read = id ? this.reads.get(id) : undefined;
		if (!read) return {};
		if (status === "DATA" && mime) {
			const list = read.chunks.get(mime) ?? [];
			if (pkt.payload) list.push(pkt.payload);
			read.chunks.set(mime, list);
			return {};
		}
		if (status !== "DONE") {
			if (status !== "OK") this.reads.delete(id);
			return {};
		}
		this.reads.delete(id);
		const got = (m: string): Buffer | undefined => {
			const chunks = read.chunks.get(m);
			return chunks ? Buffer.concat(chunks.map((c) => Buffer.from(c, "base64"))) : undefined;
		};
		const text = got("text/plain;charset=utf-8") ?? got("text/plain");
		const uri = got("text/uri-list");
		let image: PastePayload["image"];
		for (const m of PREFERRED_IMAGE_MIMES) {
			const bytes = got(m);
			if (bytes && bytes.length > 0) {
				image = { mime: m, bytes };
				break;
			}
		}
		return {
			paste: { text: text?.toString("utf8"), uriList: uri?.toString("utf8"), image, mimes: read.offered },
		};
	}
}

// ── The Hub's screen surface ─────────────────────────────────────────────

/** Rows of the pane; Tern's `resize` event carries columns only. */
export function paneRows(): number {
	return process.stdout.rows || 40;
}

function logTspError(ev: Record<string, unknown>): void {
	logLine({ s: ev.s, op: ev.op, sheet: ev.sheet, msg: ev.msg });
}

function logLine(fields: Record<string, unknown>): void {
	try {
		const dir = join(process.env.TERNBOT_DIR || join(homedir(), ".omp", "agent", "ternbot"), "runtime");
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
		const line = JSON.stringify({ ts: new Date().toISOString(), ...fields });
		appendFileSync(join(dir, "hub-tsp.log"), `${line}\n`, { mode: 0o600 });
	} catch {
		// Diagnostics only.
	}
}

export interface ScreenOptions {
	title: string;
	role: string;
	font: "sans" | "mono";
	stylesheet: string;
	/** Raw writes beside the session (OSC 2, 5522 mode, 7577); stdout by default. */
	write?: (s: string) => void;
	/** Tern rejected the redraw too; the dock offers Reload. */
	onSyncLost?: () => void;
}

/**
 * One fullscreen surface on an SDK session. Adds what the SDK leaves out: a redraw
 * in a fresh surface after Tern rejects a frame (the SDK keeps diffing against a tree
 * Tern never got), focus sent only when it changes, the OSC 2 title, and blob drops.
 */
export class HubScreen {
	surface: Surface;
	private view: ViewInput = {};
	private focusSent: string | null | undefined = undefined;
	private wanted: string | null = null;
	private title = "";
	/**
	 * The frame of the latest rebuild's redraw, until Tern acks it (0: none in flight). A
	 * rejection of that frame or an earlier one is the redraw itself failing: report it
	 * instead of rebuilding again.
	 */
	private redrawSeq = 0;
	/** Blob ids sent, oldest first; capped like the Hub's own blob cache. */
	private readonly sentBlobs = new Set<string>();
	readonly write: (s: string) => void;

	constructor(
		readonly session: Session,
		private readonly opts: ScreenOptions,
	) {
		this.write = opts.write ?? ((s) => void process.stdout.write(s));
		this.write("\x1b[?5522h");
		this.surface = this.open();
	}

	private open(): Surface {
		const sf = this.session.open({
			mode: "screen",
			title: this.opts.title,
			role: this.opts.role,
			font: this.opts.font,
			closable: true,
		});
		if (this.opts.stylesheet.trim()) sf.stylesheet("main", this.opts.stylesheet);
		// The SDK keeps acks to itself. Once Tern acks the redraw, it holds our tree again,
		// so a later rejection (often without `s`: Tern could not parse the body) rebuilds.
		const acknowledge = sf.acknowledge.bind(sf);
		sf.acknowledge = (s: number) => {
			if (this.redrawSeq && sf === this.surface && s >= this.redrawSeq) this.redrawSeq = 0;
			acknowledge(s);
		};
		return sf;
	}

	setTitle(title: string): void {
		const clean = title.replace(/[\x00-\x1f\x7f]/g, "");
		if (clean === this.title) return;
		this.title = clean;
		this.write(`\x1b]2;${clean}\x1b\\`);
	}

	render(view: ViewInput, focus: string | null): void {
		this.view = view;
		this.wanted = focus;
		try {
			this.surface.render(view);
		} catch (err) {
			// Two siblings with one id: keep the last good screen rather than crash the Hub.
			if (!(err instanceof ViewError)) throw err;
			logLine({ view: err.message });
			return;
		}
		// A null focus ends typing (a touch keyboard goes down), so only real targets go out.
		if (focus && focus !== this.focusSent) {
			this.focusSent = focus;
			this.surface.focus(focus);
		}
	}

	/** Draws everything again in a new surface, so Tern's tree matches ours. */
	rebuild(): void {
		if (this.session.closed) return;
		void this.surface.close({ keep: false });
		this.surface = this.open();
		this.surface.render(this.view);
		// Before the focus frame: Tern rejects the redraw's own frame, not the focus after it.
		this.redrawSeq = this.surface.seq;
		this.focusSent = this.wanted;
		if (this.wanted) this.surface.focus(this.wanted);
	}

	/**
	 * Takes an event the SDK passed on. Returns false when the Hub has nothing more to do
	 * with it (an error, or another surface's event); `gone` for this surface calls `onGone`.
	 */
	take(ev: Record<string, unknown>, onGone: () => void): boolean {
		if (ev.ev === "gone") {
			if (Array.isArray(ev.ids) && ev.ids.includes(this.surface.id)) onGone();
			return false;
		}
		if (ev.sf !== undefined && ev.sf !== this.surface.id) return false;
		if (ev.ev === "focus") {
			this.focusSent = typeof ev.id === "string" ? ev.id : null;
			return true;
		}
		if (ev.ev !== "error") return true;
		logTspError(ev);
		// Only a whole rejected frame leaves Tern's tree behind ours; a bad op is logged.
		if (!(typeof ev.msg === "string" && ev.msg.includes(" f body"))) return false;
		if (this.redrawSeq && (typeof ev.s !== "number" || ev.s <= this.redrawSeq)) this.opts.onSyncLost?.();
		else this.rebuild();
		return false;
	}

	/** An image id for `image` nodes: dropped into TERN_BLOB_DIR when Tern has one, else sent inline. */
	blob(bytes: Uint8Array, mime: string): string {
		const id = createHash("sha256").update(bytes).digest("hex");
		if (this.sentBlobs.has(id)) return id;
		this.sentBlobs.add(id);
		if (this.sentBlobs.size > 128) this.sentBlobs.delete(this.sentBlobs.values().next().value!);
		void this.deliverBlob(id, bytes, mime);
		return id;
	}

	private async deliverBlob(id: string, bytes: Uint8Array, mime: string): Promise<void> {
		const dir = process.env.TERN_BLOB_DIR;
		if (dir) {
			try {
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				const target = join(dir, id);
				if (!existsSync(target)) {
					const tmp = join(dir, `${id}.tmp${process.pid}`);
					writeFileSync(tmp, bytes);
					renameSync(tmp, target);
				}
				if ((await this.session.blobs([id])).includes(id)) return;
			} catch {
				// Inline below.
			}
		}
		this.session.blob(bytes, mime);
	}

	async close(clearResume: string | null): Promise<void> {
		this.write(`${clearResume ?? ""}\x1b[?5522l`);
		await this.surface.close({ keep: false });
		await this.session.close();
	}
}
