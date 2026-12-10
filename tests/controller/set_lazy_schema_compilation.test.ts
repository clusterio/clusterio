import t from "tap";

t.test("set_lazy_schema_compilation", async t1 => {
	t1.test("turns on lazy schema compilation", async t2 => {
		t2.equal((globalThis as any).lazySchemaCompilation, undefined);
		await import("@clusterio/controller/dist/node/src/set_lazy_schema_compilation.js");
		t2.equal((globalThis as any).lazySchemaCompilation, true);
	});
});
