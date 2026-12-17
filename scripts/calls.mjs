// Show what the model did for recent messages, read-only, from the production database.
//
//   npm run calls                       last 10 messages that used the model
//   npm run calls -- "wood fence"       messages containing that text
//   npm run calls -- "wood fence" --thread   ...and the whole conversation around them
//   npm run calls -- --failed           recent failed model calls
//
// Users are hashed ids; phone numbers are never stored, so search by message text.

import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const search = args.find((a) => !a.startsWith("--"));

function cf(cmdArgs) {
	try {
		return JSON.parse(
			execFileSync("cf", cmdArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
		);
	} catch (err) {
		const why = `${err.stderr ?? ""}${err.stdout ?? ""}`;
		if (/no such table: model_calls/.test(why)) {
			console.log("No model calls logged yet. The log starts with the next message Scout gets.");
			process.exit(0);
		}
		console.error(why.trim() || err.message);
		process.exit(1);
	}
}
const dbId = cf(["d1", "list"]).find((d) => d.name === "lookout-db")?.uuid;
if (!dbId) throw new Error("lookout-db not found");

function query(sql, params = []) {
	const out = cf([
		"d1",
		"query",
		dbId,
		"--sql",
		sql,
		...(params.length ? ["--params", ...params.map(String)] : []),
	]);
	const first = Array.isArray(out) ? out[0] : (out.result?.[0] ?? out);
	return first.results ?? [];
}

const time = (ms) =>
	new Date(ms).toLocaleString("en-US", {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	});
const short = (model) => (model ?? "").split("/").pop();

function printCalls(turnId) {
	for (const c of query("SELECT * FROM model_calls WHERE turn_id = ? ORDER BY id", [turnId])) {
		const status = c.ok ? "ok " : "ERR";
		const ms = c.latency_ms == null ? "" : `${c.latency_ms}ms`;
		console.log(
			`      ${status} ${c.kind.padEnd(8)} ${c.label.padEnd(24)} ${short(c.model).padEnd(16)} ${ms.padStart(7)}  ${c.error ?? c.detail ?? ""}`,
		);
	}
}

if (flags.has("--failed")) {
	const rows = query(
		"SELECT c.*, t.text AS said FROM model_calls c LEFT JOIN turns t ON t.id = c.turn_id WHERE c.ok = 0 ORDER BY c.id DESC LIMIT 30",
	);
	if (!rows.length) console.log("No failed model calls.");
	for (const c of rows)
		console.log(
			`${time(c.created_at)}  #${c.turn_id} "${c.said ?? ""}"\n      ${c.label} ${c.latency_ms ?? ""}ms ${c.error}`,
		);
	process.exit(0);
}

const inbound = search
	? query("SELECT * FROM turns WHERE direction = 'in' AND text LIKE ? ORDER BY id DESC LIMIT 5", [
			`%${search}%`,
		])
	: query(
			"SELECT * FROM turns WHERE direction = 'in' AND id IN (SELECT turn_id FROM model_calls) ORDER BY id DESC LIMIT 10",
		);
if (!inbound.length) console.log("No matching messages.");

for (const msg of inbound.reverse()) {
	const turns = flags.has("--thread")
		? query("SELECT * FROM turns WHERE user_id = ? AND id BETWEEN ? AND ? ORDER BY id", [
				msg.user_id,
				msg.id - 20,
				msg.id + 20,
			])
		: query(
				"SELECT * FROM turns WHERE user_id = ? AND id >= ? AND id < COALESCE((SELECT MIN(id) FROM turns WHERE user_id = ? AND direction = 'in' AND id > ?), 9e15) ORDER BY id",
				[msg.user_id, msg.id, msg.user_id, msg.id],
			);
	console.log(`\n── ${msg.user_id.slice(0, 10)}…  ${time(msg.created_at)}`);
	for (const t of turns) {
		const mark = t.id === msg.id ? "▶" : " ";
		console.log(
			`${mark} #${t.id} ${t.direction === "in" ? "them " : "scout"} ${JSON.stringify(t.text.slice(0, 160))}`,
		);
		if (t.direction === "in") printCalls(t.id);
	}
}
