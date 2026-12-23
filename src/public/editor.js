/** 本文の入力欄に、書式ボタンと改行の補助を付ける。PC 版とスマホ版の両方で使う */

/** Enter で <br> を付けるべき行か（見出し・箇条書き・コードなどは除く） */
export function needsBreak(before) {
	const line = before.slice(before.lastIndexOf("\n") + 1);
	if (!line.trim() || /<br\s*\/?>\s*$/i.test(line)) return false;
	if (/^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||:::|```|~~~|<)/.test(line) || /^( {4}|\t)/.test(line))
		return false;
	return (before.match(/^(```|~~~)/gm) ?? []).length % 2 === 0;
}

export function createEditor(el, { changed }) {
	const selected = () => el.value.slice(el.selectionStart, el.selectionEnd);

	/* 元に戻す(Ctrl+Z)が効く形で文字を入れる */
	function insert(text, start, end) {
		el.focus();
		if (start !== undefined) el.setSelectionRange(start, end);
		if (!document.execCommand("insertText", false, text)) {
			el.setRangeText(text, el.selectionStart, el.selectionEnd, "end");
			changed();
		}
	}
	function prefixLines(prefix) {
		const { value, selectionStart, selectionEnd } = el;
		const start = value.lastIndexOf("\n", selectionStart - 1) + 1;
		const next = value.indexOf("\n", selectionEnd);
		const end = next < 0 ? value.length : next;
		const lines = value.slice(start, end).split("\n");
		const all = lines.every((l) => l.startsWith(prefix));
		insert(
			lines.map((l) => (all ? l.slice(prefix.length) : prefix + l)).join("\n"),
			start,
			end,
		);
	}
	function wrap(before, after, placeholder) {
		const start = el.selectionStart;
		const text = selected() || placeholder;
		insert(before + text + after);
		el.setSelectionRange(start + before.length, start + before.length + text.length);
	}

	return {
		insert,
		/** カーソルの場所に、前後を 1 行空けて入れる */
		insertBlock(text) {
			const before = el.value.slice(0, el.selectionStart);
			const gap =
				!before || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
			insert(`${gap}${text}\n\n`);
		},
		needsBreak: () =>
			el.selectionStart === el.selectionEnd &&
			needsBreak(el.value.slice(0, el.selectionStart)),
		commands: {
			heading: () => prefixLines("# "),
			bold: () => wrap("**", "**", "太字"),
			list: () => prefixLines("- "),
			quote: () => prefixLines("> "),
			code() {
				const text = selected();
				if (text && !text.includes("\n")) wrap("`", "`", "");
				else wrap("```\n", "\n```\n", "コード");
			},
			link() {
				const text = selected();
				if (/^https?:\/\/\S+$/.test(text)) {
					const at = el.selectionStart + 1;
					insert(`[リンクの文字](${text})`);
					el.setSelectionRange(at, at + 6);
				} else {
					const at = el.selectionStart + (text || "リンクの文字").length + 3;
					insert(`[${text || "リンクの文字"}](https://)`);
					el.setSelectionRange(at, at + 8);
				}
			},
		},
	};
}
