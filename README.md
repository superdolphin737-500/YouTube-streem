# 配信予定ボード（YouTube）

YouTube Data API で、指定チャンネルの「配信中・配信予定・終了（24時間以内）」を出すページです。

## 構成
- public/index.html … 画面
- public/channels.json … 見たいチャンネルの一覧（@ハンドル か UCから始まるID）
- functions/api/streams.js … YouTube APIを呼ぶ中継（結果を10分キャッシュ）
- 環境変数 YT_API_KEY … YouTube Data API v3 のキー（Cloudflare側に保存。ファイルには書かない）

## 公開手順
1. GitHubに新しいリポジトリを作り、この中身を全部アップロード
2. Cloudflare Pages で「Gitに接続」→ そのリポジトリを選ぶ
   - ビルドコマンド: なし（空）
   - 出力ディレクトリ: public
3. Pagesの設定 → 環境変数 に YT_API_KEY を追加（シークレット）
4. 再デプロイして、発行されたURLを開く

## APIキーの作り方（無料）
1. Google Cloud Console で新しいプロジェクトを作る
2. 「YouTube Data API v3」を有効にする
3. 認証情報 → APIキーを作成
4. 「APIの制限」で YouTube Data API v3 だけに絞る

## 注意
- 取得数は各チャンネルの直近15本のアップロード一覧から探します。メンバー限定の予約枠などは出ないことがあります。
- 1回の更新で使う無料枠はチャンネル数×約2ユニット。10分キャッシュなので、数十人でも1日1万ユニットに収まります。
