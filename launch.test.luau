-- Run with plain Luau from the repo root: luau launch.test.luau
local launch = require("./launch")

local function eq(got: any, want: any, what: string)
	if got ~= want then
		error(`{what}: got {tostring(got)}, want {tostring(want)}`, 2)
	end
end

-- Rows: a sleeping bot wakes, a live bot opens its pane, sleeping Primary and paneless rows do nothing.
eq(launch.rowAction("scout", "sleeping", nil), "wake:scout", "sleeping bot")
eq(launch.rowAction("scout", "sleeping", "12"), "wake:scout", "sleeping bot with stale pane")
eq(launch.rowAction("primary", "sleeping", nil), nil, "sleeping primary")
eq(launch.rowAction("scout", "live", "12"), "chat:scout:12", "live bot")
eq(launch.rowAction("scout", "live", nil), nil, "live bot without pane")
eq(launch.rowAction("scout", "live", "12;rm"), nil, "non-numeric pane")

local recent = { { id = "old", lastActiveAt = "2026-01-01T00:00:00Z" }, { id = "unknown" },
	{ id = "new", lastActiveAt = "2026-01-02T00:00:00Z" } }
table.sort(recent, launch.recentFirst)
eq(recent[1].id, "new", "newest activity first")
eq(recent[3].id, "unknown", "no activity last")
eq(launch.matches("lab", "Research", "search"), true, "partial name")
eq(launch.matches("lab", "Research", "@lab"), true, "bot handle")
eq(launch.matches("lab", "Research", "."), false, "literal search")

-- Phone start: never opens before panes sync, never twice, never after giving up.
eq(launch.phoneStart(true, false, 0), "done", "existing hub found at start")
eq(launch.phoneStart(false, false, 0), "wait", "nothing synced yet")
eq(launch.phoneStart(false, false, launch.SETTLE_MS - 1), "wait", "still settling")
eq(launch.phoneStart(false, false, launch.SETTLE_MS), "open", "settled, none found")
eq(launch.phoneStart(false, true, launch.SETTLE_MS + 1), "done", "already opened")
eq(launch.phoneStart(true, false, launch.SETTLE_MS + 1), "done", "restored block found late")
eq(launch.phoneStart(false, false, launch.GIVE_UP_MS + 1), "done", "gave up")

-- Hub blocks: both plugin blocks count, other blocks and PTY panes do not.
eq(launch.isHubBlock("ternbot.bots"), true, "bots block")
eq(launch.isHubBlock("ternbot.hub"), true, "hub block")
eq(launch.isHubBlock("browser"), false, "other block")
eq(launch.isHubBlock(nil), false, "pty pane")

-- Browser profiles: each bot gets its own, never Primary's; no roster means unavailable.
local roster = {
	primary = { ternPane = "1" },
	bots = { { id = "scout", ternPane = "7" }, { id = "lab", ternPane = "9", browserProfile = "fixture-lab" } },
}
eq(launch.browserProfile(roster, "1"), "ternbot-primary", "primary pane")
eq(launch.browserProfile(roster, "7"), "ternbot-scout", "bot default profile")
eq(launch.browserProfile(roster, "9"), "fixture-lab", "bot registered profile")
eq(launch.browserProfile(roster, "4"), nil, "unknown pane")
eq(launch.browserProfile({ bots = { { id = "x", ternPane = "5", browserProfile = "ternbot-primary" } } }, "5"), nil, "bot claiming primary profile")
eq(launch.browserProfile({ bots = { { id = "a", ternPane = "6" }, { id = "b", ternPane = "6" } } }, "6"), nil, "ambiguous pane")
eq(launch.browserProfile({ primary = { ternPane = "6" }, bots = { { id = "a", ternPane = "6" } } }, "6"), nil, "primary and bot share pane")
eq(launch.browserProfile(nil, "7"), nil, "no roster (iOS)")

print("launch tests passed")
