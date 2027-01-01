import * as lib from "@clusterio/lib";
import { Gauge } from "@clusterio/lib";


const prometheusDoleFactorGauge = new Gauge(
	"clusterio_subspace_storage_dole_factor_gauge",
	"The current dole division factor for this resource",
	{ labels: ["resource", "quality"] }
);

// If the server regularly can't fulfill requests, this number grows until
// it can. Then it slowly shrinks back down.
let _doleDivisionFactor: { [key:string]: number } = {};
export function doleDivider(
	{
		object,
		items,
		logItemTransfers,
		logger,
	} :{
		object: { name: string, quality: string, count: number },
		items: lib.ItemDatabase,
		logItemTransfers: boolean,
		logger: lib.Logger,
	},
) {
	let itemCount = items.getItemCount(object.name, object.quality);
	// lower rates will equal more dramatic swings
	const doleDivisionRetardation = 10;
	// a higher cap will divide the store more ways, but will take longer to
	// recover as supplies increase
	const maxDoleDivision = 250;

	const originalCount = Number(object.count) || 0;
	const doleFactor = _doleDivisionFactor[object.name+object.quality] || 0;
	object.count /= (doleFactor + doleDivisionRetardation) / doleDivisionRetardation;
	object.count = Math.round(object.count);
	if (logItemTransfers) {
		logger.verbose(
			`Serving ${object.count}/${originalCount} ${object.name} from ${itemCount} ${object.name} `+
			`with dole division factor ${doleFactor} `+
			`(real=${doleFactor + doleDivisionRetardation}), `+
			`item is ${itemCount > object.count?"stocked":"short"}.`
		);
	}

	// Enough in stock, serve the request
	if (itemCount > object.count) {
		// If successful, increase dole
		const key = object.name + object.quality;
		_doleDivisionFactor[key] = Math.max(_doleDivisionFactor[key] || 1, 1) - 1;
		items.removeItem(object.name, object.count, object.quality);

		prometheusDoleFactorGauge
			.labels(object.name, object.quality)
			.set(_doleDivisionFactor[key] || 0);
		return object.count;
	}

	// if we didn't have enough, attempt giving out a smaller amount next time
	const key = object.name + object.quality;
	_doleDivisionFactor[key] = Math.min(maxDoleDivision, Math.max(_doleDivisionFactor[key] || 1, 1) * 2);
	prometheusDoleFactorGauge
		.labels(object.name, object.quality)
		.set(_doleDivisionFactor[key]);
	return 0;
}
