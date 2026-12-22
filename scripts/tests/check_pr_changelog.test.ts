import t from "tap";
import fs from "node:fs/promises";

import { checkPullRequestBody } from "../pr_to_changelog.mts";
import type { Issue } from "../github_api.mts";
import { findChangelogProblems } from "../check_pr_changelog.mts";

t.test("scripts/check_pr_changelog", async t1 => {
	function body(...lines: string[]) {
		return ["Description.", "", "### Changelog", ...lines].join("\r\n");
	}

	t1.test("accepts entries in a code block", async t2 => {
		const text = body(
			"```",
			"### Features",
			"- Added doodad. #12",
			"",
			"### Fixes",
			"- Fixed [#13](https://github.com/clusterio/clusterio/issues/13)",
			"```",
		);
		t2.same(findChangelogProblems(text), []);
		t2.same({ ...checkPullRequestBody(text).changelog }, {
			"Features": ["Added doodad. #12"],
			"Fixes": ["Fixed #13"],
		});
	});
	t1.test("accepts None. in place of the code block", async t2 => {
		t2.same(findChangelogProblems(body("", "None. Only changes CI.")), []);
	});
	t1.test("rejects a missing body or section", async t2 => {
		t2.same(findChangelogProblems(null), ["Pull request has no body"]);
		t2.same(findChangelogProblems("Description only."), ["\"### Changelog\" header not found"]);
		t2.same(findChangelogProblems(body("Text")), ["Code block not found after header"]);
		t2.same(findChangelogProblems(body("```", "### Fixes")), ["End of code block not found after header"]);
		t2.same(findChangelogProblems(body("```", "", "```")), [
			"Code block is empty, replace it with \"None.\" if nothing applies",
		]);
	});
	t1.test("rejects None. inside the code block", async t2 => {
		t2.same(findChangelogProblems(body("```", "None.", "```")), [
			"\"None.\" on line 1 must replace the code block, not sit inside it",
		]);
	});
	t1.test("rejects malformed entries", async t2 => {
		const text = body("```", "- Orphan #1", "### Bugs", "- Fixed it", "Loose text", "```");
		t2.same(findChangelogProblems(text), [
			"Unexpected content \"- Orphan #1\" outside of a changelog section on line 1",
			"Changelog section Bugs on line 2 is not one of " +
				"Major Features, Features, Fixes, Changes, Breaking Changes, Meta",
			"Changelog entry on line 3 does not reference an issue",
			"Unexpected content \"Loose text\" on line 4",
		]);
	});
	t1.test("accepts #this as a reference to the pull request", async t2 => {
		const text = body("```", "### Fixes", "- Fixed doodad. #this", "- Fixed #thistle", "```");
		t2.same(findChangelogProblems(text), ["Changelog entry on line 3 does not reference an issue"]);
		const pr = { number: 50, pull_request: {} } as Issue;
		const result = checkPullRequestBody(text, pr, [pr]);
		t2.same(result.warnings, ["Changelog entry on line 3 does not reference an issue"]);
		t2.same({ ...result.changelog }, { "Fixes": ["Fixed doodad. #50", "Fixed #thistle"] });
	});
	t1.test("pull request template", async t2 => {
		const block = /```\n[^`]*```\n/;
		const template = await fs.readFile(".github/pull_request_template.md", "utf8");

		t2.test("is rejected unedited", async t3 => {
			t3.same(findChangelogProblems(template), [2, 5, 8, 11].map(line => (
				`Placeholder "- ..." on line ${line}, replace it with an entry or delete it`
			)));
		});
		t2.test("passes with an entry", async t3 => {
			const text = template.replace(block, "```\n### Fixes\n- Fixed doodad. #123\n```\n");
			t3.same(findChangelogProblems(text), []);
			t3.same({ ...checkPullRequestBody(text).changelog }, { "Fixes": ["Fixed doodad. #123"] });
		});
		t2.test("passes with None. in place of the code block", async t3 => {
			t3.same(findChangelogProblems(template.replace(block, "None. Only changes tests.\n")), []);
		});
	});
});
