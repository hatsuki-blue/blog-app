/** GitHub の API で、リポジトリの読み取りとコミットを行う */
const API = "https://api.github.com";
const TIMEOUT = 90_000;

export class GitHubError extends Error {
	constructor(message, code, detail = "") {
		super(message);
		this.code = code;
		this.detail = detail;
	}
}

export function toBase64(bytes) {
	let text = "";
	// 一度に渡せる引数の数に上限があるので、分けて変換する
	for (let i = 0; i < bytes.length; i += 0x8000)
		text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(text);
}
export const fromBase64 = (text) =>
	Uint8Array.from(atob(text.replace(/\s/g, "")), (c) => c.charCodeAt(0));

/** Git がファイルの内容に付ける番号。GitHub に送る前に、同じ内容かどうかを比べられる */
export async function blobSha(bytes) {
	const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
	const all = new Uint8Array(head.length + bytes.length);
	all.set(head);
	all.set(bytes, head.length);
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", all));
	return [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function explain(status, message = "", headers = new Headers()) {
	const detail = `HTTP ${status}: ${message}`;
	if (status === 401) {
		return new GitHubError(
			"トークンの期限が切れたか、正しくありません。新しいトークンを入れてください。",
			"auth",
			detail,
		);
	}
	if (
		status === 429 ||
		(status === 403 &&
			(headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(message)))
	) {
		return new GitHubError(
			"短い時間に通信しすぎて、GitHub に止められました。しばらく待ってから試してください。",
			"rate-limit",
			detail,
		);
	}
	if (/protected|rule violations|pull request/i.test(message)) {
		return new GitHubError(
			"GitHub 側の設定（ブランチ保護など）で push が拒否されました。",
			"protected",
			detail,
		);
	}
	if (status === 403) {
		return new GitHubError(
			"トークンに、ブログへ書き込む許可がありません。トークンを作るときに、ブログのリポジトリを選び、「Contents」を「Read and write」にしてください。",
			"permission",
			detail,
		);
	}
	if (status === 404) {
		return new GitHubError(
			"ブログのリポジトリが見つかりません。トークンを作るときに、ブログのリポジトリを選んだか確認してください。",
			"not-found",
			detail,
		);
	}
	if (status >= 500) {
		return new GitHubError(
			"GitHub 側で問題が起きています。しばらく待ってから試してください。",
			"server",
			detail,
		);
	}
	return new GitHubError("GitHub への反映に失敗しました。", "github", detail);
}

export function createGitHub({ token, fetch = globalThis.fetch.bind(globalThis) }) {
	async function request(method, path, body) {
		let res, data;
		try {
			res = await fetch(`${API}${path}`, {
				method,
				headers: {
					accept: "application/vnd.github+json",
					authorization: `Bearer ${token}`,
					"x-github-api-version": "2022-11-28",
				},
				body: body && JSON.stringify(body),
				cache: "no-store",
				signal: AbortSignal.timeout(TIMEOUT),
			});
			data = await res.json().catch(() => ({}));
		} catch (e) {
			throw e.name === "TimeoutError"
				? new GitHubError("GitHub との通信が時間切れになりました。", "timeout")
				: new GitHubError(
						"GitHub に接続できません。電波の状態を確認してください。",
						"network",
						String(e.message ?? e),
					);
		}
		if (!res.ok) throw explain(res.status, data.message, res.headers);
		return data;
	}

	/** トークンで使えるリポジトリ（最近 push した順） */
	async function repositories() {
		const list = await request("GET", "/user/repos?sort=pushed&per_page=100");
		return list
			.filter((r) => !r.archived && r.permissions?.push)
			.map((r) => ({ name: r.full_name, branch: r.default_branch }));
	}

	function repository(name, branch) {
		const base = `/repos/${name}`;

		/** ブランチの最新のコミット */
		async function head() {
			const { commit } = await request(
				"GET",
				`${base}/branches/${encodeURIComponent(branch)}`,
			);
			return { commit: commit.sha, tree: commit.commit.tree.sha };
		}

		/** フォルダーがあるか */
		async function has(folder) {
			try {
				await request(
					"GET",
					`${base}/contents/${folder}?ref=${encodeURIComponent(branch)}`,
				);
				return true;
			} catch (e) {
				if (["not-found", "permission"].includes(e.code)) return false;
				throw e;
			}
		}

		/** 全ファイルの一覧 (パス -> 内容の番号) */
		async function files(tree) {
			const data = await request("GET", `${base}/git/trees/${tree}?recursive=1`);
			if (data.truncated)
				throw new GitHubError(
					"リポジトリのファイルが多すぎて、一覧を読めません。",
					"too-large",
				);
			return new Map(data.tree.filter((e) => e.type === "blob").map((e) => [e.path, e.sha]));
		}

		const blob = async (sha) =>
			fromBase64((await request("GET", `${base}/git/blobs/${sha}`)).content);

		const upload = async (bytes) =>
			(
				await request("POST", `${base}/git/blobs`, {
					content: toBase64(bytes),
					encoding: "base64",
				})
			).sha;

		/**
		 * head の上に、entries (パス -> 送信済みの内容の番号) だけを加えたコミットを作って push する。
		 * その間に main が進んでいたら code: "moved" で止まる（force push はしない）
		 */
		async function commit(tip, entries, message) {
			const tree = await request("POST", `${base}/git/trees`, {
				base_tree: tip.tree,
				tree: [...entries].map(([path, sha]) => ({
					path,
					sha,
					mode: "100644",
					type: "blob",
				})),
			});
			const made = await request("POST", `${base}/git/commits`, {
				message,
				tree: tree.sha,
				parents: [tip.commit],
			});
			try {
				await request(
					"PATCH",
					`${base}/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
					{ sha: made.sha, force: false },
				);
			} catch (e) {
				if (/fast.?forward|HTTP 409/i.test(e.detail)) e.code = "moved";
				throw e;
			}
			return { commit: made.sha, tree: tree.sha };
		}

		/** 書き込みの許可があるかを確かめる。送った内容はどこからも使われないので、記事には影響しない */
		const checkWritable = () => upload(new TextEncoder().encode("\n"));

		return { name, branch, head, has, files, blob, upload, commit, checkWritable };
	}

	return { repositories, repository };
}
