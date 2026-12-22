/**
 * Git 操作。
 *
 * 公開は「origin の最新の main + 選んだファイルだけ」のコミットを一時 index で組み立てて push する。
 * 手元のブランチ・他の編集中ファイル・未 push のコミットは一切巻き込まない。force push もしない。
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export class GitError extends Error {
	constructor(message, code, detail = "") {
		super(message);
		this.code = code;
		this.detail = detail;
	}
}

const NETWORK_TIMEOUT = 120_000;

export function createGit(root, { branch = "main", remote = "origin" } = {}) {
	const trackingRef = `refs/remotes/${remote}/${branch}`;

	function run(args, { input, env, timeout = 30_000, allowFail = false } = {}) {
		return new Promise((resolve, reject) => {
			const child = spawn("git", args, {
				cwd: root,
				env: {
					...process.env,
					GIT_TERMINAL_PROMPT: "0",
					LC_ALL: "C",
					...env,
				},
				windowsHide: true,
				timeout,
			});
			const out = [];
			let err = "";
			child.stdout.on("data", (d) => out.push(d));
			child.stderr.on("data", (d) => (err += d));
			child.on("error", (e) =>
				reject(
					e.code === "ENOENT"
						? new GitError(
								"Git が見つかりません。Git をインストールしてください。",
								"no-git",
							)
						: e,
				),
			);
			child.on("close", (code, signal) => {
				const stdout = Buffer.concat(out).toString("utf8");
				if (code === 0 || (allowFail && !signal)) {
					resolve({ code, stdout, stderr: err });
				} else if (signal) {
					reject(new GitError("Git の処理が時間切れになりました。", "timeout", err));
				} else {
					reject(new GitError(err.trim() || `git ${args[0]} に失敗しました`, "git", err));
				}
			});
			child.stdin.on("error", () => {});
			child.stdin.end(input ?? "");
		});
	}
	const text = async (args, opts) => (await run(args, opts)).stdout.trim();
	const optional = async (args) => {
		const r = await run(args, { allowFail: true });
		return r.code === 0 ? r.stdout.trim() : "";
	};

	const blobAt = (rev, file) => optional(["rev-parse", "--verify", "--quiet", `${rev}:${file}`]);
	const hashFile = (file, write = false) =>
		text(["hash-object", ...(write ? ["-w"] : []), "--path", file, "--", file]);

	/* 最後に公開・取り込みした版の記録。main 以外のブランチで作業していても衝突を正しく判定するため */
	const seenFile = async () =>
		path.resolve(root, await text(["rev-parse", "--git-path", "blog-studio.json"]));
	async function readSeen() {
		try {
			return JSON.parse(await fs.readFile(await seenFile(), "utf8"));
		} catch {
			return {};
		}
	}
	async function markSeen(entries) {
		await fs.writeFile(
			await seenFile(),
			JSON.stringify({ ...(await readSeen()), ...entries }, null, "\t"),
		);
	}

	async function fetchRemote() {
		try {
			await run(["fetch", "--quiet", remote, `+refs/heads/${branch}:${trackingRef}`], {
				timeout: NETWORK_TIMEOUT,
			});
		} catch (e) {
			if (e.code === "no-git") throw e;
			throw explainNetwork(e);
		}
	}

	/** 手元が main のときだけ、安全に進められる範囲で最新にする */
	async function fastForward(target, paths = []) {
		if ((await optional(["symbolic-ref", "--short", "HEAD"])) !== branch) return "other-branch";
		const r = await run(["merge-base", "--is-ancestor", "HEAD", target], {
			allowFail: true,
		});
		if (r.code !== 0) return "diverged";
		// 公開したファイルは内容が同じなので、index を揃えておけば ff できる
		if (paths.length) await run(["add", "--", ...paths]);
		const merged = await run(["merge", "--ff-only", "--quiet", target], {
			allowFail: true,
		});
		if (merged.code === 0) return "synced";
		if (paths.length)
			await run(["reset", "--quiet", "--", ...paths], {
				allowFail: true,
			});
		return "blocked";
	}

	/** 取得済みの main まで、手元の main を進める */
	async function updateLocal() {
		// すでに公開版と同じ内容になっているファイルは、未コミットでも妨げにならない
		const incoming = (
			await optional(["diff", "--name-only", "-z", "--no-renames", "HEAD", trackingRef])
		)
			.split("\0")
			.filter(Boolean);
		const same = [];
		for (const file of incoming) {
			const stat = await fs.lstat(path.join(root, file)).catch(() => null);
			if (stat?.isFile() && (await hashFile(file)) === (await blobAt(trackingRef, file)))
				same.push(file);
		}
		return fastForward(trackingRef, same);
	}

	/** 公開済みツリーのファイル一覧 (path -> blob) */
	async function listRemote(dir) {
		return parseTree(await optional(["ls-tree", "-r", "-z", trackingRef, "--", dir]));
	}
	async function listHead(dir) {
		return parseTree(await optional(["ls-tree", "-r", "-z", "HEAD", "--", dir]));
	}
	async function hashFiles(files) {
		if (!files.length) return new Map();
		const out = await text(["hash-object", "--stdin-paths"], {
			input: files.join("\n") + "\n",
		});
		const hashes = out.split("\n");
		return new Map(files.map((f, i) => [f, hashes[i]]));
	}

	/** files のうち、公開済みの内容と違うもの */
	async function changes(files) {
		const result = [];
		for (const file of files) {
			const [local, published] = await Promise.all([
				hashFile(file),
				blobAt(trackingRef, file),
			]);
			if (local !== published)
				result.push({
					path: file,
					status: published ? "modified" : "added",
				});
		}
		return result;
	}

	/** 自分が編集を始めた後に、別の場所から公開された変更がないか調べる */
	async function findConflicts(files) {
		const seen = await readSeen();
		const conflicts = [];
		for (const file of files) {
			const published = await blobAt(trackingRef, file);
			if (!published) continue;
			const known = [await hashFile(file), await blobAt("HEAD", file), seen[file]];
			if (!known.includes(published)) conflicts.push(file);
		}
		return conflicts;
	}

	/** このブログのフォルダーだけに設定する */
	async function setIdentity({ name, email }) {
		const values = {
			"user.name": String(name ?? "").trim(),
			"user.email": String(email ?? "").trim(),
		};
		if (!values["user.name"] || !/^[^\s@]+@[^\s@]+$/.test(values["user.email"])) {
			throw new GitError("名前とメールアドレスを正しく入力してください。", "identity");
		}
		for (const [key, value] of Object.entries(values))
			await run(["config", "--local", key, value]);
	}

	async function identity() {
		return {
			name: await optional(["config", "user.name"]),
			email: await optional(["config", "user.email"]),
		};
	}

	async function publish({ files, message, overwrite = false, onProgress = () => {} }) {
		const who = await identity();
		if (!who.name || !who.email) {
			throw new GitError("Git の名前とメールアドレスが未設定です。", "identity");
		}
		for (let attempt = 0; ; attempt++) {
			onProgress("fetch");
			await fetchRemote();
			if (!overwrite) {
				const conflicts = await findConflicts(files);
				if (conflicts.length) {
					throw new GitError(
						"別の場所から公開された新しい版があります。",
						"conflict",
						conflicts.join("\n"),
					);
				}
			}

			onProgress("commit");
			const tip = await text(["rev-parse", "--verify", trackingRef]);
			const { commit, blobs } = await buildCommit(tip, files, message);
			if (!commit) throw new GitError("公開済みの内容から変更がありません。", "unchanged");

			onProgress("push");
			const pushed = await run(
				["push", "--porcelain", remote, `${commit}:refs/heads/${branch}`],
				{
					timeout: NETWORK_TIMEOUT,
					allowFail: true,
				},
			);
			if (pushed.code !== 0) {
				const detail = `${pushed.stdout}\n${pushed.stderr}`;
				// 取得から push までの間に main が進んだだけなら、最新の上に作り直す
				if (
					/non-fast-forward|fetch first|cannot lock ref|incorrect old value/.test(
						detail,
					) &&
					attempt < 2
				) {
					continue;
				}
				throw explainNetwork(new GitError(detail.trim(), "git", detail));
			}

			await run(["update-ref", trackingRef, commit]);
			await markSeen(blobs);
			// push は済んでいるので、手元の同期に失敗しても公開の失敗にはしない
			const local = await fastForward(commit, files).catch(() => "blocked");
			return { commit, local };
		}
	}

	async function buildCommit(tip, files, message) {
		const indexFile = path.resolve(
			root,
			await text(["rev-parse", "--git-path", `blog-studio-${randomUUID()}.index`]),
		);
		const env = { GIT_INDEX_FILE: indexFile };
		try {
			await run(["read-tree", tip], { env });
			const blobs = {};
			for (const file of files) {
				blobs[file] = await hashFile(file, true);
				await run(
					["update-index", "--add", "--cacheinfo", `100644,${blobs[file]},${file}`],
					{ env },
				);
			}
			const tree = await text(["write-tree"], { env });
			if (tree === (await text(["rev-parse", `${tip}^{tree}`])))
				return { commit: null, blobs };
			const commit = await text(["commit-tree", tree, "-p", tip, "-F", "-"], {
				input: message,
			});
			return { commit, blobs };
		} finally {
			await fs.rm(indexFile, { force: true });
			await fs.rm(`${indexFile}.lock`, { force: true });
		}
	}

	/** 公開済みの版をそのまま取り出す。未公開なら null */
	async function restorePublished(file) {
		const blob = await blobAt(trackingRef, file);
		if (!blob) return false;
		const content = await new Promise((resolve, reject) => {
			const child = spawn("git", ["cat-file", "blob", blob], {
				cwd: root,
				windowsHide: true,
			});
			const out = [];
			child.stdout.on("data", (d) => out.push(d));
			child.on("error", reject);
			child.on("close", (c) =>
				c === 0
					? resolve(Buffer.concat(out))
					: reject(new GitError("公開版を取得できませんでした。", "git")),
			);
		});
		await fs.writeFile(path.join(root, file), content);
		await markSeen({ [file]: blob });
		return true;
	}

	async function info() {
		const url = await optional(["remote", "get-url", remote]);
		// 認証情報つき URL を画面に出さない
		const repo = url.replace(/\.git$/, "").match(/([^/:]+\/[^/:]+)$/)?.[1] ?? "";
		return {
			repo,
			branch,
			current: await optional(["symbolic-ref", "--short", "HEAD"]),
			...(await identity()),
		};
	}

	return {
		info,
		updateLocal,
		listRemote,
		listHead,
		hashFiles,
		changes,
		findConflicts,
		publish,
		restorePublished,
		fetchRemote,
		setIdentity,
	};
}

function parseTree(out) {
	const map = new Map();
	for (const entry of out.split("\0")) {
		const m = entry.match(/^\d+ blob ([0-9a-f]+)\t([\s\S]+)$/);
		if (m) map.set(m[2], m[1]);
	}
	return map;
}

export function explainNetwork(e) {
	const detail = (e.detail || e.message || "").replace(/(https?:\/\/)[^@\s/]+@/g, "$1");
	if (e.code === "timeout") {
		return new GitError("GitHub との通信が時間切れになりました。", "timeout", detail);
	}
	if (/Repository not found|repository '[^']*' not found/i.test(detail)) {
		// 非公開リポジトリは、ログインしていないと「見つからない」と返される
		return new GitError(
			"リポジトリが見つかりません。名前が正しいか、このPCで GitHub にログインしているか確認してください。",
			"not-found",
			detail,
		);
	}
	// 数字だけで判定すると、コミットの識別番号に含まれる 403 と区別できない
	if (
		/Authentication failed|could not read (Username|Password)|Permission denied|returned error: 40[13]|Invalid username/i.test(
			detail,
		)
	) {
		return new GitError(
			"GitHub の認証に失敗しました。このPCで GitHub にログインしてから、もう一度試してください。",
			"auth",
			detail,
		);
	}
	if (
		/Could not resolve host|unable to access|Connection (refused|timed out)|Network is unreachable/i.test(
			detail,
		)
	) {
		return new GitError(
			"GitHub に接続できません。ネットワークを確認してください。",
			"network",
			detail,
		);
	}
	if (/protected branch|GH006|GH013|pre-receive hook declined/i.test(detail)) {
		return new GitError(
			"GitHub 側の設定（ブランチ保護など）で push が拒否されました。",
			"protected",
			detail,
		);
	}
	return new GitError("GitHub への反映に失敗しました。", "git", detail);
}
