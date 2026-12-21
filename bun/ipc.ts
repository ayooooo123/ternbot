import { existsSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { ensureDirs, socketPathFor } from "./registry.ts";
import type { TernBotIpcRequest, TernBotIpcResponse } from "./types.ts";

export interface BotSocketHandle {
	socketPath: string;
	close: () => void;
}

export function startBotSocketServer(
	botId: string,
	onRequest: (req: TernBotIpcRequest) => Promise<TernBotIpcResponse> | TernBotIpcResponse,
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

	const server: Server = createServer((conn) => {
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

	server.on("error", () => {
		// never crash the OMP session on socket error
	});
	server.listen(socketPath);
	// Do not keep process alive solely for the IPC server.
	if (typeof server.unref === "function") server.unref();

	return {
		socketPath,
		close: () => {
			try {
				server.close();
			} catch {
				// ignore
			}
			try {
				rmSync(socketPath, { force: true });
			} catch {
				// ignore
			}
		},
	};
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
