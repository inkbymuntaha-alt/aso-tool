// Free ASO pipeline: google-play-scraper -> Gemini -> policy validator -> files (+ optional Play publish).
import fs from 'fs';
import path from 'path';
import gplay from 'google-play-scraper';
import { google } from 'googleapis';

const config = JSON.parse(fs.readFileSync('./aso-config.json', 'utf8'));
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LIMITS = { title: 30, shortDescription: 80, fullDescription: 4000 };
const EMOJI = /\p{Extended_Pictographic}/u;
// Promo / ranking claims Google Play rejects in title + short description (EN, PT, DE).
const CLAIMS = /\b(best|top|#\s?1|no\.?\s?1|number one|free|sale|discount|100%|new|melhor|gr[aá]tis|gratuito|beste[rn]?|kostenlos|gratis)\b/i;
const CTA = /\b(download|install|play now|try now|click here|baixe|jogue agora|jetzt spielen|herunterladen)\b/i;

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const count = (text, phrase) => (text.toLowerCase().match(new RegExp(esc(phrase.toLowerCase()), 'g')) || []).length;

function validate(l, competitorNames) {
  const e = [];
  for (const k of Object.keys(LIMITS)) {
    if (typeof l[k] !== 'string' || !l[k].trim()) e.push(`${k} missing`);
    else if (l[k].length > LIMITS[k]) e.push(`${k} is ${l[k].length} chars (max ${LIMITS[k]})`);
  }
  if (e.length) return e;
  if (EMOJI.test(l.title) || EMOJI.test(l.shortDescription)) e.push('emoji in title/short description');
  if (CLAIMS.test(l.title)) e.push('promo/ranking word in title');
  if (CLAIMS.test(l.shortDescription)) e.push('promo/ranking word in short description');
  if (CTA.test(l.title) || CTA.test(l.shortDescription)) e.push('call-to-action in title/short description');
  if (l.title === l.title.toUpperCase() && /[A-Za-z]{3,}/.test(l.title)) e.push('title is ALL CAPS');
  if (/([!?.$])\1/.test(l.title + l.shortDescription)) e.push('repeated punctuation');
  const all = `${l.title} ${l.shortDescription} ${l.fullDescription}`.toLowerCase();
  for (const n of competitorNames) if (all.includes(n.toLowerCase())) e.push(`mentions competitor "${n}"`);
  const words = l.fullDescription.split(/\W+/).filter(Boolean).length || 1;
  for (const kw of l.targetKeywords || []) {
    const c = count(l.fullDescription, kw);
    const density = ((c * kw.split(/\s+/).length) / words) * 100;
    if (c > 4 || density > 3) e.push(`"${kw}" repeated ${c}x (${density.toFixed(1)}%): too much, keep it natural (max 4x)`);
  }
  return e;
}

async function analyzeLocale(loc) {
  const { country, lang } = loc;
  const comps = [];
  for (const id of config.competitorIds) {
    comps.push(await gplay.app({ appId: id, lang, country }).catch(() => null));
    await sleep(500);
  }
  const sugg = [];
  for (const term of config.seedKeywords) {
    sugg.push(await gplay.suggest({ term, lang, country }).catch(() => []));
    await sleep(500);
  }
  const candidates = [...new Set([...config.seedKeywords, ...sugg.flat()])].slice(0, 12);
  const matrix = [];
  for (let i = 0; i < candidates.length; i++) {
    const kw = candidates[i];
    await sleep(700);
    const res = await gplay.search({ term: kw, num: 30, lang, country }).catch(() => []);
    const top5 = res.slice(0, 5);
    const titleHits = top5.filter((r) => r.title.toLowerCase().includes(kw.toLowerCase())).length;
    const idx = (id) => { const x = res.findIndex((r) => r.appId === id); return x === -1 ? '>30' : x + 1; };
    matrix.push({
      keyword: kw,
      opportunity: Math.max(1, 12 - i) + (5 - titleHits) * 3, // autocomplete order + weak title competition
      top5TitleMatches: `${titleHits}/5`,
      myRank: idx(config.myPackageId),
      competitorRanks: config.competitorIds.map((id) => ({ id, rank: idx(id) })),
      top3: top5.slice(0, 3).map((r) => `${r.title} (${r.installs || '?'})`),
    });
  }
  matrix.sort((a, b) => b.opportunity - a.opportunity);
  return {
    ...loc,
    matrix,
    competitors: comps.filter(Boolean).map((c) => ({
      title: c.title, summary: c.summary, installs: c.installs, descriptionStart: (c.description || '').slice(0, 500),
    })),
  };
}

async function askGemini(prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' },
      }),
    });
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      console.warn(`  Gemini busy (${res.status}), retrying in ${attempt * 30}s`);
      await sleep(attempt * 30000);
      continue;
    }
    if (!res.ok) throw new Error(`Gemini ${res.status}: ${await res.text()}`);
    const body = await res.json();
    const parts = body.candidates?.[0]?.content?.parts || [];
    const text = parts.filter((p) => !p.thought).map((p) => p.text || '').join('');
    if (!text) throw new Error(`Gemini returned no text: ${JSON.stringify(body).slice(0, 500)}`);
    return JSON.parse(text.replace(/```json|```/g, '').trim());
  }
}

async function writeListing(data) {
  const competitorNames = data.competitors.map((c) => c.title.split(/[:\-–|]/)[0].trim()).filter((n) => n.length >= 4);
  const prompt = `You are a Google Play ASO specialist writing store metadata in ${data.language} for the ${data.country.toUpperCase()} market.

GAME CONCEPT (only claim what is written here): ${config.gameConcept}

LIVE DATA (scraped from Google Play for this country). opportunity is higher where top results do not have the exact phrase in their title:
${JSON.stringify({ keywords: data.matrix.slice(0, 10), competitors: data.competitors }, null, 1)}

Write natively in ${data.language} (not a literal translation) using phrases players there actually search.
Put the best honest keywords in the title and short description; use others naturally in the full description.
Differentiate from competitors; never copy their wording or mention their names.

POLICY (violations get the listing rejected):
- title <= ${LIMITS.title} chars; shortDescription <= ${LIMITS.shortDescription}; fullDescription <= 3500 (hard max ${LIMITS.fullDescription}).
- Title and short description: no emojis, no "free/best/top/#1/new/sale", no calls to action, no ALL CAPS, no repeated punctuation.
- Full description: natural prose, each target keyword at most 3 times, no keyword lists, no reviews/testimonials, no unverifiable claims.

Return ONLY JSON: {"targetKeywords":["..."],"title":"...","shortDescription":"...","fullDescription":"...","strategy":"2 sentences in English on the gap this exploits"}`;
  let listing = await askGemini(prompt);
  let errors = validate(listing, competitorNames);
  if (errors.length) {
    listing = await askGemini(`${prompt}\n\nYour previous draft was rejected for: ${errors.join('; ')}.\nPrevious draft: ${JSON.stringify(listing)}\nFix every issue and return the full JSON again.`);
    errors = validate(listing, competitorNames);
  }
  return { listing: { ...listing, playLocale: data.playLocale }, errors };
}

async function publish(listings) {
  const credentials = JSON.parse(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON);
  const auth = new google.auth.GoogleAuth({ credentials, scopes: ['https://www.googleapis.com/auth/androidpublisher'] });
  const api = google.androidpublisher({ version: 'v3', auth });
  const packageName = config.myPackageId;
  const edit = await api.edits.insert({ packageName });
  const editId = edit.data.id;
  for (const l of listings) {
    await api.edits.listings.update({
      packageName, editId, language: l.playLocale,
      requestBody: { title: l.title, shortDescription: l.shortDescription, fullDescription: l.fullDescription },
    });
    console.log(`staged ${l.playLocale}`);
  }
  await api.edits.validate({ packageName, editId });
  await api.edits.commit({ packageName, editId });
  console.log('Committed to Google Play (listing changes still go through Google review).');
}

async function run() {
  if (!process.env.GEMINI_API_KEY) throw new Error('Missing GEMINI_API_KEY secret');
  if (!config.gameConcept || config.gameConcept.startsWith('EDIT THIS')) {
    throw new Error('Edit "gameConcept" in aso-config.json before running');
  }
  const approved = [];
  const report = [`# ASO report (${new Date().toUTCString()})`, `Mode: ${config.autoPublish ? 'AUTO-PUBLISH' : 'review only (not published)'}\n`];
  for (const loc of config.locales) {
    console.log(`== ${loc.playLocale}`);
    try {
      const data = await analyzeLocale(loc);
      if (!data.matrix.length) console.warn('  no keyword data (scraper may be blocked); generating from competitors only');
      const { listing, errors } = await writeListing(data);
      report.push(`\n## ${loc.playLocale} (${loc.language})`);
      if (errors.length) {
        console.error('  REJECTED:', errors);
        report.push(`REJECTED by policy check: ${errors.join('; ')}`);
        continue;
      }
      const dir = path.join('metadata', 'android', loc.playLocale);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'title.txt'), listing.title);
      fs.writeFileSync(path.join(dir, 'short_description.txt'), listing.shortDescription);
      fs.writeFileSync(path.join(dir, 'full_description.txt'), listing.fullDescription);
      approved.push(listing);
      report.push(`**Title (${listing.title.length}/30):** ${listing.title}`,
        `**Short (${listing.shortDescription.length}/80):** ${listing.shortDescription}`,
        `**Keywords:** ${listing.targetKeywords.join(', ')}`, `**Strategy:** ${listing.strategy}`,
        `\nTop opportunities: ${data.matrix.slice(0, 6).map((m) => `${m.keyword} (my rank ${m.myRank}, top-5 title matches ${m.top5TitleMatches})`).join('; ')}`);
    } catch (err) {
      console.error(`  ${loc.playLocale} failed:`, err.message);
      report.push(`\n## ${loc.playLocale}: FAILED (${err.message})`);
    }
  }
  fs.writeFileSync('ASO_REPORT.md', report.join('\n'));
  if (config.autoPublish && approved.length) {
    if (!process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON) throw new Error('Missing GOOGLE_PLAY_SERVICE_ACCOUNT_JSON secret');
    await publish(approved);
  } else {
    console.log(`Review mode: ${approved.length} listing(s) saved in metadata/, nothing published.`);
  }
  if (!approved.length) throw new Error('No listings were created. See the errors above.');
}

run().catch((e) => { console.error(e); process.exit(1); });
