--!strict
-- Window commands, browser profiles, links and Carly exports. The Hub runs on the host.

local HOME = tern.getenv("HOME") or ""
local BUN_BIN = tern.getenv("TERNBOT_BUN") or (if tern.runtime.os == "macos" then "/opt/homebrew/bin/bun" else "bun")
local CLI_PATH = HOME .. "/.omp/agent/ternbot/cli.ts"
local HUB = "ternbot.hub"
local HUB_CMD = 'exec "${TERNBOT_HUB_LAUNCH:-$HOME/.omp/agent/ternbot/hub-launch.sh}"'
local HUB_UNAVAILABLE = "The TernBot host plugin is not loaded on this host."
local launch = require("./launch")

local function isHubTitle(title: string): boolean
	if title == "✨ TernBot Hub" or title == "TernBot Hub" then
		return true
	end
	local state = string.match(title, "^✨ Hub · %d+ (%a+)$")
	return state == "live" or state == "working" or state == "blocked"
end

local function isHubSurface(cx: WindowCx, paneId: number): boolean
	-- Inspect only top-level layout keys, never messages or drafts.
	local tree = cx.session:surface(paneId, { depth = 1, nodes = 5 })
	if type(tree) == "table" and tree.main and tree.main.c then
		for _, child in tree.main.c do
			if child.id == "main.conversation" or child.id == "main.body" then
				return true
			end
		end
	end
	return false
end

-- Focuses an existing Hub pane or Hub/Bots plugin block in this window; never opens one.
-- cx.layout:focus acts on the calling window's own layout, so a phone never moves the Mac.
local function focusHub(cx: WindowCx): boolean
	local fallback: number? = nil
	local block: number? = nil
	-- Prefer an existing PTY TSP Hub tab (supports native iOS/Android/Web + picker & OSC 5522 paste).
	for _, pane in cx.session:panes() do
		local isPtyHub = not pane.block and (pane.program == "ternbot" or isHubTitle(pane.title))
		if isPtyHub then
			if isHubSurface(cx, pane.pane) then
				cx.layout:focus(pane.pane)
				return true
			end
			fallback = pane.pane
		elseif block == nil and launch.isHubBlock(pane.block) then
			block = pane.pane
		end
	end
	local target = fallback or block
	if target then
		cx.layout:focus(target)
		return true
	end
	return false
end

local function openOrFocusHub(cx: WindowCx): boolean
	if focusHub(cx) then
		return true
	end
	-- Open the native PTY TSP Hub on the connected host (works from Mac, iOS, Android, and Web).
	if cx.hosts and cx.hosts.terminal then
		local ok, paneId = pcall(function()
			return cx.hosts:terminal(nil, { command = HUB_CMD })
		end)
		if ok and paneId ~= nil then
			return true
		end
	end
	if cx:new_block(HUB, nil, "tab") == nil then
		cx:toast("error", "TernBot Hub is unavailable", HUB_UNAVAILABLE)
		return false
	end
	return true
end

local function nonBlank(value: any): string?
	if type(value) == "string" and string.find(value, "%S") then
		return value
	end
	return nil
end

type CliDone = (any, string, string?, WindowCx?) -> ()

local function runCli(cx: WindowCx?, argv: { string }, timeoutMs: number, done: CliDone)
	if tern.runtime.os == "ios" then
		done(nil, "", "TernBot CLI controls are unavailable on iOS.", cx)
		return
	end
	local action = argv[3]
	local started, reason = pcall(function()
		tern.process.run(argv, { timeout_ms = timeoutMs }, function(res, rcx)
			local decoded, value = pcall(tern.json.decode, res.stdout)
			local parsed: any = if decoded and type(value) == "table" then value else nil
			if res.status == 0 and parsed and parsed.ok == true then
				done(parsed, res.stdout, nil, rcx)
				return
			end
			local message = (parsed and nonBlank(parsed.error)) or nonBlank(res.stderr)
				or (if res.timed_out then action .. " timed out" else action .. " failed")
			done(nil, "", message, rcx)
		end)
	end)
	if not started then
		done(nil, "", nonBlank(reason) or ("Could not start " .. action), cx)
	end
end

local function answer(call: ExportCall, stdout: string, err: string?)
	if err then
		call:fail(err)
	else
		call:reply(stdout)
	end
end

local carlyContextCache = "TernBot: Primary + specialist bots available via plugins.ternbot.{open_hub,list_bots,send_bot,spawn_bot,wake_bot,stop_bot,sleep_bot}."
local refreshAt = 0
local refreshTimer: TimerHandle? = nil
local pendingBrowsers: { (any, WindowCx) -> () } = {}

local function cacheRoster(parsed: any)
	local parts = { "primary(" .. tostring((parsed.primary and parsed.primary.state) or "sleeping") .. ")" }
	if type(parsed.bots) == "table" then
		for _, b in parsed.bots do
			table.insert(parts, string.format("@%s[%s,%s]", tostring(b.id), tostring(b.state), tostring(b.ternSession)))
		end
	end
	local summary = "TernBot roster: " .. table.concat(parts, ", ")
		.. ". Use plugins.ternbot.{open_hub,send_bot,spawn_bot,wake_bot,stop_bot,sleep_bot,list_bots} to steer bots."
	local cutoff = utf8.offset(summary, 391)
	carlyContextCache = if cutoff then string.sub(summary, 1, cutoff - 1) else summary
end

type RosterRead = { calls: { ExportCall }?, dirty: boolean }
local currentRead: RosterRead? = nil

local function readRoster(cx: WindowCx?, call: ExportCall?)
	local previous = currentRead
	if previous then
		if not call then
			return
		end
		local calls = previous.calls
		if calls and not previous.dirty then
			table.insert(calls, call)
			return
		end
	end

	-- A full snapshot can satisfy a pending roster lookup, but not vice versa.
	local calls: { ExportCall }? = if call then { call } else nil
	local request: RosterRead = { calls = calls, dirty = false }
	currentRead = request
	local action = if call then "snapshot" else "roster"
	runCli(cx, { BUN_BIN, CLI_PATH, action }, if call then 4000 else 3000, function(parsed, stdout, err, rcx)
		if calls then
			for _, waiter in calls do
				answer(waiter, stdout, err)
			end
		end
		if currentRead ~= request then
			return
		end
		currentRead = nil
		if request.dirty then
			-- A command finished during this read. Fetch its result once, even after a burst.
			readRoster(rcx, nil)
			return
		end
		if parsed then
			cacheRoster(parsed)
			refreshAt = tern.now() + 5000
		else
			refreshAt = tern.now() + 1000
		end
		if rcx then
			for _, open in pendingBrowsers do
				open(parsed, rcx)
			end
		end
		table.clear(pendingBrowsers)
	end)
end

local function control(cx: WindowCx, argv: { string }, timeoutMs: number, call: ExportCall?): ExportWait?
	local pending = if call then call:wait(timeoutMs + 1000) else nil
	runCli(cx, argv, timeoutMs, function(_parsed, stdout, err, rcx)
		if call then
			answer(call, stdout, err)
		elseif err and rcx then
			rcx:toast("error", "TernBot", err)
		end
		if not err then
			local active = currentRead
			if active then
				active.dirty = true
			else
				readRoster(rcx, nil)
			end
		end
	end)
	return pending
end

local function wakeBot(cx: WindowCx, bot: string, call: ExportCall?): ExportWait?
	if bot == "primary" then
		return control(cx, { BUN_BIN, CLI_PATH, "spawn-primary" }, 15000, call)
	end
	return control(cx, { BUN_BIN, CLI_PATH, "wake", bot }, 15000, call)
end

-- Window plugins can ask Tern for live agent state. Remote phones use the
-- host's Bots block instead. Neither path needs to copy the conversation.
tern.command({
	id = "switch_chat",
	title = "TernBot: Switch Bot Chat",
	run = function(cx)
		if not cx.agents or not cx.pick or tern.runtime.os == "ios" or tern.runtime.os == "android" then
			cx:toast("info", "TernBot", "Open the Bots block on the connected host.")
			return
		end
		runCli(cx, { BUN_BIN, CLI_PATH, "directory" }, 5000, function(directory, _, err, window)
			if not window then return end
			if err or not directory then
				window:toast("error", "TernBot", err or "Could not read the bot list.")
				return
			end
			local agents: { [string]: AgentBlock } = {}
			for _, agent in window.agents:list() do
				if agent.state ~= "exited" then agents[tostring(agent.pane)] = agent end
			end
			local items: { PickItem } = {}
			local function add(id: string, name: string, bot: any)
				local pane = bot.ternPane
				local agent = if type(pane) == "string" then agents[pane] else nil
				if not agent then return end
				local state = if agent.state == "waiting_input" then "Needs you" elseif agent.state == "working" then "Working" else "Ready"
				table.insert(items, {
					label = name, detail = if type(agent.model) == "string" and agent.model ~= "" then state .. " · " .. agent.model else state,
					current = window.session:focused() == agent.pane, botId = id, pane = pane,
				})
			end
			add("primary", "Primary", directory.primary)
			for _, bot in directory.bots do add(bot.id, bot.name, bot) end
			if #items == 0 then
				window:toast("info", "TernBot", "No open bot chats here. Use Hub to wake a bot.")
				return
			end
			window:pick({ items = items, placeholder = "Find an open bot chat", action = "open" }):next(function(item, problem, current)
				if not current then return end
				if problem then current:toast("error", "TernBot", tostring(problem)) end
				if not item or problem then return end
				-- Recheck session identity at selection time, not just the pane number.
				control(current, { BUN_BIN, CLI_PATH, "open-chat", item.botId, item.pane, current:window_key() }, 8000, nil)
			end)
		end)
	end,
})

-- Palette: Open or focus TernBot Hub block in its own dedicated tab
tern.command({
	id = "open_hub",
	title = "TernBot: Open Hub",
	run = function(cx)
		openOrFocusHub(cx)
	end,
})

if tern.bind then
	tern.bind("cmd+shift+j", "plugin.ternbot.open_hub")
end

-- Phone and tablet: the Bots launcher is the first thing shown when the app opens.
-- window_start can fire before the host's panes sync in, so this focuses an
-- existing Hub or Bots block as soon as one appears and opens the Bots block
-- only after panes had time to sync. window_start runs once per window (not on
-- reload) and a restored Bots tab is found, so restarts never add a duplicate.
if tern.runtime.os == "android" or tern.runtime.os == "ios" then
	local request = 0
	local function refreshShortcut(cx: WindowCx)
		request += 1
		local stamp = request
		cx.hosts:send(nil, "inbox-count", { timeout_ms = 5000 }):next(function(result, err, current)
			if not current or request ~= stamp then return end
			local count = if not err and type(result) == "table" then result.pending else nil
			tern.ui.update("bots", { pending = count })
		end)
	end
	-- Older clients reject the drawer event and only mount panels on desktop.
	local hasDrawer = pcall(tern.on, "drawer", function(ev, cx)
		if ev.open then refreshShortcut(cx) end
	end)
	if hasDrawer then
		tern.ui.mount("bots", {
			ui = "shortcut", slot = "sidebar.panel", model = {},
			event = function(ev, cx)
				if ev.key ~= "bots" or ev.ev ~= "click" then return end
				for _, pane in cx.session:panes() do
					if pane.block == "ternbot.bots" and not pane.parked then
						cx.layout:focus(pane.pane)
						return
					end
				end
				if not cx:new_block("ternbot.bots", nil, "tab") then
					cx:toast("error", "Bots", HUB_UNAVAILABLE)
				end
			end,
		})
	end
	tern.on("window_start", function(startCx)
		local started = tern.now()
		local opened = false
		local function tick(cx: WindowCx?)
			if cx == nil then
				return
			end
			local step = launch.phoneStart(focusHub(cx), opened, tern.now() - started)
			if step == "open" then
				-- nil until the host half is ready; the next tick retries.
				opened = cx:new_block("ternbot.bots", nil, "tab") ~= nil
			elseif step == "done" then
				return
			end
			if not opened then
				tern.timer(launch.TICK_MS, tick)
			end
		end
		tick(startCx)
	end)
end

-- One click to the Hub from any pane (widget bar's Plugin segments).
tern.chrome.status(function(_pane)
	return { { text = "Hub", icon = "sparkle", tone = "accent", command = "plugin.ternbot.open_hub" } }
end)

-- Palette: Open Primary Thread in TernBot session
tern.command({
	id = "open_primary",
	title = "TernBot: Open Primary Thread",
	run = function(cx)
		if tern.runtime.os == "ios" then
			cx:toast("info", "TernBot", "Switch to the TernBot session to open Primary.")
			return
		end
		wakeBot(cx, "primary", nil)
	end,
})

-- Palette: Open an isolated companion Browser Block beside the focused Bot Tab
-- Each bot gets its own persistent cookie/login store (`profile = "ternbot-<id>"`).
tern.command({
	id = "open_bot_browser",
	title = "TernBot: Open Bot Browser Beside Pane",
	run = function(cx)
		local paneId = cx.session:focused()
		if not paneId or not cx.browser then
			cx:toast("warning", "TernBot", "Focus a Bot Tab first to attach a companion browser.")
			return
		end
		local paneIdStr = tostring(paneId)
		local function openWithProfile(profile: string, wcx: any)
			wcx.browser:call({
				op = "open",
				owner = paneId,
				how = "beside",
				profile = profile,
				url = "about:blank",
			}):next(function(res, err, rcx)
				if err or (res and res.error) then
					if rcx then
						rcx:toast("error", "TernBot Browser", tostring(err or (res.error and res.error.message) or "Failed to open browser"))
					end
				elseif rcx then
					rcx:toast("info", "TernBot Browser", "Opened isolated profile: " .. profile)
				end
			end)
		end

		-- Resolve the focused pane to its own bot's profile. Without a roster (iOS has no
		-- CLI, or the read failed) the bot is unknown: say so, never borrow Primary's profile.
		table.insert(pendingBrowsers, function(parsed: any, rcx: WindowCx)
			local profile = launch.browserProfile(parsed, paneIdStr)
			if profile then
				openWithProfile(profile, rcx)
			else
				rcx:toast("warning", "TernBot Browser unavailable", "Could not identify this bot, so no browser profile was opened.")
			end
		end)
		readRoster(cx, nil)
	end,
})

-- Native tab strip badging for TernBot tabs across all sessions
tern.chrome.tab_title(function(tab: TabInfo)
	local title = tab.title
	if isHubTitle(title) or string.sub(title, 1, 3) == "✨" then
		return title
	end
	return nil
end)

-- Link routing: tern-ternbot://primary, tern-ternbot://hub, tern-ternbot://wake/<id>
tern.route.link(function(req: any, cx)
	local url = type(req) == "table" and tostring(req.url or "") or tostring(req or "")
	local prefix = "tern-ternbot://"
	if string.sub(url, 1, #prefix) ~= prefix then
		return nil
	end
	local path = string.sub(url, #prefix + 1)
	if path == "hub" then
		openOrFocusHub(cx)
	elseif path == "primary" then
		wakeBot(cx, "primary", nil)
	elseif string.sub(path, 1, 5) == "wake/" then
		wakeBot(cx, string.sub(path, 6), nil)
	end
	return { handled = true }
end)

if tern.carly and tern.carly.context then
	tern.carly.context(function(_cx)
		-- Process startup itself runs on the UI thread; keep it outside Carly's 4 ms hook.
		if tern.runtime.os ~= "ios" and not currentRead and not refreshTimer and tern.now() >= refreshAt then
			refreshTimer = tern.timer(1, function(cx)
				refreshTimer = nil
				if tern.now() >= refreshAt then
					readRoster(cx, nil)
				end
			end)
		end
		return carlyContextCache
	end)
end

if tern.carly and tern.carly.export then
	tern.carly.export("open_hub", {
		sig = "open_hub() -> string",
		doc = "Focus or reopen the TernBot Hub in its own dedicated tab.",
	}, function(cx, call)
		if not openOrFocusHub(cx) then
			return call:fail(HUB_UNAVAILABLE)
		end
		return "ok"
	end)

	tern.carly.export("list_bots", {
		sig = "list_bots() -> string",
		doc = "List all registered TernBot specialist bots, Tern sessions, and live/sleeping state (JSON).",
	}, function(cx, call)
		local pending = call:wait(5000)
		readRoster(cx, call)
		return pending
	end)

	tern.carly.export("send_bot", {
		sig = "send_bot(bot: string, text: string, attachments?: { string }) -> string",
		doc = "Steer a TernBot (e.g. 'primary', 'scout') immediately over Unix socket, with optional file/image attachment paths, waking it if sleeping.",
	}, function(...: any)
		local n = select("#", ...)
		if n < 2 then
			return
		end
		local cx = select(n - 1, ...)
		local call = select(n, ...)
		local bot = if n >= 3 then select(1, ...) else nil
		local text = if n >= 4 then select(2, ...) else nil
		local attachments = if n >= 5 then select(3, ...) else nil
		local target = tostring(bot or "primary")
		local msg = if type(text) == "string" then text else ""
		local argv = { BUN_BIN, CLI_PATH, "send", target }
		local attachCount = 0
		if type(attachments) == "table" then
			for _, p in attachments do
				if type(p) == "string" and #p > 0 then
					table.insert(argv, "--attach")
					table.insert(argv, p)
					attachCount += 1
				end
			end
		end
		if #msg == 0 and attachCount == 0 then
			return call:fail("text or attachments is required")
		end
		if #msg > 0 then
			table.insert(argv, "--")
			table.insert(argv, msg)
		end
		return control(cx, argv, 15000, call)
	end)

	tern.carly.export("wake_bot", {
		sig = "wake_bot(bot: string) -> string",
		doc = "Wake a sleeping TernBot tab (or focus it if already live).",
	}, function(bot, cx, call)
		return wakeBot(cx, tostring(bot or "primary"), call)
	end)

	tern.carly.export("stop_bot", {
		sig = "stop_bot(bot: string) -> string",
		doc = "Abort the active turn on a running TernBot (and exit autoresearch cleanly).",
	}, function(bot, cx, call)
		return control(cx, { BUN_BIN, CLI_PATH, "stop", tostring(bot or "primary") }, 6000, call)
	end)

	tern.carly.export("sleep_bot", {
		sig = "sleep_bot(bot: string) -> string",
		doc = "Close a bot's Tern tab to save RAM while keeping its session history for later wake.",
	}, function(bot, cx, call)
		return control(cx, { BUN_BIN, CLI_PATH, "sleep", tostring(bot or "") }, 6000, call)
	end)

	tern.carly.export("spawn_bot", {
		sig = "spawn_bot(preset: string, name?: string, session?: string, goal?: string) -> string",
		doc = "Spawn a specialist TernBot tab in any Tern session (lab, ship, fleet, scout).",
	}, function(preset, name, session, goal, cx, call)
		local presetStr = tostring(preset or "scout")
		local nameStr = (type(name) == "string" and #name > 0) and name or presetStr
		local argv = { BUN_BIN, CLI_PATH, "spawn-preset", presetStr, nameStr }
		if type(session) == "string" and #session > 0 then
			table.insert(argv, "--session")
			table.insert(argv, session)
		end
		if type(goal) == "string" and #goal > 0 then
			table.insert(argv, goal)
		end
		return control(cx, argv, 15000, call)
	end)
end
