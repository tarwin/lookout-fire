// The every-10-minutes job. Per watched ZIP:
//  - fire warnings: texted as soon as they appear, any time of day
//  - all-clear: once no warning remains, during waking hours
//  - evening heads-up: 5-8 PM local, if tomorrow looks critical but nothing is issued yet
//  - weekly task: Saturday 9 AM local, one prep task with its picture
// Everything except warnings respects quiet hours (8 PM to 8 AM local).
// Each send is recorded once in alerts_sent, so a re-run never repeats a text.

import { alertLine } from "./brain.ts";
import { getUser, markOnce, queueText, saveUser, setUserTz, taskStatuses } from "./db.ts";
import { fireAlertsAt, outlookBetween, pointInfo, type PointInfo } from "./fireWeather.ts";
import type { LinqClient } from "./linq.ts";
import { rankTasks, taskByKey, taskImage, type Task } from "./tasks.ts";

export const TASK_FOOTER = "Reply DONE when it's finished, or LATER to skip it for now.";

export interface LocalTime {
	hour: number;
	minute: number;
	weekday: string;
	date: string;
}

export function localTime(tz: string, at: number): LocalTime {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			timeZone: tz,
			hour: "numeric",
			minute: "numeric",
			hourCycle: "h23",
			weekday: "short",
		})
			.formatToParts(new Date(at))
			.map((p) => [p.type, p.value]),
	);
	return {
		hour: Number(parts.hour),
		minute: Number(parts.minute),
		weekday: parts.weekday ?? "",
		date: new Date(at).toLocaleDateString("en-CA", { timeZone: tz }),
	};
}

export function isQuiet(local: LocalTime): boolean {
	return local.hour < 8 || local.hour >= 20;
}

/** Tomorrow 8 AM to 8 PM local, as timestamps, plus tomorrow's local date. */
function tomorrowDaytime(tz: string, now: number): { from: number; to: number; date: string } {
	const l = localTime(tz, now);
	const midnight = now + ((24 - l.hour) * 60 - l.minute) * 60_000;
	return {
		from: midnight + 8 * 3_600_000,
		to: midnight + 20 * 3_600_000,
		date: localTime(tz, midnight + 12 * 3_600_000).date,
	};
}

interface WatchedUser {
	id: string;
	place: string;
	tz: string | null;
}

const ALL_CLEAR = (place: string) =>
	`✅ The fire weather warning for ${place} has ended. Thanks for being careful. I'm still watching and will text you if it changes.`;

export async function runSweep(db: D1Database, now = Date.now()): Promise<void> {
	// Only people who text Lookout get these; the web tester has nowhere to deliver to.
	const { results: zips } = await db
		.prepare(
			`SELECT u.zip, MIN(u.lat) AS lat, MIN(u.lon) AS lon, MAX(u.tz) AS tz
			FROM users u JOIN linq_chats c ON c.user_id = u.id
			WHERE u.state = 'active' AND u.zip IS NOT NULL GROUP BY u.zip`,
		)
		.all<{ zip: string; lat: number; lon: number; tz: string | null }>();

	for (const z of zips) {
		try {
			await sweepZip(db, z, now);
		} catch (err) {
			console.error("sweep failed for zip", z.zip, err);
		}
	}
}

async function sweepZip(
	db: D1Database,
	z: { zip: string; lat: number; lon: number; tz: string | null },
	now: number,
): Promise<void> {
	const alerts = await fireAlertsAt(z.lat, z.lon);
	const { results: users } = await db
		.prepare(
			`SELECT u.id, u.place, u.tz FROM users u JOIN linq_chats c ON c.user_id = u.id
			WHERE u.state = 'active' AND u.zip = ?`,
		)
		.bind(z.zip)
		.all<WatchedUser>();

	// 1. Warnings: right away, day or night.
	for (const alert of alerts) {
		for (const u of users) {
			if (!(await markOnce(db, u.id, alert.id))) continue;
			await queueText(
				db,
				u.id,
				`Lookout alert for ${u.place}: ${alertLine([alert])} Today: don't mow or use anything that sparks, move patio cushions and doormats inside, and keep your phone charged. Text STATUS for updates.`,
			);
		}
	}

	let point: PointInfo | null = null;
	const getPoint = async () => (point ??= await pointInfo(z.lat, z.lon));
	let tz = z.tz;
	if (!tz) {
		try {
			tz = (await getPoint()).timeZone;
			for (const u of users) await setUserTz(db, u.id, tz);
		} catch (err) {
			console.error("time zone lookup failed", z.zip, err);
			return; // without local time, only warnings go out
		}
	}
	const local = localTime(tz, now);

	// 2. All-clear, once nothing is in effect.
	if (alerts.length === 0 && !isQuiet(local)) {
		for (const u of users) {
			const { results: open } = await db
				.prepare(
					`SELECT a.alert_id FROM alerts_sent a WHERE a.user_id = ? AND a.alert_id LIKE 'https://%'
					AND NOT EXISTS (SELECT 1 FROM alerts_sent e WHERE e.user_id = a.user_id AND e.alert_id = 'ended:' || a.alert_id)`,
				)
				.bind(u.id)
				.all<{ alert_id: string }>();
			if (open.length === 0) continue;
			for (const a of open) await markOnce(db, u.id, `ended:${a.alert_id}`);
			await queueText(db, u.id, ALL_CLEAR(u.place));
		}
	}

	// 3. Evening heads-up: checked once per evening, sent only if tomorrow looks critical.
	if (alerts.length === 0 && local.hour >= 17 && local.hour < 20) {
		const tomorrow = tomorrowDaytime(tz, now);
		const due: WatchedUser[] = [];
		for (const u of users) {
			if (await markOnce(db, u.id, `headsup-check:${tomorrow.date}`)) due.push(u);
		}
		if (due.length) {
			const o = await outlookBetween((await getPoint()).gridUrl, tomorrow.from, tomorrow.to);
			if (o?.level === "critical") {
				for (const u of due) {
					const town = u.place.split(",")[0] ?? u.place;
					await queueText(
						db,
						u.id,
						`🐾 Heads-up for tomorrow in ${town}: humidity down to ${o.minHumidity}% with gusts to ${o.maxGustMph} mph. No warning has been issued yet, but that's the kind of weather fires spread in. Tonight: bring in patio cushions and doormats, and move anything that burns away from your walls.`,
					);
				}
			}
		}
	}

	// 4. Weekly task: Saturday 9 AM local.
	if (local.weekday === "Sat" && local.hour === 9) {
		for (const u of users) {
			if (!(await markOnce(db, u.id, `nudge:${local.date}`))) continue;
			const task = await weeklyTask(db, u.id);
			if (!task) continue;
			await queueText(
				db,
				u.id,
				`🐾 This weekend's fire-prep task: ${task.title}. ${task.action}\n\n${TASK_FOOTER}`,
				taskImage(task.key),
			);
		}
	}
}

/** The person's current task if it isn't done, otherwise their next one (which becomes current). */
async function weeklyTask(db: D1Database, userId: string): Promise<Task | null> {
	const user = await getUser(db, userId);
	if (!user) return null;
	const statuses = await taskStatuses(db, userId);
	if (user.current_task && statuses.get(user.current_task) !== "done") {
		return taskByKey(user.current_task) ?? null;
	}
	const next = rankTasks(user.profile, new Set(statuses.keys()))[0];
	if (!next) return null;
	await saveUser(db, { ...user, current_task: next.key });
	return next;
}

/** Sends queued texts. Each has a stable idempotency key, so a retry never double-texts. */
export async function flushOutbox(
	db: D1Database,
	client: LinqClient,
	origin: string,
): Promise<void> {
	if (!client.configured) return;
	const { results } = await db
		.prepare(
			`SELECT o.id, o.text, o.media, c.chat_id FROM outbox o JOIN linq_chats c ON c.user_id = o.user_id
			JOIN users u ON u.id = o.user_id
			WHERE o.sent_at IS NULL AND u.state = 'active' ORDER BY o.id LIMIT 50`,
		)
		.all<{ id: number; text: string; media: string | null; chat_id: string }>();
	for (const row of results) {
		try {
			await client.send(
				row.chat_id,
				row.text,
				`outbox:${row.id}`,
				row.media ? `${origin}${row.media}` : null,
			);
			await db.prepare("UPDATE outbox SET sent_at = ? WHERE id = ?").bind(Date.now(), row.id).run();
		} catch (err) {
			console.error("outbox send failed", row.id, err);
		}
	}
}
