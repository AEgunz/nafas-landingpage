// Notifications de l'admin (Web Push) : elles arrivent même quand l'application est fermée.
// Les clés sont créées une fois et gardées dans la table settings, jamais dans le code.
const crypto = require('crypto');
const { PRODUCTS, productOf, KEYCHAINS } = require('./products');
// Un problème ici ne doit couper que les notifications, jamais la boutique
let webpush = null;
try {
  webpush = require('web-push');
} catch (error) {
  console.error('web-push unavailable:', error.message);
}

const SITE = process.env.SITE_URL || 'https://www.shrishop.online';
const ROAD = ['picked_up', 'carrier_received', 'in_transit', 'at_handoff', 'out_for_delivery'];
const FIX = ['attempt_failed', 'returning', 'lost'];

const TEXT = {
  ar: {
    welcome: 'الإشعارات خدامين', welcomeBody: 'غيوصلوك الطلبات الجداد والليفريزون حتى ملي يكون التطبيق مسدود.',
    order: 'طلب جديد', photo: 'تصويرة جديدة من واتساب', currency: 'درهم', comma: '، ', many: 'حوايج جداد فالتتبع', action: 'خاصك تجاوب عند Shiplayer',
    road: 'خداه الليفرور', delivered: 'توصل', attempt_failed: 'ما توصلش فهاد المحاولة', returning: 'راجع ليك', lost: 'تلف', returned: 'رجع ليك'
  },
  en: {
    welcome: 'Notifications are on', welcomeBody: 'New orders and deliveries will reach you even when the app is closed.',
    order: 'New order', photo: 'New WhatsApp photo', currency: 'MAD', comma: ', ', many: 'updates in Tracking', action: 'You need to reply on Shiplayer',
    road: 'Picked up by courier', delivered: 'Delivered', attempt_failed: 'Delivery attempt failed', returning: 'Coming back to you', lost: 'Lost', returned: 'Returned to you'
  }
};

// Même règle que le badge rouge de l'admin (newsOf dans admin.html)
function newsOf(p) {
  if (!p.needs_action && ROAD.includes(p.status)) return 'road';
  if (p.needs_action || FIX.includes(p.status) || p.status === 'delivered' || p.status === 'returned') return `${p.status}|${p.needs_action}`;
  return '';
}

module.exports = function createPush({ dbGet, dbQuery, dbRun }) {
  async function setting(key, make) {
    const read = () => dbGet('SELECT value FROM settings WHERE key = ?', [key]);
    let row = await read();
    if (!row && make) {
      await dbRun('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', [key, make()]);
      row = await read();
    }
    return row ? row.value : null;
  }

  async function keys() {
    return JSON.parse(await setting('push_keys', () => JSON.stringify(webpush.generateVAPIDKeys())));
  }

  async function subscribe(sub, lang) {
    const ok = sub && typeof sub.endpoint === 'string' && sub.endpoint.length < 1000 && /^https:\/\//.test(sub.endpoint) &&
      sub.keys && typeof sub.keys.p256dh === 'string' && typeof sub.keys.auth === 'string';
    if (!ok) return false;
    const data = JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
    await dbRun(`
      INSERT INTO push_devices (endpoint, data, lang) VALUES (?, ?, ?)
      ON CONFLICT (endpoint) DO UPDATE SET data = excluded.data, lang = excluded.lang
    `, [sub.endpoint, data, lang === 'en' ? 'en' : 'ar']);
    return true;
  }

  async function unsubscribe(endpoint) {
    await dbRun('DELETE FROM push_devices WHERE endpoint = ?', [String(endpoint || '')]);
  }

  // build(texts) -> { title, body, tag, view }. Ne lance jamais d'erreur.
  async function send(build, only) {
    try {
      const devices = await dbQuery('SELECT endpoint, data, lang FROM push_devices');
      const list = only ? devices.filter(d => d.endpoint === only) : devices;
      if (!list.length) return 0;
      const { publicKey, privateKey } = await keys();
      const results = await Promise.all(list.map(async d => {
        const lang = TEXT[d.lang] ? d.lang : 'ar';
        try {
          await webpush.sendNotification(JSON.parse(d.data), JSON.stringify({ ...build(TEXT[lang], lang), lang }), {
            vapidDetails: { subject: SITE, publicKey, privateKey }, TTL: 86400, urgency: 'high', timeout: 5000
          });
          return true;
        } catch (error) {
          // 404 / 410 : appareil désinscrit
          if (error.statusCode === 404 || error.statusCode === 410) await unsubscribe(d.endpoint);
          else console.error('Push failed:', error.statusCode || error.message);
          return false;
        }
      }));
      return results.filter(Boolean).length;
    } catch (error) {
      console.error('Push failed:', error.message);
      return 0;
    }
  }

  const welcome = endpoint => send(t => ({ title: t.welcome, body: t.welcomeBody, tag: 'welcome', view: 'orders' }), endpoint);

  // « 1 كاس + 1 بورت كلي القلب » : les porte-clés pris avec le mug sont écrits dans les notes
  const MODEL = { ar: { heart: 'بورت كلي قلب', round: 'بورت كلي دائري' }, en: { heart: 'heart keychain', round: 'round keychain' } };
  function whatOf(o, lang) {
    const main = `${o.quantity} ${PRODUCTS[productOf(o)].unit[lang]}`, line = /بورت كلي: ([^"\\\n]*)/.exec(String(o.notes || ''));
    if (!line || productOf(o) === 'belt') return main;
    const keys = Object.keys(KEYCHAINS).flatMap(k => {
      const n = new RegExp(`${KEYCHAINS[k]} × (\\d+)`).exec(line[1]);
      return n ? [`${n[1]} ${MODEL[lang][k]}`] : [];
    });
    return (productOf(o) === 'key' && keys.length ? keys : [main, ...keys]).join(' + ');
  }
  const newOrder = o => send((t, lang) => ({
    title: t.order, body: `${o.name}${t.comma}${o.city}\n${whatOf(o, lang)}${t.comma}${o.price} ${t.currency}`,
    tag: `order-${o.id}`, view: 'orders'
  }));

  const newPhoto = phone => send(t => ({ title: t.photo, body: phone ? `+${phone}` : '', tag: `wa-photo-${phone}`, view: 'messages' }));

  // Compare avec ce qui a déjà été annoncé. L'écriture conditionnelle évite les doublons
  // quand deux instances voient le même changement.
  async function parcels(list) {
    try {
      const now = list.map(p => ({ p, state: newsOf(p) })).filter(x => x.state);
      const first = !(await setting('push_parcels_ready'));
      if (first) {
        if (now.length) {
          await dbRun(`INSERT INTO push_parcels (ref, state) VALUES ${now.map(() => '(?, ?)').join(', ')} ON CONFLICT (ref) DO NOTHING`,
            now.flatMap(x => [x.p.ref, x.state]));
        }
        await setting('push_parcels_ready', () => '1');
        return;
      }
      const known = new Map((await dbQuery('SELECT ref, state FROM push_parcels')).map(r => [r.ref, r.state]));
      const news = [];
      for (const { p, state } of now) {
        const old = known.get(p.ref);
        if (state === 'road' ? old : old === state) continue;
        const rows = await dbQuery(`
          INSERT INTO push_parcels (ref, state) VALUES (?, ?)
          ON CONFLICT (ref) DO UPDATE SET state = excluded.state WHERE push_parcels.state <> excluded.state
          RETURNING ref
        `, [p.ref, state]);
        if (rows.length) news.push({ p, state });
      }
      if (news.length > 3) {
        await send(t => ({ title: `${news.length} ${t.many}`, body: news.slice(0, 4).map(x => x.p.name).join(t.comma), tag: 'parcels', view: 'track' }));
      } else {
        for (const { p, state } of news) {
          await send(t => ({
            title: state === 'road' ? t.road : t[p.status] || t.action,
            body: `${p.name}${t.comma}${p.city}${p.needs_action ? `\n${t.action}: ${p.needs_action}` : ''}`,
            tag: `parcel-${p.ref}`, view: 'track'
          }));
        }
      }
    } catch (error) {
      console.error('Parcel notifications failed:', error.message);
    }
  }

  // Adresse secrète que Shiplayer appelle à chaque changement de statut
  const hookToken = () => setting('shiplayer_hook', () => crypto.randomBytes(24).toString('hex'));
  const hookUrl = async () => `${SITE}/api/hooks/shiplayer/${await hookToken()}`;
  async function isHook(token) {
    const a = Buffer.from(String(token)), b = Buffer.from((await setting('shiplayer_hook')) || '');
    return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  // Dernier appel reçu de Shiplayer
  const heard = () => dbRun('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    ['shiplayer_hook_at', new Date().toISOString()]);
  const lastHeard = async () => (await setting('shiplayer_hook_at')) || '';

  return { publicKey: async () => (await keys()).publicKey, subscribe, unsubscribe, welcome, newOrder, newPhoto, parcels, hookUrl, isHook, heard, lastHeard };
};
