import t from "tap";
import * as messages from "../dist/node/messages.js";
import { jsonSamples, jsonSerialisableClasses, testJsonSerialisable } from "@clusterio/lib/testing";

for (const [name, Class] of jsonSerialisableClasses(messages)) {
	t.test(name, async t1 => {
		testJsonSerialisable(t1, Class, jsonSamples(Class));
	});
}
