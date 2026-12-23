/** 記事に入れる画像の下ごしらえ。PC 版とスマホ版の両方で使う */
const MAX_SIDE = 2000;

const toBlob = (canvas, type, quality) =>
	new Promise((resolve) => canvas.toBlob(resolve, type, quality));

function hasTransparency(context, { width, height }) {
	const { data } = context.getImageData(0, 0, width, height);
	for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true;
	return false;
}

/** 写真は長辺 2000px の WebP にする。軽くなり、撮影場所などの情報も消える */
export async function prepareImage(file) {
	// 貼り付けた画像や iPhone の写真は、どれも image.jpg のような同じ名前になる
	const generic = !file.name || /^image\.\w+$/i.test(file.name);
	const stem = generic
		? `image-${Date.now().toString(36)}`
		: file.name.replace(/\.[^.]+$/, "") || "image";
	const result = (blob, ext) => ({
		filename: `${stem}.${ext}`,
		blob,
		alt: generic ? "" : stem.replace(/[[\]]/g, ""),
	});
	const keep = { "image/gif": "gif", "image/svg+xml": "svg" }[file.type];
	if (keep) return result(file, keep);

	const image = new Image();
	image.src = URL.createObjectURL(file);
	try {
		await image.decode();
		const scale = Math.min(1, MAX_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
		const canvas = document.createElement("canvas");
		canvas.width = Math.round(image.naturalWidth * scale);
		canvas.height = Math.round(image.naturalHeight * scale);
		const context = canvas.getContext("2d");
		context.drawImage(image, 0, 0, canvas.width, canvas.height);
		const webp = await toBlob(canvas, "image/webp", 0.86);
		if (webp?.type === "image/webp") return result(webp, "webp");
		// Safari は WebP で保存できない。写真を PNG にすると何倍も重くなるので JPEG にする
		return hasTransparency(context, canvas)
			? result(await toBlob(canvas, "image/png"), "png")
			: result(await toBlob(canvas, "image/jpeg", 0.86), "jpg");
	} catch {
		throw new Error(
			`「${file.name || "画像"}」は読み込めない画像形式です。JPEG か PNG にしてください。`,
		);
	} finally {
		URL.revokeObjectURL(image.src);
	}
}
