import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mediaLinks } from "./hub.ts";

test("a relative video link inside the bot folder plays; text links, outside paths and URLs do not", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "media-")));
	const bot = join(root, "bot");
	mkdirSync(join(bot, "out"), { recursive: true });
	writeFileSync(join(bot, "out", "clip.mp4"), "x");
	writeFileSync(join(bot, "notes.md"), "x");
	writeFileSync(join(root, "secret.mp4"), "x");
	symlinkSync(join(root, "secret.mp4"), join(bot, "link.mp4"));
	try {
		const text = [
			"[clip](out/clip.mp4)",
			"[notes](notes.md)",
			"[up](../secret.mp4)",
			"[sym](link.mp4)",
			"[web](https://example.com/a.mp4)",
			"[gone](missing.mp4)",
		].join("\n");
		expect(mediaLinks(text, bot)).toEqual([join(bot, "out", "clip.mp4")]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
