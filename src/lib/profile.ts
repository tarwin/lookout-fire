// The home profile Lookout builds from a few onboarding questions.
// Nebius turns free-text answers ("metal roof, big oak over the garage") into these fields.

import {
	chat,
	parseJsonObject,
	type ChatMessage,
	type NebiusConfig,
	type Telemetry,
} from "./nebius.ts";

export type Roof = "metal" | "tile" | "asphalt" | "wood_shake" | "unknown";
export type Trees = "none" | "few" | "lots";
export type Vents = "covered" | "not_covered" | "unknown";

export interface Profile {
	roof?: Roof;
	deck?: boolean;
	fence_attached?: boolean;
	trees_30ft?: Trees;
	vents?: Vents;
}

/** Questions in order. Each one fills one or more profile fields. */
export const QUESTIONS: { fields: (keyof Profile)[]; text: string }[] = [
	{
		fields: ["roof"],
		text: "What's your roof made of? Metal, tile, asphalt shingle, wood shake, or not sure.",
	},
	{
		fields: ["deck", "fence_attached"],
		text: 'Is there a wood deck, or a wood fence that touches the house? (e.g. "deck yes, fence no")',
	},
	{
		fields: ["trees_30ft"],
		text: "Trees or big bushes within about 30 ft (10 m) of the house? None, a few, or a lot.",
	},
	{
		fields: ["vents"],
		text: "Last one: are your attic and crawlspace vents covered with fine metal mesh? Yes, no, or not sure.",
	},
];

export function nextQuestion(p: Profile): (typeof QUESTIONS)[number] | null {
	return QUESTIONS.find((q) => q.fields.some((f) => p[f] === undefined)) ?? null;
}

const EXTRACT_SYSTEM = `You extract facts about a home from a text message for a wildfire-prep assistant.
Return ONLY a JSON object. Include a key only if the message clearly answers it. Allowed keys and values:
- "roof": "metal" | "tile" | "asphalt" | "wood_shake" | "unknown"   (composition/comp shingle = asphalt; cedar shake = wood_shake; "not sure"/"dunno" = unknown)
- "deck": true | false            (a wood deck or wood porch attached to the house)
- "fence_attached": true | false  (a wood fence that touches or connects to the house)
- "trees_30ft": "none" | "few" | "lots"   (trees or big shrubs within ~30 ft of the house)
- "vents": "covered" | "not_covered" | "unknown"   (vents covered with fine metal mesh)
The question just asked is given for context; short answers like "yes", "no", "a few" answer that question.
If the message answers nothing, return {}.`;

const ROOFS: Roof[] = ["metal", "tile", "asphalt", "wood_shake", "unknown"];
const TREES: Trees[] = ["none", "few", "lots"];
const VENTS: Vents[] = ["covered", "not_covered", "unknown"];

function pick<T extends string>(allowed: T[], v: unknown): T | undefined {
	return typeof v === "string" && (allowed as string[]).includes(v) ? (v as T) : undefined;
}

export function cleanProfile(raw: Record<string, unknown>): Profile {
	const p: Profile = {};
	const roof = pick(ROOFS, raw.roof);
	if (roof) p.roof = roof;
	if (typeof raw.deck === "boolean") p.deck = raw.deck;
	if (typeof raw.fence_attached === "boolean") p.fence_attached = raw.fence_attached;
	const trees = pick(TREES, raw.trees_30ft);
	if (trees) p.trees_30ft = trees;
	const vents = pick(VENTS, raw.vents);
	if (vents) p.vents = vents;
	return p;
}

export async function extractProfile(
	cfg: NebiusConfig,
	message: string,
	askedQuestion: string | null,
): Promise<{ found: Profile; telemetry: Telemetry }> {
	const messages: ChatMessage[] = [
		{ role: "system", content: EXTRACT_SYSTEM },
		{
			role: "user",
			content: `Question just asked: ${askedQuestion ?? "(none)"}\nMessage: ${message}`,
		},
	];
	const { text, telemetry } = await chat(cfg, messages, {
		maxTokens: 120,
		temperature: 0,
		json: true,
	});
	return { found: cleanProfile(parseJsonObject(text) ?? {}), telemetry };
}

/**
 * Keyword fallback, used only when the model call fails, so a text never goes unanswered.
 * It only reads answers to the question that was just asked.
 */
export function keywordProfile(message: string, asked: (keyof Profile)[]): Profile {
	const m = message.toLowerCase();
	const yes = /\b(yes|yep|yeah|y|sure|we do|there is)\b/.test(m);
	const no = /\b(no|nope|nah|n|none|neither)\b/.test(m);
	const notSure = /not sure|dunno|don'?t know|unsure|no idea/.test(m);
	const p: Profile = {};
	if (asked.includes("roof")) {
		if (/metal|steel|tin/.test(m)) p.roof = "metal";
		else if (/tile|clay|concrete/.test(m)) p.roof = "tile";
		else if (/shake|cedar|wood/.test(m)) p.roof = "wood_shake";
		else if (/asphalt|shingle|comp/.test(m)) p.roof = "asphalt";
		else if (notSure) p.roof = "unknown";
	}
	if (asked.includes("deck") || asked.includes("fence_attached")) {
		const deck = /deck|porch/.exec(m);
		const fence = /fence/.exec(m);
		if (deck) p.deck = !negated(m, "(?:deck|porch)");
		if (fence) p.fence_attached = !negated(m, "fence");
		if (!deck && !fence && (yes || no)) {
			p.deck = yes;
			p.fence_attached = yes;
		}
		if (deck && !fence && no && !yes) p.fence_attached = false;
	}
	if (asked.includes("trees_30ft")) {
		if (/\b(lots?|many|tons|a lot|plenty|forest)\b/.test(m)) p.trees_30ft = "lots";
		else if (/\b(few|some|couple|one|two|1|2|3)\b/.test(m)) p.trees_30ft = "few";
		else if (no) p.trees_30ft = "none";
	}
	if (asked.includes("vents")) {
		if (notSure) p.vents = "unknown";
		else if (no) p.vents = "not_covered";
		else if (yes || /mesh|screen|covered/.test(m)) p.vents = "covered";
	}
	return p;
}

/** True when the clause mentioning `word` negates it: "no fence", "fence isn't attached", "deck: no". */
function negated(m: string, word: string): boolean {
	const neg = /\bno\b|\bnot\b|n't|\bisnt\b|\bwithout\b|\bnone\b/;
	const hasWord = new RegExp(word);
	return m
		.split(/[.,;]|\bbut\b|\band\b|\bwhile\b/)
		.some((clause) => hasWord.test(clause) && neg.test(clause));
}

export function describeProfile(p: Profile): string {
	const roof =
		p.roof && p.roof !== "unknown" ? `${p.roof.replace("_", " ")} roof` : "roof type unknown";
	const deck = p.deck ? "wood deck" : "no wood deck";
	const fence = p.fence_attached ? "wood fence touching the house" : "no attached wood fence";
	const trees = {
		none: "no trees within 30 ft",
		few: "a few trees within 30 ft",
		lots: "lots of trees within 30 ft",
	}[p.trees_30ft ?? "few"];
	const vents = p.vents === "covered" ? "vents meshed" : "vents not confirmed meshed";
	return [roof, deck, fence, trees, vents].join(", ");
}
