'use strict';
const { CATEGORIES } = require('./categories');

const ALLOWED = CATEGORIES.map((c) => c.id);
const SORTS = ['price', 'distance', 'rating', 'best'];

const KEYWORDS = {
  pharmacy: ['dawai', 'dawa', 'medicine', 'pharmacy', 'chemist', 'tablet', 'bukhar', 'fever', 'headache', 'sar dard'],
  hospital: ['hospital', 'doctor', 'clinic', 'emergency', 'ambulance', 'chot', 'injury'],
  atm: ['atm', 'cash', 'paisa', 'bank', 'withdraw'],
  grocery: ['grocery', 'kirana', 'store', 'snacks', 'water', 'paani', 'milk', 'doodh'],
  restaurant: ['khana', 'food', 'restaurant', 'bhookh', 'hungry', 'dinner', 'lunch', 'biryani', 'cafe', 'chai'],
  taxi: ['taxi', 'cab', 'ola', 'uber', 'airport', 'ride'],
  laundry: ['laundry', 'kapde', 'dhobi', 'iron', 'press'],
  salon: ['salon', 'haircut', 'spa', 'massage', 'facial'],
  repair: ['repair', 'mobile', 'charger', 'laptop', 'phone', 'screen'],
  sightseeing: ['tour', 'sightseeing', 'ghoomna', 'monument', 'guide', 'museum'],
};

// AI ke bina: keyword se category, aur "sasta"/"paas" jaise shabdon se sort
function keywordIntent(text) {
  const t = text.toLowerCase();
  let category = null;
  for (const [c, words] of Object.entries(KEYWORDS)) if (words.some((w) => t.includes(w))) { category = c; break; }
  let sort = 'best';
  if (/sast|cheap|budget|low price/.test(t)) sort = 'price';
  else if (/paas|nearest|near|urgent|emergency|jaldi/.test(t)) sort = 'distance';
  return { category, sort, maxPriceInr: null, radiusKm: null, source: 'keywords' };
}

// Claude API ka common helper (key sirf server par)
async function callClaude({ system, user, maxTokens, model }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: controller.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }),
    });
    if (!res.ok) throw new Error('ai_http_' + res.status);
    const data = await res.json();
    return (data.content || []).map((b) => b.text || '').join('').trim();
  } finally { clearTimeout(timer); }
}

const INTENT_MODEL = () => process.env.AI_MODEL || 'claude-haiku-5-5';   // sasta + tez
const REPLY_MODEL = () => process.env.AI_REPLY_MODEL || 'claude-sonnet-5-5'; // behtar jawab likhne ke liye

async function claudeIntent(text) {
  const raw = await callClaude({
    model: INTENT_MODEL(), maxTokens: 150, user: text,
    system: 'You classify hotel guest requests. Reply ONLY with JSON: {"category": one of ' + JSON.stringify(ALLOWED) +
      ' or null, "sort": one of ' + JSON.stringify(SORTS) + ', "maxPriceInr": number or null, "radiusKm": number or null}. ' +
      'Guest may write Hindi/Hinglish/English. sort=price if they want cheap, distance if urgent/nearest.',
  });
  const p = JSON.parse(raw.replace(/```json|```/g, '').trim());
  const posNum = (v, max) => (typeof v === 'number' && v > 0 && v <= max ? v : null); // model ka output verify
  return {
    category: ALLOWED.includes(p.category) ? p.category : null,
    sort: SORTS.includes(p.sort) ? p.sort : 'best',
    maxPriceInr: posNum(p.maxPriceInr, 100000), radiusKm: posNum(p.radiusKm, 10), source: 'claude',
  };
}

async function detectIntent(text, useAi = true) {
  if (useAi && process.env.ANTHROPIC_API_KEY) { try { return await claudeIntent(text); } catch { /* fallback */ } }
  return keywordIntent(text);
}

// Guest ko chhota, dostana jawab. AI ko SIRF diye gaye results dikhate hain taaki wo kuch invent na kare.
async function composeReply(text, results, useAi = true) {
  const top = results.slice(0, 3).map((p) => ({
    name: p.name, distanceKm: p.distanceKm, etaMin: p.etaMin, priceInr: p.avgPriceInr, open: p.isOpen,
    source: p.source === 'partner' ? 'hotel partner' : 'map listing',
  }));
  if (!top.length) return 'Is request ke liye paas mein koi option nahi mila. Radius badhakar ya filters hata kar dekhein.';
  if (useAi && process.env.ANTHROPIC_API_KEY) {
    try {
      return await callClaude({
        model: REPLY_MODEL(), maxTokens: 250, user: `Guest: ${text}\nOptions: ${JSON.stringify(top)}`,
        system: 'You are a friendly hotel concierge. Using ONLY the options JSON, write 2-3 short sentences in the guest\'s own language ' +
          '(Hindi/Hinglish/English). Never invent prices, hours or ratings; if priceInr is null say price is unknown; if open is null say timing unknown. ' +
          'Mention that "hotel partner" options can be requested through the hotel.',
      });
    } catch { /* fallback neeche */ }
  }
  const f = top[0];
  return `Sabse achha option: ${f.name} (${f.distanceKm} km, ~${f.etaMin} min${f.priceInr != null ? ', ₹' + f.priceInr : ''}).`;
}

module.exports = { detectIntent, keywordIntent, composeReply };
