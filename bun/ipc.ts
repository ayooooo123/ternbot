import { Database } from "bun:sqlite";
import { existsSync, rmSync, statSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { ensureDirs, socketPathFor } from "./registry.ts";
import type { TernBotEventLine, TernBotIpcRequest, TernBotIpcResponse } from "./types.ts";

export interface BotSocketHandle {
	socketPath: string;
	/** Re-binds the socket if its path was externally unlinked; never overwrites another holder's inode. */
	ensureListening: () => boolean;
	close: () => void;
}

const claims = new Map<string, Database>();

/**
 * Lets one process at a time be a bot, from before its start-up until its socket closes, so a busy
 * bot that misses a ping is never replaced. SQLite holds the file lock, which the system drops if
 * the process dies.
 */
export function claimBot(botId: string): boolean {
	if (claims.has(botId)) return true;
	ensureDirs();
	let db: Database | undefined;
	try {
		db = new Database(`${socketPathFor(botId)}.lock`);
		// Not EXCLUSIVE: there two simultaneous starts can block each other, and neither gets the lock.
		db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
		claims.set(botId, db);
		return true;
	} catch {
		db?.close();
		return false;
	}
}

/** The socket's `close` calls this; call it directly only for a claim that got no socket. */
export function releaseBot(botId: string): void {
	claims.get(botId)?.close();
	claims.delete(botId);
}

export function startBotSocketServer(
	botId: string,
	onRequest: (req: TernBotIpcRequest) => Promise<TernBotIpcResponse> | TernBotIpcResponse,
	/** Takes over a `subscribe` connection; the server never ends it. */
	onSubscribe?: (conn: Socket) => void,
): BotSocketHandle {
	ensureDirs();
	const socketPath = socketPathFor(botId);
	if (existsSync(socketPath)) {
		try {
			rmSync(socketPath, { force: true });
		} catch {
			// ignore stale socket cleanup errors
		}
	}

	let server: Server | null = null;
	let ownedInode: { dev: number; ino: number } | null = null;
	let closed = false;

	const captureInode = () => {
		try {
			const st = statSync(socketPath);
			ownedInode = { dev: st.dev, ino: st.ino };
		} catch {
			// socket may have already been removed
		}
	};

	const bindServer = () => {
		ensureDirs();
		const s: Server = createServer((conn) => {
			let buf = "";
			let handled = false;
			conn.setEncoding("utf8");
			conn.on("data", (chunk: string) => {
				if (handled) return;
				buf += chunk;
				const nl = buf.indexOf("\n");
				if (nl === -1) return;
				handled = true;
				const rawLine = buf.slice(0, nl).trim();
				void (async () => {
					let res: TernBotIpcResponse;
					try {
						const req = JSON.parse(rawLine) as TernBotIpcRequest;
						if (req.type === "subscribe" && onSubscribe) {
							onSubscribe(conn);
							return;
						}
						res = await onRequest(req);
					} catch (err) {
						res = { ok: false, error: err instanceof Error ? err.message : String(err) };
					}
					try {
						conn.end(`${JSON.stringify(res)}\n`);
					} catch {
						// client already closed
					}
				})();
			});
			conn.on("error", () => {
				// ignore transient peer disconnects
			});
		});
		s.on("listening", captureInode);
		s.on("error", () => {
			// never crash the OMP session on socket error
		});
		s.listen(socketPath);
		captureInode();
		// Do not keep process alive solely for the IPC server.
		if (typeof s.unref === "function") s.unref();
		server = s;
	};

	bindServer();

	const ensureListening = (): boolean => {
		if (closed) return false;
		try {
			const st = statSync(socketPath);
			// Still owned by us → healthy; replaced by another live holder → leave alone.
			return Boolean(ownedInode && st.dev === ownedInode.dev && st.ino === ownedInode.ino);
		} catch {
			// Path disappeared while we are still the live server: close orphaned listener and re-bind.
			const old = server;
			server = null;
			ownedInode = null;
			try {
				old?.close();
			} catch {
				// ignore
			}
			try {
				bindServer();
				return existsSync(socketPath);
			} catch {
				return false;
			}
		}
	};

	const healTimer = setInterval(() => {
		ensureListening();
	}, 10_000);
	healTimer.unref?.();

	return {
		socketPath,
		ensureListening,
		close: () => {
			closed = true;
			clearInterval(healTimer);
			// Bun's net.Server.close() unconditionally unlinks the bound path.
			// If another live instance replaced socketPath with a new inode, leave
			// both the path and this unref'd server alone so we never delete the owner's socket.
			let replaced = false;
			try {
				const st = statSync(socketPath);
				replaced = !ownedInode || st.dev !== ownedInode.dev || st.ino !== ownedInode.ino;
			} catch {
				// Path already gone; safe to close server.
			}
			if (!replaced) {
				try {
					server?.close();
				} catch {
					// ignore
				}
				try {
					rmSync(socketPath, { force: true });
				} catch {
					// ignore
				}
			}
			// Last: the next process may bind this path as soon as it holds the lock.
			releaseBot(botId);
		},
	};
}

/**
 * Streams a live bot's events. Lines whose `seq` is not above the last one seen are
 * skipped, so a replayed or duplicate line never reaches `onEvent`. No timeout while
 * connected; `onClose` runs once, on close, error or `close()`.
 */
export function subscribeBot(
	botId: string,
	onEvent: (ev: TernBotEventLine) => void,
	onClose: () => void,
): { close(): void } {
	const conn = createConnection(socketPathFor(botId));
	conn.setEncoding("utf8");
	let buf = "";
	let lastSeq = -Infinity;
	let closed = false;
	const finish = () => {
		if (closed) return;
		closed = true;
		conn.destroy();
		onClose();
	};
	conn.on("connect", () => {
		conn.write(`${JSON.stringify({ type: "subscribe", from: "hub" } satisfies TernBotIpcRequest)}\n`);
	});
	conn.on("data", (chunk: string) => {
		buf += chunk;
		let nl = buf.indexOf("\n");
		while (nl !== -1) {
			const line = buf.slice(0, nl).trim();
			buf = buf.slice(nl + 1);
			nl = buf.indexOf("\n");
			if (!line || closed) continue;
			let ev: TernBotEventLine;
			try {
				ev = JSON.parse(line) as TernBotEventLine;
			} catch {
				continue;
			}
			if (typeof ev?.seq !== "number" || ev.seq <= lastSeq) continue;
			lastSeq = ev.seq;
			onEvent(ev);
		}
	});
	conn.on("error", finish);
	conn.on("close", finish);
	return { close: finish };
}

export function sendBotIpc(
	botId: string,
	req: TernBotIpcRequest,
	timeoutMs = 1500,
): Promise<TernBotIpcResponse> {
	const socketPath = socketPathFor(botId);
	if (!existsSync(socketPath)) {
		return Promise.resolve({ ok: false, error: `Socket not found for bot "${botId}"` });
	}

	const { promise, resolve } = Promise.withResolvers<TernBotIpcResponse>();
	let settled = false;
	let buf = "";
	const finish = (res: TernBotIpcResponse) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		try {
			conn.destroy();
		} catch {
			// ignore
		}
		resolve(res);
	};

	const conn = createConnection(socketPath);
	conn.setEncoding("utf8");

	const timer = setTimeout(() => {
		finish({ ok: false, error: `IPC timeout after ${timeoutMs}ms` });
	}, timeoutMs);
	if (typeof timer.unref === "function") timer.unref();

	conn.on("connect", () => {
		conn.write(`${JSON.stringify(req)}\n`);
	});
	conn.on("data", (chunk: string) => {
		buf += chunk;
		const nl = buf.indexOf("\n");
		if (nl === -1) return;
		try {
			finish(JSON.parse(buf.slice(0, nl)) as TernBotIpcResponse);
		} catch (err) {
			finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
		}
	});
	conn.on("error", (err) => {
		finish({ ok: false, error: err.message });
	});
	conn.on("end", () => {
		if (!settled && buf.trim()) {
			try {
				finish(JSON.parse(buf.trim()) as TernBotIpcResponse);
			} catch {
				finish({ ok: false, error: "Malformed IPC response" });
			}
		} else if (!settled) {
			finish({ ok: false, error: "IPC connection closed without response" });
		}
	});
	return promise;
}
