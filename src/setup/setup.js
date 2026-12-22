const { studio } = window;
const $ = (id) => document.getElementById(id);
const buttons = () => document.querySelectorAll("button, input");

function show(id, text) {
	$(id).hidden = !text;
	$(id).textContent = text;
}

/** 二重に押せないようにして実行し、失敗したら理由を出す */
async function run(progress, task) {
	show("error", "");
	show("progress", progress);
	for (const el of buttons()) el.disabled = true;
	try {
		await task();
	} catch (e) {
		show("error", e.message);
	} finally {
		show("progress", "");
		for (const el of buttons()) el.disabled = false;
	}
}

let documents = "";
const refresh = () =>
	run("", async () => {
		const status = await studio.status();
		documents = status.documents;
		$("no-git").hidden = status.git;
		$("choices").hidden = !status.git;
		$("git-note").textContent =
			status.platform === "darwin"
				? "「コマンドライン・デベロッパツール」のインストール画面が出たら「インストール」を押してください。終わったら「もう一度確認」を押します。"
				: "インストール中の選択肢は、すべて初期設定のままで大丈夫です。終わったら「もう一度確認」を押します。";
		show(
			"missing",
			status.missing ? `前回のフォルダーを開けませんでした: ${status.missing}` : "",
		);
		showTarget();
	});

function showTarget() {
	const name = $("repository")
		.value.trim()
		.replace(/\/+$/, "")
		.replace(/\.git$/, "")
		.split(/[/:]/)
		.pop();
	$("target").textContent = `保存先: ${documents} の中の「${name || "リポジトリ名"}」フォルダー`;
}

$("repository").oninput = showTarget;
$("choose").onclick = () => run("開いています…", studio.choose);
$("clone").onsubmit = (e) => {
	e.preventDefault();
	void run(
		"GitHubから取得しています…（数分かかることがあります。ログイン画面が出たら、GitHubにログインしてください）",
		() => studio.clone($("repository").value),
	);
};
$("git-page").onclick = () => run("", studio.openGitPage);
$("retry").onclick = refresh;
await refresh();
