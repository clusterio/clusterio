import assert from "node:assert/strict";

import { addChangelogEntry, releaseNotes, setPackageVersion } from "../scripts/prepare_release.mts";


describe("scripts/prepare_release", function() {
	describe("setPackageVersion()", function() {
		it("replaces only the package version", function() {
			const text = (version) => `${JSON.stringify({
				name: "@clusterio/lib",
				version,
				dependencies: { a: "2.1.1" },
			}, null, "\t")}\n`;
			assert.equal(setPackageVersion(text("2.1.1"), "2.2.0"), text("2.2.0"));
		});
		it("throws if there is no version", function() {
			assert.throws(() => setPackageVersion('{\n\t"name": "x"\n}\n', "2.2.0"), /No version field/);
		});
	});

	describe("addChangelogEntry()", function() {
		const changelog = "# Changelog\n\n## Version 2.1.1\n\n### Fixes\n\n- Old fix.\n";

		it("adds the entry above the previous release", function() {
			assert.equal(
				addChangelogEntry(changelog, "2.1.2", "### Fixes\n\n- New fix.\n"),
				"# Changelog\n\n## Version 2.1.2\n\n### Fixes\n\n- New fix.\n\n\n" +
				"## Version 2.1.1\n\n### Fixes\n\n- Old fix.\n",
			);
		});
		it("throws if the version already has an entry", function() {
			assert.throws(() => addChangelogEntry(changelog, "2.1.1", "- Fix."), /already has an entry/);
		});
	});

	describe("releaseNotes()", function() {
		const changelog = [
			"# Changelog",
			"",
			"## Version 2.1.2",
			"",
			"### Fixes",
			"",
			"- Fixed [#12](<https://github.com/clusterio/clusterio/issues/12>) " +
				"and [#13](<https://github.com/clusterio/clusterio/pull/13>).",
			"",
			"### Contributors",
			"",
			"[@a-b](<https://github.com/a-b>), [@c](<https://github.com/c>)",
			"",
			"",
			"## Version 2.1.1",
			"",
			"- Old.",
		].join("\n");

		it("returns the entry with GitHub references", function() {
			assert.equal(
				releaseNotes(changelog, "2.1.2"),
				"### Fixes\n\n- Fixed clusterio/clusterio#12 and clusterio/clusterio#13.\n\n" +
				"### Contributors\n\n@a-b, @c",
			);
		});
		it("returns the last entry up to the end of the file", function() {
			assert.equal(releaseNotes(changelog, "2.1.1"), "- Old.");
		});
		it("throws if the version has no entry", function() {
			assert.throws(() => releaseNotes(changelog, "2.1.3"), /no entry for 2\.1\.3/);
		});
	});
});
