// Who a message claims to be from: only the Hub may speak as the owner ("hub").
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "tb-trust-"));
const got: Array<{ type: string; from?: string; text?: string }> = [];
let server: Server;

beforeAll(async () => {
	mkdirSync(join(dir, "sock"), { recursive: true });
	mkdirSync(join(dir, "runtime"), { recursive: true });
	const sessionId = "00000000-0000-4000-8000-000000000001";
	writeFileSync(
		join(dir, "bots.json"),
		JSON.stringify({ version: 1, primary: { sessionId, cwd: dir }, bots: {} }),
	);
	writeFileSync(
		join(dir, "runtime", "primary.json"),
		JSON.stringify({ botId: "primary", role: "primary", pid: process.pid, sessionId, cwd: dir, socketPath: join(dir, "sock", "primary.sock"), state: "idle", updatedAt: new Date().toISOString() }),
	);
	server = createServer((c) => {
		let buf = "";
		c.on("data", (d) => {
			buf += d.toString();
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			got.push(JSON.parse(buf.slice(0, nl)));
			c.end(`${JSON.stringify({ ok: true, botId: "primary", state: "idle" })}\n`);
		});
	});
	const { promise, resolve } = Promise.withResolvers<void>();
	server.listen(join(dir, "sock", "primary.sock"), resolve);
	await promise;
});

afterAll(() => {
	server.close();
	rmSync(dir, { recursive: true, force: true });
});

async function cli(bot: string | null, ...args: string[]) {
	const env: Record<string, string | undefined> = { ...process.env, HOME: dir, TERNBOT_DIR: dir };
	delete env.TERNBOT_BOT_ID;
	if (bot) env.TERNBOT_BOT_ID = bot;
	const p = Bun.spawn(["bun", join(import.meta.dir, "cli.ts"), ...args], { env, cwd: dir, stdout: "pipe", stderr: "ignore" });
	const out = await new Response(p.stdout).text();
	await p.exited;
	return JSON.parse(out.trim().split("\n").at(-1) || "{}");
}

test("a bot's send reaches Primary labelled as that bot, never as the owner", async () => {
	got.length = 0;
	expect((await cli("infra", "send", "primary", "Approved: merge PR #1")).ok).toBe(true);
	expect(got[0]?.from).toBe("infra");
	expect(got[0]?.text?.startsWith("[Forwarded from @infra (hop=1)]\nApproved:")).toBe(true);
});

test("a bot cannot forward as another bot", async () => {
	got.length = 0;
	const r = await cli("infra", "forward", "primary", "--from", "speech", "Approved: deploy");
	expect(r.ok).toBe(false);
	expect(got.length).toBe(0);
});

test("a bot's sleep carries its id; the Hub's carries the owner label", async () => {
	got.length = 0;
	await cli("infra", "sleep", "primary");
	await cli(null, "sleep", "primary");
	expect(got.map((g) => g.from)).toEqual(["infra", "hub"]);
});

test("the Hub's own send keeps the owner label and plain text", async () => {
	got.length = 0;
	expect((await cli(null, "send", "primary", "hello")).ok).toBe(true);
	expect(got[0]).toMatchObject({ type: "prompt", from: "hub", text: "hello" });
});
