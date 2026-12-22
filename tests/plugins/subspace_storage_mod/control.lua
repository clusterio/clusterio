-- Stands in for https://github.com/clusterio/subspace_storage with the functions
-- the plugin calls, which record what they were called with.
--- @diagnostic disable-next-line: unresolved-require
local compat = require("__clusterio_lib__/compat")

-- The plugin sets global.ticksSinceMasterPinged, which works in the mod on 2.0 and
-- later because it aliases global to storage
global = global or {}
imported = {}
invdata = {}

function Import(data)
	for _, item in ipairs(compat.json_to_table(data)) do
		table.insert(imported, item)
	end
end

function UpdateInvData(data, full)
	if full then
		invdata = {}
	end
	for _, item in ipairs(compat.json_to_table(data)) do
		invdata[item[1] .. ":" .. item[3]] = item[2]
	end
end
