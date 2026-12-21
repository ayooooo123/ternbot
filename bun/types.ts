export type TernBotPresetName = "lab" | "ship" | "fleet" | "scout" | "custom";

export interface TernBotLibraryItem {
	id: string;
	title: string;
	pathOrUrl: string;
	kind: "file" | "url" | "note";
	createdAt: string;
}

export interface TernBotRecord {
	id: string;
	name: string;
	icon: string;
	color: string;
	preset: TernBotPresetName;
	role: string;
	cwd: string;
	sessionId: string;
	ternSession: string;
	/** Undefined/null means unrestricted tools (required for the lab preset's /autoresearch). */
	toolProfile?: string[] | null;
	/** Isolated Tern Browser Block profile name (e.g. "ternbot-scout"). */
	browserProfile?: string;
	/** Autoresearch bounds (only used for the lab preset). */
	autoresearch?: {
		goal: string;
		branch: string;
		maxIterations: number;
		maxTimeSeconds: number;
		runTimeoutSeconds: number;
	};
	library: TernBotLibraryItem[];
	createdAt: string;
	updatedAt: string;
}

export interface TernBotRegistryFile {
	version: 1;
	primary: {
		sessionId: string;
		cwd: string;
		ternSession: string;
	};
	bots: Record<string, TernBotRecord>;
}

export type TernBotRunState = "idle" | "working" | "blocked" | "sleeping";

export interface TernBotRuntimeRecord {
	botId: string;
	role: "primary" | "bot";
	sessionId: string;
	pid: number;
	ternPane?: string;
	cwd: string;
	socketPath: string;
	state: TernBotRunState;
	/** What a working bot does now ("running bash"); set by the harness, cleared when idle. */
	activity?: string;
	lastSummary?: string;
	/** Thinking and tool calls since the last reply, while the bot works. */
	trace?: TernBotTrace;
	recordsReplies?: boolean;
	/** The registered session whose Hub thread the harness writes replies to: the bot's own, or the one its live session continues after compaction. */
	threadSessionId?: string;
	updatedAt: string;
}

export interface TernBotAttachment {
	path: string;
	name: string;
	mimeType: string;
	size: number;
	kind: "image" | "file";
}

export type TernBotIpcRequest =
	| { type: "ping" }
	| { type: "status" }
	| {
		type: "prompt";
		from: string;
		text: string;
		attachments?: TernBotAttachment[];
		deliverAs?: "steer" | "followUp" | "aside";
	}
	| { type: "stop"; from: string; reason?: string }
	| { type: "sleep"; from: string };

/** Harness-set delivery receipt for a message the user sent. The model never sets it. */
export type TernBotReceipt = "sent" | "delivered" | "seen" | "done";

export interface TernBotFeedItem {
	id: string;
	botId: string;
	author: string;
	icon: string;
	side: "start" | "end";
	text: string;
	attachments?: TernBotAttachment[];
	ternSession: string;
	createdAt: string;
	receipt?: TernBotReceipt;
	/** The thinking and tool calls of the run that led to this reply (bot side only, bounded). */
	trace?: TernBotTrace;
}

export type TernBotToolStatus = "running" | "done" | "error";

export interface TernBotToolStep {
	id: string;
	name: string;
	/** What the call works on: path, command, query, pattern or URL. */
	target?: string;
	/** The model's short label for the call (`i`). */
	intent?: string;
	status: TernBotToolStatus;
	/** First line of the error, when the call failed. */
	hint?: string;
}

export interface TernBotTrace {
	thinking?: string;
	tools?: TernBotToolStep[];
	/** Tool calls dropped by the cap, oldest first. */
	more?: number;
}

export interface TernBotIpcResponse {
	ok: boolean;
	error?: string;
	botId?: string;
	state?: TernBotRunState;
	delivered?: boolean;
	autoresearchActive?: boolean;
	activeTools?: string[];
}
