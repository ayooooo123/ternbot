import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const { askQuestionText, buildPersonaTail } = await import("./extension.ts");

test("a bot's insights file joins its persona tail; without one the tail is unchanged", () => {
	// Own process: registry.ts pins TERNBOT_DIR to the first importer, so a child keeps it on a scratch folder.
	const tb = mkdtempSync(join(tmpdir(), "tb-insights-"));
	writeFileSync(
		join(tb, "bots.json"),
		JSON.stringify({
			version: 1,
			primary: { sessionId: "p", cwd: tb, ternSession: "TernBot" },
			bots: {
				scout: {
					id: "scout", name: "scout", icon: "", color: "", preset: "scout", role: "Investigate.",
					cwd: tb, sessionId: "s", ternSession: "TernBot", library: [], createdAt: "", updatedAt: "",
				},
			},
		}),
	);
	const script = `
const ext = await import(${JSON.stringify(join(import.meta.dir, "extension.ts"))});
const { mkdirSync: mk, writeFileSync: wr } = await import("node:fs");
const { join: j } = await import("node:path");
const dir = ${JSON.stringify(join(tb, "insights"))};
const out = { before: ext.buildPersonaTail("bot", "unregistered"), primaryBefore: ext.buildPersonaTail("primary", "primary"), registeredBefore: ext.buildPersonaTail("bot", "scout") };
mk(dir, { recursive: true });
wr(j(dir, "scout.md"), "- Cite URLs. — cause: owner 2026-12-21\\n");
wr(j(dir, "primary.md"), "- Be brief. — cause: owner\\n" + "x".repeat(5000));
out.tail = ext.buildPersonaTail("bot", "unregistered");
out.registered = ext.buildPersonaTail("bot", "scout");
out.primary = ext.buildPersonaTail("primary", "primary");
out.len = ext.readInsights("primary").length;
const { rmSync: rm } = await import("node:fs");
rm(dir, { recursive: true, force: true });
out.registeredAfter = ext.buildPersonaTail("bot", "scout");
out.missing = ext.readInsights("no-such-bot");
console.log(JSON.stringify(out));
`;
	const res = Bun.spawnSync(["bun", "-e", script], {
		env: { ...process.env, HOME: tb, TERNBOT_DIR: tb, TERNBOT_ROLE: "", TERNBOT_BOT_ID: "" },
		timeout: 15000,
	});
	rmSync(tb, { recursive: true, force: true });
	expect(res.exitCode).toBe(0);
	const out = JSON.parse(res.stdout.toString().trim().split("\n").at(-1) || "{}");
	expect(out.before).not.toContain("TernBot Insights");
	expect(out.primaryBefore).not.toContain("TernBot Insights");
	expect(out.registeredAfter).toBe(out.registeredBefore);
	expect(out.registeredAfter.endsWith("\n")).toBe(false);
	expect(out.registered).toContain("[TernBot Insights for this bot]\n- Cite URLs. — cause: owner 2026-12-21");
	expect(out.registered).toContain("[TernBot Specialist:  scout (@scout, preset=scout)]");
	expect(out.tail).not.toContain("TernBot Insights");
	expect(out.registered.indexOf("Cite URLs")).toBeGreaterThan(out.registered.indexOf("[TernBot Specialist:  scout"));
	expect(out.primary).toContain("- Be brief. — cause: owner");
	expect(out.primary).not.toContain("Cite URLs");
	expect(out.len).toBe(4000);
	expect(out.missing).toBe("");
});

test("an ask form's question reaches the Hub as plain text", () => {
	expect(
		askQuestionText(
			'<form><fieldset><legend>Ship to the <b>Pixel 5a</b> &amp; wait?</legend><label><input type="radio" name="a" value="y"> Yes</label></fieldset></form>',
		),
	).toBe("Ship to the Pixel 5a & wait?");
	expect(askQuestionText('<form><label>Branch name <input type="text" name="b"></label></form>')).toBe("Branch name");
	expect(askQuestionText('<form><input type="hidden" name="x"></form>')).toBeUndefined();
});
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

test("specialists get a compact peer roster and the misroute rule; primary does not", () => {
	const tail = buildPersonaTail("bot", "scout");
	expect(tail).toContain("Peer bots (id: scope):\nprimary: coordinator");
	expect(tail).not.toContain("\nscout:");
	expect(tail).toContain("bot_forward");
	expect(tail).toContain("Never forward a message that already starts with [Forwarded from");
	const roster = tail.slice(tail.indexOf("Peer bots"), tail.indexOf("Misrouted messages"));
	expect(roster.length).toBeLessThanOrEqual(2450);
	expect(buildPersonaTail("primary", "primary")).not.toContain("bot_forward");
});

test("a soul edit reaches the next turn's tail without a restart", () => {
	// Own process: registry.ts pins TERNBOT_DIR to the first importer.
	const tb = mkdtempSync(join(tmpdir(), "tb-soul-"));
	mkdirSync(join(tb, "soul"));
	const soul = JSON.stringify(join(tb, "soul", "primary.md"));
	const script = `
const ext = await import(${JSON.stringify(join(import.meta.dir, "extension.ts"))});
const { writeFileSync: wr } = await import("node:fs");
wr(${soul}, "Voice: soul-v1");
const one = ext.buildPersonaTail("primary", "primary");
wr(${soul}, "Voice: soul-v2");
console.log(JSON.stringify({ one, two: ext.buildPersonaTail("primary", "primary") }));
`;
	const res = Bun.spawnSync(["bun", "-e", script], {
		env: { ...process.env, HOME: tb, TERNBOT_DIR: tb, TERNBOT_ROLE: "", TERNBOT_BOT_ID: "" },
		timeout: 15000,
	});
	rmSync(tb, { recursive: true, force: true });
	const out = JSON.parse(res.stdout.toString());
	expect(out.one).toContain("soul-v1");
	expect(out.two).toContain("soul-v2");
	expect(out.two).not.toContain("soul-v1");
});

test("primary hides fleet plumbing unless asked", () => {
	expect(buildPersonaTail("primary", "primary")).toContain("never mention delivery receipts");
});

test("primary texts in a short chat voice; specialists keep their report style", () => {
	expect(buildPersonaTail("primary", "primary")).toContain("Match the owner's length");
	expect(buildPersonaTail("bot", "scout")).not.toContain("Chat voice");
});

test("primary screens specialist updates and drafts outward actions for approval", () => {
	const tail = buildPersonaTail("primary", "primary");
	expect(tail).toContain("is a specialist update, not the owner");
	expect(tail).toContain("Progress notes, acks and repeats get `stay_quiet`");
	expect(tail).toContain("call `draft_for_approval`");
});
