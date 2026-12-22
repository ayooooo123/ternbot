import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// registry.ts reads TERNBOT_DIR at import, so point it at a scratch folder first.
const dir = mkdtempSync(join(tmpdir(), "tb-persona-"));
process.env.TERNBOT_DIR = dir;
writeFileSync(
	join(dir, "bots.json"),
	JSON.stringify({
		version: 1,
		primary: { sessionId: "p", cwd: dir, ternSession: "TernBot" },
		bots: {
			scout: {
				id: "scout", name: "scout", icon: "", color: "", preset: "scout", role: "Investigate.",
				cwd: dir, sessionId: "s", ternSession: "TernBot", library: [], createdAt: "", updatedAt: "",
			},
		},
	}),
);
const { buildPersonaTail } = await import("./extension.ts");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("every specialist prompt carries the autonomy contract with its hard stops", () => {
	for (const id of ["scout", "unregistered"]) {
		const tail = buildPersonaTail("bot", id);
		expect(tail).toContain("Autonomy contract:");
		expect(tail).toContain("never stop to ask");
		expect(tail).toContain("Pause and escalate only for hard stops");
	}
});

test("primary stays coordinator-only and does not get the specialist contract", () => {
	const tail = buildPersonaTail("primary", "primary");
	expect(tail).toContain("Stay coordinator-only");
	expect(tail).not.toContain("Autonomy contract:");
});

test("primary texts in a short chat voice; specialists keep their report style", () => {
	expect(buildPersonaTail("primary", "primary")).toContain("Match the owner's length");
	expect(buildPersonaTail("bot", "scout")).not.toContain("Chat voice");
});
