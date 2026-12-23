import { execFileSync } from "node:child_process";
import { basename } from "node:path";

// After an in-place update, macOS keeps the old Tern.app under Caches/Tern/updates/kept/.
// A daemon still running from there loses LAN and adb access (NECP) until Tern restarts,
// and the bots it hosts fail with no clear error.
const KEPT = "/Caches/Tern/updates/kept/";

export const STALE_TERN_NOTE = "Tern is running an old copy from before an update, so LAN and adb can be blocked. Quit and reopen Tern.";

export interface ProcLookup {
	ppid(pid: number): number | null;
	exe(pid: number): string | null;
}

const run = (cmd: string, args: string[]): string => {
	try {
		return execFileSync(cmd, args, { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
	} catch {
		return "";
	}
};

const exeCache = new Map<number, string | null>();
export const systemProcs: ProcLookup = {
	ppid: (pid) => Number(run("ps", ["-o", "ppid=", "-p", String(pid)]).trim()) || null,
	exe: (pid) => {
		if (!exeCache.has(pid)) {
			const line = run("lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"]).split("\n").find((l) => l.startsWith("n"));
			exeCache.set(pid, line ? line.slice(1) : null);
		}
		return exeCache.get(pid)!;
	},
};

/** The kept-update path of a Tern process above `pid`, or null when every Tern ancestor is current. */
export function staleTernExe(pid: number, procs: ProcLookup = systemProcs): string | null {
	let cur: number | null = procs.ppid(pid);
	for (let hops = 0; cur && cur > 1 && hops < 16; hops++) {
		const exe = procs.exe(cur);
		if (exe && basename(exe) === "tern" && exe.includes(KEPT)) return exe;
		cur = procs.ppid(cur);
	}
	return null;
}
