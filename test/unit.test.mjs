/** 実行: npm test （一時フォルダーの Git だけを使い、本物のリポジトリには触れない） */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { cloneBlog, inspectFolder, parseRepository } from "../src/blog-folder.mjs";
import { createGit, explainNetwork } from "../src/git.mjs";
import { applyChanges, imageReferences } from "../src/post-format.mjs";
import { createPosts } from "../src/posts.mjs";
import { createServer } from "../src/server.mjs";

const POST = "src/content/posts/hello.md";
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

function setup(t) {
	// Windows の短縮名（RUNNER~1 など）を、正式な名前にそろえる
	const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "blog-studio-")));
	t.after(() => fs.rmSync(base, { recursive: true, force: true }));
	const git = (cwd, ...args) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: "pipe",
		}).trim();
	const clone = (name) => {
		const dir = path.join(base, name);
		git(base, "clone", "-q", "remote.git", name);
		git(dir, "config", "user.name", "Tester");
		git(dir, "config", "user.email", "tester@example.com");
		git(dir, "config", "commit.gpgsign", "false");
		return dir;
	};
	const write = (dir, file, text) => {
		fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
		fs.writeFileSync(path.join(dir, file), text);
	};
	git(base, "init", "-q", "--bare", "-b", "main", "remote.git");
	const root = clone("work");
	git(root, "checkout", "-q", "-B", "main");
	write(root, POST, SOURCE);
	write(root, "other.txt", "original\n");
	git(root, "add", ".");
	git(root, "commit", "-qm", "init");
	git(root, "push", "-q", "origin", "main");
	const remote = path.join(base, "remote.git");
	return { root, remote, git, clone, write, api: createGit(root) };
}

test("変えた項目だけを書き換え、他の行とコメントを残す", () => {
	assert.equal(applyChanges(SOURCE, {}, "\n本文<br>\n"), SOURCE);
	const out = applyChanges(
		SOURCE,
		{ title: "2026-05-05", tags: ["a: b", "c"], updated: "2026-02-03" },
		"x\n",
	);
	assert.match(out, /^title: "2026-05-05"$/m);
	assert.match(out, /^published: 2026-01-02$/m);
	assert.match(out, /^updated: 2026-02-03$/m);
	assert.match(out, /^# メモ$/m);
	assert.match(out, /^tags: \[ ?"a: b", c ?\]$/m);
	assert.match(out, /^author: Me$/m);
	assert.throws(() => applyChanges(SOURCE, { published: "2026-02-31" }, ""), /日付/);
});

test("本文の画像を拾い、コード内と外部 URL は無視する", () => {
	const refs = imageReferences(
		POST,
		{ image: "./images/hello/c.webp" },
		'![a](./images/hello/a%20b.png "t") <img src="/x.png"> ![](https://e.com/a.png)\n```\n![](./no.png)\n```\n',
	).map((r) => r.path);
	assert.deepEqual(refs, [
		"src/content/posts/images/hello/c.webp",
		"src/content/posts/images/hello/a b.png",
		"public/x.png",
	]);
});

test("公開は指定ファイルだけを送り、他の変更・ステージ・未 push コミットを巻き込まない", async (t) => {
	const { root, remote, git, write, api } = setup(t);
	write(root, "secret.txt", "local commit\n");
	git(root, "add", "secret.txt");
	git(root, "commit", "-qm", "未push");
	write(root, "other.txt", "編集中\n");
	git(root, "add", "other.txt");
	write(root, POST, SOURCE + "追記\n");

	const result = await api.publish({
		files: [POST],
		message: "記事を更新: こんにちは",
	});

	assert.equal(
		git(remote, "show", "--name-only", "--format=%s", "main"),
		`記事を更新: こんにちは\n\n${POST}`,
	);
	assert.throws(() => git(remote, "cat-file", "-e", "main:secret.txt"));
	assert.equal(git(remote, "show", "main:other.txt"), "original");
	assert.equal(result.local, "diverged");
	assert.equal(git(root, "diff", "--cached", "--name-only"), "other.txt");
	assert.equal(git(root, "log", "-1", "--format=%s"), "未push");
});

test("公開後は手元の main も進み、編集中の別ファイルは残る", async (t) => {
	const { root, git, write, api } = setup(t);
	write(root, "other.txt", "編集中\n");
	write(root, "src/content/posts/new.md", SOURCE);
	const result = await api.publish({
		files: ["src/content/posts/new.md"],
		message: "記事を追加",
	});
	assert.equal(result.local, "synced");
	assert.equal(git(root, "rev-parse", "HEAD"), result.commit);
	assert.equal(git(root, "status", "--porcelain"), "M other.txt");
	await assert.rejects(api.publish({ files: ["src/content/posts/new.md"], message: "x" }), {
		code: "unchanged",
	});
});

test("別の場所で main が進んでいても、その変更を残したまま公開する", async (t) => {
	const { root, remote, git, clone, write, api } = setup(t);
	const other = clone("other");
	write(other, "other.txt", "別PC\n");
	git(other, "commit", "-qam", "別PC");
	git(other, "push", "-q", "origin", "main");
	write(root, POST, SOURCE + "追記\n");
	await api.publish({ files: [POST], message: "更新" });
	assert.equal(git(remote, "show", "main:other.txt"), "別PC");
	assert.equal(git(remote, "log", "--format=%s", "main"), "更新\n別PC\ninit");
});

test("同じ記事が別の場所で更新されていたら止め、上書きと取り込みを選べる", async (t) => {
	const { root, remote, git, clone, write, api } = setup(t);
	const other = clone("other");
	write(other, POST, SOURCE + "別PC\n");
	git(other, "commit", "-qam", "別PC");
	git(other, "push", "-q", "origin", "main");
	write(root, POST, SOURCE + "自分\n");
	const before = git(remote, "rev-parse", "main");
	await assert.rejects(api.publish({ files: [POST], message: "更新" }), {
		code: "conflict",
	});
	assert.equal(git(remote, "rev-parse", "main"), before);
	assert.match(fs.readFileSync(path.join(root, POST), "utf8"), /自分/);

	await api.publish({ files: [POST], message: "上書き", overwrite: true });
	assert.match(git(remote, "show", `main:${POST}`), /自分/);

	// 公開版を読み込んだ後は、手元の main も最新になる
	write(other, POST, SOURCE + "別PC 2\n");
	git(other, "fetch", "-q");
	git(other, "reset", "-q", "--soft", "origin/main");
	git(other, "commit", "-qam", "別PC 2");
	git(other, "push", "-q", "origin", "main");
	write(root, POST, SOURCE + "没\n");
	await api.fetchRemote();
	assert.equal(await api.updateLocal(), "blocked");
	assert.match(fs.readFileSync(path.join(root, POST), "utf8"), /没/);
	assert.equal(await api.restorePublished(POST), true);
	assert.match(fs.readFileSync(path.join(root, POST), "utf8"), /別PC 2/);
	assert.equal(await api.updateLocal(), "synced");
	assert.equal(git(root, "status", "--porcelain"), "");
});

test("main 以外のブランチで作業していても、同じ記事を続けて公開できる", async (t) => {
	const { root, git, write, api } = setup(t);
	git(root, "checkout", "-qb", "feature");
	for (const n of [1, 2]) {
		write(root, POST, `${SOURCE}${n}\n`);
		assert.equal(
			(await api.publish({ files: [POST], message: `更新${n}` })).local,
			"other-branch",
		);
	}
	assert.equal(git(root, "log", "-1", "--format=%s"), "init");
});

test("push が拒否されたら失敗として知らせる", async (t) => {
	const { root, remote, git, write, api } = setup(t);
	fs.writeFileSync(path.join(remote, "hooks/pre-receive"), "#!/bin/sh\nexit 1\n", {
		mode: 0o755,
	});
	write(root, POST, SOURCE + "追記\n");
	await assert.rejects(api.publish({ files: [POST], message: "更新" }), {
		code: "protected",
	});
	assert.equal(git(root, "log", "-1", "--format=%s"), "init");
	assert.equal(git(root, "status", "--porcelain"), `M ${POST}`);
});

test("フォルダーの外や重複した URL 名を拒否し、外部での変更を上書きしない", async (t) => {
	const { root } = setup(t);
	const posts = createPosts(root);
	for (const name of ["../../../x.md", "a.txt", "..\\x.md", undefined])
		assert.throws(() => posts.resolve(name));
	const base = { title: "t", author: "a", today: "2026-01-01" };
	await assert.rejects(posts.create({ ...base, slug: "hello" }), {
		code: "exists",
	});
	await assert.rejects(posts.create({ ...base, slug: "日本語" }), /半角/);
	const { rev, meta } = await posts.read("hello.md");
	fs.appendFileSync(path.join(root, POST), "外部\n");
	await assert.rejects(posts.save({ name: "hello.md", meta, body: "", rev }), { code: "stale" });
	const image = await posts.addImage({
		name: "hello.md",
		filename: "../../猫 1.PNG",
		data: Buffer.from("x"),
	});
	assert.equal(image.ref, "./images/hello/1.png");
});

test("他のサイトやトークンなしの操作を受け付けない", async (t) => {
	const { root } = setup(t);
	const app = await createServer(root);
	await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
	t.after(() => app.close());
	const { port } = app.server.address();
	const get = (url, headers = {}) =>
		new Promise((resolve, reject) => {
			http.get({ host: "127.0.0.1", port, path: url, headers }, (res) => {
				let body = "";
				res.on("data", (d) => (body += d));
				res.on("end", () => resolve({ status: res.statusCode, body }));
			}).on("error", reject);
		});
	const token = (await get("/")).body.match(/blog-token" content="(\w+)"/)[1];
	const auth = { "x-blog-token": token };
	assert.equal((await get("/api/state", auth)).status, 200);
	assert.equal((await get("/api/state")).status, 403);
	assert.equal((await get("/", { host: "evil.example" })).status, 403);
	assert.equal(
		(await get("/api/state", { ...auth, "sec-fetch-site": "cross-site" })).status,
		403,
	);
	for (const file of [
		"/media/src/content/posts/hello.md",
		"/media/..%2f..%2fetc/x.png",
		"/media/.git/config",
		"/..%2fserver.mjs",
	]) {
		assert.equal((await get(file)).status, 404, file);
	}
});

test("GitHub の指定を URL にし、危険な指定は拒否する", () => {
	assert.deepEqual(parseRepository(" me/my.blog "), {
		url: "https://github.com/me/my.blog.git",
		name: "my.blog",
	});
	assert.equal(parseRepository("https://github.com/me/blog.git").name, "blog");
	assert.equal(parseRepository("git@github.com:me/blog.git").name, "blog");
	for (const bad of [
		"",
		"blog",
		"ext::sh -c x",
		"--upload-pack=x",
		"https://github.com/me/..",
		"me/..",
	]) {
		assert.throws(() => parseRepository(bad), undefined, bad);
	}
});

test("ブログを取得して開き、ブログ以外のフォルダーは理由つきで断る", async (t) => {
	const { root, remote, git } = setup(t);
	const parent = path.join(path.dirname(root), "Documents");
	const cloned = await cloneBlog({ url: pathToFileURL(remote).href, name: "blog" }, parent);
	assert.equal(fs.realpathSync(cloned), fs.realpathSync(path.join(parent, "blog")));
	await assert.rejects(cloneBlog({ url: "x", name: "blog" }, parent), /すでにあります/);
	assert.equal(await inspectFolder(path.join(cloned, "src")), cloned);
	await assert.rejects(inspectFolder(parent), /Git で管理されていません/);
	fs.rmSync(path.join(cloned, "src"), { recursive: true });
	await assert.rejects(inspectFolder(cloned), /記事のフォルダー/);
	assert.equal(git(root, "status", "--porcelain"), "");
});

test("Git の名前が未設定でも、入力した名前で公開できる", async (t) => {
	const { root, remote, git, write, api } = setup(t);
	await assert.rejects(api.setIdentity({ name: "a", email: "x" }), { code: "identity" });
	await api.setIdentity({ name: "新しい人", email: "new@example.com" });
	write(root, POST, SOURCE + "追記\n");
	await api.publish({ files: [POST], message: "更新" });
	assert.equal(
		git(remote, "log", "-1", "--format=%an <%ae>", "main"),
		"新しい人 <new@example.com>",
	);
});

test("失敗の理由を取り違えない", () => {
	const code = (detail) => explainNetwork({ detail }).code;
	const sha = "4031b2c3d4e5f60718293a4b5c6d7e8f90a1b403";
	assert.equal(
		code(`!\t${sha}:refs/heads/main\t[remote rejected] (pre-receive hook declined)`),
		"protected",
	);
	assert.equal(code("The requested URL returned error: 403"), "auth");
	assert.equal(
		code("fatal: could not read Username for 'https://github.com': terminal prompts disabled"),
		"auth",
	);
	assert.equal(
		code(
			"remote: Repository not found.\nfatal: repository 'https://github.com/a/b.git/' not found",
		),
		"not-found",
	);
	assert.equal(
		code("fatal: unable to access 'x': Could not resolve host: github.com"),
		"network",
	);
});
