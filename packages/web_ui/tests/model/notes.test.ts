import t from "tap";
import * as lib from "@clusterio/lib";
import { setupHook } from "@clusterio/web_ui/testing";
import { useNote, useNotes } from "../../dist/browser/src/model/notes.js";

const updates = [new lib.NoteUpdatesEvent([
	new lib.Note("host", "1", "On a host", "admin", 1), new lib.Note("instance", "1", "On an instance", "admin", 1),
])];

t.test("model/notes", async t1 => {
	t1.test("useNotes()", async t2 => {
		t2.test("follows updates to the notes", async t3 => {
			const { result, emit } = await setupHook(t3, useNotes, { updates });
			const contents = () => [...result.current[0].values()].map(note => note.content);
			t3.strictSame(contents(), ["On a host", "On an instance"]);
			await emit(new lib.NoteUpdatesEvent([new lib.Note("host", "1", "Edited", "admin", 2)]));
			t3.strictSame(contents(), ["Edited", "On an instance"]);
		});
	});
	t1.test("useNote()", async t2 => {
		t2.test("finds the note on the resource", async t3 => {
			const { result, rerender } = await setupHook(
				t3, (id: number | undefined) => useNote("instance", id), { updates, props: 1 },
			);
			t3.match(result.current, [{ content: "On an instance" }, true]);
			rerender(2);
			t3.strictSame(result.current, [undefined, true]);
			rerender(undefined);
			t3.strictSame(result.current, [undefined, true]);
		});
	});
});
