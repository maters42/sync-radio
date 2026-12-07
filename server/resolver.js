import * as youtubeSr from 'youtube-sr';

/**
 * youtube-sr — CJS-пакет, поэтому аккуратно достаём нужный объект
 * независимо от того, как сборщик разложил экспорты.
 */
const YouTube = [youtubeSr.default, youtubeSr.default?.default, youtubeSr].find(
  (candidate) => candidate && typeof candidate.searchOne === 'function',
);

const VIDEO_ID_RE =
  /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|live\/|embed\/)|youtu\.be\/|music\.youtube\.com\/watch\?(?:.*&)?v=)([\w-]{11})/i;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36';

const INNERTUBE_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';

const INNERTUBE_CONTEXT = {
  client: {
    clientName: 'WEB',
    clientVersion: '2.20240101.00.00',
    hl: 'ru',
    gl: 'RU',
  },
};

export function extractVideoId(input) {
  const match = String(input || '').match(VIDEO_ID_RE);
  return match ? match[1] : null;
}

function thumbFor(videoId) {
  return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]);
}

/** "1:02:03" или "4:21" → секунды. */
function parseDuration(text) {
  if (!text) return 0;
  const parts = String(text)
    .trim()
    .split(':')
    .map((part) => Number(part.replace(/\D/g, '')) || 0);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function textOf(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.simpleText) return node.simpleText;
  if (node.runs) return node.runs.map((run) => run.text).join('');
  if (node.accessibility?.accessibilityData?.label) {
    return node.accessibility.accessibilityData.label;
  }
  return '';
}

function findFirst(node, key) {
  if (!node || typeof node !== 'object') return null;
  if (node[key]) return node[key];
  for (const value of Object.values(node)) {
    const found = findFirst(value, key);
    if (found) return found;
  }
  return null;
}

async function innertube(endpoint, body) {
  const res = await fetch(`https://www.youtube.com/youtubei/v1/${endpoint}?key=${INNERTUBE_KEY}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': UA,
      'accept-language': 'ru,en;q=0.8',
      origin: 'https://www.youtube.com',
    },
    body: JSON.stringify({ context: INNERTUBE_CONTEXT, ...body }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Поиск через внутренний API YouTube (youtubei/v1/search). */
async function innertubeSearch(query) {
  const json = await innertube('search', { query, params: 'EgIQAQ%3D%3D' });
  const video = findFirst(json, 'videoRenderer');
  if (!video?.videoId) throw new Error('Ничего не найдено');
  return {
    videoId: video.videoId,
    title: textOf(video.title) || query,
    artist: textOf(video.ownerText) || textOf(video.longBylineText) || 'YouTube',
    duration: parseDuration(textOf(video.lengthText)),
    thumbnail: video.thumbnail?.thumbnails?.at(-1)?.url || thumbFor(video.videoId),
  };
}

/** Данные о конкретном видео через youtubei/v1/player. */
async function innertubeVideo(videoId) {
  const json = await innertube('player', {
    videoId,
    contentCheckOk: true,
    racyCheckOk: true,
  });
  const details = json.videoDetails;
  if (!details) throw new Error('Видео недоступно');
  return {
    videoId,
    title: details.title || 'Без названия',
    artist: details.author || 'YouTube',
    duration: Number(details.lengthSeconds) || 0,
    thumbnail:
      details.thumbnail?.thumbnails?.at(-1)?.url || thumbFor(videoId),
  };
}

/** oEmbed + разбор страницы — последний резерв. */
async function oembedTrack(videoId) {
  const res = await fetch(
    `https://www.youtube.com/oembed?url=${encodeURIComponent(
      `https://www.youtube.com/watch?v=${videoId}`,
    )}&format=json`,
    { headers: { 'user-agent': UA } },
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  let duration = 0;
  try {
    const page = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=ru`, {
      headers: { 'user-agent': UA, 'accept-language': 'ru,en;q=0.8' },
    });
    const html = await page.text();
    const match = html.match(/"lengthSeconds":"(\d+)"/);
    if (match) duration = Number(match[1]);
  } catch {
    /* длительность не критична */
  }
  return {
    videoId,
    title: json.title,
    artist: json.author_name,
    duration,
    thumbnail: json.thumbnail_url || thumbFor(videoId),
  };
}

async function youtubeSrTrack(input) {
  if (!YouTube) throw new Error('youtube-sr недоступен');
  const videoId = extractVideoId(input) || input;
  const video = /^[\w-]{11}$/.test(videoId)
    ? await YouTube.getVideo(`https://www.youtube.com/watch?v=${videoId}`)
    : await YouTube.searchOne(input, 'video');
  if (!video?.id) throw new Error('Ничего не найдено');
  return {
    videoId: video.id,
    title: video.title || 'Без названия',
    artist: video.channel?.name || 'YouTube',
    duration: Math.round((video.duration || 0) / 1000),
    thumbnail: video.thumbnail?.url || thumbFor(video.id),
  };
}

/** Поиск через внутренний API YouTube — резерв, если youtube-sr недоступен. */
async function innertubeSearchById(videoId) {
  const json = await innertube('player', { videoId, contentCheckOk: true, racyCheckOk: true });
  const details = json.videoDetails;
  if (!details) throw new Error('Видео недоступно');
  return {
    videoId,
    title: details.title || 'Без названия',
    artist: details.author || 'YouTube',
    duration: Number(details.lengthSeconds) || 0,
    thumbnail: details.thumbnail?.thumbnails?.at(-1)?.url || thumbFor(videoId),
  };
}

const strategies = {
  search: [innertubeSearch, youtubeSrTrack],
  // oEmbed надёжнее youtubei/player: тот часто отвечает LOGIN_REQUIRED.
  video: [oembedTrack, innertubeVideo, innertubeSearchById, youtubeSrTrack],
};

/**
 * Превращает ссылку или поисковый запрос в трек.
 * @returns {Promise<{videoId:string,title:string,artist:string,duration:number,thumbnail:string,url:string}>}
 */
export async function resolveTrack(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('Введите ссылку или название трека');
  if (raw.length > 500) throw new Error('Слишком длинный запрос');

  const videoId = extractVideoId(raw);
  const order = videoId ? strategies.video : strategies.search;
  // Для ссылок стратегии ждут ID, для поиска — исходную строку.
  const argument = videoId || raw;

  let track = null;
  for (const strategy of order) {
    try {
      track = await withTimeout(strategy(argument), 15000);
      if (track?.videoId) break;
    } catch {
      track = null;
    }
  }

  if (!track?.videoId) {
    throw new Error('Не удалось найти трек. Проверьте ссылку или попробуйте другое название');
  }

  return {
    videoId: track.videoId,
    title: String(track.title || 'Без названия').slice(0, 200),
    artist: String(track.artist || 'YouTube').slice(0, 120),
    duration: Math.max(0, Math.round(track.duration || 0)),
    thumbnail: track.thumbnail || thumbFor(track.videoId),
    url: `https://www.youtube.com/watch?v=${track.videoId}`,
  };
}
