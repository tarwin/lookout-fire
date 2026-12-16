// ZIP lookup (zippopotam.us) and active fire alerts (National Weather Service).

const UA = "lookout-fire (hackathon prototype)";

export const FIRE_EVENTS = [
	"Red Flag Warning",
	"Fire Weather Watch",
	"Extreme Fire Danger",
	"Fire Warning",
];

export interface Place {
	zip: string;
	name: string;
	lat: number;
	lon: number;
}

export interface FireAlert {
	id: string;
	event: string;
	headline: string;
	severity: string;
	onset: string | null;
	ends: string | null;
	description: string;
}

interface ZipResponse {
	places: {
		"place name": string;
		"state abbreviation": string;
		latitude: string;
		longitude: string;
	}[];
}

interface NwsResponse {
	features: {
		id: string;
		properties: {
			event: string;
			headline: string | null;
			severity: string;
			onset: string | null;
			ends: string | null;
			expires: string | null;
			description: string | null;
		};
	}[];
}

export function findZip(text: string): string | null {
	return /\b(\d{5})\b/.exec(text)?.[1] ?? null;
}

export async function zipToPlace(zip: string): Promise<Place | null> {
	const res = await fetch(`https://api.zippopotam.us/us/${zip}`);
	if (res.status === 404) return null;
	if (!res.ok) throw new Error(`ZIP lookup failed (${res.status})`);
	const data: ZipResponse = await res.json();
	const p = data.places[0];
	if (!p) return null;
	return {
		zip,
		name: `${p["place name"]}, ${p["state abbreviation"]}`,
		lat: Number(p.latitude),
		lon: Number(p.longitude),
	};
}

export async function fireAlertsAt(lat: number, lon: number): Promise<FireAlert[]> {
	const url = `https://api.weather.gov/alerts/active?point=${lat.toFixed(4)},${lon.toFixed(4)}`;
	const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/geo+json" } });
	if (!res.ok) throw new Error(`Weather alerts lookup failed (${res.status})`);
	const data: NwsResponse = await res.json();
	return data.features
		.filter((f) => FIRE_EVENTS.includes(f.properties.event))
		.map((f) => ({
			id: f.id,
			event: f.properties.event,
			headline: f.properties.headline ?? f.properties.event,
			severity: f.properties.severity,
			onset: f.properties.onset,
			ends: f.properties.ends ?? f.properties.expires,
			description: (f.properties.description ?? "").slice(0, 1200),
		}));
}

/** "Thu 6 PM" style time in the alert's own offset, for short texts. */
export function shortTime(iso: string | null): string {
	if (!iso) return "until further notice";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return iso;
	return d.toLocaleString("en-US", {
		weekday: "short",
		hour: "numeric",
		minute: "2-digit",
		timeZone: "America/Los_Angeles",
		timeZoneName: "short",
	});
}
