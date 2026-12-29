import t from "tap";
import "@clusterio/web_ui/testing";
import * as webUi from "../dist/browser/src/index.js";

t.test("index", async t1 => {
	t1.test("exports what plugins can use", async t2 => {
		// Removing or renaming any of these breaks plugins
		t2.strictSame(Object.keys(webUi).sort(), [
			"AssignInstanceModal", "BaseConfigTree", "Control", "ControlConnector", "ControlContext",
			"ControllerConfigTree", "DraggingContext", "FactorioIcon", "InstanceConfigTree",
			"InstanceControlButton", "InstanceControlButtonPermissions", "InstanceList", "InstanceRcon",
			"InstanceStatusTag", "Link", "LogConsole", "PageHeader", "PageLayout", "ResourceNotes", "ResourceState",
			"SavesList", "SectionHeader", "WebHooks", "bootstrap", "calculateFirstSeen", "calculateLastSeen",
			"exportLocaleStore", "exportPrototypeMetadataStore", "formatFirstSeen", "formatLastSeen",
			"getUserStats", "isUserOnline", "notify", "notifyErrorHandler", "resolveLocalisedString", "saveJson",
			"sortFirstSeen", "sortLastSeen", "useAccount", "useColumnSearch", "useDefaultModPack",
			"useExportLocale", "useExportPrototypeMetadata", "useHost", "useHostPairings", "useHosts",
			"useInstance", "useInstanceConfig", "useInstances", "useMod", "useModPack", "useModPacks", "useMods",
			"useNote", "useNotes", "useResourceState", "useRole", "useRoles", "useRolesOfUser", "useRowNavigation",
			"useSaves", "useSavesOfInstance", "useSystems", "useTableQueryState", "useUser", "useUsers",
		]);
		t2.strictSame(Object.entries(webUi).filter(([, value]) => value === undefined), []);
	});
});
