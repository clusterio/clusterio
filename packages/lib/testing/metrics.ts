import * as lib from "../index.js";

/** Collector in the default registry with the given metric name */
export function findCollector(name: string): any {
	return lib.defaultRegistry.collectors.find(collector => (collector as any).metric?.name === name);
}

/** Values of a gauge by label key, the key is empty for a gauge without labels */
export async function gaugeValues(gauge: lib.Gauge): Promise<Record<string, number>> {
	const values: Record<string, number> = {};
	for await (const result of gauge.collect()) {
		Object.assign(values, Object.fromEntries(result.samples.get("")!));
	}
	return values;
}
