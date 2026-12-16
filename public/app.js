// Companion page: browser chat tester (POST /api/brain) and the redacted mirror (GET /api/turns).

const thread = document.querySelector("#thread");
const form = document.querySelector("#composer");
const input = document.querySelector("#msg");
const badge = document.querySelector("#badge");
const mirror = document.querySelector("#mirror");

// The iMessage number comes from the server (/api/config), so it can change without a code edit.
async function setupTextButton() {
	try {
		const { linqNumber } = await (await fetch("/api/config")).json();
		if (!linqNumber) return;
		const cta = document.querySelector("#sms-cta");
		const pretty = linqNumber.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3");
		cta.href = `sms:${linqNumber}?&body=START`;
		cta.textContent = `Text START to ${pretty}`;
		cta.classList.remove("is-pending");
		cta.removeAttribute("aria-disabled");
		document.querySelector("#sms-note").textContent =
			"Opens Messages with START ready to send. Reply STOP anytime.";
	} catch {
		// Leave the button in its "coming soon" state.
	}
}

// --- Turnstile-backed chat session -------------------------------------------------
// The page proves it's a real browser once (Turnstile), and the server hands back a signed
// session that every message carries. Turnstile runs on demand and is usually invisible.
const TURNSTILE_SITEKEY = "0x4AAAAAAGyQdRhQ_0XB-cxq";
const SESSION_KEY = "lookout-chat";
let widgetId = null;
let pendingToken = null;

function whenTurnstile() {
	return new Promise((resolve, reject) => {
		const started = Date.now();
		(function poll() {
			if (window.turnstile) return resolve(window.turnstile);
			if (Date.now() - started > 15000) return reject(new Error("bot check didn't load"));
			setTimeout(poll, 100);
		})();
	});
}

async function turnstileToken() {
	const ts = await whenTurnstile();
	if (widgetId === null) {
		widgetId = ts.render("#turnstile", {
			sitekey: TURNSTILE_SITEKEY,
			action: "chat",
			execution: "execute",
			appearance: "interaction-only",
			callback: (token) => pendingToken?.resolve(token),
			"error-callback": () => pendingToken?.reject(new Error("bot check failed")),
			"expired-callback": () => ts.reset(widgetId),
		});
	} else {
		ts.reset(widgetId); // tokens are single-use
	}
	const token = new Promise((resolve, reject) => (pendingToken = { resolve, reject }));
	ts.execute(widgetId);
	return token;
}

function storedSession() {
	try {
		const s = JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
		return s && s.expiresAt * 1000 - Date.now() > 60_000 ? s.session : null;
	} catch {
		return null;
	}
}

async function session() {
	const existing = storedSession();
	if (existing) return existing;
	const token = await turnstileToken();
	const res = await fetch("/api/session", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ turnstile: token }),
	});
	const data = await res.json();
	if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
	localStorage.setItem(SESSION_KEY, JSON.stringify(data));
	return data.session;
}

async function askBrain(text, retry = true) {
	const res = await fetch("/api/brain", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ session: await session(), text }),
	});
	const data = await res.json();
	if (res.status === 401 && data.needsSession && retry) {
		localStorage.removeItem(SESSION_KEY);
		return askBrain(text, false);
	}
	if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
	return data;
}

function add(cls, text) {
	const li = document.createElement("li");
	li.className = cls;
	li.textContent = text;
	thread.append(li);
	thread.scrollTop = thread.scrollHeight;
	return li;
}

function stamp() {
	const li = add("stamp", "");
	const b = document.createElement("b");
	b.textContent = "Today";
	const time = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
	li.append(b, ` ${time}`);
}

function typingBubble() {
	const li = add("them typing", "");
	li.setAttribute("aria-label", "Scout is typing");
	li.append(document.createElement("i"), document.createElement("i"), document.createElement("i"));
	return li;
}

function markDelivered() {
	for (const old of thread.querySelectorAll(".delivered")) old.remove();
	add("delivered", "Delivered");
}

function showBadge(t) {
	badge.textContent = `Nebius Token Factory | ${t.model} | ${t.latencyMs} ms | ${t.tokensPerSec ?? "?"} tok/s`;
}

async function send(text) {
	for (const old of thread.querySelectorAll(".delivered")) old.remove();
	add("me", text);
	const sending = add("delivered", "Sending…");
	await new Promise((r) => setTimeout(r, 350));
	sending.remove();
	markDelivered();
	const typing = typingBubble();
	input.disabled = true;
	try {
		const data = await askBrain(text);
		typing.remove();
		for (const reply of data.replies) add("them", reply);
		const last = data.telemetry.at(-1);
		if (last) {
			showBadge(last);
			add("meta", `${last.model} · ${last.latencyMs} ms model · ${data.totalMs} ms total`);
		}
	} catch (err) {
		typing.remove();
		add("meta", `Couldn't reach Lookout: ${err.message}`);
	} finally {
		input.disabled = false;
		input.focus();
		void refreshMirror();
	}
}

async function refreshMirror() {
	try {
		const res = await fetch("/api/turns");
		const { turns } = await res.json();
		mirror.replaceChildren(
			...turns.map((t) => {
				const li = document.createElement("li");
				const meta = document.createElement("small");
				const when = new Date(t.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
				meta.textContent = `${t.direction === "in" ? "→ in" : "← out"} · ${t.who} · ${when}${t.latencyMs ? ` · ${t.latencyMs} ms` : ""}`;
				li.append(meta, t.text);
				return li;
			}),
		);
	} catch {
		// The mirror is a nice-to-have; ignore failures.
	}
}

form.addEventListener("submit", (e) => {
	e.preventDefault();
	const text = input.value.trim();
	if (!text) return;
	input.value = "";
	void send(text);
});

document.querySelector("#reset").addEventListener("click", () => {
	localStorage.removeItem(SESSION_KEY);
	thread.replaceChildren();
	stamp();
	add("meta", "New chat. Send START to begin.");
});

stamp();
add("meta", "Send START to begin.");
void refreshMirror();
setInterval(() => void refreshMirror(), 15000);
void setupTextButton();
