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
// Cron: */15 * * * *（15分おき・配信検知）と 0 0,12 * * *（日本時間9:00・21:00・新曲/歌ってみた検知）。
//47チャンネル全件で約59ユニット/回、
// 1日約5,700ユニット（上限10,000。ページ表示分と合わせて使う）。

const TTL = 3 * 24 * 3600; // 通知済みの記憶は3日
const CHUNK = 10; // /api/streams は1回に最大10チャンネル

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
// ---- チャンネル一覧。サイトの設定画面で編集した内容をKV "channels" に持つ。
// 一度も保存していないときは、youtube-streem の channels.json（初期値）を使う。
async function getChannels(env) {
  const raw = await env.NOTIFIED.get("channels");
  if (raw) {
    try {
      const list = JSON.parse(raw);
      if (Array.isArray(list)) return list;
    } catch (e) {}
  }
  const cr = await env.BOARD.fetch(new Request("https://board.local/channels.json"));
  if (!cr.ok) throw new Error("channels.json を取得できませんでした");
  return cr.json();
}

function cleanChannels(list) {
  if (!Array.isArray(list) || list.length > 200) throw new Error("チャンネル一覧の形式が正しくありません");
  return list.map((e) => {
    const handle = e && typeof e.handle === "string" ? e.handle.trim() : "";
    const id = e && typeof e.id === "string" ? e.id.trim() : "";
    const name = e && typeof e.name === "string" ? e.name.trim().slice(0, 80) : "";
    if (id && /^UC[\w-]{22}$/.test(id)) return { id, name, ...(e.songOnly ? { songOnly: true } : e.liveOnly ? { liveOnly: true } : e.videoOnly ? { videoOnly: true } : {}) };
    if (handle) {
      const h = handle.startsWith("@") ? handle : "@" + handle;
      return { handle: h, name, ...(e.songOnly ? { songOnly: true } : e.liveOnly ? { liveOnly: true } : e.videoOnly ? { videoOnly: true } : {}) };
    }
    throw new Error("handle か id が必要です: " + JSON.stringify(e).slice(0, 60));
  });
}

// mode "live": 配信の検知だけ（15分おき・軽い）／ "all": 動画・新曲も含めて全部（半日おき）
async function fetchBoard(env, mode) {
  const merged = { live: [], upcoming: [], ended: [], songArchive: [], videoUpcoming: [], videos: [], newSongs: [], errors: [] };
  const seen = new Set();
  let okChunks = 0;
  let resolvedMap = {};
  try { resolvedMap = JSON.parse((await env.NOTIFIED.get("resolved")) || "{}"); } catch (e) {}
  const before = Object.keys(resolvedMap).length;
  // 一度解決した @ハンドル は、チャンネルIDに置き換えて渡す（YouTubeへの問い合わせを1回減らせる）
  const channels = (await getChannels(env)).map((e) => {
    const id = e.handle && resolvedMap[e.handle.toLowerCase()];
    return id ? { ...e, handle: undefined, id } : e;
  });
  for (let from = 0; from < channels.length; from += CHUNK) {
    const res = await env.BOARD.fetch(
      new Request("https://board.local/api/streams", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channels: channels.slice(from, from + CHUNK), mode }),
      })
    );
    if (!res.ok) {
      merged.errors.push({ channel: `chunk ${from}`, message: `HTTP ${res.status}` });
      continue;
    }
    const data = await res.json();
    okChunks++;
    Object.assign(resolvedMap, data.resolved || {});
    for (const key of ["live", "upcoming", "ended", "songArchive", "videoUpcoming", "videos", "newSongs"]) {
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
  if (Object.keys(resolvedMap).length !== before) await env.NOTIFIED.put("resolved", JSON.stringify(resolvedMap));
  return merged;
}

// 動画・新曲まわり（半日ごとに更新して保存。15分おきの更新ではこれを使い回す）
const REST_KEYS = ["videoUpcoming", "videos", "newSongs"];

async function run(env, full) {
  let rest = null;
  if (!full) {
    try { rest = JSON.parse((await env.NOTIFIED.get("boardRest")) || "null"); } catch (e) {}
  }
  const board = await fetchBoard(env, rest ? "live" : "all");
  if (rest) {
    for (const k of REST_KEYS) board[k] = rest[k] || [];
  } else {
    await env.NOTIFIED.put("boardRest", JSON.stringify(Object.fromEntries(REST_KEYS.map((k) => [k, board[k]]))));
  }
  const now = new Date().toISOString();
  const initialized = await env.NOTIFIED.get("initialized");

  // ページ表示用のスナップショットを保存（ページはYouTubeを直接叩かず、これを読む）
  const t = (x) => new Date(x.actualStart || x.scheduledStart || 0);
  const byNewest = (k) => (a, b) => new Date(b[k]) - new Date(a[k]);
  board.live.sort((a, b) => t(a) - t(b));
  board.upcoming.sort((a, b) => t(a) - t(b));
  board.videoUpcoming.sort((a, b) => new Date(a.scheduledStart) - new Date(b.scheduledStart));
  board.ended.sort(byNewest("actualEnd"));
  board.songArchive.sort(byNewest("actualEnd"));
  board.videos.sort(byNewest("publishedAt"));
  board.newSongs.sort(byNewest("publishedAt"));
  await env.NOTIFIED.put("board", JSON.stringify({ updatedAt: now, ...board }));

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

// ---- 新曲・オリジナル曲・歌ってみた（動画）の検知。ライブは含めない。
// 頻度は低くてよいので、15分おきの検知とは別のCron（1日2回）で回す。
const ORIGINAL_RE = /\bMV\b|M\/V|ミュージックビデオ|music video|official video|新曲|オリジナル曲|オリジナルソング/i;
const REL_TTL = 8 * 24 * 3600; // 7日表示＋余裕

async function runReleases(env) {
  const board = await fetchBoard(env, "all");
  const now = new Date().toISOString();
  // 動画・新曲まわりを保存し、ページ用スナップショットにも反映する
  await env.NOTIFIED.put("boardRest", JSON.stringify(Object.fromEntries(REST_KEYS.map((k) => [k, board[k]]))));
  try {
    const snap = JSON.parse((await env.NOTIFIED.get("board")) || "null");
    if (snap) {
      for (const k of REST_KEYS) snap[k] = board[k];
      await env.NOTIFIED.put("board", JSON.stringify(snap));
    }
  } catch (e) {}
  const initialized = await env.NOTIFIED.get("rel_initialized");
  const items = board.newSongs
    .map((v) => ({
      id: v.id, channel: v.channel, title: v.title, at: v.publishedAt,
      kind: ORIGINAL_RE.test(v.title) ? "original" : "cover",
      url: `https://www.youtube.com/watch?v=${v.id}`,
    }))
    .sort((a, b) => new Date(b.at) - new Date(a.at));
  await env.NOTIFIED.put("releases", JSON.stringify({ updatedAt: now, items }));

  const fresh = [];
  for (const it of items) {
    const key = "rel:" + it.id;
    if (await env.NOTIFIED.get(key)) continue;
    await env.NOTIFIED.put(key, "1", { expirationTtl: REL_TTL });
    if (initialized) fresh.push(it);
  }
  if (!initialized) {
    await env.NOTIFIED.put("rel_initialized", now); // 初回は基準を記録するだけ
    return { baseline: true, items: items.length, errors: board.errors.length };
  }
  if (fresh.length) {
    const raw = (await env.NOTIFIED.get("events")) || "[]";
    const events = [
      ...JSON.parse(raw),
      ...fresh.map((it) => ({
        eventId: "release:" + it.id, type: "release", kind: it.kind, videoId: it.id,
        channel: it.channel, title: it.title, song: true, publishedAt: it.at,
        url: it.url, detectedAt: now,
      })),
    ].slice(-200);
    await env.NOTIFIED.put("events", JSON.stringify(events));
    for (const it of fresh) {
      try {
        const head = it.kind === "original" ? "🎵 新曲・オリジナル曲" : "🎤 歌ってみた";
        await telegram(env, `${head}\n<b>${esc(it.channel)}</b>\n${esc(it.title)}\n${it.url}`);
      } catch (err) {
        console.log("telegram error", String(err.message || err));
      }
    }
  }
  return { baseline: false, newReleases: fresh.length, items: items.length, errors: board.errors.length };
}

const authorized = (request, env) => {
  if (!env.EVENT_TOKEN) return false;
  const url = new URL(request.url);
  return url.searchParams.get("token") === env.EVENT_TOKEN ||
    request.headers.get("authorization") === `Bearer ${env.EVENT_TOKEN}`;
};

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, PUT, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
};

export default {
  async scheduled(event, env, ctx) {
    // 1日2回のCronは新曲・歌ってみたの検知、それ以外（15分おき）は配信の検知
    const job = event.cron === "0 0,12 * * *" ? runReleases : run;
    ctx.waitUntil(job(env).catch((e) => console.log("run error", String(e.message || e))));
  },
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (path === "/channels") {
      if (request.method === "GET") {
        try {
          const list = await getChannels(env);
          return new Response(JSON.stringify(list), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS } });
        } catch (e) {
          return new Response(JSON.stringify({ error: String(e.message || e) }), { status: 502, headers: { "content-type": "application/json", ...CORS } });
        }
      }
      if (request.method === "PUT" || request.method === "POST") {
        if (!authorized(request, env)) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "content-type": "application/json", ...CORS } });
        try {
          const list = cleanChannels(await request.json());
          await env.NOTIFIED.put("channels", JSON.stringify(list));
          ctx.waitUntil(run(env, true).catch((e) => console.log("run error", String(e.message || e)))); // 保存したら全部取り直す
          return new Response(JSON.stringify({ ok: true, count: list.length }), { headers: { "content-type": "application/json", ...CORS } });
        } catch (e) {
          return new Response(JSON.stringify({ error: String(e.message || e) }), { status: 400, headers: { "content-type": "application/json", ...CORS } });
        }
      }
    }
    if (path === "/songs") {
      const raw = (await env.NOTIFIED.get("songfeed")) || '{"updatedAt":null,"items":[]}';
      return new Response(raw, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
    }
    if (path === "/board") {
      // ページ用スナップショット（認証なし・CORS許可）
      const raw = (await env.NOTIFIED.get("board")) || '{"updatedAt":null,"live":[],"upcoming":[],"ended":[],"songArchive":[],"videoUpcoming":[],"videos":[],"newSongs":[],"errors":[]}';
      return new Response(raw, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "access-control-allow-origin": "*" } });
    }
    if (path === "/releases") {
      const raw = (await env.NOTIFIED.get("releases")) || '{"updatedAt":null,"items":[]}';
      return new Response(raw, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
    }
    if (path === "/run-releases") {
      if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
      try {
        return json(await runReleases(env));
      } catch (e) {
        return json({ error: String(e.message || e) }, 502);
      }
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
