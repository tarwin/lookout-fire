// Defensible-space and home-hardening tasks, ranked for one home.
// Guidance follows common CAL FIRE / NFPA Firewise zone advice: 0-5 ft, 5-30 ft, 30-100 ft.

import type { Profile } from "./profile.ts";

export interface Task {
	key: string;
	title: string;
	/** The concrete action, used as the fallback text and as facts for the model. */
	action: string;
	/** Why it matters, in one line. */
	why: string;
	score: (p: Profile) => number;
}

export const TASKS: Task[] = [
	{
		key: "wood_roof",
		title: "Plan for your wood shake roof",
		action:
			"Wood shake roofs are the single biggest ignition risk. Clear all leaves and needles off it now, and get a quote for a Class A fire-rated roof.",
		why: "Embers land on roofs first, and wood shakes catch easily.",
		score: (p) => (p.roof === "wood_shake" ? 100 : 0),
	},
	{
		key: "zone0",
		title: "Clear the first 5 feet",
		action:
			"Clear everything that can burn within 5 ft of the walls: bark mulch, dead plants, doormats, stored wood or boxes. Gravel or bare soil is best.",
		why: "Most homes that burn are lit by embers landing right next to the walls.",
		score: () => 80,
	},
	{
		key: "fence_gate",
		title: "Break the fence-to-house fuse",
		action:
			"Your wood fence touches the house. Replace the last 5 ft next to the house with a metal gate or panel.",
		why: "A burning wood fence carries fire straight to the wall like a fuse.",
		score: (p) => (p.fence_attached ? 85 : 0),
	},
	{
		key: "deck_under",
		title: "Clean under the deck",
		action:
			"Clear everything stored under your deck and sweep out leaves. Later, close off the underside with 1/8-inch metal mesh.",
		why: "Embers blow under decks and light what's stored there.",
		score: (p) => (p.deck ? 75 : 0),
	},
	{
		key: "vents",
		title: "Ember-proof your vents",
		action:
			"Cover attic, eave and crawlspace vents with 1/8-inch metal mesh. Hardware stores sell it by the roll.",
		why: "Embers get sucked into attics through vents and start fires inside.",
		score: (p) => (p.vents === "covered" ? 0 : p.vents === "not_covered" ? 78 : 60),
	},
	{
		key: "gutters",
		title: "Clear roof and gutters",
		action: "Clean dead leaves and pine needles out of your gutters and off the roof.",
		why: "Dry debris in gutters catches embers right at the roof line.",
		score: (p) => (p.trees_30ft === "lots" ? 72 : p.trees_30ft === "few" ? 62 : 40),
	},
	{
		key: "limb_trees",
		title: "Limb up nearby trees",
		action:
			"Trim tree branches up to 6-10 ft off the ground, and keep branches at least 10 ft from the roof and chimney.",
		why: "Low branches let ground fire climb into the trees and onto the roof.",
		score: (p) => (p.trees_30ft === "lots" ? 70 : p.trees_30ft === "few" ? 55 : 0),
	},
	{
		key: "zone1",
		title: "Tidy the 5 to 30 foot zone",
		action:
			"Within 30 ft: remove dead plants and branches, keep grass under 4 inches, and leave gaps between shrubs and trees.",
		why: "Breaks in fuel slow a fire down and keep flames away from the house.",
		score: (p) => (p.trees_30ft === "lots" ? 65 : 50),
	},
	{
		key: "firewood",
		title: "Move firewood and propane",
		action: "Move firewood piles and spare propane tanks at least 30 ft from the house.",
		why: "A woodpile against the house is fuel delivered to your wall.",
		score: () => 45,
	},
	{
		key: "go_bag",
		title: "Pack a go-bag",
		action:
			"Pack a go-bag: meds, documents, chargers, N95 masks, water. And sign up for your county's emergency alerts.",
		why: "If you have to evacuate, minutes matter.",
		score: () => 35,
	},
];

export function rankTasks(p: Profile, exclude: Set<string> = new Set()): Task[] {
	return TASKS.filter((t) => !exclude.has(t.key) && t.score(p) > 0).sort(
		(a, b) => b.score(p) - a.score(p),
	);
}

export function taskByKey(key: string): Task | undefined {
	return TASKS.find((t) => t.key === key);
}

const TASK_IMAGES: Record<string, string> = {
	wood_roof: "task-roof",
	zone0: "task-zone0",
	fence_gate: "task-fence",
	deck_under: "task-deck",
	vents: "task-vents",
	gutters: "task-gutters",
	limb_trees: "task-trees",
	zone1: "task-zone1",
	firewood: "task-firewood",
	go_bag: "task-gobag",
};

/** Site path of the illustration for a task, e.g. "/img/task-zone0.jpg". */
export function taskImage(key: string): string | null {
	const name = TASK_IMAGES[key];
	return name ? `/img/${name}.jpg` : null;
}
