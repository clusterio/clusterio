# Working on Clusterio

Clusterio manages distributed Factorio servers through a controller, hosts, and plugins.

Read [contributing](CONTRIBUTING.md) for the project map, setup, commands, debugging, tests, and code style.
For PR reviews, follow the [review guide](docs/devs/pr-review-guide.md), including its candidate ledger and final evidence audit.
Use the detailed guides for the affected area:

- [Communication and routing](docs/devs/communication.md), [wire protocol](docs/devs/protocol.md), and [configuration](docs/devs/config-system.md).
- [Plugins](docs/devs/writing-plugins.md), plugin migration to [2.0](docs/devs/plugin-migration-to-2.0.md) and [2.1](docs/devs/plugin-migration-to-2.1.md), and [Factorio/Lua](docs/devs/developing-for-clusterio.md).
- [Compatibility policies](docs/devs/decisions.md) and [releases](docs/devs/release-workflow.md).


## Working rules

- Inspect `git status` before editing.
  Preserve unrelated work and external plugin repositories; continue an existing task branch.
- Read the relevant source and tests before changing behavior.
  If documentation and implementation disagree, report the discrepancy and distinguish observed behavior from intended policy.
  Update affected documentation in the same change.
- Before disabling, patching or working around a dependency, check its documented options and source for a supported setting.
  If a workaround needs another workaround, revisit the first decision instead of patching the next symptom.
- Comment why, not what the code already says.
  When editing, copying or moving a comment, check its claims still hold; fix or remove it if not.
- Follow nearby code and `.oxlintrc.json`: tabs, double quotes, semicolons, and `.js` extensions in relative TypeScript imports.
  Import shared public APIs through `@clusterio/lib` and check Node/browser exports when changing them.
- Run commands from the root using the pinned pnpm version and the [documented Node requirements](CONTRIBUTING.md#supported-nodejs-and-factorio-versions).
  Install with `pnpm install --no-frozen-lockfile`; the lockfile is intentionally ignored.
- `pnpm build` compiles TypeScript.
  It does not regenerate validators or production web bundles; use the appropriate package's `prepare` script.
  Edit sources, not generated outputs.
- Start validation with focused tests, then run `pnpm test` and `pnpm lint` for code changes when possible.
  Tests that need Factorio are skipped if it is not installed, so report which were skipped.
  Integration tests recreate `temp/test/` and use fixed port ranges; do not run competing suites.
- Report checks, failures, skips, and unverified behavior precisely.
  Documentation-only changes need path, command, and formatting checks.
- Preview cleanup with `node scripts/clean.js --dry-run`; see the [cleanup scopes](CONTRIBUTING.md#cleaning-generated-and-runtime-files).
  Runtime-data deletion and release publication require explicit authorization.
  Keep local configs, credentials, runtime data, and generated output out of commits.
- Follow the [PR template](.github/pull_request_template.md), including `### Changelog` (`None.` when appropriate).
