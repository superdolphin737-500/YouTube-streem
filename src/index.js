// YouTube配信予定を取得して返す（Cloudflare Workers。画面は public/ を静的配信）
// 必要な環境変数: YT_API_KEY（YouTube Data API v3 のキー）
// 取得対象: public/channels.json に書いたチャンネル

const API = "https://www.googleapis.com/youtube/v3";
const CACHE_SECONDS = 600; // 10分キャッシュ（API無料枠の節約）
const RECENT_END_HOURS = 24; // 終了した配信を何時間まで表示するか

function json(body, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": maxAge > 0 ? `public, max-age=${maxAge}` : "no-store",
    },
  });
}

async function yt(path, params, key) {
  const url = new URL(`${API}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("key", key);
  const res = await fetch(url);
  const data = await res.json();
  if (!res.ok) {
    const msg = data?.error?.message || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

// チャンネル指定（@handle / UCxxxx / {handle|id, name}）→ アップロード一覧ID
async function resolveUploads(entry, key) {
  const raw = typeof entry === "string" ? entry : entry.handle || entry.id;
  const name = typeof entry === "object" ? entry.name : undefined;
  if (!raw) throw new Error("チャンネル指定が空です");
  if (/^UC[\w-]{22}$/.test(raw)) {
    return { uploads: "UU" + raw.slice(2), name };
  }
  const handle = raw.startsWith("@") ? raw : "@" + raw;
  const data = await yt(
    "channels",
    { part: "contentDetails,snippet", forHandle: handle },
    key
  );
  const item = data.items?.[0];
  if (!item) throw new Error(`見つかりません: ${handle}`);
  return {
    uploads: item.contentDetails.relatedPlaylists.uploads,
    name: name || item.snippet.title,
  };
}

async function collect(env) {
  const key = env.YT_API_KEY;
  const chRes = await env.ASSETS.fetch(new Request("https://assets.local/channels.json"));
  const channels = await chRes.json();

  const errors = [];
  const videoIds = [];

  await Promise.all(
    channels.map(async (entry) => {
      const label =
        typeof entry === "string" ? entry : entry.name || entry.handle || entry.id;
      try {
        const { uploads } = await resolveUploads(entry, key);
        const list = await yt(
          "playlistItems",
          { part: "contentDetails", playlistId: uploads, maxResults: "15" },
          key
        );
        for (const it of list.items || []) videoIds.push(it.contentDetails.videoId);
      } catch (e) {
        errors.push({ channel: label, message: String(e.message || e) });
      }
    })
  );

  const unique = [...new Set(videoIds)];
  const videos = [];
  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    const data = await yt(
      "videos",
      { part: "snippet,liveStreamingDetails", id: chunk.join(",") },
      key
    );
    videos.push(...(data.items || []));
  }

  const now = Date.now();
  const live = [];
  const upcoming = [];
  const ended = [];

  for (const v of videos) {
    const d = v.liveStreamingDetails;
    if (!d) continue; // 通常動画は対象外
    const item = {
      id: v.id,
      title: v.snippet.title,
      channel: v.snippet.channelTitle,
      thumb:
        v.snippet.thumbnails?.medium?.url || v.snippet.thumbnails?.default?.url || "",
      scheduledStart: d.scheduledStartTime || null,
      actualStart: d.actualStartTime || null,
      actualEnd: d.actualEndTime || null,
    };
    const state = v.snippet.liveBroadcastContent; // live / upcoming / none
    if (state === "live") live.push(item);
    else if (state === "upcoming") upcoming.push(item);
    else if (
      item.actualEnd &&
      now - new Date(item.actualEnd).getTime() < RECENT_END_HOURS * 3600 * 1000
    ) {
      ended.push(item);
    }
  }

  const byStart = (a, b) =>
    new Date(a.actualStart || a.scheduledStart || 0) -
    new Date(b.actualStart || b.scheduledStart || 0);
  live.sort(byStart);
  upcoming.sort(byStart);
  ended.sort((a, b) => new Date(b.actualEnd) - new Date(a.actualEnd));

  return { updatedAt: new Date().toISOString(), live, upcoming, ended, errors };
}

async function handleStreams(request, env, ctx) {
  if (!env.YT_API_KEY) {
    return json({ error: "YT_API_KEY が設定されていません" }, 500);
  }
  const cache = caches.default;
  const cacheKey = new Request(new URL("/api/streams", request.url).toString());
  const hit = await cache.match(cacheKey);
  if (hit) {
    // ブラウザには保存させない（サーバー側の10分キャッシュだけ使う）
    return new Response(hit.body, {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  try {
    const body = await collect(env);
    // エラーがあった結果はキャッシュしない
    if (body.errors.length === 0) {
      const stored = json(body, 200, CACHE_SECONDS);
      ctx.waitUntil(cache.put(cacheKey, stored));
    }
    return json(body, 200, 0);
  } catch (e) {
    return json({ error: String(e.message || e) }, 502);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/streams") return handleStreams(request, env, ctx);
    return env.ASSETS.fetch(request);
  },
};
