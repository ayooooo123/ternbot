import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("install.sh copies every runtime .ts file, so a live install never misses an import", () => {
	const script = readFileSync(join(import.meta.dir, "install.sh"), "utf8");
	const listed = new Set(/files=\(([^)]*)\)/.exec(script)?.[1]?.split(/\s+/).filter(Boolean) ?? []);
	const testOnly = new Set(["test-guard.ts"]);
	const missing = readdirSync(import.meta.dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !testOnly.has(f) && !listed.has(f));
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

// Runs install.sh from a throwaway git repo into a temp TERNBOT_DIR.
let home: string;
let repo: string;
let dest: string;
// No user hooks or signing: the test repo is throwaway.
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

const git = (...args: string[]) => {
	const r = Bun.spawnSync(["git", "-C", repo, ...args], {
		env: { ...GIT_ENV, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" },
	});
	if (r.exitCode !== 0) throw new Error(r.stderr.toString());
	return r.stdout.toString().trim();
};
const edit = (file: string, text: string) => writeFileSync(join(repo, "bun", file), `${readFileSync(join(repo, "bun", file), "utf8")}// ${text}\n`);
const commit = (msg: string) => {
	edit("types.ts", msg);
	git("commit", "-qam", msg);
	return git("rev-parse", "HEAD");
};
const install = (...flags: string[]) => {
	const r = Bun.spawnSync(["bash", join(repo, "bun", "install.sh"), ...flags], { env: { ...GIT_ENV, TERNBOT_DIR: dest } });
	return { code: r.exitCode, err: r.stderr.toString() };
};
const live = () => readFileSync(join(dest, "VERSION"), "utf8").trim();
/** Every file in dest except the rollback save, for "nothing changed" checks. */
const tree = () =>
	Object.fromEntries(
		readdirSync(dest, { recursive: true, withFileTypes: true })
			.filter((e) => e.isFile())
			.map((e) => join(e.parentPath, e.name))
			.map((p) => [p, readFileSync(p, "utf8")]),
	);

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "tb-install-"));
	repo = join(home, "repo");
	dest = join(home, "dest");
	mkdirSync(join(repo, "bun"), { recursive: true });
	for (const f of readdirSync(import.meta.dir)) {
		if ((f.endsWith(".ts") && !f.endsWith(".test.ts")) || f.endsWith(".sh")) copyFileSync(join(import.meta.dir, f), join(repo, "bun", f));
	}
	git("init", "-q", "-b", "main");
	git("add", ".");
	git("commit", "-qm", "base");
	// The SDK is already in place, so no install fetches from npm.
	mkdirSync(join(dest, "node_modules/@stencil-hq/tern"), { recursive: true });
	writeFileSync(join(dest, "node_modules/@stencil-hq/tern/package.json"), '{ "version": "1.0.3" }');
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test("install refuses a tree without the live commit; a descendant installs; --force overrides", () => {
	const base = git("rev-parse", "HEAD");
	const a = commit("A");
	expect(install().code).toBe(0);
	expect(live().startsWith(`${a}-`)).toBe(true);

	// A sibling of A (branched from base) would drop A's code.
	git("checkout", "-qb", "sibling", base);
	commit("S");
	const before = tree();
	const refused = install();
	expect(refused.code).toBe(1);
	expect(refused.err).toContain("--force");
	expect(tree()).toEqual(before);

	git("checkout", "-q", "main");
	const d = commit("D");
	expect(install().code).toBe(0);
	expect(live().startsWith(`${d}-`)).toBe(true);

	git("checkout", "-q", "sibling");
	expect(install("--force").code).toBe(0);
	expect(readFileSync(join(dest, "types.ts"), "utf8")).toContain("// S");
});

test("VERSION hash is 16 hex of the installed bytes: same bytes keep it, a changed file changes it", () => {
	expect(install().code).toBe(0);
	const first = live().split("-")[1];
	expect(first).toMatch(/^[0-9a-f]{16}$/);
	git("commit", "-q", "--allow-empty", "-m", "empty");
	expect(install().code).toBe(0);
	expect(live().split("-")[1]).toBe(first);
	edit("hub.ts", "changed");
	git("commit", "-qam", "hub");
	expect(install().code).toBe(0);
	expect(live().split("-")[1]).not.toBe(first);
});

test("a live VERSION with no commit refuses unless --force", () => {
	writeFileSync(join(dest, "VERSION"), "none-0123456789abcdef\n");
	expect(install().code).toBe(1);
	expect(install("--force").code).toBe(0);
});

test("an SDK-era install without VERSION refuses a pre-SDK tree and changes nothing", () => {
	expect(install().code).toBe(0);
	// As #54 left it: SDK Hub installed, no VERSION yet.
	rmSync(join(dest, "VERSION"));
	git("rm", "-q", join("bun", "tern-extras.ts"));
	git("commit", "-qm", "pre-sdk");
	const before = tree();
	const refused = install();
	expect(refused.code).toBe(1);
	expect(refused.err).toContain("--force");
	expect(tree()).toEqual(before);
});

test("rollback reaches the pre-SDK install even after two installs", () => {
	// A pre-SDK install: old hub and tsp.ts, no VERSION.
	writeFileSync(join(dest, "hub.ts"), "pre-sdk hub");
	writeFileSync(join(dest, "tsp.ts"), "pre-sdk tsp");
	writeFileSync(join(dest, "bots.json"), "data");
	expect(install().code).toBe(0);
	writeFileSync(join(repo, "bun", "hub.ts"), "second sdk hub");
	git("commit", "-qam", "second");
	expect(install().code).toBe(0);
	expect(readFileSync(join(dest, "hub.ts"), "utf8")).toBe("second sdk hub");
	expect(install("--rollback").code).toBe(0);
	expect(readFileSync(join(dest, "hub.ts"), "utf8")).toBe("pre-sdk hub");
	expect(readFileSync(join(dest, "tsp.ts"), "utf8")).toBe("pre-sdk tsp");
	expect(existsSync(join(dest, "tern-extras.ts"))).toBe(false);
	// The pre-SDK install had no VERSION; a restore must not claim the newer code.
	expect(existsSync(join(dest, "VERSION"))).toBe(false);
	expect(readFileSync(join(dest, "bots.json"), "utf8")).toBe("data");
	expect(readdirSync(dest).filter((f) => f.includes(".part."))).toEqual([]);
});
