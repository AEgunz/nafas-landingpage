// Vraies commandes de la boutique, montrées sur /hizam. Prénom seul : jamais de nom de famille, de téléphone ni d'adresse.
// La ville est écrite par le client, donc seules les villes de cette liste sortent.
const CITIES = [
  ['كازا', 'Casablanca', /^(كازا|كازابلانكا|الدار ?البيضاء|دار ?البيضاء|casa|casablanca|dar ?el ?beida)$/],
  ['الرباط', 'Rabat', /^(الرباط|رباط|rabat)$/], ['سلا', 'Salé', /^(سلا|sale)$/],
  ['تمارة', 'Témara', /^(تمارة|تماره|temara)$/], ['القنيطرة', 'Kénitra', /^(القنيطرة|قنيطرة|القنيطره|kenitra)$/],
  ['المحمدية', 'Mohammedia', /^(المحمدية|محمدية|المحمديه|mohammedia|mohamedia)$/],
  ['مراكش', 'Marrakech', /^(مراكش|marrakech|marrakesh)$/], ['فاس', 'Fès', /^(فاس|fes|fez)$/], ['مكناس', 'Meknès', /^(مكناس|meknes)$/],
  ['طنجة', 'Tanger', /^(طنجة|طنجه|tanger|tangier)$/], ['تطوان', 'Tétouan', /^(تطوان|tetouan)$/],
  ['أكادير', 'Agadir', /^(اكادير|اڭادير|اگادير|agadir)$/], ['وجدة', 'Oujda', /^(وجدة|وجده|oujda)$/], ['الناظور', 'Nador', /^(الناظور|الناضور|nador)$/],
  ['الجديدة', 'El Jadida', /^(الجديدة|جديدة|الجديده|el ?jadida)$/], ['آسفي', 'Safi', /^(اسفي|safi)$/], ['سطات', 'Settat', /^(سطات|settat)$/],
  ['برشيد', 'Berrechid', /^(برشيد|berrechid)$/], ['خريبكة', 'Khouribga', /^(خريبكة|خريبكه|khouribga)$/], ['بني ملال', 'Béni Mellal', /^(بني ملال|beni ?mellal)$/],
  ['الصويرة', 'Essaouira', /^(الصويرة|الصويره|essaouira)$/], ['العيون', 'Laâyoune', /^(العيون|laayoune)$/], ['تازة', 'Taza', /^(تازة|تازه|taza)$/],
  ['الخميسات', 'Khémisset', /^(الخميسات|khemisset)$/], ['العرائش', 'Larache', /^(العرائش|larache)$/], ['ورزازات', 'Ouarzazate', /^(ورزازات|ouarzazate)$/]
];
function cityOf(text) {
  const t = String(text || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f\u0653-\u0655]/g, '')
    .replace(/[أإآ]/g, 'ا').replace(/[-_\s]+/g, ' ');
  const hit = CITIES.find(c => c[2].test(t));
  return hit ? { ar: hit[0], fr: hit[1] } : null;
}
// Premier mot du nom, seulement s'il ressemble à un prénom. Sinon '' et la page écrit « كليان ».
function firstNameOf(text) {
  const w = String(text || '').trim().split(/\s+/);
  if (/^(m|mr|mme|mlle|السيد|السيدة|لالة|سي)\.?$/i.test(w[0])) w.shift();
  let n = w[0] || '';
  if (/^(عبد|abd|abdel|abdul)$/i.test(n)) n = w[1] ? n + ' ' + w[1] : '';
  // Nom de famille écrit en premier (العلمي, El..., Ben..., Ait...)
  if (/^(ال|بن$|ايت$|آيت$)/.test(n) || /^(el|al|ben|bin|ait|a[iï]t|bou|oul?ad)$/i.test(n)) return '';
  if (!/^(?=.{2,16}$)(?:[\u0621-\u064a]+(?: [\u0621-\u064a]+)?|[A-Za-zÀ-ÿ]+(?:[- ][A-Za-zÀ-ÿ]+)?)$/.test(n)) return '';
  return n.toLowerCase().replace(/(^|[- ])([a-zà-ÿ])/g, (m, a, b) => a + b.toUpperCase());
}
// Date de la commande telle qu'enregistrée (UTC), rendue en jour marocain. « now » = moins d'une heure.
const dayOf = ms => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Casablanca' }).format(ms);
function timeOf(v) {
  if (v instanceof Date) return v.getTime();
  const s = String(v || '').trim().replace(' ', 'T');
  return Date.parse(/(Z|[+-]\d\d(:?\d\d)?)$/.test(s) ? s : s + 'Z');
}
function publicOrders(rows, now = Date.now(), max = 10) {
  return rows.map(o => {
    const t = timeOf(o.created_at), city = cityOf(o.city);
    if (!city || !(t <= now) || now - t > 60 * 86400000) return null;
    const day = dayOf(t), ago = Math.round((Date.parse(dayOf(now)) - Date.parse(day)) / 86400000);
    return { name: firstNameOf(o.name), city, when: now - t < 3600000 ? 'now' : ago === 0 ? 'today' : ago === 1 ? 'yesterday' : day };
  }).filter(Boolean).slice(0, max);
}
module.exports = { publicOrders };
