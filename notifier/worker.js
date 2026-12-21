// 配信開始・歌枠の枠立てを検知して、通知イベントをKVにためる見張り役
// （Cloudflare Workers + Cron。表示はMuse側が /events を読んで出す）
//
// 構成:
//   BOARD    … youtube-streem Worker へのサービスバインディング。
//              /api/streams を10チャンネルずつ呼ぶので、YT_API_KEY は
//              youtube-streem 側のシークレットをそのまま使い、ここには置かない。
//   NOTIFIED … KV。通知済みID・イベント一覧・歌枠一覧を保存する。
//   EVENT_TOKEN（シークレット）… /events と /run の認証用。
//   TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID（任意）… 設定するとTelegramにも送る。
//
// Cron は */15 * * * *（15分おき）。47チャンネル全件で約59ユニット/回、
// 1日約5,700ユニット（上限10,000。ページ表示分と合わせて使う）。

const TTL = 3 * 24 * 3600; // 通知済みの記憶は3日
const CHUNK = 10; // /api/streams は1回に最大10チャンネル
const CHANNELS = 47; // channels.json の件数。増えたらここも増やす（多めでも空振りするだけ）

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

async function telegram(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, parse_mode: "HTML" }),
  });
  if (!res.ok) throw new Error("Telegram送信失敗: " + (await res.text()));
}

// 配信予定ボード（youtube-streem）の /api/streams を全チャンネル分集める
async function fetchBoard(env) {
  const merged = { live: [], upcoming: [], newSongs: [], errors: [] };
  const seen = new Set();
  let okChunks = 0;
  for (let from = 0; from < CHANNELS; from += CHUNK) {
    const res = await env.BOARD.fetch(
      new Request(`https://board.local/api/streams?from=${from}&to=${from + CHUNK}`)
    );
    if (!res.ok) {
      merged.errors.push({ channel: `chunk ${from}`, message: `HTTP ${res.status}` });
      continue;
    }
    const data = await res.json();
    okChunks++;
    for (const key of ["live", "upcoming", "newSongs"]) {
      for (const item of data[key] || []) {
        const dedupKey = key + ":" + item.id;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        merged[key].push(item);
      }
    }
    merged.errors.push(...(data.errors || []));
  }
  if (okChunks === 0) throw new Error("配信予定ボードを取得できませんでした");
  return merged;
}

async function run(env) {
  const board = await fetchBoard(env);
  const now = new Date().toISOString();
  const initialized = await env.NOTIFIED.get("initialized");

  // 歌枠・歌ってみた一覧（/songs 用）
  const feed = [
    ...board.live.filter((v) => v.song).map((v) => ({
      type: "live", id: v.id, channel: v.channel, title: v.title,
      at: v.actualStart || v.scheduledStart, url: `https://www.youtube.com/watch?v=${v.id}`,
    })),
    ...board.upcoming.filter((v) => v.song).map((v) => ({
      type: "upcoming", id: v.id, channel: v.channel, title: v.title,
      at: v.scheduledStart, url: `https://www.youtube.com/watch?v=${v.id}`,
    })),
    ...board.newSongs.map((v) => ({
      type: "cover", id: v.id, channel: v.channel, title: v.title,
      at: v.publishedAt, url: `https://www.youtube.com/watch?v=${v.id}`,
    })),
  ];
  await env.NOTIFIED.put("songfeed", JSON.stringify({ updatedAt: now, items: feed }));

  const newEvents = [];

  // 配信開始（全チャンネル）
  for (const v of board.live) {
    const key = "live:" + v.id;
    if (await env.NOTIFIED.get(key)) continue;
    await env.NOTIFIED.put(key, "1", { expirationTtl: TTL });
    await env.NOTIFIED.put("frame:" + v.id, "1", { expirationTtl: TTL });
    if (initialized) {
      newEvents.push({
        eventId: "live:" + v.id, type: "live", videoId: v.id,
        channel: v.channel, title: v.title, song: !!v.song,
        actualStart: v.actualStart, scheduledStart: v.scheduledStart,
        url: `https://www.youtube.com/watch?v=${v.id}`, detectedAt: now,
      });
    }
  }

  // 歌枠の枠立て（待機枠が立った時点）
  for (const v of board.upcoming) {
    if (!v.song) continue;
    const key = "frame:" + v.id;
    if (await env.NOTIFIED.get(key)) continue;
    await env.NOTIFIED.put(key, "1", { expirationTtl: TTL });
    if (initialized) {
      newEvents.push({
        eventId: "frame:" + v.id, type: "frame", videoId: v.id,
        channel: v.channel, title: v.title, song: true,
        actualStart: v.actualStart, scheduledStart: v.scheduledStart,
        url: `https://www.youtube.com/watch?v=${v.id}`, detectedAt: now,
      });
    }
  }

  if (!initialized) {
    // 初回は現在の状態を基準として記録するだけ（まとめて通知しない）
    await env.NOTIFIED.put("initialized", now);
    await env.NOTIFIED.put("events", "[]");
    return { baseline: true, live: board.live.length, upcoming: board.upcoming.length, errors: board.errors.length };
  }

  if (newEvents.length) {
    const raw = (await env.NOTIFIED.get("events")) || "[]";
    const events = [...JSON.parse(raw), ...newEvents].slice(-200);
    await env.NOTIFIED.put("events", JSON.stringify(events));
    // Telegramは任意。1件失敗しても他とイベント保存を止めない
    for (const e of newEvents) {
      try {
        const head = e.type === "live"
          ? `${e.song ? "🎤歌枠 " : ""}🔴 配信開始`
          : "🎤 歌枠の枠が立ちました";
        await telegram(env, `${head}\n<b>${esc(e.channel)}</b>\n${esc(e.title)}\n${e.url}`);
      } catch (err) {
        console.log("telegram error", String(err.message || err));
      }
    }
  }
  return { baseline: false, newEvents: newEvents.length, live: board.live.length, upcoming: board.upcoming.length, errors: board.errors.length };
}

const authorized = (request, env) => {
  if (!env.EVENT_TOKEN) return false;
  const url = new URL(request.url);
  return url.searchParams.get("token") === env.EVENT_TOKEN ||
    request.headers.get("authorization") === `Bearer ${env.EVENT_TOKEN}`;
};

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(run(env).catch((e) => console.log("run error", String(e.message || e))));
  },
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/songs") {
      const raw = (await env.NOTIFIED.get("songfeed")) || '{"updatedAt":null,"items":[]}';
      return new Response(raw, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
    }
    if (path === "/events") {
      if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
      const raw = (await env.NOTIFIED.get("events")) || "[]";
      return json({ updatedAt: new Date().toISOString(), events: JSON.parse(raw) });
    }
    if (path === "/run") {
      if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
      try {
        return json(await run(env));
      } catch (e) {
        return json({ error: String(e.message || e) }, 502);
      }
    }
    if (path === "/test") {
      if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
      await telegram(env, "✅ 配信通知のテストです");
      return new Response("テスト通知を送りました");
    }
    return new Response("stream-notifier");
  },
};
