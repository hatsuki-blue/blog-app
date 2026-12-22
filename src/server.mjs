/** アプリの画面に API を提供する、PC 内専用のサーバー */
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createGit, GitError } from "./git.mjs";
import { createPosts, PostError, POSTS_DIR } from "./posts.mjs";
import { createPreview } from "./site-preview.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, "public");
const MARKED = path.join(HERE, "../node_modules/marked/lib/marked.esm.js");
const TYPES = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
};
const MAX_BODY = 40 * 1024 * 1024;
const CSP =
	"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const localDate = (d = new Date()) =>
	`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export async function createServer(root, options = {}) {
	const git = createGit(root, options);
	const posts = createPosts(root);
	const token = randomBytes(24).toString("hex");
	const config = await fs.readFile(path.join(root, "src/config.ts"), "utf8").catch(() => "");
	const siteUrl = config.match(/siteURL:\s*["'`]([^"'`]+)/)?.[1] ?? "";
	const author = config.match(/profileConfig[\s\S]*?\bname:\s*["'`]([^"'`]+)/)?.[1] ?? "";
	const clients = new Set();
	let prefs = { ...options.prefs };
	let lastSync = { online: null, message: "" };

	/* ファイル操作と公開は 1 つずつ順番に行う */
	let queue = Promise.resolve();
	const exclusive = (task) => {
		const result = queue.then(task);
		queue = result.catch(() => {});
		return result;
	};

	const broadcast = (event, data) => {
		for (const res of clients) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	};

	const urlPath = (name) =>
		`posts/${encodeURI(name.replace(/(\/index)?\.mdx?$/, "").toLowerCase())}/`;

	/* 通信中も執筆を止めないよう、取得は順番待ちの外で行う */
	let syncing = null;
	function sync() {
		syncing ??= (async () => {
			try {
				await git.fetchRemote();
				lastSync = {
					online: true,
					local: await exclusive(git.updateLocal),
					message: "",
				};
			} catch (e) {
				lastSync = { online: false, message: e.message };
			}
			syncing = null;
			broadcast("synced", {});
		})();
		return syncing;
	}

	async function state() {
		const [info, list, remote, head] = await Promise.all([
			git.info(),
			posts.summaries(),
			git.listRemote(POSTS_DIR),
			git.listHead(POSTS_DIR),
		]);
		const hashes = await git.hashFiles(list.map((p) => p.file));
		return {
			...info,
			siteUrl,
			prefs,
			sync: lastSync,
			posts: list.map((p) => {
				const local = hashes.get(p.file);
				const published = remote.get(p.file);
				let status = "modified";
				if (!published) status = "new";
				else if (published === local) status = "published";
				else if (head.get(p.file) === local) status = "outdated";
				return { ...p, status, url: siteUrl + urlPath(p.name) };
			}),
		};
	}

	const preview = createPreview(root, options.node, (step) => broadcast("preview", { step }));

	const routes = {
		"GET /api/state": () => exclusive(state),
		"POST /api/sync": async () => {
			await sync();
			return {};
		},
		"GET /api/post": ({ query }) => exclusive(() => posts.read(query.get("name"))),
		"POST /api/create": ({ json }) =>
			exclusive(() => posts.create({ ...json, author, today: localDate() })),
		"POST /api/save": ({ json }) => exclusive(() => posts.save(json)),
		"POST /api/image": ({ query, data }) =>
			exclusive(() =>
				posts.addImage({
					name: query.get("name"),
					filename: query.get("filename") ?? "",
					data,
				}),
			),
		"POST /api/check": ({ json }) =>
			exclusive(async () => {
				const { files, problems, meta } = await posts.collect(json.name);
				return { problems, meta, files: await git.changes(files) };
			}),
		"POST /api/publish": async ({ json }) => {
			await syncing;
			return exclusive(async () => {
				const { files, problems } = await posts.collect(json.name);
				if (problems.length) throw new PostError(problems.join("\n"));
				const message = String(json.message ?? "").trim();
				if (!message) throw new PostError("コミットメッセージが空です。");
				if (json.identity) await git.setIdentity(json.identity);
				const targets = (await git.changes(files)).map((f) => f.path);
				const result = await git.publish({
					files: targets.length ? targets : files,
					message,
					overwrite: json.overwrite === true,
					onProgress: (step) => broadcast("progress", { step }),
				});
				lastSync = {
					online: true,
					local: result.local,
					message: "",
				};
				return { ...result, url: siteUrl + urlPath(json.name) };
			});
		},
		"POST /api/discard": ({ json }) =>
			exclusive(async () => {
				const file = posts.resolve(json.name);
				if (await git.restorePublished(file)) {
					lastSync = { ...lastSync, local: await git.updateLocal() };
					return { removed: false };
				}
				await posts.removeLocal(json.name);
				return { removed: true };
			}),
		"POST /api/preview": async ({ json }) => {
			posts.resolve(json.name);
			return { url: `${await preview.url()}/${urlPath(json.name)}` };
		},
		"POST /api/prefs": ({ json }) => {
			prefs = { ...prefs, ...json };
			options.onPrefs?.(prefs);
			return {};
		},
	};

	const validToken = (value) => {
		const given = Buffer.from(String(value ?? ""));
		const expected = Buffer.from(token);
		return given.length === expected.length && timingSafeEqual(given, expected);
	};

	async function readBody(req) {
		const chunks = [];
		let size = 0;
		for await (const chunk of req) {
			size += chunk.length;
			if (size > MAX_BODY) throw new PostError("ファイルが大きすぎます（上限 40MB）。");
			chunks.push(chunk);
		}
		return Buffer.concat(chunks);
	}

	async function sendFile(res, file, headers = {}) {
		const type = TYPES[path.extname(file).toLowerCase()];
		const data = type && (await fs.readFile(file).catch(() => null));
		if (!data) return res.writeHead(404).end();
		return res.writeHead(200, { "content-type": type, ...headers }).end(data);
	}

	async function handle(req, res) {
		const { port } = server.address();
		// 他のサイトから操作されないよう、宛先・送信元・トークンを確認する
		if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) {
			return res.writeHead(403).end();
		}
		const url = new URL(req.url, `http://127.0.0.1:${port}`);
		res.setHeader("cache-control", "no-store");
		res.setHeader("x-content-type-options", "nosniff");
		res.setHeader("referrer-policy", "no-referrer");
		res.setHeader("content-security-policy", CSP);

		if (req.method === "GET" && url.pathname === "/") {
			const html = await fs.readFile(path.join(PUBLIC_DIR, "index.html"), "utf8");
			return res
				.writeHead(200, { "content-type": TYPES[".html"] })
				.end(html.replace("__TOKEN__", token));
		}
		if (["cross-site", "same-site"].includes(req.headers["sec-fetch-site"])) {
			return res.writeHead(403).end();
		}

		if (url.pathname.startsWith("/api/")) {
			if (!validToken(req.headers["x-blog-token"] ?? url.searchParams.get("token"))) {
				return res.writeHead(403).end();
			}
			if (url.pathname === "/api/events") {
				res.writeHead(200, { "content-type": "text/event-stream" });
				res.write(": ok\n\n");
				clients.add(res);
				res.on("close", () => clients.delete(res));
				return;
			}
			const route = routes[`${req.method} ${url.pathname}`];
			if (!route) return res.writeHead(404).end();
			try {
				const data = req.method === "POST" ? await readBody(req) : null;
				const isJson = req.headers["content-type"]?.startsWith("application/json");
				const result = await route({
					query: url.searchParams,
					data,
					json: isJson && data.length ? JSON.parse(data.toString("utf8")) : {},
				});
				res.writeHead(200, { "content-type": "application/json" }).end(
					JSON.stringify(result),
				);
			} catch (e) {
				const known = e instanceof PostError || e instanceof GitError;
				if (!known) console.error(e);
				res.writeHead(known ? 400 : 500, {
					"content-type": "application/json",
				}).end(
					JSON.stringify({
						error: known ? e.message : `予期しないエラー: ${e.message}`,
						code: e.code,
						detail: e.detail,
					}),
				);
			}
			return;
		}

		if (req.method !== "GET") return res.writeHead(405).end();
		if (url.pathname === "/vendor/marked.js") {
			return sendFile(res, MARKED);
		}
		if (url.pathname.startsWith("/media/")) {
			// プレビュー用の画像。画像以外と、対象フォルダーの外は返さない
			const rel = path.posix.normalize(
				decodeURIComponent(url.pathname.slice("/media/".length)),
			);
			const allowed = ["src/content/", "src/assets/", "public/"].some((d) =>
				rel.startsWith(d),
			);
			if (!allowed || rel.includes("\\") || !/\.(jpe?g|png|gif|webp|avif|svg)$/i.test(rel)) {
				return res.writeHead(404).end();
			}
			return sendFile(res, path.join(root, rel));
		}
		const asset = url.pathname.slice(1);
		if (/^[a-z-]+\.(js|css|svg)$/.test(asset))
			return sendFile(res, path.join(PUBLIC_DIR, asset));
		return res.writeHead(404).end();
	}

	const server = http.createServer((req, res) => {
		handle(req, res).catch((e) => {
			console.error(e);
			if (!res.headersSent) res.writeHead(500);
			res.end();
		});
	});

	return {
		server,
		sync,
		async close() {
			preview.stop();
			await queue;
			server.closeAllConnections();
			server.close();
		},
	};
}
