import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { adjacentUtf16Cursor, formatOsc7577Clear, formatOsc7577Resume, utf16Splice } from "./tern-extras.ts";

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

test("a native edit or Backspace beside an emoji never leaves half of it", () => {
	const text = "a\u{1F440}b";
	// An edit range that ends inside the pair removes the whole emoji.
	expect(utf16Splice(text, 1, 2, "").text).toBe("ab");
	// An insert at the middle of the pair goes before it.
	expect(utf16Splice(text, 2, 2, "x").text).toBe("ax\u{1F440}b");
	const back = adjacentUtf16Cursor(text, 3, false);
	expect(utf16Splice(text, back, 3, "").text).toBe("ab");
});
