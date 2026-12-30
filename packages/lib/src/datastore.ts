import path from "path";
import fs from "node:fs/promises";
import { EventEmitter } from "events";

import { atomicOverwriteFile } from "./file_ops.js";
import { SubscribableValue } from "./subscriptions.js";
import type { Logger } from "./logging.js";
import { ControllerConfig } from "./config/index.js";

type DatastoreKey = string | number;
type DatastoreValue = string | number | boolean | object;

// Abstract class which can provide saving and loading capabilities to a datastore
export abstract class DatastoreProvider<
	K extends DatastoreKey,
	V extends DatastoreValue,
> {
	abstract save(data: Map<K, V>): Promise<void>;
	abstract load(): Promise<Map<K, V>>;
}

// Store all data in memory, used as a default and should be avoided
export class MemoryDatastoreProvider<
	K extends DatastoreKey,
	V extends DatastoreValue,
> extends DatastoreProvider<K, V> {
	constructor(
		private value = new Map<K, V>()
	) {
		super();
	}

	async save(data: Map<K, V>) {
		this.value = new Map(data);
	}

	async load(): Promise<Map<K, V>> {
		return new Map(this.value);
	}
}

type JsonProviderOptions<K, V, Raw, J, Serialized> = {
	logger: Logger,
	filePath: string,
	fromJson?: (json: J) => V,
	migrations?: (rawJson: Raw) => Serialized,
	finalise?: (obj: V, map: Map<K, V>) => V | undefined,
};

// The file is loaded and saved the same way for each layout, subclasses define the layout
abstract class JsonFileDatastoreProvider<
	K extends DatastoreKey,
	V extends DatastoreValue,
	Raw, // Content of the file
	J, // Intermediate type of each value returned from migrations
	Serialized,
> extends DatastoreProvider<K, V> {
	private logger: Logger;
	private filePath: string;
	private fromJson: (json: J) => V;
	private migrations: (rawJson: Raw) => Serialized;
	private finalise: (obj: V, map: Map<K, V>) => V | undefined;

	constructor(options: JsonProviderOptions<K, V, Raw, J, Serialized>) {
		super();
		this.logger = options.logger;
		this.filePath = options.filePath;
		this.fromJson = options.fromJson ?? (v => v as any as V);
		this.migrations = options.migrations ?? (v => v as any as Serialized);
		this.finalise = options.finalise ?? (v => v);
	}

	// Content to write to the file
	protected abstract toFile(data: Map<K, V>): unknown;

	// Values in the file and a function returning the key to store each under
	protected abstract fromFile(serialized: Serialized): Iterable<[raw: J, getKey: (value: V) => K]>;

	// Save the data to the json file
	async save(data: Map<K, V>) {
		this.logger.verbose(`Saving ${this.filePath}`);
		await atomicOverwriteFile(this.filePath, JSON.stringify(this.toFile(data), null, "\t"));
	}

	// Load the data from the json file
	async load(): Promise<Map<K, V>> {
		// Read the raw json from the file
		let rawJson;
		try {
			this.logger.verbose(`Loading ${this.filePath}`);
			rawJson = JSON.parse(await fs.readFile(this.filePath, { encoding: "utf8" }));
		} catch (err: any) {
			if (err.code !== "ENOENT") {
				throw err;
			}
			return new Map();
		}

		// Convert to data class objects
		let serializedCount = 0;
		const result = new Map<K, V>();
		for (const [raw, getKey] of this.fromFile(this.migrations(rawJson))) {
			const final = this.finalise(this.fromJson(raw), result);
			if (final !== undefined) { result.set(getKey(final), final); }
			serializedCount += 1;
		}

		// Save a backup if the map does not contain all values (happens where there are duplicates)
		if (result.size < serializedCount) {
			const backupPath = `${this.filePath}.${Date.now()}.bak`;
			this.logger.warn(
				`Duplicates detected in ${this.filePath}, a backup was written to: ${backupPath}`
			);
			await atomicOverwriteFile(backupPath, JSON.stringify(rawJson, null, "\t"));
		}

		return result;
	}
}

// Store all data within a json object file, for values that do not contain their key
export class JsonDatastoreProvider<
	V extends DatastoreValue,
	J, // Intermediate type returned from migrations
> extends JsonFileDatastoreProvider<string, V, Record<string, unknown>, J, Record<string, J>> {
	protected toFile(data: Map<string, V>) {
		return Object.fromEntries(data);
	}

	protected* fromFile(serialized: Record<string, J>): Iterable<[J, () => string]> {
		for (const [key, raw] of Object.entries(serialized)) {
			yield [raw, () => key];
		}
	}
}

// Store all data within a json array file where each element has a unique id
export class JsonIdDatastoreProvider<
	V extends DatastoreValue & { id: DatastoreKey },
	J, // Intermediate type returned from migrations
> extends JsonFileDatastoreProvider<V["id"], V, Array<unknown>, J, Array<J>> {
	protected toFile(data: Map<V["id"], V>) {
		return [...data.values()];
	}

	// The id is read from the value as finalise can change it
	protected* fromFile(serialized: Array<J>): Iterable<[J, (value: V) => V["id"]]> {
		for (const raw of serialized) {
			yield [raw, value => value.id];
		}
	}
}

// Implements a similar interface to a map
export abstract class Datastore<
	K extends DatastoreKey,
	V extends DatastoreValue,
	U = V,
> extends EventEmitter<{
		"update": [ updates: U[] ],
	}> {
	private dirty = false;
	private saving: Promise<void> = Promise.resolve();

	constructor(
		private provider: DatastoreProvider<K, V> = new MemoryDatastoreProvider(),
		protected data = new Map<K, V>(),
	) {
		super();
	}

	// Get the file path based on the controller config
	static getFilePath(config: ControllerConfig, file: string) {
		return path.resolve(config.get("controller.database_directory"), file);
	}

	// Save the datastore to the provider
	async save() {
		// Saves run one at a time so an older snapshot can't be written after a newer one.
		const save = this.saving.catch(() => {}).then(async () => {
			if (!this.dirty) {
				return;
			}
			// Cleared before writing so changes made while saving are saved by the next save.
			this.dirty = false;
			try {
				await this.provider.save(this.data);
			} catch (err) {
				this.dirty = true;
				throw err;
			}
		});
		this.saving = save;
		await save;
	}

	// Load the datastore from the provider
	async load() {
		this.data = await this.provider.load();
		this.dirty = false;
	}

	// Set the dirty flag and call update handlers
	protected touch(updates: U[]) {
		if (updates.length) {
			this.dirty = true;
			this.emit("update", updates);
		}
	}

	// Returns true if the datastore has the value, false otherwise
	has(key: K) {
		return this.data.has(key);
	}

	// Get a value from from the datastore
	get(key: K) {
		return this.data.get(key) as Readonly<V> ?? undefined;
	}

	// Get a mutable reference to a value in the datastore, call set after use
	getMutable(key: K) {
		return this.data.get(key);
	}

	// Allow getting the size of the datastore
	get size() {
		return this.data.size;
	}

	// Allow iterating through the datastore like a Map.
	[Symbol.iterator](): IterableIterator<[K, Readonly<V>]> {
		return this.data.entries();
	}

	// Returns all values in the datastore
	values() {
		return this.data.values() as IterableIterator<Readonly<V>>;
	}

	// Returns all values in the datastore as mutable references, call setMany after use
	valuesMutable() {
		return this.data.values();
	}

	keys() {
		return this.data.keys();
	}
}

// General key value mapping which can be saved and loaded with the file system
export class KeyValueDatastore<
	K extends DatastoreKey,
	V extends DatastoreValue,
> extends Datastore<K, V, [key: K, value: V, isDeleted?: boolean]> {
	// Create a datastore populated with the data loaded from the provider
	static async fromProvider<K extends DatastoreKey, V extends DatastoreValue>(provider: DatastoreProvider<K, V>) {
		return new this(provider, await provider.load());
	}

	// Set the value in the datastore, be careful of race conditions if you await any functions before calling set
	set(key: K, value: V) {
		this.setMany([[key, value]]);
	}

	// Set many values at once from an array of key value pairs
	setMany(pairs: [K, V][]) {
		for (const [k, v] of pairs) {
			this.data.set(k, v);
		}
		this.touch(pairs);
	}

	// Delete a value in the datastore
	delete(key: K) {
		this.deleteMany([key]);
	}

	// Delete many values at once from an array of keys
	deleteMany(keys: K[]) {
		const updates = [] as [K, V, true][];
		for (const key of keys) {
			if (!this.data.has(key)) {
				continue;
			}
			updates.push([key, this.data.get(key)!, true]);
			this.data.delete(key);
		}
		this.touch(updates);
	}
}

// A special implementation of the datastore to work directly with subscribable values
export class SubscribableDatastore<
	V extends SubscribableValue,
> extends Datastore<V["id"], V> {
	/** Last time an update occurred */
	lastUpdatedAtMs: number = 0;

	private static maxUpdatedAtMs(values: Iterable<SubscribableValue>) {
		let max = 0;
		for (const value of values) {
			// Prevent one NaN, undefined, +Inf or similar from breaking the datastore.
			if (Number.isFinite(value.updatedAtMs)) {
				max = Math.max(max, value.updatedAtMs);
			}
		}
		return max;
	}

	private incrementLastUpdatedMs() {
		this.lastUpdatedAtMs = Math.max(Date.now(), this.lastUpdatedAtMs + 1);
	}

	constructor(
		provider: DatastoreProvider<V["id"], V> = new MemoryDatastoreProvider(),
		data = new Map<V["id"], V>(),
	) {
		super(provider, data);
		this.lastUpdatedAtMs = SubscribableDatastore.maxUpdatedAtMs(this.data.values());
	}

	// Create a datastore populated with the data loaded from the provider
	static async fromProvider<V extends SubscribableValue>(provider: DatastoreProvider<V["id"], V>) {
		return new this(provider, await provider.load());
	}

	async load() {
		await super.load();
		this.lastUpdatedAtMs = SubscribableDatastore.maxUpdatedAtMs(this.data.values());
	}

	// Set the value in the datastore, be careful of race conditions if you await any functions before calling set
	set(value: V) {
		this.setMany([value]);
	}

	// Set many values at once from an array of key value pairs
	setMany(values: V[]) {
		this.incrementLastUpdatedMs();
		for (const value of values) {
			value.updatedAtMs = this.lastUpdatedAtMs;
			this.data.set(value.id, value);
		}
		this.touch(values);
	}

	// Delete a value in the datastore
	delete(value: V) {
		this.deleteMany([value]);
	}

	// Delete many values at once from an array of values
	deleteMany(values: V[]) {
		this.incrementLastUpdatedMs();
		for (const value of values) {
			value.isDeleted = true;
			value.updatedAtMs = this.lastUpdatedAtMs;
			this.data.delete(value.id);
		}
		this.touch(values);
	}
}
