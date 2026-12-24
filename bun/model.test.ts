import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs the real launcher.sh (--dry-run) and cli.ts against a scratch HOME, so the
// live registry is never read or written.
const CLI = join(import.meta.dir, "cli.ts");
let home: string;
let tb: string;

const bot = (over: Record<string, unknown> = {}) => ({
	id: "mlbot", name: "mlbot", icon: "", color: "", preset: "custom", role: "ML", cwd: home,
	sessionId: "0b0b0b0b-0000-4000-8000-000000000001", ternSession: "TernBot", library: [],
	createdAt: "", updatedAt: "", ...over,
});

function writeRegistry(b: Record<string, unknown>): void {
	writeFileSync(join(tb, "bots.json"), JSON.stringify({
		version: 1,
		primary: { sessionId: "0b0b0b0b-0000-4000-8000-000000000000", cwd: home, ternSession: "TernBot" },
		bots: { mlbot: b },
	}));
}

const env = () => ({ ...process.env, HOME: home, TERNBOT_DIR: tb, TERN_BIN: join(home, "tern"), OMP_BIN: "omp", TERNBOT_BOT_ID: "" });

function launch(): string {
	const res = Bun.spawnSync([join(tb, "launcher.sh"), "bot", "mlbot", "--dry-run"], { env: env() });
	expect(res.exitCode).toBe(0);
	return res.stdout.toString();
}

function cli(...args: string[]): Record<string, unknown> {
	const res = Bun.spawnSync(["bun", CLI, ...args], { env: env(), timeout: 15000 });
	return JSON.parse(res.stdout.toString().trim().split("\n").at(-1) || "{}");
}

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-model-"));
	tb = join(home, ".omp", "agent", "ternbot");
	mkdirSync(join(tb, "runtime"), { recursive: true });
	mkdirSync(join(tb, "sock"), { recursive: true });
	for (const f of ["launcher.sh", "registry.ts", "types.ts"]) copyFileSync(join(import.meta.dir, f), join(tb, f));
	chmodSync(join(tb, "launcher.sh"), 0o755);
	// Fake tern: the session exists, so the launcher opens a tab in it.
	writeFileSync(join(home, "tern"), `#!/bin/sh\necho '{"sessions":[{"name":"TernBot"}],"panes":[]}'\n`);
	chmodSync(join(home, "tern"), 0o755);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

test("a pinned model goes to omp as --model on every launch of the session", () => {
	writeRegistry(bot({ model: "google-ai-ultra/gemini-4-neon" }));
	const cmd = launch();
	expect(cmd).toContain("--session-id 0b0b0b0b-0000-4000-8000-000000000001");
	expect(cmd).toContain("--model google-ai-ultra/gemini-4-neon");
});

test("a bot without a model launches without --model, keeping its saved model", () => {
	writeRegistry(bot());
	expect(launch()).not.toContain("--model");
});

test("cli model pins, shows and clears the model, and the launcher follows", () => {
	writeRegistry(bot());
	expect(cli("model", "mlbot", "google-ai-ultra/gemini-4-neon")).toMatchObject({ ok: true, model: "google-ai-ultra/gemini-4-neon", live: false });
	expect(cli("model", "mlbot")).toMatchObject({ ok: true, model: "google-ai-ultra/gemini-4-neon" });
	expect(launch()).toContain("--model google-ai-ultra/gemini-4-neon");
	expect(cli("model", "mlbot", "--clear")).toMatchObject({ ok: true, model: null });
	expect(JSON.parse(readFileSync(join(tb, "bots.json"), "utf8")).bots.mlbot.model).toBeUndefined();
	expect(launch()).not.toContain("--model");
	expect(cli("model", "nobody", "x")).toMatchObject({ ok: false });
});

test("create --model stores the model on the new bot", () => {
	writeRegistry(bot());
	expect(cli("create", "custom", "neonbot", "--model", "google-ai-ultra/gemini-4-neon", "--dry-run")).toMatchObject({ ok: true, botId: "neonbot" });
	expect(JSON.parse(readFileSync(join(tb, "bots.json"), "utf8")).bots.neonbot.model).toBe("google-ai-ultra/gemini-4-neon");
});
