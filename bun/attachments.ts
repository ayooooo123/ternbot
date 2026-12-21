import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { TERNBOT_DIR } from "./registry.ts";
import type { TernBotAttachment, TernBotLibraryItem } from "./types.ts";

export const ATTACHMENTS_DIR = join(TERNBOT_DIR, "attachments");
export const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 12;
const ATTACHMENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export type SupportedImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export interface OmpTextBlock {
	type: "text";
	text: string;
}

export interface OmpImageBlock {
	type: "image";
	data: string;
	mimeType: string;
}

export type OmpUserContentBlock = OmpTextBlock | OmpImageBlock;

export interface RecentAttachableItem extends TernBotAttachment {
	source: "library" | "clipboard" | "tern" | "workspace";
	label?: string;
}

const MIME_BY_EXT: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".bmp": "image/bmp",
	".ico": "image/x-icon",
	".heic": "image/heic",
	".heif": "image/heif",
	".avif": "image/avif",
	".pdf": "application/pdf",
	".txt": "text/plain",
	".log": "text/plain",
	".md": "text/markdown",
	".markdown": "text/markdown",
	".json": "application/json",
	".jsonl": "application/x-ndjson",
	".csv": "text/csv",
	".tsv": "text/tab-separated-values",
	".xml": "application/xml",
	".yaml": "application/yaml",
	".yml": "application/yaml",
	".toml": "application/toml",
	".html": "text/html",
	".htm": "text/html",
	".css": "text/css",
	".js": "text/javascript",
	".mjs": "text/javascript",
	".cjs": "text/javascript",
	".ts": "text/typescript",
	".tsx": "text/typescript",
	".jsx": "text/javascript",
	".py": "text/x-python",
	".rs": "text/x-rust",
	".go": "text/x-go",
	".sh": "text/x-shellscript",
	".zsh": "text/x-shellscript",
	".bash": "text/x-shellscript",
	".luau": "text/x-lua",
	".lua": "text/x-lua",
	".sql": "application/sql",
	".swift": "text/x-swift",
	".kt": "text/x-kotlin",
	".java": "text/x-java-source",
	".c": "text/x-c",
	".h": "text/x-c",
	".cpp": "text/x-c++",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".m4a": "audio/mp4",
	".ogg": "audio/ogg",
	".flac": "audio/flac",
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
	".mkv": "video/x-matroska",
	".zip": "application/zip",
	".tar": "application/x-tar",
	".gz": "application/gzip",
	".7z": "application/x-7z-compressed",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const EXT_BY_IMAGE_MIME: Record<SupportedImageMime, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
};

export function detectImageMimeFromBytes(buf: Uint8Array): SupportedImageMime | null {
	if (buf.length >= 8 &&
		buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
		buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
		return "image/png";
	}
	if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
		return "image/jpeg";
	}
	if (buf.length >= 6 &&
		buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 &&
		(buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) {
		return "image/gif";
	}
	if (buf.length >= 12 &&
		buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
		buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
		return "image/webp";
	}
	return null;
}

export function guessMimeFromName(name: string): string {
	const ext = extname(name).toLowerCase();
	return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function formatByteSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
	if (bytes < 1000) return `${bytes} B`;
	if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} KB`;
	if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
	return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

export function expandUserPath(rawPath: string, baseCwd?: string): string {
	let p = rawPath.trim();
	if (!p) throw new Error("Attachment path is empty");
	if (p.startsWith("file://")) {
		try {
			const url = new URL(p);
			if (url.hostname && url.hostname !== "localhost") {
				throw new Error(`Unsupported remote file URL: ${rawPath}`);
			}
			p = decodeURIComponent(url.pathname);
		} catch (err) {
			if (err instanceof Error && err.message.startsWith("Unsupported remote")) throw err;
			throw new Error(`Invalid file URL: ${rawPath}`);
		}
	}
	if (p === "~") {
		p = homedir();
	} else if (p.startsWith("~/")) {
		p = join(homedir(), p.slice(2));
	}
	if (!isAbsolute(p)) {
		p = resolve(baseCwd || process.cwd(), p);
	}
	return p;
}

function readHeaderBytes(filePath: string, length = 32): Uint8Array {
	const fd = openSync(filePath, constants.O_RDONLY);
	try {
		const buf = new Uint8Array(length);
		const n = readSync(fd, buf, 0, length, 0);
		return buf.subarray(0, n);
	} finally {
		closeSync(fd);
	}
}

export function inspectAttachmentPath(rawPath: string, baseCwd?: string): TernBotAttachment {
	const expanded = expandUserPath(rawPath, baseCwd);
	if (!existsSync(expanded)) {
		throw new Error(`File not found: ${rawPath}`);
	}
	let realPath: string;
	try {
		realPath = realpathSync(expanded);
	} catch {
		throw new Error(`Cannot resolve file: ${rawPath}`);
	}
	let stat;
	try {
		stat = statSync(realPath);
	} catch {
		throw new Error(`Cannot stat file: ${rawPath}`);
	}
	if (stat.isDirectory()) {
		throw new Error(`Cannot attach a folder: ${basename(realPath)}`);
	}
	if (!stat.isFile()) {
		throw new Error(`Not a regular file: ${basename(realPath)}`);
	}
	try {
		accessSync(realPath, constants.R_OK);
	} catch {
		throw new Error(`File is not readable: ${basename(realPath)}`);
	}

	const name = basename(realPath);
	const header = stat.size > 0 ? readHeaderBytes(realPath, 32) : new Uint8Array(0);
	const sniffedImage = detectImageMimeFromBytes(header);
	const isInlineImage = sniffedImage !== null && stat.size > 0 && stat.size <= MAX_INLINE_IMAGE_BYTES;
	return {
		path: realPath,
		name,
		mimeType: sniffedImage ?? guessMimeFromName(name),
		size: stat.size,
		kind: isInlineImage ? "image" : "file",
	};
}

export function resolveAttachments(rawPaths: string[], baseCwd?: string): TernBotAttachment[] {
	const seen = new Set<string>();
	const out: TernBotAttachment[] = [];
	for (const raw of rawPaths) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const att = inspectAttachmentPath(trimmed, baseCwd);
		if (seen.has(att.path)) continue;
		seen.add(att.path);
		out.push(att);
		if (out.length > MAX_ATTACHMENTS_PER_MESSAGE) {
			throw new Error(`At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message`);
		}
	}
	return out;
}

export function ensureAttachmentsDir(): void {
	if (!existsSync(ATTACHMENTS_DIR)) {
		mkdirSync(ATTACHMENTS_DIR, { recursive: true, mode: 0o700 });
	}
}

export function pruneOldAttachments(dir = ATTACHMENTS_DIR, nowMs = Date.now()): void {
	if (!existsSync(dir)) return;
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return;
	}
	for (const entry of entries) {
		const full = join(dir, entry);
		try {
			const st = statSync(full);
			if (st.isFile() && nowMs - st.mtimeMs > ATTACHMENT_RETENTION_MS) {
				rmSync(full, { force: true });
			}
		} catch {
			// ignore transient files
		}
	}
}

export function saveAttachmentBuffer(
	bytes: Uint8Array,
	mimeType?: string,
	preferredName?: string,
	dir = ATTACHMENTS_DIR,
): TernBotAttachment {
	if (bytes.length === 0) {
		throw new Error("Attachment data is empty");
	}
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	}
	pruneOldAttachments(dir);

	const sniffed = detectImageMimeFromBytes(bytes);
	const resolvedMime = sniffed ?? mimeType ?? "application/octet-stream";
	const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
	const ext = sniffed
		? EXT_BY_IMAGE_MIME[sniffed]
		: preferredName && extname(preferredName)
			? extname(preferredName).toLowerCase()
			: resolvedMime === "image/png"
				? ".png"
				: ".bin";
	const safeStem = preferredName
		? basename(preferredName, extname(preferredName)).replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 32)
		: "paste";
	const filename = `${safeStem || "paste"}-${hash}${ext}`;
	const dest = join(dir, filename);
	if (!existsSync(dest)) {
		const tmp = `${dest}.${process.pid}.tmp`;
		writeFileSync(tmp, bytes, { mode: 0o600 });
		renameSync(tmp, dest);
	}
	return inspectAttachmentPath(dest);
}

export function saveInlineImages(
	images: Array<{ type?: string; data?: string; mimeType?: string }>,
	dir = ATTACHMENTS_DIR,
): TernBotAttachment[] {
	const out: TernBotAttachment[] = [];
	for (let i = 0; i < images.length; i++) {
		const img = images[i];
		if (!img || typeof img.data !== "string" || img.data.length === 0) continue;
		const buf = Buffer.from(img.data, "base64");
		if (buf.length === 0) continue;
		out.push(saveAttachmentBuffer(buf, img.mimeType, `image-${i + 1}`, dir));
	}
	return out;
}

export function formatAttachmentManifest(attachments: TernBotAttachment[]): string {
	const lines = ["<attachments>"];
	for (const att of attachments) {
		lines.push(`- ${att.name} (${att.mimeType}, ${formatByteSize(att.size)}, ${att.kind}): ${att.path}`);
	}
	lines.push("</attachments>");
	return lines.join("\n");
}

export function buildPromptText(
	from: string | null,
	text: string,
	attachments?: TernBotAttachment[],
): string {
	const trimmed = text.trim();
	const list = attachments && attachments.length > 0 ? attachments : [];
	const prefix = from ? `[from @${from}] ` : "";
	if (list.length === 0) {
		return `${prefix}${trimmed}`;
	}
	const manifest = formatAttachmentManifest(list);
	if (!trimmed) {
		const noun = list.length === 1 ? "file" : "files";
		return `${prefix}Attached ${list.length} ${noun}:\n${manifest}`;
	}
	return `${prefix}${trimmed}\n\n${manifest}`;
}

export function buildOmpUserMessageContent(
	from: string,
	text: string,
	attachments?: TernBotAttachment[],
): string | OmpUserContentBlock[] {
	const list = attachments && attachments.length > 0 ? attachments : [];
	if (list.length === 0) {
		return buildPromptText(from, text);
	}
	const verified: TernBotAttachment[] = [];
	const imageBlocks: OmpImageBlock[] = [];
	for (const item of list) {
		const fresh = inspectAttachmentPath(item.path);
		verified.push(fresh);
		if (fresh.kind === "image") {
			const bytes = readFileSync(fresh.path);
			if (bytes.length > MAX_INLINE_IMAGE_BYTES) {
				throw new Error(`Image exceeds 20 MB limit: ${fresh.name}`);
			}
			imageBlocks.push({
				type: "image",
				data: bytes.toString("base64"),
				mimeType: fresh.mimeType,
			});
		}
	}
	return [
		{ type: "text", text: buildPromptText(from, text, verified) },
		...imageBlocks,
	];
}

export function captureClipboardAttachments(pasteboardName?: string): TernBotAttachment[] {
	if (process.platform !== "darwin") {
		throw new Error("Clipboard capture is only supported on macOS");
	}
	ensureAttachmentsDir();
	const script = `
function run(argv) {
	ObjC.import("AppKit");
	ObjC.import("Foundation");
	function hasObj(x) {
		return Boolean(x && !(typeof x.isNil === "function" && x.isNil()));
	}
	function hasData(x) {
		return hasObj(x) && Number(x.length) > 0;
	}
	const pbName = argv && argv.length > 0 ? String(argv[0]) : "";
	const pb = pbName ? $.NSPasteboard.pasteboardWithName($(pbName)) : $.NSPasteboard.generalPasteboard;
	const classes = $.NSArray.arrayWithObject($.NSURL);
	const opts = $.NSDictionary.dictionaryWithObjectForKey(
		$.NSNumber.numberWithBool(true),
		$.NSPasteboardURLReadingFileURLsOnlyKey
	);
	const urls = pb.readObjectsForClassesOptions(classes, opts);
	const paths = [];
	if (hasObj(urls) && urls.count > 0) {
		for (let i = 0; i < urls.count; i++) {
			const u = urls.objectAtIndex(i);
			if (hasObj(u)) {
				const p = ObjC.unwrap(u.path);
				if (p) paths.push(p);
			}
		}
	}
	if (paths.length > 0) {
		return JSON.stringify({ kind: "files", paths });
	}
	let data = pb.dataForType($("public.png"));
	let mime = "image/png";
	if (!hasData(data)) {
		data = pb.dataForType($("public.jpeg"));
		mime = "image/jpeg";
	}
	if (!hasData(data)) {
		data = pb.dataForType($("com.compuserve.gif"));
		mime = "image/gif";
	}
	if (!hasData(data)) {
		data = pb.dataForType($("org.webmproject.webp"));
		mime = "image/webp";
	}
	if (!hasData(data)) {
		const tiff = pb.dataForType($("public.tiff"));
		if (hasData(tiff)) {
			const rep = $.NSBitmapImageRep.imageRepWithData(tiff);
			if (hasObj(rep)) {
				const pngType = ($.NSBitmapImageFileTypePNG !== undefined) ? $.NSBitmapImageFileTypePNG : 4;
				data = rep.representationUsingTypeProperties(pngType, $.NSDictionary.dictionary);
				mime = "image/png";
			}
		}
	}
	if (hasData(data)) {
		const b64 = ObjC.unwrap(data.base64EncodedStringWithOptions(0));
		return JSON.stringify({ kind: "image", mime, base64: b64 });
	}
	return JSON.stringify({ kind: "none" });
}
`;
	const osascriptArgs = ["-l", "JavaScript", "-e", script];
	if (pasteboardName) {
		osascriptArgs.push("--", pasteboardName);
	}
	const raw = execFileSync("/usr/bin/osascript", osascriptArgs, {
		encoding: "utf8",
		timeout: 6000,
		maxBuffer: 40 * 1024 * 1024,
	}).trim();
	const parsed = JSON.parse(raw) as
		| { kind: "files"; paths: string[] }
		| { kind: "image"; mime: string; base64: string }
		| { kind: "none" };
	if (parsed.kind === "files") {
		return resolveAttachments(parsed.paths);
	}
	if (parsed.kind === "image") {
		const bytes = Buffer.from(parsed.base64, "base64");
		return [saveAttachmentBuffer(bytes, parsed.mime, "clipboard")];
	}
	return [];
}

export function pickHostFiles(cwd?: string): { cancelled: boolean; attachments: TernBotAttachment[] } {
	if (process.platform !== "darwin") {
		throw new Error("Native file picker is only supported on macOS");
	}
	const defaultDir = cwd && existsSync(cwd) ? cwd : homedir();
	const script = `
on run argv
	set startDir to POSIX file (item 1 of argv)
	try
		set picked to choose file with prompt "Attach files to TernBot message" default location startDir with multiple selections allowed
	on error number -128
		return ""
	end try
	set outLines to {}
	if class of picked is list then
		repeat with f in picked
			set end of outLines to POSIX path of f
		end repeat
	else
		set end of outLines to POSIX path of picked
	end if
	set AppleScript's text item delimiters to linefeed
	return outLines as text
end run
`;
	const out = execFileSync("/usr/bin/osascript", ["-e", script, "--", defaultDir], {
		encoding: "utf8",
		timeout: 120_000,
	});
	const paths = out
		.split(/\r?\n/)
		.map((s) => s.trim())
		.filter(Boolean);
	if (paths.length === 0) {
		return { cancelled: true, attachments: [] };
	}
	return { cancelled: false, attachments: resolveAttachments(paths, cwd) };
}

function newestFilesInDir(dir: string, maxCount: number, skipHidden = true): string[] {
	if (!existsSync(dir)) return [];
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return [];
	}
	const scored: Array<{ path: string; mtimeMs: number }> = [];
	for (const name of entries) {
		if (skipHidden && name.startsWith(".")) continue;
		const full = join(dir, name);
		try {
			const st = statSync(full);
			if (st.isFile() && st.size > 0) {
				scored.push({ path: full, mtimeMs: st.mtimeMs });
			}
		} catch {
			// skip unreadable entries
		}
	}
	scored.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return scored.slice(0, maxCount).map((s) => s.path);
}

export function listRecentAttachableFiles(
	cwd?: string,
	library?: TernBotLibraryItem[],
): RecentAttachableItem[] {
	const seen = new Set<string>();
	const items: RecentAttachableItem[] = [];
	const pushPath = (
		rawPath: string,
		source: RecentAttachableItem["source"],
		label?: string,
	) => {
		if (items.length >= 12) return;
		try {
			const att = inspectAttachmentPath(rawPath, cwd);
			if (seen.has(att.path)) return;
			seen.add(att.path);
			items.push({ ...att, source, label });
		} catch {
			// skip missing/directory/unreadable files in recent suggestions
		}
	};

	if (Array.isArray(library)) {
		for (let i = library.length - 1; i >= 0; i--) {
			const entry = library[i];
			if (entry.kind === "file") {
				pushPath(entry.pathOrUrl, "library", entry.title);
			}
		}
	}

	for (const p of newestFilesInDir(ATTACHMENTS_DIR, 4, true)) {
		pushPath(p, "clipboard");
	}

	const ternCacheDir = join(homedir(), "Library", "Caches", "Tern");
	for (const sub of ["pastes", "attachments"]) {
		const dir = join(ternCacheDir, sub);
		for (const p of newestFilesInDir(dir, 4, true)) {
			pushPath(p, "tern");
		}
	}

	if (cwd && existsSync(cwd)) {
		for (const p of newestFilesInDir(cwd, 6, true)) {
			pushPath(p, "workspace");
		}
	}

	return items;
}
