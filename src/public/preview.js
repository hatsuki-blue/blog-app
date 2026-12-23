/**
 * 執筆用の簡易プレビュー。PC 版とスマホ版の両方で使う。
 * iframe は sandbox（スクリプト禁止）なので、本文に HTML が混ざっていても実行されない。
 */
import { marked } from "/vendor/marked.js";

const STYLE = `
:root{color-scheme:light dark}
body{margin:0;padding:20px 24px 60px;font:16px/1.8 system-ui,-apple-system,"Segoe UI","Hiragino Sans","Yu Gothic UI","Noto Sans JP",sans-serif;color:light-dark(#2b3340,#d9e0ea);overflow-wrap:anywhere}
h1,h2,h3,h4{line-height:1.4;margin:1.6em 0 .6em;color:light-dark(#141a23,#f0f4fa)}
h1{font-size:1.6em}h2{font-size:1.35em}h3{font-size:1.15em}
.post-title{font-size:1.9em;margin:0 0 .8em;padding-bottom:.4em;border-bottom:1px solid light-dark(#d5dde9,#2a3340)}
a{color:light-dark(#2f62bf,#7fb0ff)}img{max-width:100%;height:auto;border-radius:10px}
blockquote{margin:1em 0;padding:.2em 1em;border-left:4px solid light-dark(#9db9e8,#3f5f94);color:light-dark(#5a6678,#98a5b7)}
.note{margin:1em 0;padding:.6em 1em;border-radius:10px;background:light-dark(#eef4fe,#1b2636)}
.note>b:first-child{color:light-dark(#2f62bf,#7fb0ff)}
code{font:.9em ui-monospace,Consolas,Menlo,monospace;background:light-dark(#eef2f8,#222b37);padding:.1em .35em;border-radius:5px}
pre{background:light-dark(#eef2f8,#10161e);padding:14px 16px;border-radius:10px;overflow-x:auto}pre code{background:none;padding:0}
table{border-collapse:collapse}td,th{border:1px solid light-dark(#d5dde9,#2a3340);padding:6px 12px}
hr{border:0;border-top:1px solid light-dark(#d5dde9,#2a3340)}`;

const escape = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const NOTE = "note|tip|important|warning|caution";

/** サイトの囲み記法 (:::note と > [!NOTE]) をおおまかに再現する */
function notes(markdown) {
	return markdown
		.replace(
			new RegExp(
				`^:::(${NOTE})(?:\\[([^\\]\\n]*)\\])?[ \\t]*\\n([\\s\\S]*?)^:::[ \\t]*$`,
				"gim",
			),
			(_, type, title, text) =>
				`<div class="note"><b>${escape(title || type.toUpperCase())}</b>\n\n${text}\n\n</div>\n`,
		)
		.replace(
			new RegExp(`^> ?\\[!(${NOTE})\\][ \\t]*\\n((?:^>.*(?:\\n|$))*)`, "gim"),
			(_, type, text) =>
				`<div class="note"><b>${type.toUpperCase()}</b>\n\n${text.replace(/^> ?/gm, "")}\n\n</div>\n\n`,
		);
}

/** imageUrl は、記事に書かれた画像パスを表示用の URL に変える関数 */
export function renderPreview(frame, title, markdown, imageUrl) {
	const doc = frame.contentDocument;
	if (!doc.getElementById("post")) {
		doc.head.innerHTML = `<base target="_blank"><style>${STYLE}</style>`;
		doc.body.innerHTML = '<h1 class="post-title"></h1><div id="post"></div>';
	}
	doc.querySelector(".post-title").textContent = title;

	// 画像の参照先を差し替えてから表示する（相対パスのまま読み込ませない）
	const parsed = new DOMParser().parseFromString(
		marked.parse(notes(markdown), { gfm: true }),
		"text/html",
	);
	for (const img of parsed.querySelectorAll("img[src]")) {
		img.setAttribute("src", imageUrl(img.getAttribute("src")));
	}
	doc.getElementById("post").replaceChildren(...parsed.body.childNodes);
}

/** 記事内の画像パスを、PC 版のサーバーが配信する URL に変える */
export function mediaUrl(ref, file) {
	if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(ref)) return ref;
	if (ref.startsWith("/")) return `/media/public${ref}`;
	return new URL(ref, `http://x/media/${file}`).pathname;
}
