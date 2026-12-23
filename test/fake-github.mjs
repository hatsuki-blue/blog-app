/** テスト用の偽の GitHub。本物と同じ形で答え、リポジトリの中身はメモリーに持つ */
import { createHash } from "node:crypto";

const sha = (type, data) =>
	createHash("sha1").update(`${type} ${data.length}\0`).update(data).digest("hex");

export function createFakeGitHub({ files, token = "github_pat_test", name = "me/my-blog" }) {
	const blobs = new Map();
	const trees = new Map();
	const commits = new Map();
	const requests = [];
	const put = (data) => {
		const id = sha("blob", data);
		blobs.set(id, data);
		return id;
	};
	const putTree = (entries) => {
		const id = sha("tree", Buffer.from(JSON.stringify([...entries].sort())));
		trees.set(id, new Map(entries));
		return id;
	};
	const putCommit = (commit) => {
		const id = sha("commit", Buffer.from(JSON.stringify(commit) + commits.size));
		commits.set(id, commit);
		return id;
	};
	let head = putCommit({
		message: "init",
		tree: putTree(Object.entries(files).map(([p, text]) => [p, put(Buffer.from(text))])),
		parents: [],
	});

	const fake = {
		token,
		requests,
		writable: true,
		offline: false,
		/** 応答する前に割り込む処理。(method, path) を受け取り、応答を返すと置き換わる */
		before: null,
		/** 書き込みは済ませたあと、返事だけを届けない要求 */
		dropReply: null,
		get commit() {
			return commits.get(head);
		},
		get paths() {
			return [...trees.get(commits.get(head).tree).keys()].sort();
		},
		read(path) {
			return blobs.get(trees.get(commits.get(head).tree).get(path));
		},
		count: () => commits.size,
		/** 別の場所からの push */
		push(changes, message = "別の場所から") {
			const entries = new Map(trees.get(commits.get(head).tree));
			for (const [path, text] of Object.entries(changes))
				if (text === null) entries.delete(path);
				else entries.set(path, put(Buffer.from(text)));
			head = putCommit({ message, tree: putTree(entries), parents: [head] });
		},
		/** @returns {{status: number, body: object}} */
		handle(method, url, auth, json) {
			const path = new URL(url).pathname + new URL(url).search;
			requests.push(`${method} ${path}`);
			const replaced = fake.before?.(method, path);
			if (replaced) return replaced;
			const ok = (body, status = 200) => ({ status, body });
			const fail = (status, message) => ({ status, body: { message } });
			if (auth !== `Bearer ${fake.token}`) return fail(401, "Bad credentials");
			if (method !== "GET" && !fake.writable)
				return fail(403, "Resource not accessible by personal access token");
			if (path.startsWith("/user/repos"))
				return ok([
					{
						full_name: "me/other",
						default_branch: "main",
						permissions: { push: true },
					},
					{ full_name: name, default_branch: "main", permissions: { push: true } },
				]);
			if (!path.startsWith(`/repos/${name}/`)) return fail(404, "Not Found");
			const rest = path.slice(`/repos/${name}/`.length);
			const current = trees.get(commits.get(head).tree);
			if (rest.startsWith("contents/")) {
				const folder = rest.slice("contents/".length).split("?")[0];
				return [...current.keys()].some((p) => p.startsWith(`${folder}/`))
					? ok([])
					: fail(404, "Not Found");
			}
			if (rest === "branches/main")
				return ok({
					commit: { sha: head, commit: { tree: { sha: commits.get(head).tree } } },
				});
			if (method === "GET" && rest.startsWith("git/trees/")) {
				const tree = trees.get(rest.slice("git/trees/".length).split("?")[0]);
				return ok({
					truncated: false,
					tree: [
						{ path: "src", type: "tree", sha: "0" },
						...[...tree].map(([p, id]) => ({ path: p, type: "blob", sha: id })),
					],
				});
			}
			if (method === "GET" && rest.startsWith("git/blobs/")) {
				const data = blobs.get(rest.slice("git/blobs/".length));
				if (!data) return fail(404, "Not Found");
				// 本物は 60 文字ごとに改行を入れて返す
				const content = data.toString("base64").replace(/.{60}/g, "$&\n");
				return ok({ content, encoding: "base64" });
			}
			if (rest === "git/blobs")
				return ok({ sha: put(Buffer.from(json.content, "base64")) }, 201);
			if (rest === "git/trees") {
				const entries = new Map(trees.get(json.base_tree));
				for (const e of json.tree) {
					if (!blobs.has(e.sha)) return fail(422, "tree.sha is not a valid blob");
					entries.set(e.path, e.sha);
				}
				return ok({ sha: putTree(entries) }, 201);
			}
			if (rest === "git/commits") return ok({ sha: putCommit(json) }, 201);
			if (method === "PATCH" && rest === "git/refs/heads/main") {
				if (json.force) throw new Error("force push しようとした");
				if (!commits.get(json.sha).parents.includes(head))
					return fail(422, "Update is not a fast forward");
				head = json.sha;
				return ok({ object: { sha: head } });
			}
			return fail(404, "Not Found");
		},
		/** アプリに渡す fetch の代わり */
		fetch: async (url, { method, headers, body }) => {
			if (fake.offline) throw new TypeError("Failed to fetch");
			const reply = fake.handle(method, url, headers.authorization, body && JSON.parse(body));
			if (fake.dropReply?.(method, new URL(url).pathname))
				throw new TypeError("Failed to fetch");
			return new Response(JSON.stringify(reply.body), { status: reply.status });
		},
	};
	return fake;
}
