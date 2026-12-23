/** スマホ版の、GitHub との通信と下書きの管理。偽の GitHub を相手に確かめる */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { createBlog } from "../mobile/blog.js";
import { blobSha, createGitHub, explain, fromBase64, toBase64 } from "../mobile/github.js";
import { createFakeGitHub } from "./fake-github.mjs";

const HELLO = "src/content/posts/hello.md";
const SOURCE = `---
title: こんにちは
published: 2026-01-02
# メモ
tags: [Blogging]
category: life
author: Me
---

本文<br>
`;
const FILES = {
	[HELLO]: SOURCE,
	"src/config.ts": `export const siteConfig = { siteURL: "https://example.com/" };\nexport const profileConfig = { name: "書いた人" };\n`,
	"other.txt": "original\n",
};
const KEYS = { drafts: "name", images: "path", blobs: "sha" };

/** IndexedDB の代わり */
function memoryStore() {
	const data = { settings: new Map(), drafts: new Map(), images: new Map(), blobs: new Map() };
	return {
		data,
		failing: false,
		get: async (store, key) => structuredClone(data[store].get(key)),
		all: async (store) => structuredClone([...data[store].values()]),
		async write(changes) {
			if (this.failing) throw new Error("保存できない");
			for (const { store, key, value } of structuredClone(changes))
				if (value === undefined) data[store].delete(key);
				else data[store].set(KEYS[store] ? value[KEYS[store]] : key, value);
		},
	};
}
async function setup(files = FILES) {
	const fake = createFakeGitHub({ files });
	const store = memoryStore();
	const open = () => {
		const github = createGitHub({ token: fake.token, fetch: fake.fetch });
		return createBlog({ store, repository: github.repository("me/my-blog", "main") });
	};
	const blog = await open();
	await blog.sync();
	/** 画面と同じように、開いて書き換えて保存する */
	const edit = async (name, change, target = blog) => {
		const post = target.read(name);
		await target.save({ ...post, ...change, meta: { ...post.meta, ...change.meta } });
	};
	return { fake, store, blog, open, edit };
}
const statusOf = (blog, name) => blog.posts().find((p) => p.name === name)?.status;
const png = (text) => new Blob([Buffer.from(text)], { type: "image/png" });

test("内容の番号が Git と同じになり、大きなデータも正しく送れる", async () => {
	for (const text of ["", "本文<br>\n"]) {
		const expected = execFileSync("git", ["hash-object", "--stdin"], { input: text });
		assert.equal(await blobSha(Buffer.from(text)), expected.toString().trim());
	}
	const big = new Uint8Array(300_000).map((_, i) => i % 251);
	assert.deepEqual(fromBase64(toBase64(big)), big);
});

test("変えた行だけを書き換え、記事と使っている画像だけを 1 つのコミットで送る", async () => {
	const { fake, blog, store, edit } = await setup();
	assert.equal(statusOf(blog, "hello.md"), "published");
	const ref = await blog.addImage({ name: "hello.md", filename: "My Photo.png", blob: png("1") });
	await blog.addImage({ name: "hello.md", filename: "使わない.png", blob: png("2") });
	assert.equal(ref, "./images/hello/my-photo.png");
	await edit("hello.md", { meta: { title: "変えた" }, body: `\n本文<br>\n![](${ref})\n` });
	assert.equal(statusOf(blog, "hello.md"), "modified");
	assert.equal(fake.count(), 1, "公開するまで GitHub には何も送らない");

	const { url } = await blog.publish({ name: "hello.md", message: "更新" });
	assert.equal(url, "https://example.com/posts/hello/");
	assert.equal(fake.commit.message, "更新");
	assert.equal(fake.count(), 2);
	assert.equal(
		fake.read(HELLO).toString(),
		SOURCE.replace("こんにちは", "変えた").replace("本文<br>\n", `本文<br>\n![](${ref})\n`),
	);
	assert.deepEqual(fake.paths, [
		"other.txt",
		"src/config.ts",
		HELLO,
		"src/content/posts/images/hello/my-photo.png",
	]);
	assert.equal(fake.read("other.txt").toString(), "original\n");
	assert.equal(statusOf(blog, "hello.md"), "published");
	assert.equal(store.data.drafts.size + store.data.images.size, 0, "下書きが残らない");
});

test("新しい記事を作れて、同じ URL 名や使えない文字は断る", async () => {
	const { fake, blog, edit } = await setup();
	const name = await blog.create({ title: "新: 記事", slug: "new-post" });
	assert.equal(statusOf(blog, name), "new");
	assert.match(blog.read(name).source, /^author: 書いた人$/m);
	await assert.rejects(blog.create({ title: "x", slug: "new-post" }), { code: "exists" });
	await assert.rejects(blog.create({ title: "x", slug: "hello" }), { code: "exists" });
	await assert.rejects(blog.create({ title: "x", slug: "あ" }), /半角/);
	assert.deepEqual(blog.check(name).problems, ["本文が空です。"]);
	await assert.rejects(blog.publish({ name, message: "x" }), /本文が空/);
	await edit(name, { body: "![](./images/new-post/no.png)" });
	assert.deepEqual(blog.check(name).problems, ["画像が見つかりません: ./images/new-post/no.png"]);
	await edit(name, { body: "本文\n" });
	await blog.publish({ name, message: "追加" });
	assert.match(fake.read(`src/content/posts/${name}`).toString(), /title: "新: 記事"/);
});

test("公開版と同じ内容に戻したら、下書きではなくなる", async () => {
	const { blog, edit } = await setup();
	const { body } = blog.read("hello.md");
	await edit("hello.md", { body: "違う\n" });
	assert.equal(blog.drafts(), 1);
	await edit("hello.md", { body });
	assert.equal(blog.drafts(), 0);
	assert.equal(statusOf(blog, "hello.md"), "published");
});

test("アプリを閉じても、電波がなくても、下書きと一覧が残る", async () => {
	const { fake, open, blog, edit } = await setup();
	await edit("hello.md", { body: "書きかけ\n" });
	fake.offline = true;
	const again = await open();
	assert.equal(again.read("hello.md").body.trim(), "書きかけ");
	assert.equal(again.posts().length, 1);
	assert.equal(again.postUrl("hello.md"), "https://example.com/posts/hello/");
	await assert.rejects(again.publish({ name: "hello.md", message: "x" }), { code: "network" });
	assert.equal(again.read("hello.md").body.trim(), "書きかけ");
	assert.equal(statusOf(blog, "hello.md"), "modified");
});

test("別の場所で main が進んでいても、その変更を残したまま公開する", async () => {
	const { fake, blog, edit } = await setup();
	await edit("hello.md", { body: "自分\n" });
	// 確認してから push するまでの間に、別の push が 1 回だけ割り込む
	let once = true;
	fake.before = (method) => {
		if (method !== "PATCH" || !once) return;
		once = false;
		fake.push({ "other.txt": "別の変更\n" });
	};
	await blog.publish({ name: "hello.md", message: "x" });
	assert.equal(fake.read("other.txt").toString(), "別の変更\n");
	assert.match(fake.read(HELLO).toString(), /自分/);
});

test("同じ記事が別の場所で更新されていたら止め、上書きと取り込みを選べる", async () => {
	for (const overwrite of [true, false]) {
		const { fake, blog, edit } = await setup();
		await edit("hello.md", { body: "自分\n" });
		const remote = SOURCE.replace("本文", "相手");
		fake.push({ [HELLO]: remote });
		await assert.rejects(blog.publish({ name: "hello.md", message: "x" }), {
			code: "conflict",
		});
		assert.equal(statusOf(blog, "hello.md"), "conflict");
		assert.equal(fake.read(HELLO).toString(), remote);
		if (overwrite) {
			await blog.publish({ name: "hello.md", message: "x", overwrite: true });
			assert.match(fake.read(HELLO).toString(), /自分/);
		} else {
			await blog.discard("hello.md");
			assert.match(blog.read("hello.md").body, /相手/);
		}
		assert.equal(statusOf(blog, "hello.md"), "published");
	}
});

test("入力している間に公開版が新しくなっても、気付かずに上書きしない", async () => {
	const { fake, blog } = await setup();
	const opened = blog.read("hello.md");
	fake.push({ [HELLO]: SOURCE.replace("本文", "相手") });
	await blog.sync();
	await blog.save({ ...opened, body: "自分\n" });
	assert.equal(statusOf(blog, "hello.md"), "conflict");
	await assert.rejects(blog.publish({ name: "hello.md", message: "x" }), { code: "conflict" });
});

test("push のあとに通信が切れても、やり直しで二重に公開しない", async () => {
	const { fake, blog, edit } = await setup();
	await edit("hello.md", { body: "自分\n" });
	fake.dropReply = (method) => method === "PATCH";
	await assert.rejects(blog.publish({ name: "hello.md", message: "x" }), { code: "network" });
	assert.equal(blog.drafts(), 1, "結果が分からない間は下書きを残す");
	fake.dropReply = null;
	const count = fake.count();
	await blog.publish({ name: "hello.md", message: "x" });
	assert.equal(fake.count(), count);
	assert.equal(statusOf(blog, "hello.md"), "published");
});

test("公開している間に書き足した分は、下書きとして残る", async () => {
	const { fake, blog, edit } = await setup();
	await edit("hello.md", { body: "公開する分\n" });
	let added;
	fake.before = (method) => {
		if (method === "PATCH") added = edit("hello.md", { body: "公開する分\n書き足し\n" });
	};
	await blog.publish({ name: "hello.md", message: "x" });
	await added;
	assert.doesNotMatch(fake.read(HELLO).toString(), /書き足し/);
	assert.match(blog.read("hello.md").body, /書き足し/);
	assert.equal(statusOf(blog, "hello.md"), "modified");
	fake.before = null;
	await blog.publish({ name: "hello.md", message: "x" });
	assert.match(fake.read(HELLO).toString(), /書き足し/);
});

test("端末に保存できなかったときは失敗を伝え、保存済みの内容を壊さない", async () => {
	const { store, blog, edit } = await setup();
	await edit("hello.md", { body: "1\n" });
	store.failing = true;
	await assert.rejects(edit("hello.md", { body: "2\n" }), /保存できない/);
	store.failing = false;
	assert.equal(blog.read("hello.md").body.trim(), "1");
	await edit("hello.md", { body: "3\n" });
	assert.equal(blog.read("hello.md").body.trim(), "3");
});

test("変わっていないものは取得し直さず、使わない画像は片付ける", async () => {
	const { fake, store, blog, edit } = await setup();
	fake.requests.length = 0;
	await blog.sync();
	assert.deepEqual(fake.requests, ["GET /repos/me/my-blog/branches/main"]);
	fake.push({ "src/content/posts/second.md": SOURCE });
	await blog.sync();
	assert.equal(fake.requests.filter((r) => r.includes("/git/blobs/")).length, 0);
	assert.equal(blog.posts().length, 2);
	await blog.addImage({ name: "hello.md", filename: "a.png", blob: png("1") });
	await edit("second.md", { body: "下書き\n" });
	const ref = await blog.addImage({ name: "second.md", filename: "a.png", blob: png("2") });
	await blog.tidy();
	assert.deepEqual([...store.data.images.keys()], ["src/content/posts/images/second/a.png"]);
	const shown = await blog.image(ref, "src/content/posts/second.md");
	assert.equal(await shown.text(), "2");
	assert.equal(await blog.image("../../../secret.txt", HELLO), null);
	assert.equal(await blog.image("../../../../../a.png", HELLO), null);
});

test("失敗の理由を取り違えない", async () => {
	const limited = new Headers({ "x-ratelimit-remaining": "0" });
	for (const [status, message, code, headers] of [
		[401, "Bad credentials", "auth"],
		[403, "Resource not accessible by personal access token", "permission"],
		[403, "API rate limit exceeded", "rate-limit"],
		[403, "", "rate-limit", limited],
		[429, "", "rate-limit"],
		[404, "Not Found", "not-found"],
		[422, "Repository rule violations found", "protected"],
		[502, "", "server"],
		[422, "Invalid", "github"],
	])
		assert.equal(explain(status, message, headers).code, code, `${status} ${message}`);
	const { fake, blog, edit } = await setup();
	await edit("hello.md", { body: "自分\n" });
	fake.writable = false;
	await assert.rejects(blog.publish({ name: "hello.md", message: "x" }), {
		code: "permission",
	});
	fake.token = "別のトークン";
	await assert.rejects(blog.sync(), { code: "auth" });
	assert.equal(blog.drafts(), 1);
});
