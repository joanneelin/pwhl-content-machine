// Live caption writer: asks Gemini for a fresh draft for one moment on one platform.
//
// The browser sends only { momentId, platform, avoid }. Everything Gemini sees (the
// moment, its checked facts, the real fan quotes, the clip title) is loaded here from
// data/*.json, so the API key can't be used to run arbitrary prompts.
//
// Used two ways:
//   - locally by server.mjs (node server.mjs)
//   - as a serverless function (Vercel picks up api/*.mjs and calls the default export)

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (f) => JSON.parse(readFileSync(join(ROOT, 'data', f), 'utf8'));
const MOMENTS = new Map(readJSON('moments.json').map((m) => [m.id, m]));
const SIGNALS = new Map(readJSON('signals.json').map((s) => [s.id, s]));
const CLIPS = new Map(readJSON('clips.json').map((c) => [c.id, c]));

const PLATFORMS = {
  tiktok: 'TikTok: punchy, playful, fan-insider energy. The hook is the bold on-screen text.',
  reels: 'Instagram Reels: warmer and a little more polished, community-minded. The hook is the on-screen title.',
  shorts: 'YouTube Shorts: direct and high-energy. The hook is shown in big uppercase letters, so keep it tight.'
};

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    hook: { type: 'STRING', description: 'On-screen text, 20 to 45 characters.' },
    caption: { type: 'STRING', description: 'Post caption, 70 to 180 characters, at most one emoji.' },
    hashtags: { type: 'ARRAY', items: { type: 'STRING' }, description: '3 to 5 hashtags, first one #PWHL.' }
  },
  required: ['hook', 'caption', 'hashtags']
};

function buildPrompt(m, platform, avoid) {
  const quotes = (m.signal_ids || []).map((id) => SIGNALS.get(id)).filter(Boolean)
    .map((s) => `- "${s.quote}" (${s.score} upvotes on ${s.subreddit})`).join('\n');
  const clip = CLIPS.get(m.clip_id);
  const examples = (m.drafts[platform] || []).slice(0, 2)
    .map((d) => `- hook: ${d.hook}\n  caption: ${d.caption}`).join('\n');
  return [
    'You write short-form social posts for the PWHL (Professional Women\'s Hockey League) content team.',
    'A person on the team reviews every draft before it is posted.',
    '',
    `Platform: ${PLATFORMS[platform]}`,
    `Moment: ${m.title}`,
    m.players && m.players.length ? `Players: ${m.players.join(', ')}` : '',
    clip ? `Clip title (official PWHL YouTube): ${clip.title}` : '',
    `Why fans care: ${m.why_this_clip}`,
    '',
    'Checked facts (the ONLY facts you may state; do not add stats, scores, dates or records that are not here):',
    m.facts.map((f) => `- ${f.text}`).join('\n'),
    '',
    'Real fan comments about this moment (you may echo their words or energy; never invent a quote or a username):',
    quotes || '- (none)',
    '',
    'Earlier drafts, for voice only. Write something clearly different from these:',
    examples,
    avoid ? `\nThe draft on screen right now is "${avoid}". Do not repeat its angle.` : '',
    '',
    'Rules: use real names spelled exactly as above. Celebrate the players and fans; no trash talk.',
    'Hook 20 to 45 characters. Caption 70 to 180 characters. 3 to 5 hashtags, starting with #PWHL.'
  ].filter((l) => l !== '').join('\n');
}

function clean(d) {
  const str = (v, max) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const hook = str(d.hook, 60);
  const caption = str(d.caption, 260);
  let hashtags = (Array.isArray(d.hashtags) ? d.hashtags : [])
    .map((h) => '#' + String(h).replace(/[^\p{L}\p{N}_]/gu, ''))
    .filter((h) => h.length > 1);
  hashtags = ['#PWHL', ...hashtags.filter((h) => h.toLowerCase() !== '#pwhl')].slice(0, 5);
  if (!hook || !caption) throw new Error('empty draft');
  return { hook, caption, hashtags };
}

// Core: returns { hook, caption, hashtags } or throws an Error with .status.
export async function writeCaption({ momentId, platform, avoid }, env = process.env) {
  const fail = (status, msg) => Object.assign(new Error(msg), { status });
  const key = env.GEMINI_API_KEY;
  if (!key) throw fail(503, 'GEMINI_API_KEY is not set');
  const m = MOMENTS.get(String(momentId));
  if (!m) throw fail(400, 'unknown moment');
  if (!PLATFORMS[platform]) throw fail(400, 'unknown platform');

  const model = env.GEMINI_MODEL || 'gemini-flash-lite-latest';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    signal: AbortSignal.timeout(10000),
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: buildPrompt(m, platform, String(avoid || '').slice(0, 300)) }] }],
      generationConfig: { temperature: 1.0, responseMimeType: 'application/json', responseSchema: SCHEMA }
    })
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    throw fail(res.status === 429 ? 429 : 502, `Gemini ${res.status}: ${detail}`);
  }
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  try {
    return clean(JSON.parse(text));
  } catch {
    throw fail(502, 'Gemini returned an unusable draft');
  }
}

// Very small per-IP limiter so a shared link can't burn through the free quota.
const hits = new Map();
export function allow(ip, perMinute = 8) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (recent.length >= perMinute) return false;
  recent.push(now);
  hits.set(ip, recent);
  return true;
}

// Serverless entry point (Node-style req/res, as Vercel provides).
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', process.env.ALLOW_ORIGIN || '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'POST') { res.statusCode = 405; return res.end(); }
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
  res.setHeader('content-type', 'application/json');
  if (!allow(ip)) { res.statusCode = 429; return res.end(JSON.stringify({ error: 'slow down' })); }
  try {
    let body = req.body;
    if (!body || typeof body === 'string') {
      const raw = typeof body === 'string' ? body : await new Promise((ok, no) => {
        let s = ''; req.on('data', (c) => { s += c; if (s.length > 4000) no(new Error('too big')); });
        req.on('end', () => ok(s)); req.on('error', no);
      });
      body = JSON.parse(raw || '{}');
    }
    const draft = await writeCaption(body);
    res.statusCode = 200;
    res.end(JSON.stringify(draft));
  } catch (e) {
    console.error('[caption]', e.message);
    res.statusCode = e.status || 500;
    res.end(JSON.stringify({ error: e.status && e.status < 500 ? e.message : 'caption failed' }));
  }
}
