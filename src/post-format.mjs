/** 記事ファイルの形式。PC 版とスマホ版の両方で使う（Node.js の機能は使わない） */
import YAML from "yaml";

export const POSTS_DIR = "src/content/posts";
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|svg)$/;
// Astro 側の YAML パーサーと同じ解釈（日付を日付として扱う）に合わせる
const YAML_OPTIONS = { version: "1.1" };

export class PostError extends Error {
	constructor(message, code = "invalid") {
		super(message);
		this.code = code;
	}
}

const dateString = (v) => {
	if (v instanceof Date) return v.toISOString().slice(0, 10);
	return v == null ? "" : String(v);
};

export function splitFrontMatter(source) {
	const m = source.match(/^---\n([\s\S]*?)\n?---[ \t]*(?:\n|$)([\s\S]*)$/);
	return m ? { yaml: m[1], body: m[2] } : { yaml: "", body: source };
}

function readMeta(data) {
	return {
		title: String(data.title ?? ""),
		published: dateString(data.published),
		updated: dateString(data.updated),
		description: String(data.description ?? ""),
		tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
		category: String(data.category ?? ""),
		image: String(data.image ?? ""),
		pinned: data.pinned === true,
		draft: data.draft === true,
	};
}

export function parse(source) {
	const { yaml, body } = splitFrontMatter(source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"));
	const doc = YAML.parseDocument(yaml, YAML_OPTIONS);
	if (doc.errors.length) {
		throw new PostError(
			`記事の設定（front matter）を読めません: ${doc.errors[0].message}`,
			"yaml",
		);
	}
	return { yaml, body, doc, meta: readMeta(doc.toJS() ?? {}) };
}

export function isValidDate(value) {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
	const d = new Date(`${value}T00:00:00Z`);
	return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
}

/** 変わった項目だけを書き換え、知らない項目・並び順・コメントは残す */
export function applyChanges(source, meta, body) {
	const { yaml, doc, meta: current } = parse(source);
	let changed = false;
	for (const key of Object.keys(current)) {
		if (!(key in meta)) continue;
		const next = meta[key];
		if (JSON.stringify(next) === JSON.stringify(current[key])) continue;
		if (key === "published" || key === "updated") {
			if (next === "" && key === "updated") doc.delete(key);
			else if (!isValidDate(next)) throw new PostError("日付の形式が正しくありません。");
			else doc.set(key, new Date(`${next}T00:00:00Z`));
		} else if (key === "tags") {
			doc.set(key, doc.createNode(next.map(String), { flow: true }));
		} else if (next === "" && key === "image") {
			doc.delete(key);
		} else {
			// 値だけ入れ替えると元の引用符が残るので、ノードごと作り直す
			doc.set(key, doc.createNode(next));
		}
		changed = true;
	}
	const head = changed
		? doc.toString({ lineWidth: 0, flowCollectionPadding: false }).trimEnd()
		: yaml;
	return `---\n${head}\n---\n${body.replace(/\r\n/g, "\n")}`;
}

/** 記事に書かれた画像パスを、リポジトリの先頭からのパスにする */
export function resolvePath(ref, file) {
	const parts = ref.startsWith("/") ? ["public"] : file.split("/").slice(0, -1);
	for (const part of ref.split("/")) {
		if (part === "..") {
			// リポジトリの外は指せない
			if (!parts.length) return "";
			parts.pop();
		} else if (part && part !== ".") parts.push(part);
	}
	return parts.join("/");
}

/** 画像を置いてよい場所か */
export const isImagePlace = (path) => /^(src\/content|src\/assets|public)\/./.test(path);

/** 本文とカバーが参照しているリポジトリ内の画像 */
export function imageReferences(file, meta, body) {
	const text = body.replace(/^(```|~~~)[\s\S]*?^\1/gm, "").replace(/`[^`\n]*`/g, "");
	const refs = new Set();
	if (meta.image) refs.add(meta.image);
	for (const m of text.matchAll(/!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))/g))
		refs.add(m[1] ?? m[2]);
	for (const m of text.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi)) refs.add(m[1]);
	const result = [];
	for (const ref of refs) {
		if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(ref)) continue;
		let clean = ref.replace(/[?#].*$/, "");
		try {
			clean = decodeURIComponent(clean);
		} catch {
			// % を含むそのままのファイル名
		}
		result.push({
			ref,
			path: resolvePath(clean, file),
		});
	}
	return result;
}

/** 新しい記事ファイルの中身 */
export function newPostSource({ title, author, today }) {
	const doc = new YAML.Document(
		{
			title: String(title ?? "").trim(),
			published: new Date(`${today}T00:00:00Z`),
			pinned: false,
			description: "",
			tags: [],
			category: "",
			author,
			draft: false,
		},
		YAML_OPTIONS,
	);
	doc.set("tags", doc.createNode([], { flow: true }));
	return `---\n${doc.toString({ lineWidth: 0, flowCollectionPadding: false }).trimEnd()}\n---\n\n`;
}

/** 新しい記事の URL 名を確かめて、ファイル名を返す。names は今ある記事のファイル名 */
export function newPostName(slug, names) {
	if (!SLUG_PATTERN.test(slug ?? "")) {
		throw new PostError("URL 名は半角の英小文字・数字・ハイフンで入力してください。");
	}
	if (names.some((name) => urlName(name) === slug)) {
		throw new PostError("同じ URL 名の記事がすでにあります。", "exists");
	}
	return `${slug}.md`;
}

/** 公開後の URL に使われる名前 */
export const urlName = (name) => name.replace(/(\/index)?\.mdx?$/, "").toLowerCase();
export const postUrl = (siteUrl, name) => `${siteUrl}posts/${encodeURI(urlName(name))}/`;

/** 記事に追加する画像の置き場所。同じ名前があるときは number を増やして避ける */
export function imagePlace(name, filename) {
	const [, stem, ext] = filename.match(/^(.*?)(\.[^.]*)?$/);
	if (!IMAGE_EXT.test((ext ?? "").toLowerCase()))
		throw new PostError("対応していない画像形式です。");
	const file = `${POSTS_DIR}/${name}`;
	const slug = name
		.split("/")
		.pop()
		.replace(/\.mdx?$/, "")
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-");
	const base =
		stem
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "") || "image";
	return (number) => {
		const ref = `./images/${slug}/${base}${number > 1 ? `-${number}` : ""}${ext.toLowerCase()}`;
		return { ref, path: resolvePath(ref, file) };
	};
}

/** 公開を止めるべき、記事の内容の問題 */
export function contentProblems(meta, body) {
	const problems = [];
	if (!meta.title.trim()) problems.push("タイトルが空です。");
	if (!isValidDate(meta.published)) problems.push("公開日が正しくありません。");
	if (meta.updated && !isValidDate(meta.updated)) problems.push("更新日が正しくありません。");
	if (!body.trim()) problems.push("本文が空です。");
	return problems;
}

/** src/config.ts から、サイトの URL と書いた人の名前を読む */
export function readConfig(config) {
	return {
		siteUrl: config.match(/siteURL:\s*["'`]([^"'`]+)/)?.[1] ?? "",
		author: config.match(/profileConfig[\s\S]*?\bname:\s*["'`]([^"'`]+)/)?.[1] ?? "",
	};
}
