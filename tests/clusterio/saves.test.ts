import fs from "node:fs/promises";
import path from "node:path";
import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { setupCluster, waitForValue, type TestInstance } from "../testing/index.ts";

const invalidName = new lib.ValidationError("Save name cannot contain <>:\"\\/|?* or control characters");
const missingSave = new lib.NotFoundError("missing.zip does not exist");

/** Saves of an instance on disk with their content */
async function savesOf(instance: TestInstance) {
	const savesDir = path.join(instance.dir, "saves");
	const names = (await fs.readdir(savesDir)).sort();
	return Object.fromEntries(await Promise.all(names.map(
		async name => [name, await fs.readFile(path.join(savesDir, name), "utf8")]
	)));
}

// The hosts don't look inside the saves, so no test here needs Factorio
t.test("saves", async t1 => {
	const { control, createInstance, ctl, startHost } = await setupCluster(t1);
	const secondHost = await startHost("second");

	/** Upload a save with the given content using a file of the same name */
	async function upload(instance: TestInstance, name: string, content = name) {
		await fs.writeFile(name, content);
		await ctl(`instance save upload ${instance.name} ${name}`);
	}

	t1.test("instance save", async t2 => {
		const instance = await createInstance("saves");
		await upload(instance, "original.zip");
		const unchanged = { "original.zip": "original.zip" };
		t2.strictSame(await savesOf(instance), unchanged);

		t2.test("upload rejects names outside of the saves directory", async t3 => {
			await t3.rejects(
				ctl("instance save upload saves original.zip --name ../traversal.zip"),
				new lib.CommandError("Uploading save failed"),
			);
			t3.strictSame(await savesOf(instance), unchanged);
		});

		t2.test("download", async t3 => {
			await fs.unlink("original.zip");
			await ctl("instance save download saves original.zip");
			t3.equal(await fs.readFile("original.zip", "utf8"), "original.zip");
			await t3.rejects(ctl("instance save download saves missing.zip"), missingSave);
			await t3.rejects(ctl("instance save download saves ../factorio-current.log"), invalidName);
		});

		t2.test("copy, rename and delete", async t3 => {
			await ctl("instance save copy saves original.zip copy.zip");
			t3.strictSame(await savesOf(instance), { "copy.zip": "original.zip", ...unchanged });
			await ctl("instance save rename saves copy.zip renamed.zip");
			t3.strictSame(await savesOf(instance), { ...unchanged, "renamed.zip": "original.zip" });
			const taken = new lib.ConflictError("renamed.zip already exists");
			await t3.rejects(
				ctl("instance save copy saves original.zip renamed.zip"), taken, "copy to an existing save",
			);
			await t3.rejects(
				ctl("instance save rename saves original.zip renamed.zip"), taken, "rename to an existing save",
			);
			await ctl("instance save delete saves renamed.zip");
			t3.strictSame(await savesOf(instance), unchanged);
		});

		t2.test("missing saves and paths are rejected", async t3 => {
			await fs.writeFile(path.join(instance.dir, "outside.zip"), "outside");
			for (const [command, error] of [
				["copy saves missing.zip new.zip", missingSave],
				["copy saves original.zip ../new.zip", invalidName],
				["copy saves ../outside.zip new.zip", invalidName],
				["rename saves missing.zip new.zip", missingSave],
				["rename saves original.zip ../new.zip", invalidName],
				["rename saves ../outside.zip new.zip", invalidName],
				["delete saves missing.zip", missingSave],
				["delete saves ../outside.zip", invalidName],
			] as const) {
				await t3.rejects(ctl(`instance save ${command}`), error, command);
			}
			t3.strictSame(await savesOf(instance), unchanged);
			await t3.resolves(fs.access(path.join(instance.dir, "outside.zip")));
		});
	});

	t1.test("instance save transfer", async t2 => {
		// Subtests run while this continues and ctl runs one command at a time, so everything is created first
		const source = await createInstance("source");
		const sameHost = await createInstance("same-host");
		const otherHost = await createInstance("other-host", { host: secondHost });
		await createInstance("unassigned", { host: null });

		function testTransfer(t3: Test, target: TestInstance) {
			const transfer = (args: string) => ctl(`instance save transfer source ${args}`);
			t3.beforeEach(async () => {
				for (const instance of [source, target]) {
					for (const name of Object.keys(await savesOf(instance))) {
						await ctl(`instance save delete ${instance.name} ${name}`);
					}
				}
				await upload(source, "save.zip", "transferred");
			});

			t3.test("moves the save", async t4 => {
				await transfer(`save.zip ${target.name}`);
				t4.strictSame(await savesOf(source), {});
				t4.strictSame(await savesOf(target), { "save.zip": "transferred" });
			});
			t3.test("renames the save", async t4 => {
				await transfer(`save.zip ${target.name} renamed.zip`);
				t4.strictSame(await savesOf(source), {});
				t4.strictSame(await savesOf(target), { "renamed.zip": "transferred" });
			});
			t3.test("keeps the save with --copy", async t4 => {
				await transfer(`save.zip ${target.name} --copy`);
				t4.strictSame(await savesOf(source), { "save.zip": "transferred" });
				t4.strictSame(await savesOf(target), { "save.zip": "transferred" });
			});
			for (const copy of ["", " --copy"]) {
				t3.test(`picks a free name if it is taken${copy}`, async t4 => {
					await upload(target, "save.zip", "existing");
					await transfer(`save.zip ${target.name}${copy}`);
					t4.strictSame(await savesOf(target), { "save-2.zip": "transferred", "save.zip": "existing" });
				});
			}
			t3.test("rejects missing saves and paths", async t4 => {
				for (const [args, error] of [
					[`missing.zip ${target.name}`, missingSave],
					[`../saves/save.zip ${target.name}`, invalidName],
					[`save.zip ${target.name} ../new.zip`, invalidName],
				] as const) {
					await t4.rejects(transfer(args), error, args);
				}
				t4.strictSame(await savesOf(source), { "save.zip": "transferred" });
				t4.strictSame(await savesOf(target), {});
			});
		}

		t2.test("to an instance on the same host", async t3 => { testTransfer(t3, sameHost); });
		t2.test("to an instance on another host", async t3 => { testTransfer(t3, otherHost); });

		t2.test("rejects instances it can't transfer between", async t3 => {
			await upload(source, "kept.zip");
			for (const [from, to, error] of [
				["source", "source", new lib.ValidationError("Source and target instance may not be the same")],
				["source", "unassigned", new lib.ConflictError("Target instance is not assigned a host")],
				["unassigned", "source", new lib.ConflictError("Source instance is not assigned a host")],
				["source", "1", new lib.CommandError("No instance named 1")],
				["1", "source", new lib.CommandError("No instance named 1")],
			] as const) {
				await t3.rejects(ctl(`instance save transfer ${from} kept.zip ${to}`), error, `${from} to ${to}`);
			}
			t3.match(await savesOf(source), { "kept.zip": "kept.zip" });
		});
	});

	t1.test("deleting an instance deletes its files and saves", async t2 => {
		const updates = await control.subscribe(lib.InstanceSaveDetailsUpdatesEvent);
		const instance = await createInstance("deleted");
		await upload(instance, "deleted.zip");
		await ctl("instance delete deleted");
		await waitForValue(t2, () => updates.some(
			save => save.instanceId === instance.id && save.name === "deleted.zip" && save.isDeleted
		), true, "update for the save");
		await t2.rejects(fs.access(instance.dir), { code: "ENOENT" });
		await t2.rejects(control.send(new lib.InstanceDetailsGetRequest(instance.id)), { name: "NotFoundError" });
	});
});
