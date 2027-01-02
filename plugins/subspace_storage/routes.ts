import type { Application, Request, Response } from "express";
import * as lib from "@clusterio/lib";

export function addApiRoutes(app: Application, items: lib.ItemDatabase) {

	/**
	 * GET endpoint to read the controllers current inventory of items.
	 *
	 * @memberof clusterioController
	 * @instance
	 * @alias api/inventory
	 * @returns {object[]} JSON [{name:"iron-plate", count:{normal:100}},{name:"copper-plate",count:{normal:5}}]
	 */
	app.get("/api/inventory", (_req: Request, res: Response) => {
		res.header("Access-Control-Allow-Origin", "*");
		res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept");
		let inventory = [];
		for (let [name, count] of items.getEntries()) {
			inventory.push({ name, count });
		}
		res.type("json");
		res.send(JSON.stringify(inventory));
	});

	/**
	 * GET endpoint to read the controllers inventory as an object with key:value pairs
	 *
	 * @memberof clusterioController
	 * @instance
	 * @alias api/inventoryAsObject
	 * @returns {object} JSON {"iron-plate":{"normal":100}, "copper-plate":{"normal":5}}
	 */
	app.get("/api/inventoryAsObject", (_req: Request, res: Response) => {
		res.header("Access-Control-Allow-Origin", "*");
		res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept");
		res.type("json");
		res.send(JSON.stringify(items.serialize()));
	});
}
