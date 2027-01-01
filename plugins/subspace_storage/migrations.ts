import * as lib from "@clusterio/lib";

export default function({ hooks, plugin }: lib.MigrationContext) {
	// migrate: neural_dole was removed after 2.1.2
	hooks.controllerConfig.attach(plugin.name, config => {
		if (config["subspace_storage.division_method"] === "neural_dole") {
			config["subspace_storage.division_method"] = "dole";
		}
		return config;
	});
}
