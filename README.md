# 配信予定ボード（YouTube）

YouTube Data API で、指定チャンネルの「配信中・配信予定・終了（24時間以内）」を出すページです。

## 構成
- public/index.html … 画面
- public/channels.json … 見たいチャンネルの一覧（@ハンドル か UCから始まるID）
- src/index.js … YouTube APIを呼ぶ中継（Worker。リロードのたびに最新を取得）
- wrangler.jsonc … Cloudflare Workers の設定
- 環境変数 YT_API_KEY … YouTube Data API v3 のキー（Cloudflare側に保存。ファイルには書かない）

## 公開手順
1. GitHubに新しいリポジトリを作り、この中身を全部アップロード
2. Cloudflare の Workers & Pages で「Gitに接続」→ そのリポジトリを選ぶ（デプロイコマンドは npx wrangler deploy のままでOK）
3. Worker の 設定 → 変数とシークレット に YT_API_KEY を追加（種類は「シークレット」）
4. 再デプロイして、発行されたURLを開く

## APIキーの作り方（無料）
1. Google Cloud Console で新しいプロジェクトを作る
2. 「YouTube Data API v3」を有効にする
3. 認証情報 → APIキーを作成
4. 「APIの制限」で YouTube Data API v3 だけに絞る

## 注意
- 取得数は各チャンネルの直近15本のアップロード一覧から探します。メンバー限定の予約枠などは出ないことがあります。
- 1回の読み込みで使う無料枠はチャンネル数×約1.3ユニット。1日1万ユニットまでなので、36チャンネルだと1回約50〜70ユニットなので、通知なしで1日150回ほど開けます（通知機能の分も同じ枠を使います）。


## チャンネルの種類（channels.json）
- 通常: `{"handle":"@xxx","name":"名前"}` … ライブ・予定・動画・歌をすべて取得（今までどおり）
- 歌だけ: `{"handle":"@xxx","name":"名前","songOnly":true}` … 歌枠・歌ってみた・新曲/オリジナル曲（題名にMV・新曲などを含むもの）だけを取得。ほかのライブや動画は表示も通知もしない
