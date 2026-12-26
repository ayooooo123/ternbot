// Tests must never write to the live TernBot folder: refuse to run unless TERNBOT_DIR
// names some other folder. `bun run test` supplies a fresh temp folder.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const dir = process.env.TERNBOT_DIR;
if (!dir) throw new Error("TERNBOT_DIR is unset: tests would write to the live TernBot folder. Run `bun run test`.");
const real = (p: string) => {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
};
const live = real(join(homedir(), ".omp", "agent", "ternbot"));
const target = real(dir);
if (target === live || target.startsWith(`${live}/`)) {
	throw new Error("TERNBOT_DIR is the live TernBot folder: tests must use a temp folder. Run `bun run test`.");
}
