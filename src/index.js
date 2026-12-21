// YouTube配信予定を取得して返す（Cloudflare Workers。画面は public/ を静的配信）
// 必要な環境変数: YT_API_KEY（YouTube Data API v3 のキー）
// 取得対象: public/channels.json に書いたチャンネル

const API = "https://www.googleapis.com/youtube/v3";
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

const uploadsMemo = new Map();

// チャンネル指定（@handle / UCxxxx / {handle|id, name}）→ アップロード一覧ID
async function resolveUploads(entry, key) {
  const raw = typeof entry === "string" ? entry : entry.handle || entry.id;
  const name = typeof entry === "object" ? entry.name : undefined;
  if (!raw) throw new Error("チャンネル指定が空です");
  if (/^UC[\w-]{22}$/.test(raw)) {
    return { uploads: "UU" + raw.slice(2), name };
  }
  const handle = raw.startsWith("@") ? raw : "@" + raw;
  if (uploadsMemo.has(handle)) return uploadsMemo.get(handle);
  const data = await yt(
    "channels",
    { part: "contentDetails,snippet", forHandle: handle },
    key
  );
  const item = data.items?.[0];
  if (!item) throw new Error(`見つかりません: ${handle}`);
  const result = {
    uploads: item.contentDetails.relatedPlaylists.uploads,
    name: name || item.snippet.title,
  };
  uploadsMemo.set(handle, result);
  return result;
}

// 歌枠・歌ってみた系のタイトル判定（ページと通知で同じ正規表現を使う）
const SONG_RE = /歌枠|歌ってみた|歌みた|うたってみた|歌配信|うた枠|うたわく|カラオケ|karaoke|singing|cover|covered|【歌】|\[歌\]|弾き語り|歌唱|\bMV\b|M\/V|ミュージックビデオ|music video|official video|新曲|オリジナル曲|オリジナルソング/i;
const NEW_SONG_DAYS = 7;
// 「歌ってみた」系の題名で、歌枠っぽい語を含まないもの＝プレミア公開の動画として扱う
const COVER_RE = /歌ってみた|歌みた|うたってみた|cover|covered|\bMV\b|M\/V|ミュージックビデオ|music video|official video|新曲|オリジナル曲|オリジナルソング/i;
const SONG_LIVE_RE = /歌枠|歌配信|うた枠|うたわく|カラオケ|karaoke|singing|弾き語り|歌唱|【歌】|\[歌\]/i;
const VIDEO_DAYS = 7;
const isoSec = (d) => { const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(d || ""); return m ? (+m[1]||0)*3600 + (+m[2]||0)*60 + (+m[3]||0) : -1; };

async function collect(env, from, to, given, mode) {
  const key = env.YT_API_KEY;
  let channels;
  if (Array.isArray(given)) {
    channels = given.slice(0, 10); // 呼び出し側が渡したチャンネル（1回10件まで）
  } else {
    const chRes = await env.ASSETS.fetch(new Request("https://assets.local/channels.json"));
    channels = (await chRes.json()).slice(from, to);
  }

  const errors = [];
  const videoIds = [];
  const liveMode = mode === "live"; // 配信の検知だけ（動画・新曲は取らない）
  const resolved = {}; // @ハンドル → チャンネルID（呼び出し側が覚えておくと次から1ユニット節約できる）
  const songOnlyIds = new Set(); // 歌関係だけ取得するチャンネルのID
  const videoOnlyIds = new Set(); // 動画（歌ってみた・新曲・通常動画）だけ取得するチャンネルのID
  const liveOnlyIds = new Set(); // ライブ（配信・枠）だけ取得するチャンネルのID

  await Promise.all(
    channels.map(async (entry) => {
      const label =
        typeof entry === "string" ? entry : entry.name || entry.handle || entry.id;
      try {
        if (liveMode && typeof entry === "object" && entry.videoOnly) return; // 動画だけのチャンネルは配信検知の対象外
        const { uploads } = await resolveUploads(entry, key);
        if (typeof entry === "object" && entry.handle) resolved[entry.handle.toLowerCase()] = "UC" + uploads.slice(2);
        if (typeof entry === "object" && entry.songOnly) songOnlyIds.add("UC" + uploads.slice(2));
        if (typeof entry === "object" && entry.videoOnly) videoOnlyIds.add("UC" + uploads.slice(2));
        if (typeof entry === "object" && entry.liveOnly) liveOnlyIds.add("UC" + uploads.slice(2));
        const list = await yt(
          "playlistItems",
          { part: "contentDetails", playlistId: uploads, maxResults: "10" },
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
      { part: "snippet,liveStreamingDetails,contentDetails", id: chunk.join(",") },
      key
    );
    videos.push(...(data.items || []));
  }

  const now = Date.now();
  const live = [];
  const upcoming = [];
  const ended = [];
  const songArchive = [];
  const videoUpcoming = [];
  const videos7 = [];
  const newSongs = [];

  const thumbOf = (v) =>
    v.snippet.thumbnails?.medium?.url || v.snippet.thumbnails?.default?.url || "";
  const durOf = (v) => { const d = isoSec(v.contentDetails?.duration); return d > 0 ? d : null; };


  // プレミア公開かどうか。歌ってみた系タイトルに加え、非歌でも判定する。
  // 公開前・公開中のライブ配信は長さが0（P0D）だが、プレミアは動画の長さが入っている。
  // 終了後は、実際の公開時間と動画の長さがほぼ一致するものをプレミアとみなす。
  const isPremiereVideo = (v) => {
    const d = v.liveStreamingDetails;
    if (!d) return false;
    const t = v.snippet.title;
    if (SONG_RE.test(t) && COVER_RE.test(t) && !SONG_LIVE_RE.test(t)) return true;
    const dur = isoSec(v.contentDetails?.duration);
    if (!(dur > 0) || !d.scheduledStartTime) return false;
    if (!d.actualEndTime) {
      if (!d.actualStartTime) return true; // 公開前
      // 公開中: 予定時刻どおりに始まっているものだけ（ライブ配信の誤判定を避ける）
      return Math.abs(new Date(d.actualStartTime) - new Date(d.scheduledStartTime)) <= 120000;
    }
    if (!d.actualStartTime) return false;
    const span = (new Date(d.actualEndTime) - new Date(d.actualStartTime)) / 1000;
    return Math.abs(span - dur) <= 180;
  };

  for (const v of videos) {
    // songOnly のチャンネルは、歌関係（歌枠・歌ってみた・MV/新曲など）以外を捨てる
    if (songOnlyIds.has(v.snippet.channelId) && !SONG_RE.test(v.snippet.title)) continue;
    const d = v.liveStreamingDetails;
    // liveOnly のチャンネルは、ライブ配信（枠）だけ残す。通常動画とプレミア公開の動画は捨てる
    if (liveOnlyIds.has(v.snippet.channelId)) {
      if (!d || isPremiereVideo(v)) continue;
    }
    // videoOnly のチャンネルは、ライブ配信を捨てる（プレミア公開は歌・非歌とも動画として残す）
    if (videoOnlyIds.has(v.snippet.channelId)) {
      if (d && !isPremiereVideo(v)) continue;
    }
    if (!d) {
      // 通常動画は対象外。ただし「歌ってみた」系の新着は拾う
      const pub = v.snippet.publishedAt;
      if (
        SONG_RE.test(v.snippet.title) &&
        pub &&
        now - new Date(pub).getTime() < NEW_SONG_DAYS * 86400000
      ) {
        newSongs.push({
          id: v.id,
          title: v.snippet.title,
          channel: v.snippet.channelTitle,
          thumb: thumbOf(v),
          publishedAt: pub,
          song: true,
          duration: durOf(v),
        });
      } else if (
        !SONG_RE.test(v.snippet.title) &&
        pub &&
        now - new Date(pub).getTime() < VIDEO_DAYS * 86400000 &&
        isoSec(v.contentDetails?.duration) > 60 // ショート動画は除く
      ) {
        videos7.push({ id: v.id, title: v.snippet.title, channel: v.snippet.channelTitle, thumb: thumbOf(v), publishedAt: pub, duration: durOf(v) });
      }
      continue;
    }
    const item = {
      id: v.id,
      title: v.snippet.title,
      channel: v.snippet.channelTitle,
      thumb: thumbOf(v),
      scheduledStart: d.scheduledStartTime || null,
      actualStart: d.actualStartTime || null,
      actualEnd: d.actualEndTime || null,
      song: SONG_RE.test(v.snippet.title),
      duration: durOf(v),
    };
    const state = v.snippet.liveBroadcastContent; // live / upcoming / none
    const isPremiere = isPremiereVideo(v);
    if (isPremiere && !item.actualEnd && (state === "live" || state === "upcoming")) {
      // プレミア公開は「動画」として扱う（歌は新着、非歌は動画、公開前は公開予定）
      if (state === "live") {
        const pub = item.actualStart || v.snippet.publishedAt;
        if (item.song) {
          newSongs.push({
            id: v.id, title: v.snippet.title, channel: v.snippet.channelTitle, thumb: item.thumb,
            publishedAt: pub, song: true, duration: durOf(v),
          });
        } else {
          videos7.push({ id: v.id, title: v.snippet.title, channel: v.snippet.channelTitle, thumb: item.thumb, publishedAt: pub, duration: durOf(v) });
        }
      } else if (item.scheduledStart) {
        videoUpcoming.push(item);
      }
    } else if (state === "live" && !item.actualEnd) live.push(item);
    else if (state === "upcoming" && !item.actualEnd) {
      // 開始日時なしの待機所や、30日以上先のフリーチャット枠などは予定として扱わない
      const t = item.scheduledStart ? new Date(item.scheduledStart).getTime() : NaN;
      if (!isNaN(t) && t - now < 30 * 86400000) upcoming.push(item);
    } else if (item.actualEnd) {
      const age = now - new Date(item.actualEnd).getTime();
      // 歌枠はアーカイブが残っているものを7日間、それ以外は従来どおり短時間だけ
      if (isPremiere) {
        // プレミア公開が終わったら「動画」として出す（歌は新着、非歌は動画）
        if (item.song) {
          const pub = v.snippet.publishedAt;
          if (pub && now - new Date(pub).getTime() < NEW_SONG_DAYS * 86400000) {
            newSongs.push({ id: v.id, title: v.snippet.title, channel: v.snippet.channelTitle, thumb: item.thumb, publishedAt: pub, song: true, duration: durOf(v) });
          }
        } else if (age < VIDEO_DAYS * 86400000 && isoSec(v.contentDetails?.duration) > 60) {
          videos7.push({ id: v.id, title: v.snippet.title, channel: v.snippet.channelTitle, thumb: item.thumb, publishedAt: item.actualEnd, duration: durOf(v) });
        }
      } else if (item.song && age < NEW_SONG_DAYS * 86400000) songArchive.push(item);
      else if (!item.song && age < RECENT_END_HOURS * 3600 * 1000) ended.push(item);
    }
  }

  const byStart = (a, b) =>
    new Date(a.actualStart || a.scheduledStart || 0) -
    new Date(b.actualStart || b.scheduledStart || 0);
  live.sort(byStart);
  upcoming.sort(byStart);
  ended.sort((a, b) => new Date(b.actualEnd) - new Date(a.actualEnd));
  videos7.sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
  songArchive.sort((a, b) => new Date(b.actualEnd) - new Date(a.actualEnd));
  newSongs.sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));

  if (liveMode) {
    return { updatedAt: new Date().toISOString(), mode: "live", resolved, live, upcoming, ended, songArchive, errors };
  }
  return { updatedAt: new Date().toISOString(), resolved, live, upcoming, ended, songArchive, videoUpcoming, videos: videos7, newSongs, errors };
}

async function handleStreams(request, env) {
  if (!env.YT_API_KEY) {
    return json({ error: "YT_API_KEY が設定されていません" }, 500);
  }
  try {
    // 毎回YouTubeに問い合わせる（キャッシュなし）
    if (request.method === "POST") {
      const body = await request.json();
      if (!Array.isArray(body.channels)) return json({ error: "channels が必要です" }, 400);
      return json(await collect(env, 0, 0, body.channels, body.mode), 200, 0);
    }
    const u = new URL(request.url);
    const from = Math.max(0, Number(u.searchParams.get("from") || 0));
    const to = Math.min(from + 10, Number(u.searchParams.get("to") || from + 10));
    return json(await collect(env, from, to), 200, 0);
  } catch (e) {
    return json({ error: String(e.message || e) }, 502);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/streams") return handleStreams(request, env);
    return env.ASSETS.fetch(request);
  },
};
