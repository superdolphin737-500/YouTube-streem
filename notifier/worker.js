// 配信開始をTelegramに通知する見張り役（Cloudflare Workers + Cron）
// 必要なもの:
//   シークレット: YT_API_KEY / TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID
//   変数:        SITE_URL（配信予定ページのURL。channels.json を読むため。末尾スラッシュなし）
//                SONG_ONLY（任意。1にすると歌枠・歌ってみただけ通知）
//                NOTIFY_BEFORE_MIN（任意。「始まる◯分前」も通知したいときだけ。例 15。空か0で無効）
//   KV:          NOTIFIED（通知済みの配信IDを覚えておく）

const API = "https://www.googleapis.com/youtube/v3";
const TTL = 3 * 24 * 3600; // 通知済みの記憶は3日

// 歌枠・歌ってみた系のタイトル判定（ページ側と同じ）
const SONG_RE = /歌枠|歌ってみた|歌みた|うたってみた|歌配信|うた枠|うたわく|カラオケ|karaoke|singing|cover|covered|【歌】|\[歌\]|弾き語り|歌唱/i;
const NEW_SONG_HOURS = 24; // 初回に古い動画を一気に通知しないよう、投稿から24時間以内だけ

async function yt(path, params, key) {
  const url = new URL(`${API}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("key", key);
  const res = await fetch(url);
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  return data;
}

async function uploadsOf(entry, env) {
  const raw = typeof entry === "string" ? entry : entry.handle || entry.id;
  if (!raw) throw new Error("チャンネル指定が空です");
  if (/^UC[\w-]{22}$/.test(raw)) return "UU" + raw.slice(2);
  const handle = raw.startsWith("@") ? raw : "@" + raw;
  const cacheKey = "uploads:" + handle;
  const cached = await env.NOTIFIED.get(cacheKey);
  if (cached) return cached;
  const data = await yt("channels", { part: "contentDetails", forHandle: handle }, env.YT_API_KEY);
  const id = data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!id) throw new Error("見つかりません: " + handle);
  await env.NOTIFIED.put(cacheKey, id, { expirationTtl: 30 * 24 * 3600 });
  return id;
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function telegram(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN) return; // Telegramを使わない場合は何もしない
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, parse_mode: "HTML" }),
  });
  if (!res.ok) throw new Error("Telegram送信失敗: " + (await res.text()));
}

const state0 = (v) => v.snippet.liveBroadcastContent;

async function run(env) {
  const siteRes = await fetch(`${env.SITE_URL}/channels.json`);
  const channels = await siteRes.json();

  const ids = [];
  await Promise.all(
    channels.map(async (entry) => {
      try {
        const uploads = await uploadsOf(entry, env);
        const list = await yt("playlistItems", { part: "contentDetails", playlistId: uploads, maxResults: "15" }, env.YT_API_KEY);
        for (const it of list.items || []) ids.push(it.contentDetails.videoId);
      } catch (e) {
        console.log("channel error", String(e.message || e));
      }
    })
  );

  const unique = [...new Set(ids)];
  const videos = [];
  for (let i = 0; i < unique.length; i += 50) {
    const data = await yt("videos", { part: "snippet,liveStreamingDetails", id: unique.slice(i, i + 50).join(",") }, env.YT_API_KEY);
    videos.push(...(data.items || []));
  }

  const before = Number(env.NOTIFY_BEFORE_MIN || 0);
  const now = Date.now();
  const fmt = new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hour12: false });

  const feed = [];
  for (const v of videos) {
    const song = SONG_RE.test(v.snippet.title);
    // 歌ってみた（通常動画）の新着
    if (!v.liveStreamingDetails) {
      const pub = v.snippet.publishedAt ? new Date(v.snippet.publishedAt).getTime() : 0;
      if (song && now - pub < NEW_SONG_HOURS * 3600000) {
        feed.push({ type: "cover", id: v.id, channel: v.snippet.channelTitle, title: v.snippet.title, at: v.snippet.publishedAt, url: `https://www.youtube.com/watch?v=${v.id}` });
        const key = "cover:" + v.id;
        if (!(await env.NOTIFIED.get(key))) {
          await telegram(env, `🎵 歌ってみた投稿\n<b>${esc(v.snippet.channelTitle)}</b>\n${esc(v.snippet.title)}\nhttps://www.youtube.com/watch?v=${v.id}`);
          await env.NOTIFIED.put(key, "1", { expirationTtl: TTL });
        }
      }
      continue;
    }
    if (song && (state0(v) === "live" || state0(v) === "upcoming")) {
      const d = v.liveStreamingDetails;
      feed.push({ type: state0(v), id: v.id, channel: v.snippet.channelTitle, title: v.snippet.title, at: d.actualStartTime || d.scheduledStartTime || null, url: `https://www.youtube.com/watch?v=${v.id}` });
    }
    // SONG_ONLY=1 なら歌以外の配信は通知しない
    if (env.SONG_ONLY === "1" && !song) continue;
    const mark = song ? "🎤歌枠 " : "";
    const state = v.snippet.liveBroadcastContent;
    const link = `https://www.youtube.com/watch?v=${v.id}`;
    const head = `<b>${esc(v.snippet.channelTitle)}</b>\n${esc(v.snippet.title)}\n${link}`;

    if (state === "live") {
      const key = "live:" + v.id;
      if (await env.NOTIFIED.get(key)) continue;
      await telegram(env, `${mark}🔴 配信開始\n${head}`);
      await env.NOTIFIED.put(key, "1", { expirationTtl: TTL });
    } else if (state === "upcoming" && before > 0) {
      const start = new Date(v.liveStreamingDetails.scheduledStartTime).getTime();
      const diffMin = (start - now) / 60000;
      const key = "pre:" + v.id;
      if (diffMin > 0 && diffMin <= before && !(await env.NOTIFIED.get(key))) {
        await telegram(env, `${mark}⏰ ${fmt.format(new Date(start))} 開始予定（あと約${Math.ceil(diffMin)}分）\n${head}`);
        await env.NOTIFIED.put(key, "1", { expirationTtl: TTL });
      }
    }
  }
  // 歌枠・歌ってみただけの一覧を保存（/songs で取り出せる。Museなどから読む用）
  await env.NOTIFIED.put("songfeed", JSON.stringify({ updatedAt: new Date().toISOString(), items: feed }));
}
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(run(env).catch((e) => console.log("run error", String(e.message || e))));
  },
  // ブラウザで開くと動作確認用のテスト通知が飛ぶ（/test）
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/test") {
      await telegram(env, "✅ 配信通知のテストです");
      return new Response("テスト通知を送りました");
    }
    if (new URL(request.url).pathname === "/songs") {
      const raw = (await env.NOTIFIED.get("songfeed")) || '{"updatedAt":null,"items":[]}';
      return new Response(raw, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
    }
    return new Response("stream-notifier");
  },
};
