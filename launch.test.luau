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

print("launch tests passed")
