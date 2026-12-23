/** 記事ファイルの読み書き */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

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
} from "./post-format.mjs";

const revision = (source) => createHash("sha256").update(source).digest("hex");
const toPosix = (p) => p.split(path.sep).join("/");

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
		const names = (await listFiles()).map((f) => f.slice(POSTS_DIR.length + 1));
		const name = newPostName(slug, names);
		await fs.writeFile(abs(resolve(name)), newPostSource({ title, author, today }), {
			flag: "wx",
		});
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
		const place = imagePlace(name, filename);
		await fs.mkdir(path.dirname(abs(place(1).path)), { recursive: true });
		for (let i = 1; ; i++) {
			const target = place(i);
			try {
				await fs.writeFile(abs(target.path), data, { flag: "wx" });
				return target;
			} catch (e) {
				if (e.code !== "EEXIST") throw e;
			}
		}
	}

	/** 公開に必要なファイルと、公開を止めるべき問題 */
	async function collect(name) {
		const { file, meta, body } = await read(name);
		const problems = contentProblems(meta, body);
		const files = [file];
		for (const image of imageReferences(file, meta, body)) {
			const stat = isImagePlace(image.path)
				? await fs.stat(abs(image.path)).catch(() => null)
				: null;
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
