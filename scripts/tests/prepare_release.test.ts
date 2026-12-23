import t from "tap";

import { addChangelogEntry, releaseNotes, setPackageVersion } from "../prepare_release.mts";

t.test("scripts/prepare_release", async t1 => {
	t1.test("setPackageVersion()", async t2 => {
		t2.test("replaces only the package version", async t3 => {
			const text = (version: string) => `${JSON.stringify({
				name: "@clusterio/lib",
				version,
				dependencies: { a: "2.1.1" },
			}, null, "\t")}\n`;
			t3.equal(setPackageVersion(text("2.1.1"), "2.2.0"), text("2.2.0"));
		});
		t2.test("throws if there is no version", async t3 => {
			t3.throws(() => setPackageVersion('{\n\t"name": "x"\n}\n', "2.2.0"), /No version field/);
		});
	});

	t1.test("addChangelogEntry()", async t2 => {
		const changelog = "# Changelog\n\n## Version 2.1.1\n\n### Fixes\n\n- Old fix.\n";

		t2.test("adds the entry above the previous release", async t3 => {
			t3.equal(
				addChangelogEntry(changelog, "2.1.2", "### Fixes\n\n- New fix.\n"),
				"# Changelog\n\n## Version 2.1.2\n\n### Fixes\n\n- New fix.\n\n\n" +
				"## Version 2.1.1\n\n### Fixes\n\n- Old fix.\n",
			);
		});
		t2.test("throws if the version already has an entry", async t3 => {
			t3.throws(() => addChangelogEntry(changelog, "2.1.1", "- Fix."), /already has an entry/);
		});
	});

	t1.test("releaseNotes()", async t2 => {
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

		t2.test("returns the entry with GitHub references", async t3 => {
			t3.equal(
				releaseNotes(changelog, "2.1.2"),
				"### Fixes\n\n- Fixed clusterio/clusterio#12 and clusterio/clusterio#13.\n\n" +
				"### Contributors\n\n@a-b, @c",
			);
		});
		t2.test("returns the last entry up to the end of the file", async t3 => {
			t3.equal(releaseNotes(changelog, "2.1.1"), "- Old.");
		});
		t2.test("throws if the version has no entry", async t3 => {
			t3.throws(() => releaseNotes(changelog, "2.1.3"), /no entry for 2\.1\.3/);
		});
	});
});
