# 配信開始のTelegram通知

## 1. Telegramの準備
1. Telegramで @BotFather を開き /newbot でBotを作る → 出てくるトークンを控える
2. 作ったBotに何か1通メッセージを送る
3. ブラウザで https://api.telegram.org/bot<トークン>/getUpdates を開き、"chat":{"id": の数字（チャットID）を控える

## 2. Cloudflareに見張り役を作る
1. Workers & Pages → 作成 → Worker（名前は stream-notifier など）→ デプロイ
2. 「コードを編集」で worker.js の中身を全部貼り付けて保存
3. 設定 → 変数とシークレット に追加
   - シークレット: YT_API_KEY（ページと同じキー）、TELEGRAM_BOT_TOKEN、TELEGRAM_CHAT_ID
   - 変数: SITE_URL（配信予定ページのURL。末尾の / なし）
   - 変数（任意）: NOTIFY_BEFORE_MIN = 15 → 「始まる15分前」も通知。入れなければ開始時のみ
4. 設定 → バインディング → KV名前空間を追加（変数名 NOTIFIED。KVは新規作成）
5. 設定 → トリガー → Cronトリガー → */15 * * * *（15分おき。チャンネルが多いので5分おきにはしない）

## 3. 動作確認
WorkerのURL/test を開くとテスト通知が届く。

## 仕様
- 同じ配信で通知は1回だけ（KVに3日間記憶）
- 初回だけ、すでに配信中のものがあればそれも通知される
- 見るチャンネルは配信予定ページの channels.json と共通
- 無料枠の目安: 15分おき・チャンネル36件で1日約4,700ユニット（上限1万）。ページを開く分（1回約50〜70ユニット）も同じ枠を使います
