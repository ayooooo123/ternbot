import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("install.sh copies every runtime .ts file, so a live install never misses an import", () => {
	const script = readFileSync(join(import.meta.dir, "install.sh"), "utf8");
	const listed = new Set(/files=\(([^)]*)\)/.exec(script)?.[1]?.split(/\s+/).filter(Boolean) ?? []);
	const missing = readdirSync(import.meta.dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !listed.has(f));
	expect(missing).toEqual([]);
});

test("install.sh fetches the same SDK tarball that bun.lock pins", () => {
	const script = readFileSync(join(import.meta.dir, "install.sh"), "utf8");
	const lock = readFileSync(join(import.meta.dir, "bun.lock"), "utf8");
	const sha = /sdk_sha512="([^"]+)"/.exec(script)?.[1];
	const version = /sdk_version=(\S+)/.exec(script)?.[1];
	expect(sha).toBeDefined();
	expect(lock).toContain(`"@stencil-hq/tern@${version}", "", {}, "sha512-${sha}"`);
});

test("rollback reaches the pre-SDK install even after two installs", () => {
	const root = mkdtempSync(join(tmpdir(), "install-test-"));
	const dest = join(root, "live");
	// A pre-SDK install: old hub and tsp.ts. The SDK is already in place so no fetch happens.
	mkdirSync(join(dest, "node_modules/@stencil-hq/tern"), { recursive: true });
	writeFileSync(join(dest, "node_modules/@stencil-hq/tern/package.json"), '{ "version": "1.0.3" }');
	writeFileSync(join(dest, "hub.ts"), "pre-sdk hub");
	writeFileSync(join(dest, "tsp.ts"), "pre-sdk tsp");
	writeFileSync(join(dest, "bots.json"), "data");
	// Two different installs from a copy of the sources.
	const src = join(root, "src");
	cpSync(import.meta.dir, src, { recursive: true, filter: (p) => !p.includes("node_modules") });
	const run = (...args: string[]) => {
		const r = spawnSync("bash", [join(src, "install.sh"), ...args], { env: { ...process.env, TERNBOT_DIR: dest } });
		expect(r.status).toBe(0);
	};
	run();
	writeFileSync(join(src, "hub.ts"), "second sdk hub");
	run();
	expect(readFileSync(join(dest, "hub.ts"), "utf8")).toBe("second sdk hub");
	run("--rollback");
	expect(readFileSync(join(dest, "hub.ts"), "utf8")).toBe("pre-sdk hub");
	expect(readFileSync(join(dest, "tsp.ts"), "utf8")).toBe("pre-sdk tsp");
	expect(existsSync(join(dest, "tern-extras.ts"))).toBe(false);
	expect(readFileSync(join(dest, "bots.json"), "utf8")).toBe("data");
	expect(readdirSync(dest).filter((f) => f.includes(".part."))).toEqual([]);
});
