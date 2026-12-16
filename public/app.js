// Companion page: browser chat tester (POST /api/brain).

const thread = document.querySelector("#thread");
const form = document.querySelector("#composer");
const input = document.querySelector("#msg");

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

function addImage(src) {
	const li = document.createElement("li");
	li.className = "them photo";
	const img = document.createElement("img");
	img.src = src;
	img.alt = "";
	img.addEventListener("load", () => (thread.scrollTop = thread.scrollHeight));
	li.append(img);
	thread.append(li);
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
		for (const [i, reply] of data.replies.entries()) {
			const image = data.media?.[i];
			if (image) addImage(image);
			add("them", reply);
		}
	} catch (err) {
		typing.remove();
		add("meta", err.message || "Couldn't reach Lookout. Try again in a moment.");
	} finally {
		input.disabled = false;
		input.focus();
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
void setupTextButton();
