# Testing

The unit tests use [node-tap](https://node-tap.org/) and run next to the Mocha suite in `test/`.
Mocha is removed once this suite has similar coverage.
Write new unit tests with tap.

Tests are TypeScript, run by Node.js directly with type stripping.
`type-strip-only` in `.taprc` keeps tap from compiling them with ts-node, so only [erasable syntax](https://www.typescriptlang.org/tsconfig/#erasableSyntaxOnly) works: no enums, parameter properties or namespaces.
Relative imports use the `.ts` extension.
Packages are imported by name, which resolves to their compiled output, so build before running.
Packages only export their entry points, so a test reaches the internals of its own package with a relative path such as `../dist/node/src/Instance.js`.


## Layout

```
packages/
└── <package>/
    └── tests/          # Unit tests, mirroring the package's src/

tests/
└── integrations/       # Cross-package and host integration tests

plugins/
└── <plugin>/
    └── test/           # Plugin-owned tests, named *.test.ts
```

Only files ending in `.test.ts` are run.
For example the tests for `packages/lib/src/link/link.ts` are in `packages/lib/tests/link/link.test.ts`.
The `files` list in each package.json leaves out `tests/`, so the tests are not published.
Fixtures used by one package's tests live in that package's `tests/` folder, without the `.test.ts` suffix.


## Writing tests

Nest tests as `file > class > method > test name`, or `file > function > test name` for plain functions.
Name the imported instance `t` and the nested contexts `t1`, `t2`, `t3`.

```ts
import t from "tap";
import * as lib from "@clusterio/lib";

t.test("RoleMapping", async t1 => {
	t1.test("add()", async t2 => {
		t2.test("adds a role", async t3 => {
			// ...
		});
	});
	t1.test("remove()", async t2 => {
		t2.test("removes an existing role", async t3 => {
			// ...
		});
	});
});
```

- Use the real classes wherever practical.
- Mock single functions and methods with `t.intercept`, `t.capture` or `t.mockImport`, not whole classes.
- Mock external boundaries such as the network, timers and other nondeterministic sources.
- Each test creates the mutable state it needs.
  No test may depend on another test having run or passed.
- Share immutable fixtures and expensive read-only resources at module scope.
- Mark known bugs with `{ todo: "reason" }` so they show up without failing the run.
- Match errors with `t.throws(fn, new lib.InvalidValueError("message"))`.
  tap compares the error's `name` and message, and lib errors set their `name` to the class, so this checks the exact class.
  A base class such as `lib.ClientError` does not match a subclass.
  Use `{ name, message }` for errors with extra fields, such as the validation errors on `InvalidMessage`.

Each test file runs in its own process, in parallel with the others.
Keep files independent of each other.
Parallel subtests (`t.jobs`) are for independent asynchronous work within one file.
Tests that need an exclusive resource such as a fixed port go in a directory marked with `serial` in `.taprc`.


### Test helpers

`@clusterio/lib/testing` and `@clusterio/host/testing` export helpers for tap tests.
Their sources are in `packages/lib/testing/` and `packages/host/testing/`.
Plugins can use them too, with tap installed as a dev dependency.
Neither the main `@clusterio/lib` entry point nor the web UI bundle imports them.
The helpers only import types from tap and take the test object `t` as an argument, so tap is an optional peer dependency and production installs don't get it.

```ts
import t from "tap";
import { nullLogger, recordedLink, addr } from "@clusterio/lib/testing";
import { testInstance } from "@clusterio/host/testing";
```

From lib:

- `nullLogger()` discards everything, `recordingLogger()` records each message.
- `fakeClock(t)` replaces `Date.now`, `setTimeout` and `clearTimeout` with a clock advanced by hand.
- `addr` is `lib.Address.fromShorthand`.
  `recordedLink`, `linkPair`, `JsonVirtualConnector`, `TestWebSocketConnector`, `TestClientConnector` and `FakeSocket` connect links without a network, `nextMessage` and `settle` wait for them.
- `permissionRecorder(denied)` makes a user that records permission checks and denies one permission.
- `testJsonSerialisable` checks the [JSON serialisable class pattern](json-serialisable-classes.md): a value survives `JSON.stringify` and `fromJSON`, and the serialised form matches `jsonSchema`.
  Samples are generated from the schema, with and without optional properties.
  On top of those, each union branch, enum value and boolean gets a sample where it differs from the default and everything else stays the same.
  This covers every possible value of each union without trying every combination of them.
  `packages/lib/tests/data/json_serialisable.test.ts` runs it for every serialisable class exported by `@clusterio/lib`, so new data classes and messages are covered without adding a test.
  Schemas the generator cannot satisfy, such as strings that must parse as a mod dependency, get hand written samples in that file.
- `testTransitionMap(t, map, { initial, terminal })` checks a `lib.StateTransitions` map: every state is reachable from `initial`, terminal states have no exits and every other state can reach a terminal state.
  Leave out `terminal` for a machine that cycles, then every state must lead back to `initial`.
  `assertTransitionPath(t, map, states)` asserts that the map allows each step of a path, such as the states a class goes through on start and stop.

From host:

- `testInstance(t)` makes an `Instance` on a real `FactorioServer`.
  The server methods that spawn or talk to Factorio throw until the test intercepts them, so these tests never start a process.
- `testHost(t)` makes a `Host` without a controller whose instances come from `testInstance`.

The helpers hold no module-level state, as several copies of lib can be loaded at once.


## Running

| Command | Runs |
| --- | --- |
| `pnpm test:tap` | Every TAP test in one shared worker pool, as CI does. |
| `pnpm test:unit` | `packages/<package>/tests/`. |
| `pnpm test:integration` | `tests/integrations/`. |
| `pnpm test:plugins` | `plugins/*/test/**/*.test.ts`. |
| `pnpm test:coverage` | Every TAP test with a text and HTML coverage report in `.tap/report/`. |
| `pnpm test:ci-coverage` | Every TAP test with the lcov report CI uploads to Codecov, `.tap/report/lcov.info`. |
| `pnpm test:typecheck` | `tsc` over each `packages/<package>/tests/tsconfig.json`. |

These scripts build first.
For a single package or file, build and call tap directly.
Pass a file or a quoted glob, tap finds nothing when given a directory.

```sh
pnpm build
pnpm exec tap --disable-coverage "packages/lib/tests/**/*.test.ts"
pnpm exec tap --disable-coverage packages/lib/tests/link/link.test.ts
```

`--grep` selects subtests by name, one pattern per level.
`--jobs=<n>` sets the number of test files run at once, which defaults to the number of CPUs.
Run tap from the root rather than through `pnpm -r`, which would run a worker pool per package.

Keep tap's default plugins.
Changing the plugin list in `.taprc` makes tap rebuild itself with `tap build`, which needs an admin terminal on Windows.

CI runs this suite in `.github/workflows/node.js.yml` on every supported Node.js without Factorio.
Coverage reported to Codecov comes from this suite on the oldest supported Node.js.
CI still runs the Mocha integration and CLI tests with `pnpm integration-test`, but not the other Mocha tests.
