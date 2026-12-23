/**
 * 記事の一覧・下書き・公開。
 *
 * 書いた内容は端末に保存し、「公開する」を押したときだけ GitHub に送る。
 * 下書きは、書き始めたときの公開版の番号 (base) を覚えておき、別の場所での更新に気付けるようにする。
 */
import {
	applyChanges,
	contentProblems,
	imagePlace,
	imageReferences,
	isImagePlace,
	newPostName,
	newPostSource,
	parse,
	PostError,
	POSTS_DIR,
	postUrl,
	readConfig,
	resolvePath,
} from "../src/post-format.mjs";
import { blobSha, GitHubError } from "./github.js";

const CONFIG = "src/config.ts";
const POST = new RegExp(`^${POSTS_DIR}/(.+\\.mdx?)$`);
const IMAGE_TYPES = {
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	png: "image/png",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	svg: "image/svg+xml",
};

const encode = (text) => new TextEncoder().encode(text);
const decode = (bytes) => new TextDecoder().decode(bytes);
const fileOf = (name) => `${POSTS_DIR}/${name}`;

const localDate = (d = new Date()) =>
	`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** 渡した処理を 1 つずつ順番に行う */
function createQueue() {
	let last = Promise.resolve();
	return (task) => {
		const result = last.then(task);
		last = result.catch(() => {});
		return result;
	};
}

export async function createBlog({ store, repository }) {
	const online = createQueue(); // GitHub との通信（取り込みと公開）
	const local = createQueue(); // 端末への保存。通信中も待たせない
	/** 最後に見た公開版。files は パス -> 内容の番号 */
	const saved = await store.get("settings", "published");
	let published = {
		tree: saved?.tree ?? "",
		files: new Map(saved?.files ?? []),
	};
	const drafts = new Map((await store.all("drafts")).map((d) => [d.name, d]));
	const images = new Map((await store.all("images")).map((i) => [i.path, i]));
	const texts = new Map(); // 番号 -> 記事や設定の文字列
	for (const { sha, bytes } of await store.all("blobs")) texts.set(sha, decode(bytes));

	const postNames = () =>
		[...published.files.keys()].map((p) => p.match(POST)?.[1]).filter(Boolean);
	const publishedText = (name) => texts.get(published.files.get(fileOf(name)));
	const config = () => readConfig(texts.get(published.files.get(CONFIG)) ?? "");

	const publishedRecord = ({ tree, files }) => ({
		store: "settings",
		key: "published",
		value: { tree, files: [...files] },
	});
	const imagesOf = (name) => [...images.values()].filter((i) => i.post === name);

	/** 下書きと、その記事に追加した画像を端末から消す */
	async function forget(names, also = []) {
		const paths = names.flatMap(imagesOf).map((i) => i.path);
		await store.write([
			...also,
			...names.map((key) => ({ store: "drafts", key })),
			...paths.map((key) => ({ store: "images", key })),
		]);
		for (const name of names) drafts.delete(name);
		for (const path of paths) images.delete(path);
	}

	/** GitHub の最新の状態を取り込む。下書きには触れない */
	async function sync() {
		const head = await repository.head();
		const files =
			head.tree === published.tree ? published.files : await repository.files(head.tree);
		const wanted = [...files].filter(([path]) => POST.test(path) || path === CONFIG);
		if (!wanted.some(([path]) => POST.test(path)))
			throw new GitHubError(
				`このリポジトリには、記事のフォルダー（${POSTS_DIR}）がありません。`,
				"not-blog",
			);
		// 前回から変わったものだけを取得する
		const missing = [...new Set(wanted.map(([, sha]) => sha))].filter((s) => !texts.has(s));
		const added = [];
		await Promise.all(
			Array.from({ length: 6 }, async () => {
				for (let sha; (sha = missing.pop()); ) {
					const bytes = await repository.blob(sha);
					added.push({ store: "blobs", value: { sha, bytes } });
				}
			}),
		);
		await local(() => adopt({ tree: head.tree, files }, wanted, added));
		return head;
	}

	/** 取得し終えた公開版に切り替える */
	async function adopt(next, wanted, added) {
		const used = new Set(wanted.map(([, sha]) => sha));
		const unused = [...texts.keys()].filter((sha) => !used.has(sha));
		await store.write([
			...added,
			...unused.map((key) => ({ store: "blobs", key })),
			publishedRecord(next),
		]);
		for (const { value } of added) texts.set(value.sha, decode(value.bytes));
		for (const sha of unused) texts.delete(sha);
		published = next;

		// 公開版と同じ内容になった下書きは、もう要らない
		const same = [...drafts.values()].filter((d) => d.sha === next.files.get(fileOf(d.name)));
		if (same.length) await forget(same.map((d) => d.name));
	}

	/** 下書きに使われないまま残った画像を消す */
	async function tidy() {
		const unused = [...images.values()].filter((i) => !drafts.has(i.post));
		if (!unused.length) return;
		await store.write(unused.map((i) => ({ store: "images", key: i.path })));
		for (const { path } of unused) images.delete(path);
	}

	function status(name) {
		const draft = drafts.get(name);
		const current = published.files.get(fileOf(name));
		if (!draft) return "published";
		if (!current) return "new";
		return current === draft.base ? "modified" : "conflict";
	}

	function read(name) {
		const draft = drafts.get(name);
		const source = draft?.source ?? publishedText(name);
		if (source === undefined) throw new PostError("記事が見つかりません。", "missing");
		const { meta, body } = parse(source);
		const base = draft ? draft.base : published.files.get(fileOf(name));
		return { name, file: fileOf(name), meta, body, source, base, status: status(name) };
	}

	function posts() {
		return [...new Set([...postNames(), ...drafts.keys()])].map((name) => {
			try {
				return { name, status: status(name), ...read(name).meta };
			} catch (e) {
				return {
					name,
					status: status(name),
					title: name,
					published: "",
					tags: [],
					category: "",
					error: e.message,
				};
			}
		});
	}

	async function putDraft(name, source, base) {
		const sha = await blobSha(encode(source));
		if (sha === published.files.get(fileOf(name))) {
			// 書き直して、公開版と同じ内容に戻った
			await store.write([{ store: "drafts", key: name }]);
			drafts.delete(name);
			return;
		}
		const draft = { name, source, base, sha };
		await store.write([{ store: "drafts", value: draft }]);
		drafts.set(name, draft);
	}

	async function create({ title, slug }) {
		const name = newPostName(slug, [...postNames(), ...drafts.keys()]);
		const { author } = config();
		await putDraft(name, newPostSource({ title, author, today: localDate() }), null);
		return name;
	}

	/**
	 * source と base は、記事を開いたときに read で受け取ったもの。
	 * 入力中に公開版が新しくなっても、それを元に書いたことにはしない
	 */
	async function save({ name, source, base, meta, body }) {
		const next = applyChanges(source, meta, body);
		if (next === source) return;
		const current = published.files.get(fileOf(name));
		const known = current && (await blobSha(encode(source))) === current;
		await putDraft(name, next, known ? current : base);
	}

	async function addImage({ name, filename, blob }) {
		const place = imagePlace(name, filename);
		let number = 1;
		while (images.has(place(number).path) || published.files.has(place(number).path)) number++;
		const { ref, path } = place(number);
		const bytes = new Uint8Array(await blob.arrayBuffer());
		const image = { path, post: name, bytes, sha: await blobSha(bytes) };
		await store.write([{ store: "images", value: image }]);
		images.set(path, image);
		return ref;
	}

	/** 記事に書かれた画像の中身。見つからなければ null */
	async function image(ref, file) {
		let clean = ref.replace(/[?#].*$/, "");
		try {
			clean = decodeURIComponent(clean);
		} catch {
			// % を含むそのままのファイル名
		}
		const path = resolvePath(clean, file);
		const type = IMAGE_TYPES[path.split(".").pop().toLowerCase()];
		if (!type || !isImagePlace(path)) return null;
		const sha = published.files.get(path);
		const bytes = images.get(path)?.bytes ?? (sha && (await repository.blob(sha)));
		return bytes ? new Blob([bytes], { type }) : null;
	}

	/** 公開で送るファイルと、公開を止めるべき問題 */
	function check(name) {
		const { file, meta, body } = read(name);
		const problems = contentProblems(meta, body);
		const files = [];
		const draft = drafts.get(name);
		if (draft && draft.sha !== published.files.get(file)) files.push(file);
		for (const { path, ref } of imageReferences(file, meta, body)) {
			if (images.has(path)) files.push(path);
			else if (!isImagePlace(path) || !published.files.has(path))
				problems.push(`画像が見つかりません: ${ref}`);
		}
		return {
			meta,
			problems,
			files: [...new Set(files)].map((path) => ({
				path,
				status: published.files.has(path) ? "modified" : "added",
			})),
		};
	}

	async function publish({ name, message, overwrite = false, onProgress = () => {} }) {
		const uploaded = new Map();
		for (let attempt = 0; ; attempt++) {
			onProgress("fetch");
			const tip = await sync();
			const url = postUrl(config().siteUrl, name);
			// 前回の公開で、push のあとに通信が切れていた場合
			if (!drafts.has(name)) return { url };

			const draft = drafts.get(name);
			const current = published.files.get(fileOf(name));
			if (current && current !== draft.base && !overwrite)
				throw new GitHubError("別の場所から公開された新しい版があります。", "conflict");
			const { problems, files } = check(name);
			if (problems.length) throw new PostError(problems.join("\n"));

			onProgress("upload");
			for (const { path } of files) {
				const { bytes, sha } = images.get(path) ?? {
					bytes: encode(draft.source),
					sha: draft.sha,
				};
				if (uploaded.get(path) !== sha) uploaded.set(path, await repository.upload(bytes));
			}

			onProgress("push");
			let made;
			try {
				made = await repository.commit(tip, uploaded, message);
			} catch (e) {
				// 確認から push までの間に main が進んだだけなら、最新の上に作り直す
				if (e.code === "moved" && attempt < 2) continue;
				throw e;
			}

			// push は済んでいるので、ここから先は端末の後片付けだけ
			const next = { tree: made.tree, files: new Map([...published.files, ...uploaded]) };
			const bytes = encode(draft.source);
			const records = [
				{ store: "blobs", value: { sha: draft.sha, bytes } },
				publishedRecord(next),
			];
			await local(async () => {
				const latest = drafts.get(name);
				if (latest && latest.sha !== draft.sha) {
					// 公開している間に書き足された分は、公開した版の続きとして残す
					const value = { ...latest, base: draft.sha };
					await store.write([...records, { store: "drafts", value }]);
					drafts.set(name, value);
				} else await forget([name], records);
				texts.set(draft.sha, draft.source);
				published = next;
			});
			return { url, commit: made.commit };
		}
	}

	return {
		sync: () => online(sync),
		publish: (options) => online(() => publish(options)),
		posts,
		read,
		check,
		image,
		create: (post) => local(() => create(post)),
		save: (post) => local(() => save(post)),
		addImage: (image) => local(() => addImage(image)),
		tidy: () => local(tidy),
		/** 未公開の記事なら削除、公開済みなら公開版に戻す */
		discard: (name) => local(() => forget([name])),
		drafts: () => drafts.size,
		postUrl: (name) => postUrl(config().siteUrl, name),
		isEmpty: () => published.files.size === 0,
	};
}
