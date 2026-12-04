import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { Controller, InstanceRecord } from "@clusterio/controller";
import { nullLogger } from "../shared/logger.ts";

/** Controller with instance 1 and a recorder on the instanceStatusChanged hook */
function setup(status: lib.InstanceStatus = "unassigned", assignedHost: number | null = null) {
	const config = new lib.InstanceConfig("controller", {
		"instance.id": 1,
		"instance.name": "Test",
		"instance.assigned_host": assignedHost,
	});
	const records = new lib.SubscribableDatastore<InstanceRecord>();
	records.set(new InstanceRecord(config, status));
	const controller = new Controller(
		nullLogger(), {} as any, [], new lib.ControllerConfig("controller", { "controller.name": "TestController" }),
		undefined, undefined, undefined, undefined, records,
	);
	const calls: [lib.InstanceStatus, lib.InstanceStatus | undefined][] = [];
	controller.hooks.instanceStatusChanged.attach("test", async (instance, prev) => {
		calls.push([instance.status, prev]);
	});
	const instance = controller.instances.getMutable(1)!;
	return { controller, instances: controller.instances, instance, calls };
}

function addHost(
	controller: Controller,
	id: number,
	send: (request: unknown) => Promise<unknown>,
	closing = false,
) {
	controller.wsServer.hostConnections.set(id, { send, connector: { closing } } as any);
}

/** Host connection that records the requests sent to it */
function recordingHost(controller: Controller, id: number, closing = false) {
	const sent: unknown[] = [];
	addHost(controller, id, async request => { sent.push(request); }, closing);
	return sent;
}

type Instances = ReturnType<typeof setup>["instances"];

/** Create an instance inheriting from templateId the way the create request handler does */
async function createInheritor(instances: Instances, id: number, templateId: number, fields: object = {}) {
	const config = new lib.InstanceConfig("controller", {
		"instance.id": id, "instance.name": `Instance ${id}`, "instance.template_id": templateId, ...fields,
	});
	instances.applyTemplate(config, ["instance.id", "instance.name", "instance.template_id", ...Object.keys(fields)]);
	return await instances.createInstance(config);
}

/** Template 10 with inheritor 11, and a recorder on instanceConfigUpdated */
async function setupTemplate(t1: Test) {
	const base = setup();
	const { controller, instances } = base;
	const template = await instances.createInstance(new lib.InstanceConfig("controller", {
		"instance.id": 10,
		"instance.name": "Template",
		"instance.is_template": true,
		"factorio.version": "2.0",
		"factorio.game_port": 34190,
		"factorio.settings": { name: "Template server", max_players: 5 },
	}));
	const child = await createInheritor(instances, 11, 10, { "factorio.game_port": 34197 });
	const updated = t1.capture(controller, "instanceConfigUpdated", async () => {});
	return { ...base, template, child, updated: () => updated().map(call => call.args[0].id) };
}

/** Add an optional object field like a plugin can, its value can be null */
function addOptionalObjectField(t1: Test) {
	t1.intercept(lib.InstanceConfig, "fieldDefinitions", {
		value: {
			...lib.InstanceConfig.fieldDefinitions,
			"test.options": { type: "object", optional: true, initialValue: null },
		},
	});
	return "test.options" as keyof lib.InstanceConfigFields;
}

function settingsOf(instance: InstanceRecord) {
	return instance.config.get("factorio.settings") as Record<string, unknown>;
}

t.test("InstanceManager", async t1 => {
	t1.test("constructor()", async t2 => {
		t2.test("hooks config changes of existing records", async t3 => {
			const { controller, instances, instance } = setup();
			const fields = t3.capture(controller.hooks.instanceConfigFieldChanged, "invoke");
			const updates: InstanceRecord[] = [];
			instances.records.on("update", (changed: InstanceRecord[]) => updates.push(...changed));
			instance.config.set("instance.name", "Updated");
			t3.same(fields().map(call => call.args), [[instance, "instance.name", "Updated", "Test"]]);
			t3.same(updates, [instance]);
		});
	});

	t1.test("has()", async t2 => {
		t2.test("tells if the instance exists", async t3 => {
			const { instances } = setup();
			t3.equal(instances.has(1), true);
			t3.equal(instances.has(999), false);
		});
	});

	t1.test("get()", async t2 => {
		t2.test("returns the record or undefined", async t3 => {
			const { instances, instance } = setup();
			t3.equal(instances.get(1), instance);
			t3.equal(instances.getMutable(1), instance);
			t3.equal(instances.get(999), undefined);
			t3.equal(instances.getMutable(999), undefined);
		});
	});

	t1.test("values()", async t2 => {
		t2.test("iterates all instances", async t3 => {
			const { instances, instance } = setup();
			const second = await instances.createInstance(
				new lib.InstanceConfig("controller", { "instance.id": 2, "instance.name": "A" })
			);
			t3.same([...instances.values()], [instance, second]);
			t3.same([...instances.valuesMutable()], [instance, second]);
		});
	});

	t1.test("getForRequest()", async t2 => {
		t2.test("returns the instance", async t3 => {
			const { instances, instance } = setup();
			t3.equal(instances.getForRequest(1), instance);
		});
		t2.test("throws NotFoundError for a missing instance", async t3 => {
			const { instances } = setup();
			const err = t3.throws(
				() => instances.getForRequest(999), new lib.NotFoundError("Instance with ID 999 does not exist"),
			);
			t3.ok(err instanceof lib.NotFoundError);
		});
	});

	t1.test("setStatus()", async t2 => {
		t2.test("saves the record and invokes the hook with the previous status", async t3 => {
			const { instances, instance, calls } = setup("stopped");
			const updates: InstanceRecord[] = [];
			instances.records.on("update", (changed: InstanceRecord[]) => updates.push(...changed));
			await instances.setStatus(instance, "starting");
			t3.equal(instance.status, "starting");
			t3.same(updates, [instance]);
			t3.same(calls, [["starting", "stopped"]]);
		});
		t2.test("sets startedAtMs when going from starting to running", async t3 => {
			const { instances, instance } = setup("starting");
			const before = Date.now();
			await instances.setStatus(instance, "running");
			t3.ok(instance.startedAtMs >= before);
		});
		t2.test("keeps startedAtMs when running is reached from another status", async t3 => {
			const { instances, instance } = setup("unknown");
			await instances.setStatus(instance, "running");
			t3.equal(instance.startedAtMs, 0);
		});
		t2.test("marks players offline on the instance when it can have no players", async t3 => {
			for (const status of ["stopped", "unknown", "unassigned"] as const) {
				const { controller, instances, instance } = setup("running");
				const user = controller.users.createUser("Alice");
				user.notifyJoin(1);
				user.notifyJoin(2);
				await instances.setStatus(instance, status);
				t3.same([...user.instances], [2], status);
			}
		});
		t2.test("keeps players online while the instance can have players", async t3 => {
			for (const status of ["running", "stopping", "starting"] as const) {
				const { controller, instances, instance } = setup("running");
				const user = controller.users.createUser("Alice");
				user.notifyJoin(1);
				await instances.setStatus(instance, status);
				t3.same([...user.instances], [1], status);
			}
		});
	});

	t1.test("createInstance()", async t2 => {
		t2.test("stores the instance and invokes the hook", async t3 => {
			const { instances, calls } = setup();
			const created = await instances.createInstance(
				new lib.InstanceConfig("controller", { "instance.id": 2, "instance.name": "Second" })
			);
			t3.equal(created.id, 2);
			t3.equal(created.status, "unassigned");
			t3.equal(instances.get(2), created);
			t3.same(calls, [["unassigned", undefined]]);
		});
		t2.test("fills in the default Factorio settings", async t3 => {
			const { instances } = setup();
			const created = await instances.createInstance(new lib.InstanceConfig("controller", {
				"instance.id": 2, "instance.name": "Second", "factorio.settings": { max_players: 8, tags: ["x"] },
			}));
			t3.match(settingsOf(created), {
				name: "TestController - Second",
				description: "Clusterio instance for TestController",
				max_players: 8,
				tags: ["x"],
				auto_pause: false,
				visibility: { public: true, lan: true },
			});
		});
		t2.test("keeps a server name given in the settings", async t3 => {
			const { instances } = setup();
			const created = await instances.createInstance(new lib.InstanceConfig("controller", {
				"instance.id": 2, "instance.name": "Second", "factorio.settings": { name: "Mine" },
			}));
			t3.equal(settingsOf(created).name, "Mine");
		});
		t2.test("hooks config changes of the new instance", async t3 => {
			const { controller, instances } = setup();
			const fields = t3.capture(controller.hooks.instanceConfigFieldChanged, "invoke");
			const created = await instances.createInstance(
				new lib.InstanceConfig("controller", { "instance.id": 2, "instance.name": "Second" })
			);
			created.config.set("instance.name", "Updated");
			t3.same(fields().map(call => call.args.slice(1)), [["instance.name", "Updated", "Second"]]);
		});
		t2.test("throws ConflictError if the id is taken", async t3 => {
			const { instances, instance } = setup();
			const err = await t3.rejects(
				instances.createInstance(new lib.InstanceConfig("controller", { "instance.id": 1 })),
				new lib.ConflictError("Instance with ID 1 already exists"),
			);
			t3.ok(err instanceof lib.ConflictError);
			t3.equal(instances.get(1), instance);
		});
		t2.test("leaves storing the instance to the caller when suppressed", async t3 => {
			const { instances, calls } = setup();
			const created = await instances.createInstance(
				new lib.InstanceConfig("controller", { "instance.id": 2, "instance.name": "Suppressed" }), true,
			);
			t3.equal(created.id, 2);
			t3.equal(instances.get(2), undefined);
			t3.same(calls, []);
		});
	});

	t1.test("assignInstance()", async t2 => {
		t2.test("throws NotFoundError for a missing instance", async t3 => {
			const { instances } = setup();
			await t3.rejects(
				instances.assignInstance(999, 5), new lib.NotFoundError("Instance with ID 999 does not exist"),
			);
		});
		t2.test("throws UnavailableError if the host is not connected", async t3 => {
			const { instances, instance } = setup();
			const err = await t3.rejects(
				instances.assignInstance(1, 5),
				new lib.UnavailableError("Target host is not connected to the controller"),
			);
			t3.ok(err instanceof lib.UnavailableError);
			t3.equal(instance.config.get("instance.assigned_host"), null);
		});
		t2.test("does nothing if the host would not change", async t3 => {
			for (const host of [5, null]) {
				const { controller, instances, instance, calls } = setup("running", host);
				const sent = recordingHost(controller, 5);
				const emits = t3.capture(instance.config, "emit");
				await instances.assignInstance(1, host);
				t3.same(sent, []);
				t3.same(calls, []);
				t3.same(emits(), []);
			}
		});
		t2.test("does not unassign from the old host if the new host is not connected", async t3 => {
			const { controller, instances, instance } = setup("running", 5);
			const sent = recordingHost(controller, 5);
			await t3.rejects(
				instances.assignInstance(1, 6),
				new lib.UnavailableError("Target host is not connected to the controller"),
			);
			t3.same(sent, []);
			t3.equal(instance.config.get("instance.assigned_host"), 5);
		});
		t2.test("assigns to a connected host", async t3 => {
			const { controller, instances, instance } = setup();
			const sent = recordingHost(controller, 5);
			const cleared = t3.capture(controller, "clearSavesOfInstance");
			await instances.assignInstance(1, 5);
			t3.equal(instance.config.get("instance.assigned_host"), 5);
			t3.equal(sent.length, 1);
			const request = sent[0] as lib.InstanceAssignInternalRequest;
			t3.ok(request instanceof lib.InstanceAssignInternalRequest);
			t3.equal(request.instanceId, 1);
			t3.equal((request.config as any)["instance.assigned_host"], 5);
			t3.same(cleared().map(call => call.args), [[1]]);
		});
		t2.test("handles a host with id 0", async t3 => {
			const { controller, instances, instance } = setup();
			const sent = recordingHost(controller, 0);
			await instances.assignInstance(1, 0);
			t3.equal(instance.config.get("instance.assigned_host"), 0);
			await instances.assignInstance(1, null);
			t3.equal(instance.config.get("instance.assigned_host"), null);
			t3.same(sent.map(request => request!.constructor), [
				lib.InstanceAssignInternalRequest, lib.InstanceUnassignInternalRequest,
			]);
		});
		t2.test("unassigns from the old host if connected", async t3 => {
			const { controller, instances } = setup("stopped", 5);
			const oldSent = recordingHost(controller, 5);
			const newSent = recordingHost(controller, 6);
			await instances.assignInstance(1, 6);
			t3.same(oldSent.map(request => request!.constructor), [lib.InstanceUnassignInternalRequest]);
			t3.equal((oldSent[0] as lib.InstanceUnassignInternalRequest).instanceId, 1);
			t3.same(newSent.map(request => request!.constructor), [lib.InstanceAssignInternalRequest]);
		});
		t2.test("skips the old host if it is closing", async t3 => {
			const { controller, instances } = setup("stopped", 5);
			const oldSent = recordingHost(controller, 5, true);
			const newSent = recordingHost(controller, 6);
			await instances.assignInstance(1, 6);
			t3.same(oldSent, []);
			t3.equal(newSent.length, 1);
		});
		t2.test("skips the old host if it is not connected", async t3 => {
			const { instances, instance, calls } = setup("unknown", 5);
			await instances.unassignInstance(1);
			t3.equal(instance.config.get("instance.assigned_host"), null);
			t3.same(calls, [["unassigned", "unknown"]]);
		});
		t2.test("keeps the assignment if the old host fails the unassign", async t3 => {
			const { controller, instances, instance, calls } = setup("stopped", 5);
			addHost(controller, 5, async () => { throw new lib.InternalServerError("busy"); });
			const newSent = recordingHost(controller, 6);
			await t3.rejects(instances.assignInstance(1, 6), new lib.InternalServerError("busy"));
			t3.equal(instance.config.get("instance.assigned_host"), 5);
			t3.same(newSent, []);
			t3.same(calls, []);
		});
		t2.test("invokes the hook when unassigning", async t3 => {
			const { controller, instances, calls } = setup("running", 5);
			addHost(controller, 5, async () => {});
			await instances.assignInstance(1, null);
			t3.same(calls, [["unassigned", "running"]]);
		});
		t2.test("invokes the hook when the new host fails the assign", async t3 => {
			const { controller, instances, instance, calls } = setup("unknown", 5);
			addHost(controller, 6, async () => { throw new lib.InternalServerError("failed"); });
			await t3.rejects(instances.assignInstance(1, 6), new lib.InternalServerError("failed"));
			t3.equal(instance.config.get("instance.assigned_host"), null);
			t3.same(calls, [["unassigned", "unknown"]]);
		});
		t2.test("can retry an assign the new host failed", async t3 => {
			const { controller, instances, instance } = setup("stopped", 5);
			const oldSent = recordingHost(controller, 5);
			let fail = true;
			const newSent: unknown[] = [];
			addHost(controller, 6, async request => {
				if (fail) {
					throw new lib.InternalServerError("EACCES: permission denied");
				}
				newSent.push(request);
			});
			await t3.rejects(instances.assignInstance(1, 6), new lib.InternalServerError("EACCES: permission denied"));
			t3.equal(oldSent.length, 1);
			t3.equal(instance.status, "unassigned");
			fail = false;
			await instances.assignInstance(1, 6);
			t3.equal(instance.config.get("instance.assigned_host"), 6);
			t3.equal(newSent.length, 1);
			t3.equal(oldSent.length, 1);
		});
		t2.test("leaves the status to the new host when the assign succeeds", async t3 => {
			const { controller, instances, instance, calls } = setup();
			addHost(controller, 5, async () => {});
			await instances.assignInstance(1, 5);
			t3.equal(instance.status, "unassigned");
			t3.same(calls, []);
		});
		t2.test("refuses to assign a template", async t3 => {
			const { controller, instances, instance } = setup();
			instance.config.set("instance.is_template", true);
			const sent = recordingHost(controller, 5);
			const err = await t3.rejects(
				instances.assignInstance(1, 5), new lib.ValidationError("Templates cannot be assigned to a host"),
			);
			t3.ok(err instanceof lib.ValidationError);
			t3.same(sent, []);
			await instances.assignInstance(1, null);
		});
	});

	t1.test("unassignInstance()", async t2 => {
		t2.test("unassigns from the current host", async t3 => {
			const { controller, instances, instance } = setup("stopped", 5);
			const sent = recordingHost(controller, 5);
			await instances.unassignInstance(1);
			t3.equal(instance.config.get("instance.assigned_host"), null);
			t3.equal(instance.status, "unassigned");
			t3.same(sent.map(request => request!.constructor), [lib.InstanceUnassignInternalRequest]);
		});
	});

	t1.test("deleteInstance()", async t2 => {
		t2.test("deletes the instance, its saves and stats and invokes the hook", async t3 => {
			const { controller, instances, instance, calls } = setup("stopped");
			const sendTo = t3.capture(controller, "sendTo", async () => {});
			const saves = t3.capture(controller, "clearSavesOfInstance");
			const stats = t3.capture(controller.users, "clearStatsOfInstance");
			const updates: InstanceRecord[] = [];
			instances.records.on("update", (changed: InstanceRecord[]) => updates.push(...changed));
			await instances.deleteInstance(1);
			t3.equal(instances.get(1), undefined);
			t3.same(updates, [instance]);
			t3.same(sendTo(), []);
			t3.same(saves().map(call => call.args), [[1]]);
			t3.same(stats().map(call => call.args), [[1]]);
			t3.same(calls, [["deleted", "stopped"]]);
		});
		t2.test("sends the delete to the assigned host", async t3 => {
			const { controller, instances } = setup("stopped", 0);
			const sendTo = t3.capture(controller, "sendTo", async () => {});
			await instances.deleteInstance(1);
			const [target, request] = sendTo()[0].args as [object, lib.InstanceDeleteInternalRequest];
			t3.same(target, { hostId: 0 });
			t3.ok(request instanceof lib.InstanceDeleteInternalRequest);
			t3.equal(request.instanceId, 1);
		});
		t2.test("keeps the instance if the host fails the delete", async t3 => {
			const { controller, instances, calls } = setup("stopped", 5);
			t3.capture(controller, "sendTo", async () => { throw new lib.InternalServerError("failed"); });
			await t3.rejects(instances.deleteInstance(1), new lib.InternalServerError("failed"));
			t3.ok(instances.has(1));
			t3.same(calls, []);
		});
		t2.test("throws ConflictError for a template with inheritors", async t3 => {
			const { instances, template } = await setupTemplate(t3);
			const err = await t3.rejects(
				instances.deleteInstance(10), new lib.ConflictError("Instance is the template of 1 other instance(s)"),
			);
			t3.ok(err instanceof lib.ConflictError);
			t3.equal(instances.get(10), template);
		});
		t2.test("throws NotFoundError for a missing instance", async t3 => {
			const { instances } = setup();
			await t3.rejects(
				instances.deleteInstance(999), new lib.NotFoundError("Instance with ID 999 does not exist"),
			);
		});
	});

	t1.test("inheritorsOf()", async t2 => {
		t2.test("lists the direct inheritors only", async t3 => {
			const { instances, child } = await setupTemplate(t3);
			child.config.set("instance.is_template", true);
			await createInheritor(instances, 12, 11);
			t3.same(instances.inheritorsOf(10), [child]);
			t3.same(instances.inheritorsOf(1), []);
		});
	});

	t1.test("checkInheritance()", async t2 => {
		t2.test("accepts a template and no template", async t3 => {
			const { instances, instance } = await setupTemplate(t3);
			instances.checkInheritance(instance.config, false, 10);
			instances.checkInheritance(instance.config, false, null);
			instances.checkInheritance(instance.config, true, null);
		});
		t2.test("accepts a template inheriting from a template", async t3 => {
			const { instances, child, template } = await setupTemplate(t3);
			child.config.set("instance.is_template", true);
			instances.checkInheritance(child.config, true, 10);
			const other = await createInheritor(instances, 12, 11);
			instances.checkInheritance(other.config, false, 11);
			instances.checkInheritance(template.config, true, null);
		});
		t2.test("throws NotFoundError for a missing template", async t3 => {
			const { instances, instance } = await setupTemplate(t3);
			t3.throws(
				() => instances.checkInheritance(instance.config, false, 99),
				new lib.NotFoundError("Instance with ID 99 does not exist"),
			);
		});
		t2.test("throws ValidationError for an instance that is not a template", async t3 => {
			const { instances, instance } = await setupTemplate(t3);
			t3.throws(
				() => instances.checkInheritance(instance.config, false, 11),
				new lib.ValidationError("Instance Instance 11 is not a template"),
			);
		});
		t2.test("throws ValidationError for inheriting from itself", async t3 => {
			const { instances, template } = await setupTemplate(t3);
			t3.throws(
				() => instances.checkInheritance(template.config, true, 10),
				new lib.ValidationError("Templates cannot inherit from themselves"),
			);
		});
		t2.test("throws ValidationError for cycles through other templates", async t3 => {
			const { instances, template, child } = await setupTemplate(t3);
			child.config.set("instance.is_template", true);
			const grandchild = await createInheritor(instances, 12, 11);
			grandchild.config.set("instance.is_template", true);
			t3.throws(
				() => instances.checkInheritance(template.config, true, 12),
				new lib.ValidationError("Templates cannot inherit from themselves"),
			);
		});
		t2.test("stops at a cycle that does not include the instance", async t3 => {
			const { instances, instance, template, child } = await setupTemplate(t3);
			child.config.set("instance.is_template", true);
			// Not possible through checkInheritance, but loaded data may contain it
			template.config.set("instance.template_id", 11);
			instances.checkInheritance(instance.config, false, 10);
		});
		t2.test("throws ConflictError when making an assigned instance a template", async t3 => {
			const { instances } = setup("stopped", 5);
			const config = instances.getMutable(1)!.config;
			const err = t3.throws(
				() => instances.checkInheritance(config, true, null),
				new lib.ConflictError("Instance must be unassigned before it can be made a template"),
			);
			t3.ok(err instanceof lib.ConflictError);
			instances.checkInheritance(config, false, null);
		});
		t2.test("throws ConflictError when unmarking a template that has inheritors", async t3 => {
			const { instances, template } = await setupTemplate(t3);
			t3.throws(
				() => instances.checkInheritance(template.config, false, null),
				new lib.ConflictError("Instance is the template of 1 other instance(s)"),
			);
			instances.checkInheritance(template.config, true, null);
			await instances.deleteInstance(11);
			instances.checkInheritance(template.config, false, null);
		});
	});

	t1.test("applyTemplate()", async t2 => {
		t2.test("copies template values and marks them inherited", async t3 => {
			const { child } = await setupTemplate(t3);
			t3.equal(child.config.get("factorio.version"), "2.0");
			t3.equal(child.config.isInherited("factorio.version"), true);
			t3.equal(child.config.get("factorio.game_port"), 34197);
			t3.equal(child.config.isInherited("factorio.game_port"), false);
			t3.equal(child.config.isInherited("instance.name"), false);
		});
		t2.test("does nothing without a template", async t3 => {
			const { instances } = await setupTemplate(t3);
			const config = new lib.InstanceConfig("controller", { "instance.id": 12 });
			instances.applyTemplate(config);
			t3.same(config.get("instance.inherited_fields"), {});
			t3.equal(config.get("factorio.version"), "latest");
		});
		t2.test("does nothing for a missing template", async t3 => {
			const { instances } = await setupTemplate(t3);
			const config = new lib.InstanceConfig("controller", { "instance.id": 12, "instance.template_id": 99 });
			instances.applyTemplate(config);
			t3.same(config.get("instance.inherited_fields"), {});
		});
		t2.test("inherits everything not given when own is left out", async t3 => {
			const { instances } = await setupTemplate(t3);
			const config = new lib.InstanceConfig("controller", {
				"instance.id": 12, "instance.template_id": 10, "factorio.version": "1.1",
			});
			instances.applyTemplate(config);
			t3.equal(config.get("factorio.version"), "2.0");
			t3.same(config.get("instance.inherited_fields")["factorio.settings"], []);
		});
		t2.test("never inherits ports or the rcon password", async t3 => {
			const { instances, template } = await setupTemplate(t3);
			template.config.set("factorio.rcon_password", "secret");
			const config = new lib.InstanceConfig("controller", { "instance.id": 12, "instance.template_id": 10 });
			instances.applyTemplate(config, ["instance.id", "instance.template_id"]);
			t3.equal(config.get("factorio.game_port"), null);
			t3.equal(config.isInherited("factorio.game_port"), false);
			t3.equal(config.get("factorio.rcon_password"), null);
			t3.equal(config.isInherited("factorio.rcon_password"), false);
		});
		t2.test("inherits factorio.settings per property with its own server name", async t3 => {
			const { child } = await setupTemplate(t3);
			t3.equal(settingsOf(child).max_players, 5);
			t3.equal(settingsOf(child).name, "TestController - Instance 11");
			t3.equal(child.config.isInherited("factorio.settings", "max_players"), true);
			t3.equal(child.config.isInherited("factorio.settings", "name"), false);
		});
		t2.test("keeps properties given by the creator as overrides", async t3 => {
			const { instances } = await setupTemplate(t3);
			const other = await createInheritor(instances, 12, 10, { "factorio.settings": { max_players: 8 } });
			t3.equal(settingsOf(other).max_players, 8);
			t3.equal(other.config.isInherited("factorio.settings", "max_players"), false);
			t3.equal(other.config.isInherited("factorio.settings", "auto_pause"), true);
			t3.equal(settingsOf(other).name, "TestController - Instance 12");
		});
		t2.test("keeps a server name given by the creator", async t3 => {
			const { instances } = await setupTemplate(t3);
			const other = await createInheritor(instances, 12, 10, { "factorio.settings": { name: "Mine" } });
			t3.equal(settingsOf(other).name, "Mine");
			t3.same(other.config.get("instance.inherited_fields")["factorio.settings"], ["name"]);
		});
		t2.test("handles a null object given by the creator", async t3 => {
			const field = addOptionalObjectField(t3);
			const { instances, template } = await setupTemplate(t3);
			template.config.set(field, { a: 1 });
			const config = new lib.InstanceConfig("controller", {
				"instance.id": 12, "instance.template_id": 10, [field]: null,
			});
			instances.applyTemplate(config, ["instance.id", "instance.template_id", field]);
			t3.same(config.get("instance.inherited_fields")[field], []);
			t3.same(config.get(field), { a: 1 });
		});
		t2.test("keeps the template server name when the whole settings are inherited", async t3 => {
			const { instances } = await setupTemplate(t3);
			const config = new lib.InstanceConfig("controller", { "instance.id": 12, "instance.template_id": 10 });
			instances.applyTemplate(config, ["instance.id", "instance.template_id"]);
			config.set("instance.inherited_fields", {
				...config.get("instance.inherited_fields"), "factorio.settings": ["name"],
			});
			const other = await instances.createInstance(config);
			t3.equal(settingsOf(other).name, "Template server");
		});
	});

	t1.test("template changes", async t2 => {
		t2.test("propagate to inherited fields and send the config to the host", async t3 => {
			const { template, child, updated } = await setupTemplate(t3);
			template.config.set("factorio.version", "2.1");
			t3.equal(child.config.get("factorio.version"), "2.1");
			t3.equal(child.config.isInherited("factorio.version"), true);
			t3.same(updated(), [11]);
		});
		t2.test("mark the inheritor as requiring restart", async t3 => {
			const { template, child } = await setupTemplate(t3);
			child.config.restartRequired = false;
			template.config.set("factorio.version", "2.1");
			t3.equal(child.config.restartRequired, true);
		});
		t2.test("do not touch fields the inheritor has set", async t3 => {
			const { template, child, updated } = await setupTemplate(t3);
			child.config.set("factorio.version", "2.1");
			template.config.set("factorio.version", "2.2");
			t3.equal(child.config.get("factorio.version"), "2.1");
			t3.same(updated(), []);
		});
		t2.test("of fields that cannot be inherited are not copied", async t3 => {
			const { template, child, updated } = await setupTemplate(t3);
			template.config.set("factorio.game_port", 40000);
			template.config.set("instance.name", "Renamed");
			t3.equal(child.config.get("factorio.game_port"), 34197);
			t3.equal(child.config.get("instance.name"), "Instance 11");
			t3.same(updated(), []);
		});
		t2.test("merge object properties and keep overrides", async t3 => {
			const { template, child } = await setupTemplate(t3);
			template.config.setProp("factorio.settings", "max_players", 10);
			template.config.setProp("factorio.settings", "name", "Renamed");
			template.config.setProp("factorio.settings", "auto_pause", true);
			t3.match(settingsOf(child), { max_players: 10, auto_pause: true, name: "TestController - Instance 11" });
		});
		t2.test("remove properties removed from the template", async t3 => {
			const { template, child } = await setupTemplate(t3);
			template.config.setProp("factorio.settings", "max_players");
			t3.notOk(Object.hasOwn(settingsOf(child), "max_players"));
			t3.equal(settingsOf(child).name, "TestController - Instance 11");
		});
		t2.test("propagate through several levels", async t3 => {
			const { instances, template, child, updated } = await setupTemplate(t3);
			child.config.set("instance.is_template", true);
			const grandchild = await createInheritor(instances, 12, 11);
			template.config.setProp("factorio.settings", "max_players", 10);
			t3.equal(settingsOf(grandchild).max_players, 10);
			t3.same(updated().sort(), [11, 12]);
		});
		t2.test("log a failure to send the config to the host", async t3 => {
			const { controller, template, child } = await setupTemplate(t3);
			t3.intercept(controller, "instanceConfigUpdated", {
				value: async () => { throw new Error("host gone"); },
			});
			const errors = t3.capture(controller.logger, "error");
			template.config.set("factorio.version", "2.1");
			t3.equal(child.config.get("factorio.version"), "2.1");
			await new Promise(resolve => { setImmediate(resolve); });
			const logged = errors().map(call => call.args[0]);
			t3.equal(logged.length, 1);
			t3.match(logged[0], /^Failed to send config of instance 11 to its host:\nError: host gone/);
		});
	});

	t1.test("inheritor changes", async t2 => {
		t2.test("stop inheriting a field that is changed", async t3 => {
			const { child, updated } = await setupTemplate(t3);
			child.config.set("factorio.version", "2.1");
			t3.equal(child.config.isInherited("factorio.version"), false);
			t3.notOk(Object.hasOwn(child.config.get("instance.inherited_fields"), "factorio.version"));
			t3.same(updated(), []);
		});
		t2.test("only override the properties changed in an object", async t3 => {
			const { child } = await setupTemplate(t3);
			child.config.setProp("factorio.settings", "max_players", 3);
			t3.equal(child.config.isInherited("factorio.settings", "max_players"), false);
			t3.equal(child.config.isInherited("factorio.settings", "auto_pause"), true);
		});
		t2.test("restore the template value of a removed property", async t3 => {
			const { child } = await setupTemplate(t3);
			child.config.setProp("factorio.settings", "max_players", 3);
			child.config.setProp("factorio.settings", "max_players");
			t3.equal(settingsOf(child).max_players, 5);
			t3.equal(child.config.isInherited("factorio.settings", "max_players"), true);
		});
		t2.test("handle an object field changing from or to null", async t3 => {
			const field = addOptionalObjectField(t3);
			const { child } = await setupTemplate(t3);
			t3.equal(child.config.get(field), null);
			child.config.set(field, { a: 1 });
			t3.same(child.config.get("instance.inherited_fields")[field], ["a"]);
			child.config.set(field, null);
			t3.same(child.config.get("instance.inherited_fields")[field], []);
			t3.equal(child.config.get(field), null);
		});
		t2.test("do not stop inheriting fields of a config without a template", async t3 => {
			const { instance } = await setupTemplate(t3);
			instance.config.set("factorio.version", "2.1");
			t3.same(instance.config.get("instance.inherited_fields"), {});
		});
	});

	t1.test("overrideField()", async t2 => {
		t2.test("stops inheriting even if the value is unchanged", async t3 => {
			const { instances, child } = await setupTemplate(t3);
			instances.overrideField(child, "factorio.version");
			instances.overrideField(child, "factorio.settings", ["auto_pause"]);
			t3.equal(child.config.isInherited("factorio.version"), false);
			t3.equal(child.config.isInherited("factorio.settings", "auto_pause"), false);
			t3.equal(child.config.isInherited("factorio.settings", "max_players"), true);
		});
		t2.test("does not duplicate properties already overridden", async t3 => {
			const { instances, child } = await setupTemplate(t3);
			instances.overrideField(child, "factorio.settings", ["name", "auto_pause"]);
			t3.same(child.config.get("instance.inherited_fields")["factorio.settings"], ["name", "auto_pause"]);
		});
		t2.test("stops inheriting a whole object without properties", async t3 => {
			const { instances, child } = await setupTemplate(t3);
			instances.overrideField(child, "factorio.settings");
			t3.equal(child.config.isInherited("factorio.settings"), false);
			t3.equal(child.config.isInherited("factorio.settings", "auto_pause"), false);
		});
		t2.test("keeps the whole object set before overriding it", async t3 => {
			// What the control set-field request handler does
			const { instances, child } = await setupTemplate(t3);
			child.config.set("factorio.settings", { name: "Mine" });
			instances.overrideField(child, "factorio.settings");
			t3.equal(child.config.isInherited("factorio.settings"), false);
			t3.same(settingsOf(child), { name: "Mine" }, {
				todo: "removed properties are copied back from the template",
			});
		});
		t2.test("does nothing for fields that are not inherited", async t3 => {
			const { instances, instance, child } = await setupTemplate(t3);
			const before = child.config.get("instance.inherited_fields");
			instances.overrideField(child, "factorio.game_port");
			instances.overrideField(instance, "factorio.version");
			t3.equal(child.config.get("instance.inherited_fields"), before);
			t3.same(instance.config.get("instance.inherited_fields"), {});
		});
	});

	t1.test("inheritField()", async t2 => {
		t2.test("restores the template value", async t3 => {
			const { instances, child } = await setupTemplate(t3);
			child.config.set("factorio.version", "2.1");
			instances.inheritField(11, "factorio.version");
			t3.equal(child.config.get("factorio.version"), "2.0");
			t3.equal(child.config.isInherited("factorio.version"), true);
		});
		t2.test("restores a single property", async t3 => {
			const { instances, child } = await setupTemplate(t3);
			child.config.setProp("factorio.settings", "max_players", 3);
			instances.inheritField(11, "factorio.settings", "max_players");
			t3.equal(settingsOf(child).max_players, 5);
			t3.equal(settingsOf(child).name, "TestController - Instance 11");
		});
		t2.test("restores a single property of an object that was fully overridden", async t3 => {
			const { instances, child } = await setupTemplate(t3);
			child.config.setProp("factorio.settings", "max_players", 3);
			child.config.setProp("factorio.settings", "auto_pause", true);
			instances.overrideField(child, "factorio.settings");
			instances.inheritField(11, "factorio.settings", "max_players");
			t3.match(settingsOf(child), { name: "TestController - Instance 11", max_players: 5, auto_pause: true });
			const overrides = child.config.get("instance.inherited_fields")["factorio.settings"] as string[];
			t3.same(overrides, Object.keys(settingsOf(child)).filter(prop => prop !== "max_players"));
		});
		t2.test("restores a single property of a null object", async t3 => {
			const field = addOptionalObjectField(t3);
			const { instances, template, child } = await setupTemplate(t3);
			template.config.set(field, { a: 1, b: 2 });
			instances.overrideField(child, field);
			child.config.set(field, null);
			instances.inheritField(11, field, "a");
			t3.same(child.config.get(field), { a: 1, b: 2 });
			t3.same(child.config.get("instance.inherited_fields")[field], []);
		});
		t2.test("restores all properties", async t3 => {
			const { instances, child, template } = await setupTemplate(t3);
			instances.inheritField(11, "factorio.settings");
			t3.same(settingsOf(child), settingsOf(template));
			t3.equal(settingsOf(child).name, "Template server");
		});
		t2.test("throws NotFoundError for a missing instance", async t3 => {
			const { instances } = await setupTemplate(t3);
			t3.throws(
				() => instances.inheritField(99, "factorio.version"),
				new lib.NotFoundError("Instance with ID 99 does not exist"),
			);
		});
		t2.test("throws ValidationError if the instance has no template", async t3 => {
			const { instances } = await setupTemplate(t3);
			t3.throws(
				() => instances.inheritField(1, "factorio.version"),
				new lib.ValidationError("Instance does not have a template"),
			);
		});
		t2.test("throws ValidationError for fields that cannot be inherited", async t3 => {
			const { instances } = await setupTemplate(t3);
			for (const field of ["instance.name", "factorio.rcon_port", "instance.id", "no.such_field"]) {
				const err = t3.throws(
					() => instances.inheritField(11, field),
					new lib.ValidationError(`Field ${field} cannot be inherited`),
				);
				t3.ok(err instanceof lib.ValidationError);
			}
		});
	});

	t1.test("template_id changes", async t2 => {
		t2.test("inherit fields equal to the template or the default", async t3 => {
			const { template, instance } = await setupTemplate(t3);
			instance.config.set("factorio.version", "2.0");
			instance.config.set("factorio.verbose_logging", true);
			template.config.set("instance.auto_start", true);
			instance.config.set("instance.template_id", 10);
			t3.equal(instance.config.isInherited("factorio.version"), true);
			t3.equal(instance.config.isInherited("instance.auto_start"), true);
			t3.equal(instance.config.get("instance.auto_start"), true);
			t3.equal(instance.config.isInherited("factorio.verbose_logging"), false);
			t3.equal(instance.config.get("factorio.verbose_logging"), true);
		});
		t2.test("inherit fields without an initial value that are unset", async t3 => {
			const { template, instance } = await setupTemplate(t3);
			template.config.set("factorio.executable_path", "/opt/factorio");
			instance.config.set("instance.template_id", 10);
			t3.equal(instance.config.isInherited("factorio.executable_path"), true);
			t3.equal(instance.config.get("factorio.executable_path"), "/opt/factorio");
		});
		t2.test("inherit object properties equal to the template or the default", async t3 => {
			const { instance } = await setupTemplate(t3);
			instance.config.setProp("factorio.settings", "max_players", 0);
			instance.config.setProp("factorio.settings", "game_password", "secret");
			instance.config.set("instance.template_id", 10);
			t3.equal(settingsOf(instance).max_players, 5);
			t3.equal(settingsOf(instance).game_password, "secret");
			t3.equal(instance.config.isInherited("factorio.settings", "game_password"), false);
			t3.equal(instance.config.isInherited("factorio.settings", "max_players"), true);
		});
		t2.test("keep the server name of the instance", async t3 => {
			const { instance } = await setupTemplate(t3);
			instance.config.setProp("factorio.settings", "name", "Template server");
			instance.config.set("instance.template_id", 10);
			t3.equal(instance.config.isInherited("factorio.settings", "name"), false);
		});
		t2.test("handle a null object field", async t3 => {
			const field = addOptionalObjectField(t3);
			const { template, instance } = await setupTemplate(t3);
			template.config.set(field, { a: 1 });
			instance.config.set("instance.template_id", 10);
			t3.same(instance.config.get("instance.inherited_fields")[field], []);
			t3.same(instance.config.get(field), { a: 1 });
		});
		t2.test("compare with the result of a function initial value", async t3 => {
			t3.intercept(lib.InstanceConfig, "fieldDefinitions", {
				value: {
					...lib.InstanceConfig.fieldDefinitions,
					"test.computed": { type: "string", initialValue: () => "computed" },
				},
			});
			const { template, instance } = await setupTemplate(t3);
			template.config.set("test.computed" as keyof lib.InstanceConfigFields, "from template" as never);
			instance.config.set("instance.template_id", 10);
			t3.equal(instance.config.get("test.computed" as any), "from template");
			t3.equal(instance.config.isInherited("test.computed"), true);
		});
		t2.test("clear inherited fields when the template is removed", async t3 => {
			const { child } = await setupTemplate(t3);
			child.config.set("instance.template_id", null);
			t3.same(child.config.get("instance.inherited_fields"), {});
			t3.equal(child.config.get("factorio.version"), "2.0");
		});
		t2.test("clear inherited fields when the template is missing", async t3 => {
			const { child } = await setupTemplate(t3);
			child.config.set("instance.template_id", 99);
			t3.same(child.config.get("instance.inherited_fields"), {});
		});
	});
});
