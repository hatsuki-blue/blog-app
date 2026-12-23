# Blog Studio

Astro で作ったブログの記事を書いて、画像を入れて、GitHub に push するまでを 1 つのアプリで行えます。

- **スマホ版**（iPhone・Android）: <https://hatsuki-blue.github.io/blog-app/> を開いて、ホーム画面に追加する → [スマホ版の使い方](#スマホ版)
- **PC 版**（Windows・Mac・Linux）: 下からダウンロードする

# PC 版

## ダウンロード

- **Windows**: [Blog-Studio-Windows.exe](https://github.com/hatsuki-blue/blog-app/releases/latest/download/Blog-Studio-Windows.exe)
- **Mac**（Apple シリコン・Intel 共通）: [Blog-Studio-Mac.dmg](https://github.com/hatsuki-blue/blog-app/releases/latest/download/Blog-Studio-Mac.dmg)
- **Linux**: [Blog-Studio-Linux.AppImage](https://github.com/hatsuki-blue/blog-app/releases/latest/download/Blog-Studio-Linux.AppImage)

ほかに必要なのは [Git](https://git-scm.com/downloads) だけです。Node.js は要りません。

## 入れ方

有料の開発者証明書で署名していないため、最初の 1 回だけ OS の警告が出ます。

### Windows

1. `Blog-Studio-Windows.exe` をダブルクリックする
2. 「Windows によって PC が保護されました」と出たら、「詳細情報」→「実行」を押す
3. デスクトップにできた「Blog Studio」のアイコンから起動する

### Mac

1. `Blog-Studio-Mac.dmg` を開き、「Blog Studio」を「アプリケーション」に入れる
2. 一度開いて警告が出たら閉じ、「システム設定」→「プライバシーとセキュリティ」の「このまま開く」を押す
3. 次からはアイコンを押すだけで起動する

### Linux

`Blog-Studio-Linux.AppImage` に実行の許可を付けて、ダブルクリックする。

## 最初の設定

1. ブログのフォルダーが PC にあれば「フォルダーを選ぶ」。なければ「ユーザー名/リポジトリ名」を入力して GitHub から取得する
2. 初めて公開するときに、コミットに記録する名前とメールアドレスを入力する（Git に設定済みなら出ません）

GitHub へのログインには、PC の Git の認証をそのまま使います。アプリはパスワードやトークンを保存しません。

- **Windows**: Git に付いているログイン画面が自動で開きます
- **Mac / Linux**: ログイン画面は出ないので、先に [GitHub CLI](https://cli.github.com/) を入れて、ターミナルで `gh auth login` を実行してください

## 使い方

1. 「新しい記事」でタイトルと URL 名を決める（URL 名は後から変えられません）
2. 本文を書く。画像は貼り付け・ドロップ・「画像」ボタンで入る
3. 「公開する」を押し、送るファイルを確認して実行する

| 操作 | キー（Mac は Ctrl の代わりに ⌘） |
| --- | --- |
| `<br>` を付けて改行 | Shift + Enter |
| 太字 / リンク | Ctrl + B / Ctrl + K |
| 今すぐ保存 | Ctrl + S |
| 公開の確認を開く | Ctrl + Enter |

- 書いた内容は PC に自動で保存されます。公開するまで push されません。
- 写真は長辺 2000px の WebP に変換し、撮影場所などの情報も消えます。GIF と SVG はそのままです。
- 右のプレビューは簡易表示です。本番と同じ見た目は「実際のサイトで確認」で見られます（初回は準備に数分かかることがあります）。
- 「下書き」にして push した記事はサイトに出ませんが、リポジトリが公開なら GitHub 上では読めます。

# スマホ版

PC も Git も要りません。スマホだけで記事を書いて、GitHub に push できます。
iPhone は iOS 17.5 以降、Android は Chrome 123 以降で動きます。

## 入れ方（スマホ版）

1. スマホで <https://hatsuki-blue.github.io/blog-app/> を開く
2. ホーム画面に追加する
    - **iPhone**: 共有ボタン（□に↑の印。見当たらないときは「…」の中）→「ホーム画面に追加」
    - **Android**: 画面の「ホーム画面に追加」ボタン
3. ホーム画面の「Blog Studio」を押して開き、「GitHub を開く」を押す
4. 「Repository access」で「Only select repositories」を選び、ブログのリポジトリを選んで「Generate token」を押す
5. 表示された `github_pat_` で始まる文字をコピーし、アプリに貼り付けて「接続する」を押す

手順 5 の文字（トークン）は、そのリポジトリに書き込むための鍵です。

- スマホの中だけに保存し、送り先は GitHub（`api.github.com`）だけです。人には見せないでください。
- 90 日で期限が切れます。切れたら「設定」→「トークンを入れ直す」で新しいものに替えます。下書きは残ります。
- スマホをなくしたときは、[GitHub のトークン一覧](https://github.com/settings/personal-access-tokens)で「Blog Studio」を削除すると、書き込めなくなります。

## 使い方（スマホ版）

1. 「＋ 新しい記事」でタイトルと URL 名を決める（URL 名は後から変えられません）
2. 本文を書く。写真は「写真」ボタンで入る
3. カテゴリー・タグ・公開日などは「記事の設定」で決める
4. 「公開する」を押し、送るファイルを確認して実行する

- 改行すると、行の終わりに `<br>` が付きます。要らないときは「改行に \<br>」ボタンを押して切り替えます。
- 書いた内容はスマホに自動で保存されます。電波がなくても書けて、公開するまで push されません。
- 公開していない下書きは、書いたスマホの中にだけあります。PC や別のスマホには出ません。
- 写真は長辺 2000px に縮めて送り、撮影場所などの情報も消えます。iPhone では WebP の代わりに JPEG になります。
- プレビューは簡易表示です。本番と同じ見た目は、公開後のサイトか PC 版で確かめてください。

# しくみと開発

## 公開の仕組み

`main` の最新の状態に、その記事と使っている画像だけを加えたコミットを作って push します。
編集中の他のファイルや、まだ push していないコミットは送りません。force push もしません。
同じ記事が別の場所で更新されていた場合は、上書きする前に確認します。

## 対応するブログ

- 記事が `src/content/posts/*.md` にあり、push 先が `origin` の `main`（スマホ版は、GitHub で既定にしているブランチ）
- 公開後の URL が `<サイトのURL>/posts/<URL名>/`（サイトの URL は `src/config.ts` の `siteURL` から読みます）
- 「実際のサイトで確認」を使うには `pnpm-lock.yaml` が必要

## 開発

```bash
npm install
npm start          # 起動
npm test           # 保存・公開処理のテスト（一時フォルダーの Git だけを使う）
npm run test:app   # アプリを起動して通しでテスト
npm run dist       # この PC 用の配布ファイルを dist/ に作る

npm run mobile       # スマホ版を作って、PC のブラウザーで開けるようにする
npm run test:mobile  # スマホ版を Chrome で通しでテスト（偽の GitHub を使う）
```

### PC 版の公開

新しい版を公開するには、`package.json` の `version` を上げて `main` に push し、GitHub の「Actions」→「Build」→「Run workflow」を押します。
3 つの OS でビルドとテストを行い、すべて通ったら Releases に公開します。

### スマホ版の公開

`main` に push すると、テストのあと GitHub Pages に自動で公開されます。
最初の 1 回だけ、GitHub の「Settings」→「Pages」→「Source」で「GitHub Actions」を選び、「Actions」→「Mobile」→「Run workflow」を押してください。
アプリを入れたスマホには、次に開いたときに「新しい版があります」と出ます。
