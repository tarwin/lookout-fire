// Lists Replicate text-to-image models (names only). Token comes from .env, never printed.
const token = process.env.REPLICATE_API_TOKEN;
if (!token) {
	console.error("REPLICATE_API_TOKEN not set");
	process.exit(1);
}
const h = { Authorization: `Bearer ${token}` };
const acct = await fetch("https://api.replicate.com/v1/account", { headers: h });
console.log("token ok:", acct.ok, acct.status);
for (const slug of ["text-to-image", "image-editing"]) {
	const r = await fetch(`https://api.replicate.com/v1/collections/${slug}`, { headers: h });
	if (!r.ok) {
		console.log(slug, r.status);
		continue;
	}
	const c = await r.json();
	console.log(`\n== ${slug}`);
	for (const m of c.models.slice(0, 25)) console.log(`${m.owner}/${m.name}  runs=${m.run_count}`);
}
