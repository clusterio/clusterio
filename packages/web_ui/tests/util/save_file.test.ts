import t, { type Test } from "tap";
import { interceptCalls, mockClock } from "@clusterio/lib/testing";
import "@clusterio/web_ui/testing";
import { saveFile, saveJson } from "../../dist/browser/src/util/save_file.js";

/** Record downloads, jsdom can not follow links */
function setupDownloads(t1: Test) {
	const downloads: { name: string, url: string }[] = [];
	const clock = mockClock(t1);
	const create = interceptCalls(t1, URL, "createObjectURL", () => "blob:http://localhost/1");
	const revoke = interceptCalls(t1, URL, "revokeObjectURL");
	function onClick(this: HTMLAnchorElement) {
		this.addEventListener("click", event => { event.preventDefault(); });
		this.dispatchEvent(new window.MouseEvent("click", { cancelable: true }));
		downloads.push({ name: this.download, url: this.href });
	}
	t1.intercept(window.HTMLAnchorElement.prototype, "click", { value: onClick });
	return { downloads, clock, create, revoke };
}

t.test("util/save_file", async t1 => {
	t1.test("saveFile()", async t2 => {
		t2.test("downloads the content under the given name", async t3 => {
			const { downloads, create } = setupDownloads(t3);
			const blob = new Blob(["content"]);
			saveFile("save.zip", blob);
			t3.strictSame(downloads, [{ name: "save.zip", url: "blob:http://localhost/1" }]);
			t3.equal(create.calls[0][0], blob);
		});
		t2.test("frees the content once the download had time to start", async t3 => {
			const { clock, revoke } = setupDownloads(t3);
			saveFile("save.zip", new Blob(["content"]));
			clock.advance(29_999);
			t3.strictSame(revoke.calls, []);
			clock.advance(1);
			t3.strictSame(revoke.calls, [["blob:http://localhost/1"]]);
		});
	});
	t1.test("saveJson()", async t2 => {
		t2.test("downloads formatted JSON", async t3 => {
			const { downloads, create } = setupDownloads(t3);
			saveJson("config.json", { a: [1] });
			t3.equal(downloads[0].name, "config.json");
			const blob = create.calls[0][0] as Blob;
			t3.equal(blob.type, "application/json");
			t3.equal(await blob.text(), '{\n  "a": [\n    1\n  ]\n}');
		});
	});
});
