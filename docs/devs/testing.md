# Testing

The tests use [node-tap](https://node-tap.org/).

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
├── clusterio/          # Controller, hosts and ctl running together
├── factorio/           # Tests that start Factorio
├── plugins/            # One test per first-party plugin, with only that plugin loaded
├── file/               # Fixtures, such as test_plugin and a self-signed certificate
├── manual/             # Tests to do by hand
└── testing/            # Helpers for the integration tests

plugins/
└── <plugin>/
    └── tests/          # Plugin unit tests, named *.test.ts

scripts/
└── tests/              # Unit tests of the scripts for releases and CI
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

`@clusterio/lib/testing`, `@clusterio/host/testing`, `@clusterio/controller/testing`, `@clusterio/ctl/testing` and `@clusterio/web_ui/testing` export helpers for tap tests.
Their sources are in each package's `testing/` folder.
Plugins use them the same way, with tap installed as a dev dependency.
Neither the main entry points nor the web UI bundle import them.
The helpers only import types from tap and take the test object `t` as an argument, so tap is an optional peer dependency and production installs don't get it.
They hold no module-level state, as several copies of lib can be loaded at once.

Reach for a helper before writing a local one.
If two test files need the same local helper, move it into the package's `testing/` folder.

Test doubles are named by what they do:

- `mock` stands in for something and returns canned values: `mockClock`, `mockFetch`, `MockSocket`.
- `intercept` replaces a method on a real object, records each call and answers it: `interceptSendTo`, `interceptRcon`, `interceptCalls`.
- `capture` records calls and lets them through, or returns nothing that matters, like tap's `t.capture`.

Don't call anything fake.

Helpers that build something for a test are named by what they return:

- `setup` builds the real object, wires interceptors into it and returns them alongside it: `setupHost`, `setupInstance`, `setupController`, `setupCtl`.
  Each of `setupInstance`, `setupController` and `setupCtl` has a variant that also loads a plugin, such as `setupInstancePlugin`.
- `test` registers subtests on `t` and returns nothing to work with: `testJsonSerialisable`, `testTransitionMap`.
- `mock` returns a stand-in instead of the real thing: `mockHost` is a plain object typed as a `Host`.

Local helpers in a test file follow the same names, such as `setupMod` or `interceptStart`.
Helpers that only build a value without taking `t` can use `make`, such as `makeSave`.

#### Plugins

A plugin test loads the plugin's entrypoint into a real controller, instance or ctl:

```ts
import t from "tap";
import { setupControllerPlugin } from "@clusterio/controller/testing";
import { setupInstancePlugin } from "@clusterio/host/testing";
import controllerEntrypoint from "../dist/node/controller.js";
import instanceEntrypoint from "../dist/node/instance.js";
import { plugin } from "../dist/node/index.js";
import { ItemsRequest, ItemsEvent } from "../dist/node/messages.js";

t.test("controller stores items", async t1 => {
	const { handle, sendTo } = await setupControllerPlugin(t1, { plugin, entrypoint: controllerEntrypoint });
	await handle(new ItemsEvent(["iron"]));
	t1.strictSame(await handle(new ItemsRequest()), ["iron"]);
	t1.strictSame(sendTo.of(ItemsEvent), [new ItemsEvent(["iron"])]);
});

t.test("instance forwards items", async t1 => {
	const { ipc, rcon, sendTo } = await setupInstancePlugin(t1, { plugin, entrypoint: instanceEntrypoint });
	sendTo.reply(ItemsRequest, ["iron"]);
	rcon.reply("/sc items.dump()", "[]");
	ipc("items", ["copper"]);
	// ...
});
```

`setupControllerPlugin`, `setupInstancePlugin` and `setupCtlPlugin` take the options of `setupController`, `setupInstance` and `setupCtl` along with `plugin` and `entrypoint`, and return the same as those with a few additions.
They register the plugin's config fields and messages, intercept `sendTo` and give the plugin a recording logger as `log`.
For controllers and instances `handle(message, src?, dst?)` calls the handler the plugin registered for the message, after passing the message and the response through JSON and their schemas, as a link would.
`setupControllerPlugin` puts the database in a test dir, takes `setup` to add instances or users before the entrypoint runs, and sends from instance 1 by default.
`setupInstancePlugin` makes a running instance with `setupInstance`, intercepts `sendRcon` and adds `ipc(name, data)` to emit the plugin's IPC events.

#### From lib

- Clock: `mockClock(t, start?)` replaces `Date.now`, `setTimeout`, `setInterval` and their clear functions.
  `clock.advance(ms)` runs the timers that become due, intervals as often as they would have run.
  `clock.pending()` and `clock.delays()` show what is scheduled, `clock.run(timer)` runs one now.
  Pass `{ timers: false }` as the third argument to only mock `Date.now`, for code that waits on real time passing.
- Promises: `settle(times?)` waits for pending callbacks, `waitFor(condition)` polls until a condition holds and `collect(iterable)` gathers what an async iterable yields.
- Calls: `interceptCalls(t, object, method, respond?)` records each call in `calls` and answers from `queue(...values)`, `queueError(...errors)`, the persistent `error` or `respond`.
  `interceptSendTo(t, link)` builds on it for links and the controller: `reply(Class, value)` answers requests, `of(Class)` lists the messages sent of a class.
  `interceptRcon(t, instance)` does the same for RCON: `reply(command, text)` and `commands()`.
  `t.intercept` makes the method non-enumerable, so pass objects with intercepted methods through `plainCopy` before giving them to `t.mockImport`.
  `mockFetch(t, respond)` replaces `fetch` and lists `urls()` and `requests()`, `jsonResponse(body)` builds a response.
- Events: `captureEvents(emitter, "update")` records the argument of each `update` event, `captureEvents(emitter, ["close", "error"])` records which of the events fired, with their arguments.
- Handlers: `messageHandler(linkOrController, { src, dst })` returns `handle(message)` as above.
- Logging: `nullLogger()` discards everything, `recordingLogger()` records each message and `messages(level)` lists them.
  `captureConsole(t)` records console output without printing it.
- Metrics: `findCollector(name)` finds a collector in the default registry by metric name, `gaugeValues(gauge)` returns the values of a gauge by label key.
- Links: `addr` is `lib.Address.fromShorthand`.
  `recordedConnector` and `recordedLink` put a recorder on the other end of a connector or link, `recordedLink` also returns its `log` and `receive(message)`.
  `linkPair`, `JsonVirtualConnector`, `TestWebSocketConnector`, `TestClientConnector` and `MockSocket` connect links without a network, `nextMessage` waits for a message.
- Exchange strings: `exchangeStrings` holds map exchange strings from Factorio 1.1 to 2.1.18, `default_v1_1` with the default settings and the others with changed ones.
- Versions: `sourceVersion(version)` types a string as a mod version.
- Users: `permissionRecorder(denied)` makes a user that records permission checks and denies one permission, `controlRequest(name, data)` makes the request message a permission check gets.
- Plugins: `registerPlugin(plugin)` adds a plugin's config fields and registers its messages, skipping those already registered.
  `pluginInfo(name)` makes plugin info for code that takes it, `pluginPackage(name)` makes a plugin package for `t.testdir`.
- Mods: `modInfo(name, version)` and `modRecord(name, version)` make mod info and mod pack entries.
- Files and processes: `inTestdir(t)` changes into a test dir until the test ends, `readJson`, `exists`, `zipBuffer`, `writeZip`, `readZip` and `readDir` read and write fixtures, `errorWithCode` makes errors like the ones `fs` throws, `noStack` makes one without a stack trace, `lockContents` holds lock files as `LockFile` writes them.
  `keepExitCode(t)` and `setEnv(t, name, value)` restore the process state after the test, `listen(t, server)` listens on a free localhost port and `serveHttp(t, handler)` returns the URL of a server on one.
- Schemas: `testJsonSerialisable` checks the [JSON serialisable class pattern](json-serialisable-classes.md): a value survives `JSON.stringify` and `fromJSON`, and the serialised form matches `jsonSchema` and has every value of the sample.
  Only `0`, `""` and `false` may be left out, as they are the usual defaults.
  Samples are generated from the schema, with and without optional properties.
  Those with optional properties avoid these defaults, so a field that `fromJSON` or `toJSON` forgets fails the test.
  On top of those, each union branch, enum value and boolean gets a sample where it differs from the default and everything else stays the same.
  This covers every possible value of each union without trying every combination of them.
  `packages/lib/tests/data/json_serialisable.test.ts` runs it for every serialisable class exported by `@clusterio/lib`, so new data classes and messages are covered without adding a test.
  Schemas the generator cannot satisfy, such as strings that must parse as a mod dependency, get hand written samples in that file.
  An empty list of samples leaves out an optional property, for fields that are read but never written.
- State machines: `testTransitionMap(t, map, { initial, terminal })` checks a `lib.StateTransitions` map: every state is reachable from `initial`, terminal states have no exits and every other state can reach a terminal state.
  Leave out `terminal` for a machine that cycles, then every state must lead back to `initial`.
  `assertTransitionPath(t, map, states)` asserts that the map allows each step of a path, such as the states a class goes through on start and stop.

#### From host

- `setupInstance(t)` makes an `Instance` on a real `FactorioServer`.
  The server methods that spawn or talk to Factorio throw until the test intercepts them, so these tests never start a process.
  `mockHost(fields)` is the host it gets by default.
- `setupHost(t)` makes a `Host` without a controller whose instances come from `setupInstance`.
  It records what the host sends in `send` and logs to `log`.
- `setupInstancePlugin(t, { plugin, entrypoint })`, see above.
- `RecordingInstancePlugin` and `RecordingHostPlugin` handle every hook and record each call in `calls`.
- `freeplaySave(dir)`, `modulePlugin(files)`, `spamModule()` and `freeplayControl` are save and plugin module fixtures for the save patching tests.

#### From controller

- `setupController(t)` makes a `Controller` that is not started, with its database in a test dir and the auth secret `testAuthSecret`.
  It logs to a recording logger returned as `log`.
  Pass `dir` if the test also calls `t.testdir()`, a second call wipes the directory.
- `addInstance`, `addHost`, `addUser` and `addMods` add records to it.
  `addUser(controller, name, permissions)` gives the user a role with those permissions.
- `addHostConnection(t, controller, id)` adds a stand-in host connection and returns the `sendTo` interceptor every message to the host goes through.
- `connectControl(controller, id)` and `connectHost(controller, id)` add a real `ControlConnection` or `HostConnection` with a `Link` on the other end, `controllerPeer(dst)` makes the connector pair under them.
- `serveController(t, controller)` serves the web app and WebSocket on a free localhost port and returns its `url`, `{ routes: true }` adds the HTTP API to it, `postJson(url, body)` posts to it.
- `MockServerSocket` stands in for the `ws` socket a `WsServerConnector` reads from.
- `setupControllerPlugin(t, { plugin, entrypoint })`, see above.

#### From ctl

- `setupCtl(t, { format, config })` makes a real `Ctl` with every built-in command and intercepts what the commands send to the controller as `sendTo`.
  `run("instance list --templates")` parses and runs a command line, pass an array when an argument has spaces in it.
  `printed()` lists the lines printed and `log` records what was logged.
- `setupCtlPlugin(t, { plugin, entrypoint })`, see above.

#### From web_ui

Importing `@clusterio/web_ui/testing` puts a [jsdom](https://github.com/jsdom/jsdom) window in the globals.
Import it before React, antd or a component, as they check for a DOM when they load.

- `setupPage(t, Component, props, options)` renders a component with [React Testing Library](https://testing-library.com/docs/react-testing-library/intro/) inside a router and a control from `setupControl`.
  It returns the queries for the document, such as `getByRole`, along with `location()` and everything `setupControl` returns.
  `path` is where the router starts, `route` is the pattern for pages that read parameters from the path.
- `setupHook(t, hook, options)` does the same for a hook and returns `result.current` and `rerender(props)`.
- `setupControl(t, { account, permissions, updates })` makes the web interface's `Control`, logged in and with `sendTo` intercepted.
  Subscriptions sync with the matching event in `updates`, or with no data.
  `emit(event)` delivers an event from the controller and `setPermissions(permissions)` changes the account.
- `setupWebPlugin(t, { plugin, entrypoint, ...options })` loads a plugin's web entrypoint into the control from `setupControl`.
  Pass what it returns as the `control` option of `setupPage` to render `page(path)`, a component from `loginForms`, `inputComponents` or `extensionComponents`, or a core page the plugin adds to.
- `mockDefaultModPack(t, sendTo, { locale, metadata })` answers with a default mod pack and serves its export, for item names and icons.
- `openMenu(button)` opens an antd dropdown and returns the queries for its menu.
- `makeInstance`, `makeHost`, `makeSave` and `makeSystemInfo` build the details the controller sends from the fields that matter to the test.
- `settlePage()` waits for responses and the updates they cause.
- `chooseOption(select, option)` picks an option in an antd select, `optionTexts()` lists the options shown, `inputByLabel(label)` finds the input of a form field, `tableRows(table?)` reads the cell text of an antd table and `waitForNotifications(count?)` waits for notifications and returns their text.
- `mockStyleSheets(t)` adds what jsdom lacks for the icons of exported prototypes, `rules()` reads their styles.
- `clickColumn(title)` sorts an antd table and `toggleColumnFilter(title)` opens or closes the filter of a column.
- `chooseFiles(files, input?)` picks files in a file input and `captureDownloads(t)` returns a function that reads the files saved so far.
- `mockUploads(t)` lists the files uploaded with an antd Upload, each waits for `respond(status, body)`.
- `mockSmallScreen(t)` lays pages out as on a phone.
- `setupPluginCluster(t, { controller, hosts, latest })` makes a control for a cluster where machines have plugins, to pass to `setupPage` as `control`.
  `makePlugin` and `makeSystem` build the plugins and system metrics it uses.
- `act`, `fireEvent`, `screen`, `waitFor` and `within` are the ones from React Testing Library.

```ts
import t from "tap";
import * as lib from "@clusterio/lib";
import { fireEvent, setupPage } from "@clusterio/web_ui/testing";
import InstancesPage from "../../dist/browser/src/components/InstancesPage.js";

t.test("opens an instance when its row is clicked", async t1 => {
	const { getByText, location } = await setupPage(t1, InstancesPage, {}, { updates: [
		new lib.InstanceDetailsUpdatesEvent([new lib.InstanceDetails("Nauvis", 1, undefined, undefined, "stopped", undefined)]),
	] });
	fireEvent.click(getByText("Nauvis"));
	t1.equal(location(), "/instances/1/view");
});
```

Tests for the web part of a plugin go in `plugins/<plugin>/tests/web/`.
They load the compiled `dist/browser/`, so import the plugin and its messages from there too:

```ts
import t from "tap";
import { setupPage, setupWebPlugin } from "@clusterio/web_ui/testing";
import { plugin } from "../../dist/browser/index.js";
import { ItemsRequest } from "../../dist/browser/messages.js";
import entrypoint from "../../dist/browser/web/index.js";

t.test("shows the items", async t1 => {
	const control = await setupWebPlugin(t1, { plugin, entrypoint });
	control.sendTo.reply(ItemsRequest, ["iron"]);
	const { getByText } = await setupPage(t1, control.page("/items"), {}, { control });
	t1.ok(getByText("iron"));
});
```

The tests load the output of `tsc`, which is written for a bundler.
`@clusterio/web_ui/testing/register`, loaded with `node-arg` in `.taprc` or the `tap` field of a plugin's package.json, resolves its imports in Node.js.
It only does so for tests in `packages/web_ui/tests/` and `plugins/<plugin>/tests/web/`.
Don't use `t.mockImport` in those, it hangs on Node.js 22. Add a query such as `?copy=1` to the import to load a new copy of a module.
Images and stylesheets import as their file name.
jsdom has no layout, so sizes are 0 and `scrollTo` does nothing.


## Integration tests

Files in `tests/` run the real controller, host and ctl as separate processes, and Factorio in `tests/factorio/` and `tests/plugins/`.
Their helpers are in `tests/testing/` and imported with a relative path.

```ts
import t from "tap";
import { noFactorio, setupCluster } from "../testing/index.ts";

t.test("research", { skip: noFactorio }, async t1 => {
	const { createInstance, ctl } = await setupCluster(t1, { factorio: true });
	const instance = await createInstance("test");
	await ctl("instance start test");
	t1.equal(await instance.sendRcon("/sc rcon.print(game.tick >= 0)"), "true\n");
});
```

- `setupCluster(t, { plugins, config, factorio, mods })` configures and starts a controller and a host with the commands a user would run, and stops them when the test ends.
  Set up one cluster per file.
  It loads no plugins unless `plugins` lists them, and core tests only list `testPlugin`, so a broken first-party plugin can't fail them.
  Hosts have no Factorio install unless `factorio` is set.
  `mods` lists mods to build and add to the mod pack.
- `ctl(command)` runs a clusterioctl command in the test process and returns what it printed, `execCtl(command, env)` runs it in its own process.
  `control` is the control connection used by `ctl`, `control.subscribe(Event)` collects the updates sent for an event.
- `startHost(name, config, env)` adds a host, `joinHost(name, dir)` starts one that has to join the cluster again, and `restartHost(host)` stops and starts one.
  `env` adds environment variables, such as `NODE_EXTRA_CA_CERTS`.
- `createInstance(name, { config, host })` creates an instance and assigns it.
  The instance's `sendRcon(command)` runs a command, `sendJson(channel, data)` sends data to the host like the `send_json` of the clusterio module.
- `waitForValue(t, get, expected, message)` asserts state that is updated in the background, `waitForStatus(t, instance, status)` does it for the status of an instance.
- `getTestPort()` returns a free port from the block of the tap worker, so files running in parallel don't use the same ones.
- `noFactorio` is the skip reason if there is no Factorio install in `factorio/`, `factorioAtLeast(version)` compares the version tested with.

The tests in a file share its cluster and can share a running instance, as starting Factorio for each would take minutes.
Tests that change the state of an instance in ways others would notice create their own.
Nothing here can join a game, so what a plugin does for an online player is only tested up to the request the save would send or get.

`tests/plugins/<plugin>.test.ts` starts a cluster with only that plugin, so a broken plugin fails its own file and nothing else.

The files and logs of each cluster are kept in `temp/test/<path of the test>/`, and CI uploads the logs.


## Running

| Command | Runs |
| --- | --- |
| `pnpm test` | Every TAP test in one shared worker pool. |
| `pnpm test:unit` | `packages/<package>/tests/`, except the web interface, and `scripts/tests/`. |
| `pnpm test:web` | The web interface, `packages/web_ui/tests/` and `plugins/<plugin>/tests/web/`. |
| `pnpm test:integration` | `tests/`, skipping the tests that need Factorio if it is not installed. |
| `pnpm test:clusterio` | The tests in `tests/` that don't need Factorio. |
| `pnpm test:factorio` | The tests in `tests/` that need Factorio. |
| `pnpm test:plugins` | `plugins/<plugin>/tests/`, except `web/`. |
| `pnpm test:coverage` | Every TAP test with a text and HTML coverage report in `.tap/report/`. |
| `pnpm test:ci-coverage` | `test:unit` and `test:plugins` with the lcov report CI uploads to Codecov, `.tap/report/lcov.info`. |
| `pnpm test:ci-coverage-web` | `test:web` with the same report. |
| `pnpm test:typecheck` | `tsc` over each `packages/<package>/tests/tsconfig.json`, the plugin tests, `tests/` and `scripts/tests/`. |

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

CI runs the unit tests in `.github/workflows/node.js.yml` on every supported Node.js.
The web interface runs in browsers, so its tests only run on the latest Node.js.
`packages/web_ui/tests/vite.test.ts` covers building plugins, which happens in Node.js, and runs with the unit tests.
Coverage reported to Codecov comes from the unit tests on the oldest supported Node.js and the web interface tests.
The integration tests run on the latest Node.js, the ones that start Factorio on every supported Factorio version.
