--!strict
local function update(ui: any, model: any)
	local count = model.pending
	ui.text("bots", if type(count) == "number" and count > 0 then `Bots · {count} pending` else "Bots")
end

return {
	mount = function(ui: any, model: any)
		ui.el("bots", "", "button")
		ui.bind("bots", "click")
		update(ui, model)
	end,
	update = update,
}
