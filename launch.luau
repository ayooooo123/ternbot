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

type Recent = { id: string, lastActiveAt: string? }

function M.recentFirst(a: Recent, b: Recent): boolean
	local left, right = a.lastActiveAt or "", b.lastActiveAt or ""
	return if left == right then a.id < b.id else left > right
end

function M.matches(id: string, name: string, query: string): boolean
	return query == "" or string.find(string.lower(name), query, 1, true) ~= nil
		or string.find("@" .. string.lower(id), query, 1, true) ~= nil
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

-- The browser profile for a pane: Primary's pane gets Primary's, a bot's pane its own.
-- nil (shown as unavailable) when the owner is unknown, ambiguous, or a bot claims Primary's profile.
function M.browserProfile(roster: any, pane: string): string?
	if type(roster) ~= "table" or not string.match(pane, "^%d+$") then
		return nil
	end
	local found: string? = nil
	if type(roster.primary) == "table" and tostring(roster.primary.ternPane or "") == pane then
		found = "ternbot-primary"
	end
	if type(roster.bots) == "table" then
		for _, b in roster.bots do
			if type(b) == "table" and tostring(b.ternPane or "") == pane then
				if found or type(b.id) ~= "string" or not string.match(b.id, "^[%w_-]+$") then
					return nil
				end
				local profile = if type(b.browserProfile) == "string" then b.browserProfile else "ternbot-" .. b.id
				if profile == "ternbot-primary" then
					return nil
				end
				found = profile
			end
		end
	end
	return found
end

return M
