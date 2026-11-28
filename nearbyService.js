'use strict';
const { haversineKm } = require('./geo');
const { fetchLivePlaces } = require('./overpass');

// Open status: partner ke paas hours hain to true/false, OSM jagah ke liye null (pata nahi)
function isOpenNow(p, hour) {
  if (p.openFrom == null) return null;
  return hour >= p.openFrom && hour < p.openTo;
}
const etaMinutes = (km) => Math.round((km / 20) * 60 + 5); // ~20 km/h + 5 min buffer
const norm = (v, min, max) => (max === min ? 0 : (v - min) / (max - min)); // 0..1

// Sync search: partners + (agar diye gaye ho) live places. origin = guest ki location.
function search(opts = {}, now = new Date()) {
  const origin = opts.origin; // caller hamesha dega (guest ki ya hotel ki location)
  const hour = now.getHours();
  const pool = (opts.providers || []).map((p) => ({ ...p, source: 'partner' })).concat(opts.extra || []);
  let list = pool.map((p) => {
    const d = haversineKm(origin.lat, origin.lng, p.lat, p.lng);
    return { ...p, distanceKm: Math.round(d * 100) / 100, etaMin: etaMinutes(d), isOpen: isOpenNow(p, hour) };
  });
  if (opts.category) list = list.filter((p) => p.category === opts.category);
  if (opts.maxDistanceKm != null) list = list.filter((p) => p.distanceKm <= opts.maxDistanceKm);
  // Budget filter: jiska price pata hi nahi use budget ke andar nahi maan sakte -> hata do
  if (opts.maxPriceInr != null) list = list.filter((p) => p.avgPriceInr != null && p.avgPriceInr <= opts.maxPriceInr);
  if (opts.openNow) list = list.filter((p) => p.isOpen !== false); // band wale hatao, unknown rehne do

  if (list.length) {
    const known = list.filter((p) => p.avgPriceInr != null).map((p) => p.avgPriceInr);
    const [pMin, pMax] = known.length ? [Math.min(...known), Math.max(...known)] : [0, 0];
    const ds = list.map((p) => p.distanceKm);
    const [dMin, dMax] = [Math.min(...ds), Math.max(...ds)];
    list.forEach((p) => {
      const priceP = p.avgPriceInr == null ? 0.5 : norm(p.avgPriceInr, pMin, pMax); // unknown = beech ka
      const ratingP = p.rating == null ? 0.5 : (5 - p.rating) / 5;
      p.valueScore = Math.round((0.4 * priceP + 0.4 * norm(p.distanceKm, dMin, dMax) + 0.2 * ratingP) * 1000) / 1000;
    });
  }
  const priceKey = (p) => (p.avgPriceInr == null ? Infinity : p.avgPriceInr); // unknown price sabse neeche
  const sorters = {
    price: (a, b) => (priceKey(a) === priceKey(b) ? a.distanceKm - b.distanceKm : priceKey(a) - priceKey(b)),
    distance: (a, b) => a.distanceKm - b.distanceKm,
    rating: (a, b) => (b.rating ?? -1) - (a.rating ?? -1),
    best: (a, b) => a.valueScore - b.valueScore,
  };
  list.sort(sorters[opts.sort] || sorters.best);
  return list;
}

// Async search: pehle live map data lao (fail ho to sirf partners), phir search
async function searchAll(opts = {}, now = new Date()) {
  const origin = opts.origin;
  let extra = [], liveStatus = 'off';
  if (opts.includeLive && opts.category) {
    try {
      extra = await fetchLivePlaces({ category: opts.category, lat: origin.lat, lng: origin.lng, radiusKm: opts.radiusKm || 3 });
      liveStatus = 'ok';
    } catch { liveStatus = 'failed'; }
  }
  return { results: search({ ...opts, origin, extra }, now), liveStatus };
}

module.exports = { search, searchAll };
