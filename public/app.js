// Companion page: browser chat tester (POST /api/brain) and the redacted mirror (GET /api/turns).

// Set this once the Linq number exists, in E.164 form, e.g. "+15551234567".
const LINQ_NUMBER = "";

const thread = document.querySelector("#thread");
const form = document.querySelector("#composer");
const input = document.querySelector("#msg");
const badge = document.querySelector("#badge");
const mirror = document.querySelector("#mirror");

if (LINQ_NUMBER) {
	const cta = document.querySelector("#sms-cta");
	cta.href = `sms:${LINQ_NUMBER}?&body=START`;
	cta.classList.remove("is-pending");
	cta.removeAttribute("aria-disabled");
	document.querySelector("#sms-note").textContent = "Opens Messages with START ready to send.";
}

function session() {
	let id = localStorage.getItem("lookout-session");
	if (!id) {
		id = crypto.randomUUID();
		localStorage.setItem("lookout-session", id);
	}
	return id;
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
		const res = await fetch("/api/brain", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ session: session(), text }),
		});
		const data = await res.json();
		typing.remove();
		if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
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
	localStorage.removeItem("lookout-session");
	thread.replaceChildren();
	stamp();
	add("meta", "New chat. Send START to begin.");
});

stamp();
add("meta", "Send START to begin.");
void refreshMirror();
setInterval(() => void refreshMirror(), 15000);
