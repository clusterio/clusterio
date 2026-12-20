import t from "tap";
import { plugin } from "../dist/node/index.js";
//%if controller
import { Announcement, AnnouncementUpdatesEvent } from "../dist/node/messages.js";
//%endif

t.test("entrypoints export a load function", async t1 => {
	const entrypoints = [
		plugin.controllerEntrypoint, plugin.hostEntrypoint, plugin.instanceEntrypoint, plugin.ctlEntrypoint,
	].filter(entrypoint => entrypoint !== undefined);
	for (const entrypoint of entrypoints) {
		const module = await import(new URL(`../${entrypoint}`, import.meta.url).href);
		t1.type(module.default, "function", entrypoint);
	}
});
//%if controller

t.test("AnnouncementUpdatesEvent survives a JSON round trip", async t1 => {
	const event = new AnnouncementUpdatesEvent([new Announcement(1, "Welcome", 2, 1000)]);
	t1.same(AnnouncementUpdatesEvent.fromJSON(JSON.parse(JSON.stringify(event))), event);
});
//%endif
