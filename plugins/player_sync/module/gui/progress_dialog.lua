local create_dialog_frame = require("modules/player_sync/gui/dialog_frame")

-- Show inventory download progressbar
local progress_dialog = {}

--- @param player LuaPlayer
--- @param progress number
--- @param total number
function progress_dialog.create(player, progress, total)
	local frame, content = create_dialog_frame(
		player, "player_sync_progress", "player_sync_progress_dialog_content", "Player sync"
	)

	local p1 = content.add {
		type = "label",
		caption = "Downloading inventory chunk " .. progress .. " / " .. total,
	}
	p1.style.single_line = false
	p1.style.bottom_margin = 8

	local progressbar = content.add {
		type = "progressbar",
		value = progress / total,
	}
	progressbar.style.width = 376 -- inside_shallow_frame_with_padding has 12px padding on each side

	frame.force_auto_center()
	player.opened = frame
end

--- @param player LuaPlayer
function progress_dialog.remove(player)
	if player.gui.screen.player_sync_progress then
		player.gui.screen.player_sync_progress.destroy()
	end
end

--- @param player LuaPlayer
--- @param progress number
--- @param total number
function progress_dialog.update(player, progress, total)
	-- Be defensive here in case an old GUI is present
	local frame = player.gui.screen.player_sync_progress
	if not frame then
		return false
	end

	local content = frame.player_sync_progress_dialog_content
	if not content then
		return false
	end

	local p1 = content.children[1]
	if not p1 or p1.type ~= "label" then
		return false
	end

	local progressbar = content.children[2]
	if not progressbar or progressbar.type ~= "progressbar" then
		return false
	end

	p1.caption = "Downloading inventory chunk " .. progress .. " / " .. total
	progressbar.value = progress / total

	return true
end

--- @param player LuaPlayer
--- @param progress number
--- @param total number
function progress_dialog.display(player, progress, total)
	if not progress_dialog.update(player, progress, total) then
		progress_dialog.remove(player)
		progress_dialog.create(player, progress, total)
	end
end

return progress_dialog
