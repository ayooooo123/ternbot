import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

test("install.sh copies every runtime .ts file, so a live install never misses an import", () => {
	const script = readFileSync(join(import.meta.dir, "install.sh"), "utf8");
	const listed = new Set(/files=\(([^)]*)\)/.exec(script)?.[1]?.split(/\s+/).filter(Boolean) ?? []);
	const missing = readdirSync(import.meta.dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !listed.has(f));
	expect(missing).toEqual([]);
});
