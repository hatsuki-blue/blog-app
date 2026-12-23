import { createEditor } from "../src/public/editor.js";
import { prepareImage } from "../src/public/image.js";
import { renderPreview } from "../src/public/preview.js";
import { POSTS_DIR } from "../src/post-format.mjs";
import { createBlog } from "./blog.js";
import { createGitHub } from "./github.js";
import { openStore } from "./store.js";

const $ = (id) => document.getElementById(id);
const META_TEXT = ["title", "description", "category", "published", "updated"];
const STATUS = {
	new: ["未公開", true],
	modified: ["変更あり", true],
	conflict: ["別の場所で更新あり", true],
	published: ["公開済み", false],
};
const TOKEN_URL = `https://github.com/settings/personal-access-tokens/new?${new URLSearchParams({
	name: "Blog Studio",
	description: "スマホからブログを書く",
	expires_in: 90,
	contents: "write",
})}`;
const isIOS =
	/iPhone|iPad|iPod/.test(navigator.userAgent) ||
	(navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isInstalled =
	matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

const store = await openStore();
let blog = null;
let prefs = { autoBr: true, ...(await store.get("settings", "prefs")) };
const setSetting = (key, value) => store.write([{ store: "settings", key, value }]);

/* ---------- 共通 ---------- */
let noticeIsError = false;
function setNotice(text, action) {
	noticeIsError = false;
	$("notice").hidden = !text;
	$("notice").querySelector("p").textContent = text;
	$("notice-action").hidden = !action;
	if (action) {
		$("notice-action").textContent = action.label;
		$("notice-action").onclick = action.run;
	}
}
$("notice-close").onclick = () => setNotice("");

function showError(e) {
	if (e.code === "auth" || e.code === "permission" || e.code === "not-found")
		setNotice(e.message, { label: "トークンを入れ直す", run: () => go("token") });
	else if (e.code === "network" || e.code === "timeout")
		setNotice(`${e.message}書いた内容はこのスマホに保存されます。`);
	else setNotice(e.message);
	noticeIsError = true;
}
/** 操作の失敗を必ず画面に出す */
async function guard(task) {
	try {
		return await task();
	} catch (e) {
		console.error(e);
		showError(e);
	}
}
function ask(title, text, okLabel) {
	const dialog = $("confirm-dialog");
	dialog.querySelector("h2").textContent = title;
	dialog.querySelector("p").textContent = text;
	dialog.querySelector('[value="ok"]').textContent = okLabel;
	dialog.returnValue = "cancel";
	dialog.showModal();
	return new Promise((resolve) =>
		dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), {
			once: true,
		}),
	);
}
function badge(status, el = document.createElement("span")) {
	const [label, warn] = STATUS[status];
	el.className = `badge${warn ? " warn" : ""}`;
	el.textContent = label;
	return el;
}

/* ---------- 画面の切り替え（スマホの「戻る」で一つ前の画面に戻れるよう、URL の # で管理する） ---------- */
const SCREENS = ["setup", "list", "editor", "settings"];
let depth = 0;
const go = (hash) => {
	depth++;
	location.hash = hash;
};
function back() {
	if (depth > 0) history.back();
	else location.replace("#");
}
function show(screen) {
	for (const id of SCREENS) $(id).hidden = id !== screen;
}
let routing = Promise.resolve();
const route = () => (routing = routing.then(() => guard(open)));
async function open() {
	const [screen, ...rest] = location.hash.slice(1).split("/");
	await leavePost();
	for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
	if (!blog || screen === "token") return openSetup();
	if (screen === "post") return openPost(decodeURIComponent(rest.join("/")));
	if (screen === "settings") return show("settings");
	renderList();
	show("list");
}
window.addEventListener("hashchange", (e) => {
	if (new URL(e.newURL).hash.length <= 1) depth = 0;
	void route();
});

/* ---------- 最初の設定 ---------- */
let installPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
	e.preventDefault();
	installPrompt = e;
	if (!$("install").hidden) showInstall();
});
function showInstall() {
	$("install-ios").hidden = $("install-warning").hidden = !isIOS;
	$("install-button").hidden = isIOS || !installPrompt;
	$("install-other").hidden = isIOS || Boolean(installPrompt);
}
$("install-button").onclick = async () => {
	await installPrompt.prompt();
	const { outcome } = await installPrompt.userChoice;
	installPrompt = null;
	showInstall();
	if (outcome === "accepted") $("install-skip").click();
};
$("install-skip").onclick = () => {
	$("install").hidden = true;
	$("connect").hidden = false;
};
function openSetup() {
	const renew = Boolean(blog);
	// iPhone では、ブラウザーで入れた設定がホーム画面のアプリに引き継がれない
	const install = !isInstalled && !renew;
	$("install").hidden = !install;
	$("connect").hidden = install;
	if (install) showInstall();
	$("token").value = "";
	$("token-error").hidden = $("repo-choice").hidden = true;
	$("repo-select").replaceChildren();
	$("setup-cancel").hidden = !renew;
	$("token-link").href = TOKEN_URL;
	show("setup");
}
$("setup-cancel").onclick = back;
$("token").oninput = () => {
	$("repo-choice").hidden = true;
	$("repo-select").replaceChildren();
};
$("token-form").onsubmit = async (e) => {
	e.preventDefault();
	const token = $("token").value.trim();
	const button = $("token-go");
	if (button.disabled) return;
	button.disabled = true;
	button.textContent = "確認中…";
	$("token-error").hidden = true;
	try {
		const github = createGitHub({ token });
		const connection = (await store.get("settings", "connection")) ?? {};
		const picked = $("repo-select").value;
		let repo = picked ? JSON.parse(picked) : null;
		if (!repo) {
			const list = await github.repositories();
			const flags = await Promise.all(
				list.slice(0, 30).map((r) => github.repository(r.name, r.branch).has(POSTS_DIR)),
			);
			const blogs = list.filter((_, i) => flags[i]);
			if (!blogs.length)
				throw new Error(
					"ブログのリポジトリが見つかりません。トークンを作るときに「Only select repositories」でブログを選んだか確認してください。",
				);
			repo =
				blogs.find((r) => r.name === connection.repo?.name) ??
				(blogs.length === 1 ? blogs[0] : null);
			if (!repo) {
				$("repo-select").replaceChildren(
					...blogs.map((r) => new Option(r.name, JSON.stringify(r))),
				);
				$("repo-choice").hidden = false;
				return;
			}
		}
		if (connection.repo && connection.repo.name !== repo.name) {
			if (
				blog?.drafts() &&
				!(await ask(
					"別のブログに切り替えますか？",
					`${connection.repo.name} の、まだ公開していない下書きは消えます。元に戻せません。`,
					"切り替える",
				))
			)
				return;
			await store.clear();
			await setSetting("prefs", prefs);
		}
		const repository = github.repository(repo.name, repo.branch);
		await repository.checkWritable();
		const next = await createBlog({ store, repository });
		await next.sync();
		await setSetting("connection", { token, repo });
		// 空き容量が減っても、下書きが自動で消されないように頼む
		void navigator.storage?.persist?.();
		blog = next;
		$("repo-name").textContent = repo.name;
		setNotice("");
		if (location.hash.length > 1) back();
		else await route();
	} catch (error) {
		$("token-error").textContent = error.message;
		$("token-error").hidden = false;
	} finally {
		button.disabled = false;
		button.textContent = "接続する";
	}
};

/* ---------- 一覧 ---------- */
let syncing = null;
function sync() {
	syncing ??= (async () => {
		$("sync").disabled = true;
		$("sync").textContent = "確認中…";
		try {
			await blog.sync();
			if (noticeIsError) setNotice("");
		} catch (e) {
			showError(e);
		}
		syncing = null;
		$("sync").disabled = false;
		$("sync").textContent = "最新にする";
		renderList();
		if (current && !dirty && !saving) {
			// 開いている記事が別の場所で更新されていて、手元で書き換えていなければ表示も更新する
			const latest = await guard(() => blog.read(current.name));
			if (latest && latest.source !== current.source) fill(latest);
			else if (latest) {
				current.base = latest.base;
				renderStatus();
			}
		}
	})();
	return syncing;
}
$("sync").onclick = sync;
$("settings-open").onclick = () => go("settings");
$("settings-back").onclick = back;
$("search").oninput = renderList;

function renderList() {
	const q = $("search").value.trim().toLowerCase();
	const rank = (p) => (p.status === "published" ? 0 : p.status === "new" ? 2 : 1);
	const all = blog.posts();
	const items = all
		.filter(
			(p) =>
				!q ||
				`${p.title} ${p.name} ${p.tags.join(" ")} ${p.category}`.toLowerCase().includes(q),
		)
		.sort((a, b) => rank(b) - rank(a) || b.published.localeCompare(a.published));
	$("posts").replaceChildren(
		...items.map((p) => {
			const button = document.createElement("button");
			button.type = "button";
			const title = document.createElement("b");
			title.textContent = p.title || "（タイトルなし）";
			const small = document.createElement("small");
			small.append(p.published.replaceAll("-", "/"));
			if (p.status !== "published") small.append(badge(p.status));
			if (p.draft && p.status === "published") small.append("下書き");
			button.append(title, small);
			button.onclick = () => go(`post/${encodeURIComponent(p.name)}`);
			return button;
		}),
	);
	if (!items.length) {
		const empty = document.createElement("p");
		empty.className = "empty";
		empty.textContent = all.length
			? "見つかりませんでした。"
			: blog.isEmpty()
				? "「最新にする」を押すと、記事を読み込みます。"
				: "まだ記事がありません。";
		$("posts").append(empty);
	}
}

/* ---------- 編集 ---------- */
let current = null; // blog.read() の結果
let dirty = false;
let saving = null;
let saveTimer = null;

async function openPost(name) {
	let post;
	try {
		post = blog.read(name);
	} catch (e) {
		location.replace("#");
		throw e;
	}
	fill(post);
	selectTab("write");
	show("editor");
	$("body").scrollTop = 0;
}
function fill(post) {
	current = post;
	dirty = false;
	for (const key of META_TEXT) $(key).value = post.meta[key];
	$("tags").value = post.meta.tags.join(", ");
	$("pinned").checked = post.meta.pinned;
	$("draft").checked = post.meta.draft;
	$("body").value = post.body;
	$("post-url").textContent = `公開後の URL: ${blog.postUrl(post.name)}`;
	renderChips();
	renderStatus();
	void renderCover();
	if (!$("view").hidden) renderView();
}
async function leavePost() {
	if (!current) return;
	try {
		await flush();
	} catch (e) {
		// 保存できないまま画面を離れると入力が消えるので、記事に留まる
		if (!location.hash.startsWith(`#post/${encodeURIComponent(current.name)}`))
			history.pushState(null, "", `#post/${encodeURIComponent(current.name)}`);
		throw e;
	}
	current = null;
}
function readForm() {
	const meta = { ...current.meta };
	for (const key of META_TEXT) meta[key] = $(key).value.trim();
	// 日付の入力途中（空）は、直前の正しい値のまま保存する
	if (!meta.published) meta.published = current.meta.published;
	meta.tags = splitTags();
	meta.pinned = $("pinned").checked;
	meta.draft = $("draft").checked;
	return meta;
}
const readInput = () => ({
	name: current.name,
	source: current.source,
	base: current.base,
	meta: readForm(),
	body: $("body").value,
});
const splitTags = () => [
	...new Set(
		$("tags")
			.value.split(/[,、，]/)
			.map((t) => t.trim())
			.filter(Boolean),
	),
];
function changed() {
	if (!current) return;
	dirty = true;
	setSaved("保存中…");
	$("publish").disabled = false;
	clearTimeout(saveTimer);
	saveTimer = setTimeout(() => flush().catch(() => {}), 500);
}
function setSaved(text, bad = false) {
	$("saved").textContent = text;
	$("saved").classList.toggle("bad", bad);
}
async function flush() {
	clearTimeout(saveTimer);
	while (saving) await saving.catch(() => {});
	if (!dirty || !current) return;
	saving = save();
	try {
		await saving;
	} finally {
		saving = null;
	}
	if (dirty) await flush();
}
async function save() {
	const { name } = current;
	const input = readInput();
	dirty = false;
	try {
		await blog.save(input);
	} catch (e) {
		dirty = true;
		setSaved("保存できません", true);
		setNotice(`保存できません: ${e.message}`);
		throw e;
	}
	if (!dirty) localStorage.removeItem("unsaved");
	const { image } = current.meta;
	Object.assign(current, blog.read(name));
	// 保存している間に選び直したカバー画像は消さない
	if (dirty) current.meta = { ...current.meta, image };
	else renderStatus();
}
function renderStatus() {
	const { status } = blog.read(current.name);
	const count = $("body")
		.value.replace(/<[^>]+>|\s/g, "")
		.length.toLocaleString();
	setSaved(`${status === "published" ? "公開済み" : "スマホに保存済み"}・${count}文字`);
	$("publish").textContent = status === "new" ? "公開する" : "更新を公開";
	$("publish").disabled = status === "published";
	$("discard").hidden = status === "published";
	$("discard").textContent = status === "new" ? "この記事を削除" : "公開版に戻す";
}
/** アプリが裏に回った瞬間に止められても、入力を失わないようにする */
function keepUnsaved() {
	if (!current || (!dirty && !saving)) return;
	localStorage.setItem("unsaved", JSON.stringify(readInput()));
	void flush().catch(() => {});
}
let outdated = false; // 別のタブで開いた同じアプリが、下書きを書き換えた
store.onOtherWrite(() => (outdated = true));
document.addEventListener("visibilitychange", () => {
	if (document.visibilityState === "hidden") return keepUnsaved();
	if (outdated) return location.reload();
	if (blog && !document.querySelector("dialog[open]")) void sync();
	void navigator.serviceWorker?.getRegistration().then((r) => r?.update().catch(() => {}));
});
window.addEventListener("pagehide", keepUnsaved);

const tabs = { write: "tab-write", meta: "tab-meta", view: "tab-view" };
function selectTab(name) {
	for (const [panel, tab] of Object.entries(tabs)) {
		$(panel).hidden = panel !== name;
		$(tab).setAttribute("aria-selected", String(panel === name));
	}
	if (name === "view") renderView();
}
for (const [panel, tab] of Object.entries(tabs)) $(tab).onclick = () => selectTab(panel);
$("back").onclick = back;

/* 押すだけで選べる、今までのカテゴリーとタグ */
function renderChips() {
	const posts = blog.posts();
	const chips = (id, values, isOn, toggle) =>
		$(id).replaceChildren(
			...[...new Set(values.filter(Boolean))].map((value) => {
				const button = document.createElement("button");
				button.type = "button";
				button.textContent = value;
				button.setAttribute("aria-pressed", String(isOn(value)));
				button.onclick = () => {
					toggle(value);
					renderChips();
					changed();
				};
				return button;
			}),
		);
	chips(
		"category-chips",
		posts.map((p) => p.category),
		(v) => $("category").value.trim() === v,
		(v) => ($("category").value = $("category").value.trim() === v ? "" : v),
	);
	chips(
		"tag-chips",
		posts.flatMap((p) => p.tags),
		(v) => splitTags().includes(v),
		(v) => {
			const now = splitTags();
			$("tags").value = (now.includes(v) ? now.filter((t) => t !== v) : [...now, v]).join(
				", ",
			);
		},
	);
}

/* ---------- 画像 ---------- */
/** 表示用の URL。同じ画像を何度も取得しない */
const imageUrls = new Map();
function imageUrl(ref, file) {
	const key = `${file}\n${ref}`;
	if (!imageUrls.has(key))
		imageUrls.set(
			key,
			blog
				.image(ref, file)
				.then((blob) => (blob ? URL.createObjectURL(blob) : ""))
				.catch(() => {
					imageUrls.delete(key);
					return "";
				}),
		);
	return imageUrls.get(key);
}
const isExternal = (ref) => /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(ref);
async function renderCover() {
	const { meta, file } = current;
	const ref = meta.image;
	$("cover-clear").hidden = !ref;
	$("cover").hidden = true;
	$("cover-pick").textContent = ref ? "変更" : "画像を選ぶ";
	if (!ref) return;
	const url = isExternal(ref) ? ref : await imageUrl(ref, file);
	if (current?.meta.image !== ref || !url) return;
	$("cover").src = url;
	$("cover").hidden = false;
}
function renderView() {
	const { file } = current;
	const waiting = [];
	renderPreview($("preview"), $("title").value, $("body").value, (ref) => {
		if (isExternal(ref)) return ref;
		waiting.push(ref);
		return "";
	});
	// 画像は、取得できたものから順に入れる
	const targets = [...$("preview").contentDocument.querySelectorAll('img[src=""]')];
	targets.forEach(async (img, i) => {
		const url = await imageUrl(waiting[i], file);
		if (url) img.src = url;
		else if (!img.alt) img.alt = "（画像を表示できません）";
	});
}

let onPick = null;
function pickFiles(multiple, callback) {
	onPick = callback;
	$("file").multiple = multiple;
	$("file").value = "";
	$("file").click();
}
$("file").onchange = () => {
	const files = [...$("file").files];
	if (files.length && onPick) void guard(() => onPick(files));
};
async function upload(file) {
	const { filename, blob, alt } = await prepareImage(file);
	return { ref: await blog.addImage({ name: current.name, filename, blob }), alt };
}
async function insertImages(files) {
	const post = current;
	setSaved("写真を追加中…");
	try {
		const lines = [];
		for (const file of files) {
			const { ref, alt } = await upload(file);
			lines.push(`![${alt}](${ref})`);
		}
		if (current?.name === post.name) editor.insertBlock(lines.join("\n\n"));
	} finally {
		if (current && !dirty) renderStatus();
	}
}
async function setCover(image) {
	current.meta = { ...current.meta, image };
	changed();
	await renderCover();
}
$("cover-pick").onclick = () =>
	pickFiles(false, async ([file]) => {
		const post = current;
		const { ref } = await upload(file);
		if (current?.name === post.name) await setCover(ref);
	});
$("cover-clear").onclick = () => guard(() => setCover(""));

/* ---------- 書式 ---------- */
const editor = createEditor($("body"), { changed });
editor.commands.image = () => pickFiles(true, insertImages);
for (const button of document.querySelectorAll(".toolbar button"))
	// ボタンを押してもキーボードを閉じない
	button.addEventListener("mousedown", (e) => e.preventDefault());
for (const button of document.querySelectorAll("[data-cmd]"))
	button.onclick = () => editor.commands[button.dataset.cmd]();

const renderPrefs = () => $("auto-br").setAttribute("aria-pressed", String(prefs.autoBr));
$("auto-br").onclick = () => {
	prefs = { ...prefs, autoBr: !prefs.autoBr };
	renderPrefs();
	void guard(() => setSetting("prefs", prefs));
};
renderPrefs();
$("body").addEventListener("beforeinput", (e) => {
	if (!["insertLineBreak", "insertParagraph"].includes(e.inputType)) return;
	if (!e.cancelable || e.isComposing || !prefs.autoBr || !editor.needsBreak()) return;
	e.preventDefault();
	editor.insert("<br>\n");
});
$("title").addEventListener("keydown", (e) => {
	if (e.key !== "Enter" || e.isComposing) return;
	e.preventDefault();
	$("body").focus();
});
for (const id of [...META_TEXT, "tags", "body"]) $(id).addEventListener("input", changed);
for (const id of ["category", "tags"]) $(id).addEventListener("input", renderChips);
for (const id of ["pinned", "draft"]) $(id).addEventListener("change", changed);

/* ---------- 新しい記事 ---------- */
const showNewUrl = () => {
	$("new-url").textContent =
		`公開後の URL: ${blog.postUrl(`${$("new-slug").value || "…"}.md`).replace("%E2%80%A6", "…")}`;
};
$("new").onclick = () => {
	$("new-title").value = $("new-slug").value = "";
	$("new-error").hidden = true;
	showNewUrl();
	$("new-dialog").showModal();
};
$("new-slug").oninput = () => {
	$("new-error").hidden = true;
	showNewUrl();
};
$("new-dialog").querySelector("form").onsubmit = async (e) => {
	e.preventDefault();
	try {
		const name = await blog.create({
			title: $("new-title").value,
			slug: $("new-slug").value,
		});
		$("new-dialog").close();
		go(`post/${encodeURIComponent(name)}`);
	} catch (error) {
		$("new-error").textContent = error.message;
		$("new-error").hidden = false;
	}
};

/* ---------- 公開 ---------- */
let publishing = false;
$("publish").onclick = () => guard(openPublish);
async function openPublish() {
	await flush();
	const { files, problems, meta } = blog.check(current.name);
	const isNew = current.status === "new";
	$("publish-form").hidden = false;
	$("publish-steps").hidden = $("publish-done").hidden = $("publish-error").hidden = true;
	$("overwrite").hidden = $("take-remote").hidden = true;
	$("publish-go").hidden = false;
	$("publish-close").textContent = "キャンセル";
	$("publish-heading").textContent = meta.draft
		? "下書きとして push"
		: isNew
			? "記事を公開"
			: "更新を公開";
	$("publish-go").textContent = meta.draft ? "下書きを push" : "公開する";
	$("publish-go").disabled = problems.length > 0 || files.length === 0;
	$("publish-note").textContent = !files.length
		? "公開済みの内容から変更がありません。"
		: meta.draft
			? `「${meta.title}」を GitHub に送ります。サイトには表示されませんが、公開リポジトリなら GitHub 上では誰でも読めます。`
			: `「${meta.title}」を GitHub に送り、サイトに公開します。`;
	$("publish-files").replaceChildren(
		...files.map((f) => {
			const li = document.createElement("li");
			const kind = document.createElement("i");
			kind.textContent = f.status === "added" ? "追加" : "変更";
			li.append(kind, f.path);
			return li;
		}),
	);
	$("publish-message").value = `${isNew ? "記事を追加" : "記事を更新"}: ${meta.title}`;
	if (problems.length)
		showPublishError({ message: `公開する前に直してください。\n${problems.join("\n")}` });
	$("publish-dialog").showModal();
}
function showPublishError(e) {
	const box = $("publish-error");
	box.hidden = false;
	box.querySelector("p").textContent = e.message;
	box.querySelector("details").hidden = !e.detail;
	box.querySelector("pre").textContent = e.detail ?? "";
}
function markStep(step) {
	let passed = true;
	for (const li of $("publish-steps").children) {
		if (li.dataset.step === step) passed = false;
		li.className = li.dataset.step === step ? "now" : passed ? "done" : "";
	}
}
async function publish(overwrite = false) {
	const message = $("publish-message").value.trim();
	if (publishing || !message) return;
	publishing = true;
	const { name } = current;
	const { draft, title } = current.meta;
	$("publish-error").hidden = $("publish-form").hidden = true;
	$("publish-steps").hidden = false;
	for (const id of ["overwrite", "take-remote", "publish-go", "publish-close"])
		$(id).hidden = true;
	try {
		const { url } = await blog.publish({ name, message, overwrite, onProgress: markStep });
		markStep("end");
		if (noticeIsError) setNotice("");
		renderList();
		// 待っている間に「戻る」で画面を離れていたら、結果だけを知らせる
		if (current?.name !== name) return setNotice(`「${title}」を GitHub へ push しました。`);
		fill(blog.read(name));
		$("publish-done").hidden = false;
		$("done-title").textContent = draft ? "下書きを push しました" : "GitHub へ push しました";
		$("done-note").textContent = draft
			? "サイトには表示されません。"
			: "サイトに反映されるまで数分かかります。";
		$("done-link").hidden = draft;
		$("done-link").href = $("done-link").textContent = url;
		$("publish-close").textContent = "閉じる";
	} catch (e) {
		const reconnect = ["auth", "permission", "not-found"].includes(e.code);
		if (current?.name !== name || reconnect) showError(e);
		$("publish-steps").hidden = true;
		$("publish-form").hidden = false;
		$("publish-close").textContent = "キャンセル";
		showPublishError(e);
		if (e.code === "conflict") {
			$("overwrite").hidden = $("take-remote").hidden = false;
		} else {
			$("publish-go").hidden = false;
			$("publish-go").textContent = "もう一度試す";
		}
	} finally {
		publishing = false;
		$("publish-close").hidden = false;
	}
}
$("publish-dialog").querySelector("form").onsubmit = (e) => {
	e.preventDefault();
	void publish();
};
$("publish-dialog").addEventListener("cancel", (e) => {
	if (publishing) e.preventDefault();
});
$("overwrite").onclick = () => void publish(true);
$("take-remote").onclick = () => {
	$("publish-dialog").close();
	void guard(discard);
};
$("discard").onclick = () => guard(discard);
async function discard() {
	await flush();
	const { name, meta, status } = current;
	const isNew = status === "new";
	const ok = await ask(
		isNew ? "この記事を削除しますか？" : "公開版の内容に戻しますか？",
		isNew
			? `「${meta.title}」はまだ公開されていません。記事と、追加した写真をこのスマホから消します。元に戻せません。`
			: `「${meta.title}」への、まだ公開していない変更は消えます。元に戻せません。`,
		isNew ? "削除する" : "公開版に戻す",
	);
	if (!ok) return;
	await blog.discard(name);
	imageUrls.clear();
	if (isNew) {
		current = null;
		back();
	} else {
		fill(blog.read(name));
		selectTab("write");
	}
}
for (const button of document.querySelectorAll("[data-close]"))
	button.onclick = () => button.closest("dialog").close();

/* ---------- アプリの設定 ---------- */
$("token-change").onclick = () => go("token");
$("wipe").onclick = () =>
	guard(async () => {
		const count = blog.drafts();
		const ok = await ask(
			"このスマホから、すべて消しますか？",
			count
				? `まだ公開していない記事が ${count} 件あります。消すと元に戻せません。`
				: "トークンを消します。まだ公開していない記事はありません。",
			"すべて消す",
		);
		if (!ok) return;
		await store.clear();
		localStorage.removeItem("unsaved");
		blog = null;
		location.replace(location.pathname);
	});

/* ---------- キーボードが出ている間は、見えている範囲に画面を合わせる ---------- */
const view = window.visualViewport;
let tallest = 0;
let width = 0;
function fit() {
	if (view.scale > 1.01) return;
	if (width !== innerWidth) tallest = 0;
	width = innerWidth;
	tallest = Math.max(tallest, view.height);
	document.body.style.setProperty("--top", `${view.offsetTop}px`);
	document.body.style.setProperty("--height", `${view.height}px`);
	document.body.classList.toggle(
		"typing",
		tallest - view.height > 140 && document.activeElement === $("body"),
	);
}
view.addEventListener("resize", fit);
view.addEventListener("scroll", fit);
// 押した場所にカーソルが入ってから、画面を組み直す
for (const type of ["focus", "blur"]) $("body").addEventListener(type, () => setTimeout(fit, 100));
fit();

/* キーボードで入力欄が縮んだときに、押した行が隠れないようにする */
let tapped = 0;
$("body").addEventListener("pointerup", (e) => {
	tapped = e.clientY - $("body").getBoundingClientRect().top;
});
new ResizeObserver(() => {
	const hidden = tapped + 48 - $("body").clientHeight;
	if (hidden > 0 && document.activeElement === $("body")) {
		$("body").scrollTop += hidden;
		tapped -= hidden;
	}
}).observe($("body"));

/* ---------- アプリの更新 ---------- */
async function watchUpdates() {
	const registration = await navigator.serviceWorker.register("sw.js");
	const offer = (worker) => {
		// 初めて開いたときは、入れ替える古い版がない
		if (!navigator.serviceWorker.controller) return;
		setNotice("アプリの新しい版があります。", {
			label: "更新する",
			run: () =>
				guard(async () => {
					await flush();
					navigator.serviceWorker.addEventListener(
						"controllerchange",
						() => location.reload(),
						{ once: true },
					);
					worker.postMessage("update");
				}),
		});
	};
	if (registration.waiting) offer(registration.waiting);
	registration.addEventListener("updatefound", () => {
		const worker = registration.installing;
		worker.addEventListener("statechange", () => {
			if (worker.state === "installed") offer(worker);
		});
	});
}

/* ---------- 起動 ---------- */
const connection = await store.get("settings", "connection");
if (connection) {
	await guard(async () => {
		const { token, repo } = connection;
		const repository = createGitHub({ token }).repository(repo.name, repo.branch);
		blog = await createBlog({ store, repository });
		$("repo-name").textContent = repo.name;
		// 前回、保存が終わる前に止められていた入力を戻す
		const unsaved = JSON.parse(localStorage.getItem("unsaved") ?? "null");
		if (unsaved) await blog.save(unsaved);
		localStorage.removeItem("unsaved");
		await blog.tidy();
	});
}
await route();
if (blog) void sync();
if ("serviceWorker" in navigator) void watchUpdates().catch(() => {});
