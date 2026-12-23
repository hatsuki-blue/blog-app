/** 電波がなくてもアプリを開けるように、アプリ自体のファイルを端末に置いておく */
const VERSION = "__VERSION__"; // build.mjs が、中身から作った番号に置き換える
const FILES = ["__FILES__"];
const PREFIX = "blog-studio-";
const CACHE = PREFIX + VERSION;

self.addEventListener("install", (e) => {
	e.waitUntil(
		caches
			.open(CACHE)
			.then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: "reload" })))),
	);
});
self.addEventListener("activate", (e) => {
	e.waitUntil(
		(async () => {
			for (const key of await caches.keys())
				if (key.startsWith(PREFIX) && key !== CACHE) await caches.delete(key);
			await self.clients.claim();
		})(),
	);
});
// 新しい版への切り替えは、使う人が「更新する」を押してから
self.addEventListener("message", (e) => {
	if (e.data === "update") self.skipWaiting();
});
self.addEventListener("fetch", (e) => {
	const url = new URL(e.request.url);
	// GitHub との通信には触れない
	if (e.request.method !== "GET" || url.origin !== location.origin) return;
	e.respondWith(
		(async () => {
			const cache = await caches.open(CACHE);
			const hit = await cache.match(e.request.mode === "navigate" ? "./" : e.request, {
				ignoreSearch: true,
			});
			return hit ?? fetch(e.request);
		})(),
	);
});
