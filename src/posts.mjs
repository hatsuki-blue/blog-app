/** 記事ファイルの読み書き */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import YAML from "yaml";

export const POSTS_DIR = "src/content/posts";
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|svg)$/;
// Astro 側の YAML パーサーと同じ解釈（日付を日付として扱う）に合わせる
const YAML_OPTIONS = { version: "1.1" };

export class PostError extends Error {
	constructor(message, code = "invalid") {
		super(message);
		this.code = code;
	}
}

const revision = (source) => createHash("sha256").update(source).digest("hex");
const toPosix = (p) => p.split(path.sep).join("/");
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

function parse(source) {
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
			path: clean.startsWith("/")
				? path.posix.join("public", clean)
				: path.posix.join(path.posix.dirname(file), clean),
		});
	}
	return result;
}

/** Windows では、他のアプリが読んでいる瞬間だけ置き換えに失敗することがある */
async function replaceFile(from, to) {
	for (let attempt = 0; ; attempt++) {
		try {
			return await fs.rename(from, to);
		} catch (e) {
			if (attempt >= 5 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) throw e;
			await new Promise((r) => setTimeout(r, 60 * (attempt + 1)));
		}
	}
}

export function createPosts(root) {
	/** posts からの相対パスを検証して、リポジトリ相対パスにする */
	function resolve(name) {
		if (
			typeof name !== "string" ||
			!/\.mdx?$/.test(name) ||
			name.includes("\\") ||
			name.includes("\0")
		) {
			throw new PostError("記事のファイル名が正しくありません。");
		}
		const file = path.posix.normalize(`${POSTS_DIR}/${name}`);
		if (!file.startsWith(`${POSTS_DIR}/`))
			throw new PostError("記事のファイル名が正しくありません。");
		return file;
	}
	const abs = (file) => path.join(root, file);

	async function readSource(file) {
		try {
			return await fs.readFile(abs(file), "utf8");
		} catch (e) {
			if (e.code === "ENOENT")
				throw new PostError("記事ファイルが見つかりません。", "missing");
			throw e;
		}
	}

	async function listFiles() {
		const entries = await fs.readdir(abs(POSTS_DIR), {
			recursive: true,
			withFileTypes: true,
		});
		return entries
			.filter((e) => e.isFile() && /\.mdx?$/.test(e.name))
			.map((e) => toPosix(path.relative(root, path.join(e.parentPath ?? e.path, e.name))));
	}

	async function read(name) {
		const file = resolve(name);
		const source = await readSource(file);
		const { meta, body } = parse(source);
		return { name, file, meta, body, rev: revision(source) };
	}

	async function summaries() {
		return Promise.all(
			(await listFiles()).map(async (file) => {
				const name = file.slice(POSTS_DIR.length + 1);
				try {
					const { meta } = await read(name);
					return { name, file, ...meta };
				} catch (e) {
					return {
						name,
						file,
						title: name,
						published: "",
						tags: [],
						category: "",
						error: e.message,
					};
				}
			}),
		);
	}

	async function create({ title, slug, author, today }) {
		if (!SLUG_PATTERN.test(slug ?? "")) {
			throw new PostError("URL 名は半角の英小文字・数字・ハイフンで入力してください。");
		}
		const name = `${slug}.md`;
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
		const taken = (await listFiles()).some(
			(f) =>
				f
					.slice(POSTS_DIR.length + 1)
					.replace(/(\/index)?\.mdx?$/, "")
					.toLowerCase() === slug,
		);
		if (taken) throw new PostError("同じ URL 名の記事がすでにあります。", "exists");
		await fs.writeFile(
			abs(resolve(name)),
			`---\n${doc.toString({ lineWidth: 0, flowCollectionPadding: false }).trimEnd()}\n---\n\n`,
			{ flag: "wx" },
		);
		return read(name);
	}

	async function save({ name, meta, body, rev }) {
		const file = resolve(name);
		const source = await readSource(file);
		if (rev !== revision(source)) {
			throw new PostError("このファイルは別のアプリで変更されています。", "stale");
		}
		const next = applyChanges(source, meta, body);
		if (next !== source) {
			// 書き込み途中で落ちても記事が壊れないように、別名で書いてから置き換える
			const temp = `${abs(file)}.tmp`;
			await fs.writeFile(temp, next);
			await replaceFile(temp, abs(file));
		}
		return { rev: revision(next) };
	}

	async function addImage({ name, filename, data }) {
		const file = resolve(name);
		await readSource(file);
		const ext = path.extname(filename).toLowerCase();
		if (!IMAGE_EXT.test(ext)) throw new PostError("対応していない画像形式です。");
		const slug = path.posix
			.basename(name)
			.replace(/\.mdx?$/, "")
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, "-");
		const base =
			path
				.basename(filename, path.extname(filename))
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-+|-+$/g, "") || "image";
		const dir = path.posix.join(path.posix.dirname(file), "images", slug);
		await fs.mkdir(abs(dir), { recursive: true });
		for (let i = 1; ; i++) {
			const target = `${dir}/${base}${i > 1 ? `-${i}` : ""}${ext}`;
			try {
				await fs.writeFile(abs(target), data, { flag: "wx" });
				return {
					path: target,
					ref: `./${path.posix.relative(path.posix.dirname(file), target)}`,
				};
			} catch (e) {
				if (e.code !== "EEXIST") throw e;
			}
		}
	}

	/** 公開に必要なファイルと、公開を止めるべき問題 */
	async function collect(name) {
		const { file, meta, body } = await read(name);
		const problems = [];
		if (!meta.title.trim()) problems.push("タイトルが空です。");
		if (!isValidDate(meta.published)) problems.push("公開日が正しくありません。");
		if (meta.updated && !isValidDate(meta.updated)) problems.push("更新日が正しくありません。");
		if (!body.trim()) problems.push("本文が空です。");
		const files = [file];
		for (const image of imageReferences(file, meta, body)) {
			const inside =
				image.path.startsWith("src/content/") ||
				image.path.startsWith("src/assets/") ||
				image.path.startsWith("public/");
			const stat = inside ? await fs.stat(abs(image.path)).catch(() => null) : null;
			if (stat?.isFile()) files.push(image.path);
			else problems.push(`画像が見つかりません: ${image.ref}`);
		}
		return { files: [...new Set(files)], problems, meta };
	}

	/** 未公開の記事を、この記事用の画像フォルダーごと消す */
	async function removeLocal(name) {
		const file = resolve(name);
		await fs.rm(abs(file));
		if (/^[a-z0-9-]+\.mdx?$/.test(name)) {
			await fs.rm(abs(`${POSTS_DIR}/images/${name.replace(/\.mdx?$/, "")}`), {
				recursive: true,
				force: true,
			});
		}
	}

	return {
		resolve,
		listFiles,
		summaries,
		read,
		create,
		save,
		addImage,
		collect,
		removeLocal,
	};
}
