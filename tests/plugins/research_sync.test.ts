import path from "node:path";
import t from "tap";
import { factorioAtLeast, noFactorio, setupCluster, waitForValue, type TestInstance } from "../testing/index.ts";

/** Run Lua with force and the technology tech in scope, returns what the expression is afterwards */
async function technology(instance: TestInstance, name: string, expression: string, script = "") {
	const response = await instance.sendRcon(
		`/sc local force = game.forces.player local tech = force.technologies["${name}"] ` +
		`${script} rcon.print(tostring(${expression}))`
	);
	return response.trim();
}

// Technologies can only be researched after the ones they require
const unlock = "for _, required in pairs(tech.prerequisites) do required.researched = true end";
const queue = "force.research_queue[1] and force.research_queue[1].name";

t.test("research_sync", { skip: noFactorio }, async t1 => {
	const { createInstance, ctl } = await setupCluster(t1, {
		plugins: [path.join("plugins", "research_sync")], factorio: true,
	});
	async function createRunning(name: string) {
		const instance = await createInstance(name);
		// Research in progress is sent every 79 ticks, the game has to run without players
		await ctl(`instance config set-prop ${name} factorio.settings auto_pause false`);
		await ctl(`instance start ${name}`);
		return instance;
	}
	const alpha = await createRunning("alpha");
	const beta = await createRunning("beta");

	t1.test("research finished on an instance is finished on the others", async t2 => {
		t2.equal(await technology(beta, "stone-wall", "tech.researched"), "false");
		await technology(alpha, "stone-wall", "tech.researched", "tech.researched = true");
		await waitForValue(t2, () => technology(beta, "stone-wall", "tech.researched"), "true", "researched on beta");
	});

	t1.test("progress of the instances is added up", async t2 => {
		for (const instance of [alpha, beta]) {
			await technology(instance, "logistics", "", unlock);
		}
		const progress = (instance: TestInstance) => technology(
			instance, "logistics", "force.current_research == tech and string.format('%.2f', force.research_progress)",
		);
		await technology(alpha, "logistics", "", "force.add_research(tech) force.research_progress = 0.25");
		await technology(beta, "logistics", "", "force.add_research(tech)");
		await waitForValue(t2, () => progress(beta), "0.25", "alpha's progress is on beta");
		await technology(beta, "logistics", "", "force.research_progress = force.research_progress + 0.5");
		await waitForValue(t2, () => progress(alpha), "0.75", "progress of both is on alpha");
	});

	const skip = !factorioAtLeast("2.0.56") && "Factorio has no research queue events";
	t1.test("the research queue is shared", { skip }, async t2 => {
		await technology(alpha, "military", "", `${unlock} force.research_queue = { tech }`);
		await waitForValue(t2, () => technology(beta, "military", queue), "military", "queued on beta");
		await technology(beta, "military", "", "force.cancel_current_research()");
		await waitForValue(t2, () => technology(alpha, "military", queue), "nil", "removed on alpha");
	});

	t1.test("an instance gets the research of the cluster when it starts", async t2 => {
		await technology(alpha, "heavy-armor", "", "tech.researched = true");
		await waitForValue(t2, () => technology(beta, "heavy-armor", "tech.researched"), "true", "cluster has it");
		const late = await createRunning("late");
		await waitForValue(t2, () => technology(late, "heavy-armor", "tech.researched"), "true", "researched on late");
	});
});
