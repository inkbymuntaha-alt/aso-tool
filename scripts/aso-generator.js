import fs from 'fs';
import path from 'path';
import gplay from 'google-play-scraper';
import Anthropic from '@anthropic-ai/sdk';
import { google } from 'googleapis';

const config = JSON.parse(fs.readFileSync('./aso-config.json', 'utf8'));
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Google Play Policy Validator: blocks violations before publishing
const BANNED_POLICY_PATTERNS = [
  /\b(best|top|#1|number one|greatest|free|discount|sale|100%)\b/i,
  /\b(download now|install now|play now|try now|click here)\b/i
];
const EMOJI_REGEX = /[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu;

function validateGooglePlayPolicy(localeData, targetKeywords) {
  const errors = [];
  const { title, shortDescription, fullDescription } = localeData;

  if (!title || title.length > 30) errors.push(`Title exceeds 30 chars (${title?.length})`);
  if (EMOJI_REGEX.test(title)) errors.push('Title contains emojis (violates Google Play policy)');
  if (!shortDescription || shortDescription.length > 80) errors.push(`Short desc exceeds 80 chars (${shortDescription?.length})`);
  if (!fullDescription || fullDescription.length > 4000) errors.push(`Full desc exceeds 4000 chars (${fullDescription?.length})`);

  for (const pattern of BANNED_POLICY_PATTERNS) {
    if (pattern.test(title)) errors.push(`Title contains restricted promotional/rank word: ${pattern}`);
    if (pattern.test(shortDescription)) errors.push(`Short desc contains restricted word/CTA: ${pattern}`);
  }

  // Enforce safe keyword density (< 3.5%) to avoid keyword-stuffing rejection
  const words = fullDescription.toLowerCase().split(/\W+/).filter(Boolean);
  for (const kw of targetKeywords) {
    const escaped = kw.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matches = (fullDescription.toLowerCase().match(new RegExp(escaped, 'g')) || []).length;
    const density = ((matches * kw.split(/\s+/).length) / Math.max(1, words.length)) * 100;
    if (density > 3.5) {
      errors.push(`Keyword "${kw}" density too high (${density.toFixed(2)}% > 3.5% limit)`);
    }
  }

  return errors;
}

async function analyzeLocale(locale) {
  const { country, lang, playLocale } = locale;
  const competitors = await Promise.all(
    config.competitorIds.map((id) => gplay.app({ appId: id, lang, country }).catch(() => null))
  );

  const suggestionSets = await Promise.all(
    config.seedKeywords.map((term) => gplay.suggest({ term, lang, country }).catch(() => []))
  );
  const candidates = [...new Set([...config.seedKeywords, ...suggestionSets.flat()])].slice(0, 10);

  const keywordMatrix = [];
  for (let i = 0; i < candidates.length; i++) {
    const kw = candidates[i];
    await sleep(600);
    const results = await gplay.search({ term: kw, num: 20, lang, country }).catch(() => []);
    const top5 = results.slice(0, 5);
    const titleSaturation = top5.filter((r) => r.title.toLowerCase().includes(kw.toLowerCase())).length;

    keywordMatrix.push({
      keyword: kw,
      demandRank: i + 1,
      top5TitleMatches: `${titleSaturation}/5`,
      myRank: results.findIndex((r) => r.appId === config.myPackageId) + 1 || '>20'
    });
  }

  return {
    playLocale,
    country,
    lang,
    keywordMatrix,
    competitors: competitors.filter(Boolean).map((c) => ({
      title: c.title,
      summary: c.summary,
      descriptionSnippet: c.description.slice(0, 600)
    }))
  };
}

async function publishToGooglePlay(verifiedListings) {
  if (!process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON) {
    throw new Error('Missing GOOGLE_PLAY_SERVICE_ACCOUNT_JSON secret');
  }

  const credentials = JSON.parse(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON);
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://googleapis.com']
  });

  const androidpublisher = google.androidpublisher({ version: 'v3', auth });
  const packageName = config.myPackageId;

  // 1. Open a new Play Console Edit
  const edit = await androidpublisher.edits.insert({ packageName });
  const editId = edit.data.id;

  // 2. Update every locale's listing
  for (const item of verifiedListings) {
    await androidpublisher.edits.listings.update({
      packageName,
      editId,
      language: item.playLocale,
      requestBody: {
        title: item.title,
        shortDescription: item.shortDescription,
        fullDescription: item.fullDescription
      }
    });
    console.log(`Staged Google Play listing update for ${item.playLocale}`);
  }

  // 3. Validate & Commit the Edit to go live (or send to Managed Publishing)
  await androidpublisher.edits.validate({ packageName, editId });
  await androidpublisher.edits.commit({ packageName, editId });
  console.log('Successfully committed ASO updates to Google Play Console!');
}

async function run() {
  const marketData = [];
  for (const locale of config.locales) {
    marketData.push(await analyzeLocale(locale));
  }

  const prompt = `
You are a Google Play Policy-Compliant ASO Expert. Generate localized Android game metadata designed to outrank competitors on high-opportunity keywords while strictly obeying Google Play Store Metadata Policies.

GAME CONCEPT: ${config.gameConcept}
LIVE MARKET DATA: ${JSON.stringify(marketData, null, 2)}

STRICT GOOGLE PLAY POLICY RULES (VIOLATIONS WILL BE REJECTED):
- Title: MAX 30 characters. NO emojis, NO "Free", NO "Best", NO "#1", NO "Top", NO ALL-CAPS spam.
- Short Description: MAX 80 characters. NO calls-to-action ("Download now", "Play now"), NO superlatives ("Best game"), NO emojis.
- Full Description: 2,800–3,600 characters. Repeat top keywords naturally 4–6 times (strictly 2.0%–3.1% density). NEVER include keyword tag lists, competitor names, or user reviews.

Return ONLY valid JSON matching this exact schema (no markdown fences):
{
  "listings": [
    {
      "playLocale": "en-US",
      "targetKeywords": ["kw1", "kw2", "kw3"],
      "title": "...",
      "shortDescription": "...",
      "fullDescription": "...",
      "outrankStrategy": "..."
    }
  ]
}
`;

  const response = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 8000,
    messages: [{ role: 'user', content: prompt }]
  });

  const cleanJson = response.content.text.replace(/```json|```/g, '').trim();
  const parsed = JSON.parse(cleanJson);
  const verifiedListings = [];

  for (const listing of parsed.listings) {
    const policyErrors = validateGooglePlayPolicy(listing, listing.targetKeywords || []);
    if (policyErrors.length > 0) {
      console.error(`Policy check failed for ${listing.playLocale}:`, policyErrors);
      continue; // Skip any locale that fails policy checks rather than risking a Play Console strike
    }

    // Save Fastlane-compatible files in repo for version history
    const dir = path.join('metadata', 'android', listing.playLocale);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'title.txt'), listing.title);
    fs.writeFileSync(path.join(dir, 'short_description.txt'), listing.shortDescription);
    fs.writeFileSync(path.join(dir, 'full_description.txt'), listing.fullDescription);

    verifiedListings.push(listing);
  }

  if (config.autoPublish && verifiedListings.length > 0) {
    await publishToGooglePlay(verifiedListings);
  }
}

run();
