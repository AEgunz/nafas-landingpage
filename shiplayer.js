// Shiplayer (livraison) : https://shiplayer.online/developpeurs
// Une commande confirmée dans l'admin arrive dans « Commandes » chez Shiplayer.
// On n'achète pas l'expédition ici : le marchand choisit le transporteur dans son tableau de bord.
// La clé se met uniquement dans la variable d'environnement SHIPLAYER_API_KEY.
const BASE = process.env.SHIPLAYER_URL || 'https://shiplayer.online';
const KEY = (process.env.SHIPLAYER_API_KEY || '').trim();
const { PRODUCTS, productOf, KEYCHAINS } = require('./products');
const kgOf = order => PRODUCTS[productOf(order)].kg * order.quantity;
// Porte-clés choisis sur le site : « بورت كلي: القلب × 1، الدائري × 1 » dans les instructions de la commande
const KEYCHAIN_NAMES = { heart: 'Porte-clés cœur', round: 'Porte-clés rond' };
function keychainsOf(order) {
  const notes = String(order.notes || ''), { tag } = PRODUCTS[productOf(order)];
  if (productOf(order) === 'belt' || !notes.startsWith(tag)) return [];
  let text = '';
  try { text = String(JSON.parse(notes.slice(tag.length)).instructions || ''); } catch (e) {}
  const line = /^بورت كلي: (.*)$/m.exec(text);
  if (!line) return [];
  return Object.keys(KEYCHAINS).flatMap(k => {
    const n = new RegExp(`${KEYCHAINS[k]} × (\\d+)`).exec(line[1]);
    return n ? [{ n: Number(n[1]), text: `${KEYCHAIN_NAMES[k]} x${n[1]}` }] : [];
  });
}
// Ce que le marchand et le livreur lisent sur le colis : « Mug personnalisé x2 + Porte-clés cœur x1 »
function contentsOf(order) {
  const keychains = keychainsOf(order), main = `${PRODUCTS[productOf(order)].contents} x${order.quantity}`;
  // Porte-clés seuls : le détail par modèle, sauf si la quantité a été changée dans l'admin
  if (productOf(order) === 'key') return keychains.reduce((sum, k) => sum + k.n, 0) === Number(order.quantity) ? keychains.map(k => k.text).join(' + ') : main;
  return [main, ...keychains.map(k => k.text)].join(' + ');
}

async function call(path, method = 'GET', body) {
  let res;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: { Authorization: `Bearer ${KEY}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000)
    });
  } catch (e) {
    throw new Error('Shiplayer ما جاوبش. عاود جرب من بعد شوية.');
  }
  const data = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, data };
}

function explain({ status, data }) {
  if (status === 401) return 'الساروت ديال Shiplayer غالط ولا تلغى.';
  const detail = data && data.detail;
  const text = Array.isArray(detail) ? detail.map(d => `${(d.loc || []).slice(1).join('.')}: ${d.msg}`).join(' / ') : detail;
  return `Shiplayer رفض الطلب: ${text || status}`;
}

// Ce que Shiplayer comprend d'une ville tapée : la ville reconnue, sinon les plus proches
async function city(q) {
  const res = await call('/cities/suggest?n=6&q=' + encodeURIComponent(String(q).slice(0, 80)));
  if (!res.ok || !res.data) throw new Error(explain(res));
  return { resolved: res.data.resolved ? res.data.resolved.name : '', near: (res.data.suggestions || []).filter(c => c.score >= 0.5 && c.carriers).map(c => c.name) };
}

// options : { fragile, allow_open, insured }. L'assurance est payante, elle est refacturée par Shiplayer.
async function create(order, remoteId, options) {
  const [me, city] = await Promise.all([
    call('/merchants/me'),
    call('/cities/suggest?n=1&q=' + encodeURIComponent(String(order.city).slice(0, 80)))
  ]);
  if (!me.ok) throw new Error(explain(me));
  if (!city.ok) throw new Error(explain(city));
  if (!city.data.resolved) throw new Error(`المدينة "${order.city}" ما عرفهاش Shiplayer. صلحها من "بدل المعلومات".`);

  const shop = me.data;
  const phone = shop.contact_phone || shop.label_phone;
  if (!shop.origin_address || !phone) throw new Error('كمل العنوان والنمرة ديال المتجر فالحساب ديالك عند Shiplayer.');

  const amount = String(order.price);
  const res = await call('/orders', 'POST', {
    order_id: remoteId,
    origin: { raw: shop.origin_address, city: shop.origin_city, phone, recipient_name: shop.name },
    destination: { raw: order.address || city.data.resolved.name, city: city.data.resolved.name, phone: order.phone, recipient_name: order.name },
    parcel: { weight_kg: String(kgOf(order)) },
    payment_mode: 'cod',
    cod_amount_mad: amount,
    declared_value_mad: amount,
    ready_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString().slice(0, 19),
    contents: contentsOf(order),
    fragile: options.fragile,
    allow_open: options.allow_open,
    insured: options.insured
  });
  // 409 : un essai précédent avec ce même numéro était déjà passé
  if (!res.ok && res.status !== 409) throw new Error(explain(res));
  // Le client a déjà confirmé. Facultatif : un échec ici ne bloque rien.
  await call(`/orders/${encodeURIComponent(remoteId)}/confirmation`, 'POST', { outcome: 'confirmed' }).catch(() => {});
}

// Ligne du fichier Excel à importer chez Shiplayer, avec les mêmes valeurs que create().
// Le modèle n'a pas de colonne pour l'assurance.
async function fileRow(order, remoteId, options) {
  const city = await call('/cities/suggest?n=1&q=' + encodeURIComponent(String(order.city).slice(0, 80)));
  if (!city.ok) throw new Error(explain(city));
  if (!city.data.resolved) throw new Error(`المدينة "${order.city}" ما عرفهاش Shiplayer. صلحها من "بدل المعلومات".`);
  const name = city.data.resolved.name;
  return [
    order.name, String(order.phone).replace(/[^\d+]/g, '').replace(/^(\+|00)212/, '0'), name, order.address || name, order.price, 'COD',
    contentsOf(order), '', remoteId, kgOf(order), '', '', '',
    options.fragile ? 'oui' : '', options.allow_open ? 'oui' : ''
  ];
}

async function remove(remoteId) {
  const res = await call(`/orders/${encodeURIComponent(remoteId)}`, 'DELETE');
  if (res.ok || res.status === 404) return;
  if (res.status === 401) throw new Error(explain(res));
  throw new Error('الطلب راه خرج من عند Shiplayer. بدلو ولا لغيه من الحساب ديالك تما.');
}

// Étapes d'un colis, de la plus ancienne à la plus récente, sans les répétitions
function stepsOf(list) {
  const events = [];
  [...list].sort((a, b) => a.at < b.at ? -1 : 1).forEach(e => {
    const last = events[events.length - 1];
    if (last && e.status === 'created') return; // les transporteurs renvoient parfois « créé » en retard
    if (!last || last.status !== e.status) events.push({ status: e.status, at: utc(e.at), location: e.location });
  });
  return events;
}

// Suivi pour le client : ni nom, ni téléphone, ni adresse, ni prix. null si la référence n'existe pas.
const followed = new Map();
async function follow(ref) {
  const known = followed.get(ref);
  if (known && Date.now() - known.at < 45000) return known.data;
  const res = await call(`/track/${encodeURIComponent(ref)}`);
  if (res.status === 404) return null;
  if (!res.ok || !res.data || !Array.isArray(res.data.events)) throw new Error(explain(res));
  const t = res.data;
  const data = {
    status: t.status, city: t.destination_city || '', events: stepsOf(t.events),
    eta_from: t.estimated_delivery_from || '', eta_to: t.estimated_delivery_to || ''
  };
  if (followed.size > 500) followed.clear();
  followed.set(ref, { at: Date.now(), data });
  return data;
}

// Colis, argent à recevoir et livraisons ratées, en lecture seule.
// Gardé 45 s pour ne pas appeler Shiplayer à chaque rafraîchissement de l'admin.
let cache = null;
// Shiplayer donne les colis du plus récent au plus ancien, par pages : on remonte par date jusqu'au premier.
const PAGE = 200;
async function allShipments() {
  const first = await call(`/shipments?limit=${PAGE}`);
  if (!first.ok || !Array.isArray(first.data)) return first;
  const seen = new Map(first.data.map(s => [s.shiplayer_ref, s]));
  let last = first.data;
  for (let i = 0; i < 9 && last.length >= PAGE; i++) {
    // Un jour de marge : leurs dates sont en UTC, le filtre en jours marocains
    const day = new Date(Date.parse(utc(last[last.length - 1].created_at)) + 864e5).toISOString().slice(0, 10), before = seen.size;
    const res = await call(`/shipments?limit=${PAGE}&date_to=${day}`);
    if (!res.ok || !Array.isArray(res.data)) return res;
    last = res.data;
    last.forEach(s => seen.set(s.shiplayer_ref, s));
    if (seen.size === before) break;
  }
  return { ...first, data: [...seen.values()] };
}
async function tracking(fresh) {
  if (!fresh && cache && Date.now() - cache.at < 45000) return cache.data;
  const [list, overview, positions, failed, obligations, claims] = await Promise.all([
    allShipments(),
    call('/merchants/me/overview?period=all').catch(() => ({})),
    call('/cod/positions').catch(() => ({})),
    call('/ndr').catch(() => ({})),
    call('/cod/obligations').catch(() => ({})),
    call('/claims').catch(() => ({}))
  ]);
  if (!list.ok) throw new Error(explain(list));
  const reasons = new Map((failed.ok ? failed.data : []).filter(c => c.needs_action).map(c => [c.shiplayer_ref, c.reason_label || c.reason]));

  const open = openClaims(claims);

  const parcels = list.data.map(s => {
    const ours = /^SHRI-(\d+)(-\d+)*$/.exec(s.order_id);
    const events = stepsOf(s.events);
    const leg = s.legs[s.legs.length - 1] || {};
    return {
      ref: s.shiplayer_ref, order_ref: s.order_id, order_id: ours ? Number(ours[1]) : null,
      status: s.status, carrier: leg.carrier_code || '', carrier_ref: leg.carrier_tracking_ref || '',
      name: s.recipient_name || '', phone: s.recipient_phone || '', city: s.dest_city || '',
      contents: s.contents || '', kind: s.kind || 'delivery',
      cod: s.cod_amount_mad, fee: s.total_price_mad, created_at: utc(s.created_at),
      updated_at: utc(s.events.reduce((m, e) => e.at > m ? e.at : m, s.created_at)),
      needs_action: reasons.get(s.shiplayer_ref) || '', events, cancellable: Boolean(s.cancellable),
      claim: open.has(s.shiplayer_ref) ? { unread: Boolean(open.get(s.shiplayer_ref).unread) } : null,
      url: `${BASE}/t/${encodeURIComponent(s.shiplayer_ref)}`
    };
  });
  // Argent en retard : le total par transporteur, et les colis concernés.
  const late = (positions.ok ? positions.data : []).filter(p => Number(p.overdue_mad) > 0);
  const overdue = late.reduce((n, p) => n + Number(p.overdue_mad), 0);
  const today = new Date().toISOString().slice(0, 10);
  const unpaid = (obligations.ok && Array.isArray(obligations.data) ? obligations.data : [])
    .filter(o => Number(o.outstanding_mad) > 0 && o.due_date < today);
  // Les colis ne sont donnés que si leur somme tombe juste, pour ne jamais réclamer un détail faux.
  const exact = Math.abs(unpaid.reduce((n, o) => n + Number(o.outstanding_mad), 0) - overdue) < 0.01;
  const data = {
    parcels,
    failed: failed.ok && Array.isArray(failed.data) ? failed.data.map(failedCase) : null,
    counts: overview.ok ? overview.data.counts : null,
    to_pay: overview.ok ? overview.data.cod.to_pay_mad : null,
    overdue,
    overdue_claim: moneyClaim(claims),
    overdue_by: late.map(p => ({ carrier: p.carrier_code, amount: Number(p.overdue_mad), days: p.oldest_overdue_days })),
    overdue_parcels: exact ? unpaid.map(o => ({
      ref: o.shiplayer_ref, order_ref: o.order_id, carrier: o.carrier_code,
      amount: Number(o.outstanding_mad), delivered_on: o.delivered_on, due_date: o.due_date
    })) : []
  };
  cache = { at: Date.now(), data };
  return data;
}

// Livraison ratée, telle que l'admin en a besoin. todo : le marchand doit décider ;
// sinon le transporteur représente le colis de lui-même.
function failedCase(c) {
  return {
    id: c.id, ref: c.shiplayer_ref, name: c.recipient || '', city: c.city || '', cod: c.cod_mad,
    reason: c.reason || 'unknown', attempt: c.attempt_no, status: c.status,
    todo: c.status === 'open' && c.needs_action !== false,
    hours_left: c.hours_left == null ? null : Math.ceil(c.hours_left),
    suggested: c.suggested_action || '', action: c.action || '', carrier_accepted: Boolean(c.carrier_accepted),
    proposed_address: c.buyer_proposed_address || '', proposed_city: c.buyer_proposed_city || ''
  };
}

// Décision du marchand après un échec. Renvoie false si le transporteur ne l'a pas reçue
// par API : il faut alors lui téléphoner.
async function decide(id, body) {
  const res = await call(`/ndr/${id}/action`, 'POST', body);
  if (!res.ok) throw new Error(explain(res));
  cache = null;
  return Boolean(res.data && res.data.carrier_accepted);
}

// Argent des colis livrés : ce qui reste à recevoir et chaque virement reçu, en lecture seule.
// Mêmes chiffres que « Encaissements » chez Shiplayer (/cod/ledger).
let moneyCache = null;
async function money() {
  if (moneyCache && Date.now() - moneyCache.at < 45000) return moneyCache.data;
  const [res, claims] = await Promise.all([call('/cod/ledger'), call('/claims').catch(() => ({}))]);
  if (!res.ok) throw new Error(res.status === 401 ? explain(res) : 'الفلوس ما بغاوش يتحلو من Shiplayer. عاود جرب من بعد شوية.');
  const { summary: s, remaining, adjustments, transfers, direct } = res.data || {};
  if (!s || !Array.isArray(remaining) || !Array.isArray(transfers)) throw new Error('الفلوس ما بغاوش يتحلو من Shiplayer. عاود جرب من بعد شوية.');
  const n = v => Number(v) || 0;
  const parcel = p => ({
    ref: p.shiplayer_ref, order_ref: p.order_id || '', name: p.recipient || '', city: p.city || '', carrier: p.carrier_code || '',
    shipped_on: p.shipped_on || '', delivered_on: p.delivered_on || '', due_on: p.carrier_due_on || '', state: p.state || '',
    collected: n(p.collected_mad), fee: n(p.shipping_mad), net: n(p.net_mad)
  });
  const data = {
    remaining: n(s.remaining_mad), remaining_parcels: n(s.remaining_parcels),
    // Colis encore en route : ce que les clients vont payer. Absent si Shiplayer ne le donne pas.
    coming: s.to_collect_mad == null ? null : n(s.to_collect_mad), coming_parcels: n(s.to_collect_parcels),
    paid: n(s.paid_mad), paid_transfers: n(s.paid_transfers), paid_parcels: n(s.paid_parcels),
    last: s.last_transfer ? { net: n(s.last_transfer.net_mad), on: s.last_transfer.paid_on || '' } : null,
    parcels: remaining.map(parcel),
    adjustments: (adjustments || []).map(a => ({ label: a.label || '', amount: n(a.amount_mad), on: a.created_on || '' })),
    transfers: transfers.map(t => ({
      id: String(t.id), paid: t.status === 'paid', on: t.paid_on || '', bank_ref: t.bank_reference || '',
      net: n(t.net_mad), parcels_net: n(t.parcels_net_mad), other: n(t.other_mad), count: n(t.parcel_count),
      deductions: (t.deductions || []).map(d => ({ label: d.label || '', amount: n(d.amount_mad) })),
      parcels: (t.parcels || []).map(parcel)
    })),
    direct: (direct || []).map(parcel),
    request: payoutClaim(claims)
  };
  moneyCache = { at: Date.now(), data };
  return data;
}

function utc(at) { return /Z|[+-]\d\d:\d\d$/.test(at) ? at : at + 'Z'; }

// Réclamations encore ouvertes, par colis
function openClaims(res) {
  const list = res.ok && Array.isArray(res.data) ? res.data : [];
  // S'il y en a plusieurs sur un colis, une réponse non lue l'emporte
  return new Map(list.filter(c => c.is_open && c.shiplayer_ref).sort((x, y) => Boolean(x.unread) - Boolean(y.unread)).map(c => [c.shiplayer_ref, c]));
}

// Réclamation sur un colis, envoyée au support de Shiplayer. Une seule ouverte à la fois par colis.
// Réclamation ouverte sur l'argent : la nôtre a toujours le même début de titre
const MONEY = 'Paiement COD en retard';
function moneyClaim(res) {
  const list = (res.ok && Array.isArray(res.data) ? res.data : [])
    .filter(c => c.is_open && !isPayout(c) && (c.category === 'money' || String(c.subject || '').startsWith(MONEY)));
  return list.length ? { unread: list.some(c => c.unread) } : null;
}

// Demande de virement : un message au support, Shiplayer n'a pas d'autre moyen. Une seule ouverte à la fois.
const PAYOUT = 'Demande de virement';
function isPayout(c) { return String(c.subject || '').startsWith(PAYOUT); }
function payoutClaim(res) {
  const list = (res.ok && Array.isArray(res.data) ? res.data : []).filter(c => c.is_open && isPayout(c));
  return list.length ? { unread: list.some(c => c.unread) } : null;
}

async function requestPayout(body) {
  moneyCache = null;
  const { remaining } = await money();
  if (!(remaining > 0)) throw new Error('ما باقي ليك حتى درهم عندهم.');
  const res = await call('/claims');
  if (!res.ok) throw new Error(explain(res));
  if (payoutClaim(res)) throw new Error('كاين طلب تحويل محلول من قبل.');
  const sent = await call('/claims', 'POST', { category: 'money', subject: `${PAYOUT} : ${remaining.toFixed(2)} DH`, body, shiplayer_ref: null });
  if (!sent.ok) throw new Error(explain(sent));
  moneyCache = null;
}

async function claimMoney(body) {
  const { overdue } = await tracking(true);
  if (!overdue) throw new Error('ما بقات حتى فلوس معطلة.');
  const res = await call('/claims');
  if (!res.ok) throw new Error(explain(res));
  if (moneyClaim(res)) throw new Error('كاينة شكاية محلولة على الفلوس من قبل.');
  const sent = await call('/claims', 'POST', { category: 'money', subject: `${MONEY} : ${overdue} DH`, body, shiplayer_ref: null });
  if (!sent.ok) throw new Error(explain(sent));
  cache = null;
}

async function claim(ref, body) {
  const res = await call('/claims');
  if (!res.ok) throw new Error(explain(res));
  if (openClaims(res).has(ref)) { cache = null; throw new Error('كاينة شكاية محلولة على هاد الطرد من قبل.'); }
  const sent = await call('/claims', 'POST', { category: 'parcel', subject: `Colis ${ref}`, body, shiplayer_ref: ref });
  if (!sent.ok) throw new Error(explain(sent));
  cache = null;
  // Numéro de la réclamation, pour y joindre les photos. L'envoi a réussi : une erreur ici ne doit pas faire croire le contraire.
  const d = sent.data || {}, id = d.id || d.claim_id || (d.claim && d.claim.id);
  if (id) return id;
  const found = openClaims(await call('/claims').catch(() => ({}))).get(ref);
  return found ? found.id : null;
}

// Photo jointe à une réclamation : Shiplayer attend le fichier brut (JPG ou PNG, 5 Mo au plus)
async function claimPhoto(id, file, type, name) {
  let res;
  try {
    res = await fetch(`${BASE}/claims/${id}/files?filename=${encodeURIComponent(name)}`, {
      method: 'PUT', headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': type }, body: file, signal: AbortSignal.timeout(25000)
    });
  } catch (e) { throw new Error('Shiplayer ما جاوبش. عاود جرب من بعد شوية.'); }
  if (!res.ok) throw new Error(explain({ status: res.status, ok: false, data: await res.json().catch(() => null) }));
}

async function label(ref) {
  const res = await fetch(`${BASE}/shipments/${encodeURIComponent(ref)}/label.pdf`, {
    headers: { Authorization: `Bearer ${KEY}` }, signal: AbortSignal.timeout(9000)
  });
  if (!res.ok) throw new Error('التيكيت ما بغاتش تحل. جربها من Shiplayer.');
  return Buffer.from(await res.arrayBuffer());
}

// Annule un colis avant le ramassage, chez le transporteur puis chez Shiplayer. Après, ils refusent et rien ne change.
async function cancel(ref) {
  const res = await call(`/shipments/${encodeURIComponent(ref)}/cancel`, 'POST');
  cache = null;
  if (!res.ok) throw new Error(explain(res));
}

module.exports = { enabled: Boolean(KEY), city, create, fileRow, remove, tracking, follow, cancel, label, claim, claimPhoto, claimMoney, decide, money, requestPayout };
