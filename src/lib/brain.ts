// The Lookout conversation: START -> ZIP -> home questions -> one prep task at a time.
// Channel-agnostic: the web tester and the Linq webhook both call handleMessage().

import {
	clearTasks,
	eraseUser,
	getUser,
	lastInbound,
	setUserTz,
	logModelCalls,
	logTurn,
	saveUser,
	setTaskStatus,
	taskStatuses,
	type User,
} from "./db.ts";
import {
	fireAlertsAt,
	findZip,
	outlook24h,
	pointInfo,
	redFlagHistory,
	shortTime,
	zipToPlace,
	type FireAlert,
	type FireLevel,
	type Outlook,
	type Place,
	type PointInfo,
	type RedFlagHistory,
} from "./fireWeather.ts";
import { complete, logCall, type CallLog, type NebiusConfig, type Telemetry } from "./nebius.ts";
import { analyticsId, redact } from "./privacy.ts";
import {
	currentAsk,
	describeProfile,
	extractProfile,
	type Extraction,
	keywordProfile,
	nextQuestion,
	type Profile,
} from "./profile.ts";
import { rankTasks, taskByKey, taskImage, type Task } from "./tasks.ts";

export interface BrainContext {
	db: D1Database;
	/** Keys the analytics id. */
	hashSecret: string;
	nebius: NebiusConfig;
	/** The public Lookout number, for SHARE. */
	publicNumber?: string;
}

export interface BrainResult {
	replies: string[];
	/** Image path per reply (same index), or null. */
	media: (string | null)[];
	telemetry: Telemetry[];
	/** Tapback the person's message (e.g. on DONE). */
	react?: boolean;
	/** Someone just subscribed for the first time. */
	newSubscriber?: boolean;
}

const TASK_FOOTER = "Reply DONE when it's finished, or LATER to skip it for now.";

const HELP =
	"Lookout commands: STATUS (fire weather now), TASK (your current prep task), DONE, LATER, REDO (re-answer home questions), SHARE (invite a neighbor), STOP (unsubscribe), DELETE (erase your data). Or just ask me a fire-prep question.";

const WELCOME =
	"🐾 Hi, I'm Scout from Lookout. I'll text you when a Red Flag Warning or Fire Weather Watch hits your area, and walk you through one quick fire-prep task at a time for your home. What's your ZIP code?";

/** Scout at the lookout tower: sent with the first hello. */
export const WELCOME_IMAGE = "/img/scout-hero.jpg";

class Turn {
	replies: string[] = [];
	media: (string | null)[] = [];
	telemetry: Telemetry[] = [];
	react = false;
	newSubscriber = false;
	say(...texts: string[]) {
		for (const t of texts) {
			this.replies.push(t);
			this.media.push(null);
		}
	}
	sayWithImage(text: string, image: string | null) {
		this.replies.push(text);
		this.media.push(image);
	}
	track(t: Telemetry) {
		this.telemetry.push(t);
	}
}

const DELETE_CONFIRM_MS = 10 * 60 * 1000;

const DELETE_PROMPT =
	"This erases everything Lookout has about you: your ZIP, your home answers, task progress and our messages. You'll stop getting alerts. Reply YES to erase it all. Anything else keeps it.";

const DELETED =
	"Done. Everything Lookout had about you is erased. Text START anytime to begin fresh.";

/** Carrier-standard opt-out words. These always work, even past rate limits. */
export const STOP_WORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"]);

/** The one place incoming text is normalised, so the STOP check and the brain always agree. */
export function normalise(rawText: string): { text: string; cmd: string } {
	const text = rawText.trim().slice(0, 500);
	return { text, cmd: text.toUpperCase().replace(/[^A-Z]/g, "") };
}

export function isStop(rawText: string): boolean {
	return STOP_WORDS.has(normalise(rawText).cmd);
}

export async function handleMessage(
	ctx: BrainContext,
	userId: string,
	rawText: string,
): Promise<BrainResult> {
	const { text, cmd } = normalise(rawText);
	const turn = new Turn();
	// Every model call this message causes, written next to the message for debugging.
	const calls: (CallLog & { at: number })[] = [];
	// One AI Observability trace per message; the session is the whole conversation with this person.
	const trace = { id: crypto.randomUUID(), sessionId: await analyticsId(ctx.hashSecret, userId) };
	ctx = {
		...ctx,
		nebius: { ...ctx.nebius, trace, log: (e) => calls.push({ ...e, at: Date.now() }) },
	};

	let user = await getUser(ctx.db, userId);
	const previous = await lastInbound(ctx.db, userId);

	// DELETE, then YES within 10 minutes: erase everything and log nothing afterwards.
	if (
		cmd === "YES" &&
		previous &&
		normalise(previous.text).cmd === "DELETE" &&
		Date.now() - previous.created_at < DELETE_CONFIRM_MS
	) {
		await eraseUser(ctx.db, userId);
		return { replies: [DELETED], media: [null], telemetry: [] };
	}

	const inboundId = await logTurn(ctx.db, userId, "in", redact(text));

	if (cmd === "DELETE") {
		turn.say(DELETE_PROMPT);
	} else if (STOP_WORDS.has(cmd)) {
		if (user) await saveUser(ctx.db, { ...user, state: "stopped" });
		turn.say("You're unsubscribed and won't get any more texts. Text START anytime to come back.");
	} else if (!user || (user.state === "stopped" && cmd === "START")) {
		if (!user) turn.newSubscriber = true;
		user = user
			? { ...user, state: user.zip && !nextQuestion(user.profile) ? "active" : "ask_zip" }
			: newUser(userId);
		await saveUser(ctx.db, user);
		if (user.state === "active")
			turn.say(`Welcome back! I'm watching ${user.place} again. ${HELP}`);
		else turn.sayWithImage(WELCOME, WELCOME_IMAGE);
	} else if (user.state === "stopped") {
		turn.say("You're unsubscribed. Text START to turn Lookout back on.");
	} else if (cmd === "HELP") {
		turn.say(HELP);
	} else if (cmd === "SHARE" || cmd === "INVITE") {
		turn.say(...shareMessages(ctx.publicNumber));
	} else if (user.state === "ask_zip") {
		await onZip(ctx, user, text, turn);
	} else if (user.state === "onboarding") {
		await onAnswer(ctx, user, text, turn);
	} else {
		await onActive(ctx, user, text, cmd, turn);
	}

	if (calls.length) {
		await logModelCalls(ctx.db, userId, inboundId, calls).catch((err: unknown) =>
			console.error("model call log failed", err),
		);
	}
	for (const [i, reply] of turn.replies.entries()) {
		await logTurn(
			ctx.db,
			userId,
			"out",
			redact(reply),
			i === turn.replies.length - 1 ? turn.telemetry.at(-1) : null,
		);
	}
	return {
		replies: turn.replies,
		media: turn.media,
		telemetry: turn.telemetry,
		react: turn.react,
		newSubscriber: turn.newSubscriber,
	};
}

function newUser(id: string): User {
	return {
		id,
		state: "ask_zip",
		zip: null,
		place: null,
		lat: null,
		lon: null,
		profile: {},
		current_task: null,
	};
}

async function onZip(ctx: BrainContext, user: User, text: string, turn: Turn) {
	const zip = findZip(text);
	if (!zip) {
		turn.say("I need a 5-digit US ZIP code to watch your area. What's yours?");
		return;
	}
	const place = await zipToPlace(zip);
	if (!place) {
		turn.say(`I couldn't find ZIP ${zip}. Can you double-check it?`);
		return;
	}
	const updated: User = { ...user, ...place, place: place.name, state: "onboarding" };
	await saveUser(ctx.db, updated);

	const snapshot = await signupSnapshot(place);
	if (snapshot.timeZone) await setUserTz(ctx.db, user.id, snapshot.timeZone);
	turn.say(...snapshot.messages);
	const q = nextQuestion(updated.profile);
	turn.say(
		`The biggest win for most homes is the first 5 feet around the walls, but every home is different. 4 quick questions so I can pick your first task. ${q?.text ?? ""}`,
	);
}

const LEVEL_LINE: Record<FireLevel, string> = {
	low: "Fire weather looks low right now.",
	elevated: "That's elevated fire weather: dry enough for a spark to spread.",
	critical:
		"That's close to Red Flag conditions: very dry and windy. Skip anything that sparks today.",
};

function settled<T>(r: PromiseSettledResult<T>, what: string): T | null {
	if (r.status === "fulfilled") return r.value;
	console.error(`${what} failed`, r.reason);
	return null;
}

interface Conditions {
	/** Sentences: the next 24 hours and any warning in effect. */
	lines: string[];
	alerts: FireAlert[] | null;
	point: PointInfo | null;
}

/** Fire weather for a place right now. Each lookup is optional; a failure drops its sentence. */
async function conditions(place: Place): Promise<Conditions> {
	const [alertsR, pointR] = await Promise.allSettled([
		fireAlertsAt(place.lat, place.lon),
		pointInfo(place.lat, place.lon),
	]);
	const alerts = settled(alertsR, "alert lookup");
	const point = settled(pointR, "NWS point lookup");
	const outlook: Outlook | null = point
		? await outlook24h(point.gridUrl).catch((err: unknown) => {
				console.error("forecast failed", err);
				return null;
			})
		: null;
	const lines: string[] = [];
	if (outlook) {
		lines.push(
			`Next 24 hours: up to ${outlook.maxTempF}°F, humidity down to ${outlook.minHumidity}%, gusts to ${outlook.maxGustMph} mph. ${LEVEL_LINE[outlook.level]}`,
		);
	}
	if (alerts?.length) lines.push(alertLine(alerts));
	else if (alerts)
		lines.push("No fire weather warnings right now. I'll text you the moment there is one.");
	else
		lines.push("I'll keep checking the National Weather Service and text you if a warning comes.");
	return { lines, alerts, point };
}

/**
 * Right after the ZIP: today's fire weather, warnings now, and how often warnings come, so a
 * new subscriber sees what Lookout does without waiting for a fire. Each piece is optional.
 */
export async function signupSnapshot(
	place: Place,
): Promise<{ messages: string[]; timeZone: string | null }> {
	const now = await conditions(place);
	let history: RedFlagHistory | null = null;
	if (now.point?.fireZone) {
		history = await redFlagHistory(now.point.fireZone, now.point.timeZone).catch((err: unknown) => {
			console.error("warning history failed", err);
			return null;
		});
	}
	const town = place.name.split(",")[0] ?? place.name;
	const second: string[] = [];
	if (history && history.days > 0) {
		const months = history.topMonths.length ? `, mostly in ${history.topMonths.join(" and ")}` : "";
		second.push(
			`In the past year your area had ${history.days} Red Flag Warning day${history.days === 1 ? "" : "s"}${months}.`,
		);
	} else if (history) {
		second.push(
			"Your area had no Red Flag Warnings in the past year. Good news, but a dry, windy week can change that fast.",
		);
	}
	if (!now.alerts?.length) {
		second.push(
			`When one comes, you'll get a text like this example:\n\n🔥 Red Flag Warning for ${town} until Thu 6 PM. Today: don't mow or use anything that sparks, bring in doormats and patio cushions, and keep your phone charged.`,
		);
	}
	return {
		messages: [
			[`🐾 ${place.name} is set.`, ...now.lines].join(" "),
			...(second.length ? [second.join(" ")] : []),
		],
		timeZone: now.point?.timeZone ?? null,
	};
}

/** SHARE: a ready-to-forward invite. Fire moves house to house, so a neighbor's prep helps. */
export function shareMessages(publicNumber?: string): string[] {
	const pretty = publicNumber?.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3");
	const how = pretty ? `Text START to ${pretty}, or see` : "See";
	return [
		"Here's a message you can forward to a neighbor. Fire spreads house to house, so their prep helps protect your home too 👇",
		`I'm using Lookout to get a text when there's a Red Flag Warning near us, plus one small fire-prep task at a time for my home. ${how} https://helpscoutlookout.com`,
	];
}

async function onAnswer(ctx: BrainContext, user: User, text: string, turn: Turn) {
	const q = currentAsk(user.profile);
	let found: Profile;
	let unsure: Extraction["unsure"] = null;
	try {
		const r = await extractProfile(ctx.nebius, text, q, user.profile);
		turn.track(r.telemetry);
		found = r.found;
		unsure = r.unsure;
	} catch (err) {
		console.error("extractProfile failed", err);
		found = keywordProfile(text, q?.fields ?? []);
		logCall(ctx.nebius, {
			kind: "fallback",
			label: "keywords",
			model: "keywords",
			latencyMs: null,
			ok: true,
			detail: JSON.stringify(found),
		});
	}

	const profile = { ...user.profile, ...found };
	const next = currentAsk(profile);
	if (Object.keys(found).length === 0 && next) {
		turn.say(
			unsure
				? `I think you mean "${unsure.label}", but I want to be sure. ${next.text}`
				: `Sorry, I didn't catch that. ${next.text}`,
		);
		return;
	}
	if (next) {
		await saveUser(ctx.db, { ...user, profile });
		turn.say(next.text);
		return;
	}

	const done: User = { ...user, profile, state: "active" };
	turn.say(
		`Thanks! Your home: ${describeProfile(profile)}. I'll text you if fire weather hits ${user.place}.`,
	);
	await sendNextTask(ctx, done, turn, "Your top prep task");
}

async function onActive(ctx: BrainContext, user: User, text: string, cmd: string, turn: Turn) {
	if (cmd === "DONE" || cmd === "DID" || cmd === "FINISHED") {
		if (user.current_task) await setTaskStatus(ctx.db, user.id, user.current_task, "done");
		turn.react = true;
		const title = user.current_task ? taskByKey(user.current_task)?.title : null;
		turn.say(title ? `Nice work: "${title}" is checked off. ✅` : "Nice work. ✅");
		await sendNextTask(ctx, user, turn, "Next task");
	} else if (cmd === "LATER" || cmd === "SKIP" || cmd === "NEXT") {
		if (user.current_task) await setTaskStatus(ctx.db, user.id, user.current_task, "later");
		await sendNextTask(ctx, user, turn, "No problem, I'll come back to it. Next one");
	} else if (cmd === "TASK" || cmd === "TODO") {
		const task = user.current_task ? taskByKey(user.current_task) : null;
		if (task) await sayTask(ctx, user, task, turn, "Your current task");
		else await sendNextTask(ctx, user, turn, "Your next task");
	} else if (cmd === "STATUS" || cmd === "ALERT" || cmd === "ALERTS" || cmd === "FIRE") {
		const now = await conditions({
			zip: user.zip ?? "",
			name: user.place ?? "",
			lat: user.lat ?? 0,
			lon: user.lon ?? 0,
		});
		turn.say(`🐾 ${user.place}: ${now.lines.join(" ")}`);
	} else if (cmd === "REDO" || cmd === "RESET") {
		await clearTasks(ctx.db, user.id);
		const reset: User = { ...user, profile: {}, current_task: null, state: "onboarding" };
		await saveUser(ctx.db, reset);
		turn.say(`Let's redo your home questions. ${nextQuestion({})?.text ?? ""}`);
	} else {
		await answerQuestion(ctx, user, text, turn);
	}
}

async function sendNextTask(ctx: BrainContext, user: User, turn: Turn, lead: string) {
	const statuses = await taskStatuses(ctx.db, user.id);
	// Skip done tasks; skip "later" ones too unless they're all that's left.
	let candidates = rankTasks(user.profile, new Set(statuses.keys()));
	if (candidates.length === 0) {
		const doneOnly = new Set([...statuses].filter(([, s]) => s === "done").map(([k]) => k));
		candidates = rankTasks(user.profile, doneOnly).filter((t) => t.key !== user.current_task);
	}
	const task = candidates[0];
	if (!task) {
		await saveUser(ctx.db, { ...user, current_task: null });
		turn.say(
			"🎉 That's every task on your list. I'll keep watching for fire weather and text you if it changes.",
		);
		return;
	}
	await saveUser(ctx.db, { ...user, current_task: task.key });
	await sayTask(ctx, user, task, turn, lead);
}

const TASK_SYSTEM = `You write one text message as Scout from Lookout, a wildfire-prep texting service. Scout is calm, warm and practical; no dog puns.
Rewrite the given prep task for this specific home. Keep the concrete action and the reason, plain and friendly.
Under 280 characters. Plain text, no markdown, no hashtags, at most one emoji. Do not add a sign-off or instructions on how to reply.
Use only the facts given. Do not invent measurements, products or prices.
This is mid-conversation and a heading is added before your text, so begin directly with the action itself: no greeting, no heading or lead-in, and don't address the reader by place.`;

/** Drop an opening "Hi!", "Next up:" or "Your top prep task:" the model sometimes adds anyway. */
export function stripGreeting(text: string): string {
	const out = text
		.replace(/^(hi|hey|hello|howdy)( there| neighbou?r)?[!,.]*\s+/i, "")
		.replace(
			/^((your )?(top |next |first )?(prep )?task|next up|quick win( today)?)\s*[:—–-]\s*/i,
			"",
		);
	return out ? out.charAt(0).toUpperCase() + out.slice(1) : text;
}

async function sayTask(ctx: BrainContext, user: User, task: Task, turn: Turn, lead: string) {
	let body = `${task.title}: ${task.action} Why: ${task.why}`;
	try {
		const r = await complete(
			ctx.nebius,
			TASK_SYSTEM,
			`Home: ${describeProfile(user.profile)}\nLocation: ${user.place}\nTask: ${task.title}\nAction: ${task.action}\nWhy: ${task.why}`,
			{ maxTokens: 160, label: "task" },
		);
		turn.track(r.telemetry);
		if (r.text) body = stripGreeting(r.text);
	} catch (err) {
		console.error("task rewrite failed", err);
	}
	turn.sayWithImage(`${lead}: ${body}\n\n${TASK_FOOTER}`, taskImage(task.key));
}

const QA_SYSTEM = `You are Scout, the friendly, calm and knowledgeable Australian Shepherd who runs Lookout, a wildfire-prep texting service for US homeowners. Speak plainly like a capable neighbor; no dog puns or barking.
Answer in one text under 320 characters, plain text, no markdown.
Stick to wildfire safety, defensible space, home hardening and fire weather. If asked about something else, say you only help with fire prep.
Never invent alerts, evacuation orders or local rules. For evacuations, tell people to follow local officials and 911 for emergencies.`;

async function answerQuestion(ctx: BrainContext, user: User, text: string, turn: Turn) {
	const task = user.current_task ? taskByKey(user.current_task) : null;
	try {
		const r = await complete(
			ctx.nebius,
			QA_SYSTEM,
			`Home: ${describeProfile(user.profile)} in ${user.place}. Current task: ${task?.title ?? "none"}.\nQuestion: <question>${text.replace(/<\/?question>/gi, "")}</question>`,
			{ maxTokens: 180, label: "qa" },
		);
		turn.track(r.telemetry);
		turn.say(r.text || HELP);
	} catch (err) {
		console.error("answerQuestion failed", err);
		turn.say(`I couldn't answer that right now. ${HELP}`);
	}
}

export function alertLine(alerts: FireAlert[]): string {
	if (alerts.length === 0) return "No fire weather alerts there right now.";
	return alerts.map((a) => `🔥 ${a.event} in effect until ${shortTime(a.ends)}.`).join(" ");
}
