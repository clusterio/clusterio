local compat = require("modules/clusterio/compat")

local v2_remote_controller = compat.version_ge("2.0.0")
local v2_space_platform = compat.version_ge("2.0.0")
local v2_exit_remote_view = compat.version_ge("2.0.56")

--- Find a surface characters can exist on, used when the player is on a space platform surface
--- @param platform LuaSpacePlatform
--- @return LuaSurface
local function find_planet_surface(platform)
	local location = platform.space_location
	local planet = location and game.planets[location.name]
	if planet and planet.surface then
		return planet.surface
	end
	for _, surface in pairs(game.surfaces) do
		if not surface.platform then
			return surface
		end
	end
	error("No surface found which can hold a character")
end

--- @param controller defines.controllers
local function controller_name(controller)
	for name, value in pairs(defines.controllers) do
		if value == controller then
			return name
		end
	end
end

--- @param player LuaPlayer
local function respawn(player)
	if player.controller_type ~= defines.controllers.ghost then
		player.set_controller{ type = defines.controllers.ghost }
	end
	player.ticks_to_respawn = 0
	player.ticks_to_respawn = nil
end

--- Ensure a player has a character, works from any controller type. Also replaces a pending respawn, check
--- ticks_to_respawn first to leave the player waiting for that.
--- @param player LuaPlayer
--- @return LuaEntity? character Nil if the player is offline, they get theirs when they join
local function ensure_character(player)
	-- Do nothing if the player has a valid character
	local character = player.character
	if character and character.valid then
		return character
	end

	-- create_character raises an error for a player who left, such as while their download was running
	if not player.connected then
		respawn(player)
		return nil
	end

	-- Exit remote view before switching controllers, this can fail if the player is on a platform
	if v2_exit_remote_view and player.controller_type == defines.controllers.remote then
		player.exit_remote_view()
	end

	-- Switch to god controller if create_character would fail
	if player.controller_type ~= defines.controllers.god then
		player.set_controller{ type = defines.controllers.god }
	end

	-- Characters can not be created on platform surfaces, restore_position will move them back into the hub
	local surface = player.surface
	if v2_space_platform and surface.platform then
		local planet_surface = find_planet_surface(surface.platform)
		local force = player.force --[[@as LuaForce]]
		player.teleport(force.get_spawn_position(planet_surface), planet_surface)
	end

	-- create_character needs a free spot within 200 tiles and does not generate chunks to find one. It fails in a chunk
	-- which does not exist yet, such as one the player was teleported into a moment ago, and where water or void is all
	-- there is. The character is then made at the force's spawn. From a missing chunk it is moved back, as the game
	-- generates the chunks around a character. Otherwise there is nowhere to stand, and it stays at the spawn.
	if not player.create_character() then
		surface = player.surface
		local position = player.position --[[@as MapPosition.struct]]
		local force = player.force --[[@as LuaForce]]
		local missing_chunk = not surface.is_chunk_generated({ math.floor(position.x / 32), math.floor(position.y / 32) })
		player.teleport(force.get_spawn_position(surface), surface)
		if player.create_character() and missing_chunk then
			player.teleport(position, surface)
		end
	end

	-- The spawn may be blocked too. Not done first, as scenarios give items on respawn.
	if not player.character then
		respawn(player)
	end

	-- Return the character
	if not player.character then
		error(string.format(
			"Failed to create character (controller: %s, physical: %s, surface: %s, connected: %s, driving: %s)",
			controller_name(player.controller_type),
			v2_remote_controller and controller_name(player.physical_controller_type) or "n/a",
			player.surface.name, tostring(player.connected), tostring(player.driving)
		))
	end
	return player.character
end

return ensure_character
