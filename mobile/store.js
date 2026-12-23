/** 端末の中の保存場所 (IndexedDB) */
const STORES = {
	settings: undefined, // トークン・リポジトリ・表示の好み・最後に見た公開版の一覧
	drafts: "name", // まだ公開していない記事
	images: "path", // まだ公開していない画像
	blobs: "sha", // GitHub から取得した内容
};

const done = (request) =>
	new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});

export async function openStore(name = "blog-studio") {
	const opening = indexedDB.open(name, 1);
	opening.onupgradeneeded = () => {
		for (const [store, keyPath] of Object.entries(STORES))
			opening.result.createObjectStore(store, keyPath && { keyPath });
	};
	const db = await done(opening);
	const read = (store) => db.transaction(store).objectStore(store);
	const channel = new BroadcastChannel(name);

	return {
		/** 同じアプリを別のタブでも開いていて、そちらで書き込まれたときに呼ぶ */
		onOtherWrite(callback) {
			channel.onmessage = callback;
		},
		get: (store, key) => done(read(store).get(key)),
		all: (store) => done(read(store).getAll()),
		keys: (store) => done(read(store).getAllKeys()),
		/** まとめて書き込む。途中で失敗したら、どれも書き込まれない */
		write(changes) {
			const tx = db.transaction([...new Set(changes.map((c) => c.store))], "readwrite");
			for (const { store, key, value } of changes) {
				const target = tx.objectStore(store);
				if (value === undefined) target.delete(key);
				else if (STORES[store]) target.put(value);
				else target.put(value, key);
			}
			return new Promise((resolve, reject) => {
				tx.oncomplete = () => {
					channel.postMessage("write");
					resolve();
				};
				tx.onabort = tx.onerror = () =>
					reject(
						tx.error?.name === "QuotaExceededError"
							? new Error("スマホの空き容量が足りないため、保存できません。")
							: (tx.error ?? new Error("スマホに保存できませんでした。")),
					);
			});
		},
		async clear() {
			const tx = db.transaction(Object.keys(STORES), "readwrite");
			for (const store of Object.keys(STORES)) tx.objectStore(store).clear();
			await new Promise((resolve, reject) => {
				tx.oncomplete = () => {
					channel.postMessage("write");
					resolve();
				};
				tx.onabort = () => reject(tx.error);
			});
		},
	};
}
