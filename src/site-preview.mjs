/**
 * 実際のサイトと同じ表示で確認するために、ブログの Astro を PC 内で動かす。
 * Node.js と pnpm はアプリに入っているものを使う。
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PostError } from "./post-format.mjs";

const PNPM = path
	.join(path.dirname(fileURLToPath(import.meta.url)), "../node_modules/pnpm/bin/pnpm.cjs")
	// 別プロセスで動かすファイルは、まとめたファイル (asar) の外に置いてある
	.replace(/app\.asar(?=[\\/])/, "app.asar.unpacked");
const INSTALL_TIMEOUT = 15 * 60_000;
const START_TIMEOUT = 90_000;

export function createPreview(
	root,
	node = { command: process.execPath, env: {} },
	onStep = () => {},
) {
	const children = new Set();
	let running = null;

	/** Node.js のスクリプトを動かす。onOutput にはそれまでの出力全体を渡す */
	function run(args, { timeout, env, onOutput } = {}) {
		const child = spawn(node.command, args, {
			cwd: root,
			env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", ...node.env, ...env },
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			timeout,
		});
		children.add(child);
		let log = "";
		const onData = (d) => {
			// eslint-disable-next-line no-control-regex
			log = (log + d).replace(/\x1b\[[0-9;]*m/g, "").slice(-8000);
			onOutput?.(log);
		};
		child.stdout.on("data", onData);
		child.stderr.on("data", onData);
		const done = new Promise((resolve, reject) => {
			child.on("error", reject);
			child.on("close", (code) => {
				children.delete(child);
				resolve({ code, log });
			});
		});
		return { child, done };
	}

	/** サイトのライブラリがなければ入れる。自分で入れたものは、構成が変わったら入れ直す */
	async function prepare() {
		const lockFile = await fs.readFile(path.join(root, "pnpm-lock.yaml")).catch(() => null);
		const wanted = lockFile && createHash("sha256").update(lockFile).digest("hex");
		const marker = path.join(root, "node_modules/.blog-studio");
		const installed = await fs.readFile(marker, "utf8").catch(() => null);
		const hasAstro = await fs.stat(path.join(root, "node_modules/astro")).catch(() => null);
		if (hasAstro && (installed === null || installed === wanted)) return;
		if (!wanted) {
			throw new PostError(
				"pnpm-lock.yaml がないため、サイトの表示を準備できません。",
				"preview",
			);
		}

		onStep("install");
		const { code, log } = await run(
			[PNPM, "install", "--frozen-lockfile", "--ignore-scripts"],
			{
				timeout: INSTALL_TIMEOUT,
				env: {
					CI: "true",
					npm_config_manage_package_manager_versions: "false",
					npm_config_package_manager_strict: "false",
				},
			},
		).done;
		if (code !== 0) {
			throw new PostError(
				`サイトの表示を準備できませんでした。\n${log.trim().slice(-600)}`,
				"preview",
			);
		}
		await fs.writeFile(marker, wanted);
	}

	async function start() {
		await prepare();
		onStep("start");
		return new Promise((resolve, reject) => {
			const fail = (log) =>
				reject(
					new PostError(
						`サイトの表示を始められませんでした。\n${log.trim().slice(-600)}`,
						"preview",
					),
				);
			let timer = null;
			const { child, done } = run(
				[path.join(root, "node_modules/astro/bin/astro.mjs"), "dev", "--host", "127.0.0.1"],
				{
					onOutput(log) {
						const m = log.match(/http:\/\/(?:127\.0\.0\.1|localhost):\d+/);
						if (!m) return;
						clearTimeout(timer);
						resolve(m[0]);
					},
				},
			);
			timer = setTimeout(() => child.kill(), START_TIMEOUT);
			void done.then(({ log }) => {
				clearTimeout(timer);
				running = null;
				fail(log);
			}, reject);
		});
	}

	return {
		/** 表示用サーバーの URL。止まっていれば起動する */
		url() {
			running ??= start().catch((e) => {
				running = null;
				throw e;
			});
			return running;
		},
		stop() {
			for (const child of children) child.kill();
		},
	};
}
