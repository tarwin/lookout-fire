// D1 storage. Raw phone numbers are never stored: users are keyed by an HMAC hash.

import { redact } from "./privacy.ts";
import type { Profile } from "./profile.ts";

export type UserState = "ask_zip" | "onboarding" | "active" | "stopped";

export interface User {
	id: string;
	state: UserState;
	zip: string | null;
	place: string | null;
	lat: number | null;
	lon: number | null;
	profile: Profile;
	current_task: string | null;
}

interface UserRow extends Omit<User, "profile"> {
	profile: string;
}

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS users (
		id TEXT PRIMARY KEY,
		state TEXT NOT NULL,
		zip TEXT, place TEXT, lat REAL, lon REAL,
		profile TEXT NOT NULL DEFAULT '{}',
		current_task TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS users_state_zip ON users (state, zip)`,
	`CREATE TABLE IF NOT EXISTS task_progress (
		user_id TEXT NOT NULL, task_key TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL,
		PRIMARY KEY (user_id, task_key)
	)`,
	`CREATE TABLE IF NOT EXISTS turns (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		user_id TEXT NOT NULL, direction TEXT NOT NULL, text TEXT NOT NULL,
		model TEXT, latency_ms INTEGER, created_at INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS alerts_sent (
		user_id TEXT NOT NULL, alert_id TEXT NOT NULL, created_at INTEGER NOT NULL,
		PRIMARY KEY (user_id, alert_id)
	)`,
	`CREATE TABLE IF NOT EXISTS rate_limits (
		key TEXT NOT NULL, window_start INTEGER NOT NULL, count INTEGER NOT NULL,
		PRIMARY KEY (key, window_start)
	)`,
	`CREATE TABLE IF NOT EXISTS outbox (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		user_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, sent_at INTEGER
	)`,
	// The Linq chat to reply into, per hashed user. The phone number itself is never stored.
	`CREATE TABLE IF NOT EXISTS linq_chats (
		user_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, updated_at INTEGER NOT NULL
	)`,
	// Model calls per incoming message, for debugging. turn_id is the inbound turn they answered.
	`CREATE TABLE IF NOT EXISTS model_calls (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		user_id TEXT NOT NULL, turn_id INTEGER, kind TEXT NOT NULL, label TEXT NOT NULL,
		model TEXT, latency_ms INTEGER, ok INTEGER NOT NULL, error TEXT, detail TEXT,
		created_at INTEGER NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS model_calls_turn ON model_calls (turn_id)`,
	// Linq delivers at least once; remember event ids so a retry isn't answered twice.
	`CREATE TABLE IF NOT EXISTS linq_events (
		event_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL
	)`,
];

// Columns added after launch. ALTER fails harmlessly once the column exists.
const MIGRATIONS = [
	"ALTER TABLE users ADD COLUMN tz TEXT",
	"ALTER TABLE outbox ADD COLUMN media TEXT",
];

async function migrate(db: D1Database): Promise<void> {
	for (const sql of MIGRATIONS) {
		try {
			await db.prepare(sql).run();
		} catch (err) {
			if (!String(err).includes("duplicate column")) throw err;
		}
	}
}

let schemaReady: Promise<unknown> | null = null;

export function ensureSchema(db: D1Database): Promise<unknown> {
	if (schemaReady) return schemaReady;
	const ready: Promise<unknown> = db
		.batch(SCHEMA.map((sql) => db.prepare(sql)))
		.then(() => migrate(db))
		.catch((err: unknown) => {
			schemaReady = null;
			throw err;
		});
	schemaReady = ready;
	return ready;
}

export async function getUser(db: D1Database, id: string): Promise<User | null> {
	const row = await db.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
	if (!row) return null;
	return { ...row, profile: JSON.parse(row.profile) as Profile };
}

export async function saveUser(db: D1Database, u: User): Promise<void> {
	const now = Date.now();
	await db
		.prepare(
			`INSERT INTO users (id, state, zip, place, lat, lon, profile, current_task, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET state = excluded.state, zip = excluded.zip, place = excluded.place,
			   lat = excluded.lat, lon = excluded.lon, profile = excluded.profile,
			   current_task = excluded.current_task, updated_at = excluded.updated_at`,
		)
		.bind(
			u.id,
			u.state,
			u.zip,
			u.place,
			u.lat,
			u.lon,
			JSON.stringify(u.profile),
			u.current_task,
			now,
			now,
		)
		.run();
}

export async function setTaskStatus(
	db: D1Database,
	userId: string,
	key: string,
	status: "done" | "later",
) {
	await db
		.prepare(
			`INSERT INTO task_progress (user_id, task_key, status, updated_at) VALUES (?, ?, ?, ?)
			 ON CONFLICT (user_id, task_key) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
		)
		.bind(userId, key, status, Date.now())
		.run();
}

export async function taskStatuses(db: D1Database, userId: string): Promise<Map<string, string>> {
	const { results } = await db
		.prepare("SELECT task_key, status FROM task_progress WHERE user_id = ?")
		.bind(userId)
		.all<{ task_key: string; status: string }>();
	return new Map(results.map((r) => [r.task_key, r.status]));
}

export async function clearTasks(db: D1Database, userId: string): Promise<void> {
	await db.prepare("DELETE FROM task_progress WHERE user_id = ?").bind(userId).run();
}

/** The person's most recent incoming message, before the current one is logged. */
export async function lastInbound(
	db: D1Database,
	userId: string,
): Promise<{ text: string; created_at: number } | null> {
	return db
		.prepare(
			"SELECT text, created_at FROM turns WHERE user_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 1",
		)
		.bind(userId)
		.first<{ text: string; created_at: number }>();
}

/** Erases everything stored about a person. Rate-limit counters expire on their own. */
export async function eraseUser(db: D1Database, userId: string): Promise<void> {
	const tables = [
		"users",
		"task_progress",
		"turns",
		"alerts_sent",
		"outbox",
		"linq_chats",
		"model_calls",
	];
	await db.batch(
		tables.map((t) =>
			db.prepare(`DELETE FROM ${t} WHERE ${t === "users" ? "id" : "user_id"} = ?`).bind(userId),
		),
	);
}

export async function logTurn(
	db: D1Database,
	userId: string,
	direction: "in" | "out",
	text: string,
	telemetry?: { model: string; latencyMs: number } | null,
): Promise<number> {
	const r = await db
		.prepare(
			"INSERT INTO turns (user_id, direction, text, model, latency_ms, created_at) VALUES (?, ?, ?, ?, ?, ?)",
		)
		.bind(
			userId,
			direction,
			text,
			telemetry?.model ?? null,
			telemetry?.latencyMs ?? null,
			Date.now(),
		)
		.run();
	return r.meta.last_row_id;
}

export async function logModelCalls(
	db: D1Database,
	userId: string,
	turnId: number,
	calls: {
		kind: string;
		label: string;
		model: string;
		latencyMs: number | null;
		ok: boolean;
		error?: string;
		detail?: string;
		at: number;
	}[],
): Promise<void> {
	const insert = db.prepare(
		"INSERT INTO model_calls (user_id, turn_id, kind, label, model, latency_ms, ok, error, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	await db.batch(
		calls.map((c) =>
			insert.bind(
				userId,
				turnId,
				c.kind,
				c.label,
				c.model,
				c.latencyMs,
				c.ok ? 1 : 0,
				// Model text can quote the person's message, so it gets the same redaction as turns.
				c.error ? redact(c.error) : null,
				c.detail ? redact(c.detail) : null,
				c.at,
			),
		),
	);
}

/** The call log is for debugging, so it only keeps the last 30 days. */
export async function pruneModelCalls(db: D1Database): Promise<void> {
	await db
		.prepare("DELETE FROM model_calls WHERE created_at < ?")
		.bind(Date.now() - 30 * 86_400_000)
		.run();
}

export interface TurnRow {
	user_id: string;
	direction: string;
	text: string;
	model: string | null;
	latency_ms: number | null;
	created_at: number;
}

/**
 * Latest turns for the public mirror: web tester only, chosen by an allowlist on the "w_" ID
 * prefix, so real people's iMessage chats can never appear, even mid-erase.
 */
export async function recentTurns(db: D1Database, limit = 5): Promise<TurnRow[]> {
	const { results } = await db
		.prepare(
			`SELECT user_id, direction, text, model, latency_ms, created_at FROM turns
			WHERE substr(user_id, 1, 2) = 'w_' ORDER BY id DESC LIMIT ?`,
		)
		.bind(limit)
		.all<TurnRow>();
	return results;
}

/**
 * Fixed-window counter. Returns false once `key` has been hit more than `limit` times
 * in the current window of `windowSec` seconds.
 */
export async function allow(
	db: D1Database,
	key: string,
	limit: number,
	windowSec: number,
): Promise<boolean> {
	const windowStart = Math.floor(Date.now() / 1000 / windowSec) * windowSec;
	const row = await db
		.prepare(
			`INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
			 ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1
			 RETURNING count`,
		)
		.bind(key, windowStart)
		.first<{ count: number }>();
	return (row?.count ?? 0) <= limit;
}

export async function pruneRateLimits(db: D1Database): Promise<void> {
	const dayAgo = Math.floor(Date.now() / 1000) - 86_400;
	await db.prepare("DELETE FROM rate_limits WHERE window_start < ?").bind(dayAgo).run();
}

export async function rememberChat(db: D1Database, userId: string, chatId: string): Promise<void> {
	await db
		.prepare(
			`INSERT INTO linq_chats (user_id, chat_id, updated_at) VALUES (?, ?, ?)
			ON CONFLICT (user_id) DO UPDATE SET chat_id = excluded.chat_id, updated_at = excluded.updated_at`,
		)
		.bind(userId, chatId, Date.now())
		.run();
}

/** True the first time an event id is seen, false for a redelivery. */
export async function firstDelivery(db: D1Database, eventId: string): Promise<boolean> {
	const res = await db
		.prepare("INSERT OR IGNORE INTO linq_events (event_id, created_at) VALUES (?, ?)")
		.bind(eventId, Date.now())
		.run();
	return res.meta.changes > 0;
}

export async function pruneLinqEvents(db: D1Database): Promise<void> {
	await db
		.prepare("DELETE FROM linq_events WHERE created_at < ?")
		.bind(Date.now() - 3 * 86_400_000)
		.run();
}

export async function setUserTz(db: D1Database, userId: string, tz: string): Promise<void> {
	await db.prepare("UPDATE users SET tz = ? WHERE id = ?").bind(tz, userId).run();
}

/** Queues a text (and optional image path) for the next outbox flush. */
export async function queueText(
	db: D1Database,
	userId: string,
	text: string,
	media: string | null = null,
): Promise<void> {
	await db
		.prepare("INSERT INTO outbox (user_id, text, media, created_at) VALUES (?, ?, ?, ?)")
		.bind(userId, text, media, Date.now())
		.run();
}

/** Records a one-time event (an alert, a nudge, a heads-up). False if it was already recorded. */
export async function markOnce(db: D1Database, userId: string, key: string): Promise<boolean> {
	const res = await db
		.prepare("INSERT OR IGNORE INTO alerts_sent (user_id, alert_id, created_at) VALUES (?, ?, ?)")
		.bind(userId, key, Date.now())
		.run();
	return res.meta.changes > 0;
}
