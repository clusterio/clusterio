import child_process from "node:child_process";
import path from "node:path";
import util from "node:util";
import t from "tap";
import { jsonResponse, mockFetch } from "@clusterio/lib/testing";
import { publishMods, uploadModRelease } from "../publish.js";

const uploadUrl = "https://upload.example.test/release";

t.test("scripts/publish", async t1 => {
	t1.beforeEach(t2 => { t2.capture(console, "log"); });

	t1.test("uploadModRelease()", async t2 => {
		t2.test("sends multipart mod and file fields accepted by native fetch", async t3 => {
			const contents = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]);
			const file = path.join(t3.testdir({ "test_1.0.0.zip": contents }), "test_1.0.0.zip");
			const forms: FormData[] = [];
			const fetched = mockFetch(t3, async (url, init) => {
				const request = new Request(url, init);
				t3.match(request.headers.get("content-type"), /^multipart\/form-data; boundary=/);
				forms.push(await request.formData());
				return jsonResponse({ upload_url: uploadUrl });
			});
			await uploadModRelease(file, "test");
			t3.same(fetched.urls(), ["https://mods.factorio.com/api/v2/mods/releases/init_upload", uploadUrl]);
			t3.equal(forms[0].get("mod"), "test");
			const uploaded = forms[1].get("file") as File;
			t3.equal(uploaded.name, "test_1.0.0.zip");
			t3.same(Buffer.from(await uploaded.arrayBuffer()), contents);
		});
	});

	t1.test("publishMods()", async t2 => {
		t2.test("uploads unpublished versions in order, one at a time", async t3 => {
			const name = "ordered_publish_test";
			const versions = ["1.0.9", "1.0.10", "1.0.2"];
			const dir = t3.testdir(Object.fromEntries(versions.map(version => [`${name}_${version}.zip`, version])));
			const uploaded: [string, string][] = [];
			let uploading = false;
			mockFetch(t3, async (url, init) => {
				if (url === `https://mods.factorio.com/api/mods/${name}`) {
					return jsonResponse({ releases: [{ file_name: `${name}_1.0.2.zip` }] });
				}
				const form = await new Request(url, init).formData();
				if (url !== uploadUrl) {
					t3.equal(uploading, false, "previous upload is complete");
					uploading = true;
					return jsonResponse({ upload_url: uploadUrl });
				}
				const file = form.get("file") as File;
				uploaded.push([file.name, await file.text()]);
				await util.promisify(setImmediate)();
				uploading = false;
				return jsonResponse({ success: true });
			});
			await publishMods(dir);
			t3.same(uploaded, [[`${name}_1.0.9.zip`, "1.0.9"], [`${name}_1.0.10.zip`, "1.0.10"]]);
		});
	});

	t1.test("--dry-run does not upload anything", async t2 => {
		const dir = t2.testdir({ "cli_publish_test_1.0.0.zip": "dry-run archive" });
		const blockUploads = `
			import assert from "node:assert/strict";
			global.fetch = async (url, options = {}) => {
				assert.equal(url, "https://mods.factorio.com/api/mods/cli_publish_test");
				assert.equal(options.method ?? "GET", "GET", "dry-run must not upload");
				return Response.json({ releases: [] });
			};
		`;
		const { stdout, stderr } = await util.promisify(child_process.execFile)(process.execPath, [
			"--import", `data:text/javascript,${encodeURIComponent(blockUploads)}`,
			path.join(import.meta.dirname, "..", "publish.js"), "factorio", dir, "--dry-run",
		]);
		t2.equal(stderr, "");
		t2.match(stdout, "Requesting current releases of cli_publish_test");
		t2.match(stdout, `Uploading new release ${path.join(dir, "cli_publish_test_1.0.0.zip")}`);
	});
});
