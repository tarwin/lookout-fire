// Desktop-only lightbox carousel for the "What Scout will help you do" cards.
// On small screens the cards are already large, so clicks do nothing special.

const desktop = window.matchMedia("(min-width: 861px)");
const cards = [...document.querySelectorAll(".task-grid li")];
const dialog = document.querySelector("#task-viewer");

if (cards.length && dialog) {
	const img = dialog.querySelector(".tv-img");
	const title = dialog.querySelector(".tv-title");
	const text = dialog.querySelector(".tv-text");
	const count = dialog.querySelector(".tv-count");
	let index = 0;

	const show = (i) => {
		index = (i + cards.length) % cards.length;
		const card = cards[index];
		img.src = card.querySelector("img").src;
		img.alt = card.querySelector("h3").textContent;
		title.textContent = card.querySelector("h3").textContent;
		text.textContent = card.querySelector("p").textContent.replace(/\s+/g, " ").trim();
		count.textContent = `${index + 1} of ${cards.length}`;
	};

	const open = (i) => {
		if (!desktop.matches) return;
		show(i);
		dialog.showModal();
		window.posthog?.capture("task_card_viewed", {
			task_title: cards[index].querySelector("h3").textContent.trim(),
			task_position: index + 1,
		});
	};

	// Make cards keyboard-reachable only while they actually open something.
	const syncCards = () => {
		for (const card of cards) {
			if (desktop.matches) {
				card.tabIndex = 0;
				card.setAttribute("role", "button");
				card.setAttribute("aria-label", `View larger: ${card.querySelector("h3").textContent}`);
			} else {
				card.removeAttribute("tabindex");
				card.removeAttribute("role");
				card.removeAttribute("aria-label");
			}
		}
		if (!desktop.matches && dialog.open) dialog.close();
	};
	syncCards();
	desktop.addEventListener("change", syncCards);

	cards.forEach((card, i) => {
		card.addEventListener("click", () => open(i));
		card.addEventListener("keydown", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				open(i);
			}
		});
	});

	dialog.querySelector(".tv-prev").addEventListener("click", () => show(index - 1));
	dialog.querySelector(".tv-next").addEventListener("click", () => show(index + 1));
	dialog.querySelector(".tv-close").addEventListener("click", () => dialog.close());

	dialog.addEventListener("keydown", (e) => {
		if (e.key === "ArrowLeft") show(index - 1);
		if (e.key === "ArrowRight") show(index + 1);
	});

	// Clicking the dimmed backdrop (the dialog element itself, outside the panel) closes it.
	dialog.addEventListener("click", (e) => {
		if (e.target === dialog) dialog.close();
	});

	dialog.addEventListener("close", () => cards[index]?.focus({ preventScroll: true }));
}
