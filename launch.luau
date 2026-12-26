--!strict
-- Pure launch decisions shared by host.luau and window.luau; no tern calls, so plain Luau can test them.

local M = {}

-- Plugin blocks that already show the Hub or the Bots launcher.
M.HUB_BLOCKS = { ["ternbot.hub"] = true, ["ternbot.bots"] = true }

-- Phone start: wait this long for restored panes to sync before opening a block, and give up after GIVE_UP_MS.
M.SETTLE_MS = 3000
M.GIVE_UP_MS = 15000
M.TICK_MS = 500

function M.isHubBlock(block: string?): boolean
	return block ~= nil and M.HUB_BLOCKS[block] == true
end

-- What a Bots row does when tapped: open the live OMP pane, wake a sleeping bot, or nothing.
function M.rowAction(id: string, state: string, pane: string?): string?
	if state == "sleeping" then
		return if id == "primary" then nil else "wake:" .. id
	end
	if type(pane) ~= "string" or not string.match(pane, "^%d+$") then
		return nil
	end
	return "chat:" .. id .. ":" .. pane
end

-- One phone-start tick: "done" stops seeking, "wait" ticks again, "open" opens the Bots block.
-- Never opens before restored panes had SETTLE_MS to sync, and never opens twice.
function M.phoneStart(found: boolean, opened: boolean, elapsedMs: number): "done" | "wait" | "open"
	if found or opened or elapsedMs > M.GIVE_UP_MS then
		return "done"
	end
	if elapsedMs < M.SETTLE_MS then
		return "wait"
	end
	return "open"
end

-- The browser profile for a pane: Primary's pane gets Primary's, a bot's pane its own, any
-- other pane a pane-scoped one. nil when there is no roster to tell which bot owns the pane.
function M.browserProfile(roster: any, pane: string): string?
	if type(roster) ~= "table" then
		return nil
	end
	if type(roster.primary) == "table" and tostring(roster.primary.ternPane or "") == pane then
		return "ternbot-primary"
	end
	if type(roster.bots) == "table" then
		for _, b in roster.bots do
			if tostring(b.ternPane or "") == pane then
				return tostring(b.browserProfile or ("ternbot-" .. tostring(b.id or "bot")))
			end
		end
	end
	return "ternbot-pane-" .. pane
end

return M
