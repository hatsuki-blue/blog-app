import { mediaUrl, renderPreview } from "./preview.js";

const $ = (id) => document.getElementById(id);
const token = document.querySelector('meta[name="blog-token"]').content;
const META_TEXT = ["title", "description", "category", "published", "updated"];
const STATUS = {
	new: ["未公開", true],
	modified: ["公開済み・変更あり", true],
	published: ["公開済み", false],
	outdated: ["新しい公開版あり", true],
};
const LOCAL_NOTE = {
	diverged:
		"このPCのmainに、まだpushしていない別のコミットがあります。記事の公開には影響しません（それらは送られません）。",
	blocked:
		"このPCのファイルに未コミットの変更があるため、手元のフォルダーは最新にできませんでした。記事の公開には影響しません。",
};

let state = { posts: [] };
let current = null; // { name, file, meta, body, rev }
let dirty = false;
let saving = null;
let saveTimer = null;

async function api(path, { json, body, method, keepalive } = {}) {
	const res = await fetch(path, {
		method: method ?? (json || body ? "POST" : "GET"),
		headers: {
			"x-blog-token": token,
			...(json ? { "content-type": "application/json" } : {}),
		},
		body: json ? JSON.stringify(json) : body,
		keepalive,
	}).catch(() => {
		throw new Error("アプリ本体に接続できません。アプリを起動し直してください。");
	});
	const data = await res.json().catch(() => ({}));
	if (!res.ok) throw Object.assign(new Error(data.error ?? "通信に失敗しました。"), data);
	return data;
}

/* ---------- 一覧 ---------- */
async function refresh() {
	state = await api("/api/state");
	$("repo").textContent = `${state.repo} / ${state.branch}`;
	const notes = [];
	if (state.sync.online === false)
		notes.push(`${state.sync.message} 執筆と保存はこのまま続けられます。`);
	if (LOCAL_NOTE[state.sync.local]) notes.push(LOCAL_NOTE[state.sync.local]);
	setNotice(notes.join("\n"));
	fillList(
		"categories",
		state.posts.map((p) => p.category),
	);
	fillList(
		"tag-list",
		state.posts.flatMap((p) => p.tags),
	);
	renderList();
	renderStatus();
}
function setNotice(text) {
	$("notice").textContent = text;
	$("notice").hidden = !text;
}
function fillList(id, values) {
	$(id).replaceChildren(...[...new Set(values.filter(Boolean))].map((v) => new Option(v, v)));
}
function badge(status, el = document.createElement("span")) {
	const [label, warn] = STATUS[status];
	el.className = `badge${warn ? " warn" : ""}`;
	el.textContent = label;
	return el;
}
function renderList() {
	const q = $("search").value.trim().toLowerCase();
	const rank = (p) => (p.status === "new" ? 1 : 0);
	const items = state.posts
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
			button.setAttribute("aria-current", String(p.name === current?.name));
			const title = document.createElement("b");
			title.textContent = p.title || "（タイトルなし）";
			const small = document.createElement("small");
			small.append(p.published.replaceAll("-", "/"));
			if (p.status !== "published") small.append(badge(p.status));
			button.append(title, small);
			button.onclick = () => guard(() => openPost(p.name));
			return button;
		}),
	);
}
const summary = () => state.posts.find((p) => p.name === current?.name);
function renderStatus() {
	const post = summary();
	if (!post) return;
	badge(post.status, $("status"));
	$("discard").hidden = post.status === "published";
	$("discard").textContent =
		{ new: "この記事を削除", outdated: "公開版を読み込む" }[post.status] ?? "公開版に戻す";
	$("publish").textContent = post.status === "new" ? "公開する" : "更新を公開する";
	$("publish").disabled = !dirty && ["published", "outdated"].includes(post.status);
}

/* ---------- 編集 ---------- */
async function openPost(name) {
	await flush();
	show(await api(`/api/post?name=${encodeURIComponent(name)}`));
}
function show(post) {
	current = post;
	dirty = false;
	$("empty").hidden = Boolean(post);
	$("workspace").hidden = !post;
	document.title = post ? `${post.meta.title || post.name} - Blog Studio` : "Blog Studio";
	renderList();
	if (!post) return;
	for (const key of META_TEXT) $(key).value = post.meta[key];
	$("tags").value = post.meta.tags.join(", ");
	$("pinned").checked = post.meta.pinned;
	$("draft").checked = post.meta.draft;
	$("body").value = post.body;
	$("body").scrollTop = 0;
	setSaved("");
	renderCover();
	renderStatus();
	renderText();
}
function readForm() {
	const meta = { ...current.meta };
	for (const key of META_TEXT) meta[key] = $(key).value.trim();
	// 日付の入力途中（空）は、直前の正しい値のまま保存する
	if (!meta.published) meta.published = current.meta.published;
	meta.tags = [
		...new Set(
			$("tags")
				.value.split(/[,、，]/)
				.map((t) => t.trim())
				.filter(Boolean),
		),
	];
	meta.pinned = $("pinned").checked;
	meta.draft = $("draft").checked;
	return meta;
}
function changed() {
	if (!current) return;
	dirty = true;
	setSaved("保存中…");
	$("publish").disabled = false;
	renderText();
	clearTimeout(saveTimer);
	saveTimer = setTimeout(() => flush().catch(() => {}), 800);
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
	const post = current;
	const meta = readForm();
	const body = $("body").value;
	dirty = false;
	try {
		const { rev } = await api("/api/save", {
			json: { name: post.name, meta, body, rev: post.rev },
		});
		// 保存中に選び直したカバー画像は消さない
		Object.assign(post, {
			meta: { ...meta, image: post.meta.image },
			body,
			rev,
		});
		setSaved("このPCに保存済み");
		await refresh();
	} catch (e) {
		dirty = true;
		setSaved(
			e.code === "stale"
				? "保存できません: 別のアプリで変更されています"
				: `保存できません: ${e.message}`,
			true,
		);
		if (
			e.code === "stale" &&
			(await ask(
				"別のアプリでこの記事が変更されました",
				"このアプリでまだ保存していない入力を捨てて、変更後の内容を読み込みますか？",
				"読み込む",
			))
		) {
			dirty = false;
			show(await api(`/api/post?name=${encodeURIComponent(post.name)}`));
			return;
		}
		throw e;
	}
}
let previewFrame = 0;
function renderText() {
	const body = $("body").value;
	$("count").textContent = `${body.replace(/<[^>]+>|\s/g, "").length.toLocaleString()} 文字`;
	const category = $("category").value;
	$("meta-summary").textContent = [
		$("published").value.replaceAll("-", "/"),
		category,
		$("tags").value,
	]
		.filter(Boolean)
		.join(" ・ ");
	cancelAnimationFrame(previewFrame);
	previewFrame = requestAnimationFrame(() => {
		if ($("show-preview").checked && current)
			renderPreview($("preview"), $("title").value, body, current.file);
	});
}
function renderCover() {
	const image = current.meta.image;
	$("cover").hidden = $("cover-clear").hidden = !image;
	$("cover-pick").textContent = image ? "変更" : "画像を選ぶ";
	if (image) $("cover").src = mediaUrl(image, current.file);
}

/* 元に戻す(Ctrl+Z)が効く形で文字を入れる */
function insert(text, start, end) {
	const el = $("body");
	el.focus();
	if (start !== undefined) el.setSelectionRange(start, end);
	if (!document.execCommand("insertText", false, text)) {
		el.setRangeText(text, el.selectionStart, el.selectionEnd, "end");
		changed();
	}
}
function lineRange() {
	const { value, selectionStart: s, selectionEnd: e } = $("body");
	const start = value.lastIndexOf("\n", s - 1) + 1;
	const next = value.indexOf("\n", e);
	return [start, next < 0 ? value.length : next];
}
function prefixLines(prefix) {
	const [s, e] = lineRange();
	const lines = $("body").value.slice(s, e).split("\n");
	const all = lines.every((l) => l.startsWith(prefix));
	insert(lines.map((l) => (all ? l.slice(prefix.length) : prefix + l)).join("\n"), s, e);
}
function wrap(before, after, placeholder) {
	const el = $("body");
	const start = el.selectionStart;
	const selected = el.value.slice(start, el.selectionEnd) || placeholder;
	insert(before + selected + after);
	el.setSelectionRange(start + before.length, start + before.length + selected.length);
}
const commands = {
	heading: () => prefixLines("# "),
	bold: () => wrap("**", "**", "太字"),
	list: () => prefixLines("- "),
	quote: () => prefixLines("> "),
	code() {
		const el = $("body");
		const selected = el.value.slice(el.selectionStart, el.selectionEnd);
		if (selected && !selected.includes("\n")) wrap("`", "`", "");
		else wrap("```\n", "\n```\n", "コード");
	},
	link() {
		const el = $("body");
		const selected = el.value.slice(el.selectionStart, el.selectionEnd);
		if (/^https?:\/\/\S+$/.test(selected)) {
			const at = el.selectionStart + 1;
			insert(`[リンクの文字](${selected})`);
			el.setSelectionRange(at, at + 6);
		} else {
			const at = el.selectionStart + (selected || "リンクの文字").length + 3;
			insert(`[${selected || "リンクの文字"}](https://)`);
			el.setSelectionRange(at, at + 8);
		}
	},
	image: () => pickFile((file) => insertImages([file])),
};

/** Enter で <br> を付けるべき行か（見出し・箇条書き・コードなどは除く） */
function needsBreak() {
	const { value, selectionStart: s, selectionEnd: e } = $("body");
	if (s !== e) return false;
	const before = value.slice(0, s);
	const line = before.slice(before.lastIndexOf("\n") + 1);
	if (!line.trim() || /<br\s*\/?>\s*$/i.test(line)) return false;
	if (/^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||:::|```|~~~|<)/.test(line) || /^( {4}|\t)/.test(line))
		return false;
	return (before.match(/^(```|~~~)/gm) ?? []).length % 2 === 0;
}

/* ---------- 画像 ---------- */
let onPick = null;
function pickFile(callback) {
	onPick = callback;
	$("file").value = "";
	$("file").click();
}
/** 写真は長辺 2000px の WebP にする。軽くなり、撮影場所などの情報も消える */
async function prepareImage(file) {
	const name = (file.name || "image").replace(/\.[^.]+$/, "");
	const generic = !file.name || /^image\.\w+$/.test(file.name);
	const stem = generic ? `image-${Date.now().toString(36)}` : name;
	const ext = { "image/gif": "gif", "image/svg+xml": "svg" }[file.type];
	if (ext) return { filename: `${stem}.${ext}`, blob: file };
	let bitmap;
	try {
		bitmap = await createImageBitmap(file);
	} catch {
		throw new Error(`「${file.name}」は読み込めない画像形式です。JPEG か PNG にしてください。`);
	}
	const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
	const canvas = document.createElement("canvas");
	canvas.width = Math.round(bitmap.width * scale);
	canvas.height = Math.round(bitmap.height * scale);
	canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
	const blob = await new Promise((r) => canvas.toBlob(r, "image/webp", 0.86));
	return {
		filename: `${stem}.${blob.type === "image/webp" ? "webp" : "png"}`,
		blob,
	};
}
async function upload(file) {
	const { filename, blob } = await prepareImage(file);
	const query = new URLSearchParams({ name: current.name, filename });
	return {
		...(await api(`/api/image?${query}`, { body: blob })),
		alt: file.name ? filename.replace(/\.\w+$/, "") : "",
	};
}
async function insertImages(files) {
	const post = current;
	const lines = [];
	for (const file of files) {
		const { ref, alt } = await upload(file);
		lines.push(`![${/^image-/.test(alt) ? "" : alt.replace(/[[\]]/g, "")}](${ref})`);
	}
	if (current !== post) return;
	const el = $("body");
	const before = el.value.slice(0, el.selectionStart);
	insert(
		`${before && !before.endsWith("\n\n") ? (before.endsWith("\n") ? "\n" : "\n\n") : ""}${lines.join("\n\n")}\n\n`,
	);
}
const imagesOf = (transfer) =>
	[...(transfer?.files ?? [])].filter((f) => f.type.startsWith("image/"));

/* ---------- 公開 ---------- */
async function openPublish() {
	await flush();
	const post = summary();
	const { files, problems, meta } = await api("/api/check", {
		json: { name: current.name },
	});
	const isNew = post.status === "new";
	$("publish-form").hidden = false;
	$("publish-steps").hidden = $("publish-done").hidden = $("publish-error").hidden = true;
	$("overwrite").hidden = $("take-remote").hidden = true;
	$("publish-go").hidden = false;
	$("publish-close").textContent = "キャンセル";
	$("publish-heading").textContent = meta.draft
		? "下書きとしてpush"
		: isNew
			? "記事を公開"
			: "更新を公開";
	$("publish-go").textContent = meta.draft ? "下書きをpush" : "公開する";
	$("publish-go").disabled = problems.length > 0 || files.length === 0;
	$("publish-note").textContent = meta.draft
		? `「${meta.title}」を ${state.repo} の ${state.branch} に送ります。サイトには表示されませんが、公開リポジトリならGitHub上では誰でも読めます。`
		: `「${meta.title}」を ${state.repo} の ${state.branch} に送り、サイトに公開します。`;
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
	if (!files.length) $("publish-note").textContent = "公開済みの内容から変更がありません。";
	if (problems.length)
		showPublishError({
			message: `公開する前に直してください。\n${problems.join("\n")}`,
		});
	const known = Boolean(state.name && state.email);
	$("identity").hidden = known;
	for (const [id, value] of [
		["git-name", state.name],
		["git-email", state.email],
	]) {
		$(id).disabled = known;
		$(id).value = value;
	}
	$("publish-dialog").showModal();
}
function showPublishError(e) {
	const box = $("publish-error");
	box.hidden = false;
	box.querySelector("p").textContent = e.message;
	box.querySelector("details").hidden = !e.detail;
	box.querySelector("pre").textContent = e.detail ?? "";
}
let publishing = false;
async function publish(overwrite = false) {
	const message = $("publish-message").value.trim();
	if (publishing || !message) return;
	publishing = true;
	const { draft } = current.meta;
	const identity = $("identity").hidden
		? undefined
		: { name: $("git-name").value, email: $("git-email").value };
	$("publish-error").hidden = true;
	$("publish-form").hidden = true;
	$("publish-steps").hidden = false;
	for (const id of ["overwrite", "take-remote", "publish-go", "publish-close"])
		$(id).hidden = true;
	markStep("fetch");
	try {
		const result = await api("/api/publish", {
			json: { name: current.name, message, overwrite, identity },
		});
		markStep("end");
		$("publish-done").hidden = false;
		$("done-title").textContent = draft ? "下書きをpushしました" : "GitHubへpushしました";
		$("done-note").textContent = draft
			? "サイトには表示されません。"
			: "サイトに反映されるまで数分かかります。";
		$("done-link").hidden = draft;
		$("done-link").href = $("done-link").textContent = result.url;
		$("publish-close").textContent = "閉じる";
	} catch (e) {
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
		await refresh().catch(() => {});
	}
}
function markStep(step) {
	let passed = true;
	for (const li of $("publish-steps").children) {
		if (li.dataset.step === step) passed = false;
		li.className = li.dataset.step === step ? "now" : passed ? "done" : "";
	}
}

async function discard() {
	const post = summary();
	const isNew = post.status === "new";
	const ok = await ask(
		isNew ? "この記事を削除しますか？" : "公開版の内容に戻しますか？",
		isNew
			? `「${post.title}」はまだ公開されていません。記事と、この記事に追加した画像をこのPCから消します。元に戻せません。`
			: `「${post.title}」への、まだ公開していない変更は消えます。元に戻せません。`,
		isNew ? "削除する" : "公開版に戻す",
	);
	if (!ok) return;
	clearTimeout(saveTimer);
	dirty = false;
	await reloadPublished();
}
async function reloadPublished() {
	while (saving) await saving.catch(() => {});
	dirty = false;
	const { name } = current;
	const { removed } = await api("/api/discard", { json: { name } });
	await refresh();
	show(removed ? null : await api(`/api/post?name=${encodeURIComponent(name)}`));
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

/** 操作の失敗を必ず画面に出す */
async function guard(task) {
	try {
		return await task();
	} catch (e) {
		setNotice(e.message);
	}
}

/* ---------- イベント ---------- */
for (const id of [...META_TEXT, "tags", "body"]) $(id).addEventListener("input", changed);
for (const id of ["pinned", "draft"]) $(id).addEventListener("change", changed);
$("search").addEventListener("input", renderList);
$("sync").onclick = () =>
	guard(async () => {
		$("sync").disabled = true;
		try {
			await flush();
			await api("/api/sync", { json: {} });
		} finally {
			$("sync").disabled = false;
		}
	});
$("discard").onclick = () => guard(discard);
$("publish").onclick = () => guard(openPublish);
$("site-preview").onclick = () =>
	guard(async () => {
		const button = $("site-preview");
		const label = button.textContent;
		button.disabled = true;
		button.textContent = "起動中…";
		try {
			await flush();
			const { url } = await api("/api/preview", {
				json: { name: current.name },
			});
			window.open(url, "_blank");
		} finally {
			button.disabled = false;
			button.textContent = label;
		}
	});

for (const button of document.querySelectorAll("[data-cmd]")) {
	button.onmousedown = (e) => e.preventDefault();
	button.onclick = () => commands[button.dataset.cmd]();
}
for (const [id, fallback] of [
	["auto-br", false],
	["show-preview", true],
]) {
	$(id).checked = fallback;
	$(id).addEventListener("change", () => {
		void guard(() => api("/api/prefs", { json: { [id]: $(id).checked } }));
		applyView();
	});
}
function applyView() {
	$("panes").classList.toggle("solo", !$("show-preview").checked);
	renderText();
}

const editor = $("body");
editor.addEventListener("keydown", (e) => {
	// 日本語変換を確定する Enter には反応しない
	if (e.key !== "Enter" || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey) return;
	if (e.shiftKey || ($("auto-br").checked && needsBreak())) {
		e.preventDefault();
		insert("<br>\n");
	}
});
editor.addEventListener("paste", (e) => {
	const files = imagesOf(e.clipboardData);
	if (!files.length || e.clipboardData.types.includes("text/plain")) return;
	e.preventDefault();
	void guard(() => insertImages(files));
});
for (const type of ["dragover", "dragleave", "drop"]) {
	editor.addEventListener(type, (e) => {
		if (!e.dataTransfer?.types.includes("Files")) return;
		e.preventDefault();
		editor.classList.toggle("drop", type === "dragover");
		const files = type === "drop" ? imagesOf(e.dataTransfer) : [];
		if (files.length) void guard(() => insertImages(files));
	});
}
// 枠の外に落とした画像でページが切り替わらないようにする
for (const type of ["dragover", "drop"]) window.addEventListener(type, (e) => e.preventDefault());
editor.addEventListener("scroll", () => {
	const doc = $("preview").contentDocument?.scrollingElement;
	const range = editor.scrollHeight - editor.clientHeight;
	if (doc && range > 0)
		doc.scrollTop = (editor.scrollTop / range) * (doc.scrollHeight - doc.clientHeight);
});

$("file").onchange = () => {
	const [file] = $("file").files;
	if (file && onPick) void guard(() => onPick(file));
};
$("cover-pick").onclick = () =>
	pickFile(async (file) => {
		const post = current;
		const { ref } = await upload(file);
		if (current !== post) return;
		current.meta = { ...current.meta, image: ref };
		renderCover();
		changed();
	});
$("cover-clear").onclick = () => {
	current.meta = { ...current.meta, image: "" };
	renderCover();
	changed();
};

const showNewUrl = () => {
	$("new-url").textContent =
		`公開後のURL: ${state.siteUrl ?? ""}posts/${$("new-slug").value || "…"}/`;
};
$("new").onclick = () => {
	$("new-title").value = "";
	$("new-slug").value = "";
	$("new-error").hidden = true;
	showNewUrl();
	$("new-dialog").showModal();
	$("new-title").focus();
};
$("new-slug").oninput = showNewUrl;
$("new-dialog").querySelector("form").onsubmit = async (e) => {
	e.preventDefault();
	try {
		await flush();
		const post = await api("/api/create", {
			json: { title: $("new-title").value, slug: $("new-slug").value },
		});
		await refresh();
		$("new-dialog").close();
		show(post);
		editor.focus();
	} catch (error) {
		$("new-error").hidden = false;
		$("new-error").textContent = error.message;
	}
};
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
for (const button of document.querySelectorAll("[data-close]"))
	button.onclick = () => button.closest("dialog").close();

window.addEventListener("keydown", (e) => {
	if (!(e.ctrlKey || e.metaKey) || e.altKey || !current || document.querySelector("dialog[open]"))
		return;
	const key = e.key.toLowerCase();
	const action = {
		s: () => guard(flush),
		enter: () => !$("publish").disabled && guard(openPublish),
		b: document.activeElement === editor && commands.bold,
		k: document.activeElement === editor && commands.link,
	}[key];
	if (!action) return;
	e.preventDefault();
	action();
});
window.addEventListener("beforeunload", (e) => {
	if (publishing) {
		e.preventDefault();
		return;
	}
	if (!dirty && !saving) return;
	// 保存が終わってから閉じる
	e.preventDefault();
	flush()
		.then(() => window.close())
		.catch(async (error) => {
			const leave = await ask(
				"保存できていない入力があります",
				`${error.message} このまま閉じると、最後の入力は消えます。`,
				"保存せずに閉じる",
			);
			if (!leave) return;
			clearTimeout(saveTimer);
			dirty = false;
			window.close();
		});
});

const events = new EventSource(`/api/events?token=${token}`);
events.addEventListener("progress", (e) => markStep(JSON.parse(e.data).step));
events.addEventListener("preview", (e) => {
	$("site-preview").textContent =
		JSON.parse(e.data).step === "install" ? "準備中…（初回は数分）" : "起動中…";
});
events.addEventListener("synced", () =>
	guard(async () => {
		await refresh();
		// 取り込みで変わったファイルを開いていて、未保存の入力がなければ表示も更新する
		if (current && !dirty && !saving) {
			const latest = await api(`/api/post?name=${encodeURIComponent(current.name)}`).catch(
				() => null,
			);
			if (latest && !dirty && latest.name === current.name && latest.rev !== current.rev)
				show(latest);
		}
	}),
);

await guard(refresh);
for (const id of ["auto-br", "show-preview"]) {
	if (id in (state.prefs ?? {})) $(id).checked = state.prefs[id];
}
applyView();
