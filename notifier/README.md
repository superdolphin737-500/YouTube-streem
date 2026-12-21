# 配信開始・歌枠の枠立て通知（Cloudflare側で検知、Museで表示）

検知処理はすべてCloudflare側で行い、Museはイベント一覧を読んで表示するだけ。

## 構成
- `youtube-streem` Worker（配信予定ボード本体。YT_API_KEY はここにだけ置く）
- `stream-notifier` Worker（このフォルダの worker.js）
  - Cron `*/15 * * * *`（15分おき）で、サービスバインディング `BOARD` 経由で
    youtube-streem の `/api/streams` を10チャンネルずつ呼ぶ
  - 配信開始（全チャンネル）と歌枠の枠立て（待機枠が立った時点）を検知し、
    通知済みIDとイベント一覧をKV `NOTIFIED` に保存する
  - 初回は現在の状態を基準として記録するだけで、まとめて通知しない
- Muse側は5分ごとに `/events` を読んで、新しいイベントだけをチャットに出す

## 新曲・オリジナル曲・歌ってみた（ライブ除く）
- 別のCron `0 0,12 * * *`（日本時間の9:00と21:00の1日2回）で検知する。YouTube APIの消費は1日約120ユニットで済む
- 投稿が7日以内で、題名に「歌ってみた」「cover」、または「MV」「新曲」「オリジナル曲」などが入る動画が対象（ライブ配信は対象外）
- 新しく見つかったものだけ `/events` に `type: "release"`（`kind` は `original` か `cover`）で追加。TelegramにもMuse用にも同じ形で出る
- 初回は現在の状態を基準として記録するだけで、まとめて通知しない
- Cloudflareのダッシュボードで、`stream-notifier` のCronトリガーに `0 0,12 * * *` を**追加**する（15分おきのCronはそのまま）

## エンドポイント
- `GET /events` … 通知イベント一覧（要 `Authorization: Bearer <EVENT_TOKEN>`）
- `GET /run` … 手動で1回検知を回す（要トークン。動作確認用）
- `GET /releases` … 新曲・オリジナル曲・歌ってみた（7日以内）の一覧JSON（認証なし）
- `GET /run-releases` … 手動で新曲検知を1回回す（要トークン）
- `GET /songs` … 歌枠・歌ってみた一覧JSON（認証なし）
- `GET /test` … Telegramテスト通知（要トークン。Telegram未設定なら何もしない）

## 必要なバインディング・シークレット
- KV: `NOTIFIED`
- サービスバインディング: `BOARD` → `youtube-streem`
- シークレット: `EVENT_TOKEN`
- 任意シークレット: `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID`（設定するとTelegramにも送る）

## 無料枠の目安
- 15分おきは「配信の検知だけ」（動画・新曲は取らない）、動画・新曲は半日ごと（JST 9:00/21:00）に全部取り直して保存します。
- 一度解決した@ハンドルはチャンネルIDとしてKV `resolved` に覚えるので、15分おきの実行は1チャンネル約1ユニット。「動画だけ」のチャンネルは15分おきの対象外。
- 77チャンネルで約80ユニット/回、1日約7,800ユニット（上限10,000）。
  ページ表示分も同じ枠を使う。Muse側の `/events` 読み取りはYouTube API枠を使わない。
- channels.json のチャンネル数が増えたら、worker.js の `CHANNELS` も増やす。
