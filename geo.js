'use strict'; // galtiyan jaldi pakadne ke liye strict mode

// Haversine formula: do GPS points (lat/lng) ke beech seedhi doori (km) nikalta hai
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371; // Prithvi ki radius km mein
  const toRad = (d) => (d * Math.PI) / 180; // degree -> radian
  const dLat = toRad(lat2 - lat1); // latitude ka antar
  const dLon = toRad(lon2 - lon1); // longitude ka antar
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)); // final doori
}

module.exports = { haversineKm }; // dusri files use kar sakein
