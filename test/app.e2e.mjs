/**
 * アプリを実際に起動して、初期設定から公開までを通しで確かめる。
 * 実行: npm run test:app （APP_PATH を渡すと、パッケージ済みのアプリを使う）
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { _electron } from "playwright-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const shots = path.join(here, "../dist/screenshots");
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "blog studio ")));
fs.mkdirSync(shots, { recursive: true });

// 使う人の設定に左右されず、名前が未設定の PC から始める
const globalConfig = path.join(base, "gitconfig");
fs.writeFileSync(globalConfig, "");
const env = {
	...process.env,
	GIT_CONFIG_GLOBAL: globalConfig,
	BLOG_STUDIO_USER_DATA: path.join(base, "user data"),
};
const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
const step = (text) => console.log(`✓ ${text}`);

const seed = path.join(base, "seed");
const remote = path.join(base, "my-blog.git");
fs.cpSync(path.join(here, "fixture"), seed, {
	recursive: true,
	filter: (f) => !f.includes("node_modules"),
});
fs.renameSync(path.join(seed, "gitignore"), path.join(seed, ".gitignore"));
git(base, "init", "-q", "-b", "main", seed);
git(seed, "add", ".");
git(seed, "-c", "user.name=Seed", "-c", "user.email=seed@example.com", "commit", "-qm", "init");
git(base, "clone", "-q", "--bare", seed, remote);

async function launch() {
	const args = process.platform === "linux" ? ["--no-sandbox"] : [];
	const app = await _electron.launch({
		...(process.env.APP_PATH
			? { executablePath: process.env.APP_PATH, args }
			: { args: [...args, path.join(here, "..")] }),
		env,
		timeout: 60_000,
	});
	app.process().stderr.on("data", (d) => /Error/.test(d) && console.log(String(d).trim()));
	const window = await app.firstWindow();
	window.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
	return { app, window };
}
/** 画面の記録。仮想ディスプレイでは描画の準備が遅れることがあるので、少し待って撮り直す */
async function shot(name) {
	for (let attempt = 0; ; attempt++) {
		try {
			return await window.screenshot({ path: path.join(shots, name) });
		} catch (e) {
			if (attempt === 5) throw e;
			await new Promise((r) => setTimeout(r, 500));
		}
	}
}
const exited = (app) =>
	new Promise((resolve, reject) => {
		const child = app.process();
		if (child.exitCode !== null) return resolve();
		child.once("exit", resolve);
		setTimeout(() => reject(new Error("アプリが終了しません")), 20_000).unref();
	});

/* ---------- 初回の起動 ---------- */
let { app, window } = await launch();
await app.evaluate(({ app: a }, dir) => a.setPath("documents", dir), path.join(base, "Documents"));
await window.waitForSelector("#choices:not([hidden])");
await shot("1-setup.png");
await window.fill("#repository", "not a repository");
await window.click("#clone button");
await window.waitForSelector("#error:not([hidden])");
step("リポジトリの指定が違うと、理由を表示する");

await window.reload();
await window.waitForSelector("#choices:not([hidden])");
await app.evaluate(({ app: a }, dir) => a.setPath("documents", dir), path.join(base, "Documents"));
await window.fill("#repository", pathToFileURL(remote).href);
const [editor] = await Promise.all([app.waitForEvent("window"), window.click("#clone button")]);
window = editor;
window.on("pageerror", (e) => console.log("PAGE ERROR", e.message));
await window.waitForSelector("#posts button");
const root = path.join(base, "Documents/my-blog");
assert.equal(await window.locator("#posts button").count(), 1);
step("GitHub から取得して、記事の一覧を表示する");

/* ---------- 執筆 ---------- */
await window.click("#new");
await window.fill("#new-title", "アプリからの記事: #1");
await window.fill("#new-slug", "from-app");
await window.click("#new-dialog .primary");
await window.waitForSelector("#new-dialog", { state: "hidden" });
await window.check("#auto-br");
await window.click("#body");
await window.keyboard.type("一行目");
await window.keyboard.press("Enter");
await window.keyboard.type("二行目");
await window.evaluate(async () => {
	const canvas = Object.assign(document.createElement("canvas"), { width: 2400, height: 1200 });
	const g = canvas.getContext("2d");
	g.fillStyle = "#6699cc";
	g.fillRect(0, 0, 2400, 1200);
	const blob = await new Promise((r) => canvas.toBlob(r, "image/png"));
	const data = new DataTransfer();
	data.items.add(new File([blob], "photo.png", { type: "image/png" }));
	document
		.getElementById("body")
		.dispatchEvent(
			new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
		);
});
await window.waitForFunction(() => document.getElementById("body").value.includes("photo.webp"));
await window.waitForFunction(
	() => document.getElementById("saved").textContent === "このPCに保存済み",
);
await window.waitForFunction(
	() => document.getElementById("preview").contentDocument.images[0]?.naturalWidth === 2000,
);
const post = path.join(root, "src/content/posts/from-app.md");
assert.match(
	fs.readFileSync(post, "utf8"),
	/一行目<br>\n二行目\n\n!\[photo\]\(\.\/images\/from-app\/photo\.webp\)/,
);
await shot("2-editor.png");
step("記事を書き、画像を貼り付け、自動で保存する");

/* ---------- 公開 ---------- */
fs.appendFileSync(path.join(root, "package.json"), "\n");
await window.click("#publish");
await window.waitForSelector("#identity:not([hidden])");
await window.fill("#git-name", "Tester");
await window.fill("#git-email", "tester@example.com");
await shot("3-publish.png");
await window.click("#publish-go");
await window.waitForSelector("#publish-done:not([hidden])", { timeout: 30_000 });
assert.equal(await window.textContent("#done-link"), "https://blog.example/posts/from-app/");
assert.deepEqual(git(remote, "show", "--name-only", "--format=%an %s", "main").split(/\n+/), [
	"Tester 記事を追加: アプリからの記事: #1",
	"src/content/posts/from-app.md",
	"src/content/posts/images/from-app/photo.webp",
]);
assert.equal(git(root, "status", "--porcelain"), "M package.json");
await window.click("#publish-close");
step("記事と画像だけを push し、編集中の別ファイルは送らない");

/* ---------- 実際のサイトで確認 ---------- */
await app.evaluate(({ shell }) => {
	shell.openExternal = async (url) => void (globalThis.openedUrl = url);
});
git(root, "checkout", "--", "package.json");
await window.click("#site-preview");
let url;
for (let i = 0; i < 240 && !url; i++) {
	await new Promise((r) => setTimeout(r, 500));
	url = await app.evaluate(() => globalThis.openedUrl);
	const notice = await window.textContent("#notice");
	if (notice) throw new Error(notice);
}
assert.match(url ?? "", /^http:\/\/127\.0\.0\.1:\d+\/posts\/from-app\/$/);
const html = await (await fetch(url)).text();
assert.match(html, /アプリからの記事: #1/);
assert.match(html, /一行目<br>/);
step("Node.js を使わずに、実際のサイトの表示を開く");

/* ---------- 終了と再起動 ---------- */
await window.focus("#body");
await window.keyboard.press("ControlOrMeta+End");
await window.keyboard.type("閉じる直前の文");
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
await exited(app);
assert.match(fs.readFileSync(post, "utf8"), /閉じる直前の文/);
step("閉じる直前の入力も保存してから終了する");
await new Promise((r) => setTimeout(r, 1500));
await assert.rejects(fetch(url));
step("表示用のサーバーを残さない");

({ app, window } = await launch());
await window.waitForSelector("#posts button");
await window.waitForFunction(() => document.getElementById("auto-br").checked);
assert.equal(await window.locator("#posts button").count(), 2);
assert.equal(await window.locator("#posts .badge").first().textContent(), "公開済み・変更あり");
await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
await exited(app);
step("次の起動では、前回のブログと設定のまま始まる");

fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
process.exit(0);
