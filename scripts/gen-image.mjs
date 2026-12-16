// Generates one illustration with Replicate (google/nano-banana-pro) into public/img/.
// Usage: node --env-file=.env scripts/gen-image.mjs <name> <aspect> "<scene>" [refImage...]
// The token is read from .env and never printed.

import { readFile, writeFile, mkdir } from "node:fs/promises";

const STYLE = `Warm editorial illustration in gouache with subtle colored-pencil texture.
Muted natural palette: warm cream, sage green, soft charcoal, pale sky blue, with restrained burnt orange accents.
Calm, grounded and trustworthy, like a field guide or a good national-park poster. Not cartoonish: natural proportions, no exaggerated eyes, no outlines-and-flat-fill clip art look.
Clean composition with generous empty space and a plain warm cream background (#f7f3ec) at the edges.
Absolutely no text, letters, numbers, labels, logos or signage anywhere in the image.`;

const SCOUT = `The mascot is Scout, an adult Australian Shepherd with a blue merle coat, copper tan points on the face and legs, a white chest blaze, one blue eye and one brown eye, wearing a plain burnt-orange cotton bandana. Scout looks attentive, kind and capable.`;

const [name, aspect, scene, ...refs] = process.argv.slice(2);
if (!name || !aspect || !scene) {
	console.error('Usage: gen-image.mjs <name> <aspect> "<scene>" [refImage...]');
	process.exit(1);
}
const token = process.env.REPLICATE_API_TOKEN;
if (!token) throw new Error("REPLICATE_API_TOKEN not set");

const image_input = await Promise.all(
	refs.map(async (p) => `data:image/jpeg;base64,${(await readFile(p)).toString("base64")}`),
);

const prompt = `${scene}\n\n${SCOUT}${refs.length ? " Match the dog in the reference image exactly: same coat pattern, eyes and bandana, and the same illustration style." : ""}\n\n${STYLE}`;

const started = Date.now();
let res = await fetch("https://api.replicate.com/v1/models/google/nano-banana-pro/predictions", {
	method: "POST",
	headers: {
		Authorization: `Bearer ${token}`,
		"Content-Type": "application/json",
		Prefer: "wait=60",
	},
	body: JSON.stringify({
		input: { prompt, aspect_ratio: aspect, resolution: "1K", output_format: "jpg", image_input },
	}),
});
let pred = await res.json();
while (pred.status === "starting" || pred.status === "processing") {
	await new Promise((r) => setTimeout(r, 2000));
	res = await fetch(pred.urls.get, { headers: { Authorization: `Bearer ${token}` } });
	pred = await res.json();
}
if (pred.status !== "succeeded") {
	console.error(`${name}: ${pred.status} ${pred.error ?? JSON.stringify(pred.detail ?? "")}`);
	process.exit(1);
}
const url = Array.isArray(pred.output) ? pred.output[0] : pred.output;
const img = Buffer.from(await (await fetch(url)).arrayBuffer());
await mkdir("public/img", { recursive: true });
await writeFile(`public/img/${name}.jpg`, img);
console.log(
	`${name}: ok ${Math.round(img.length / 1024)} KB in ${Math.round((Date.now() - started) / 1000)}s`,
);
