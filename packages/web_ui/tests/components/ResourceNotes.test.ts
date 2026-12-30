import t, { type Test } from "tap";
import * as lib from "@clusterio/lib";
import { captureConsole } from "@clusterio/lib/testing";
import {
	type SetupPageOptions, fireEvent, setupPage, settlePage, waitForNotifications,
} from "@clusterio/web_ui/testing";
import { type ComponentProps, createElement } from "react";
import ResourceNotes from "../../dist/browser/src/components/ResourceNotes.js";

const updatedAtMs = Date.UTC(2026, 0, 2, 12);
const makeNote = (content: string, updatedBy = "admin", at = updatedAtMs) => (
	new lib.Note("host", "1", content, updatedBy, at)
);

/** Notes of host 1 */
async function setupNotes(
	t1: Test,
	note?: lib.Note,
	props: Partial<ComponentProps<typeof ResourceNotes>> = {},
	options: SetupPageOptions = {},
) {
	const page = await setupPage(t1, ResourceNotes, { resourceType: "host", resourceId: 1, ...props }, {
		updates: [new lib.NoteUpdatesEvent(note ? [note] : [])], ...options,
	});
	page.sendTo.reply(lib.NoteSetRequest, undefined);
	return {
		...page,
		async click(name: string) {
			fireEvent.click(page.getByRole("button", { name }));
			await settlePage(2);
		},
		editor: () => page.getByRole("textbox") as HTMLTextAreaElement,
		write(value: string) {
			fireEvent.change(page.getByRole("textbox"), { target: { value } });
		},
	};
}

t.test("components/ResourceNotes", async t1 => {
	t1.test("shows the note and who changed it", async t2 => {
		const { getByText } = await setupNotes(t2, makeNote("Some *text*"));
		t2.equal(getByText("text").tagName, "EM");
		t2.match(getByText(/^Last edited/).textContent, /^Last edited by admin on .*2026/);
	});
	t1.test("leaves out what is not known about the last change", async t2 => {
		const { emit, queryByText } = await setupNotes(t2, makeNote("text", "", 0));
		t2.notOk(queryByText(/^Last edited/));
		await emit(new lib.NoteUpdatesEvent([makeNote("text", "", updatedAtMs)]));
		t2.match(queryByText(/^Last edited/)!.textContent, /^Last edited on /);
	});
	t1.test("shows who changed a note without a time", async t2 => {
		const { getByText } = await setupNotes(t2, makeNote("text", "admin", 0));
		t2.equal(getByText(/^Last edited/).textContent, "Last edited by admin");
	});
	t1.test("says that there is no note", async t2 => {
		const { getByRole, getByText } = await setupNotes(t2);
		t2.ok(getByText("No note"));
		t2.ok(getByRole("button", { name: "Add note" }));
	});
	t1.test("can't be edited before it is loaded", async t2 => {
		captureConsole(t2);
		const page = await setupNotes(t2, undefined, {}, { permissions: ["core.note.update"] });
		page.sendTo.reply(lib.SubscriptionRequest, () => { throw new Error("Permission denied"); });
		page.control.notes.handleAccountEvent();
		await settlePage(2);
		t2.ok(page.getByText("Loading"));
		t2.equal((page.getByRole("button") as HTMLButtonElement).disabled, true);
	});
	t1.test("only shows what the account has permission for", async t2 => {
		const { container, getByText, queryByRole, setPermissions } = await setupNotes(
			t2, makeNote("text"), {}, { permissions: ["core.note.subscribe"] },
		);
		t2.ok(getByText("text"));
		t2.notOk(queryByRole("button"));
		await setPermissions([]);
		t2.equal(container.textContent, "");
	});
	t1.test("leaves out the header and keeps the button when compact", async t2 => {
		const { getByRole, queryByText, setPermissions, queryByRole } = await setupNotes(
			t2, makeNote("text"), { compact: true },
		);
		t2.notOk(queryByText("Notes"));
		t2.ok(getByRole("button", { name: "Edit" }));
		await setPermissions(["core.note.subscribe"]);
		t2.notOk(queryByRole("button"));
	});

	t1.test("text", async t2 => {
		t2.test("links mentions, except in code and links", async t3 => {
			const { getAllByRole, getByText } = await setupNotes(t3, makeNote(
				"See @host/7 and @user/#bot, `@host/8` or [@host/9](https://example.com/)"
			));
			t3.strictSame(getAllByRole("link").map(link => [link.textContent, link.getAttribute("href")]), [
				["7", "/hosts/7/view"], ["#bot", "/users/%23bot/view"], ["@host/9", "https://example.com/"],
			]);
			t3.equal(getByText("@host/9").getAttribute("target"), "_blank");
			t3.equal(getByText("@host/8").tagName, "CODE");
		});
		t2.test("keeps line breaks", async t3 => {
			const { getByText } = await setupNotes(t3, makeNote("first\nsecond @host/7\n**bold**"));
			t3.equal(getByText(/first/).querySelectorAll("br").length, 2);
		});
	});

	t1.test("editing", async t2 => {
		t2.test("saves the note", async t3 => {
			const { click, editor, getByRole, queryByRole, sendTo, write } = await setupNotes(t3, makeNote("old"));
			await click("Edit");
			t3.equal(editor().value, "old");
			write("new");
			const response = Promise.withResolvers<void>();
			sendTo.reply(lib.NoteSetRequest, () => response.promise);
			await click("Save");
			t3.equal((getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled, true);
			response.resolve();
			await settlePage(2);
			t3.strictSame(sendTo.of(lib.NoteSetRequest), [new lib.NoteSetRequest("host", "1", "new")]);
			t3.notOk(queryByRole("textbox"));
		});
		for (const modifier of ["ctrlKey", "metaKey"]) {
			t2.test(`saves the note with ${modifier} and enter`, async t3 => {
				const { click, editor, sendTo, write } = await setupNotes(t3);
				await click("Add note");
				write("new");
				fireEvent.keyDown(editor(), { key: "Enter" });
				await settlePage();
				t3.strictSame(sendTo.of(lib.NoteSetRequest), [], "enter alone starts a new line");
				fireEvent.keyDown(editor(), { key: "Enter", [modifier]: true });
				await settlePage();
				t3.strictSame(sendTo.of(lib.NoteSetRequest), [new lib.NoteSetRequest("host", "1", "new")]);
			});
		}
		t2.test("keeps the draft if saving fails", async t3 => {
			captureConsole(t3);
			const { click, editor, sendTo, write } = await setupNotes(t3, makeNote("old"));
			sendTo.reply(lib.NoteSetRequest, () => { throw new Error("Too long"); });
			await click("Edit");
			write("new");
			await click("Save");
			t3.strictSame(await waitForNotifications(), ["Error saving note\nToo long"]);
			t3.equal(editor().value, "new");
		});
		t2.test("drops the draft when cancelled", async t3 => {
			const { click, editor, getByText, sendTo, write } = await setupNotes(t3, makeNote("old"));
			await click("Edit");
			write("new");
			await click("Cancel");
			t3.ok(getByText("old"));
			await click("Edit");
			t3.equal(editor().value, "old");
			write("new");
			fireEvent.keyDown(editor(), { key: "Escape" });
			t3.ok(getByText("old"));
			t3.strictSame(sendTo.of(lib.NoteSetRequest), []);
		});
		t2.test("keeps the draft when others change the note", async t3 => {
			const { click, editor, emit, write } = await setupNotes(t3, makeNote("old"));
			await click("Edit");
			write("draft");
			await emit(new lib.NoteUpdatesEvent([makeNote("theirs", "other", updatedAtMs + 1)]));
			t3.equal(editor().value, "draft");
			await click("Cancel");
			await click("Edit");
			t3.equal(editor().value, "theirs");
		});
		t2.test("drops the draft when moving to another resource", async t3 => {
			const { click, queryByRole, rerender, write } = await setupNotes(t3, makeNote("old"));
			await click("Edit");
			write("draft");
			rerender(createElement(ResourceNotes, { resourceType: "host", resourceId: 2 }));
			t3.notOk(queryByRole("textbox"));
		});
	});
});
