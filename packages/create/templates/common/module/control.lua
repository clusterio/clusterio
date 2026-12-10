--[[
Clusterio loads the files listed under "load" in module.json and registers the event handlers they return.
FMTK (justarandomgeek.factoriomod-debug) gives completion and type checking for Lua code.
]]

local clusterio_api = require("modules/clusterio/api")
local compat = require("modules/clusterio/compat")

--- @class __plugin_name__.Announcement
--- @field id integer
--- @field text string

--- Public functions go in this table, other modules get it with require("modules/__plugin_name__")
--- @class __plugin_name__
local Announcements = {}

--- Saved with the map. All modules share compat.script_data, so the key is the plugin name.
--- @return { announcements: __plugin_name__.Announcement[] }
local function get_script_data()
	local data = compat.script_data["__plugin_name__"]
	if data == nil then
		data = { announcements = {} }
		compat.script_data["__plugin_name__"] = data
	end
	return data
end

--- Replace the announcements shown to joining players
//%if instance
--- The instance plugin calls this over RCON
//%endif
--- @param json string JSON array of announcements
function Announcements.set_announcements(json)
	get_script_data().announcements = compat.json_to_table(json) --[[@as __plugin_name__.Announcement[] ]]
end

--- @param event EventData.on_player_joined_game
local function on_player_joined_game(event)
	local player = assert(game.get_player(event.player_index))
	for _, announcement in ipairs(get_script_data().announcements) do
		player.print(announcement.text)
//%if instance
		clusterio_api.send_json("__plugin_name__:shown", { id = announcement.id })
//%endif
	end
end

--- Clusterio raises on_server_startup each time the server starts, use it in place of on_init
local function on_server_startup()
	get_script_data()
end

--- Event handlers by event id, Clusterio registers these for the module
Announcements.events = { --- @package
	[clusterio_api.events.on_server_startup] = on_server_startup,
	[defines.events.on_player_joined_game] = on_player_joined_game,
}

return Announcements
