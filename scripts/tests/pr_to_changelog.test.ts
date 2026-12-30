import child_process from "node:child_process";
import t from "tap";
import { interceptCalls, jsonResponse, mockFetch } from "@clusterio/lib/testing";

import { generateReleaseNotes } from "../pr_to_changelog.mts";

t.test("scripts/pr_to_changelog", async t1 => {
	t1.beforeEach(t2 => { t2.capture(console, "log"); });

	t1.test("generateReleaseNotes() starts from the newest release of master", async t2 => {
		const release = (version: string, targetCommitish: string) => ({
			tag_name: `v${version}`,
			target_commitish: targetCommitish,
			created_at: "2026-11-22T15:00:00Z",
		});
		const older = release("2.1.2", "master");
		const mergeCommit = "0123456789abcdef0123456789abcdef01234567";
		for (const [name, releases, expected] of [
			["made by the Publish workflow", [release("2.1.3", mergeCommit), older], "v2.1.3"],
			["made by hand", [release("2.1.3", "master"), older], "v2.1.3"],
			["and skips other branches", [release("1.2.0", "1.x"), older], "v2.1.2"],
		] as const) {
			t2.test(name, async t3 => {
				const fetched = mockFetch(t3, (url, init) => {
					if (url.endsWith("/releases")) {
						return jsonResponse(releases);
					}
					if (url.includes("/compare/")) {
						return jsonResponse({ total_commits: 1234 });
					}
					return jsonResponse([]);
				});
				const execFile = interceptCalls(t3, child_process, "execFile", (...args: any[]) => {
					args.at(-1)(null, { stdout: " 1000 files changed, 1 insertion(+), 22 deletions(-)\n" });
				});
				const notes = await generateReleaseNotes();
				t3.match(fetched.urls().find(url => url.includes("/compare/")), `/compare/${expected}...master`);
				t3.strictSame(execFile.calls[0].slice(0, 2), ["git", ["diff", "--shortstat", expected, "HEAD"]]);
				t3.match(
					notes.github,
					"Commits: 1,234  Pull Requests: 0  Files Changed: 1,000  Additions: +1  Deletions: -22",
				);
			});
		}
	});
});
