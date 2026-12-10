import assert from "node:assert/strict";
import fs from "node:fs/promises";

import { checkPullRequestBody } from "../scripts/pr_to_changelog.mts";
import { findChangelogProblems } from "../scripts/check_pr_changelog.mts";


describe("scripts/check_pr_changelog", function() {
	function body(...lines) {
		return ["Description.", "", "### Changelog", ...lines].join("\r\n");
	}

	it("accepts entries in a code block", function() {
		const text = body(
			"```",
			"### Features",
			"- Added doodad. #12",
			"",
			"### Fixes",
			"- Fixed [#13](https://github.com/clusterio/clusterio/issues/13)",
			"```",
		);
		assert.deepEqual(findChangelogProblems(text), []);
		assert.deepEqual({ ...checkPullRequestBody(text).changelog }, {
			"Features": ["Added doodad. #12"],
			"Fixes": ["Fixed #13"],
		});
	});
	it("accepts None. in place of the code block", function() {
		assert.deepEqual(findChangelogProblems(body("", "None. Only changes CI.")), []);
	});
	it("rejects a missing body or section", function() {
		assert.deepEqual(findChangelogProblems(null), ["Pull request has no body"]);
		assert.deepEqual(findChangelogProblems("Description only."), ["\"### Changelog\" header not found"]);
		assert.deepEqual(findChangelogProblems(body("Text")), ["Code block not found after header"]);
		assert.deepEqual(findChangelogProblems(body("```", "### Fixes")), ["End of code block not found after header"]);
		assert.deepEqual(findChangelogProblems(body("```", "", "```")), [
			"Code block is empty, replace it with \"None.\" if nothing applies",
		]);
	});
	it("rejects None. inside the code block", function() {
		assert.deepEqual(findChangelogProblems(body("```", "None.", "```")), [
			"\"None.\" on line 1 must replace the code block, not sit inside it",
		]);
	});
	it("rejects malformed entries", function() {
		const text = body("```", "- Orphan #1", "### Bugs", "- Fixed it", "Loose text", "```");
		assert.deepEqual(findChangelogProblems(text), [
			"Unexpected content \"- Orphan #1\" outside of a changelog section on line 1",
			"Changelog section Bugs on line 2 is not one of " +
				"Major Features, Features, Fixes, Changes, Breaking Changes, Meta",
			"Changelog entry on line 3 does not reference an issue",
			"Unexpected content \"Loose text\" on line 4",
		]);
	});
	it("accepts #this as a reference to the pull request", function() {
		const text = body("```", "### Fixes", "- Fixed doodad. #this", "- Fixed #thistle", "```");
		assert.deepEqual(findChangelogProblems(text), ["Changelog entry on line 3 does not reference an issue"]);
		const pr = { number: 50, pull_request: {} };
		const result = checkPullRequestBody(text, pr, [pr]);
		assert.deepEqual(result.warnings, ["Changelog entry on line 3 does not reference an issue"]);
		assert.deepEqual({ ...result.changelog }, { "Fixes": ["Fixed doodad. #50", "Fixed #thistle"] });
	});
	describe("pull request template", function() {
		const block = /```\n[^`]*```\n/;
		let template;
		before(async function() {
			template = await fs.readFile(".github/pull_request_template.md", "utf8");
		});

		it("is rejected unedited", function() {
			assert.deepEqual(findChangelogProblems(template), [2, 5, 8, 11].map(line => (
				`Placeholder "- ..." on line ${line}, replace it with an entry or delete it`
			)));
		});
		it("passes with the entry shown in its instructions", function() {
			const entry = /^- .* #123$/m.exec(template)[0];
			const text = template.replace(block, `\`\`\`\n### Fixes\n${entry}\n\`\`\`\n`);
			assert.deepEqual(findChangelogProblems(text), []);
			assert.deepEqual({ ...checkPullRequestBody(text).changelog }, { "Fixes": [entry.slice(2)] });
		});
		it("passes with the None line shown in its instructions", function() {
			const none = /^None\..*$/m.exec(template)[0];
			assert.deepEqual(findChangelogProblems(template.replace(block, `${none}\n`)), []);
		});
	});
});
