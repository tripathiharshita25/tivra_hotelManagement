'use strict';
// ASLI aas-paas ki jagah OpenStreetMap (Overpass API) se laata hai. Free hai, API key nahi chahiye.
// NOTE: OSM mein price/rating nahi hota, isliye wo null rahenge (jhooth nahi bolenge).

// Hamari category -> OSM tags. (Ye constants hain, user input query mein nahi jaata = injection safe)
const TAGS = {
  pharmacy: ['amenity=pharmacy'],
  hospital: ['amenity=hospital', 'amenity=clinic'],
  atm: ['amenity=atm', 'amenity=bank'],
  grocery: ['shop=supermarket', 'shop=convenience'],
  restaurant: ['amenity=restaurant', 'amenity=fast_food', 'amenity=cafe'],
  taxi: ['amenity=taxi'],
  laundry: ['shop=laundry'],
  salon: ['shop=hairdresser', 'shop=beauty'],
  repair: ['shop=mobile_phone', 'shop=electronics'],
  sightseeing: ['tourism=attraction', 'tourism=museum'],
};

const cache = new Map(); // (category+jagah+radius) -> {at, data}; 10 minute cache taaki baar-baar server par load na pade
const TTL_MS = 10 * 60 * 1000;

async function fetchLivePlaces({ category, lat, lng, radiusKm }) {
  const tags = TAGS[category];
  if (!tags) return [];
  const radiusM = Math.round(Math.min(Math.max(radiusKm, 0.5), 10) * 1000); // 0.5km se 10km tak
  const key = `${category}|${lat.toFixed(3)}|${lng.toFixed(3)}|${radiusM}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.data;

  // nwr = node + way + relation (har tarah ki jagah)
  const parts = tags.map((t) => { const [k, v] = t.split('='); return `nwr["${k}"="${v}"](around:${radiusM},${lat},${lng});`; });
  const query = `[out:json][timeout:15];(${parts.join('')});out center 40;`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000); // 12 sec se zyada nahi
  try {
    const res = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST', signal: controller.signal,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'data=' + encodeURIComponent(query),
    });
    if (!res.ok) throw new Error('overpass_http_' + res.status);
    const json = await res.json();
    const seen = new Set();
    const data = (json.elements || [])
      .filter((el) => el.tags && el.tags.name)                 // bina naam wali jagah skip
      .map((el) => ({
        id: `osm-${el.type}-${el.id}`, name: el.tags.name, category,
        lat: el.lat ?? el.center?.lat, lng: el.lon ?? el.center?.lon,
        avgPriceInr: null, rating: null, openFrom: null, openTo: null,   // OSM mein ye nahi hota
        openingHours: el.tags.opening_hours || null,
        delivers: false, phone: el.tags.phone || el.tags['contact:phone'] || '', source: 'osm',
      }))
      .filter((p) => p.lat != null && p.lng != null && !seen.has(p.id) && seen.add(p.id));
    if (cache.size > 200) cache.clear(); // memory bachane ke liye
    cache.set(key, { at: Date.now(), data });
    return data;
  } finally { clearTimeout(timer); }
}

module.exports = { fetchLivePlaces, TAGS };
