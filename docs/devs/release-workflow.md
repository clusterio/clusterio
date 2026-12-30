# Release workflow

## Update changelog

- CHANGELOG.md in the repository root
- The changelog.txt file in mod directories

Pull requests have a changelog section that is parsed and formatted by `node scripts/pr_to_changelog.mts`.
Entries reference an issue, or `#this` for the pull request itself, which the script replaces with the pull request number.
The prepare release script below adds its output to CHANGELOG.md, but changes to mods still have to be copied into the changelogs in the mod directories by hand.

The statistics compare the last release tag with the checked out commit, run `git fetch upstream --tags` first if the tag is missing.

If the script fails due to GitHub's 60/hour public access rate limit, you can set the `GH_TOKEN` environment variable to a fine-grained personal access token which has a much higher rate limits.

## Packages

Releases go through a pull request from a `release/<version>` branch.

1. Run the [Release workflow](../../.github/workflows/release.yml) from the Actions tab on `master` with the new version, e.g. `2.1.3`.
   It runs `scripts/prepare_release.mts` on a new `release/2.1.3` branch and opens a pull request for it.
   The script sets the version in the `package.json` files under `packages/` and `plugins/`, adds the changelog from merged pull requests to the top of CHANGELOG.md and commits it as "Prepare 2.1.3".
   If a merged pull request has a missing or malformed changelog section, the workflow fails and lists the problems.
   Fix the pull request description and run it again, or tick `force` to continue anyway. Entries with warnings are kept, pull requests whose changelog section could not be read are left out.

2. Review the pull request. Push to the branch to edit CHANGELOG.md, it is the source of the release notes.
   Merge it before any other pull request, anything merged in between is released without being in the notes.

3. Merging runs the [Publish workflow](../../.github/workflows/publish.yml).
   It tags the merge commit `v2.1.3`, creates the GitHub release with the CHANGELOG.md entry as its notes (`node scripts/release_notes.mts 2.1.3` prints them), and publishes the npm packages and Lua mods.
   The npm release includes the packages under `packages/` and the six core plugins under `plugins/`.
   Community plugins hosted in separate repositories have independent versions and releases.

GitHub Actions needs "Allow GitHub Actions to create and approve pull requests" enabled in the repository settings to open the pull request.
Workflows do not run for pull requests opened by the Actions token, so the release pull request has no CI checks.

To publish npm packages by hand instead, you need publish access to the @clusterio org on npm.
Run `scripts/prepare_release.mts` on a branch, merge it, then from a clean checkout of that commit:

```sh
pnpm install --no-frozen-lockfile
pnpm -r --filter='./packages/*' --filter='./plugins/*' --fail-if-no-match publish
```

## Plugins

1. Bump the version in the `package.json` file
2. Run `pnpm install --no-frozen-lockfile` in the repository root
3. Run `pnpm adduser` to authenticate
4. Run `pnpm publish` in the plugin/package directory

Before confirming the publish, ensure the packed size is approximately the same size as the last version (or within the expected size)

After publishing, test creating and installing the plugin on a fresh install.

## Lua mods

To publish lua mods like clusterio_lib, start by building from source:

```sh
pnpm run build-mod
```

or download the latest artifacts from the CI. When uploading the mods to the mod portal, make sure the latest version is the last version uploaded, as the game/mod portal/ingame updater isn't consistent in how it figures out the "latest version"

## Release notes

Release notes are expected to be published alongside new releases. We use the github releases system as well as posting in the #announcements channel on the discord. Major releases may warrant a ping.
