// Tests never touch the network. Outside services get canned answers here; anything else fails
// loudly, and the code under test takes its normal fallback path.
import { afterAll, beforeAll, vi } from "vite-plus/test";

const ZIPS: Record<string, { place: string; state: string; lat: string; lon: string }> = {
	"95814": { place: "Sacramento", state: "CA", lat: "38.5804", lon: "-121.4922" },
	"94110": { place: "San Francisco", state: "CA", lat: "37.7484", lon: "-122.4156" },
};

/** A fake GLM: puts 90% on whichever letter is listed next to "wood shake", 10% on "The". */
async function fakeModel(req: Request): Promise<Response> {
	const { prompt } = (await req.json()) as { prompt: string };
	const letter = /([A-J])\) [^\n]*wood shake/.exec(prompt)?.[1] ?? "A";
	return Response.json({
		model: "fake-glm",
		choices: [
			{
				text: letter,
				logprobs: { top_logprobs: [{ [letter]: Math.log(0.9), The: Math.log(0.1) }] },
			},
		],
		usage: { completion_tokens: 1 },
	});
}

function fake(url: URL): Response {
	if (url.hostname === "api.zippopotam.us") {
		const zip = url.pathname.split("/").pop() ?? "";
		const z = ZIPS[zip];
		if (!z) return Response.json({}, { status: 404 });
		return Response.json({
			"post code": zip,
			places: [
				{
					"place name": z.place,
					"state abbreviation": z.state,
					latitude: z.lat,
					longitude: z.lon,
				},
			],
		});
	}
	if (url.hostname === "api.weather.gov" && url.pathname.startsWith("/points/")) {
		return Response.json({
			properties: {
				forecastGridData: "https://api.weather.gov/gridpoints/STO/41,68",
				fireWeatherZone: "https://api.weather.gov/zones/fire/CAZ154",
				timeZone: "America/Los_Angeles",
			},
		});
	}
	if (url.hostname === "api.weather.gov" && url.pathname.startsWith("/gridpoints/")) {
		// A hot, dry, windy day: 35 C, 12% humidity, gusts of 45 km/h (28 mph).
		// Covers any test clock from 2020 on, so scheduled-job tests can pick their own "now".
		const all = (value: number) => ({
			values: [{ validTime: "2020-01-01T00:00:00+00:00/P5000D", value }],
		});
		return Response.json({
			properties: {
				temperature: all(35),
				relativeHumidity: all(12),
				windGust: all(45),
				windSpeed: all(20),
			},
		});
	}
	if (url.hostname === "api.weather.gov") {
		return Response.json({ type: "FeatureCollection", features: [] });
	}
	if (url.hostname === "mesonet.agron.iastate.edu") {
		const year = new Date().getUTCFullYear() - (new Date().getUTCMonth() < 9 ? 1 : 0);
		return Response.json({
			events: [
				// Two Red Flag Warnings: Sep 14-15 and Oct 2 (local time), plus a non-fire advisory.
				{
					phenomena: "FW",
					significance: "W",
					issue: `${year}-09-14T18:00:00Z`,
					expire: `${year}-09-16T02:00:00Z`,
				},
				{
					phenomena: "FW",
					significance: "W",
					issue: `${year}-10-02T16:00:00Z`,
					expire: `${year}-10-03T03:00:00Z`,
				},
				{
					phenomena: "WI",
					significance: "Y",
					issue: `${year}-04-16T17:31:00Z`,
					expire: `${year}-04-17T06:00:00Z`,
				},
			],
		});
	}
	if (url.hostname === "challenges.cloudflare.com") {
		return Response.json({ success: false, "error-codes": ["invalid-input-response"] });
	}
	if (url.hostname === "us.i.posthog.com") return Response.json({ status: 1 });
	return Response.json({ error: `offline test: ${url.hostname} is not faked` }, { status: 503 });
}

const realFetch = globalThis.fetch;

beforeAll(() => {
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const req = new Request(input, init);
		const url = new URL(req.url);
		// Calls into the Worker itself (exports.default.fetch) are not network calls.
		if (url.hostname === "lookout.test") return realFetch(input, init);
		if (url.hostname === "nebius.test") return fakeModel(req);
		return fake(url);
	});
});

afterAll(() => {
	vi.restoreAllMocks();
});
