/** デスクトップアプリ本体。ウィンドウと、ブログのフォルダーの選択を受け持つ */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { app, BrowserWindow, dialog, ipcMain, Menu, session, shell } from "electron";

import { cloneBlog, inspectFolder, parseRepository } from "./blog-folder.mjs";
import { createServer } from "./server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SETUP_FILE = path.join(here, "setup/index.html");
const isMac = process.platform === "darwin";

if (process.env.BLOG_STUDIO_USER_DATA) {
	app.setPath("userData", process.env.BLOG_STUDIO_USER_DATA);
}
if (process.platform !== "win32") {
	// アイコンから起動すると PATH が最小限になるため、Git や認証ツールのよくある場所を足す
	process.env.PATH = `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin`;
}

/* ---------- 設定 ---------- */
const settingsFile = () => path.join(app.getPath("userData"), "settings.json");
let settings = {};
function loadSettings() {
	try {
		settings = JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
	} catch {
		settings = {};
	}
}
function saveSettings(patch) {
	settings = { ...settings, ...patch };
	fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
	fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, "\t"));
}

/* ---------- ウィンドウ ---------- */
let editor = null; // { window, server, root }
let setup = null;

const windowOptions = (extra) => ({
	show: false,
	backgroundColor: "#e9eef6",
	icon: path.join(here, "public/icon.png"),
	...extra,
	webPreferences: {
		contextIsolation: true,
		nodeIntegration: false,
		sandbox: true,
		spellcheck: false,
		...extra.webPreferences,
	},
});

/** アプリの画面からは他のページへ移動させず、リンクは普段のブラウザーで開く */
function lockDown(window) {
	window.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https?:\/\//.test(url)) void shell.openExternal(url);
		return { action: "deny" };
	});
	window.webContents.on("will-navigate", (e) => e.preventDefault());
	window.webContents.session.setPermissionRequestHandler((_, permission, done) =>
		done(permission === "clipboard-sanitized-write"),
	);
	window.once("ready-to-show", () => window.show());
}

async function openEditor(root) {
	const server = await createServer(root, {
		branch: process.env.BLOG_STUDIO_BRANCH || "main",
		prefs: settings.prefs,
		onPrefs: (prefs) => saveSettings({ prefs }),
		// Electron 自身を Node.js として使うので、PC に Node.js は要らない
		node: { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } },
	});
	await new Promise((resolve, reject) => {
		server.server.once("error", reject);
		server.server.listen(0, "127.0.0.1", resolve);
	});
	const window = new BrowserWindow(
		windowOptions({ width: 1400, height: 900, minWidth: 820, minHeight: 560 }),
	);
	const current = { window, server, root };
	editor = current;
	lockDown(window);
	window.on("closed", () => {
		if (editor === current) editor = null;
		void server.close();
	});
	void server.sync();
	await window.loadURL(`http://127.0.0.1:${server.server.address().port}/`);
}

function openSetup() {
	if (setup) return setup.focus();
	setup = new BrowserWindow(
		windowOptions({
			width: 620,
			height: 640,
			title: "Blog Studio",
			webPreferences: { preload: path.join(here, "setup/preload.cjs") },
		}),
	);
	lockDown(setup);
	setup.on("closed", () => (setup = null));
	void setup.loadFile(SETUP_FILE);
}

/** 選んだブログを開く。編集中のブログがあれば、保存して閉じてから切り替える */
async function useFolder(root) {
	if (editor && !(await closeEditor())) return;
	saveSettings({ root });
	await openEditor(root);
	setup?.close();
}
function closeEditor() {
	const { window } = editor;
	return new Promise((resolve) => {
		// 保存に失敗したときは画面側が閉じるのを止めるので、待ち続けない
		const timer = setTimeout(() => resolve(false), 15_000);
		window.once("closed", () => {
			clearTimeout(timer);
			resolve(true);
		});
		window.close();
	});
}

/* ---------- 初期設定の画面から呼ばれる処理 ---------- */
function handle(channel, task) {
	ipcMain.handle(channel, async (event, ...args) => {
		if (event.sender !== setup?.webContents) throw new Error("not allowed");
		try {
			return { ok: true, value: await task(...args) };
		} catch (e) {
			return { ok: false, error: e.message, detail: e.detail ?? "" };
		}
	});
}
handle("setup:status", async () => ({
	git: await new Promise((resolve) =>
		execFile("git", ["--version"], { windowsHide: true }, (e) => resolve(!e)),
	),
	platform: process.platform,
	documents: app.getPath("documents"),
	canCancel: Boolean(editor),
	missing: settings.root && !editor ? settings.root : "",
}));
handle("setup:choose", async () => {
	const { canceled, filePaths } = await dialog.showOpenDialog(setup, {
		title: "ブログのフォルダーを選ぶ",
		properties: ["openDirectory"],
	});
	if (canceled) return false;
	await useFolder(await inspectFolder(filePaths[0]));
	return true;
});
handle("setup:clone", async (repository) => {
	const target = parseRepository(repository);
	await useFolder(await cloneBlog(target, app.getPath("documents")));
	return true;
});
handle("setup:git-page", () => shell.openExternal("https://git-scm.com/downloads"));

/* ---------- メニュー ---------- */
function buildMenu() {
	return Menu.buildFromTemplate([
		...(isMac ? [{ role: "appMenu" }] : []),
		{
			label: "ブログ",
			submenu: [
				{ label: "別のブログを開く…", click: openSetup },
				{
					label: "ブログのフォルダーを表示",
					click: () => editor && void shell.openPath(editor.root),
				},
				...(isMac ? [] : [{ type: "separator" }, { role: "quit", label: "終了" }]),
			],
		},
		{
			label: "編集",
			submenu: [
				{ role: "undo", label: "元に戻す" },
				{ role: "redo", label: "やり直す" },
				{ type: "separator" },
				{ role: "cut", label: "切り取り" },
				{ role: "copy", label: "コピー" },
				{ role: "paste", label: "貼り付け" },
				{ role: "selectAll", label: "すべて選択" },
			],
		},
		{
			label: "表示",
			submenu: [
				{ role: "zoomIn", label: "拡大" },
				{ role: "zoomOut", label: "縮小" },
				{ role: "resetZoom", label: "元の大きさ" },
				{ role: "togglefullscreen", label: "全画面" },
				{ type: "separator" },
				{ role: "toggleDevTools", label: "開発者ツール" },
			],
		},
	]);
}
// 入力欄の右クリックで、切り取り・コピー・貼り付けを出す
app.on("web-contents-created", (_, contents) => {
	contents.on("context-menu", (_event, { isEditable, selectionText }) => {
		const items = [
			...(isEditable ? [{ role: "cut", label: "切り取り" }] : []),
			...(isEditable || selectionText ? [{ role: "copy", label: "コピー" }] : []),
			...(isEditable ? [{ role: "paste", label: "貼り付け" }] : []),
		];
		if (items.length) Menu.buildFromTemplate(items).popup();
	});
});

/* ---------- 起動 ---------- */
async function start() {
	// 英語のスペルチェックは使わない
	session.defaultSession.setSpellCheckerEnabled(false);
	Menu.setApplicationMenu(buildMenu());
	loadSettings();
	if (!settings.root) return openSetup();
	try {
		await openEditor(await inspectFolder(settings.root));
	} catch {
		// フォルダーが移動・削除されていたら選び直してもらう
		openSetup();
	}
}

if (app.requestSingleInstanceLock()) {
	app.on("second-instance", () => {
		const window = editor?.window ?? setup;
		if (window?.isMinimized()) window.restore();
		window?.focus();
	});
	app.on("window-all-closed", () => app.quit());
	app.whenReady()
		.then(start)
		.catch((e) => {
			dialog.showErrorBox("Blog Studio を起動できませんでした", String(e?.stack ?? e));
			app.exit(1);
		});
} else {
	app.quit();
}
