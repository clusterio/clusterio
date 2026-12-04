// Prints the GitHub release notes for a version from its CHANGELOG.md entry.
// Usage: node scripts/release_notes.mts <version>
import fs from "node:fs/promises";
import path from "node:path";
import { releaseNotes } from "./prepare_release.mts";

const [version] = process.argv.slice(2);
if (!version) {
	console.error("Usage: node scripts/release_notes.mts <version>");
	process.exitCode = 1;
} else {
	const changelog = await fs.readFile(path.resolve(import.meta.dirname, "..", "CHANGELOG.md"), "utf8");
	console.log(releaseNotes(changelog, version));
}
