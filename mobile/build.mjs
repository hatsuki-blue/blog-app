/** スマホ版を dist-mobile/ に作る。--serve を付けると、作ったものを PC のブラウザーで開ける */
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, "../dist-mobile");

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out);
for (const file of ["index.html", "manifest.webmanifest", "icons"])
	fs.cpSync(path.join(here, file), path.join(out, file), { recursive: true });
await build({
	entryPoints: [path.join(here, "app.js"), path.join(here, "style.css")],
	outdir: out,
	bundle: true,
	minify: true,
	format: "esm",
	target: ["safari17.5", "chrome123"],
	charset: "utf8",
	legalComments: "linked",
	plugins: [
		{
			// PC 版は、このパスでアプリ内のサーバーから読み込む
			name: "marked",
			setup(b) {
				b.onResolve({ filter: /^\/vendor\/marked\.js$/ }, ({ resolveDir, kind }) =>
					b.resolve("marked", { resolveDir, kind }),
				);
			},
		},
	],
});

const files = fs
	.readdirSync(out, { recursive: true, withFileTypes: true })
	.filter((e) => e.isFile() && !e.name.endsWith(".LEGAL.txt"))
	.map((e) => path.relative(out, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
	.sort();
const hash = createHash("sha256");
for (const file of files) hash.update(file).update(fs.readFileSync(path.join(out, file)));
const worker = fs
	.readFileSync(path.join(here, "sw.js"), "utf8")
	.replace("__VERSION__", hash.digest("hex").slice(0, 12))
	.replace('["__FILES__"]', JSON.stringify(["./", ...files.filter((f) => f !== "index.html")]));
fs.writeFileSync(path.join(out, "sw.js"), worker);
console.log(`dist-mobile/ を作りました（${files.length} ファイル）`);

if (process.argv.includes("--serve")) {
	const base = "/blog-app/"; // GitHub Pages と同じ、サブフォルダーでの表示を確かめる
	const types = {
		".html": "text/html; charset=utf-8",
		".js": "text/javascript; charset=utf-8",
		".css": "text/css; charset=utf-8",
		".svg": "image/svg+xml",
		".png": "image/png",
		".webmanifest": "application/manifest+json",
	};
	const server = http.createServer((req, res) => {
		const { pathname } = new URL(req.url, "http://x");
		const name = decodeURIComponent(pathname.slice(base.length)) || "index.html";
		const file = path.join(out, name);
		if (
			!pathname.startsWith(base) ||
			!file.startsWith(out + path.sep) ||
			!fs.existsSync(file) ||
			!fs.statSync(file).isFile()
		)
			return res.writeHead(404).end();
		res.writeHead(200, {
			"content-type": types[path.extname(file)] ?? "application/octet-stream",
			"cache-control": "no-cache",
		}).end(fs.readFileSync(file));
	});
	server.listen(Number(process.env.PORT ?? 4173), "127.0.0.1", () =>
		console.log(`http://127.0.0.1:${server.address().port}${base}`),
	);
}
