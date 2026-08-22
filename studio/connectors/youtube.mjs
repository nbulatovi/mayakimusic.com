/**
 * YouTube import.
 *
 * Video FILES cannot be downloaded - the Data API has no download endpoint for
 * anyone, including the channel owner, and the API terms grant no right to
 * reproduce audiovisual content outside the API. So this imports what is
 * legitimately available and genuinely useful: titles, descriptions, links and
 * full-size thumbnails, plus ready-to-paste embed markup.
 *
 * Uses the public channel RSS feed, so it needs no Google account and no key.
 */
import fs from 'node:fs';
import path from 'node:path';
import { SITE_ROOT, MATERIALS_DIR, safeFilename, uniqueFilename } from '../sandbox.mjs';

const DEST = path.join(SITE_ROOT, MATERIALS_DIR, 'youtube');

export const CANNOT_DOWNLOAD_VIDEO =
  'YouTube does not allow downloading video files through any official API — not even your own. '
  + 'Titles, links and thumbnails are imported. For the actual video files, use YouTube Studio '
  + '(Download on each video) or Google Takeout, then upload them here.';

async function resolveChannelId(input) {
  const raw = String(input || '').trim();
  if (/^UC[\w-]{20,}$/.test(raw)) return raw;

  const url = raw.startsWith('http')
    ? raw
    : `https://www.youtube.com/${raw.startsWith('@') ? raw : '@' + raw}`;

  const res = await fetch(url, {
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; MayakiStudio/1.0)' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`YouTube returned ${res.status} for ${url}`);
  const html = await res.text();
  const m = html.match(/"(?:channelId|externalId)":"(UC[\w-]{20,})"/);
  if (!m) throw new Error('Could not work out the channel ID from that page.');
  return m[1];
}

function textBetween(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
  return m ? decodeXml(m[1]) : '';
}

function decodeXml(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&').trim();
}

function parseFeed(xml) {
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, entry]) => {
    const id = textBetween(entry, 'yt:videoId');
    const thumb = entry.match(/<media:thumbnail[^>]*url="([^"]+)"/)?.[1];
    return {
      videoId: id,
      title: textBetween(entry, 'title'),
      published: textBetween(entry, 'published'),
      description: textBetween(entry, 'media:description').slice(0, 500),
      url: `https://www.youtube.com/watch?v=${id}`,
      // maxresdefault is the full-size still; the feed only offers hqdefault.
      thumbnail: `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`,
      thumbnailFallback: thumb,
      embed: `<iframe src="https://www.youtube-nocookie.com/embed/${id}" title="${textBetween(entry, 'title').replace(/"/g, '&quot;')}" `
        + 'loading="lazy" allow="accelerometer; clipboard-write; encrypted-media; picture-in-picture" '
        + 'allowfullscreen style="width:100%;aspect-ratio:16/9;border:0;border-radius:12px"></iframe>',
    };
  });
}

async function downloadThumb(video) {
  for (const url of [video.thumbnail, video.thumbnailFallback].filter(Boolean)) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 2000) continue; // YouTube serves a grey placeholder for missing sizes
      fs.mkdirSync(DEST, { recursive: true });
      const name = uniqueFilename(DEST, safeFilename(`${video.title || video.videoId}.jpg`));
      fs.writeFileSync(path.join(DEST, name), buf);
      return `${MATERIALS_DIR}/youtube/${name}`;
    } catch { /* try the fallback */ }
  }
  return null;
}

export async function importYouTube(handleOrUrl = '@mayakimusic') {
  try {
    const channelId = await resolveChannelId(handleOrUrl);
    const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`, {
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`The channel feed returned ${res.status}.`);
    const videos = parseFeed(await res.text());

    for (const v of videos) v.thumbnailPath = await downloadThumb(v);

    return {
      ok: true,
      channelId,
      count: videos.length,
      videos,
      note: CANNOT_DOWNLOAD_VIDEO,
    };
  } catch (err) {
    return { ok: false, error: `Could not import from YouTube. ${err.message}` };
  }
}
