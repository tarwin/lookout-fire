// Tests never touch the network. Outside services get canned answers here; anything else fails
// loudly, and the code under test takes its normal fallback path.
import { afterAll, beforeAll, vi } from "vite-plus/test";

const ZIPS: Record<string, { place: string; state: string; lat: string; lon: string }> = {
	"95814": { place: "Sacramento", state: "CA", lat: "38.5804", lon: "-121.4922" },
	"94110": { place: "San Francisco", state: "CA", lat: "37.7484", lon: "-122.4156" },
};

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
	if (url.hostname === "api.weather.gov") {
		return Response.json({ type: "FeatureCollection", features: [] });
	}
	if (url.hostname === "challenges.cloudflare.com") {
		return Response.json({ success: false, "error-codes": ["invalid-input-response"] });
	}
	return Response.json({ error: `offline test: ${url.hostname} is not faked` }, { status: 503 });
}

const realFetch = globalThis.fetch;

beforeAll(() => {
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const req = new Request(input, init);
		const url = new URL(req.url);
		// Calls into the Worker itself (exports.default.fetch) are not network calls.
		if (url.hostname === "lookout.test") return realFetch(input, init);
		return fake(url);
	});
});

afterAll(() => {
	vi.restoreAllMocks();
});
