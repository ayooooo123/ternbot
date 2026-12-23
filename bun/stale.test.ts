import { expect, test } from "bun:test";
import { type ProcLookup, staleTernExe } from "./stale.ts";

const APP = "/Applications/Tern.app/Contents/MacOS/tern";
const KEPT = "/Volumes/data/Library/Caches/Tern/updates/kept/123/root/Tern.app/Contents/MacOS/tern";

// bot(10) -> pane tern(20) -> daemon tern(30) -> launchd(1)
function tree(exes: Record<number, string>): ProcLookup {
	const parent: Record<number, number> = { 10: 20, 20: 30, 30: 1 };
	return { ppid: (p) => parent[p] ?? null, exe: (p) => exes[p] ?? null };
}

test("a daemon running from the kept update path is reported, even above a current pane process", () => {
	expect(staleTernExe(10, tree({ 10: "/bin/bun", 20: APP, 30: KEPT }))).toBe(KEPT);
});

test("current Tern, non-Tern kept files, and unreadable processes are not reported", () => {
	expect(staleTernExe(10, tree({ 10: "/bin/bun", 20: APP, 30: APP }))).toBeNull();
	expect(staleTernExe(10, tree({ 20: KEPT.replace(/tern$/, "helper") }))).toBeNull();
	expect(staleTernExe(10, tree({}))).toBeNull();
});
