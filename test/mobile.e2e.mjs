/**
 * スマホ版を、スマホの画面の大きさにしたブラウザーで操作し、設定から公開までを通しで確かめる。
 * GitHub には接続せず、偽の GitHub が答える。
 * 実行: npm run test:mobile （CHROME_PATH で、使う Chrome を指定できる）
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, devices } from "playwright-core";

import { createFakeGitHub } from "./fake-github.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const shots = path.join(here, "../dist/screenshots-mobile");
fs.mkdirSync(shots, { recursive: true });
const HELLO = "src/content/posts/hello.md";
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVR4nGMwzTwJAAI+AWjY9xkFAAAAAElFTkSuQmCC",
	"base64",
);
const CLEAR_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII=",
	"base64",
);
const SOURCE = `---
title: はじめての記事
published: 2026-01-02
description: あいさつ
tags: [Blogging, 日記]
category: life
---

こんにちは<br>
`;

const server = spawn(process.execPath, [path.join(here, "../mobile/build.mjs"), "--serve"], {
	env: { ...process.env, PORT: "0" },
	stdio: ["ignore", "pipe", "inherit"],
});
const url = await new Promise((resolve, reject) => {
	server.stdout.on("data", (d) => {
		const found = String(d).match(/http:\S+/);
		if (found) resolve(found[0]);
	});
	server.on("exit", () => reject(new Error("表示用のサーバーが起動しません")));
});
const browser = await chromium.launch(
	process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" },
);

async function scenario(device) {
	const step = (text) => console.log(`✓ ${device}: ${text}`);
	const fake = createFakeGitHub({
		files: {
			[HELLO]: SOURCE,
			"src/config.ts": `siteURL: "https://example.com/"\nprofileConfig = { name: "書いた人" }`,
			"other.txt": "original\n",
		},
	});
	const context = await browser.newContext({ ...devices[device], locale: "ja-JP" });
	context.setDefaultTimeout(10_000);
	const isPhone = device.startsWith("iPhone");
	// Safari は WebP での保存に対応せず、頼んでも PNG を返す
	if (isPhone)
		await context.addInitScript(() => {
			const original = HTMLCanvasElement.prototype.toBlob;
			HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
				original.call(this, callback, type === "image/webp" ? "image/png" : type, quality);
			};
		});
	const problems = [];
	await context.route("https://api.github.com/**", async (route) => {
		if (fake.offline) return route.abort("internetdisconnected");
		const request = route.request();
		const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
		if (request.method() === "OPTIONS")
			return route.fulfill({
				status: 204,
				headers: { ...headers, "access-control-allow-methods": "*" },
			});
		const reply = fake.handle(
			request.method(),
			request.url(),
			request.headers().authorization,
			request.postDataJSON(),
		);
		await route.fulfill({ status: reply.status, headers, json: reply.body });
	});
	const watch = (p) => {
		p.on("pageerror", (e) => problems.push(e.message));
		p.on("console", (m) => {
			if (/Content Security Policy|Refused to/.test(m.text())) problems.push(m.text());
		});
		return p;
	};
	const page = watch(await context.newPage());
	const $ = (id) => page.locator(`#${id}`);
	const shot = (name) =>
		page.screenshot({ path: path.join(shots, `${device.replaceAll(" ", "-")}-${name}.png`) });
	const until = async (check, what) => {
		for (let i = 0; !(await check()); i++) {
			assert.ok(i < 100, `時間切れ: ${what}`);
			await page.waitForTimeout(50);
		}
	};
	/** 横にはみ出していないか、押しにくい大きさのボタンがないか */
	const checkLayout = async (where) => {
		const bad = await page.evaluate(() => {
			const list = [];
			if (document.documentElement.scrollWidth > innerWidth) list.push("横にはみ出し");
			for (const el of document.querySelectorAll(
				"button, input, select, textarea, a.button",
			)) {
				const r = el.getBoundingClientRect();
				if (!r.width || el.type === "checkbox") continue;
				const name = el.id || el.textContent.trim();
				if (r.height < 40) list.push(`${name} が低い (${r.height})`);
				if (!el.closest(".toolbar") && (r.left < -1 || r.right > innerWidth + 1))
					list.push(`${name} が画面の外`);
				if (
					/INPUT|SELECT|TEXTAREA/.test(el.tagName) &&
					parseFloat(getComputedStyle(el).fontSize) < 16
				)
					list.push(`${name} の文字が小さい`);
			}
			return list;
		});
		assert.deepEqual(bad, [], where);
	};

	await page.goto(url);
	await $("install").waitFor();
	await checkLayout("ホーム画面に追加");
	await shot("1-install");
	assert.equal(await $("install-ios").isVisible(), isPhone);
	await $("install-skip").tap();
	const link = new URL(await $("token-link").getAttribute("href"));
	assert.equal(link.searchParams.get("contents"), "write");
	await checkLayout("設定");
	await shot("2-connect");
	await $("token").fill("github_pat_wrong");
	await $("token-go").tap();
	await $("token-error").getByText("トークンの期限が切れたか").waitFor();
	fake.writable = false;
	await $("token").fill(fake.token);
	await $("token-go").tap();
	await $("token-error").getByText("書き込む許可がありません").waitFor();
	fake.writable = true;
	await $("token-go").tap();
	await $("posts").getByText("はじめての記事").waitFor();
	assert.equal(fake.count(), 1);
	step("トークンの間違いを説明し、ブログを自動で見つけて一覧を表示する");

	await $("new").tap();
	await $("new-title").fill("スマホの記事");
	await $("new-slug").fill("hello");
	await $("new-dialog").getByText("書き始める").tap();
	await $("new-error").getByText("すでにあります").waitFor();
	await $("new-slug").fill("from-phone");
	assert.match(await $("new-url").textContent(), /posts\/from-phone\//);
	await checkLayout("新しい記事");
	await shot("3-new");
	await $("new-dialog").getByText("書き始める").tap();
	await $("body").tap();
	await page.keyboard.type("一行目");
	await page.keyboard.press("Enter");
	await page.keyboard.type("- 箇条書き");
	await page.keyboard.press("Enter");
	assert.equal((await $("body").inputValue()).trimStart(), "一行目<br>\n- 箇条書き\n");
	await $("auto-br").tap();
	await page.keyboard.type("二行目");
	await page.keyboard.press("Enter");
	await $("auto-br").tap();
	assert.ok((await $("body").inputValue()).endsWith("二行目\n"));
	const [chooser] = await Promise.all([
		page.waitForEvent("filechooser"),
		page.locator('[data-cmd="image"]').tap(),
	]);
	await chooser.setFiles([
		{ name: "image.jpg", mimeType: "image/png", buffer: PNG },
		{ name: "sea.png", mimeType: "image/png", buffer: CLEAR_PNG },
	]);
	await until(
		async () => (await $("body").inputValue()).match(/!\[/g)?.length === 2,
		"写真の追加",
	);
	await $("saved").getByText("スマホに保存済み").waitFor();
	await checkLayout("本文");
	await shot("4-write");

	await $("tab-meta").tap();
	await $("tag-chips").getByText("日記").tap();
	await $("category-chips").getByText("life").tap();
	await $("description").fill("スマホから");
	assert.equal(await $("tags").inputValue(), "日記");
	await checkLayout("記事の設定");
	await shot("5-meta");
	await $("tab-view").tap();
	const preview = page.frameLocator("#preview");
	await preview.locator("img").first().waitFor();
	await until(
		() =>
			preview
				.locator("img")
				.evaluateAll((all) => all.length === 2 && all.every((i) => i.naturalWidth === 1)),
		"プレビューの画像",
	);
	await shot("6-view");
	assert.equal(fake.count(), 1, "公開するまで GitHub は変わらない");
	step("記事を書き、写真を入れ、自動で保存する");

	// 電波がない場所でアプリを開き直す
	await page.evaluate(() => navigator.serviceWorker.ready);
	await page.waitForFunction(() => navigator.serviceWorker.controller);
	fake.offline = true;
	await context.setOffline(true);
	await page.reload();
	await $("notice").getByText("接続できません").waitFor();
	assert.equal(await $("title").inputValue(), "スマホの記事");
	await $("publish").tap();
	await $("publish-go").tap();
	await $("publish-error").getByText("接続できません").waitFor();
	await shot("7-offline");
	await context.setOffline(false);
	fake.offline = false;
	step("電波がなくても開けて、下書きが残る");

	await $("publish-go").tap();
	await $("publish-done").getByText("push しました").waitFor();
	assert.equal(await $("done-link").textContent(), "https://example.com/posts/from-phone/");
	await checkLayout("公開");
	await shot("8-done");
	const post = fake.read("src/content/posts/from-phone.md").toString();
	assert.match(post, /title: スマホの記事\n[\s\S]*tags: \[日記\]\ncategory: life\n/);
	assert.equal(fake.paths.length, 6);
	assert.deepEqual(
		fake.paths.filter((p) => p.includes("/from-phone/")).map((p) => path.extname(p)),
		// 透けている画像は PNG、写真は JPEG
		isPhone ? [".jpg", ".png"] : [".webp", ".webp"],
	);
	assert.equal(fake.count(), 2);
	await $("publish-close").tap();
	assert.ok(await $("publish").isDisabled());
	step("記事と写真だけを 1 回で push する");

	await page.goBack();
	await $("list").waitFor();
	await shot("9-list");
	await $("posts").getByText("はじめての記事").tap();
	await $("body").fill("自分の変更\n");
	// 保存が終わる前にアプリが止められた場合
	await page.evaluate(() => {
		document.getElementById("body").value += "止まる直前の入力\n";
		document.getElementById("body").dispatchEvent(new Event("input"));
		window.dispatchEvent(new Event("pagehide"));
	});
	const kept = await page.evaluate(() => localStorage.getItem("unsaved"));
	await page.waitForFunction(() => !localStorage.getItem("unsaved"));
	await page.evaluate((text) => localStorage.setItem("unsaved", text), kept);
	fake.push({ [HELLO]: SOURCE.replace("こんにちは", "別の場所で更新") });
	await page.reload();
	await until(
		async () => (await $("body").inputValue()).includes("止まる直前の入力"),
		"入力の復元",
	);
	await page.waitForFunction(() => document.getElementById("sync").disabled === false);
	await $("publish").tap();
	await $("publish-go").tap();
	await $("take-remote").waitFor();
	await checkLayout("競合");
	await shot("10-conflict");
	await $("take-remote").tap();
	await $("confirm-dialog").getByText("公開版に戻す").tap();
	await until(
		async () => (await $("body").inputValue()).includes("別の場所で更新"),
		"公開版の読み込み",
	);
	step("止まる直前の入力を戻し、別の場所での更新に気付く");

	// 公開している最中に「戻る」で一覧に戻る
	await $("body").fill("戻っている間に公開\n");
	await $("publish").tap();
	let release;
	const gate = new Promise((resolve) => (release = resolve));
	await context.route("**/git/refs/heads/main", async (route) => {
		await gate;
		await route.fallback();
	});
	await $("publish-go").tap();
	await page.locator('.steps .now[data-step="push"]').waitFor();
	await page.evaluate(() => history.back());
	await $("list").waitFor();
	release();
	await $("notice").getByText("push しました").waitFor();
	assert.match(fake.read(HELLO).toString(), /戻っている間に公開/);
	step("公開中に画面を離れても、最後まで終わって結果を知らせる");

	// キーボードが出て、画面が低くなった状態
	const size = page.viewportSize();
	await $("posts").getByText("スマホの記事").tap();
	await $("body").tap();
	await page.setViewportSize({ width: size.width, height: Math.round(size.height * 0.55) });
	await page.waitForFunction(() => document.body.classList.contains("typing"));
	const bar = await page.locator(".toolbar").boundingBox();
	const text = await $("body").boundingBox();
	assert.ok(Math.abs(bar.y + bar.height - size.height * 0.55) < 2, "書式ボタンが画面の下にある");
	assert.ok(text.height > 180, `書く場所が狭い (${text.height})`);
	await shot("11-keyboard");
	await page.setViewportSize(size);
	await page.waitForFunction(() => !document.body.classList.contains("typing"));
	step("キーボードが出ても、書く場所と書式ボタンが見える");

	// 別のタブで書いた内容を、古い内容で消さない
	const other = watch(await context.newPage());
	await other.goto(page.url());
	await other.locator("#body").fill("別のタブで書いた\n");
	await other.locator("#saved").getByText("スマホに保存済み").waitFor();
	await Promise.all([
		page.waitForEvent("load"),
		page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))),
	]);
	await until(
		async () => (await $("body").inputValue()).includes("別のタブで書いた"),
		"別のタブの内容",
	);
	await other.close();
	step("別のタブで書いた内容を引き継ぐ");

	await page.emulateMedia({ colorScheme: "dark" });
	await shot("12-dark");
	await $("back").tap();
	await $("settings-open").tap();
	await checkLayout("アプリの設定");
	await shot("13-settings");
	await $("wipe").tap();
	await $("confirm-dialog").getByText("1 件あります").waitFor();
	await $("confirm-dialog").getByText("すべて消す", { exact: true }).last().tap();
	await $("install").waitFor();
	const left = await page.evaluate(
		() =>
			new Promise((resolve) => {
				const open = indexedDB.open("blog-studio");
				open.onsuccess = () => {
					const get = open.result.transaction("settings").objectStore("settings").count();
					get.onsuccess = () => resolve(get.result);
				};
			}),
	);
	assert.equal(left, 0);
	step("トークンと下書きを端末から消せる");

	assert.deepEqual(problems, []);
	await context.close();
}

/** 本物の GitHub が、ブラウザーからの読み書きを受け付けるか。間違ったトークンを使い、何も変えない */
async function realGitHub() {
	const context = await browser.newContext(devices["Pixel 7"]);
	const page = await context.newPage();
	await page.goto(url);
	await page.locator("#install-skip").tap();
	await page.locator("#token").fill("github_pat_wrong");
	await page.locator("#token-go").tap();
	await page.locator("#token-error").getByText("トークンの期限が切れたか").waitFor();
	const statuses = await page.evaluate(() =>
		Promise.all(
			["POST", "PATCH"].map(async (method) => {
				const res = await fetch("https://api.github.com/user", {
					method,
					headers: {
						accept: "application/vnd.github+json",
						authorization: "Bearer github_pat_wrong",
						"x-github-api-version": "2022-11-28",
					},
					body: "{}",
				});
				return [res.status, (await res.json()).message.length > 0];
			}),
		),
	);
	// 通信の許可がなければ、応答を読めずに例外になる
	for (const [status, readable] of statuses) assert.ok(status >= 400 && readable);
	console.log("✓ 本物の GitHub に、ブラウザーから直接つながる");
	await context.close();
}

try {
	const results = await Promise.allSettled([
		...["Pixel 7", "iPhone SE"].map(scenario),
		...(process.env.REAL_GITHUB ? [realGitHub()] : []),
	]);
	for (const { reason } of results.filter((r) => r.reason)) console.error(reason);
	if (results.some((r) => r.reason)) process.exitCode = 1;
} finally {
	await browser.close();
	server.kill();
}
