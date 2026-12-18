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
		cta.addEventListener("click", () => window.posthog?.capture("sms_cta_clicked"));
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

// Embedded and automated browsers sometimes never finish the check; don't wait forever.
const CHECK_TIMEOUT_MS = 20_000;

async function turnstileToken() {
	const ts = await whenTurnstile();
	if (widgetId === null) {
		widgetId = ts.render("#turnstile", {
			sitekey: TURNSTILE_SITEKEY,
			action: "chat",
			execution: "execute",
			appearance: "interaction-only",
			callback: (token) => pendingToken?.resolve(token),
			"error-callback": (code) => {
				console.warn("Turnstile error", code);
				pendingToken?.reject(new CheckError());
				return true;
			},
			"unsupported-callback": () => pendingToken?.reject(new CheckError()),
			"timeout-callback": () => pendingToken?.reject(new CheckError()),
			"expired-callback": () => ts.reset(widgetId),
		});
	} else {
		ts.reset(widgetId); // tokens are single-use
	}
	const token = new Promise((resolve, reject) => (pendingToken = { resolve, reject }));
	const timer = setTimeout(() => pendingToken?.reject(new CheckError()), CHECK_TIMEOUT_MS);
	ts.execute(widgetId);
	return token.finally(() => clearTimeout(timer));
}

/** The human check couldn't finish in this browser. */
class CheckError extends Error {
	constructor() {
		super("check");
	}
}

// localStorage can be blocked inside an embedded frame; fall back to memory.
let memorySession = null;
const store = {
	get() {
		try {
			return localStorage.getItem(SESSION_KEY) ?? memorySession;
		} catch {
			return memorySession;
		}
	},
	set(v) {
		memorySession = v;
		try {
			localStorage.setItem(SESSION_KEY, v);
		} catch {
			// memory only
		}
	},
	clear() {
		memorySession = null;
		try {
			localStorage.removeItem(SESSION_KEY);
		} catch {
			// memory only
		}
	},
};

function storedSession() {
	try {
		const s = JSON.parse(store.get() || "null");
		return s && s.expiresAt * 1000 - Date.now() > 60_000 ? s.session : null;
	} catch {
		return null;
	}
}

async function session() {
	const existing = storedSession();
	if (existing) return existing;
	let token;
	try {
		token = await turnstileToken();
	} catch (err) {
		throw err instanceof CheckError ? err : new CheckError();
	}
	const res = await fetch("/api/session", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ turnstile: token }),
	});
	const data = await res.json();
	if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
	store.set(JSON.stringify(data));
	window.posthog?.capture("chat_session_started");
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
		store.clear();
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

// Tap-to-send suggestions under Scout's last message.
function chips(options) {
	for (const old of thread.querySelectorAll(".chips")) old.remove();
	if (!options.length) return;
	const li = document.createElement("li");
	li.className = "chips";
	for (const { label, text, action } of options) {
		const b = document.createElement("button");
		b.type = "button";
		b.textContent = label;
		b.addEventListener("click", () => {
			li.remove();
			if (action) action();
			else if (!input.disabled) void send(text, "chip");
		});
		li.append(b);
	}
	thread.append(li);
	thread.scrollTop = thread.scrollHeight;
}

function suggestionsFor(reply) {
	if (/What's your ZIP code\?/.test(reply))
		return [{ label: "Try 95814 (Sacramento)", text: "95814" }];
	if (/Reply DONE when/.test(reply))
		return [
			{ label: "DONE", text: "DONE" },
			{ label: "LATER", text: "LATER" },
		];
	if (/Text START anytime/.test(reply)) return [{ label: "START", text: "START" }];
	return [];
}

// A sample run of the real flow (real forecast, task and model replies from Dec 17), for browsers where the human check can't finish.
const SAMPLE = [
	["me", "START"],
	[
		"them",
		"🐾 Hi, I'm Scout from Lookout. I'll text you when a Red Flag Warning or Fire Weather Watch hits your area, and walk you through one quick fire-prep task at a time for your home. What's your ZIP code?",
		"/img/scout-hero.jpg",
	],
	["me", "95814"],
	[
		"them",
		"🐾 Sacramento, CA is set. Next 24 hours: up to 54°F, humidity down to 64%, gusts to 5 mph. Fire weather looks low right now. No fire weather warnings right now. I'll text you the moment there is one.",
	],
	[
		"them",
		"When one comes, you'll get a text like this example:\n\n🔥 Red Flag Warning for Sacramento until Thu 6 PM. Today: don't mow or use anything that sparks, bring in doormats and patio cushions, and keep your phone charged.",
	],
	[
		"them",
		"The biggest win for most homes is the first 5 feet around the walls, but every home is different. 4 quick questions so I can pick your first task. What's your roof made of? Metal, tile, asphalt shingle, wood shake, or not sure.",
	],
	["me", "comp shingle, and we've got a wood deck but the fence isn't attached to the house"],
	["them", "Trees or big bushes within about 30 ft (10 m) of the house? None, a few, or a lot."],
	["me", "a couple of oaks out back"],
	[
		"them",
		"Last one: are your attic and crawlspace vents covered with fine metal mesh? Yes, no, or not sure.",
	],
	["me", "no idea honestly"],
	[
		"them",
		"Your top prep task: Sweep the first 5 feet around your walls: bark mulch, dead plants, doormats, stored wood or boxes. Gravel or bare soil is best. Embers landing right next to the walls are how most homes catch fire.\n\nReply DONE when it's finished, or LATER to skip it for now.",
		"/img/task-zone0.jpg",
	],
	["me", "what plants are ok near the house?"],
	[
		"them",
		"Low, green, well-watered plants are safest: lawn, low groundcovers, irrigated succulents like agave or sedum. Avoid anything woody, dry or resinous like juniper, and keep the first 5 ft to gravel or bare soil.",
	],
];

async function playSample() {
	window.posthog?.capture("chat_sample_played");
	thread.replaceChildren();
	stamp();
	add("meta", "Sample conversation (Sacramento, Dec 17)");
	input.disabled = true;
	for (const [who, text, image] of SAMPLE) {
		if (who === "them") {
			const typing = typingBubble();
			await new Promise((r) => setTimeout(r, 900));
			typing.remove();
			if (image) addImage(image);
		} else {
			await new Promise((r) => setTimeout(r, 500));
		}
		add(who, text);
	}
	input.disabled = false;
	add("meta", "End of sample. Text START to the number above to try it for real.");
	chips([{ label: "Try it live here", text: "", action: () => resetChat() }]);
}

function resetChat() {
	window.posthog?.capture("chat_reset");
	store.clear();
	thread.replaceChildren();
	stamp();
	add("meta", "New chat. Send START to begin.");
	chips([{ label: "START", text: "START" }]);
}

async function send(text, source = "typed") {
	window.posthog?.capture("chat_message_sent", { message_length: text.length, source });
	for (const old of thread.querySelectorAll(".delivered, .chips")) old.remove();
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
		window.posthog?.capture("chat_reply_received", {
			reply_count: data.replies.length,
			has_media: Boolean(data.media?.some(Boolean)),
		});
		chips(suggestionsFor(data.replies.at(-1) ?? ""));
	} catch (err) {
		typing.remove();
		window.posthog?.capture("chat_message_failed", {
			reason: err instanceof CheckError ? "human_check" : "api_error",
		});
		if (err instanceof CheckError) {
			add(
				"meta",
				"This browser couldn't finish the quick human check, so Scout can't reply here. Try again, or watch a sample chat.",
			);
			chips([
				{ label: "Try again", text },
				{ label: "Show a sample chat", text: "", action: () => void playSample() },
			]);
		} else {
			add("meta", err.message || "Couldn't reach Lookout. Try again in a moment.");
			chips([{ label: "Try again", text }]);
		}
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

document.querySelector("#reset").addEventListener("click", resetChat);

stamp();
add("meta", "Send START to begin.");
chips([
	{ label: "START", text: "START" },
	{ label: "Show a sample chat", text: "", action: () => void playSample() },
]);
void setupTextButton();
