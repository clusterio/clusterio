--- Create a window with a title bar it can be dragged by and a padded content frame
--- @param player LuaPlayer
--- @param name string
--- @param content_name string
--- @param caption string
--- @return LuaGuiElement frame
--- @return LuaGuiElement content
return function(player, name, content_name, caption)
	local frame = player.gui.screen.add {
		name = name,
		type = "frame",
		direction = "vertical",
	}

	local titlebar = frame.add {
		type = "flow",
	}
	titlebar.drag_target = frame

	local title = titlebar.add {
		type = "label",
		style = "frame_title",
		caption = caption,
	}
	title.drag_target = frame

	local filler = titlebar.add {
		type = "empty-widget",
		style = "draggable_space_header",
	}
	filler.style.horizontally_stretchable = true
	filler.style.right_margin = 4
	filler.style.height = 24
	filler.drag_target = frame

	local content = frame.add {
		name = content_name,
		type = "frame",
		direction = "vertical",
		style = "inside_shallow_frame_with_padding",
	}
	content.style.width = 400

	return frame, content
end
