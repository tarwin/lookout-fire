// Quick terminal check, no Worker needed.
//   npm run zip -- 95814     fire alerts for a ZIP
//   npm run models           list live Nebius model IDs (needs NEBIUS_API_KEY in .env)

import { fireAlertsAt, shortTime, zipToPlace } from "../src/lib/fireWeather.ts";
import { DEFAULT_BASE_URL, listModels } from "../src/lib/nebius.ts";

const args = process.argv.slice(2);

try {
	if (args.includes("--models")) {
		const apiKey = process.env.NEBIUS_API_KEY ?? "";
		if (!apiKey) throw new Error("NEBIUS_API_KEY is not set in .env");
		const baseUrl = process.env.NEBIUS_BASE_URL ?? DEFAULT_BASE_URL;
		for (const id of await listModels({ apiKey, baseUrl })) console.log(id);
	} else {
		const zip = args[0];
		if (!zip) throw new Error("Give a ZIP code, e.g. npm run zip -- 95814");
		const place = await zipToPlace(zip);
		if (!place) throw new Error(`ZIP ${zip} not found`);
		const alerts = await fireAlertsAt(place.lat, place.lon);
		console.log(`📍 ${place.name}`);
		console.log(
			alerts.length
				? alerts.map((a) => `🔥 ${a.event} until ${shortTime(a.ends)}`).join("\n")
				: "No active fire weather alerts.",
		);
	}
} catch (err) {
	console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
}
