'use strict';
const crypto = require('crypto');

const uuid = () => crypto.randomUUID();
const nowISO = () => new Date().toISOString(); // saare timestamps UTC mein (PRD rule)
// India ki aaj ki date (YYYY-MM-DD)
const todayIST = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

function parseDate(s) { // valid 'YYYY-MM-DD' ho to milliseconds, warna null
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + 'T00:00:00Z');
  return d.toISOString().slice(0, 10) === s ? d.getTime() : null;
}
const addDays = (s, n) => new Date(parseDate(s) + n * 86400000).toISOString().slice(0, 10);
const nightsBetween = (a, b) => (parseDate(b) - parseDate(a)) / 86400000;
// India ka financial year (April-March): '2026-04-10' -> '2026-27'
function fyOf(dateStr) {
  const [y, m] = dateStr.split('-').map(Number);
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}
module.exports = { uuid, nowISO, todayIST, parseDate, addDays, nightsBetween, fyOf };
