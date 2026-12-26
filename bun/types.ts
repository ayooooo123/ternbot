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
	/** omp model selector passed as `--model` on every launch, wake and reconnect; overrides the session's saved model. */
	model?: string;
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
	/** Last model observed in OMP, not the configured launch override. */
	observedModel?: string;
	/** What a working bot does now ("running bash"); set by the harness, cleared when idle. */
	activity?: string;
	lastSummary?: string;
	/** Thinking and tool calls since the last reply, while the bot works. */
	trace?: TernBotTrace;
	recordsReplies?: boolean;
	/** The registered session whose Hub thread the harness writes replies to: the bot's own, or the one its live session continues after compaction. */
	threadSessionId?: string;
	/** Code version the running extension loaded (install.sh's VERSION). */
	version?: string;
	/** `provider/id` the session uses now. */
	model?: string;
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
	/** Keeps the connection open; the bot streams `TernBotEventLine`s, a `state` hello first. */
	| { type: "subscribe"; from: string }
	| {
		type: "prompt";
		from: string;
		/** Hub-minted id: the bot saves the user's feed item under it and echoes it in events. */
		clientId?: string;
		text: string;
		attachments?: TernBotAttachment[];
		deliverAs?: "steer" | "followUp" | "aside";
	}
	| { type: "stop"; from: string; reason?: string }
	| { type: "sleep"; from: string }
	/** The models this bot can switch to, and the one it uses. */
	| { type: "models" }
	/** Switch this bot's session to `model` (`provider/id`). */
	| { type: "set_model"; from: string; model: string }
	/** Restart on the same session to load new code: now when quiet, else after the current turn. */
	| { type: "reload"; from: string };

/** Harness-set delivery receipt for a message the user sent. The model never sets it. */
export type TernBotReceipt = "sent" | "queued" | "delivered" | "seen" | "done";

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
	/** A draft of an outward action that waits for the owner's Send, Edit or Cancel. */
	approval?: { action: string; draft: string; command?: string; sessionId?: string };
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
	/** `prompt` only: the message is in the bot's durable inbox, not yet in its session. */
	held?: boolean;
	/** `reload` only: the bot restarts after its current turn instead of now. */
	deferred?: boolean;
	/** `reload` only, when deferred: what the bot waits for. */
	waiting?: string;
	autoresearchActive?: boolean;
	activeTools?: string[];
	/** `ping`/`status`: code version the bot loaded. */
	version?: string;
	accepted?: { clientId: string; queued: boolean };
	/** `models`/`set_model`: the model in use. */
	model?: string;
	/** `models` only: every `provider/id` with credentials. */
	models?: string[];
}

export type TernBotWorkPhase = "queued" | "thinking" | "tools" | "writing";

/** One bot's in-flight turn, as a `state` hello replays it to a late subscriber. */
export interface TernBotTurn {
	since: number;
	msgId?: string;
	text: string;
	tools: Array<{ toolCallId: string; name: string; target?: string; ok?: boolean }>;
	unseen: string[];
}

export type TernBotEvent =
	| { type: "accepted"; clientId: string; queued: boolean }
	| { type: "working"; since: number; phase: TernBotWorkPhase; activity?: string; seen?: string[] }
	| { type: "text_delta"; msgId: string; delta: string; start?: boolean }
	| { type: "tool_start"; toolCallId: string; name: string; target?: string }
	| { type: "tool_end"; toolCallId: string; ok: boolean; took: number }
	| { type: "ask"; kind: "approval" | "question"; toolCallId?: string; text?: string; open: boolean }
	| { type: "reply_done"; msgId: string; text: string; dropped?: boolean }
	| {
		type: "state";
		state: TernBotRunState;
		hello?: boolean;
		pane?: string;
		sessionId?: string;
		activity?: string;
		turn?: TernBotTurn;
		unseen?: string[];
	}
	| { type: "reaction"; clientId: string; emoji: string; on: boolean; by: "harness" | "model" };

/** One NDJSON line on a subscribe connection. `seq` rises per bot process. */
export type TernBotEventLine = TernBotEvent & { v: 1; botId: string; seq: number; at: number };
