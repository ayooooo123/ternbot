import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import {
	assignTreeIds,
	formatOsc7577Clear,
	formatOsc7577Resume,
	reconcileRegions,
	TspSession,
	type TspNode,
} from "./tsp.ts";

test("a message's avatar key resolves to the avatar child's full id", () => {
	const node = assignTreeIds("main.thread", {
		k: "message",
		p: { avatar: "av-1" },
		c: [{ k: "avatar", key: "av-1" }, { k: "md", p: { text: "hi" } }],
	});
	expect(node.p?.avatar).toBe(node.c![0]!.id);
	expect(node.c![0]!.id).toBe("main.thread.av-1");
});

const md = (text: string, extra: Record<string, unknown> = {}): TspNode =>
	({ id: "m", k: "md", p: { text, ...extra } }) as TspNode;
const main = (child: TspNode): { main: TspNode } => ({ main: { id: "main", k: "col", c: [child] } as TspNode });

test("growing md text streams as a text append, other props still set", () => {
	const ops = reconcileRegions(main(md("Hello", { stream: true })), main(md("Hello, world", { stream: false })));
	expect(ops).toEqual([
		["set", "m", { stream: false }],
		["text", "m", "append", ", world"],
	]);
});

test("growing text alone sends only the append", () => {
	expect(reconcileRegions(main(md("a")), main(md("abc")))).toEqual([["text", "m", "append", "bc"]]);
});

test("rewritten text is a whole-prop set", () => {
	expect(reconcileRegions(main(md("Hello")), main(md("Help")))).toEqual([["set", "m", { text: "Help" }]]);
});

test("non-text kinds never append", () => {
	const btn = (text: string) => ({ id: "b", k: "button", p: { text } }) as TspNode;
	expect(reconcileRegions(main(btn("Go")), main(btn("Gone")))).toEqual([["set", "b", { text: "Gone" }]]);
});

test("OSC 7577 resume and clear sequences match Tern's signed wire format", () => {
	const token = "test-secret-token";
	const seq = formatOsc7577Resume(["/tmp/hub-launch.sh", "--flag"], token, {
		pid: 4242,
		time: 1700000000,
		cwd: "/tmp/work",
	});
	expect(seq).not.toBeNull();
	const a0 = Buffer.from("/tmp/hub-launch.sh").toString("base64");
	const a1 = Buffer.from("--flag").toString("base64");
	const cwd = Buffer.from("/tmp/work").toString("base64");
	const body = `pid=4242:time=1700000000:argv=${a0},${a1}:cwd=${cwd}`;
	const mac = createHash("sha256").update(`${body}:${token}`).digest("hex");
	expect(seq).toBe(`\x1b]7577;${body}:mac=${mac}\x1b\\`);

	const clear = formatOsc7577Clear(token, { pid: 4242, time: 1700000001 });
	const clearBody = "pid=4242:time=1700000001:clear=1";
	const clearMac = createHash("sha256").update(`${clearBody}:${token}`).digest("hex");
	expect(clear).toBe(`\x1b]7577;${clearBody}:mac=${clearMac}\x1b\\`);

	expect(formatOsc7577Resume(["/tmp/bad\narg"], token)).toBeNull();
	expect(formatOsc7577Resume([], token)).toBeNull();
});

test("TspSession emits OSC 7577 on start and clears only on explicit user close", () => {
	const chunks: string[] = [];
	const s1 = new TspSession({}, (s) => chunks.push(s));
	s1.start({
		app: "ternbot",
		ver: "0.6.1",
		role: "plugin.ternbot.hub",
		title: "Hub",
		resumeArgv: ["/tmp/hub-launch.sh"],
		resumeToken: "tok-1",
	});
	expect(chunks.join("")).toContain("\x1b]7577;");
	expect(chunks.join("")).toContain(":argv=");
	chunks.length = 0;
	// Daemon restart / SIGHUP / SIGTERM preserves resume record.
	s1.close(false);
	expect(chunks.join("")).not.toContain(":clear=1");

	const chunks2: string[] = [];
	const s2 = new TspSession({}, (s) => chunks2.push(s));
	s2.start({
		app: "ternbot",
		ver: "0.6.1",
		role: "plugin.ternbot.hub",
		title: "Hub",
		resumeArgv: ["/tmp/hub-launch.sh"],
		resumeToken: "tok-2",
	});
	chunks2.length = 0;
	// Explicit user close clears resume record.
	s2.close(true);
	expect(chunks2.join("")).toContain(":clear=1");
});

test("TspSession rebuilds the surface after Tern rejects a frame", () => {
	const chunks: string[] = [];
	const s = new TspSession({}, (c) => chunks.push(c));
	s.start({ app: "ternbot", ver: "0", role: "plugin.ternbot.hub", title: "Hub" });
	const apc = (raw: string) => (s as never as { handleApc(r: string): void }).handleApc(raw);
	const regions = (label: string) => ({
		main: { id: "main", k: "col", c: [{ id: "send", k: "button", p: { label } }] },
	}) as never;
	s.render(regions("Send"));
	apc(`tsp;e;${JSON.stringify({ ev: "ack", s: 1 })}`);
	s.render(regions("Send now"));
	chunks.length = 0;
	apc(`tsp;e;${JSON.stringify({ ev: "error", msg: "malformed f body: unexpected end of hex escape" })}`);
	const out = chunks.join("");
	expect(out).toContain('["del","main"]');
	expect(out).toContain('["add","main"');
	s.close(false);
});
