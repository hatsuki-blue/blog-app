/** ブログのフォルダーの確認と、GitHub からの取得 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { explainNetwork, GitError } from "./git.mjs";
import { POSTS_DIR } from "./post-format.mjs";

const CLONE_TIMEOUT = 15 * 60_000;

function git(args, cwd, timeout = 30_000) {
	return new Promise((resolve, reject) => {
		const child = spawn("git", args, {
			cwd,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
			windowsHide: true,
			timeout,
		});
		let out = "";
		let err = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (err += d));
		child.on("error", () =>
			reject(
				new GitError("Git が見つかりません。Git をインストールしてください。", "no-git"),
			),
		);
		child.on("close", (code, signal) => {
			if (code === 0) resolve(out.trim());
			else reject(new GitError(err.trim(), signal ? "timeout" : "git", err.trim()));
		});
		child.stdin.on("error", () => {});
		child.stdin.end();
	});
}

/** 選ばれたフォルダーが使えるブログか調べ、リポジトリの一番上のパスを返す */
export async function inspectFolder(folder) {
	const root = await git(["rev-parse", "--show-toplevel"], folder).catch((e) => {
		if (e.code === "no-git") throw e;
		throw new Error(
			"このフォルダーは Git で管理されていません。GitHub から取得したブログのフォルダーを選んでください。",
		);
	});
	const posts = await fs.stat(path.join(root, POSTS_DIR)).catch(() => null);
	if (!posts?.isDirectory()) {
		throw new Error(
			`記事のフォルダー（${POSTS_DIR}）が見つかりません。ブログのフォルダーを選んでください。`,
		);
	}
	await git(["remote", "get-url", "origin"], root).catch(() => {
		throw new Error("push 先（origin）が設定されていないフォルダーです。");
	});
	return path.resolve(root);
}

/** 「ユーザー名/リポジトリ名」か Git の URL を、取得元とフォルダー名にする */
export function parseRepository(input) {
	const text = String(input ?? "").trim();
	const short = text.match(/^([\w.-]+)\/([\w.-]+)$/);
	const url = short
		? `https://github.com/${short[1]}/${short[2].replace(/\.git$/, "")}.git`
		: text;
	if (!/^(https:\/\/|ssh:\/\/|file:\/\/|git@[\w.-]+:)\S+$/.test(url)) {
		throw new Error(
			"「ユーザー名/リポジトリ名」か、GitHub のリポジトリの URL を入力してください。",
		);
	}
	const name = url
		.replace(/\/+$/, "")
		.replace(/\.git$/, "")
		.match(/[^/:\\]+$/)?.[0];
	if (!name || /^\.+$/.test(name)) throw new Error("リポジトリの名前を読み取れません。");
	return { url, name };
}

export async function cloneBlog({ url, name }, parent) {
	const target = path.join(parent, name);
	if (await fs.stat(target).catch(() => null)) {
		throw new Error(`「${target}」はすでにあります。「フォルダーを選ぶ」から開いてください。`);
	}
	await fs.mkdir(parent, { recursive: true });
	try {
		await git(["clone", "--quiet", "--", url, target], parent, CLONE_TIMEOUT);
	} catch (e) {
		if (e.code === "no-git") throw e;
		throw explainNetwork(e);
	}
	return inspectFolder(target);
}
