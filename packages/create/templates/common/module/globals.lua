--[[
All modules share one global environment, so expose as few globals as possible.
The instance plugin calls functions in this one through RCON: /sc __plugin_name__.set_announcements("[]")
]]

__plugin_name__ = require("modules/__plugin_name__/control")
