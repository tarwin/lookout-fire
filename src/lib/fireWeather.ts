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

// --- Sign-up snapshot: next 24 hours of fire weather, and the past year's Red Flag days ---

export interface PointInfo {
	gridUrl: string;
	fireZone: string | null;
	timeZone: string;
}

/** NWS point metadata: the forecast grid, fire-weather zone (e.g. CAZ154) and local time zone. */
export async function pointInfo(lat: number, lon: number): Promise<PointInfo> {
	const res = await fetch(`https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`, {
		headers: { "User-Agent": UA, Accept: "application/geo+json" },
		signal: AbortSignal.timeout(6000),
	});
	if (!res.ok) throw new Error(`NWS point lookup failed (${res.status})`);
	const p = (
		(await res.json()) as {
			properties: { forecastGridData: string; fireWeatherZone?: string; timeZone?: string };
		}
	).properties;
	return {
		gridUrl: p.forecastGridData,
		fireZone: p.fireWeatherZone?.split("/").pop() ?? null,
		timeZone: p.timeZone ?? "America/Los_Angeles",
	};
}

export type FireLevel = "low" | "elevated" | "critical";

export interface Outlook {
	maxTempF: number;
	minHumidity: number;
	maxGustMph: number;
	level: FireLevel;
}

/**
 * A rough read, not an official rating: very dry plus strong gusts is near Red Flag criteria;
 * dry with a breeze (or just very dry) is elevated.
 */
export function fireLevel(minHumidity: number, maxGustMph: number): FireLevel {
	if (minHumidity <= 15 && maxGustMph >= 25) return "critical";
	if ((minHumidity <= 25 && maxGustMph >= 15) || minHumidity <= 15) return "elevated";
	return "low";
}

interface GridSeries {
	uom?: string;
	values: { validTime: string; value: number | null }[];
}

/** "2026-12-16T15:00:00+00:00/PT2H" -> [startMs, endMs] */
function interval(validTime: string): [number, number] {
	const [start = "", dur = ""] = validTime.split("/");
	const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(dur);
	const ms = m
		? ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 60_000
		: 3_600_000;
	const t = Date.parse(start);
	return [t, t + ms];
}

function within(series: GridSeries | undefined, from: number, to: number): number[] {
	return (series?.values ?? [])
		.filter((v) => {
			if (v.value === null) return false;
			const [a, b] = interval(v.validTime);
			return a < to && b > from;
		})
		.map((v) => v.value as number);
}

/** Highest temperature, lowest humidity and strongest gust over the next 24 hours. */
export function outlook24h(gridUrl: string, now = Date.now()): Promise<Outlook | null> {
	return outlookBetween(gridUrl, now, now + 24 * 3_600_000);
}

/** Highest temperature, lowest humidity and strongest gust between two times. */
export async function outlookBetween(
	gridUrl: string,
	now: number,
	end: number,
): Promise<Outlook | null> {
	const res = await fetch(gridUrl, {
		headers: { "User-Agent": UA, Accept: "application/geo+json" },
		signal: AbortSignal.timeout(6000),
	});
	if (!res.ok) throw new Error(`NWS forecast failed (${res.status})`);
	const p = (
		(await res.json()) as {
			properties: Record<"temperature" | "relativeHumidity" | "windGust" | "windSpeed", GridSeries>;
		}
	).properties;
	const temps = within(p.temperature, now, end);
	const rh = within(p.relativeHumidity, now, end);
	let wind = within(p.windGust, now, end);
	if (wind.length === 0) wind = within(p.windSpeed, now, end);
	if (temps.length === 0 || rh.length === 0) return null;
	const maxTempF = Math.round((Math.max(...temps) * 9) / 5 + 32);
	const minHumidity = Math.round(Math.min(...rh));
	const maxGustMph = Math.round((wind.length ? Math.max(...wind) : 0) * 0.621371);
	return { maxTempF, minHumidity, maxGustMph, level: fireLevel(minHumidity, maxGustMph) };
}

export interface RedFlagHistory {
	days: number;
	topMonths: string[];
}

/**
 * Red Flag Warning days in a fire-weather zone over the past year, from the Iowa Environmental
 * Mesonet's archive of NWS warnings. Zones that were renumbered only have history since then.
 */
export async function redFlagHistory(
	zone: string,
	timeZone: string,
	now = Date.now(),
): Promise<RedFlagHistory> {
	const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
	const url = `https://mesonet.agron.iastate.edu/json/vtec_events_byugc.py?ugc=${encodeURIComponent(zone)}&sdate=${day(now - 365 * 86_400_000)}&edate=${day(now + 86_400_000)}`;
	const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
	if (!res.ok) throw new Error(`Warning history failed (${res.status})`);
	const { events } = (await res.json()) as {
		events: { phenomena: string; significance: string; issue: string; expire: string }[];
	};
	const localDay = (ms: number) => new Date(ms).toLocaleDateString("en-CA", { timeZone });
	const monthOf = (d: string) =>
		new Date(`${d}T12:00:00Z`).toLocaleString("en-US", { month: "long", timeZone: "UTC" });
	const days = new Set<string>();
	for (const e of events) {
		if (e.phenomena !== "FW" || e.significance !== "W") continue;
		const start = Date.parse(e.issue);
		const stop = Math.max(start, Date.parse(e.expire));
		for (let t = start; t <= stop + 1; t += 86_400_000) days.add(localDay(Math.min(t, stop)));
		days.add(localDay(stop));
	}
	const byMonth = new Map<string, number>();
	for (const d of days) byMonth.set(monthOf(d), (byMonth.get(monthOf(d)) ?? 0) + 1);
	const topMonths = [...byMonth.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 2)
		.map(([m]) => m);
	return { days: days.size, topMonths };
}
