-- Safe on databases that predate migrations: every table there already has these columns.
CREATE TABLE IF NOT EXISTS users (
	id TEXT PRIMARY KEY,
	state TEXT NOT NULL,
	zip TEXT, place TEXT, lat REAL, lon REAL,
	profile TEXT NOT NULL DEFAULT '{}',
	current_task TEXT,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	tz TEXT
);

CREATE INDEX IF NOT EXISTS users_state_zip ON users (state, zip);

CREATE TABLE IF NOT EXISTS task_progress (
	user_id TEXT NOT NULL, task_key TEXT NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, task_key)
);

CREATE TABLE IF NOT EXISTS turns (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	user_id TEXT NOT NULL, direction TEXT NOT NULL, text TEXT NOT NULL,
	model TEXT, latency_ms INTEGER, created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS alerts_sent (
	user_id TEXT NOT NULL, alert_id TEXT NOT NULL, created_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, alert_id)
);

CREATE TABLE IF NOT EXISTS rate_limits (
	key TEXT NOT NULL, window_start INTEGER NOT NULL, count INTEGER NOT NULL,
	PRIMARY KEY (key, window_start)
);

CREATE TABLE IF NOT EXISTS outbox (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	user_id TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, sent_at INTEGER,
	media TEXT
);

-- The Linq chat to reply into, per hashed user. The phone number itself is never stored.
CREATE TABLE IF NOT EXISTS linq_chats (
	user_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, updated_at INTEGER NOT NULL
);

-- Model calls per incoming message, for debugging. turn_id is the inbound turn they answered.
CREATE TABLE IF NOT EXISTS model_calls (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	user_id TEXT NOT NULL, turn_id INTEGER, kind TEXT NOT NULL, label TEXT NOT NULL,
	model TEXT, latency_ms INTEGER, ok INTEGER NOT NULL, error TEXT, detail TEXT,
	created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS model_calls_turn ON model_calls (turn_id);

-- Linq delivers at least once; remember event ids so a retry isn't answered twice.
CREATE TABLE IF NOT EXISTS linq_events (
	event_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL
);
