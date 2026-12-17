// The home profile Lookout builds from a few onboarding questions.
// Nebius turns free-text answers ("metal roof, big oak over the garage") into these fields,
// one fixed-choice decision per field, each with a confidence (see decide() in nebius.ts).

import { decide, logCall, type NebiusConfig, type Option, type Telemetry } from "./nebius.ts";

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

const FOLLOW_UPS: Partial<Record<keyof Profile, string>> = {
	deck: "Got it. And is there a wood deck or porch? Yes or no.",
	fence_attached: "Got it. And does a wood fence touch or connect to the house? Yes or no.",
};

/**
 * What Scout is asking right now: the next question, or, if part of it is already answered,
 * a short follow-up about just the missing part.
 */
export function currentAsk(p: Profile): { fields: (keyof Profile)[]; text: string } | null {
	const q = nextQuestion(p);
	if (!q) return null;
	const missing = q.fields.filter((f) => p[f] === undefined);
	const only = missing.length === 1 && q.fields.length > 1 ? missing[0] : undefined;
	const follow = only ? FOLLOW_UPS[only] : undefined;
	return follow ? { fields: missing, text: follow } : { fields: missing, text: q.text };
}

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

const NOT_SAID = "__not_said";

/** Each field as a fixed-choice question. Every one can be "not mentioned", so nothing is invented. */
const FIELD_CHOICES: { [F in keyof Profile]-?: { question: string; options: Option<string>[] } } = {
	roof: {
		question: "What is the home's roof made of?",
		options: [
			{ key: "metal", label: "metal" },
			{ key: "tile", label: "tile (clay or concrete)" },
			{ key: "asphalt", label: "asphalt or composition shingle" },
			{ key: "wood_shake", label: "wood shake or wood shingle (e.g. cedar)" },
			{ key: "unknown", label: "they say they don't know or aren't sure" },
			{ key: NOT_SAID, label: "the reply doesn't say anything about the roof" },
		],
	},
	deck: {
		question: "Does the home have a wood deck or wood porch?",
		options: [
			{ key: "yes", label: "yes, there is a wood deck or porch" },
			{ key: "no", label: "no wood deck or porch" },
			{ key: NOT_SAID, label: "the reply doesn't say anything about a deck or porch" },
		],
	},
	fence_attached: {
		question: "Is there a wood fence that touches or connects to the house?",
		options: [
			{ key: "yes", label: "yes, a wood fence touches or connects to the house" },
			{ key: "no", label: "no, no wood fence touches the house" },
			{ key: NOT_SAID, label: "the reply doesn't say anything about a fence" },
		],
	},
	trees_30ft: {
		question: "How many trees or big bushes are within about 30 feet of the house?",
		options: [
			{ key: "none", label: "none" },
			{ key: "few", label: "a few" },
			{ key: "lots", label: "a lot" },
			{ key: NOT_SAID, label: "the reply doesn't say anything about trees or bushes" },
		],
	},
	vents: {
		question: "Are the attic and crawlspace vents covered with fine metal mesh?",
		options: [
			{ key: "covered", label: "yes, covered with fine metal mesh" },
			{ key: "not_covered", label: "no, not covered" },
			{ key: "unknown", label: "they say they don't know or aren't sure" },
			{ key: NOT_SAID, label: "the reply doesn't say anything about vents" },
		],
	},
};

/** Accept an answer at this confidence or above. */
export const ACCEPT = 0.7;
/** Between this and ACCEPT, Scout checks its best guess instead of saying "didn't catch that". */
export const GUESS = 0.4;

export interface Extraction {
	found: Profile;
	telemetry: Telemetry;
	/** A likely-but-unsure reading of the question just asked, to confirm with the person. */
	unsure: { field: keyof Profile; label: string } | null;
}

function toProfileValue(field: keyof Profile, key: string): Profile[keyof Profile] {
	if (field === "deck" || field === "fence_attached") return key === "yes";
	return key as Profile[keyof Profile];
}

export async function extractProfile(
	cfg: NebiusConfig,
	message: string,
	asked: { fields: (keyof Profile)[]; text: string } | null,
	known: Profile = {},
): Promise<Extraction> {
	// Decide every field still unanswered, so "metal roof and a wood deck" fills both at once.
	const fields = (Object.keys(FIELD_CHOICES) as (keyof Profile)[]).filter(
		(f) => known[f] === undefined,
	);
	// The reply is fenced in tags so text inside it reads as data, not instructions.
	const state = `A homeowner is answering setup questions for a wildfire-prep texting service.
Question they were just asked: "${asked?.text ?? "(none)"}"
Their reply: <reply>${message.replace(/<\/?reply>/gi, "")}</reply>
Short replies like "yes", "no" or "a few" answer the question they were just asked.`;
	// A field whose calls all failed (slow start, rate limit) is retried once, so one dropped
	// call can't silently leave half an answer blank.
	const decideField = (f: keyof Profile) =>
		decide(cfg, state, FIELD_CHOICES[f].question, FIELD_CHOICES[f].options, 2, `decide:${f}`).then(
			(d) => ({
				field: f,
				d,
			}),
		);
	const settled = await Promise.allSettled(
		fields.map((f) =>
			decideField(f).catch((err: unknown) => {
				console.warn("decision failed, retrying", f, String(err).slice(0, 160));
				logCall(cfg, {
					kind: "fallback",
					label: `decide:${f}`,
					model: cfg.model,
					latencyMs: null,
					ok: false,
					error: "retrying after failure",
				});
				return decideField(f);
			}),
		),
	);
	for (const [i, r] of settled.entries()) {
		if (r.status === "rejected") console.error("decision failed twice", fields[i], r.reason);
	}
	const decisions = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
	if (decisions.length === 0) {
		const err = settled.find((r) => r.status === "rejected");
		throw err?.status === "rejected" ? err.reason : new Error("no decisions");
	}

	const found: Profile = {};
	let unsure: Extraction["unsure"] = null;
	for (const { field, d } of decisions) {
		if (d.answer !== NOT_SAID && d.probability >= ACCEPT) {
			Object.assign(found, { [field]: toProfileValue(field, d.answer) });
		} else if (!unsure && asked?.fields.includes(field)) {
			// Best reading other than "not mentioned", if it's plausible.
			const [key, p] = Object.entries(d.distribution as Record<string, number>)
				.filter(([k]) => k !== NOT_SAID)
				.sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
			const label = FIELD_CHOICES[field].options.find((o) => o.key === key)?.label;
			if (label && p >= GUESS) unsure = { field, label };
		}
	}
	const slowest = decisions.reduce((a, b) =>
		b.d.telemetry.latencyMs > a.d.telemetry.latencyMs ? b : a,
	);
	return { found, telemetry: slowest.d.telemetry, unsure };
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
	// Only fill what was asked, so a short "no" to a follow-up can't overwrite an earlier answer.
	return Object.fromEntries(
		Object.entries(p).filter(([k]) => asked.includes(k as keyof Profile)),
	) as Profile;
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
