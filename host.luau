--!strict
-- The Hub and the roster widget share the host's TernBot companion.

local ui = tern.ui
local HOME = tern.getenv("HOME") or ""
local BUN_BIN = tern.getenv("TERNBOT_BUN") or (if tern.runtime.os == "macos" then "/opt/homebrew/bin/bun" else "bun")
local CLI_PATH = HOME .. "/.omp/agent/ternbot/cli.ts"

type BotInfo = {
	id: string,
	name: string,
	icon: string,
	color: string,
	preset: string,
	role: string,
	cwd: string,
	ternSession: string,
	browserProfile: string?,
	state: string,
	ternPane: string?,
	pid: number?,
	library: { { title: string, pathOrUrl: string } }?,
}

type PrimaryInfo = {
	sessionId: string,
	cwd: string,
	ternSession: string,
	state: string,
	ternPane: string?,
}

type FeedItem = {
	id: string,
	botId: string,
	author: string,
	icon: string,
	side: string,
	text: string,
	ternSession: string,
	createdAt: string,
}

type Suggestion = {
	key: string,
	name: string,
	repo: string,
	preset: string,
	icon: string,
	cwd: string,
	sessions: number,
	reason: string,
}

type Draft = {
	text: string,
	cursor: number,
	revision: number,
}

type State = {
	primary: PrimaryInfo?,
	bots: { BotInfo },
	sessions: { string },
	feed: { FeedItem },
	feedFor: string?,
	botsTab: boolean?,
	suggestions: { Suggestion },
	lastSnapshotRaw: string,
	snapshotVersion: number,
	snapshotError: string?,
	targetSession: string,
	selected: string,
	selectionVersion: number,
	activeSheet: string?, -- nil | "spawn" | "inspect" (Manage) | "team" (narrow switcher)
	confirmDelete: string?,
	openMenu: string?,
	drafts: { [string]: Draft },
	focusedField: string,
	form: { [string]: Draft },
	newPreset: string,
	project: Suggestion?,
	busy: boolean,
	notice: string?,
	lastError: string?,
	unmounted: boolean?,
	pollTimer: any?,
}

-- Shared host summary for the cross-session chrome widget (`ternbot/roster`)
local widgetSummary = {
	live = 0,
	working = 0,
	blocked = 0,
	total = 0,
	primaryState = "sleeping",
	bots = {} :: { BotInfo },
}

local function updateWidgetFromSnapshot(primary: PrimaryInfo?, bots: { BotInfo })
	local live, working, blocked = 0, 0, 0
	for _, b in bots do
		if b.state ~= "sleeping" then
			live += 1
		end
		if b.state == "working" then
			working += 1
		elseif b.state == "blocked" then
			blocked += 1
		end
	end
	widgetSummary.live = live
	widgetSummary.working = working
	widgetSummary.blocked = blocked
	widgetSummary.total = #bots
	widgetSummary.primaryState = (primary and primary.state) or "sleeping"
	widgetSummary.bots = bots
	tern.chrome.refresh()
end

tern.chrome.widget("roster", {
	name = "TernBot Roster",
	description = "See which bots are working or need you across Tern sessions.",
	icon = "sparkle",
	render = function()
		local tone = "muted"
		local text = "TernBot"
		if widgetSummary.blocked > 0 then
			tone = "warn"
			text = string.format("%d blocked · %d live", widgetSummary.blocked, widgetSummary.live)
		elseif widgetSummary.working > 0 then
			tone = "accent"
			text = string.format("%d working · %d live", widgetSummary.working, widgetSummary.live)
		elseif widgetSummary.live > 0 or widgetSummary.primaryState ~= "sleeping" then
			tone = "ok"
			local extra = widgetSummary.primaryState ~= "sleeping" and 1 or 0
			text = string.format("%d bots live", widgetSummary.live + extra)
		end

		local rows = {}
		table.insert(rows, {
			id = "primary",
			label = "✨ Primary",
			text = widgetSummary.primaryState,
			tone = widgetSummary.primaryState == "working" and "accent" or (widgetSummary.primaryState == "idle" and "ok" or "muted"),
			actions = {
				{ id = "open_hub", label = "Hub" },
			},
		})
		for _, b in widgetSummary.bots do
			table.insert(rows, {
				id = "bot:" .. b.id,
				label = b.icon .. " " .. b.name,
				text = string.format("%s · %s", b.state, b.ternSession),
				tone = b.state == "working" and "accent" or (b.state == "blocked" and "warn" or (b.state == "idle" and "ok" or "muted")),
				actions = b.state == "sleeping"
					and { { id = "wake", label = "Wake" } }
					or { { id = "stop", label = "Stop" }, { id = "sleep", label = "Sleep" } },
			})
		end
		return {
			text = text,
			tone = tone,
			command = "plugin.ternbot.open_hub",
			card = rows,
		}
	end,
})

tern.on("widget_action", function(ev: any)
	if not ev or ev.widget ~= "roster" then
		return
	end
	local row = tostring(ev.row or "")
	local action = tostring(ev.act or ev.action or "")
	if string.sub(row, 1, 4) == "bot:" then
		local id = string.sub(row, 5)
		if action == "wake" or action == "stop" or action == "sleep" then
			tern.process.run({ BUN_BIN, CLI_PATH, action, id }, { timeout_ms = 12000 }, function()
				tern.process.run({ BUN_BIN, CLI_PATH, "snapshot" }, { timeout_ms = 4000 }, function(res)
					if res.status == 0 and res.stdout then
						local ok, parsed = pcall(tern.json.decode, res.stdout)
						if ok and type(parsed) == "table" and parsed.ok then
							updateWidgetFromSnapshot(parsed.primary, parsed.bots or {})
						end
					end
				end)
			end)
		end
	end
end)

-- Panes at least this many cells wide show the Team rail; narrower ones use the Team sheet.
local WIDE_COLS = 90
local GROUP_HEADS = { "Needs you", "Working", "Ready", "In OMP", "Sleeping", "Other" }
local STATUS = {
	blocked = "Needs you", working = "Working", idle = "Ready", native = "In OMP", sleeping = "Sleeping",
	offline = "Offline", connecting = "Connecting…",
}
local SYMBOL = { primary = "sparkle", scout = "compass", ship = "rocket", lab = "activity", fleet = "layers" }

local function formatShortTime(iso: string?): string
	if not iso or #iso < 16 then
		return ""
	end
	return string.sub(iso, 12, 16)
end

-- Convert UTF-16 code-unit offset (from Tern's native editor `edit` events) to 1-based Lua byte index.
local function utf16ToByteIndex(s: string, u16: number): number
	local target = math.max(0, math.floor(u16))
	local pos = 1
	local len = #s
	local units = 0
	while pos <= len and units < target do
		local ok, cp = pcall(utf8.codepoint, s, pos)
		if not ok or not cp then
			pos += 1
			units += 1
		else
			units += (cp > 0xFFFF) and 2 or 1
			pos = utf8.offset(s, 2, pos) or (len + 1)
		end
	end
	return pos
end

local function utf16Length(s: string): number
	local pos = 1
	local len = #s
	local units = 0
	while pos <= len do
		local ok, cp = pcall(utf8.codepoint, s, pos)
		if not ok or not cp then
			pos += 1
			units += 1
		else
			units += (cp > 0xFFFF) and 2 or 1
			pos = utf8.offset(s, 2, pos) or (len + 1)
		end
	end
	return units
end

local function applyUtf16Splice(s: string, fromU16: number, toU16: number, insertText: string): (string, number)
	local startU16 = math.max(0, math.floor(fromU16))
	local endU16 = math.max(startU16, math.floor(toU16))
	local startByte = utf16ToByteIndex(s, startU16)
	local endByte = utf16ToByteIndex(s, endU16)
	local nextStr = string.sub(s, 1, startByte - 1) .. insertText .. string.sub(s, endByte)
	local nextCursor = startU16 + utf16Length(insertText)
	return nextStr, nextCursor
end

-- Tern counts UTF-16 units, but arrow and delete keys must never stop inside a surrogate pair.
local function adjacentCursor(text: string, cursor: number, forward: boolean): number
	local byte = utf16ToByteIndex(text, cursor)
	if not forward then
		if byte == 1 then
			return 0
		end
		byte = utf8.offset(text, -1, byte) or 1
	elseif byte > #text then
		return cursor
	end
	local width = if utf8.codepoint(text, byte) > 0xFFFF then 2 else 1
	return if forward then cursor + width else cursor - width
end

local function findBot(bots: { BotInfo }, id: string): BotInfo?
	for _, b in bots do
		if b.id == id then
			return b
		end
	end
	return nil
end

local function nextUniqueName(bots: { BotInfo }, base: string): string
	local taken: { [string]: boolean } = { primary = true }
	for _, b in bots do
		taken[string.lower(b.id)] = true
	end
	if not taken[string.lower(base)] then
		return base
	end
	for i = 2, 99 do
		local cand = base .. "-" .. tostring(i)
		if not taken[string.lower(cand)] then
			return cand
		end
	end
	return base .. "-new"
end

local PRIORITY: { [string]: number } = { blocked = 1, working = 2, idle = 3, native = 4, sleeping = 5 }

local function sortByUrgency(a: BotInfo, b: BotInfo): boolean
	local pa, pb = PRIORITY[a.state] or #GROUP_HEADS, PRIORITY[b.state] or #GROUP_HEADS
	return if pa == pb then a.id < b.id else pa < pb
end

local function selectBot(s: State, id: string, allowMissing: boolean?)
	if id ~= "primary" and not allowMissing and not findBot(s.bots, id) then
		return
	end
	if s.selected ~= id then
		s.selected = id
		s.selectionVersion += 1
		s.confirmDelete = nil
	end
	if not s.drafts[id] then
		s.drafts[id] = { text = "", cursor = 0, revision = 0 }
	end
end

local function setDraft(draft: Draft, text: string, cursor: number)
	if draft.text ~= text then
		draft.revision += 1
	end
	draft.text = text
	draft.cursor = cursor
end

local function closeSheet(s: State)
	s.activeSheet = nil
	s.confirmDelete = nil
	s.openMenu = nil
	s.focusedField = "draft"
end

local function decodeResult(res: any): (any, string?)
	local ok, parsed = pcall(tern.json.decode, res.stdout or "")
	if ok and type(parsed) == "table" then
		if res.status == 0 and parsed.ok == true then
			return parsed, nil
		end
		if type(parsed.error) == "string" and #parsed.error > 0 then
			return nil, parsed.error
		end
	end
	if res.stderr and #res.stderr > 0 then
		return nil, res.stderr
	end
	return nil, "TernBot command failed"
end

local function refreshSnapshot(s: State, cx: any, forceRender: boolean?)
	if s.unmounted or s.busy then
		return
	end
	s.snapshotVersion += 1
	local version = s.snapshotVersion
	local recipient = s.selected
	tern.process.run({ BUN_BIN, CLI_PATH, "snapshot", recipient }, { timeout_ms = 4000 }, function(res)
		if s.unmounted or version ~= s.snapshotVersion then
			return
		end
		if not forceRender and not s.snapshotError and res.status == 0 and s.feedFor == recipient
			and s.lastSnapshotRaw ~= "" and res.stdout == s.lastSnapshotRaw then
			return
		end

		local parsed, err = decodeResult(res)
		if s.notice == "Syncing…" then
			s.notice = nil
		end
		if parsed and type(parsed.bots) == "table" then
			s.lastSnapshotRaw = res.stdout
			s.primary = parsed.primary
			-- This is our decoded snapshot. Order it once, not on every keystroke.
			s.bots = parsed.bots
			table.sort(s.bots, sortByUrgency)
			s.sessions = parsed.sessions or { "TernBot" }
			s.feed = parsed.feed or {}
			s.feedFor = recipient
			s.suggestions = parsed.suggestions or {}
			s.snapshotError = nil

			-- Only an authoritative roster can retire a recipient's draft.
			for id in s.drafts do
				if id ~= "primary" and not findBot(s.bots, id) then
					s.drafts[id] = nil
				end
			end
			if not s.drafts[s.selected] then
				selectBot(s, "primary")
				cx:save()
				refreshSnapshot(s, cx, true)
			end
			updateWidgetFromSnapshot(s.primary, s.bots)
		else
			s.snapshotError = err or "Invalid TernBot snapshot"
		end
		cx:render()
	end)
end

local function runCli(s: State, args: { string }, notice: string, cx: any, onSuccess: ((any) -> ())?)
	-- Never issue a command for a restored recipient before the host confirms the roster.
	if s.unmounted or s.busy or s.lastSnapshotRaw == "" then
		return
	end
	-- A poll started before this command no longer describes the current state.
	s.snapshotVersion += 1
	s.busy = true
	s.notice = notice
	s.lastError = nil
	cx:render()
	local argv = { BUN_BIN, CLI_PATH }
	for _, a in args do
		table.insert(argv, a)
	end
	tern.process.run(argv, { timeout_ms = 15000 }, function(res)
		if s.unmounted then
			return
		end
		local parsed, err = decodeResult(res)
		s.busy = false
		s.notice = nil
		s.lastError = err
		if parsed and onSuccess then
			local selection = s.selectionVersion
			onSuccess(parsed)
			if selection ~= s.selectionVersion then
				cx:save()
			end
		end
		cx:render()
		refreshSnapshot(s, cx, true)
	end)
end

-- Short labels fit a phone. A starter only fills the current empty composer.
type Starter = { label: string, text: string }
local starters: { [string]: { Starter } } = {
	primary = {
		{ label = "Today", text = "Plan today using only tasks and deadlines I’ve shared in this chat. Pick up to three priorities, the first step and any follow-ups due. Ask about missing details. Don’t open other apps or take action." },
		{ label = "Brief me", text = "Give me a three-line status update." },
		{ label = "Follow up", text = "From this chat, list what I owe people and what I’m waiting on. Draft a short follow-up for the most time-sensitive item. Don’t contact anyone." },
	},
	blocked = {
		{ label = "What’s blocked?", text = "Summarize the blocker in two lines." },
		{ label = "Options", text = "What are my options and which do you recommend?" },
	},
	working = {
		{ label = "Progress", text = "How is the task going?" },
		{ label = "Wrap up", text = "Finish the current step and summarize the result." },
	},
	lab = {
		{ label = "Next run", text = "Run the next iteration." },
		{ label = "Best result", text = "Show the best result so far." },
	},
	ship = {
		{ label = "Changes", text = "Summarize the changes you made." },
		{ label = "Verify", text = "Run the checks for your changes." },
	},
	scout = {
		{ label = "Findings", text = "Summarize the findings with file and line references." },
		{ label = "Next step", text = "What should we check next?" },
	},
	fleet = {
		{ label = "Health check", text = "Check the health of the fleet." },
		{ label = "CI status", text = "Which CI checks need attention?" },
	},
	custom = {
		{ label = "Status", text = "What is the current status?" },
		{ label = "Next step", text = "Propose the next step." },
	},
}

local function trim(text: string): string
	return (string.gsub(text, "^%s*(.-)%s*$", "%1"))
end

local function sendText(s: State, text: string, cx: BlockCx)
	if s.activeSheet or s.busy then
		return
	end
	local trimmed = trim(text)
	if trimmed == "" then
		return
	end
	local recipient = s.selected
	local target = if recipient == "primary" then s.primary else findBot(s.bots, recipient)
	if not target or target.state == "native" then
		return
	end
	local draft = s.drafts[recipient]
	local revision = draft.revision
	runCli(s, { "send", recipient, trimmed }, "Sending to @" .. recipient .. "…", cx, function()
		if draft.revision == revision and text == draft.text then
			setDraft(draft, "", 0)
		end
	end)
end

local presetOptions = {
	{ value = "scout", label = "Scout", detail = "Investigate" },
	{ value = "ship", label = "Ship", detail = "Implement" },
	{ value = "lab", label = "Lab", detail = "Experiment" },
	{ value = "fleet", label = "Fleet", detail = "Operations" },
	{ value = "custom", label = "Custom", detail = "Your instructions" },
}

local function newForm(): { [string]: Draft }
	return {
		name = { text = "", cursor = 0, revision = 0 },
		task = { text = "", cursor = 0, revision = 0 },
		role = { text = "", cursor = 0, revision = 0 },
	}
end

local function chooseTemplate(s: State, preset: string, project: Suggestion?)
	local field = s.form.name
	local previous = if s.project then s.project.name else s.newPreset
	if field.text == "" or field.text == nextUniqueName(s.bots, previous) then
		local name = nextUniqueName(s.bots, if project then project.name else preset)
		setDraft(field, name, utf16Length(name))
	end
	s.project = project
	s.newPreset = preset
end

local function createProblem(s: State): string?
	local name = trim(s.form.name.text)
	local id = string.lower(name):gsub("[^a-z0-9_%-]+", "-"):gsub("^%-+", ""):gsub("%-+$", "")
	if id == "" or string.sub(name, 1, 2) == "--" then
		return "Use a name with letters or numbers."
	elseif id == "primary" or findBot(s.bots, id) then
		return "@" .. id .. " is already in use. Choose a different name."
	elseif trim(s.form.task.text) == "--dry-run" then
		return "Describe the task instead of passing a CLI option."
	end
	return nil
end

local function submitCustomCreate(s: State, cx: BlockCx)
	if s.busy or s.activeSheet ~= "spawn" or s.openMenu or createProblem(s) then
		return
	end
	local form = s.form
	local name = trim(form.name.text)
	local task = trim(form.task.text)
	local role = trim(form.role.text)
	local argv = { "create", s.newPreset, name, "--session", s.targetSession }
	if s.project then
		table.insert(argv, "--cwd")
		table.insert(argv, s.project.cwd)
	end
	if role ~= "" then
		table.insert(argv, "--role")
		table.insert(argv, role)
	end
	-- The CLI treats role as persistent instructions and the positional text as the first prompt.
	if task ~= "" then
		table.insert(argv, task)
	end
	local selection = s.selectionVersion
	runCli(s, argv, "Creating " .. name .. "…", cx, function(parsed)
		if s.form ~= form then
			return
		end
		s.form = newForm()
		s.newPreset = "scout"
		s.project = nil
		if s.activeSheet == "spawn" then
			closeSheet(s)
			if s.selectionVersion == selection then
				selectBot(s, parsed.botId, true)
			end
		end
	end)
end

local function formInput(s: State, field: string, label: string, placeholder: string): Node
	local draft = s.form[field]
	return ui.node("field", { key = field, label = label }, {
		ui.node("input", {
			key = "new-bot-" .. field,
			aria = label,
			text = draft.text,
			cursor = draft.cursor,
			placeholder = placeholder,
			clear = not s.busy,
			readonly = s.busy,
		}),
	})
end

local function spawnSheet(s: State): Node
	local problem = createProblem(s)
	local function menu(key: string, label: string, value: string, options: { any }): Node
		return ui.node("field", { key = key, label = label }, {
			ui.node("select", {
				key = "choice", aria = label, options = options, value = value,
				open = s.openMenu == key, disabled = s.busy,
			}),
		})
	end
	local body = {
		formInput(s, "task", "First task", "Optional. What should the bot do first?"),
		menu("preset", "Preset", s.newPreset, presetOptions),
		formInput(s, "name", "Name", "Name your bot"),
	}
	local project = s.project
	if #s.suggestions > 0 or project then
		local projects: { any } = { { value = "", label = "Primary’s folder" } }
		for _, option in s.suggestions do
			table.insert(projects, { value = option.key, label = option.repo, detail = option.preset })
		end
		table.insert(body, menu("project", "Project", if project then project.key else "", projects))
	end
	table.insert(body, menu("session", "Session", s.targetSession, s.sessions))
	table.insert(body, formInput(s, "role", "Role override", "Optional. Replaces preset instructions"))
	if s.lastError or problem then
		table.insert(body, ui.text({ ui.span(s.lastError or problem or "", "error") }))
	end
	local start = if trim(s.form.task.text) == "" then "Create bot" else "Create & send"
	return ui.col({
		ui.node("overlay", {
			key = "spawn-sheet", head = "New bot", modal = true, size = "md",
			["end"] = "layer.spawn-sheet.close-spawn",
			foot = "layer.spawn-sheet.create-actions",
			actions = { outside = "sheet:close" },
		}, {
			ui.button("Close", { key = "close-spawn", variant = "quiet", actions = { click = "sheet:close" } }),
			ui.node("col", { key = "form", gap = "md" }, body),
			ui.node("row", { key = "create-actions", justify = "end" }, {
				ui.button(start, {
					key = "submit-custom-bot", variant = "primary", busy = s.busy,
					disabled = s.busy or problem ~= nil, actions = { click = "create_submit" },
				}),
			}),
		}),
	})
end

local function portrait(preset: string, state: string): Node
	return ui.el("div", { class = "tb-portrait tb-" .. preset }, {
		ui.node("icon", { name = SYMBOL[preset] or "user" }),
		ui.el("span", { class = "tb-presence tb-" .. state }),
	})
end

local function chatAction(id: string, state: string, pane: string?): string?
	if state == "sleeping" or type(pane) ~= "string" or not string.match(pane, "^%d+$") then
		return nil
	end
	return "chat:" .. id .. ":" .. pane
end

local function member(s: State, id: string, name: string, preset: string, state: string, session: string, pane: string?): Node
	local open = if s.botsTab then chatAction(id, state, pane) else nil
	local directory = s.botsTab and s.activeSheet == "team"
	local selected = s.selected == id and not directory
	local draft = s.drafts[id]
	local hasDraft = draft and draft.text ~= ""
	local label = if open then "Open " .. name .. " in OMP" else name .. " · @" .. id
	local detail = if id == "primary" then (STATUS[state] or state) .. " · " .. session else session
	if open and directory then
		detail = "Open in OMP · " .. detail
	end
	local contact = ui.el("button", {
		key = "contact-" .. id, class = if selected then "tb-member tb-selected" else "tb-member",
		title = label, aria = label .. " · " .. (STATUS[state] or state) .. " · " .. session,
		attrs = if open then { ["aria-disabled"] = s.busy } else { ["aria-pressed"] = selected },
		actions = if open and s.busy then nil else { click = open or "select:" .. id },
	}, {
		portrait(preset, state),
		ui.el("div", { class = "tb-label" }, {
			ui.el("span", { class = "tb-name", text = name }),
			ui.el("span", {
				class = if hasDraft then "tb-detail tb-draft" else "tb-detail",
				text = if hasDraft then "Draft" else detail,
			}),
		}),
	})
	if not open or state == "native" then
		return contact
	end
	local quick = if hasDraft then "Continue draft for " .. name else "Quick reply to " .. name
	return ui.node("row", { key = "route-" .. id, role = "tb-route", gap = "none", align = "center" }, {
		contact,
		ui.button(if directory then "Reply" else "", {
			key = "quick-" .. id, icon = "message", title = quick, aria = quick, variant = "quiet",
			shrink = 0, actions = { click = "select:" .. id },
		}),
	})
end

local function teamNav(s: State): Node
	local primary = s.primary
	local nodes = { member(s, "primary", "Primary", "primary", if primary then primary.state else "sleeping",
		if primary then primary.ternSession else "TernBot", if primary then primary.ternPane else nil) }
	local last = 0
	for _, bot in s.bots do
		local group = PRIORITY[bot.state] or #GROUP_HEADS
		if group ~= last then
			last = group
			table.insert(nodes, ui.el("div", {
				key = "status-" .. group, class = if group == 1 then "tb-group tb-important" else "tb-group",
				text = GROUP_HEADS[group],
			}))
		end
		table.insert(nodes, member(s, bot.id, bot.name, bot.preset, bot.state, bot.ternSession, bot.ternPane))
	end
	return ui.node("col", { key = "team-nav", gap = "none" }, nodes)
end

local function newBotButton(s: State): Node
	return ui.button("New bot", {
		key = "new-bot", icon = "plus", disabled = s.busy, actions = { click = "sheet:spawn" },
	})
end

local function rail(s: State): Node
	return ui.node("col", { key = "team", role = "tb-rail", gap = "none", shrink = 0 }, {
		ui.node("row", { key = "head", role = "tb-heading", justify = "between" }, {
			ui.el("span", { text = "Team", class = "tb-title" }),
			ui.el("span", { text = tostring(#s.bots + 1), class = "tb-count" }),
		}),
		ui.node("scroll", { key = "contacts", grow = 1, basis = 0 }, { teamNav(s) }),
	})
end

-- Cycle in roster order; the last blocked conversation wraps to the first.
local function nextReview(s: State): Node?
	local ids: { string } = {}
	if s.primary and s.primary.state == "blocked" then
		table.insert(ids, "primary")
	end
	for _, b in s.bots do
		if b.state ~= "blocked" then
			break
		end
		table.insert(ids, b.id)
	end
	local current = table.find(ids, s.selected)
	local count = #ids - (if current then 1 else 0)
	if count == 0 then
		return nil
	end
	local id = ids[(current or 0) % #ids + 1]
	local bot = findBot(s.bots, id)
	local name = if bot then bot.name else "Primary"
	return ui.el("button", {
		key = "review", class = "tb-review", title = "Review " .. name, actions = { click = "select:" .. id },
	}, {
		ui.node("icon", { name = "bell" }),
		ui.el("span", { class = "tb-review-name", text = if count == 1 then name else count .. " bots" }),
		ui.el("span", { class = "tb-review-reason", text = if count == 1 then "needs you" else "need you" }),
		ui.el("span", { class = "tb-review-next", text = if count == 1 then "Review" else "Next" }),
		ui.node("icon", { name = "chev-r" }),
	})
end

local function heading(s: State, cols: number, name: string, preset: string, state: string, session: string, pane: string?): Node
	local connected = s.lastSnapshotRaw ~= ""
	local switcher = connected and cols < WIDE_COLS
	local status = STATUS[state] or state
	local identity = {
		portrait(preset, state),
		ui.el("div", { class = "tb-label" }, {
			ui.el("span", { class = "tb-name", text = name }),
			ui.el("span", { class = "tb-detail", text = if not connected or cols < 45 then status else status .. " · " .. session }),
		}),
	}
	if switcher then
		table.insert(identity, ui.node("icon", { name = "chev" }))
	end
	local items = {
		ui.el(if switcher then "button" else "div", {
			key = "identity", class = "tb-identity", grow = 1, basis = 0, title = name .. " · @" .. s.selected,
			aria = if switcher then "Switch bot · " .. name else name,
			actions = if switcher then { click = "sheet:team" } else nil,
		}, identity),
	}
	if connected then
		local asleep = state == "sleeping"
		local act = if asleep then (if s.selected == "primary" then "spawn:primary" else "wake:" .. s.selected)
			else chatAction(s.selected, state, pane)
		if act then
			local hint = if asleep then "Wake " .. name else "Open the full chat in OMP"
			table.insert(items, ui.button(if asleep then "Wake" elseif cols < 45 then "" else "Full chat", {
				key = "full", icon = if asleep then "power" else "open", variant = "quiet",
				disabled = s.busy, shrink = 0, title = hint, aria = hint, actions = { click = act },
			}))
		end
		table.insert(items, ui.button("", {
			key = "manage", icon = "more", variant = "quiet", title = "Manage " .. name,
			aria = "Manage " .. name, shrink = 0, actions = { click = "sheet:inspect" },
		}))
	end
	return ui.node("row", { key = "head", role = "tb-heading", gap = "xs" }, items)
end

local function thread(s: State, recipient: string, name: string, state: string, wide: boolean): Node
	local messages: { Node } = {}
	local previous: string? = nil
	for _, item in s.feed do
		if item.botId == s.selected then
			local author = if item.side == "end" then "You" else item.author
			table.insert(messages, ui.node("message", {
				key = "message-" .. item.id, variant = "auto", side = item.side, author = author,
				time = formatShortTime(item.createdAt), continued = previous == author,
			}, { ui.md(item.text, { run = false }) }))
			previous = author
		end
	end
	if #messages == 0 then
		local title, text = "Start a conversation", "Choose a starter or write a message below."
		if s.lastSnapshotRaw == "" then
			title = if s.snapshotError then "No connection" else "Getting your team…"
			text = s.snapshotError or "You can write a draft while you wait."
		elseif s.feedFor ~= s.selected then
			title, text = if s.snapshotError then "Messages unavailable" else "Loading messages…", name
		elseif state == "native" then
			title, text = "Continue in OMP", "Quick replies are offline. Use the existing tab in Tern."
		elseif state == "sleeping" then
			title, text = "This bot is asleep", "Send a message to wake it."
		elseif state == "blocked" then
			title, text = "Waiting for you", "Open the full chat to see the question."
		elseif state == "working" then
			title, text = "Work in progress", "Open the full chat for live output."
		end
		local empty = {
			ui.node("icon", { name = "message" }),
			ui.el("div", { class = "tb-title", text = title }),
			ui.el("div", { class = "tb-copy", text = text }),
		}
		if state == "offline" then
			table.insert(empty, ui.button("Retry", {
				key = "retry-sync", variant = "primary", actions = { click = "retry_sync" },
			}))
		elseif not wide and #s.bots == 0 and s.lastSnapshotRaw ~= "" then
			table.insert(empty, newBotButton(s))
		end
		return ui.node("scroll", { key = recipient .. "empty", role = "tb-empty", grow = 1, basis = 0 }, {
			ui.el("div", { class = "tb-intro" }, empty),
		})
	end
	return ui.node("scroll", {
		key = recipient .. "chat", role = "tb-thread", stick = "end", grow = 1, basis = 0,
		aria = "Recent messages with " .. name, noun = { "message", "messages" },
	}, messages)
end

local function composer(s: State, cx: BlockCx, recipient: string, name: string, state: string, preset: string): Node
	local draft = s.drafts[s.selected]
	local idle = draft.text == ""
	local dock: { Node } = {}
	if s.notice then
		table.insert(dock, ui.node("shimmer", { key = "progress", text = s.notice }))
	elseif state == "native" then
		table.insert(dock, ui.text({ ui.span("Draft only · Reply in the OMP tab", "muted") }))
	elseif idle and cx.rows >= 22 and s.lastSnapshotRaw ~= "" then
		local group = if starters[state] then state elseif starters[preset] then preset else "custom"
		local shortcuts: { Node } = {}
		for index, starter in starters[group] do
			table.insert(shortcuts, ui.button(starter.label, {
				key = "starter-" .. index, title = starter.text,
				actions = { click = "draft:" .. group .. ":" .. index },
			}))
		end
		table.insert(dock, ui.node("row", { key = recipient .. "quick-starters", role = "tb-starters", gap = "sm" }, shortcuts))
	end
	local connected = s.lastSnapshotRaw ~= ""
	local available = connected and state ~= "native" and not s.busy and not s.activeSheet
	local prompt = if not connected or state == "native" then "Draft for " elseif state == "sleeping" then "Wake and message " else "Message "
	table.insert(dock, ui.node("editor", {
		key = recipient .. "quick-reply", role = "tb-entry", maxLines = if cx.rows < 22 then 2 else 5,
		text = draft.text, cursor = draft.cursor,
		placeholder = if utf8.len(name) > 18 then (if state == "sleeping" then "Send to wake…" else "Write a message…") else prompt .. name .. "…",
		aria = prompt .. name, sendable = available, readonly = s.activeSheet ~= nil,
		buttons = {
			{ act = "send_draft", icon = "arrow-up", title = "Send to " .. name, variant = "primary",
				disabled = not available or idle },
		},
	}))
	local body = ui.node("col", { key = "compose", role = "tb-composer", gap = "sm", grow = 1, basis = 0 }, dock)
	if cx.cols < WIDE_COLS or not connected then
		return ui.col({ body })
	end
	return ui.col({
		ui.node("row", { gap = "none" }, {
			ui.el("div", { class = "tb-rail-foot" }, { newBotButton(s) }),
			body,
		}),
	})
end

local features: { "edit" | "send" | "undo" } = { "edit", "send" }
local hub: BlockDef<State> = {
	mode = "screen",
	font = "sans",
	features = features,

	title = function(s: State): string
		local live, working, blocked = 0, 0, 0
		if s.primary and s.primary.state ~= "sleeping" then
			live += 1
			if s.primary.state == "working" then
				working += 1
			elseif s.primary.state == "blocked" then
				blocked += 1
			end
		end
		for _, b in s.bots do
			if b.state ~= "sleeping" then
				live += 1
			end
			if b.state == "working" then
				working += 1
			elseif b.state == "blocked" then
				blocked += 1
			end
		end
		if blocked > 0 then
			return string.format("✨ Hub · %d blocked", blocked)
		elseif working > 0 then
			return string.format("✨ Hub · %d working", working)
		elseif live > 0 then
			return string.format("✨ Hub · %d live", live)
		end
		return "✨ TernBot Hub"
	end,

	init = function(cx, _args, saved)
		local s: State = {
			primary = nil,
			bots = {},
			sessions = { "TernBot" },
			feed = {},
			suggestions = {},
			lastSnapshotRaw = "",
			snapshotVersion = 0,
			snapshotError = nil,
			targetSession = (saved and saved.targetSession) or "TernBot",
			selected = "primary",
			selectionVersion = 0,
			activeSheet = nil,
			confirmDelete = nil,
			openMenu = nil,
			drafts = {},
			focusedField = "draft",
			form = newForm(),
			newPreset = "scout",
			project = nil,
			busy = false,
			notice = "Syncing…",
			lastError = nil,
			unmounted = false,
		}
		selectBot(s, (saved and saved.selected) or "primary", true)
		refreshSnapshot(s, cx, true)
		local function schedulePoll()
			s.pollTimer = tern.timer(4000, function()
				if s.unmounted then
					return
				end
				if not s.busy then
					refreshSnapshot(s, cx, false)
				end
				schedulePoll()
			end)
		end
		schedulePoll()
		return s
	end,

	unmount = function(s: State)
		s.unmounted = true
		if s.pollTimer and s.pollTimer.cancel then
			pcall(function()
				s.pollTimer:cancel()
			end)
		end
	end,

	resize = function(s: State, cols: number, _rows: number, _cx)
		-- The rail replaces the Team sheet once the pane is wide enough.
		if cols >= WIDE_COLS and s.activeSheet == "team" then
			closeSheet(s)
		end
	end,

	view = function(s: State, cx)
		local okView, resView = pcall(function(): BlockView
		local mainNodes: { Node } = {}
		local connected = s.lastSnapshotRaw ~= ""
		local wide = connected and cx.cols >= WIDE_COLS
		local selectedBot = findBot(s.bots, s.selected)
		local recipientKey = "recipient-" .. tostring(s.selectionVersion) .. "-"
		local selectedState = if not connected then (if s.snapshotError then "offline" else "connecting")
			elseif selectedBot then selectedBot.state
			elseif s.selected == "primary" and s.primary then s.primary.state else "sleeping"
		local selectedName = if selectedBot then selectedBot.name elseif s.selected == "primary" then "Primary" else "@" .. s.selected
		local selectedSession = if selectedBot then selectedBot.ternSession elseif s.primary then s.primary.ternSession else "TernBot"
		local selectedPreset = if selectedBot then selectedBot.preset else "primary"
		local errorText = s.lastError or s.snapshotError
		if errorText and connected then
			local errActs: { any } = {}
			if s.snapshotError and not s.lastError then
				table.insert(errActs, ui.button("Retry", {
					key = "retry-sync",
					size = "sm",
					disabled = s.busy,
					actions = { click = "retry_sync" },
				}))
			end
			table.insert(errActs, ui.button("Dismiss", {
				key = "dismiss-err",
				size = "sm",
				variant = "quiet",
				actions = { click = "clear_error" },
			}))
			table.insert(
				mainNodes,
				ui.node("card", {
					key = "error-banner",
					tone = "error",
					head = s.lastError and "Action failed" or "Sync failed",
					["end"] = "main.error-banner.err-acts",
				}, {
					ui.node("row", { key = "err-acts", gap = "sm" }, errActs),
					ui.text({ ui.span(errorText, "muted") }),
				})
			)
		end

		if s.botsTab and s.activeSheet == "team" and connected and not wide then
			table.insert(mainNodes, ui.node("row", { key = "head", role = "tb-heading", justify = "between" }, {
				ui.el("span", { text = if s.busy and s.notice then s.notice else "Bots", class = "tb-title" }),
				newBotButton(s),
			}))
			table.insert(mainNodes, ui.node("scroll", {
				key = "contacts", role = "tb-directory", grow = 1, basis = 0, aria = "Bots",
			}, { teamNav(s) }))
			return { main = ui.node("col", { gap = "sm", grow = 1 }, mainNodes) }
		end

		local selectedPane = if selectedBot then selectedBot.ternPane elseif s.selected == "primary" and s.primary then s.primary.ternPane else nil
		local conversation = { heading(s, cx.cols, selectedName, selectedPreset, selectedState, selectedSession, selectedPane) }
		if not wide then
			local review = nextReview(s)
			if review then
				table.insert(conversation, review)
			end
		end
		table.insert(conversation, thread(s, recipientKey, selectedName, selectedState, wide))
		local body = ui.node("col", {
			key = "conversation", role = "tb-convo", gap = "none", grow = 1,
			basis = if wide then 0 else nil,
		}, conversation)
		if wide then
			table.insert(mainNodes, ui.node("row", {
				key = "body", role = "tb-wide", align = "stretch", gap = "none", grow = 1,
			}, { rail(s), body }))
		else
			table.insert(mainNodes, body)
		end
		local dock = composer(s, cx, recipientKey, selectedName, selectedState, selectedPreset)
		local layerNode: any = nil
		if s.activeSheet == "spawn" then
			layerNode = spawnSheet(s)
		elseif s.activeSheet == "inspect" then
			local sheetBody: { Node } = {
				ui.el("div", { class = "tb-profile" }, {
					portrait(selectedPreset, selectedState),
					ui.el("div", { class = "tb-label" }, {
						ui.el("div", { class = "tb-profile-name", text = selectedName }),
						ui.el("div", { class = "tb-detail", text = "@" .. s.selected }),
					}),
				}),
				ui.kv({
					{ "Status", STATUS[selectedState] or selectedState },
					{ "Session", selectedSession },
					{ "Folder", selectedBot and selectedBot.cwd or ((s.primary and s.primary.cwd) or "—") },
				}),
			}
			if selectedBot then
				local sb = selectedBot :: BotInfo
				local manageBtns: { Node } = {
					ui.button("Browser", {
						key = "browser", icon = "globe", disabled = s.busy, actions = { click = "browser:" .. sb.id },
					}),
				}
				if sb.state ~= "sleeping" and sb.state ~= "native" then
					table.insert(manageBtns, ui.button("Stop", {
						key = "stop", icon = "stop", disabled = s.busy, actions = { click = "stop:" .. sb.id },
					}))
					table.insert(manageBtns, ui.button("Sleep", {
						key = "sleep", icon = "moon", disabled = s.busy, actions = { click = "sleep:" .. sb.id },
					}))
				end
				table.insert(sheetBody, ui.node("row", { key = "controls", gap = "sm", wrap = true }, manageBtns))
				if sb.browserProfile then
					table.insert(sheetBody, ui.kv({ { "Browser profile", sb.browserProfile } }))
				end
			end

			if selectedBot then
				local library = selectedBot.library or {}
				local libItems: { any } = {}
				for i, entry in ipairs(library) do
					table.insert(libItems, ui.node("item", { key = "lib-" .. i, label = entry.title, detail = entry.pathOrUrl }))
				end
				table.insert(
					sheetBody,
					ui.node("section", { key = "insp-library", head = string.format("Library (%d)", #library) }, {
						ui.node("list", {
							key = "lib-list",
							empty = { ui.span("No library entries yet.", "muted") },
						}, libItems),
					})
				)
				if selectedBot.role and #selectedBot.role > 0 then
					table.insert(
						sheetBody,
						ui.node("section", {
							key = "insp-role",
							head = "Role",
							collapsible = true,
							collapsed = true,
						}, {
							ui.text({ ui.span(selectedBot.role, "muted") }),
						})
					)
				end
			end

			if selectedBot then
				local id = selectedBot.id
				if s.confirmDelete == id then
					table.insert(sheetBody, ui.node("card", { key = "confirm", tone = "error", head = "Delete this bot?" }, {
						ui.text("This removes the bot and closes its tab."),
						ui.node("row", { gap = "sm", wrap = true }, {
							ui.button("Cancel", { actions = { click = "cancel_delete" } }),
							ui.button("Delete bot", { variant = "danger", disabled = s.busy, actions = { click = "delete:" .. id } }),
						}),
					}))
				else
					table.insert(sheetBody, ui.node("row", { key = "danger" }, {
						ui.button("Delete bot…", {
							icon = "trash", variant = "quiet", disabled = s.busy, actions = { click = "confirm_delete:" .. id },
						}),
					}))
				end
			end
			layerNode = ui.col({
				ui.node("overlay", {
					key = "inspect-sheet",
					size = "md",
					modal = true,
					head = "Manage bot",
					["end"] = "layer.inspect-sheet.close-inspect",
					actions = { outside = "sheet:close" },
				}, {
					ui.button("Done", {
						key = "close-inspect",
						size = "sm",
						variant = "quiet",
						actions = { click = "sheet:close" },
					}),
					ui.node("col", { key = "manage-body", gap = "md" }, sheetBody),
				}),
			})
		elseif s.activeSheet == "team" and connected and not wide then
			layerNode = ui.col({
				ui.node("overlay", {
					key = "team-sheet",
					side = "bottom",
					size = 0.8,
					modal = true,
					head = "Team",
					["end"] = "layer.team-sheet.team-acts",
					actions = { outside = "sheet:close" },
				}, {
					ui.node("row", { key = "team-acts", gap = "xs" }, {
						newBotButton(s),
						ui.button("Done", { key = "close-team", variant = "quiet", actions = { click = "sheet:close" } }),
					}),
					teamNav(s),
				}),
			})
		end

		local result: any = {
			main = ui.node("col", { gap = "sm", grow = 1 }, mainNodes),
			dock = dock,
		}
		if layerNode then
			result.layer = layerNode
		end
		return result
		end)
		if not okView then
			return {
				main = ui.col({
					ui.text({ ui.span("HUB VIEW ERROR: " .. tostring(resView), "error") }),
				}),
			}
		end
		return resView
	end,

	event = function(s: State, ev: any, cx)
		if s.unmounted then
			return
		end
		local kind = ev.ev or ev.type
		-- Native edits and sends can arrive after their recipient left the dock.
		local source = tostring(ev.id or "")
		local selection = string.match(source, "^recipient%-(%d+)%-quick%-")
			or string.match(source, "%.recipient%-(%d+)%-quick%-")
		if selection and tonumber(selection) ~= s.selectionVersion then
			return
		end
		local draft = s.drafts[s.selected]

		if s.activeSheet and selection then
			return
		end
		local field = string.match(source, "%.new%-bot%-(%w+)$")
		if field then
			if s.activeSheet ~= "spawn" or s.busy or not s.form[field] then
				return
			end
			s.focusedField = field
			if kind == "focus" then
				cx:frame({ { "focus", source } })
				return
			elseif kind == "action" and ev.act == "clear" then
				setDraft(s.form[field], "", 0)
				cx:render()
				return
			end
		elseif kind == "change" or kind == "toggle" then
			if s.activeSheet ~= "spawn" or s.busy then
				return
			end
			local key = string.match(source, "%.form%.(%w+)%.choice$")
			if kind == "toggle" then
				s.openMenu = if ev.open then key else nil
			elseif type(ev.value) == "string" then
				s.openMenu = nil
				if key == "session" then
					s.targetSession = ev.value
				elseif key == "preset" then
					chooseTemplate(s, ev.value, s.project)
				elseif key == "project" then
					if ev.value == "" then
						chooseTemplate(s, s.newPreset, nil)
					else
						for _, sug in s.suggestions do
							if sug.key == ev.value then
								chooseTemplate(s, sug.preset, sug)
								break
							end
						end
					end
				end
			end
			cx:render()
			return
		end

		if kind == "action" then
			local name = tostring(ev.act or ev.name or "")
			if string.sub(name, 1, 6) == "draft:" then
				local group, index = string.match(name, "^draft:(%w+):(%d+)$")
				local starter = group and starters[group] and starters[group][tonumber(index) or 0]
				if starter and not s.activeSheet and not s.busy and draft.text == "" then
					setDraft(draft, starter.text, utf16Length(starter.text))
					cx:render()
				end
				return
			elseif name == "send_draft" then
				sendText(s, draft.text, cx)
				return
			elseif name == "clear_error" then
				s.lastError = nil
				s.snapshotError = nil
				cx:render()
				return
			elseif name == "retry_sync" then
				s.snapshotError = nil
				s.notice = "Syncing…"
				cx:render()
				refreshSnapshot(s, cx, true)
				return
			elseif name == "sheet:team" then
				s.activeSheet = "team"
				s.confirmDelete = nil
				s.openMenu = nil
				cx:render()
				return
			elseif name == "sheet:spawn" and not s.busy then
				s.activeSheet = "spawn"
				s.lastError = nil
				s.openMenu = nil
				chooseTemplate(s, s.newPreset, s.project)
				s.focusedField = "task"
				cx:render()
				return
			elseif name == "sheet:inspect" then
				s.activeSheet = "inspect"
				s.confirmDelete = nil
				s.openMenu = nil
				cx:render()
				return
			elseif name == "sheet:close" then
				closeSheet(s)
				cx:render()
				return
			elseif name == "cancel_delete" then
				s.confirmDelete = nil
				cx:render()
				return
			elseif string.sub(name, 1, 15) == "confirm_delete:" then
				s.confirmDelete = string.sub(name, 16)
				cx:render()
				return
			elseif string.sub(name, 1, 7) == "select:" then
				if s.activeSheet and s.activeSheet ~= "team" then
					return
				end
				local before = s.selected
				selectBot(s, string.sub(name, 8))
				closeSheet(s)
				cx:render()
				if before ~= s.selected then
					refreshSnapshot(s, cx, true)
				end
				return
			elseif s.busy then
				return
			elseif string.sub(name, 1, 7) == "delete:" then
				local id = string.sub(name, 8)
				if s.activeSheet ~= "inspect" or id ~= s.selected or s.confirmDelete ~= id then
					return
				end
				closeSheet(s)
				runCli(s, { "delete", id }, "Removing @" .. id .. "…", cx, function()
					if s.selected == id then
						selectBot(s, "primary")
					end
					s.drafts[id] = nil
				end)
				return
			elseif name == "create_submit" then
				submitCustomCreate(s, cx)
				return
			elseif string.sub(name, 1, 5) == "chat:" then
				if s.activeSheet and s.activeSheet ~= "team" then
					return
				end
				local id, pane = string.match(name, "^chat:([%w_-]+):(%d+)$")
				if id and pane then
					local args = { "open-chat", id, pane }
					if type(ev.window) == "string" then
						table.insert(args, ev.window)
					end
					runCli(s, args, "Opening OMP…", cx)
				end
				return
			elseif name == "spawn:primary" then
				closeSheet(s)
				runCli(s, { "spawn-primary" }, "Opening Primary…", cx)
				return
			elseif string.sub(name, 1, 5) == "wake:" then
				local id = string.sub(name, 6)
				closeSheet(s)
				runCli(s, { "wake", id }, "Opening @" .. id .. "…", cx)
				return
			elseif string.sub(name, 1, 5) == "stop:" then
				local id = string.sub(name, 6)
				closeSheet(s)
				runCli(s, { "stop", id }, "Stopping @" .. id .. "…", cx)
				return
			elseif string.sub(name, 1, 6) == "sleep:" then
				local id = string.sub(name, 7)
				closeSheet(s)
				runCli(s, { "sleep", id }, "Sleeping @" .. id .. "…", cx)
				return
			elseif string.sub(name, 1, 8) == "browser:" then
				local id = string.sub(name, 9)
				closeSheet(s)
				runCli(s, { "browser", id }, "Opening browser for @" .. id .. "…", cx)
				return
			end
		elseif kind == "send" then
			sendText(s, tostring(ev.text or draft.text), cx)
			return
		elseif kind == "edit" then
			if s.activeSheet and not field then
				return
			end
			local target = if field then s.form[field] else draft
			if type(ev.text) == "string" and type(ev.from) == "number" and type(ev.to) == "number" then
				if ev.len and ev.len ~= utf16Length(target.text) then
					return
				end
				local updated, cursor = applyUtf16Splice(target.text, ev.from, ev.to, ev.text)
				setDraft(target, updated, ev.cursor or cursor)
			elseif type(ev.text) == "string" then
				setDraft(target, ev.text, utf16Length(ev.text))
			end
			cx:render()
			return
		elseif kind == "focus" and not s.activeSheet and string.find(source, "quick%-reply") then
			s.focusedField = "draft"
			cx:frame({ { "focus", source } })
		end
	end,

	key = function(s: State, k: any, cx)
		if not k or s.unmounted then
			return false
		end
		local kname = tostring(k.name or "")
		local draft = s.drafts[s.selected]

		-- Layered Escape: cancel delete confirm -> close select -> close sheet -> clear error
		if kname == "escape" then
			if s.confirmDelete then
				s.confirmDelete = nil
				return true
			elseif s.openMenu then
				s.openMenu = nil
				return true
			elseif s.activeSheet then
				closeSheet(s)
				return true
			elseif s.lastError or (s.snapshotError and s.lastSnapshotRaw ~= "") then
				s.lastError = nil
				s.snapshotError = nil
				return true
			end
			return false
		end

		-- Tab / Shift+Tab walks the team in rail order when no sheet is open and the draft is empty
		if kname == "tab" and s.activeSheet == nil and #draft.text == 0 then
			local ids: { string } = { "primary" }
			for _, b in s.bots do
				table.insert(ids, b.id)
			end
			if #ids > 1 then
				local idx = 1
				for i, id in ids do
					if id == s.selected then
						idx = i
						break
					end
				end
				if k.shift then
					idx = idx > 1 and (idx - 1) or #ids
				else
					idx = idx < #ids and (idx + 1) or 1
				end
				selectBot(s, ids[idx])
				refreshSnapshot(s, cx, true)
				return true
			end
			return false
		end

		local creating = s.activeSheet == "spawn"
		if (s.activeSheet and not creating) or s.openMenu or (creating and s.busy) then
			return false
		end
		local field = if creating then s.form[s.focusedField] else draft
		if not field then
			return false
		end
		local function getField(): (string, number)
			return field.text, field.cursor
		end
		local function setField(val: string, cur: number)
			setDraft(field, val, cur)
		end

		if kname == "enter" then
			if not creating and k.shift then
				setDraft(draft, applyUtf16Splice(draft.text, draft.cursor, draft.cursor, "\n"))
			elseif not creating then
				sendText(s, draft.text, cx)
			elseif k.meta or k.ctrl then
				submitCustomCreate(s, cx)
			end
			return true
		elseif kname == "backspace" then
			local val, cur = getField()
			if cur > 0 then
				local nextVal, nextCur = applyUtf16Splice(val, adjacentCursor(val, cur, false), cur, "")
				setField(nextVal, nextCur)
				return true
			end
			return false
		elseif kname == "delete" then
			local val, cur = getField()
			if cur < utf16Length(val) then
				local nextVal, nextCur = applyUtf16Splice(val, cur, adjacentCursor(val, cur, true), "")
				setField(nextVal, nextCur)
				return true
			end
			return false
		elseif kname == "left" then
			local val, cur = getField()
			if cur > 0 then
				setField(val, adjacentCursor(val, cur, false))
				return true
			end
			return false
		elseif kname == "right" then
			local val, cur = getField()
			if cur < utf16Length(val) then
				setField(val, adjacentCursor(val, cur, true))
				return true
			end
			return false
		elseif kname == "home" then
			local val, _ = getField()
			setField(val, 0)
			return true
		elseif kname == "end" then
			local val, _ = getField()
			setField(val, utf16Length(val))
			return true
		elseif kname == "space" then
			local val, cur = getField()
			local nextVal, nextCur = applyUtf16Splice(val, cur, cur, " ")
			setField(nextVal, nextCur)
			return true
		elseif type(k.text) == "string" and #k.text > 0 and not k.ctrl and not k.meta and not k.alt then
			local clean = string.gsub(k.text, "[\r\n]+", " ")
			local val, cur = getField()
			local nextVal, nextCur = applyUtf16Splice(val, cur, cur, clean)
			setField(nextVal, nextCur)
			return true
		end
		return false
	end,

	save = function(s: State)
		return { selected = s.selected, targetSession = s.targetSession, browsing = s.botsTab and s.activeSheet == "team" }
	end,
}

tern.block.define("hub", hub)

-- Remote clients get manifest blocks from the host, not its window commands.
local bots: BlockDef<State> = table.clone(hub)
bots.init = function(cx, args, saved)
	local s = hub.init(cx, args, saved)
	s.botsTab = true
	if cx.cols < WIDE_COLS and (not saved or saved.browsing) then
		s.activeSheet = "team"
	end
	return s
end
bots.title = function(s)
	if s.activeSheet == "team" then
		return "Bots"
	end
	local bot = findBot(s.bots, s.selected)
	return "Bots · " .. (if bot then bot.name elseif s.selected == "primary" then "Primary" else "@" .. s.selected)
end
tern.block.define("bots", bots)
