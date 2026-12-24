import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkForward, forwardHop, forwardText, peerRoster, resolveTarget, ROSTER_CAP } from "./forward.ts";
import type { TernBotRecord, TernBotRegistryFile } from "./types.ts";

const dir = mkdtempSync(join(tmpdir(), "tb-forward-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function bot(id: string, role: string): TernBotRecord {
	return {
		id, name: id, icon: "", color: "", preset: "custom", role,
		cwd: dir, sessionId: `s-${id}`, ternSession: "TernBot", library: [], createdAt: "", updatedAt: "",
	} as TernBotRecord;
}

const reg = {
	version: 1,
	primary: { sessionId: "p", cwd: dir, ternSession: "TernBot" },
	bots: { speech: bot("speech", "Voice engineer. Owns speech models."), media: bot("media", "Media app UI and TV casting.") },
} as unknown as TernBotRegistryFile;

test("primary resolves in every spelling; unknown targets do not", () => {
	for (const t of ["primary", "@primary", "Primary", " PRIMARY "]) expect(resolveTarget(t, reg)?.id).toBe("primary");
	expect(resolveTarget("@media", reg)?.id).toBe("media");
	expect(resolveTarget("nobody", reg)).toBeNull();
});

test("a forward keeps the exact text under a one-hop marker", () => {
	const original = "The spacing on the queue row is off — see shot.\n  keep this indent";
	const out = forwardText("speech", original);
	expect(out).toBe(`[Forwarded from @speech (hop=1)]\n${original}`);
	expect(forwardHop(out)).toBe(1);
	expect(forwardHop(original)).toBe(0);
});

test("loop guard: no re-forward, no self-forward, no unknown or empty target", () => {
	const media = resolveTarget("media", reg);
	expect(checkForward("speech", media, "fix spacing", 0)).toBeNull();
	expect(checkForward("speech", media, "", 1)).toBeNull();
	expect(checkForward("media", media, "fix spacing", 0)).toBe("same_bot");
	expect(checkForward("@Media", media, "fix spacing", 0)).toBe("same_bot");
	expect(checkForward("primary", resolveTarget("primary", reg), "x", 0)).toBe("same_bot");
	expect(checkForward("speech", media, forwardText("primary", "fix spacing"), 0)).toBe("already_forwarded");
	expect(checkForward("speech", null, "x", 0)).toBe("unknown_target");
	expect(checkForward("speech", media, "  ", 0)).toBe("empty");
});

test("peer roster lists primary and peers, leaves out self, and stays under the cap", () => {
	const roster = peerRoster(reg, "speech");
	expect(roster.split("\n")[0]).toStartWith("primary:");
	expect(roster).toContain("media: Media app UI and TV casting.");
	expect(roster).not.toContain("speech:");
	const many = { ...reg, bots: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`b${i}`, bot(`b${i}`, "x".repeat(200))])) };
	const big = peerRoster(many as TernBotRegistryFile, "b0");
	expect(big.length).toBeLessThanOrEqual(ROSTER_CAP);
	expect(big.split("\n").every((l) => l.length <= 100)).toBe(true);
});

test("a 20-bot registry with long roles lists every peer", () => {
	const ids = Array.from({ length: 20 }, (_, i) => `bot-${String(i).padStart(2, "0")}-specialist`);
	const twenty = { ...reg, bots: Object.fromEntries(ids.map((id) => [id, bot(id, `${"Long role words ".repeat(20)}.`)])) };
	const roster = peerRoster(twenty as TernBotRegistryFile, "self");
	for (const id of ids) expect(roster).toContain(`\n${id}: `);
	expect(roster.length).toBeLessThanOrEqual(ROSTER_CAP);
});

function cli(...args: string[]) {
	const res = Bun.spawnSync(["bun", join(import.meta.dir, "cli.ts"), ...args], {
		env: { ...process.env, HOME: dir, TERNBOT_DIR: dir, TERNBOT_BOT_ID: "" },
		cwd: dir,
		timeout: 15000,
	});
	return { code: res.exitCode, out: JSON.parse(res.stdout.toString().trim().split("\n").at(-1) || "{}") };
}

test("cli forward refuses loops and unknown targets before any delivery", () => {
	writeFileSync(join(dir, "bots.json"), JSON.stringify(reg));
	expect(cli("forward", "media", "--from", "media", "x").out).toEqual({ ok: false, error: "same_bot" });
	expect(cli("forward", "media", "--from", "speech", "[Forwarded from @primary (hop=1)]", "x").out.error).toBe("already_forwarded");
	expect(cli("forward", "ghost", "--from", "speech", "x").out.error).toBe("unknown_target");
	expect(cli("forward", "media", "x").out.error).toBe("forward needs --from <botId>");
});

test("cli send primary never reports an unknown bot", () => {
	writeFileSync(join(dir, "bots.json"), JSON.stringify(reg));
	for (const t of ["primary", "@primary", "Primary"]) {
		const r = cli("sleep", t);
		expect(r.out.error ?? "").not.toContain("Unknown bot");
		expect(r.out.ok).toBe(true);
	}
});
