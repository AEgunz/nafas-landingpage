const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const { WebSocketServer } = require('ws');
const { Pool } = require('pg');
const { brand: brandLabel } = require('./label');
const shiplayer = require('./shiplayer');
const ordersFile = require('./orders-file');
const { PRODUCTS, productOf, beltOffer, BELT_COOKIE, BELT_PRICES_AFTER, KEYCHAINS, KEYCHAIN_MAX, keychainTotal, keychainAlone, mugsTotal } = require('./products');
const { publicOrders } = require('./public-orders');

const app = express();
const PORT = process.env.PORT || 3000;
const isVercel = Boolean(process.env.VERCEL || process.env.NOW_BUILD || process.env.AWS_LAMBDA_FUNCTION_NAME);

// Create HTTP server for Express & WebSockets
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

function broadcastNewOrder(orderData) {
  const payload = JSON.stringify({ type: 'NEW_ORDER', order: orderData });
  wss.clients.forEach(client => {
    if (client.readyState === 1 /* OPEN */) {
      client.send(payload);
    }
  });
}

function broadcastStockUpdate(stockInfo) {
  const payload = JSON.stringify({ type: 'STOCK_UPDATE', stock: stockInfo });
  wss.clients.forEach(client => {
    if (client.readyState === 1 /* OPEN */) {
      client.send(payload);
    }
  });
}

wss.on('connection', (ws) => {
  console.log('⚡ Admin connected to WebSockets');
  ws.send(JSON.stringify({ type: 'CONNECTED', message: 'Connected to real-time stream' }));
});

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Explicit SEO & AI Metadata Routes
app.get('/robots.txt', (req, res) => {
  res.type('text/plain; charset=utf-8');
  res.sendFile(path.join(__dirname, 'public', 'robots.txt'));
});

app.get('/sitemap.xml', (req, res) => {
  res.type('application/xml; charset=utf-8');
  res.sendFile(path.join(__dirname, 'public', 'sitemap.xml'));
});

app.get('/llms.txt', (req, res) => {
  res.type('text/plain; charset=utf-8');
  res.sendFile(path.join(__dirname, 'public', 'llms.txt'));
});

app.get('/ai-catalog.json', (req, res) => {
  res.type('application/json; charset=utf-8');
  res.sendFile(path.join(__dirname, 'public', 'ai-catalog.json'));
});

// Serve static files. Never expose the project root: it holds server.js, database.db, etc.
// Lets the ShriShop Android app (android-twa) open the admin full screen and show its notifications
app.get('/.well-known/assetlinks.json', (req, res) => {
  res.json([{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {
      namespace: 'android_app',
      package_name: 'online.shrishop.admin',
      sha256_cert_fingerprints: ['28:9B:89:E4:6F:6C:3B:14:D8:99:E4:EC:38:1D:FB:8D:6E:6C:E8:ED:D9:0E:84:19:3C:9F:1D:67:89:F9:51:B7']
    }
  }]);
});

// Vercel gives every file the same date, so the usual ETag only changes with the file size: a new page of the
// same size (60 -> 50 DH) was answered 304 and visitors kept the old price. Pages get one ETag per deployment.
const PAGE_ETAG = 'W/"' + (process.env.VERCEL_GIT_COMMIT_SHA || Date.now()) + '"';
function pageEtag(req, res, next) {
  if (!/^\/(api\/|assets\/|hizam)/.test(req.path)) res.setHeader('ETag', PAGE_ETAG);
  next();
}
app.use(pageEtag);
app.use('/assets', express.static(path.join(__dirname, 'public', 'assets')));
app.use('/assets', express.static(path.join(__dirname, 'assets')));
app.use(express.static(path.join(__dirname, 'public')));

const { neon } = require('@neondatabase/serverless');

// ==================== DATABASE INITIALIZATION ====================

const databaseUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.NEON_DATABASE_URL || process.env.POSTGRES_URL_NON_POOLING;

let neonSql = null;
let sqliteDb = null;

if (databaseUrl) {
  try {
    neonSql = neon(databaseUrl);
    console.log('🐘 Neon Serverless HTTP driver configured!');
  } catch (err) {
    console.error('Failed to configure Neon Serverless driver:', err);
  }
}

if (!neonSql && !isVercel) {
  function initSqlite() {
    const localDbPath = path.join(__dirname, 'database.db');
    const tmpDbPath = path.join('/tmp', 'database.db');

    let dbFile = localDbPath;
    if (isVercel) {
      if (!fs.existsSync(tmpDbPath) && fs.existsSync(localDbPath)) {
        try { fs.copyFileSync(localDbPath, tmpDbPath); } catch (e) {}
      }
      dbFile = tmpDbPath;
    }

    try {
      const { DatabaseSync } = require('node:sqlite');
      return new DatabaseSync(dbFile);
    } catch (e1) {
      try {
        const BetterSqlite = require('better-sqlite3');
        return new BetterSqlite(dbFile);
      } catch (e2) {
        throw new Error('No SQLite driver available.');
      }
    }
  }
  sqliteDb = initSqlite();
}

function formatPgSql(sql) {
  let paramIdx = 1;
  let formatted = sql.replace(/\?/g, () => `$${paramIdx++}`);
  formatted = formatted.replace(/INTEGER PRIMARY KEY AUTOINCREMENT/gi, 'SERIAL PRIMARY KEY');
  formatted = formatted.replace(/DATETIME DEFAULT CURRENT_TIMESTAMP/gi, 'TIMESTAMP DEFAULT CURRENT_TIMESTAMP');
  return formatted;
}

async function dbQuery(sql, params = []) {
  if (neonSql) {
    return await neonSql.query(formatPgSql(sql), params);
  } else {
    return sqliteDb.prepare(sql).all(...params);
  }
}

async function dbGet(sql, params = []) {
  if (neonSql) {
    const rows = await neonSql.query(formatPgSql(sql), params);
    return rows[0] || null;
  } else {
    return sqliteDb.prepare(sql).get(...params) || null;
  }
}

async function dbRun(sql, params = []) {
  if (neonSql) {
    let pgSql = formatPgSql(sql);
    if (pgSql.trim().toUpperCase().startsWith('INSERT') && !pgSql.toUpperCase().includes('RETURNING')) {
      pgSql += ' RETURNING *';
    }
    const rows = await neonSql.query(pgSql, params);
    const lastId = rows && rows[0] ? rows[0].id : null;
    return { lastInsertRowid: lastId, changes: rows ? rows.length : 1 };
  } else {
    const res = sqliteDb.prepare(sql).run(...params);
    return { lastInsertRowid: res.lastInsertRowid, changes: res.changes };
  }
}

async function dbExec(sql) {
  if (neonSql) {
    await neonSql.query(formatPgSql(sql));
  } else {
    sqliteDb.exec(sql);
  }
}

// Helper function to hash password
function hashPassword(password) {
  return crypto.createHash('sha256').update(password + '_nasal_salt').digest('hex');
}

// Old built-in password. Only used to detect installs that never changed it.
const LEGACY_DEFAULT_PASSWORD_HASH = hashPassword('admin123');

// Optional ADMIN_PASSWORD env variable: sets the first password, or replaces the old
// built-in one. It never overrides a password the admin has already changed.
function getEnvAdminPassword() {
  const password = process.env.ADMIN_PASSWORD;
  if (!password) return null;
  if (password.length < 6 || hashPassword(password) === LEGACY_DEFAULT_PASSWORD_HASH) {
    console.error('ADMIN_PASSWORD ignored: use at least 6 characters and not the old default password.');
    return null;
  }
  return password;
}

async function initAdminPassword() {
  const row = await dbGet('SELECT value FROM settings WHERE key = ?', ['admin_password']);
  const envPassword = getEnvAdminPassword();

  if (row) {
    if (row.value !== LEGACY_DEFAULT_PASSWORD_HASH) return;
    if (envPassword) {
      await dbRun('UPDATE settings SET value = ? WHERE key = ? AND value = ?', [hashPassword(envPassword), 'admin_password', LEGACY_DEFAULT_PASSWORD_HASH]);
      console.log('Old default admin password replaced with ADMIN_PASSWORD.');
    } else {
      console.warn('⚠️ SECURITY: the admin password is still the old default. Change it from the dashboard now.');
    }
    return;
  }

  if (!envPassword && isVercel) {
    // Do not write a generated password to hosted logs; login stays closed until this is set.
    console.error('No admin password configured. Set ADMIN_PASSWORD and redeploy.');
    return;
  }

  const password = envPassword || crypto.randomBytes(12).toString('base64url');
  const result = await dbRun(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING',
    ['admin_password', hashPassword(password)]
  );
  if (!envPassword && result.changes > 0) {
    console.log(`🔑 First-run admin password (shown only once, change it after login): ${password}`);
  }
}

// Stateless HMAC Auth Tokens (for Vercel Serverless Functions persistence)
const AUTH_SECRET = process.env.ADMIN_AUTH_SECRET || databaseUrl || (!isVercel ? crypto.randomBytes(32).toString('hex') : '');

function generateAuthToken() {
  const timestamp = Date.now();
  const payload = `admin_${timestamp}`;
  const signature = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('hex');
  return `${payload}.${signature}`;
}

function verifyAuthToken(token) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;

  const [payload, signature] = parts;
  try {
    const expectedSignature = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('hex');
    const sigBuf = Buffer.from(signature, 'hex');
    const expBuf = Buffer.from(expectedSignature, 'hex');

    if (sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf)) {
      const timestamp = parseInt(payload.replace('admin_', ''), 10);
      if (isNaN(timestamp)) return false;
      const ageMs = Date.now() - timestamp;
      const maxAgeMs = 30 * 24 * 60 * 60 * 1000; // 30 days
      return ageMs >= 0 && ageMs < maxAgeMs;
    }
  } catch (e) {
    return false;
  }
  return false;
}

const push = require('./push')({ dbGet, dbQuery, dbRun });

// Initialize Database Tables
async function initTables() {
  if (!neonSql && !sqliteDb) {
    throw new Error('DATABASE_URL is required for database access on Vercel.');
  }

  if (neonSql) {
    await dbGet('SELECT 1 AS database_ready');
  }

  await dbExec(`
      CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        phone TEXT NOT NULL,
        city TEXT NOT NULL,
        quantity INTEGER NOT NULL DEFAULT 1,
        address TEXT DEFAULT '',
        price REAL NOT NULL DEFAULT 199.0,
        status TEXT DEFAULT 'جديد',
        notes TEXT DEFAULT '',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
  `);

  await dbExec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
  `);

  await dbExec(`
      CREATE TABLE IF NOT EXISTS packs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        quantity INTEGER NOT NULL DEFAULT 1,
        price REAL NOT NULL DEFAULT 199.0,
        old_price REAL DEFAULT 0.0,
        badge TEXT DEFAULT '',
        sort_order INTEGER DEFAULT 0,
        active INTEGER DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
  `);

  await dbExec(`
      CREATE TABLE IF NOT EXISTS stock (
        id INTEGER PRIMARY KEY,
        total_stock INTEGER NOT NULL DEFAULT 100,
        remaining_stock INTEGER NOT NULL DEFAULT 30,
        auto_decrement INTEGER DEFAULT 1,
        low_stock_threshold INTEGER DEFAULT 10,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
  `);

  await dbExec(`
      CREATE TABLE IF NOT EXISTS order_delivery (
        order_id INTEGER PRIMARY KEY,
        remote_id TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        sent INTEGER NOT NULL DEFAULT 0,
        error TEXT DEFAULT ''
      );
  `);

  await dbExec(`
      CREATE TABLE IF NOT EXISTS push_devices (
        endpoint TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        lang TEXT NOT NULL DEFAULT 'ar'
      );
  `);

  await dbExec(`
      CREATE TABLE IF NOT EXISTS push_parcels (
        ref TEXT PRIMARY KEY,
        state TEXT NOT NULL
      );
  `);

  await dbExec(`
      CREATE TABLE IF NOT EXISTS push_conversations (
        id TEXT PRIMARY KEY,
        messages INTEGER NOT NULL
      );
  `);

  // Customers already told about a stage of their parcel. id = "SHP...:road1"
  await dbExec(`
      CREATE TABLE IF NOT EXISTS client_messages (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL
      );
  `);

  // One statement per call: Neon rejects several in the same query
  await dbExec(`
      CREATE TABLE IF NOT EXISTS order_parcel_options (
        order_id INTEGER PRIMARY KEY,
        fragile INTEGER NOT NULL,
        allow_open INTEGER NOT NULL,
        insured INTEGER NOT NULL
      );
  `);

  // Money spent outside orders (ads, packing...), used for the profit on the admin home page
  await dbExec(`
      CREATE TABLE IF NOT EXISTS expenses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        day TEXT NOT NULL,
        label TEXT NOT NULL,
        amount REAL NOT NULL
      );
  `);

  // Last good answers of Shiplayer, one per day: the admin still shows its numbers when Shiplayer is down
  await dbExec(`
      CREATE TABLE IF NOT EXISTS shiplayer_copies (
        kind TEXT NOT NULL,
        day TEXT NOT NULL,
        at TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (kind, day)
      );
  `);

  // Delivered things that are not a mug, a keychain or a belt: from the shop or not, and their cost
  await dbExec(`
      CREATE TABLE IF NOT EXISTS parcel_sources (
        ref TEXT PRIMARY KEY,
        shop INTEGER NOT NULL,
        cost REAL
      );
  `);
  // Parcels the customer has, though the carrier never said so: the merchant's own word
  await dbExec(`
      CREATE TABLE IF NOT EXISTS parcels_received (
        ref TEXT PRIMARY KEY,
        at TEXT NOT NULL
      );
  `);
  // Photos sent with an order from the mugs page (JPEG in base64): kind = photo (the customer's own), mug, heart or round (the preview as placed by the customer)
  await dbExec(`
      CREATE TABLE IF NOT EXISTS order_photos (
        order_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        size INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (order_id, kind)
      );
  `);
  // Photos customers send to the WhatsApp agent (JPEG, PNG or WebP in base64). phone = their WhatsApp id
  await dbExec(`
      CREATE TABLE IF NOT EXISTS wa_photos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id TEXT NOT NULL UNIQUE,
        phone TEXT NOT NULL,
        type TEXT NOT NULL,
        size INTEGER NOT NULL,
        data TEXT NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
  `);
  // Sold by hand, without delivery: only the merchant knows about them. amount = the whole sale
  await dbExec(`
      CREATE TABLE IF NOT EXISTS offline_sales (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        day TEXT NOT NULL,
        kind TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        amount REAL NOT NULL,
        online INTEGER NOT NULL DEFAULT 0,
        wholesale INTEGER NOT NULL DEFAULT 0
      );
  `);
  // Tables made before these two columns
  for (const column of ['online', 'wholesale']) {
    const there = () => dbGet(`SELECT ${column} FROM offline_sales LIMIT 1`);
    try { await there(); } catch (missing) {
      // Another instance may have added it in the meantime: only a column still missing is an error
      try { await dbExec(`ALTER TABLE offline_sales ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`); } catch (e) { await there(); }
    }
  }

  // Discount codes, managed in the admin. amount = DH off the whole order; pack_only = needs a mug with a keychain
  await dbExec(`
      CREATE TABLE IF NOT EXISTS coupons (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        code TEXT NOT NULL UNIQUE,
        amount INTEGER NOT NULL,
        pack_only INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1,
        uses INTEGER NOT NULL DEFAULT 0
      );
  `);

  await initAdminPassword();

  // Pre-populate default packs only when the table is empty, so admin edits survive restarts
  const checkPacks = await dbGet('SELECT COUNT(*) as count FROM packs');
  if (!checkPacks || parseInt(checkPacks.count, 10) === 0) {
    await dbRun(`
      INSERT INTO packs (name, quantity, price, old_price, badge, sort_order, active)
      VALUES
        ('1 Mug Personnalisé', 1, 80.0, 120.0, '', 1, 1),
        ('Pack 2 Mugs', 2, 150.0, 160.0, '🔥 Économisez 10 DH', 2, 1),
        ('Pack 3 Mugs', 3, 200.0, 240.0, '🎁 Économisez 40 DH', 3, 1)
    `);
    console.log('Default product packs created: 1 Mug = 80 DH, 2 Mugs = 150 DH, 3 Mugs = 200 DH.');
  }

  // Once only: the saved one-mug offer goes back from 85 to 80 DH, the price in the ads. Later edits in the admin are left alone.
  const restored = await dbRun('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING', ['one_mug_80', '1']);
  if (restored.changes > 0) await dbRun('UPDATE packs SET price = 80 WHERE quantity = 1 AND price = 85');

  // Initialize Stock level if empty
  const checkStock = await dbGet('SELECT COUNT(*) as count FROM stock');
  if (!checkStock || parseInt(checkStock.count, 10) === 0) {
    await dbRun('INSERT INTO stock (id, total_stock, remaining_stock, auto_decrement, low_stock_threshold) VALUES (1, 100, 30, 1, 10)');
    console.log('Default stock initialized: 30 / 100.');
  }
}

// Un échec passager (réseau, deux instances qui démarrent ensemble) ne doit pas bloquer
// l'instance : la requête réessaie, et un nouvel essai repart à la requête suivante.
let databaseReady = null;
function whenDatabaseReady() {
  if (!databaseReady) {
    databaseReady = initTables().catch(error => {
      databaseReady = null;
      console.error('Database initialization failed:', error.message);
      throw error;
    });
  }
  return databaseReady;
}
whenDatabaseReady().catch(() => {});

app.use('/api', async (req, res, next) => {
  try {
    await whenDatabaseReady().catch(() => new Promise(done => setTimeout(done, 300)).then(whenDatabaseReady));
  } catch (error) {
    res.status(503).json({ success: false, message: 'قاعدة البيانات غير متاحة حالياً. يرجى المحاولة لاحقاً.' });
    return;
  }
  next();
});

app.get('/api/health', async (req, res) => {
  try {
    await dbGet('SELECT 1 AS database_ready');
    res.json({ success: true, database: 'connected' });
  } catch (error) {
    console.error('Database health check failed:', error.message);
    res.status(503).json({ success: false, database: 'unavailable' });
  }
});

async function getStockInfo() {
  let stock = null;
  try {
    stock = await dbGet('SELECT * FROM stock WHERE id = 1');
  } catch (e) {}

  if (!stock) {
    stock = { total_stock: 100, remaining_stock: 30, auto_decrement: 1, low_stock_threshold: 10 };
    try {
      await dbRun('INSERT INTO stock (id, total_stock, remaining_stock, auto_decrement, low_stock_threshold) VALUES (1, 100, 30, 1, 10)');
    } catch (e) {}
  }

  return {
    total_stock: stock.total_stock,
    remaining_stock: stock.remaining_stock,
    auto_decrement: Boolean(stock.auto_decrement),
    low_stock_threshold: stock.low_stock_threshold,
    is_low: stock.remaining_stock <= stock.low_stock_threshold,
    is_out_of_stock: stock.remaining_stock <= 0
  };
}

// Authentication Middleware for Admin Routes
function authenticateAdmin(req, res, next) {
  if (!AUTH_SECRET) {
    return res.status(503).json({ success: false, message: 'إعدادات حماية لوحة التحكم غير مكتملة.' });
  }

  const authHeader = req.headers['authorization'];
  const token = (authHeader && authHeader.split(' ')[1]) || req.query.token;

  if (!token || !verifyAuthToken(token)) {
    return res.status(401).json({ success: false, message: 'غير مسموح. يرجى تسجيل الدخول.' });
  }
  next();
}

// ==================== PUBLIC API ENDPOINTS ====================

// Get Public Stock Status
app.get('/api/stock', async (req, res) => {
  try {
    const stock = await getStockInfo();
    res.json({ success: true, stock });
  } catch (error) {
    console.error('Error fetching stock:', error);
    res.status(500).json({ success: false, message: 'خطأ في جلب بيانات المخزون.' });
  }
});

// Get Active Packs / Offers
// Dernières commandes non annulées, avec le prénom et la ville seulement (voir public-orders.js)
app.get('/api/recent-orders', async (req, res) => {
  try {
    const rows = await dbQuery("SELECT name, city, created_at FROM orders WHERE status NOT IN ('ملغى', 'ملغي') ORDER BY id DESC LIMIT 40");
    res.set('Cache-Control', 'public, max-age=0, s-maxage=300');
    res.json({ success: true, orders: publicOrders(rows) });
  } catch (error) {
    console.error('Error reading recent orders:', error);
    res.status(500).json({ success: false, orders: [] });
  }
});

app.get('/api/packs', async (req, res) => {
  try {
    const packs = await dbQuery('SELECT * FROM packs WHERE active = 1 ORDER BY sort_order ASC, id ASC');
    res.json({ success: true, packs });
  } catch (error) {
    console.error('Error fetching public packs:', error);
    res.status(500).json({ success: false, message: 'خطأ أثناء جلب عروض الأسعار.' });
  }
});

// Same code whatever the case, the spaces or the kind of digits typed. '' = cannot be a code
function couponCode(v) {
  const code = String(v ?? '').replace(/\s+/g, '').replace(/[٠-٩]/g, c => c.charCodeAt(0) - 1632).toUpperCase();
  return /^[\p{L}\p{N}_-]{3,20}$/u.test(code) ? code : '';
}
const findCoupon = async v => { const code = couponCode(v); return code ? dbGet('SELECT * FROM coupons WHERE code = ? AND active = 1', [code]) : null; };

// Tells the page whether to show the code box, never which codes exist
app.get('/api/coupon', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, any: Boolean(await dbGet('SELECT id FROM coupons WHERE active = 1 LIMIT 1')) });
  } catch (error) {
    console.error('Error reading coupons:', error);
    res.status(500).json({ success: false, any: false });
  }
});

app.get('/api/coupon/:code', async (req, res) => {
  try {
    const found = await findCoupon(req.params.code);
    res.set('Cache-Control', 'no-store');
    if (!found) return res.status(404).json({ success: false, message: 'هاد الكود ما خدامش.' });
    res.json({ success: true, coupon: { code: found.code, amount: Number(found.amount), pack_only: Boolean(found.pack_only) } });
  } catch (error) {
    console.error('Error reading coupon:', error);
    res.status(500).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  }
});

// Submit a new order
app.post('/api/orders', async (req, res) => {
  try {
    const { name, phone, city, qty, quantity, pack_id, address } = req.body;

    let orderQty = parseInt(qty || quantity || 1, 10);
    const clientName = (name || '').trim();
    const clientPhone = (phone || '').trim();
    const clientCity = (city || '').trim();
    const clientAddress = (address || '').trim();

    if (!clientName || !clientPhone || !clientCity) {
      return res.status(400).json({
        success: false,
        message: 'يرجى ملء جميع الحقول الإجبارية (الاسم، الهاتف، المدينة).'
      });
    }

    let price = 0;
    let orderNotes = '';
    let coupon = null;
    const keysOnly = req.body.productType === 'custom_keychain'; // keychains without a mug
    const isCustom = keysOnly || req.body.productType === 'custom_mug';
    if (isCustom) {
      const requestedQuantity = keysOnly ? 0 : Number(qty || quantity || 1);
      if (!Number.isInteger(requestedQuantity) || (!keysOnly && requestedQuantity < 1) || requestedQuantity > 50) {
        return res.status(400).json({ success: false, message: 'الكمية غير صالحة.' });
      }

      const instructions = typeof req.body.instructions === 'string' ? req.body.instructions.trim() : '';
      if (instructions.length > 2000) {
        return res.status(400).json({ success: false, message: 'تفاصيل التصميم أطول من الحد المسموح.' });
      }

      // Keychains go first in the instructions, so the admin page shows them with the order.
      const wanted = req.body.keychains || {};
      const counts = Object.keys(KEYCHAINS).map(k => [k, Number(wanted[k] || 0)]);
      const keychainCount = counts.reduce((sum, [, n]) => sum + n, 0);
      if (counts.some(([, n]) => !Number.isInteger(n) || n < 0 || n > KEYCHAIN_MAX) || (keysOnly && !keychainCount)) {
        return res.status(400).json({ success: false, message: 'عدد البورت كلي غير صالح.' });
      }
      price = keysOnly ? keychainAlone(keychainCount) : mugsTotal(requestedQuantity) + keychainTotal(keychainCount, requestedQuantity);
      if (req.body.coupon) {
        coupon = await findCoupon(req.body.coupon);
        // Stopped while the page was open: the customer must see the real price before ordering
        if (!coupon || (coupon.pack_only && (keysOnly || !keychainCount))) {
          return res.status(409).json({ success: false, coupon: false, message: 'هاد الكود ما خدامش.' });
        }
        price -= Number(coupon.amount);
      }
      // Extra protective packing the customer chose for a mug. Same amount as in mugs.html.
      const fragile = !keysOnly && req.body.fragile === true;
      if (fragile) price += 5;
      const keychainText = counts.filter(([, n]) => n).map(([k, n]) => `${KEYCHAINS[k]} × ${n}`).join('، ');

      orderQty = keysOnly ? keychainCount : requestedQuantity;
      orderNotes = `${PRODUCTS[keysOnly ? 'key' : 'mug'].tag}\n${JSON.stringify({
        instructions: [keychainText && `بورت كلي: ${keychainText}`, fragile && 'تغليف فراجيل (+5 درهم)', coupon && `كود: ${coupon.code} (ناقص ${coupon.amount} درهم)`, instructions].filter(Boolean).join('\n')
      })}`;
    }

    const isBelt = req.body.productType === 'heating_belt';
    if (isBelt) {
      orderQty = Number(qty || quantity || 1);
      price = beltOffer(req).prices[orderQty];
      if (!price) return res.status(400).json({ success: false, message: 'الكمية غير صالحة.' });
      orderNotes = `${PRODUCTS.belt.tag}\n${JSON.stringify({ instructions: '' })}`;
    }

    if (!isBelt && !isCustom && pack_id) {
      const selectedPack = await dbGet('SELECT * FROM packs WHERE id = ?', [pack_id]);
      if (selectedPack) {
        price = selectedPack.price;
      }
    }

    if (!isBelt && !isCustom && !price) {
      const matchingPack = await dbGet('SELECT * FROM packs WHERE quantity = ? AND active = 1 LIMIT 1', [orderQty]);
      if (matchingPack) {
        price = matchingPack.price;
      } else {
        price = mugsTotal(orderQty);
      }
    }

    const result = await dbRun(`
      INSERT INTO orders (name, phone, city, quantity, address, price, status, notes)
      VALUES (?, ?, ?, ?, ?, ?, 'جديد', ?)
    `, [clientName, clientPhone, clientCity, orderQty, clientAddress, price, orderNotes]);
    // The order is already saved: a failed count must not show the customer an error
    if (coupon) await dbRun('UPDATE coupons SET uses = uses + 1 WHERE id = ?', [coupon.id]).catch(error => console.error('Coupon count failed:', error.message));
    // Auto decrement stock
    const stockRow = await dbGet('SELECT * FROM stock WHERE id = 1');
    if (!isBelt && !isCustom && stockRow && stockRow.auto_decrement) {
      const newRemaining = Math.max(0, stockRow.remaining_stock - orderQty);
      await dbRun('UPDATE stock SET remaining_stock = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1', [newRemaining]);
      const updatedStock = await getStockInfo();
      broadcastStockUpdate(updatedStock);
    }

    const createdOrder = {
      id: result.lastInsertRowid,
      name: clientName,
      phone: clientPhone,
      city: clientCity,
      quantity: orderQty,
      address: clientAddress,
      price: price,
      status: 'جديد',
      notes: orderNotes,
      created_at: new Date().toISOString()
    };

    broadcastNewOrder(createdOrder);
    // Waited for because Vercel stops the function after the answer, but never more than 3 s
    await Promise.race([push.newOrder(createdOrder), new Promise(done => setTimeout(done, 3000))]);

    res.status(201).json({
      success: true,
      orderId: result.lastInsertRowid,
      photoKey: isCustom ? photoKey(result.lastInsertRowid) : undefined,
      message: 'تم استلام طلبك بنجاح! سنتصل بك قريباً لتأكيد التوصيل.',
      order: createdOrder
    });
  } catch (error) {
    console.error('Error creating order:', error);
    res.status(500).json({ success: false, message: 'حدث خطأ في الخادم أثناء إضافة الطلب.' });
  }
});

// ==================== CUSTOMER PHOTOS ====================

const PHOTO_KINDS = { photo: 3e6, photo2: 3e6, mug: 6e5, mug2: 6e5, heart: 6e5, round: 6e5 }; // biggest size accepted, in bytes
const PHOTOS_MAX = 3e8; // all photos together: the orders must always have room in the database

// Given to the customer with their order: it lets them add photos to that order and to no other
function photoKey(id) {
  return crypto.createHmac('sha256', AUTH_SECRET).update(`photo:${id}`).digest('hex');
}

app.put('/api/orders/:id/photo/:kind', express.raw({ type: 'image/jpeg', limit: '3mb' }), async (req, res) => {
  const { id, kind } = req.params, file = req.body;
  const given = Buffer.from(String(req.headers['x-photo-key'] || '')), key = Buffer.from(photoKey(id));
  if (!/^\d{1,9}$/.test(id) || !Object.hasOwn(PHOTO_KINDS, kind) || given.length !== key.length || !crypto.timingSafeEqual(given, key)) return res.status(404).json({ success: false });
  if (!Buffer.isBuffer(file) || file.length > PHOTO_KINDS[kind] || !file.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return res.status(400).json({ success: false });
  try {
    if (!await dbGet('SELECT id FROM orders WHERE id = ?', [id])) return res.status(404).json({ success: false });
    const used = await dbGet('SELECT COALESCE(SUM(size), 0) AS total FROM order_photos');
    if (Number(used.total) + file.length > PHOTOS_MAX) return res.status(507).json({ success: false });
    // The first one stays: sending again never replaces a photo already received
    await dbRun('INSERT INTO order_photos (order_id, kind, size, data) VALUES (?, ?, ?, ?) ON CONFLICT (order_id, kind) DO NOTHING RETURNING order_id', [Number(id), kind, file.length, file.toString('base64')]);
    res.json({ success: true });
  } catch (error) {
    console.error('Saving the photo failed:', error.message);
    res.status(500).json({ success: false });
  }
});

app.get('/api/admin/orders/:id/photo/:kind', authenticateAdmin, async (req, res) => {
  try {
    const row = /^\d{1,9}$/.test(req.params.id) && await dbGet('SELECT data FROM order_photos WHERE order_id = ? AND kind = ?', [Number(req.params.id), req.params.kind]);
    if (!row) return res.status(404).json({ success: false, message: 'التصويرة ما كايناش.' });
    res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).send(Buffer.from(row.data, 'base64'));
  } catch (error) {
    console.error('Reading the photo failed:', error.message);
    res.status(500).json({ success: false, message: 'التصويرة ما بغاتش تحل. عاود جرب.' });
  }
});

app.delete('/api/admin/orders/:id/photos', authenticateAdmin, async (req, res) => {
  try {
    if (/^\d{1,9}$/.test(req.params.id)) await dbRun('DELETE FROM order_photos WHERE order_id = ?', [Number(req.params.id)]);
    res.json({ success: true });
  } catch (error) {
    console.error('Deleting the photos failed:', error.message);
    res.status(500).json({ success: false, message: 'التصاور ما تمسحوش. عاود جرب.' });
  }
});

// ==================== WHATSAPP PHOTOS ====================

// The ElevenLabs agent calls this when a customer sends a photo. The body only names the files:
// each one is downloaded from ElevenLabs with our own key.
const WA_PHOTO_MAX = 4e6; // one photo (Vercel cannot send back more than 4.5 MB)
const WA_PHOTOS_MAX = 1e8; // all of them together
function imageType(b) {
  if (b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (b.subarray(0, 4).toString('hex') === '89504e47') return 'image/png';
  if (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}

app.post('/api/hooks/wa-photos', async (req, res) => {
  const hookKey = process.env.WA_PHOTOS_KEY, apiKey = process.env.ELEVENLABS_API_KEY;
  const given = Buffer.from(String(req.headers['x-wa-key'] || '')), key = Buffer.from(String(hookKey || ''));
  if (!hookKey || !apiKey || given.length !== key.length || !crypto.timingSafeEqual(given, key)) return res.status(404).json({ success: false });
  const { conversation_id: conversation, file_ids: files, phone } = req.body || {};
  const safe = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(v);
  if (!safe(conversation) || !Array.isArray(files) || !files.every(safe)) return res.status(400).json({ success: false });
  let saved = 0, failed = 0;
  for (const file of files.slice(-5)) {
    try {
      if (await dbGet('SELECT id FROM wa_photos WHERE file_id = ?', [file])) continue;
      const answer = await fetch(`https://api.elevenlabs.io/v1/convai/conversations/${conversation}/files/${file}`, { headers: { 'xi-api-key': apiKey }, signal: AbortSignal.timeout(8000) });
      if (!answer.ok) throw new Error(`ElevenLabs returned ${answer.status}`);
      const data = Buffer.from(await answer.arrayBuffer()), type = imageType(data);
      if (!type) continue; // not a picture (a PDF, a voice note...)
      const used = await dbGet('SELECT COALESCE(SUM(size), 0) AS total FROM wa_photos');
      if (data.length > WA_PHOTO_MAX || Number(used.total) + data.length > WA_PHOTOS_MAX) throw new Error('no room for this photo');
      await dbRun('INSERT INTO wa_photos (file_id, phone, type, size, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT (file_id) DO NOTHING RETURNING id', [file, String(phone || '').replace(/[^0-9A-Za-z.]/g, '').slice(0, 60), type, data.length, data.toString('base64')]);
      saved++;
    } catch (error) {
      console.error('Saving a WhatsApp photo failed:', error.message);
      failed++;
    }
  }
  if (saved) await Promise.race([push.newPhoto(String(phone || '').replace(/[^0-9]/g, '').slice(0, 20)), new Promise(done => setTimeout(done, 3000))]);
  // The agent reads this: it must not tell the customer the photo arrived if it did not
  res.status(failed ? 502 : 200).json({ success: !failed, saved });
});

// The WhatsApp agent's conversations, read from ElevenLabs when the admin looks at them (nothing is copied here).
const WA_AGENT = process.env.ELEVENLABS_AGENT_ID || 'agent_7301mb40ze4teseat6c29bmp15h9';
async function elevenlabs(path) {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) throw new Error('ELEVENLABS_API_KEY is missing');
  const answer = await fetch(`https://api.elevenlabs.io/v1/convai/${path}`, { headers: { 'xi-api-key': apiKey }, signal: AbortSignal.timeout(8000) });
  if (!answer.ok) throw new Error(`ElevenLabs returned ${answer.status}`);
  return answer.json();
}
const CONVERSATIONS_DOWN = 'ما قدرناش نجيبو المحادثات. عاود من بعد.';
async function listWaConversations() {
  const { conversations } = await elevenlabs(`conversations?agent_id=${encodeURIComponent(WA_AGENT)}&page_size=30`);
  return conversations.map(c => ({
    id: c.conversation_id, at: c.start_time_unix_secs, seconds: c.call_duration_secs, status: c.status,
    messages: c.message_count, phone: c.user_phone_number || '', title: c.call_summary_title || ''
  }));
}
function checkWaKey(req) {
  const hookKey = process.env.WA_PHOTOS_KEY;
  const given = Buffer.from(String(req.headers['x-wa-key'] || req.query.key || '')), key = Buffer.from(String(hookKey || ''));
  return Boolean(hookKey) && given.length === key.length && crypto.timingSafeEqual(given, key);
}
// Optional webhook for ElevenLabs to notify immediately when a customer sends a WhatsApp message (even when the admin app is closed)
app.post('/api/hooks/wa-message', async (req, res) => {
  if (!checkWaKey(req)) return res.status(404).json({ success: false });
  const body = req.body || {}, data = body.data || body;
  const wa = (data.metadata && data.metadata.whatsapp) || {};
  const lastCustomer = Array.isArray(data.transcript) ? [...data.transcript].reverse().find(t => t && t.role !== 'agent' && t.message) : null;
  const phone = body.phone || data.phone || data.user_phone_number || wa.customer_phone_number || wa.whatsapp_user_id || '';
  const text = body.message || body.text || (lastCustomer && lastCustomer.message) || (data.analysis && data.analysis.call_summary_title) || '';
  const id = body.conversation_id || data.conversation_id || '';
  await Promise.race([push.newMessage({ phone, text, id }), new Promise(done => setTimeout(done, 3000))]);
  res.json({ success: true });
});
// Optional check endpoint (can be pinged by a cron to push new WhatsApp messages even when the admin is closed)
app.get('/api/hooks/wa-check', async (req, res) => {
  if (!checkWaKey(req)) return res.status(404).json({ success: false });
  try {
    const conversations = await listWaConversations();
    const notified = await Promise.race([push.conversations(conversations), new Promise(done => setTimeout(() => done(0), 3000))]);
    res.json({ success: true, checked: conversations.length, notified });
  } catch (error) {
    console.error('Checking conversations failed:', error.message);
    res.status(502).json({ success: false });
  }
});
app.get('/api/admin/conversations', authenticateAdmin, async (req, res) => {
  try {
    const conversations = await listWaConversations();
    const silent = req.query.quiet === '1';
    await Promise.race([push.conversations(conversations, { silent }), new Promise(done => setTimeout(done, 2000))]);
    res.json({ success: true, conversations });
  } catch (error) {
    console.error('Listing conversations failed:', error.message);
    res.status(502).json({ success: false, message: CONVERSATIONS_DOWN });
  }
});
app.get('/api/admin/conversations/:id', authenticateAdmin, async (req, res) => {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(req.params.id)) return res.status(404).json({ success: false });
  try {
    const c = await elevenlabs(`conversations/${req.params.id}`);
    const whatsapp = (c.metadata && c.metadata.whatsapp) || {};
    const started = c.metadata && typeof c.metadata.start_time_unix_secs === 'number' ? c.metadata.start_time_unix_secs : null;
    res.json({
      success: true,
      phone: whatsapp.customer_phone_number || whatsapp.whatsapp_user_id || '',
      messages: (c.transcript || []).map(t => ({
        from: t.role === 'agent' ? 'agent' : 'customer',
        text: t.message || '',
        at: started !== null && typeof t.time_in_call_secs === 'number' ? started + t.time_in_call_secs : null,
        voice: t.source_medium === 'audio', // a voice note: the text is what ElevenLabs heard
        files: (t.file_inputs || (t.file_input ? [t.file_input] : [])).filter(f => f.file_id).map(f => ({ id: f.file_id, audio: String(f.mime_type || '').startsWith('audio/') }))
      })).filter(m => m.text || m.voice || m.files.length)
    });
  } catch (error) {
    console.error('Reading a conversation failed:', error.message);
    res.status(502).json({ success: false, message: CONVERSATIONS_DOWN });
  }
});

// Sound files of a voice note, recognised by their first bytes like the pictures.
function audioType(b) {
  if (b.subarray(0, 4).toString() === 'OggS') return 'audio/ogg';
  if (b.subarray(0, 3).toString() === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (b.subarray(4, 8).toString() === 'ftyp') return 'audio/mp4';
  if (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WAVE') return 'audio/wav';
  return null;
}
// One picture or voice note of a conversation, fetched from ElevenLabs when the admin clicks it. Nothing else is sent back.
app.get('/api/admin/conversations/:id/files/:file', authenticateAdmin, async (req, res) => {
  const apiKey = process.env.ELEVENLABS_API_KEY, safe = v => /^[A-Za-z0-9_-]{1,80}$/.test(v);
  if (!apiKey || !safe(req.params.id) || !safe(req.params.file)) return res.status(404).json({ success: false });
  try {
    const answer = await fetch(`https://api.elevenlabs.io/v1/convai/conversations/${req.params.id}/files/${req.params.file}`, { headers: { 'xi-api-key': apiKey }, signal: AbortSignal.timeout(8000) });
    if (!answer.ok) throw new Error(`ElevenLabs returned ${answer.status}`);
    const data = Buffer.from(await answer.arrayBuffer()), type = imageType(data) || audioType(data);
    if (!type || data.length > WA_PHOTO_MAX) return res.status(415).json({ success: false });
    res.set({ 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=600' }).send(data);
  } catch (error) {
    console.error('Reading a conversation picture failed:', error.message);
    res.status(502).json({ success: false });
  }
});

app.get('/api/admin/wa-photos', authenticateAdmin, async (req, res) => {
  try {
    res.json({ success: true, photos: await dbQuery('SELECT id, phone, type, created_at FROM wa_photos ORDER BY id DESC LIMIT 60') });
  } catch (error) {
    console.error('Listing the WhatsApp photos failed:', error.message);
    res.status(500).json({ success: false, message: 'التصاور ما بغاوش يبانو. عاود جرب.' });
  }
});

app.get('/api/admin/wa-photos/:id', authenticateAdmin, async (req, res) => {
  try {
    const row = /^\d{1,9}$/.test(req.params.id) && await dbGet('SELECT type, data FROM wa_photos WHERE id = ?', [Number(req.params.id)]);
    if (!row) return res.status(404).json({ success: false, message: 'التصويرة ما كايناش.' });
    res.set({ 'Content-Type': row.type, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).send(Buffer.from(row.data, 'base64'));
  } catch (error) {
    console.error('Reading a WhatsApp photo failed:', error.message);
    res.status(500).json({ success: false, message: 'التصويرة ما بغاتش تحل. عاود جرب.' });
  }
});

app.delete('/api/admin/wa-photos/:id', authenticateAdmin, async (req, res) => {
  try {
    if (/^\d{1,9}$/.test(req.params.id)) await dbRun('DELETE FROM wa_photos WHERE id = ?', [Number(req.params.id)]);
    res.json({ success: true });
  } catch (error) {
    console.error('Deleting a WhatsApp photo failed:', error.message);
    res.status(500).json({ success: false, message: 'التصويرة ما تمسحاتش. عاود جرب.' });
  }
});

// ==================== DELIVERY (SHIPLAYER) ====================

const CONFIRMED = 'تم التأكيد';

async function saveDelivery(d) {
  await dbRun(`
    INSERT INTO order_delivery (order_id, remote_id, attempt, sent, error) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(order_id) DO UPDATE SET remote_id = excluded.remote_id, attempt = excluded.attempt, sent = excluded.sent, error = excluded.error
  `, [d.order_id, d.remote_id, d.attempt, d.sent, d.error]);
}

// Mugs break, so fragile is on by default for them (see products.js). Insurance costs money, and opening the parcel
// before paying is the merchant's decision, so both are off until chosen.
// Orders sent before these options existed went without any of them.
function parcelOptions(row, delivery, order) {
  if (row) return { fragile: Boolean(row.fragile), allow_open: Boolean(row.allow_open), insured: Boolean(row.insured) };
  return { fragile: PRODUCTS[productOf(order)].fragile && !(delivery && delivery.sent), allow_open: false, insured: false };
}

async function saveParcelOptions(id, o) {
  await dbRun(`
    INSERT INTO order_parcel_options (order_id, fragile, allow_open, insured) VALUES (?, ?, ?, ?)
    ON CONFLICT(order_id) DO UPDATE SET fragile = excluded.fragile, allow_open = excluded.allow_open, insured = excluded.insured
  `, [Number(id), o.fragile ? 1 : 0, o.allow_open ? 1 : 0, o.insured ? 1 : 0]);
}

// order_delivery.sent: 0 = not at Shiplayer, 1 = sent by API, 2 = given in the Excel file the merchant imports by hand
const IN_FILE = 2;

// Keeps Shiplayer in line with an order. Never throws: the admin action must succeed even
// when Shiplayer is down; the problem is stored and shown on the order card.
async function syncDelivery(id, { before = null, force = false, resend = false } = {}) {
  if (!shiplayer.enabled) return null;
  let d = null;
  try {
    const order = await dbGet('SELECT * FROM orders WHERE id = ?', [id]);
    d = await dbGet('SELECT * FROM order_delivery WHERE order_id = ?', [id]);
    const confirmed = Boolean(order) && order.status === CONFIRMED;
    const changed = resend || Boolean(order && before) && ['name', 'phone', 'city', 'address', 'quantity', 'price'].some(k => String(order[k] ?? '') !== String(before[k] ?? '')) || Boolean(order && before) && productOf(order) !== productOf(before);

    const options = parcelOptions(await dbGet('SELECT * FROM order_parcel_options WHERE order_id = ?', [id]), d, order);

    if (d && d.sent) {
      const withdrawn = !order || order.status === 'جديد' || order.status === 'ملغى';
      const inFile = d.sent === IN_FILE;
      if (!withdrawn && !(confirmed && (changed || (force && inFile)))) return d;
      await shiplayer.remove(d.remote_id);
      if (inFile && !withdrawn && !force) {
        // The merchant chose the file for this order: never send it by API behind their back
        d = { ...d, attempt: d.attempt + 1, remote_id: `SHRI-${id}-${d.attempt + 1}`, error: 'الطلب تبدل من بعد ما تيليشارجيتي الملف. تيليشارجي ملف جديد ودخلو لـ Shiplayer.' };
        await saveDelivery(d);
        return d;
      }
      // A new number for the next send, in case Shiplayer does not accept a deleted one again
      d = { ...d, sent: 0, error: '', attempt: d.attempt + 1, remote_id: `SHRI-${id}-${d.attempt + 1}` };
      await saveDelivery(d);
    }

    const justConfirmed = confirmed && before && before.status !== CONFIRMED;
    if (confirmed && (justConfirmed || force || d)) {
      d = d || { order_id: Number(id), remote_id: `SHRI-${id}`, attempt: 1, sent: 0, error: '' };
      await saveParcelOptions(id, options);
      await shiplayer.create(order, d.remote_id, options);
      d = { ...d, sent: 1, error: '' };
      await saveDelivery(d);
    } else if (d && d.error) {
      d = { ...d, error: '' };
      await saveDelivery(d);
    }
  } catch (error) {
    console.error(`Shiplayer sync failed for order ${id}:`, error.message);
    d = { ...(d || { order_id: Number(id), remote_id: `SHRI-${id}`, attempt: 1, sent: 0 }), error: error.message };
    await saveDelivery(d).catch(e => console.error('Could not save delivery state:', e.message));
  }
  return d;
}

// Send (or retry) a confirmed order by hand
app.post('/api/admin/orders/:id/delivery', authenticateAdmin, async (req, res) => {
  try {
    if (!shiplayer.enabled) return res.status(400).json({ success: false, message: 'Shiplayer باقي ما مربوطش.' });
    const order = await dbGet('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    if (!order || order.status !== CONFIRMED) return res.status(400).json({ success: false, message: 'خاص الطلب يكون مؤكد.' });
    res.json({ success: true, delivery: await syncDelivery(order.id, { force: true }) });
  } catch (error) {
    console.error('Error sending order to Shiplayer:', error);
    res.status(500).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  }
});

// Excel file of confirmed orders, for the import page of Shiplayer. An order already sent by API is
// taken back first and gets a new number, so that importing the file never makes a second parcel.
app.post('/api/admin/shiplayer-file', authenticateAdmin, async (req, res) => {
  try {
    if (!shiplayer.enabled) return res.status(400).json({ success: false, message: 'Shiplayer باقي ما مربوطش.' });
    const ids = [...new Set(Array.isArray(req.body && req.body.ids) ? req.body.ids : [])];
    if (!ids.length || ids.length > 200 || !ids.every(Number.isInteger)) return res.status(400).json({ success: false, message: 'ختار الطلبات اللي بغيتي.' });
    const shipped = new Set((await shiplayer.tracking(true)).parcels.filter(p => p.order_id && p.status !== 'cancelled').map(p => p.order_id));

    const one = async id => {
      let order;
      try {
        order = await dbGet('SELECT * FROM orders WHERE id = ?', [id]);
        if (!order || order.status !== CONFIRMED) throw new Error('خاص الطلب يكون مؤكد.');
        if (shipped.has(id)) throw new Error('الطلب راه عندو طرد عند Shiplayer.');
        let d = await dbGet('SELECT * FROM order_delivery WHERE order_id = ?', [id]);
        const options = parcelOptions(await dbGet('SELECT * FROM order_parcel_options WHERE order_id = ?', [id]), d, order);
        const next = d && d.sent !== IN_FILE ? { ...d, attempt: d.attempt + 1, remote_id: `SHRI-${id}-${d.attempt + 1}` }
          : d || { order_id: id, remote_id: `SHRI-${id}`, attempt: 1 };
        const row = await shiplayer.fileRow(order, next.remote_id, options);
        // Even a failed send may have reached Shiplayer
        if (next !== d && d) await shiplayer.remove(d.remote_id);
        await saveParcelOptions(id, options);
        await saveDelivery({ ...next, sent: IN_FILE, error: '' });
        return { row };
      } catch (error) {
        return { skipped: { id, name: order ? order.name : `#${id}`, reason: error.message } };
      }
    };
    const results = [];
    for (let i = 0; i < ids.length; i += 8) results.push(...await Promise.all(ids.slice(i, i + 8).map(one)));

    const rows = results.filter(r => r.row).map(r => r.row);
    res.json({
      success: true, count: rows.length, skipped: results.filter(r => r.skipped).map(r => r.skipped),
      file: rows.length ? ordersFile(rows).toString('base64') : null
    });
  } catch (error) {
    console.error('Error making the Shiplayer file:', error.message);
    res.status(500).json({ success: false, message: 'الملف ما بغاش يتصايب. عاود جرب.' });
  }
});

// Parcels as Shiplayer sees them. Orders only move forward here (confirmed -> on the road ->
// delivered); new and cancelled orders are never touched.
const ON_THE_ROAD = ['picked_up', 'carrier_received', 'in_transit', 'at_handoff', 'out_for_delivery', 'attempt_failed', 'returning', 'returned', 'lost'];

const COPY_DAYS = 30;
const lastCopies = {};
const partsOf = { // what a copy holds, to notice an answer that lost its content
  tracking: t => t.parcels.length,
  money: m => m.parcels.length + m.direct.length + m.transfers.reduce((n, t) => n + 1 + t.parcels.length, 0)
};
async function readCopy(kind) {
  const row = await dbGet('SELECT at, data FROM shiplayer_copies WHERE kind = ? ORDER BY day DESC LIMIT 1', [kind]);
  return row ? { at: row.at, data: JSON.parse(row.data) } : null;
}
// Never throws: a copy that cannot be saved must not hide the live numbers
async function saveCopy(kind, data) {
  try {
    const json = JSON.stringify(data), at = new Date().toISOString(), last = lastCopies[kind];
    if (!partsOf[kind](data) || (last && last.json === json && Date.now() - last.time < 600000)) return;
    await dbRun('INSERT INTO shiplayer_copies (kind, day, at, data) VALUES (?, ?, ?, ?) ON CONFLICT (kind, day) DO UPDATE SET at = excluded.at, data = excluded.data', [kind, at.slice(0, 10), at, json]);
    lastCopies[kind] = { json, time: Date.now() };
    await dbRun('DELETE FROM shiplayer_copies WHERE kind = ? AND day < ?', [kind, new Date(Date.now() - COPY_DAYS * 864e5).toISOString().slice(0, 10)]);
  } catch (error) { console.error(`Could not keep a copy of ${kind}:`, error.message); }
}
// Live numbers, or the last copy when Shiplayer fails or answers with most of its content gone
async function liveOrCopy(kind, read) {
  let live, failure;
  try { live = await read(); } catch (error) { failure = error; console.error(`Shiplayer ${kind} failed:`, error.message); }
  const n = live ? partsOf[kind](live) : 0, known = lastCopies[kind];
  if (live && known && n >= partsOf[kind](JSON.parse(known.json)) / 2) return { live };
  let copy = null;
  try { copy = await readCopy(kind); } catch (error) { console.error(`Could not read the copy of ${kind}:`, error.message); }
  if (live && (!copy || n >= partsOf[kind](copy.data) / 2)) return { live };
  if (copy) return { copy };
  throw failure;
}

const readNotified = () => dbQuery('SELECT id, at FROM client_messages WHERE at > ? ORDER BY at DESC', [new Date(Date.now() - 15 * 864e5).toISOString()]);

// The merchant says the customer has the parcel. It only counts while the carrier still says "on its way":
// any final answer of the carrier (delivered, coming back, lost) wins. The saved copy keeps the carrier's words.
const CAN_CONFIRM = ['picked_up', 'carrier_received', 'in_transit', 'at_handoff', 'out_for_delivery', 'attempt_failed'];
async function withReceived(tracking) {
  const at = new Map((await dbQuery('SELECT ref, at FROM parcels_received')).map(r => [r.ref, r.at]));
  const mine = new Set(tracking.parcels.filter(p => at.has(p.ref) && CAN_CONFIRM.includes(p.status)).map(p => p.ref));
  if (!mine.size) return tracking;
  return {
    ...tracking,
    parcels: tracking.parcels.map(p => !mine.has(p.ref) ? p : {
      ...p, status: 'delivered', by_hand: p.status, needs_action: '', updated_at: at.get(p.ref),
      events: p.events.concat({ status: 'delivered', at: at.get(p.ref), location: '' })
    }),
    failed: tracking.failed && tracking.failed.filter(c => !(mine.has(c.ref) && (c.status === 'open' || c.status === 'action_taken')))
  };
}

async function applyTracking(live) {
  const tracking = await withReceived(live);
  // A modified parcel is a new one with the same order: keep the live one, else the newest
  const current = new Map();
  for (const p of tracking.parcels) {
    if (!p.order_id) continue;
    const other = current.get(p.order_id);
    const live = p.status !== 'cancelled', otherLive = other && other.status !== 'cancelled';
    if (!other || (live && !otherLive) || (live === otherLive && p.created_at > other.created_at)) current.set(p.order_id, p);
  }
  const open = await dbQuery('SELECT id, status FROM orders WHERE status IN (?, ?)', [CONFIRMED, 'تم الشحن']);
  let moved = 0;
  for (const o of open) {
    const p = current.get(o.id);
    const next = !p ? null : p.status === 'delivered' ? 'تم التسليم' : ON_THE_ROAD.includes(p.status) && o.status === CONFIRMED ? 'تم الشحن' : null;
    if (!next) continue;
    await dbRun('UPDATE orders SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = ?', [next, o.id, o.status]);
    moved++;
  }
  await push.parcels(live.parcels);
  const by_order = Object.fromEntries([...current].map(([id, p]) => [id, p.ref]));
  await saveCopy('tracking', { ...live, by_order });
  return { moved, tracking: { ...tracking, by_order, notified: await readNotified() } };
}

app.get('/api/track/:ref', async (req, res) => {
  if (!shiplayer.enabled || !/^SHP[A-Z0-9-]{1,40}$/.test(req.params.ref)) return res.status(404).json({ success: false });
  try {
    const parcel = await shiplayer.follow(req.params.ref);
    if (!parcel) return res.status(404).json({ success: false });
    res.json({ success: true, parcel });
  } catch (error) {
    console.error('Public tracking failed:', error.message);
    res.status(502).json({ success: false });
  }
});

app.get('/api/admin/tracking', authenticateAdmin, async (req, res) => {
  if (!shiplayer.enabled) return res.json({ success: true, tracking: null });
  let found;
  try {
    found = await liveOrCopy('tracking', () => shiplayer.tracking());
  } catch (error) {
    return res.status(502).json({ success: false, message: error.message });
  }
  try {
    if (found.copy) return res.json({ success: true, moved: 0, saved_at: found.copy.at, tracking: { ...await withReceived(found.copy.data), notified: await readNotified() } });
    res.json({ success: true, ...await applyTracking(found.live) });
  } catch (error) {
    console.error('Error updating orders from tracking:', error);
    res.status(500).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  }
});

// Cancels a parcel that has not been picked up yet, and the order it came from
app.post('/api/admin/shipments/:ref/cancel', authenticateAdmin, async (req, res) => {
  const ref = req.params.ref;
  if (!shiplayer.enabled || !/^SHP[A-Z0-9]{1,40}$/.test(ref)) return res.status(404).json({ success: false, message: 'الطرد ما كاينش.' });
  try {
    const { parcels } = await shiplayer.tracking(true), parcel = parcels.find(p => p.ref === ref);
    if (!parcel) return res.status(404).json({ success: false, message: 'الطرد ما كاينش.' });
    if (!parcel.cancellable) return res.status(409).json({ success: false, message: 'هاد الطرد ما بقاش يمكن يتلغى. عاود شوفو.' });
    await shiplayer.cancel(ref);
    // Another live parcel of the same order (a corrected one) keeps the order going
    if (parcel.order_id && !parcels.some(p => p.ref !== ref && p.order_id === parcel.order_id && p.status !== 'cancelled')) {
      try {
        await dbRun("UPDATE orders SET status = 'ملغى', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN (?, ?)", [parcel.order_id, CONFIRMED, 'تم الشحن']);
      } catch (error) { console.error('Parcel cancelled, order not updated:', error.message); }
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Shiplayer cancel failed:', error.message);
    res.status(502).json({ success: false, message: error.message });
  }
});

// The customer has the parcel and the carrier never said so, or the merchant takes it back
app.put('/api/admin/shipments/:ref/received', authenticateAdmin, async (req, res) => {
  const ref = req.params.ref, received = req.body && req.body.received;
  if (!shiplayer.enabled || !/^SHP[A-Z0-9]{1,40}$/.test(ref) || typeof received !== 'boolean') return res.status(400).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  try {
    const { live, copy } = await liveOrCopy('tracking', () => shiplayer.tracking());
    const parcel = (live || copy.data).parcels.find(p => p.ref === ref);
    if (!parcel) return res.status(404).json({ success: false, message: 'الطرد ما كاينش.' });
    if (received && !CAN_CONFIRM.includes(parcel.status)) return res.status(409).json({ success: false, message: 'الحالة ديال هاد الطرد تبدلات. عاود شوفو.' });
    if (received) await dbRun('INSERT INTO parcels_received (ref, at) VALUES (?, ?) ON CONFLICT (ref) DO NOTHING', [ref, new Date().toISOString()]);
    else await dbRun('DELETE FROM parcels_received WHERE ref = ?', [ref]);
    if (parcel.order_id && CAN_CONFIRM.includes(parcel.status)) {
      const [next, from] = received ? ['تم التسليم', [CONFIRMED, 'تم الشحن']] : ['تم الشحن', ['تم التسليم', 'تم التسليم']];
      await dbRun('UPDATE orders SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN (?, ?)', [next, parcel.order_id, ...from]);
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Error confirming a parcel by hand:', error.message);
    res.status(502).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  }
});

// The merchant told a customer about a stage of their parcel, or takes it back
app.put('/api/admin/messages/:id', authenticateAdmin, async (req, res) => {
  const id = req.params.id, sent = req.body && req.body.sent;
  if (!/^SHP[A-Z0-9-]{1,40}:(road|out|done|failed)\d{1,2}$/.test(id) || typeof sent !== 'boolean') return res.status(400).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  try {
    if (sent) await dbRun('INSERT INTO client_messages (id, at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING', [id, new Date().toISOString()]);
    else await dbRun('DELETE FROM client_messages WHERE id = ?', [id]);
    res.json({ success: true });
  } catch (error) {
    console.error('Error saving client message:', error);
    res.status(500).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  }
});

// Called by Shiplayer when a parcel changes. The body is only a signal: the parcels are read
// again with our own key, so nothing in it is trusted.
app.post('/api/hooks/shiplayer/:token', async (req, res) => {
  try {
    if (!shiplayer.enabled || !await push.isHook(req.params.token)) return res.status(404).json({ success: false });
    await push.heard();
    if (!req.body || req.body.event !== 'ping') {
      const found = await liveOrCopy('tracking', () => shiplayer.tracking(true));
      if (found.copy) throw new Error('no fresh parcels');
      await applyTracking(found.live);
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Shiplayer hook failed:', error.message);
    res.status(502).json({ success: false }); // Shiplayer tries again later
  }
});

// Shiplayer refuses webhook changes made with an API key: the merchant pastes this address in
// their dashboard. A call received here is the proof that it works.
app.get('/api/admin/webhook', authenticateAdmin, async (req, res) => {
  if (!shiplayer.enabled) return res.json({ success: true, url: null });
  try {
    res.json({ success: true, url: await push.hookUrl(), heard: await push.lastHeard() });
  } catch (error) {
    console.error('Shiplayer webhook address failed:', error.message);
    res.status(500).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  }
});

// Admin app notifications
app.get('/api/admin/push', authenticateAdmin, async (req, res) => {
  try {
    res.json({ success: true, key: await push.publicKey() });
  } catch (error) {
    console.error('Push key failed:', error.message);
    res.status(500).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  }
});

// quiet: the device was already on, only refresh what we know about it
app.post('/api/admin/push', authenticateAdmin, async (req, res) => {
  try {
    const { subscription, lang, quiet } = req.body || {};
    if (!await push.subscribe(subscription, lang)) return res.status(400).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
    if (quiet) return res.json({ success: true });
    res.json({ success: true, sent: await push.welcome(subscription.endpoint) });
  } catch (error) {
    console.error('Push subscribe failed:', error.message);
    res.status(500).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  }
});

app.delete('/api/admin/push', authenticateAdmin, async (req, res) => {
  try {
    await push.unsubscribe(req.body && req.body.endpoint);
    res.json({ success: true });
  } catch (error) {
    console.error('Push unsubscribe failed:', error.message);
    res.status(500).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  }
});

app.get('/api/admin/shipments/:ref/label', authenticateAdmin, async (req, res) => {
  try {
    if (!shiplayer.enabled || !/^SHP[A-Z0-9]+$/.test(req.params.ref)) return res.status(404).json({ success: false, message: 'التيكيت ما كايناش.' });
    const original = await shiplayer.label(req.params.ref);
    // Un problème avec notre mise en page ne doit jamais bloquer l'expédition : l'étiquette d'origine suffit
    const pdf = await brandLabel(original, { fragile: req.query.fragile === '1' })
      .catch(error => { console.error('Label design failed:', error.message); return original; });
    res.type('application/pdf').send(pdf);
  } catch (error) {
    console.error('Shiplayer label failed:', error.message);
    res.status(502).json({ success: false, message: 'التيكيت ما بغاتش تحل. جربها من Shiplayer.' });
  }
});

// Is this city known to Shiplayer? Asked while the merchant types it
app.get('/api/admin/city', authenticateAdmin, async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!shiplayer.enabled || !q) return res.json({ success: true, resolved: '', near: [], off: true });
  try { res.json({ success: true, ...await shiplayer.city(q) }); }
  catch (error) { res.status(502).json({ success: false, message: error.message }); }
});

// Complaint about one parcel, sent to Shiplayer's support
app.post('/api/admin/overdue/claim', authenticateAdmin, async (req, res) => {
  const text = req.body && req.body.text;
  if (!shiplayer.enabled) return res.status(404).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  if (typeof text !== 'string' || text.trim().length < 10 || text.length > 4000) return res.status(400).json({ success: false, message: 'كتب الشكاية قبل ما تصيفطها.' });
  try {
    await shiplayer.claimMoney(text.trim());
    res.json({ success: true });
  } catch (error) {
    console.error('Shiplayer money claim failed:', error.message);
    res.status(502).json({ success: false, message: error.message });
  }
});

app.post('/api/admin/shipments/:ref/claim', authenticateAdmin, async (req, res) => {
  const text = req.body && req.body.text;
  if (!shiplayer.enabled || !/^SHP[A-Z0-9]+$/.test(req.params.ref)) return res.status(404).json({ success: false, message: 'الطرد ما كاينش.' });
  if (typeof text !== 'string' || text.trim().length < 10 || text.length > 4000) return res.status(400).json({ success: false, message: 'كتب الشكاية قبل ما تصيفطها.' });
  try {
    const claim = await shiplayer.claim(req.params.ref, text.trim());
    res.json({ success: true, claim });
  } catch (error) {
    console.error('Shiplayer claim failed:', error.message);
    res.status(502).json({ success: false, message: error.message });
  }
});

// Proof photos of a complaint, one per request, passed on to Shiplayer and not kept here
app.put('/api/admin/claims/:id/photo', authenticateAdmin, express.raw({ type: ['image/jpeg', 'image/png'], limit: '4mb' }), async (req, res) => {
  const file = req.body, n = Number(req.query.n) || 1;
  if (!shiplayer.enabled || !/^\d{1,12}$/.test(req.params.id)) return res.status(404).json({ success: false, message: 'الشكاية ما كايناش.' });
  const type = !Buffer.isBuffer(file) ? '' : file.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? 'jpeg' : file.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ? 'png' : '';
  if (!type) return res.status(400).json({ success: false, message: 'هاد الملف ماشي تصويرة.' });
  try {
    await shiplayer.claimPhoto(req.params.id, file, `image/${type}`, `photo-${n}.${type === 'png' ? 'png' : 'jpg'}`);
    res.json({ success: true });
  } catch (error) {
    console.error('Shiplayer photo failed:', error.message);
    res.status(502).json({ success: false, message: error.message });
  }
});

// Cash collected on delivery: what is still owed and every transfer received (read only)
app.get('/api/admin/money', authenticateAdmin, async (req, res) => {
  if (!shiplayer.enabled) return res.status(404).json({ success: false, message: 'Shiplayer باقي ما مربوطش.' });
  try {
    const { live, copy } = await liveOrCopy('money', () => shiplayer.money());
    if (live) await saveCopy('money', live);
    res.json({ success: true, money: live || copy.data, saved_at: copy ? copy.at : undefined });
  } catch (error) {
    res.status(502).json({ success: false, message: error.message });
  }
});

// ==================== COSTS (profit on the admin home page) ====================

const COST_KINDS = ['mug', 'key', 'belt'];
const EXPENSE_LABELS = ['ads', 'packing', 'other'];

async function readUnits() {
  const row = await dbGet('SELECT value FROM settings WHERE key = ?', ['unit_costs']);
  let saved = {};
  try { saved = JSON.parse(row.value); } catch (e) {}
  return Object.fromEntries(COST_KINDS.map(k => [k, typeof saved[k] === 'number' ? saved[k] : null]));
}

async function readExpenses() {
  const rows = await dbQuery('SELECT id, day, label, amount FROM expenses ORDER BY day DESC, id DESC');
  return rows.map(r => ({ id: Number(r.id), day: r.day, label: r.label, amount: Number(r.amount) }));
}

async function readOffline() {
  const rows = await dbQuery('SELECT id, day, kind, quantity, amount, online, wholesale FROM offline_sales ORDER BY day DESC, id DESC');
  return rows.map(r => ({ id: Number(r.id), day: r.day, kind: r.kind, quantity: Number(r.quantity), amount: Number(r.amount), online: Boolean(Number(r.online)), wholesale: Boolean(Number(r.wholesale)) }));
}

// Parcels that are not a mug, a keychain or a belt: sold by the shop or not, and what they cost
async function readSources() {
  const rows = await dbQuery('SELECT ref, shop, cost FROM parcel_sources');
  return Object.fromEntries(rows.map(r => [r.ref, { shop: Boolean(Number(r.shop)), cost: r.cost == null ? null : Number(r.cost) }]));
}

const isDay = day => typeof day === 'string' && /^\d{4}-\d\d-\d\d$/.test(day) && !Number.isNaN(Date.parse(day));

function costsFailed(res, error) {
  console.error('Costs failed:', error.message);
  res.status(500).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
}

app.get('/api/admin/costs', authenticateAdmin, async (req, res) => {
  try {
    res.json({ success: true, units: await readUnits(), expenses: await readExpenses(), offline: await readOffline(), sources: await readSources() });
  } catch (error) { costsFailed(res, error); }
});

// Everything the shop needs to start again, for the file the merchant keeps. No password, key or device in it.
async function makeBackup() {
    const [orders, packs, stock, options, delivery, units, expenses, offline, sources, coupons, received, tracking, money] = await Promise.all([
      dbQuery('SELECT * FROM orders ORDER BY id DESC'), dbQuery('SELECT * FROM packs'), dbQuery('SELECT * FROM stock'),
      dbQuery('SELECT * FROM order_parcel_options'), dbQuery('SELECT * FROM order_delivery'),
      readUnits(), readExpenses(), readOffline(), readSources(), readCoupons(), dbQuery('SELECT * FROM parcels_received'), readCopy('tracking'), readCopy('money')
    ]);
    return { made_at: new Date().toISOString(), orders, packs, stock, order_parcel_options: options, order_delivery: delivery, units, expenses, offline, sources, coupons, parcels_received: received, tracking, money };
}

const readSetting = async key => { const row = await dbGet('SELECT value FROM settings WHERE key = ?', [key]); return row ? row.value : ''; };
const writeSetting = (key, value) => dbRun('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', [key, value]);

app.get('/api/admin/backup', authenticateAdmin, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, backup: await makeBackup(), drive: { linked: Boolean(await readSetting('backup_key')), at: await readSetting('backup_drive_at') } });
  } catch (error) { costsFailed(res, error); }
});

// Key of the merchant's own Google script. It opens the backup and nothing else.
app.post('/api/admin/backup-key', authenticateAdmin, async (req, res) => {
  try {
    let key = await readSetting('backup_key');
    if (!key) {
      key = crypto.randomBytes(32).toString('base64url');
      await writeSetting('backup_key', key);
    }
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, key });
  } catch (error) { costsFailed(res, error); }
});
app.delete('/api/admin/backup-key', authenticateAdmin, async (req, res) => {
  try {
    await dbRun('DELETE FROM settings WHERE key IN (?, ?)', ['backup_key', 'backup_drive_at']);
    res.json({ success: true });
  } catch (error) { costsFailed(res, error); }
});

async function backupKeyOnly(req, res, next) {
  try {
    const given = Buffer.from(String(req.headers['x-backup-key'] || '')), key = Buffer.from(await readSetting('backup_key'));
    if (!key.length || given.length !== key.length || !crypto.timingSafeEqual(given, key)) return res.status(401).json({ success: false });
    res.set('Cache-Control', 'no-store');
    next();
  } catch (error) { costsFailed(res, error); }
}
// Read every night by the script. Shiplayer is asked first, so that the copy is of today.
app.get('/api/backup', backupKeyOnly, async (req, res) => {
  try {
    if (shiplayer.enabled) await Promise.all([
      liveOrCopy('tracking', () => shiplayer.tracking()).then(found => found.live && applyTracking(found.live)),
      liveOrCopy('money', () => shiplayer.money()).then(found => found.live && saveCopy('money', found.live))
    ].map(job => job.catch(error => console.error('Backup without fresh numbers:', error.message))));
    res.json({ success: true, backup: await makeBackup() });
  } catch (error) { costsFailed(res, error); }
});
// The script says that the file is really in Drive
app.post('/api/backup', backupKeyOnly, async (req, res) => {
  try {
    await writeSetting('backup_drive_at', new Date().toISOString());
    res.json({ success: true });
  } catch (error) { costsFailed(res, error); }
});

app.put('/api/admin/sources/:ref', authenticateAdmin, async (req, res) => {
  const { shop, cost } = req.body || {};
  if (!/^SHP[A-Z0-9]{1,40}$/.test(req.params.ref) || typeof shop !== 'boolean' ||
    !(cost === null || (typeof cost === 'number' && cost >= 0 && cost <= 1000000))) {
    return res.status(400).json({ success: false, message: 'الثمن ما شي هو هاداك.' });
  }
  try {
    await dbRun('INSERT INTO parcel_sources (ref, shop, cost) VALUES (?, ?, ?) ON CONFLICT (ref) DO UPDATE SET shop = excluded.shop, cost = excluded.cost', [req.params.ref, shop ? 1 : 0, cost]);
    res.json({ success: true, sources: await readSources() });
  } catch (error) { costsFailed(res, error); }
});

app.put('/api/admin/costs', authenticateAdmin, async (req, res) => {
  const given = (req.body && req.body.units) || {};
  const units = Object.fromEntries(COST_KINDS.map(k => [k, given[k] == null ? null : given[k]]));
  if (Object.values(units).some(v => v !== null && !(typeof v === 'number' && v >= 0 && v <= 10000))) {
    return res.status(400).json({ success: false, message: 'الثمن ما شي هو هاداك.' });
  }
  try {
    await dbRun('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', ['unit_costs', JSON.stringify(units)]);
    res.json({ success: true, units });
  } catch (error) { costsFailed(res, error); }
});

app.post('/api/admin/expenses', authenticateAdmin, async (req, res) => {
  const { label, amount, day } = req.body || {};
  if (!EXPENSE_LABELS.includes(label) || !(typeof amount === 'number' && amount > 0 && amount <= 1000000) || !isDay(day)) {
    return res.status(400).json({ success: false, message: 'عمّر الثمن والنهار ديال المصروف.' });
  }
  try {
    await dbRun('INSERT INTO expenses (day, label, amount) VALUES (?, ?, ?)', [day, label, amount]);
    res.json({ success: true, expenses: await readExpenses() });
  } catch (error) { costsFailed(res, error); }
});

app.delete('/api/admin/expenses/:id', authenticateAdmin, async (req, res) => {
  if (!/^\d{1,9}$/.test(req.params.id)) return res.status(404).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  try {
    await dbRun('DELETE FROM expenses WHERE id = ?', [Number(req.params.id)]);
    res.json({ success: true, expenses: await readExpenses() });
  } catch (error) { costsFailed(res, error); }
});

// online = the customer came from the ads; wholesale = one price for the whole lot
function offlineSale(body) {
  const { kind, quantity, amount, day, online, wholesale } = body || {};
  if (!COST_KINDS.includes(kind) || !(Number.isInteger(quantity) && quantity > 0 && quantity <= 10000) ||
    !(typeof amount === 'number' && amount > 0 && amount <= 1000000) || !isDay(day)) {
    return null;
  }
  return [day, kind, quantity, amount, online === true ? 1 : 0, wholesale === true ? 1 : 0];
}
app.post('/api/admin/offline', authenticateAdmin, async (req, res) => {
  const sale = offlineSale(req.body);
  if (!sale) return res.status(400).json({ success: false, message: 'عمّر العدد، الثمن والنهار ديال البيع.' });
  try {
    await dbRun('INSERT INTO offline_sales (day, kind, quantity, amount, online, wholesale) VALUES (?, ?, ?, ?, ?, ?)', sale);
    res.json({ success: true, offline: await readOffline() });
  } catch (error) { costsFailed(res, error); }
});
app.put('/api/admin/offline/:id', authenticateAdmin, async (req, res) => {
  const sale = offlineSale(req.body);
  if (!/^\d{1,9}$/.test(req.params.id)) return res.status(404).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  if (!sale) return res.status(400).json({ success: false, message: 'عمّر العدد، الثمن والنهار ديال البيع.' });
  try {
    await dbRun('UPDATE offline_sales SET day = ?, kind = ?, quantity = ?, amount = ?, online = ?, wholesale = ? WHERE id = ?', [...sale, Number(req.params.id)]);
    res.json({ success: true, offline: await readOffline() });
  } catch (error) { costsFailed(res, error); }
});

app.delete('/api/admin/offline/:id', authenticateAdmin, async (req, res) => {
  if (!/^\d{1,9}$/.test(req.params.id)) return res.status(404).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  try {
    await dbRun('DELETE FROM offline_sales WHERE id = ?', [Number(req.params.id)]);
    res.json({ success: true, offline: await readOffline() });
  } catch (error) { costsFailed(res, error); }
});

async function readCoupons() {
  const rows = await dbQuery('SELECT * FROM coupons ORDER BY id DESC');
  return rows.map(c => ({ id: Number(c.id), code: c.code, amount: Number(c.amount), pack_only: Boolean(c.pack_only), active: Boolean(c.active), uses: Number(c.uses) }));
}
app.get('/api/admin/coupons', authenticateAdmin, async (req, res) => {
  try { res.json({ success: true, coupons: await readCoupons() }); } catch (error) { costsFailed(res, error); }
});
app.post('/api/admin/coupons', authenticateAdmin, async (req, res) => {
  const { code, amount, pack_only } = req.body || {}, clean = couponCode(code);
  if (!clean) return res.status(400).json({ success: false, message: 'الكود خاصو بين 3 و20 حرف ولا رقم.' });
  // The cheapest order is 80 DH
  if (!Number.isInteger(amount) || amount < 1 || amount > 70) return res.status(400).json({ success: false, message: 'النقص خاصو يكون بين 1 و70 درهم.' });
  try {
    if (await dbGet('SELECT id FROM coupons WHERE code = ?', [clean])) return res.status(409).json({ success: false, message: 'هاد الكود كاين من قبل.' });
    await dbRun('INSERT INTO coupons (code, amount, pack_only) VALUES (?, ?, ?)', [clean, amount, pack_only === true ? 1 : 0]);
    res.json({ success: true, coupons: await readCoupons() });
  } catch (error) { costsFailed(res, error); }
});
app.patch('/api/admin/coupons/:id', authenticateAdmin, async (req, res) => {
  if (!/^\d{1,9}$/.test(req.params.id)) return res.status(404).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  try {
    await dbRun('UPDATE coupons SET active = ? WHERE id = ?', [req.body && req.body.active === true ? 1 : 0, Number(req.params.id)]);
    res.json({ success: true, coupons: await readCoupons() });
  } catch (error) { costsFailed(res, error); }
});
app.delete('/api/admin/coupons/:id', authenticateAdmin, async (req, res) => {
  if (!/^\d{1,9}$/.test(req.params.id)) return res.status(404).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  try {
    await dbRun('DELETE FROM coupons WHERE id = ?', [Number(req.params.id)]);
    res.json({ success: true, coupons: await readCoupons() });
  } catch (error) { costsFailed(res, error); }
});

// Ask Shiplayer to transfer the money it already holds, as a message to its support
app.post('/api/admin/money/request', authenticateAdmin, async (req, res) => {
  const text = req.body && req.body.text;
  if (!shiplayer.enabled) return res.status(404).json({ success: false, message: 'Shiplayer باقي ما مربوطش.' });
  if (typeof text !== 'string' || text.trim().length < 10 || text.length > 4000) return res.status(400).json({ success: false, message: 'كتب الطلب قبل ما تصيفطو.' });
  try {
    await shiplayer.requestPayout(text.trim());
    res.json({ success: true });
  } catch (error) {
    console.error('Shiplayer payout request failed:', error.message);
    res.status(502).json({ success: false, message: error.message });
  }
});

// Merchant's decision on a failed delivery, passed on to the carrier by Shiplayer
app.post('/api/admin/failed/:id/action', authenticateAdmin, async (req, res) => {
  if (!shiplayer.enabled || !/^\d+$/.test(req.params.id)) return res.status(404).json({ success: false, message: 'الطرد ما كاينش.' });
  const { action } = req.body || {};
  const text = key => typeof req.body[key] === 'string' ? req.body[key].trim().slice(0, 300) : '';
  const body = { action };
  let ok = ['reattempt', 'cancel'].includes(action);
  if (action === 'reschedule') ok = /^\d{4}-\d\d-\d\d$/.test(body.reschedule_on = text('reschedule_on'));
  if (action === 'new_phone') ok = text('new_phone').replace(/\D/g, '').length >= 9 && Boolean(body.new_phone = text('new_phone'));
  if (action === 'new_address') {
    ok = Boolean(body.new_address = text('new_address'));
    if (text('new_city')) body.new_city = text('new_city');
  }
  if (!ok) return res.status(400).json({ success: false, message: 'الاختيار ناقص.' });
  try {
    res.json({ success: true, carrier_accepted: await shiplayer.decide(req.params.id, body) });
  } catch (error) {
    console.error('Shiplayer decision failed:', error.message);
    res.status(502).json({ success: false, message: error.message });
  }
});

// Fragile / customer may open / insurance choice. An order already at Shiplayer is sent again with the new choice.
app.put('/api/admin/orders/:id/parcel-options', authenticateAdmin, async (req, res) => {
  try {
    if (!shiplayer.enabled) return res.status(400).json({ success: false, message: 'Shiplayer باقي ما مربوطش.' });
    const { fragile, allow_open, insured } = req.body || {};
    if ([fragile, allow_open, insured].some(v => typeof v !== 'boolean')) return res.status(400).json({ success: false, message: 'الاختيار ناقص.' });
    const order = await dbGet('SELECT * FROM orders WHERE id = ?', [req.params.id]);
    if (!order) return res.status(404).json({ success: false, message: 'الطلب ما كاينش.' });

    const delivery = await dbGet('SELECT * FROM order_delivery WHERE order_id = ?', [order.id]);
    const old = parcelOptions(await dbGet('SELECT * FROM order_parcel_options WHERE order_id = ?', [order.id]), delivery, order);
    await saveParcelOptions(order.id, { fragile, allow_open, insured });

    if (delivery && delivery.sent) {
      const result = await syncDelivery(order.id, { resend: true });
      if (result.error && result.remote_id === delivery.remote_id) {
        // Shiplayer still holds the old version: keep showing what is really there
        await saveParcelOptions(order.id, old);
        await saveDelivery({ ...result, error: delivery.error });
        return res.status(409).json({ success: false, message: result.error });
      }
      return res.json({ success: true, delivery: result });
    }
    res.json({ success: true, delivery: delivery || null });
  } catch (error) {
    console.error('Error saving parcel options:', error);
    res.status(500).json({ success: false, message: 'وقع مشكل. عاود جرب.' });
  }
});

// ==================== ADMIN STOCK API ====================

app.get('/api/admin/stock', authenticateAdmin, async (req, res) => {
  try {
    const stock = await getStockInfo();
    res.json({ success: true, stock });
  } catch (error) {
    console.error('Error fetching admin stock:', error);
    res.status(500).json({ success: false, message: 'خطأ في جلب بيانات المخزون.' });
  }
});

app.patch('/api/admin/stock', authenticateAdmin, async (req, res) => {
  try {
    const { total_stock, remaining_stock, auto_decrement, low_stock_threshold } = req.body;

    const current = await getStockInfo();

    const newTotal = Number.isNaN(parseInt(total_stock, 10)) ? current.total_stock : parseInt(total_stock, 10);
    const newRemaining = Number.isNaN(parseInt(remaining_stock, 10)) ? current.remaining_stock : parseInt(remaining_stock, 10);
    const newAuto = auto_decrement !== undefined ? (auto_decrement ? 1 : 0) : (current.auto_decrement ? 1 : 0);
    const newThreshold = Number.isNaN(parseInt(low_stock_threshold, 10)) ? current.low_stock_threshold : parseInt(low_stock_threshold, 10);

    const isPostgres = Boolean(neonSql);
    const excludedKeyword = isPostgres ? 'EXCLUDED' : 'excluded';

    await dbRun(`
      INSERT INTO stock (id, total_stock, remaining_stock, auto_decrement, low_stock_threshold, updated_at)
      VALUES (1, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        total_stock = ${excludedKeyword}.total_stock,
        remaining_stock = ${excludedKeyword}.remaining_stock,
        auto_decrement = ${excludedKeyword}.auto_decrement,
        low_stock_threshold = ${excludedKeyword}.low_stock_threshold,
        updated_at = CURRENT_TIMESTAMP
    `, [newTotal, newRemaining, newAuto, newThreshold]);

    const updatedStock = await getStockInfo();
    broadcastStockUpdate(updatedStock);

    res.json({ success: true, message: 'تم تحديث إعدادات المخزون بنجاح.', stock: updatedStock });
  } catch (error) {
    console.error('Error updating stock:', error);
    res.status(500).json({ success: false, message: 'خطأ أثناء تحديث المخزون.' });
  }
});

// ==================== ADMIN PACKS API ====================

// Get all packs (Admin)
app.get('/api/admin/packs', authenticateAdmin, async (req, res) => {
  try {
    const packs = await dbQuery('SELECT * FROM packs ORDER BY sort_order ASC, id ASC');
    res.json({ success: true, packs });
  } catch (error) {
    console.error('Error fetching admin packs:', error);
    res.status(500).json({ success: false, message: 'خطأ أثناء جلب قائمة الباقات.' });
  }
});

// Add new pack (Admin)
app.post('/api/admin/packs', authenticateAdmin, async (req, res) => {
  try {
    const { name, quantity, price, old_price, badge, sort_order } = req.body;

    if (!name || price === undefined || price === null) {
      return res.status(400).json({ success: false, message: 'يرجى كتابة اسم الباقة وتحديد الثمن.' });
    }

    const qtyVal = parseInt(quantity || 1, 10);
    const priceVal = parseFloat(price);
    const oldPriceVal = parseFloat(old_price || 0);
    const orderVal = parseInt(sort_order || 0, 10);

    const result = await dbRun(`
      INSERT INTO packs (name, quantity, price, old_price, badge, sort_order, active)
      VALUES (?, ?, ?, ?, ?, ?, 1)
    `, [name.trim(), qtyVal, priceVal, oldPriceVal, (badge || '').trim(), orderVal]);

    res.status(201).json({ success: true, message: 'تم إضافة الباقة بنجاح.', id: result.lastInsertRowid });
  } catch (error) {
    console.error('Error adding pack:', error);
    res.status(500).json({ success: false, message: 'خطأ أثناء إضافة الباقة.' });
  }
});

// Update pack (Admin)
app.patch('/api/admin/packs/:id', authenticateAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, quantity, price, old_price, badge, sort_order, active } = req.body;

    const existing = await dbGet('SELECT * FROM packs WHERE id = ?', [id]);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'الباقة غير موجودة.' });
    }

    const updatedName = name !== undefined ? name.trim() : existing.name;
    const updatedQty = quantity !== undefined ? parseInt(quantity, 10) : existing.quantity;
    const updatedPrice = price !== undefined ? parseFloat(price) : existing.price;
    const updatedOldPrice = old_price !== undefined ? parseFloat(old_price) : existing.old_price;
    const updatedBadge = badge !== undefined ? badge.trim() : existing.badge;
    const updatedOrder = sort_order !== undefined ? parseInt(sort_order, 10) : existing.sort_order;
    const updatedActive = active !== undefined ? (active ? 1 : 0) : existing.active;

    await dbRun(`
      UPDATE packs
      SET name = ?, quantity = ?, price = ?, old_price = ?, badge = ?, sort_order = ?, active = ?
      WHERE id = ?
    `, [updatedName, updatedQty, updatedPrice, updatedOldPrice, updatedBadge, updatedOrder, updatedActive, id]);

    res.json({ success: true, message: 'تم تحديث بيانات الباقة بنجاح.' });
  } catch (error) {
    console.error('Error updating pack:', error);
    res.status(500).json({ success: false, message: 'خطأ أثناء تحديث الباقة.' });
  }
});

// Delete pack (Admin)
app.delete('/api/admin/packs/:id', authenticateAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await dbRun('DELETE FROM packs WHERE id = ?', [id]);

    if (result.changes === 0) {
      return res.status(404).json({ success: false, message: 'الباقة غير موجودة.' });
    }

    res.json({ success: true, message: 'تم حذف الباقة بنجاح.' });
  } catch (error) {
    console.error('Error deleting pack:', error);
    res.status(500).json({ success: false, message: 'خطأ أثناء حذف الباقة.' });
  }
});

// ==================== OTHER ADMIN API ENDPOINTS ====================

// Admin Login
app.post('/api/admin/login', async (req, res) => {
  try {
    if (!AUTH_SECRET) {
      return res.status(503).json({ success: false, message: 'إعدادات حماية لوحة التحكم غير مكتملة.' });
    }

    const { password } = req.body;
    if (!password) {
      return res.status(400).json({ success: false, message: 'يرجى إدخال كلمة المرور.' });
    }

    const row = await dbGet('SELECT value FROM settings WHERE key = ?', ['admin_password']);
    if (!row) {
      return res.status(503).json({ success: false, message: 'إعدادات حماية لوحة التحكم غير مكتملة.' });
    }
    const storedHash = row.value;
    const inputHash = hashPassword(password);

    if (inputHash === storedHash) {
      const token = generateAuthToken();
      res.json({ success: true, token, message: 'تم تسجيل الدخول بنجاح.' });
    } else {
      res.status(401).json({ success: false, message: 'كلمة المرور غير صحيحة.' });
    }
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ success: false, message: 'خطأ في تسجيل الدخول.' });
  }
});

// Admin Logout
app.post('/api/admin/logout', authenticateAdmin, (req, res) => {
  res.json({ success: true, message: 'تم تسجيل الخروج بنجاح.' });
});

// Check Admin Token Validity
app.get('/api/admin/check-auth', authenticateAdmin, (req, res) => {
  res.json({ success: true, message: 'جلسة صالحة.' });
});

// Get Dashboard Statistics
app.get('/api/admin/stats', authenticateAdmin, async (req, res) => {
  try {
    const totalRow = await dbGet('SELECT COUNT(*) as count FROM orders');
    const newRow = await dbGet("SELECT COUNT(*) as count FROM orders WHERE status = 'جديد'");
    const confirmedRow = await dbGet("SELECT COUNT(*) as count FROM orders WHERE status = 'تم التأكيد'");
    const shippedRow = await dbGet("SELECT COUNT(*) as count FROM orders WHERE status = 'تم الشحن'");
    const deliveredRow = await dbGet("SELECT COUNT(*) as count FROM orders WHERE status = 'تم التسليم'");
    const cancelledRow = await dbGet("SELECT COUNT(*) as count FROM orders WHERE status = 'ملغى'");

    const revenueRow = await dbGet("SELECT SUM(price) as total FROM orders WHERE status != 'ملغى'");
    const todayRow = await dbGet("SELECT COUNT(*) as count FROM orders WHERE date(created_at) = CURRENT_DATE");

    res.json({
      success: true,
      stats: {
        totalOrders: parseInt(totalRow?.count || 0, 10),
        newOrders: parseInt(newRow?.count || 0, 10),
        confirmedOrders: parseInt(confirmedRow?.count || 0, 10),
        shippedOrders: parseInt(shippedRow?.count || 0, 10),
        deliveredOrders: parseInt(deliveredRow?.count || 0, 10),
        cancelledOrders: parseInt(cancelledRow?.count || 0, 10),
        todayOrders: parseInt(todayRow?.count || 0, 10),
        totalRevenue: parseFloat(revenueRow?.total || 0)
      }
    });
  } catch (error) {
    console.error('Error fetching stats:', error);
    res.status(500).json({ success: false, message: 'خطأ أثناء جلب الإحصائيات.' });
  }
});

// Get Orders
app.get('/api/admin/orders', authenticateAdmin, async (req, res) => {
  try {
    const { status, search } = req.query;

    let sql = 'SELECT * FROM orders WHERE 1=1';
    const params = [];

    if (status && status !== 'الكل') {
      sql += ' AND status = ?';
      params.push(status);
    }

    if (search && search.trim() !== '') {
      sql += ' AND (name LIKE ? OR phone LIKE ? OR city LIKE ? OR address LIKE ?)';
      const term = `%${search.trim()}%`;
      params.push(term, term, term, term);
    }

    sql += ' ORDER BY id DESC';

    const orders = await dbQuery(sql, params);

    const deliveries = shiplayer.enabled ? await dbQuery('SELECT * FROM order_delivery') : [];
    const byOrder = new Map(deliveries.map(d => [d.order_id, d]));
    const optionRows = shiplayer.enabled ? await dbQuery('SELECT * FROM order_parcel_options') : [];
    const optionsByOrder = new Map(optionRows.map(r => [r.order_id, r]));
    const photos = await dbQuery('SELECT order_id, kind FROM order_photos');
    orders.forEach(o => {
      o.photos = photos.filter(p => p.order_id === o.id).map(p => p.kind);
      o.delivery = byOrder.get(o.id) || null;
      o.parcel = parcelOptions(optionsByOrder.get(o.id), o.delivery, o);
    });

    res.json({ success: true, orders, shiplayer: shiplayer.enabled });
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ success: false, message: 'خطأ أثناء جلب الطلبات.' });
  }
});

// Add Order Manually
app.post('/api/admin/orders', authenticateAdmin, async (req, res) => {
  try {
    const { name, phone, city, quantity, address, price, status, notes } = req.body;

    if (!name || !phone || !city) {
      return res.status(400).json({ success: false, message: 'يرجى إدخال الاسم والهاتف والمدينة.' });
    }

    const qtyVal = parseInt(quantity || 1, 10);
    const priceVal = parseFloat(price) || 199;
    const statusVal = status || 'جديد';

    const result = await dbRun(`
      INSERT INTO orders (name, phone, city, quantity, address, price, status, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, [name.trim(), phone.trim(), city.trim(), qtyVal, (address || '').trim(), priceVal, statusVal, (notes || '').trim()]);

    // Auto decrement stock
    const stockRow = await dbGet('SELECT * FROM stock WHERE id = 1');
    if (productOf({ notes }) === 'mug' && stockRow && stockRow.auto_decrement) {
      const newRemaining = Math.max(0, stockRow.remaining_stock - qtyVal);
      await dbRun('UPDATE stock SET remaining_stock = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1', [newRemaining]);
      const updatedStock = await getStockInfo();
      broadcastStockUpdate(updatedStock);
    }

    const createdOrder = {
      id: result.lastInsertRowid,
      name: name.trim(),
      phone: phone.trim(),
      city: city.trim(),
      quantity: qtyVal,
      address: (address || '').trim(),
      price: priceVal,
      status: statusVal,
      notes: (notes || '').trim(),
      created_at: new Date().toISOString()
    };

    broadcastNewOrder(createdOrder);
    const delivery = statusVal === CONFIRMED ? await syncDelivery(createdOrder.id, { force: true }) : null;

    res.status(201).json({ success: true, message: 'تمت إضافة الطلب يدوياً بنجاح.', id: result.lastInsertRowid, delivery });
  } catch (error) {
    console.error('Error adding manual order:', error);
    res.status(500).json({ success: false, message: 'خطأ أثناء إضافة الطلب.' });
  }
});

// Update Order
app.patch('/api/admin/orders/:id', authenticateAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { status, notes, name, phone, city, quantity, address, price } = req.body;

    const existing = await dbGet('SELECT * FROM orders WHERE id = ?', [id]);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'الطلب غير موجود.' });
    }

    const updatedStatus = status !== undefined ? status : existing.status;
    const updatedNotes = notes !== undefined ? notes : existing.notes;
    const updatedName = name !== undefined ? name : existing.name;
    const updatedPhone = phone !== undefined ? phone : existing.phone;
    const updatedCity = city !== undefined ? city : existing.city;
    const updatedQuantity = quantity !== undefined ? parseInt(quantity, 10) : existing.quantity;
    const updatedAddress = address !== undefined ? address : existing.address;
    const updatedPrice = price !== undefined ? parseFloat(price) : existing.price;

    await dbRun(`
      UPDATE orders
      SET status = ?, notes = ?, name = ?, phone = ?, city = ?, quantity = ?, address = ?, price = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `, [updatedStatus, updatedNotes, updatedName, updatedPhone, updatedCity, updatedQuantity, updatedAddress, updatedPrice, id]);

    const delivery = await syncDelivery(id, { before: existing });
    res.json({ success: true, message: 'تم تحديث الطلب بنجاح.', delivery });
  } catch (error) {
    console.error('Error updating order:', error);
    res.status(500).json({ success: false, message: 'خطأ أثناء تحديث الطلب.' });
  }
});

// Delete Order
app.delete('/api/admin/orders/:id', authenticateAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await dbRun('DELETE FROM orders WHERE id = ?', [id]);

    if (result.changes === 0) {
      return res.status(404).json({ success: false, message: 'الطلب غير موجود.' });
    }

    await dbRun('DELETE FROM order_photos WHERE order_id = ?', [id]).catch(error => console.error('Deleting the photos failed:', error.message));
    const delivery = await syncDelivery(id);
    res.json({ success: true, message: 'تم حذف الطلب بنجاح.', delivery });
  } catch (error) {
    console.error('Error deleting order:', error);
    res.status(500).json({ success: false, message: 'خطأ أثناء حذف الطلب.' });
  }
});

// Change Password
app.post('/api/admin/change-password', authenticateAdmin, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword || newPassword.length < 6) {
      return res.status(400).json({ success: false, message: 'كلمة المرور الجديدة يجب أن تتكون من 6 أحرف على الأقل.' });
    }

    const row = await dbGet('SELECT value FROM settings WHERE key = ?', ['admin_password']);

    if (!row || hashPassword(currentPassword) !== row.value) {
      return res.status(400).json({ success: false, message: 'كلمة المرور الحالية غير صحيحة.' });
    }

    await dbRun('UPDATE settings SET value = ? WHERE key = ?', [hashPassword(newPassword), 'admin_password']);

    res.json({ success: true, message: 'تم تغيير كلمة المرور بنجاح.' });
  } catch (error) {
    console.error('Error changing password:', error);
    res.status(500).json({ success: false, message: 'خطأ أثناء تغيير كلمة المرور.' });
  }
});

// Export CSV
app.get('/api/admin/export-csv', authenticateAdmin, async (req, res) => {
  try {
    const orders = await dbQuery('SELECT * FROM orders ORDER BY id DESC');

    let csv = '\uFEFF';
    csv += 'رقم الطلب,التاريخ,اسم الزبون,الهاتف,المدينة,العنوان,الكمية,الثمن (درهم),الحالة,ملاحظات,المنتج\n';

    orders.forEach(o => {
      const escape = (str) => `"${(str || '').toString().replace(/"/g, '""')}"`;
      csv += `${o.id},${escape(o.created_at)},${escape(o.name)},${escape(o.phone)},${escape(o.city)},${escape(o.address)},${o.quantity},${o.price},${escape(o.status)},${escape(o.notes)},${escape(PRODUCTS[productOf(o)].contents)}\n`;
    });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="nasal_landing_orders.csv"');
    res.status(200).send(csv);
  } catch (error) {
    console.error('Error exporting CSV:', error);
    res.status(500).send('خطأ أثناء تصدير الملف.');
  }
});

// HTML Route for Mugs Personnalises
app.get('/mugs', (req, res) => {
  res.sendFile(path.join(__dirname, 'mugs.html'));
});

// Heating belt landing page
app.get(['/hizam', '/hizam.html'], (req, res) => {
  const offer = beltOffer(req);
  if (!offer.known) res.cookie(BELT_COOKIE, String(offer.first), { maxAge: 365 * 24 * 60 * 60 * 1000, httpOnly: true, sameSite: 'lax', path: '/' });
  // La page dépend du visiteur : aucun cache partagé
  res.set('Cache-Control', 'private, no-store');
  const data = JSON.stringify({ msLeft: offer.msLeft, prices: offer.prices, after: BELT_PRICES_AFTER });
  const html = fs.readFileSync(path.join(__dirname, 'hizam.html'), 'utf8');
  res.type('html').send(html.replace(/\/\*OFFER\*\/.*?\/\*END\*\//, () => data));
});

// HTML Route for Admin
app.get(['/admin', '/admin.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

// Customer tracking page: /suivi/SHP...
app.get(['/suivi', '/suivi.html', '/suivi/:ref'], (req, res) => {
  res.sendFile(path.join(__dirname, 'suivi.html'));
});

// Fallback route
app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Start Server
if (!isVercel) {
  server.listen(PORT, () => {
    console.log(`====================================================`);
    console.log(`🚀 Server running on http://localhost:${PORT}`);
    console.log(`🛒 Landing Page: http://localhost:${PORT}`);
    console.log(`📊 Admin Dashboard: http://localhost:${PORT}/admin`);
    console.log(`⚡ WebSockets: ws://localhost:${PORT}`);
    console.log(`====================================================`);
  });
}

module.exports = app;
