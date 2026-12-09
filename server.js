const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const VOLUME_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH;
const DB_PATH = process.env.DB_PATH
  || (VOLUME_DIR ? path.join(VOLUME_DIR, 'database.sqlite') : path.join(__dirname, 'database.sqlite'));

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });


// ================= KHỞI TẠO CƠ SỞ DỮ LIỆU SQLITE =================
const db = new DatabaseSync(DB_PATH);

// 1. Bảng Đơn hàng (orders)
db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT UNIQUE NOT NULL,
    customer_name TEXT,
    customer_phone TEXT,
    customer_email TEXT,
    customer_address TEXT,
    customer_note TEXT,
    payment_method TEXT,
    items_json TEXT,
    subtotal INTEGER,
    discount INTEGER,
    shipping INTEGER,
    total INTEGER,
    status TEXT DEFAULT 'Chờ xác nhận',
    created_at INTEGER
  );
`);

const orderColumns = db.prepare('PRAGMA table_info(orders)').all();
if (!orderColumns.some(col => col.name === 'payment_status')) {
  db.exec("ALTER TABLE orders ADD COLUMN payment_status TEXT DEFAULT 'Chưa thanh toán'");
}

// 2. Bảng Két sắt chờ 24h - Mua sắm lý trí (vault)
db.exec(`
  CREATE TABLE IF NOT EXISTS vault (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vault_code TEXT UNIQUE NOT NULL,
    user_contact TEXT,
    user_email TEXT,
    product_id TEXT,
    product_name TEXT,
    variant_text TEXT,
    product_price INTEGER,
    original_price INTEGER,
    locked_price INTEGER,
    discount_percent REAL DEFAULT 5,
    locked_at INTEGER,
    expires_at INTEGER,
    month_key TEXT,
    status TEXT DEFAULT 'locked',
    unlocked_at INTEGER,
    converted_at INTEGER,
    order_code TEXT,
    program_version INTEGER DEFAULT 1,
    has_preannounced_exception INTEGER DEFAULT 0,
    exception_clause_snapshot TEXT DEFAULT '',
    discount_preserved INTEGER DEFAULT 1,
    exception_applied_at INTEGER,
    created_at INTEGER
  );
`);

const vaultColumns = db.prepare('PRAGMA table_info(vault)').all();
const vaultAlterMigrations = [
  ['user_email', 'TEXT'],
  ['variant_text', 'TEXT'],
  ['original_price', 'INTEGER'],
  ['locked_price', 'INTEGER'],
  ['discount_percent', 'REAL DEFAULT 5'],
  ['month_key', 'TEXT'],
  ['unlocked_at', 'INTEGER'],
  ['converted_at', 'INTEGER'],
  ['order_code', 'TEXT'],
  ['program_version', 'INTEGER DEFAULT 1'],
  ['has_preannounced_exception', 'INTEGER DEFAULT 0'],
  ['exception_clause_snapshot', "TEXT DEFAULT ''"],
  ['discount_preserved', 'INTEGER DEFAULT 1'],
  ['exception_applied_at', 'INTEGER']
];
for (const [colName, colType] of vaultAlterMigrations) {
  if (!vaultColumns.some(col => col.name === colName)) {
    db.exec(`ALTER TABLE vault ADD COLUMN ${colName} ${colType}`);
  }
}

// 2b. Bảng Cấu hình chương trình Két sắt 24h (SafeBox) - Quyền Admin
db.exec(`
  CREATE TABLE IF NOT EXISTS safebox_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    discount_percent REAL NOT NULL DEFAULT 5,
    duration_hours INTEGER NOT NULL DEFAULT 24,
    monthly_limit INTEGER NOT NULL DEFAULT 2,
    exception_clause_enabled INTEGER NOT NULL DEFAULT 0,
    exception_clause_text TEXT DEFAULT '',
    program_version INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER,
    updated_by TEXT
  );
`);
db.prepare(`
  INSERT OR IGNORE INTO safebox_config (
    id, discount_percent, duration_hours, monthly_limit,
    exception_clause_enabled, exception_clause_text, program_version, updated_at, updated_by
  ) VALUES (1, 5, 24, 2, 0, '', 1, ?, 'system')
`).run(Date.now());

// 3. Bảng Quản lý hàng tồn kho (inventory - Quyền Admin)
db.exec(`
  CREATE TABLE IF NOT EXISTS inventory (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    cat TEXT NOT NULL,
    price INTEGER NOT NULL,
    stock INTEGER NOT NULL DEFAULT 50,
    sold INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER,
    stock_known INTEGER NOT NULL DEFAULT 1
  );
`);

const inventoryColumns = db.prepare('PRAGMA table_info(inventory)').all();
if (!inventoryColumns.some(col => col.name === 'stock_known')) {
  db.exec('ALTER TABLE inventory ADD COLUMN stock_known INTEGER NOT NULL DEFAULT 1');
}

// 4. Bảng Người dùng & Phân quyền (users - roles: 'admin' | 'customer')
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    phone TEXT,
    password_hash TEXT,
    role TEXT DEFAULT 'customer',
    avatar TEXT,
    provider TEXT DEFAULT 'local',
    created_at INTEGER
  );
`);

const userColumns = db.prepare('PRAGMA table_info(users)').all();
if (!userColumns.some(col => col.name === 'password_hash')) {
  db.exec('ALTER TABLE users ADD COLUMN password_hash TEXT');
}

// 5. Bảng Phiên đăng nhập xác thực (sessions) - Chống giả mạo quyền Admin
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    role TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
`);

// 6. Bảng Quan hệ Mua kèm & Combo (product_relations)
db.exec(`
  CREATE TABLE IF NOT EXISTS product_relations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    main_product_id TEXT NOT NULL,
    addon_product_id TEXT NOT NULL,
    relation_type TEXT NOT NULL DEFAULT 'enhancement',
    discount_percent INTEGER NOT NULL DEFAULT 15,
    fixed_deal_price INTEGER DEFAULT NULL,
    priority INTEGER NOT NULL DEFAULT 1,
    badge_text TEXT DEFAULT 'Chuẩn tương thích',
    created_at INTEGER,
    UNIQUE(main_product_id, addon_product_id)
  );
`);

// Cấu hình bảo mật từ biến môi trường (Production)
const AUTH_SALT = process.env.AUTH_SALT || 'USBAK_SALT_2026';
const DEFAULT_ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'admin@usbak.vn').trim().toLowerCase();
const DEFAULT_ADMIN_PASS = process.env.ADMIN_PASSWORD || 'Admin@123';
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS
  ? process.env.ADMIN_EMAILS.split(',').map(s => s.trim().toLowerCase())
  : [DEFAULT_ADMIN_EMAIL, 'khtnn03us@gmail.com']);

// Hàm băm mật khẩu SHA-256
function hashPassword(pw) {
  return crypto.createHash('sha256').update(String(pw) + '_' + AUTH_SALT).digest('hex');
}

// Khởi tạo tài khoản Admin ban đầu nếu chưa tồn tại trong CSDL (giữ nguyên mật khẩu nếu đã đổi)
try {
  const adminCheck = db.prepare('SELECT id FROM users WHERE email = ?').get(DEFAULT_ADMIN_EMAIL);
  if (!adminCheck) {
    db.prepare(`
      INSERT INTO users (name, email, phone, password_hash, role, provider, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('Quản trị viên USBAK', DEFAULT_ADMIN_EMAIL, '0366277077', hashPassword(DEFAULT_ADMIN_PASS), 'admin', 'system', Date.now());
  } else {
    db.prepare('UPDATE users SET role = ? WHERE email = ?').run('admin', DEFAULT_ADMIN_EMAIL);
  }
} catch (e) { }

// Đồng bộ 107 SKU từ danh mục Excel vào kho
const CATALOG_PATH = path.join(__dirname, 'catalog-products.json');
let catalogProducts = [];
try {
  catalogProducts = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
} catch (error) {
  console.warn('⚠️ Không đọc được catalog-products.json:', error.message);
}

const addCatalogInventory = db.prepare(`
  INSERT OR IGNORE INTO inventory (id, name, cat, price, stock, sold, updated_at, stock_known)
  VALUES (?, ?, ?, ?, 25, 0, ?, 1)
`);

for (const product of catalogProducts) {
  addCatalogInventory.run(product.id, product.name, product.cat, Number(product.price) || 0, Date.now());
}
console.log(`📦 Đã đồng bộ ${catalogProducts.length} SKU từ danh mục Excel vào kho SQLite.`);

// Nạp gói dịch vụ bảo hành & phần mềm mặc định vào kho (nếu chưa có)
const digitalServices = [
  { id: 'srv-careplus-12m', name: 'Gói Bảo hành rơi vỡ & vào nước USBAK Care+ (12 tháng)', cat: 'phu-kien', price: 1290000 },
  { id: 'srv-office365-1y', name: 'Phần mềm bản quyền Microsoft 365 Personal (1 năm)', cat: 'phu-kien', price: 990000 }
];
for (const srv of digitalServices) {
  addCatalogInventory.run(srv.id, srv.name, srv.cat, srv.price, Date.now());
}

// Khởi tạo combo ghim mẫu nếu bảng đang trống
const relCount = db.prepare('SELECT COUNT(*) as c FROM product_relations').get().c;
if (relCount === 0) {
  const seedRel = db.prepare(`
    INSERT OR IGNORE INTO product_relations
    (main_product_id, addon_product_id, relation_type, discount_percent, priority, badge_text, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const now = Date.now();
  // iPhone 18 Pro Max
  seedRel.run('apl-ip18pm-256', 'apl-acc-chg20w', 'essential', 20, 1, 'Thiết yếu -20%', now);
  seedRel.run('apl-ip18pm-256', 'apl-acc-case18pm', 'protection', 15, 2, 'Chuẩn iPhone 18 PM', now);
  seedRel.run('apl-ip18pm-256', 'apl-app3', 'enhancement', 10, 3, 'Bán chạy nhất', now);
  seedRel.run('apl-ip18pm-256', 'srv-careplus-12m', 'digital', 25, 4, 'Tiết kiệm 25%', now);
  // MacBook Air 13 M5
  seedRel.run('apl-mba13m5-16', 'apl-acc-chg70w', 'essential', 18, 1, 'Sạc nhanh 70W', now);
  seedRel.run('apl-mba13m5-16', 'apl-acc-cable240', 'protection', 20, 2, 'Cáp dù 240W', now);
  seedRel.run('apl-mba13m5-16', 'srv-office365-1y', 'digital', 30, 3, 'Deal sốc -30%', now);
  // Samsung Galaxy S26 Ultra
  seedRel.run('sam-s26u-256', 'sam-acc-chg45w', 'essential', 20, 1, 'Sạc siêu nhanh 45W', now);
  seedRel.run('sam-s26u-256', 'sam-acc-cases26u', 'protection', 15, 2, 'Chuẩn S26 Ultra', now);
  seedRel.run('sam-s26u-256', 'sam-buds4p', 'enhancement', 12, 3, 'Combo Galaxy', now);
}

// ================= TIỆN ÍCH HTTP & XÁC THỰC PHÂN QUYỀN =================
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch (err) {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-User-Email'
  });
  res.end(JSON.stringify(data));
}

// Tạo session token khi đăng nhập thành công
function createSession(email, role) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + 7 * 24 * 3600 * 1000; // Hết hạn sau 7 ngày
  db.prepare('INSERT INTO sessions (token, email, role, expires_at) VALUES (?, ?, ?, ?)')
    .run(token, email, role, expiresAt);
  return token;
}

// Lấy thông tin người dùng hiện tại từ Header Authorization: Bearer <token>
function getAuthenticatedUser(req) {
  const authHeader = req.headers['authorization'] || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  const session = db.prepare('SELECT * FROM sessions WHERE token = ? AND expires_at > ?')
    .get(token, Date.now());
  if (!session) return null;

  // Luôn đối chiếu lại role mới nhất từ bảng users trong SQLite
  const user = db.prepare('SELECT id, name, email, phone, role, avatar FROM users WHERE email = ?')
    .get(session.email);
  return user || null;
}

// Middleware bắt buộc quyền ADMIN
function requireAdmin(req, res) {
  const user = getAuthenticatedUser(req);
  if (!user) {
    sendJson(res, 401, {
      ok: false,
      error: 'Chưa đăng nhập hoặc phiên đăng nhập hết hạn. Vui lòng đăng nhập tài khoản Admin.'
    });
    return null;
  }
  if (user.role !== 'admin') {
    sendJson(res, 403, {
      ok: false,
      error: 'Truy cập bị từ chối! Tài khoản của bạn không có quyền Quản trị viên (Admin).'
    });
    return null;
  }
  return user;
}

// ================= BỘ LỌC TƯƠNG THÍCH & GỢI Ý COMBO =================
function inferBrand(prod) {
  const s = `${prod.id} ${prod.name}`.toLowerCase();
  if (s.startsWith('apl-') || s.includes('apple') || s.includes('iphone') || s.includes('ipad') || s.includes('macbook') || s.includes('airpods') || s.includes('magsafe')) return 'apple';
  if (s.startsWith('sam-') || s.includes('samsung') || s.includes('galaxy')) return 'samsung';
  if (s.startsWith('xia-') || s.includes('xiaomi') || s.includes('redmi') || s.includes('poco')) return 'xiaomi';
  if (s.startsWith('opp-') || s.includes('oppo') || s.includes('reno') || s.includes('find x')) return 'oppo';
  if (s.startsWith('asus-') || s.includes('asus') || s.includes('rog') || s.includes('zenbook') || s.includes('vivobook')) return 'asus';
  if (s.startsWith('len-') || s.includes('lenovo') || s.includes('thinkpad') || s.includes('legion')) return 'lenovo';
  if (s.startsWith('dell-') || s.includes('dell') || s.includes('xps')) return 'dell';
  if (s.startsWith('hp-') || s.includes('hp ')) return 'hp';
  if (s.startsWith('sony-') || s.includes('sony')) return 'sony';
  return 'universal';
}

function isStrictCompatible(mainProd, addonProd) {
  if (!mainProd || !addonProd || mainProd.id === addonProd.id) return false;
  if (Number(addonProd.stock) <= 0) return false;

  const mName = mainProd.name.toLowerCase();
  const aName = addonProd.name.toLowerCase();
  const mBrand = inferBrand(mainProd);
  const aBrand = inferBrand(addonProd);

  // 1. Chặn tuyệt đối phụ kiện lệch hãng khi gắn nhãn riêng (VD: Ốp Samsung cho iPhone, Sạc Oppo cho iPhone)
  if (mBrand === 'apple' && ['samsung', 'xiaomi', 'oppo'].includes(aBrand)) return false;
  if (mBrand !== 'apple' && aBrand === 'apple' && (aName.includes('iphone') || aName.includes('ipad') || aName.includes('macbook') || aName.includes('magsafe') || aName.includes('pencil'))) return false;

  // 2. Chặn tuyệt đối ốp lưng / bao da sai đời máy
  if (aName.includes('ốp') || aName.includes('bao da') || aName.includes('case') || aName.includes('cường lực')) {
    const modelTokens = ['18 pro max', '18 pro', '18 plus', 'iphone 18', '17 pro max', '17 pro', 'iphone 17', '16 pro max', 's26 ultra', 's26+', 's26', 's25 ultra', 'z fold', 'z flip', 'ipad pro', 'ipad air'];
    const addonTarget = modelTokens.find(t => aName.includes(t));
    if (addonTarget && !mName.includes(addonTarget)) return false;
  }

  // 3. Kiểm tra chuẩn cổng sạc & công suất cho Laptop vs Điện thoại
  if (mainProd.cat === 'laptop') {
    // Không gợi ý củ sạc điện thoại công suất thấp (20W, 25W, 30W) cho Laptop
    if ((aName.includes('sạc') || aName.includes('adapter')) && /\b(15w|20w|25w|30w|33w)\b/.test(aName)) return false;
    // Không gợi ý ốp lưng điện thoại/tablet cho Laptop
    if (aName.includes('ốp') || aName.includes('cường lực')) return false;
  } else if (mainProd.cat === 'dien-thoai') {
    // Không gợi ý sạc laptop công suất lớn cồng kềnh (70W, 96W, 100W, 140W) làm mặc định cho điện thoại
    if ((aName.includes('sạc') || aName.includes('adapter')) && /\b(70w|85w|96w|100w|140w)\b/.test(aName)) return false;
  }

  return true;
}

// ================= KÉT SẮT 24H (SAFEBOX) - NGHIỆP VỤ & RÀNG BUỘC =================
function getMonthKey(ts = Date.now()) {
  const d = new Date(Number(ts) + 7 * 3600 * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function getSafeBoxConfig() {
  const row = db.prepare('SELECT * FROM safebox_config WHERE id = 1').get();
  if (!row) {
    return {
      discountPercent: 5,
      durationHours: 24,
      monthlyLimit: 2,
      exceptionClauseEnabled: false,
      exceptionClauseText: '',
      programVersion: 1,
      updatedAt: null,
      updatedBy: 'system'
    };
  }
  return {
    discountPercent: Number(row.discount_percent ?? 5),
    durationHours: Number(row.duration_hours ?? 24),
    monthlyLimit: Number(row.monthly_limit ?? 2),
    exceptionClauseEnabled: Boolean(row.exception_clause_enabled),
    exceptionClauseText: row.exception_clause_text || '',
    programVersion: Number(row.program_version || 1),
    updatedAt: row.updated_at ? Number(row.updated_at) : null,
    updatedBy: row.updated_by || 'system'
  };
}

function expireOldVaultLocks() {
  db.prepare("UPDATE vault SET status = 'expired' WHERE status = 'locked' AND expires_at <= ?").run(Date.now());
}

function computeVaultLockedPrice(originalPrice, discountPercent) {
  const orig = Math.max(0, Number(originalPrice) || 0);
  const pct = Math.min(90, Math.max(0, Number(discountPercent) || 0));
  const raw = orig * (1 - pct / 100);
  return orig >= 20000 ? Math.round(raw / 10000) * 10000 : Math.round(raw / 1000) * 1000;
}

function formatVaultRow(r) {
  if (!r) return null;
  const orig = Number(r.original_price ?? r.product_price ?? 0);
  const locked = Number(r.locked_price ?? r.product_price ?? 0);
  const discPct = r.discount_percent != null ? Number(r.discount_percent) : (orig > 0 ? Math.round((1 - locked / orig) * 100) : 5);
  return {
    id: r.product_id,
    vaultCode: r.vault_code,
    userEmail: r.user_email || r.user_contact || '',
    userContact: r.user_contact || r.user_email || '',
    productId: r.product_id,
    productName: r.product_name,
    variant: r.variant_text || 'Tiêu chuẩn',
    originalPrice: orig,
    lockedPrice: locked,
    discountPercent: discPct,
    lockedAt: Number(r.locked_at) || Number(r.created_at) || 0,
    expiresAt: Number(r.expires_at) || 0,
    monthKey: r.month_key || getMonthKey(r.locked_at || r.created_at || Date.now()),
    status: r.status || 'locked',
    unlockedAt: r.unlocked_at ? Number(r.unlocked_at) : null,
    convertedAt: r.converted_at ? Number(r.converted_at) : null,
    orderCode: r.order_code || null,
    programVersion: Number(r.program_version) || 1,
    hasPreannouncedException: Boolean(r.has_preannounced_exception),
    exceptionClauseSnapshot: r.exception_clause_snapshot || '',
    discountPreserved: r.discount_preserved !== 0,
    exceptionAppliedAt: r.exception_applied_at ? Number(r.exception_applied_at) : null,
    createdAt: Number(r.created_at) || 0
  };
}

function getUserSafeBoxState(email) {
  expireOldVaultLocks();
  const normEmail = String(email || '').trim().toLowerCase();
  const config = getSafeBoxConfig();
  const monthKey = getMonthKey();
  const rows = db.prepare(`
    SELECT * FROM vault
    WHERE LOWER(COALESCE(NULLIF(user_email, ''), user_contact, '')) = ?
    ORDER BY created_at DESC
  `).all(normEmail);
  const formatted = rows.map(formatVaultRow);
  const activeItems = formatted.filter(x => x.status === 'locked' && x.expiresAt > Date.now());
  const usedThisMonth = formatted.filter(x => x.monthKey === monthKey).length;
  const usedProductIds = [...new Set(formatted.map(x => x.productId).filter(Boolean))];
  return {
    items: formatted,
    activeItems,
    usedProductIds,
    quota: {
      monthKey,
      usedThisMonth,
      monthlyLimit: config.monthlyLimit,
      remainingThisMonth: Math.max(0, config.monthlyLimit - usedThisMonth)
    },
    config
  };
}

// ================= XỬ LÝ REQUEST =================
const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  if (req.method === 'GET' && pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-User-Email'
    });
    return res.end();
  }

  // --- API ĐĂNG KÝ TÀI KHOẢN LOCAL ---
  if (req.method === 'POST' && pathname === '/api/auth/register') {
    try {
      const data = await readBody(req);
      const email = (data.email || '').trim().toLowerCase();
      const name = (data.name || '').trim();
      const phone = (data.phone || '').trim();
      const password = data.password || '';

      if (!email || !name || !password) {
        return sendJson(res, 400, { ok: false, error: 'Vui lòng nhập đầy đủ họ tên, email và mật khẩu.' });
      }
      const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
      if (existing) {
        return sendJson(res, 409, { ok: false, error: 'Email này đã được đăng ký.' });
      }

      // Tuyệt đối không cho client tự truyền role='admin' từ form đăng ký
      const role = ADMIN_EMAILS.includes(email) ? 'admin' : 'customer';
      db.prepare(`
        INSERT INTO users (name, email, phone, password_hash, role, provider, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(name, email, phone, hashPassword(password), role, 'local', Date.now());

      const user = db.prepare('SELECT id, name, email, phone, role, avatar FROM users WHERE email = ?').get(email);
      const token = createSession(user.email, user.role);
      return sendJson(res, 201, { ok: true, user, token });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // --- API ĐĂNG NHẬP LOCAL (EMAIL + MẬT KHẨU) ---
  if (req.method === 'POST' && pathname === '/api/auth/login') {
    try {
      const data = await readBody(req);
      const email = (data.email || '').trim().toLowerCase();
      const password = data.password || '';

      const userRow = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (!userRow || userRow.password_hash !== hashPassword(password)) {
        return sendJson(res, 401, { ok: false, error: 'Sai email hoặc mật khẩu.' });
      }

      const role = ADMIN_EMAILS.includes(email) ? 'admin' : userRow.role;
      const token = createSession(userRow.email, role);
      const user = { id: userRow.id, name: userRow.name, email: userRow.email, phone: userRow.phone, role, avatar: userRow.avatar };
      return sendJson(res, 200, { ok: true, user, token });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // --- API XÁC THỰC & ĐĂNG NHẬP GOOGLE ---
  if (req.method === 'POST' && pathname === '/api/auth/google') {
    try {
      const data = await readBody(req);
      const email = (data.email || '').trim().toLowerCase();
      const name = data.name || email.split('@')[0];
      const avatar = data.picture || data.avatar || '';

      if (!email) {
        return sendJson(res, 400, { ok: false, error: 'Thiếu thông tin email Google' });
      }

      // Chỉ cấp quyền admin nếu email nằm trong danh sách ADMIN_EMAILS ở server
      const role = ADMIN_EMAILS.includes(email) ? 'admin' : 'customer';

      const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (existing) {
        const finalRole = existing.role === 'admin' ? 'admin' : role;
        db.prepare('UPDATE users SET name = ?, avatar = ?, role = ? WHERE email = ?')
          .run(name, avatar, finalRole, email);
      } else {
        db.prepare(`
          INSERT INTO users (name, email, role, avatar, provider, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(name, email, role, avatar, 'google', Date.now());
      }

      const user = db.prepare('SELECT id, name, email, phone, role, avatar FROM users WHERE email = ?').get(email);
      const token = createSession(user.email, user.role);
      console.log(`[Google Login] ${user.name} (${user.email}) - Quyền: ${user.role}`);
      return sendJson(res, 200, { ok: true, user, token });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // --- API ĐĂNG XUẤT (HỦY SESSION TRÊN SERVER) ---
  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    const authHeader = req.headers['authorization'] || '';
    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token) {
        try { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); } catch (e) { }
      }
    }
    return sendJson(res, 200, { ok: true });
  }

  // --- API CẬP NHẬT HỒ SƠ CÁ NHÂN ---
  if (req.method === 'PATCH' && pathname === '/api/auth/profile') {
    const user = getAuthenticatedUser(req);
    if (!user) return sendJson(res, 401, { ok: false, error: 'Phiên đăng nhập hết hạn, vui lòng đăng nhập lại.' });
    try {
      const data = await readBody(req);
      const name = (data.name || user.name || '').trim();
      const phone = (data.phone || '').trim();
      if (!name) return sendJson(res, 400, { ok: false, error: 'Họ tên không được để trống.' });
      db.prepare('UPDATE users SET name = ?, phone = ? WHERE email = ?').run(name, phone, user.email);
      const updated = db.prepare('SELECT id, name, email, phone, role, avatar FROM users WHERE email = ?').get(user.email);
      return sendJson(res, 200, { ok: true, user: updated });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // --- API ĐỔI MẬT KHẨU ---
  if (req.method === 'POST' && pathname === '/api/auth/password') {
    const user = getAuthenticatedUser(req);
    if (!user) return sendJson(res, 401, { ok: false, error: 'Phiên đăng nhập hết hạn, vui lòng đăng nhập lại.' });
    try {
      const data = await readBody(req);
      const oldPassword = data.oldPassword || '';
      const newPassword = data.newPassword || '';
      if (newPassword.length < 6) {
        return sendJson(res, 400, { ok: false, error: 'Mật khẩu mới phải có ít nhất 6 ký tự.' });
      }
      const row = db.prepare('SELECT * FROM users WHERE email = ?').get(user.email);
      if (row && row.password_hash && row.password_hash !== hashPassword(oldPassword)) {
        return sendJson(res, 400, { ok: false, error: 'Mật khẩu hiện tại không chính xác.' });
      }
      db.prepare('UPDATE users SET password_hash = ? WHERE email = ?').run(hashPassword(newPassword), user.email);
      return sendJson(res, 200, { ok: true, message: 'Đổi mật khẩu thành công!' });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // --- API KIỂM TRA PHIÊN HIỆN TẠI (/api/auth/me) ---
  if (req.method === 'GET' && pathname === '/api/auth/me') {
    const user = getAuthenticatedUser(req);
    if (!user) return sendJson(res, 401, { ok: false, error: 'Chưa đăng nhập' });
    return sendJson(res, 200, { ok: true, user });
  }

  // --- API QUẢN LÝ HÀNG TỒN KHO (INVENTORY) ---
  // Khách xem tồn kho công khai, nhưng chỉ Admin mới được sửa kho
  if (req.method === 'GET' && pathname === '/api/inventory') {
    try {
      const rows = db.prepare('SELECT * FROM inventory ORDER BY cat ASC, price DESC').all();
      return sendJson(res, 200, { ok: true, items: rows });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // [BẢO MẬT ADMIN] Cập nhật số lượng tồn kho hoặc giá
  if (req.method === 'PATCH' && pathname.startsWith('/api/inventory/')) {
    const adminUser = requireAdmin(req, res);
    if (!adminUser) return;

    const id = decodeURIComponent(pathname.replace('/api/inventory/', ''));
    try {
      const data = await readBody(req);
      const current = db.prepare('SELECT * FROM inventory WHERE id = ?').get(id);
      if (!current) {
        return sendJson(res, 404, { ok: false, error: 'Không tìm thấy sản phẩm trong kho' });
      }

      const newStock = data.stock !== undefined ? Math.max(0, Number(data.stock)) : current.stock;
      const newPrice = data.price !== undefined ? Math.max(0, Number(data.price)) : current.price;

      db.prepare('UPDATE inventory SET stock = ?, price = ?, stock_known = CASE WHEN ? = 1 THEN 1 ELSE stock_known END, updated_at = ? WHERE id = ?')
        .run(newStock, newPrice, data.stock !== undefined ? 1 : 0, Date.now(), id);

      console.log(`[Admin ${adminUser.email}] Cập nhật kho ${id}: Tồn = ${newStock}, Giá = ${newPrice}đ`);
      return sendJson(res, 200, { ok: true, id, stock: newStock, price: newPrice });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // --- API ĐƠN HÀNG: Lấy danh sách đơn hàng ---
  if (req.method === 'GET' && pathname === '/api/orders') {
    try {
      const currentUser = getAuthenticatedUser(req);
      const queryEmail = (urlObj.searchParams.get('email') || '').trim().toLowerCase();

      let rows;
      if (currentUser && currentUser.role === 'admin') {
        if (queryEmail) {
          rows = db.prepare('SELECT * FROM orders WHERE LOWER(customer_email) = ? ORDER BY created_at DESC').all(queryEmail);
        } else {
          rows = db.prepare('SELECT * FROM orders ORDER BY created_at DESC').all();
        }
      } else {
        if (!currentUser) {
          return sendJson(res, 401, { ok: false, error: 'Vui lòng đăng nhập để xem lịch sử đơn hàng.' });
        }
        rows = db.prepare('SELECT * FROM orders WHERE LOWER(customer_email) = ? ORDER BY created_at DESC').all(currentUser.email);
      }

      const orders = rows.map(r => ({
        ...r,
        customer: {
          name: r.customer_name,
          phone: r.customer_phone,
          email: r.customer_email,
          address: r.customer_address,
          note: r.customer_note
        },
        items: JSON.parse(r.items_json || '[]')
      }));
      return sendJson(res, 200, { ok: true, orders });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // --- [BẢO MẬT ADMIN] THỐNG KÊ TỔNG QUAN ---
  if (req.method === 'GET' && pathname === '/api/stats') {
    const adminUser = requireAdmin(req, res);
    if (!adminUser) return;
    try {
      const totalOrders = db.prepare('SELECT COUNT(*) as c FROM orders').get().c;
      const totalRevenue = db.prepare("SELECT COALESCE(SUM(total), 0) as s FROM orders WHERE status != 'Đã hủy'").get().s;
      const totalStock = db.prepare('SELECT COALESCE(SUM(stock), 0) as s FROM inventory').get().s;
      const lowStockCount = db.prepare('SELECT COUNT(*) as c FROM inventory WHERE stock <= 10').get().c;
      return sendJson(res, 200, {
        ok: true,
        stats: { totalOrders, totalRevenue, totalStock, lowStockCount }
      });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // API Đơn hàng: Tạo đơn hàng mới & Tự động trừ tồn kho
  if (req.method === 'POST' && pathname === '/api/orders') {
    try {
      const data = await readBody(req);
      if (!data.code) {
        return sendJson(res, 400, { ok: false, error: 'Thiếu mã đơn hàng' });
      }

      const cust = data.customer || {};
      const rawItems = Array.isArray(data.items) ? data.items : [];
      const currentUser = getAuthenticatedUser(req);
      expireOldVaultLocks();

      const vaultCodesToConvert = [];
      let recalculatedSubtotal = 0;
      let hasVaultItems = false;

      const items = [];
      for (const rawIt of rawItems) {
        const it = { ...rawIt };
        if (it.isVault || it.vaultCode) {
          hasVaultItems = true;
          if (!currentUser) {
            return sendJson(res, 401, { ok: false, error: 'Vui lòng đăng nhập tài khoản để chốt đơn với giá Két sắt 24h.' });
          }
          const vRow = it.vaultCode
            ? db.prepare('SELECT * FROM vault WHERE vault_code = ?').get(String(it.vaultCode).trim())
            : db.prepare(`
                SELECT * FROM vault
                WHERE LOWER(COALESCE(NULLIF(user_email, ''), user_contact, '')) = ? AND product_id = ? AND status = 'locked'
                ORDER BY created_at DESC LIMIT 1
              `).get(currentUser.email, it.id);

          const ownerEmail = vRow ? String(vRow.user_email || vRow.user_contact || '').trim().toLowerCase() : '';
          if (!vRow || ownerEmail !== currentUser.email || vRow.product_id !== it.id) {
            return sendJson(res, 403, { ok: false, error: `Mã Két sắt 24h cho sản phẩm "${it.name || it.id}" không hợp lệ trên tài khoản của bạn.` });
          }
          if (vRow.status !== 'locked' || Number(vRow.expires_at) <= Date.now()) {
            return sendJson(res, 400, { ok: false, error: `Ưu đãi Két sắt 24h cho "${it.name || it.id}" đã hết hiệu lực hoặc đã được sử dụng/mở khóa.` });
          }
                    it.price = Number(vRow.locked_price ?? vRow.product_price);
          it.vaultCode = vRow.vault_code;
          it.discountPercent = Number(vRow.discount_percent ?? 5);
          vaultCodesToConvert.push(vRow.vault_code);
        } else {
          // Đối chiếu giá mới nhất từ bảng inventory cho sản phẩm thường & mua kèm
          const invRow = db.prepare('SELECT price FROM inventory WHERE id = ?').get(it.id);
          if (invRow && Number(invRow.price) > 0) {
            const basePrice = Number(invRow.price);
            const variantDelta = Math.max(0, Number(it.variantDelta) || 0);
            if (it.isComboAddon && Number(it.discountPercent) > 0) {
              const disc = Math.min(80, Math.max(0, Number(it.discountPercent)));
              const bundleMult = it.hasBundleExtra5 ? 0.95 : 1;
              it.price = Math.round((basePrice * (1 - disc / 100) * bundleMult) / 1000) * 1000;
            } else {
              it.price = basePrice + variantDelta;
            }
          }
        }
        recalculatedSubtotal += (Number(it.price) || 0) * (Number(it.qty) || 1);
        items.push(it);
      }

      const subtotal = recalculatedSubtotal;
      const discount = Number(data.discount) || 0;
      const shipping = Number(data.shipping) || 0;
      const total = Math.max(0, subtotal - discount + shipping);

      const qtyByProduct = new Map();
      for (const it of items) {
        const qty = Math.max(1, Number(it.qty) || 1);
        qtyByProduct.set(it.id, (qtyByProduct.get(it.id) || 0) + qty);
      }
      for (const [prodId, needQty] of qtyByProduct.entries()) {
        const inv = db.prepare('SELECT name, stock, stock_known FROM inventory WHERE id = ?').get(prodId);
        if (inv && inv.stock_known === 1 && Number(inv.stock) < needQty) {
          return sendJson(res, 400, {
            ok: false,
            error: `Sản phẩm "${inv.name}" hiện chỉ còn ${inv.stock} sản phẩm trong kho.`
          });
        }
      }
      const stmt = db.prepare(`
        INSERT INTO orders (
          code, customer_name, customer_phone, customer_email, customer_address, customer_note,
          payment_method, payment_status, items_json, subtotal, discount, shipping, total, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const payMethod = data.payment || 'cod';
      const initPayStatus = payMethod === 'bank' ? 'Chờ xác nhận chuyển khoản' : 'Thanh toán khi nhận hàng (COD)';

      stmt.run(
        data.code,
        cust.name || '',
        cust.phone || '',
        cust.email || '',
        cust.address || '',
        cust.note || '',
        payMethod,
        initPayStatus,
        JSON.stringify(items),
        subtotal,
        discount,
        shipping,
        total,
        data.status || 'Chờ xác nhận',
        Number(data.createdAt) || Date.now()
      );

      if (vaultCodesToConvert.length) {
        const convertStmt = db.prepare(`
          UPDATE vault
          SET status = 'converted', converted_at = ?, order_code = ?
          WHERE vault_code = ? AND status = 'locked'
        `);
        const now = Date.now();
        for (const vc of new Set(vaultCodesToConvert)) {
          convertStmt.run(now, data.code, vc);
        }
      }

      const deductStmt = db.prepare(`
        UPDATE inventory
        SET stock = CASE WHEN stock_known = 1 THEN MAX(0, stock - ?) ELSE stock END,
            sold = sold + ?, updated_at = ?
        WHERE id = ?
      `);

      items.forEach(it => {
        try {
          deductStmt.run(Number(it.qty) || 1, Number(it.qty) || 1, Date.now(), it.id);
        } catch (err) { }
      });

      return sendJson(res, 201, { ok: true, code: data.code, total });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // --- API KHÁCH HÀNG TRA CỨU ĐƠN THEO MÃ / EMAIL ---
  if (req.method === 'GET' && pathname === '/api/orders/lookup') {
    try {
      const code = (urlObj.searchParams.get('code') || '').trim().toUpperCase();
      const email = (urlObj.searchParams.get('email') || '').trim().toLowerCase();
      const currentUser = getAuthenticatedUser(req);

      let rows = [];
      if (code) {
        rows = db.prepare('SELECT * FROM orders WHERE UPPER(code) = ?').all(code);
      } else if (currentUser) {
        rows = db.prepare('SELECT * FROM orders WHERE LOWER(customer_email) = ? ORDER BY created_at DESC').all(currentUser.email);
      } else if (email) {
        rows = db.prepare('SELECT * FROM orders WHERE LOWER(customer_email) = ? ORDER BY created_at DESC').all(email);
      }

      const orders = rows.map(r => ({
        ...r,
        payment_status: r.payment_status || (r.payment_method === 'bank' ? 'Chờ xác nhận chuyển khoản' : 'Thanh toán khi nhận hàng (COD)'),
        customer: {
          name: r.customer_name,
          phone: r.customer_phone,
          email: r.customer_email,
          address: r.customer_address,
          note: r.customer_note
        },
        items: JSON.parse(r.items_json || '[]')
      }));
      return sendJson(res, 200, { ok: true, orders });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // --- API KHÁCH HÀNG TỰ HỦY ĐƠN HÀNG CỦA MÌNH & HOÀN TỒN KHO ---
  if (req.method === 'POST' && pathname.endsWith('/cancel')) {
    const parts = pathname.split('/');
    const code = decodeURIComponent(parts[3] || '').trim();
    try {
      const data = await readBody(req);
      const currentUser = getAuthenticatedUser(req);
      const order = db.prepare('SELECT * FROM orders WHERE code = ?').get(code);
      if (!order) {
        return sendJson(res, 404, { ok: false, error: 'Không tìm thấy đơn hàng.' });
      }

      const reqEmail = (data.email || '').trim().toLowerCase();
      const ownerEmail = (order.customer_email || '').trim().toLowerCase();
      const isOwner = (currentUser && (currentUser.role === 'admin' || currentUser.email === ownerEmail)) || (reqEmail && reqEmail === ownerEmail);
      if (!isOwner) {
        return sendJson(res, 403, { ok: false, error: 'Bạn không có quyền hủy đơn hàng này.' });
      }

      if (['Đang giao hàng', 'Hoàn thành', 'Đã hủy'].includes(order.status)) {
        return sendJson(res, 400, { ok: false, error: `Không thể hủy đơn hàng đang ở trạng thái "${order.status}".` });
      }

      const reason = (data.reason || 'Khách hàng chủ động hủy đơn').trim();
      const newNote = order.customer_note ? `${order.customer_note} | Lý do hủy: ${reason}` : `Lý do hủy: ${reason}`;
      db.prepare("UPDATE orders SET status = 'Đã hủy', customer_note = ? WHERE code = ?").run(newNote, code);

      const items = JSON.parse(order.items_json || '[]');
      const restoreStmt = db.prepare(`
        UPDATE inventory
        SET stock = CASE WHEN stock_known = 1 THEN stock + ? ELSE stock END,
            sold = MAX(0, sold - ?), updated_at = ?
        WHERE id = ?
      `);
      items.forEach(it => {
        try { restoreStmt.run(Number(it.qty) || 1, Number(it.qty) || 1, Date.now(), it.id); } catch (err) { }
      });

      console.log(`[Order Cancel] Đơn ${code} đã được hủy bởi khách (${ownerEmail}).`);
      return sendJson(res, 200, { ok: true, code, status: 'Đã hủy' });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // --- [BẢO MẬT ADMIN] XÁC NHẬN TRẠNG THÁI CHUYỂN KHOẢN ---
  if ((req.method === 'PATCH' || req.method === 'POST') && pathname.endsWith('/payment-status')) {
    const adminUser = requireAdmin(req, res);
    if (!adminUser) return;

    const parts = pathname.split('/');
    const code = decodeURIComponent(parts[3] || '');
    try {
      const data = await readBody(req);
      const payStatus = data.payment_status || 'Chờ xác nhận chuyển khoản';
      db.prepare('UPDATE orders SET payment_status = ? WHERE code = ?').run(payStatus, code);
      if (payStatus === 'Đã chuyển khoản thành công') {
        db.prepare("UPDATE orders SET status = 'Đã duyệt' WHERE code = ? AND status = 'Chờ xác nhận'").run(code);
      }
      console.log(`[Admin ${adminUser.email}] Xác nhận thanh toán đơn ${code} -> ${payStatus}`);
      return sendJson(res, 200, { ok: true, code, payment_status: payStatus });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // [BẢO MẬT ADMIN] Cập nhật trạng thái đơn hàng
  if ((req.method === 'PATCH' || req.method === 'POST') && pathname.includes('/status')) {
    const adminUser = requireAdmin(req, res);
    if (!adminUser) return;

    const parts = pathname.split('/');
    const code = decodeURIComponent(parts[3] || '');
    try {
      const data = await readBody(req);
      const stmt = db.prepare('UPDATE orders SET status = ? WHERE code = ?');
      stmt.run(data.status || 'Đang xử lý', code);
      console.log(`[Admin ${adminUser.email}] Đổi trạng thái đơn ${code} -> ${data.status}`);
      return sendJson(res, 200, { ok: true, code, status: data.status });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // [BẢO MẬT ADMIN] Xóa đơn hàng
  if (req.method === 'DELETE' && pathname.startsWith('/api/orders/')) {
    const adminUser = requireAdmin(req, res);
    if (!adminUser) return;

    const code = decodeURIComponent(pathname.replace('/api/orders/', ''));
    try {
      db.prepare('DELETE FROM orders WHERE code = ?').run(code);
      console.log(`[Admin ${adminUser.email}] Đã xóa đơn hàng ${code}`);
      return sendJson(res, 200, { ok: true, code });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // --- API CẤU HÌNH CHƯƠNG TRÌNH KÉT SẮT 24H (SAFEBOX) ---
  if (req.method === 'GET' && pathname === '/api/safebox/config') {
    try {
      return sendJson(res, 200, { ok: true, config: getSafeBoxConfig() });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'PATCH' && pathname === '/api/admin/safebox/config') {
    const adminUser = requireAdmin(req, res);
    if (!adminUser) return;
    try {
      expireOldVaultLocks();
      const data = await readBody(req);
      const current = getSafeBoxConfig();
      const discountPercent = data.discountPercent !== undefined
        ? Math.min(50, Math.max(0, Number(data.discountPercent)))
        : current.discountPercent;
      const durationHours = data.durationHours !== undefined
        ? Math.min(168, Math.max(1, Math.round(Number(data.durationHours))))
        : current.durationHours;
      const monthlyLimit = data.monthlyLimit !== undefined
        ? Math.min(12, Math.max(1, Math.round(Number(data.monthlyLimit))))
        : current.monthlyLimit;
      const exceptionClauseEnabled = data.exceptionClauseEnabled !== undefined
        ? (data.exceptionClauseEnabled ? 1 : 0)
        : (current.exceptionClauseEnabled ? 1 : 0);
      const exceptionClauseText = data.exceptionClauseText !== undefined
        ? String(data.exceptionClauseText || '').trim()
        : current.exceptionClauseText;
      const now = Date.now();
      const nextVersion = current.programVersion + 1;

      db.prepare(`
        UPDATE safebox_config
        SET discount_percent = ?, duration_hours = ?, monthly_limit = ?,
            exception_clause_enabled = ?, exception_clause_text = ?,
            program_version = ?, updated_at = ?, updated_by = ?
        WHERE id = 1
      `).run(
        discountPercent,
        durationHours,
        monthlyLimit,
        exceptionClauseEnabled,
        exceptionClauseText,
        nextVersion,
        now,
        adminUser.email
      );

      // Quy tắc 3: Bảo lưu ưu đãi đã khóa; chỉ cập nhật các két có điều khoản ngoại lệ được công bố trước khi khách khóa (nếu Admin chọn áp dụng)
      let affectedExceptionLocks = 0;
      if (data.applyPreannouncedException === true) {
        const eligibleRows = db.prepare(`
          SELECT * FROM vault
          WHERE status = 'locked' AND expires_at > ? AND has_preannounced_exception = 1
        `).all(now);
        const updStmt = db.prepare(`
          UPDATE vault
          SET discount_percent = ?, locked_price = ?, product_price = ?,
              discount_preserved = 0, exception_applied_at = ?
          WHERE id = ?
        `);
        for (const r of eligibleRows) {
          const orig = Number(r.original_price ?? r.product_price ?? 0);
          const newLocked = computeVaultLockedPrice(orig, discountPercent);
          updStmt.run(discountPercent, newLocked, newLocked, now, r.id);
          affectedExceptionLocks++;
        }
      }

      console.log(`[Admin ${adminUser.email}] Cập nhật SafeBox: -${discountPercent}%, ${durationHours}h, ${monthlyLimit} lượt/tháng (v${nextVersion}, ngoại lệ áp dụng: ${affectedExceptionLocks})`);
      return sendJson(res, 200, {
        ok: true,
        config: getSafeBoxConfig(),
        affectedExceptionLocks
      });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // --- API KÉT SẮT 24H ---
  if (req.method === 'GET' && pathname === '/api/vault') {
    try {
      expireOldVaultLocks();
      const scope = urlObj.searchParams.get('scope');
      if (scope === 'all') {
        const adminUser = requireAdmin(req, res);
        if (!adminUser) return;
        const rows = db.prepare('SELECT * FROM vault ORDER BY created_at DESC').all().map(formatVaultRow);
        return sendJson(res, 200, { ok: true, items: rows, config: getSafeBoxConfig() });
      }
      const user = getAuthenticatedUser(req);
      if (!user) {
        return sendJson(res, 401, { ok: false, error: 'Vui lòng đăng nhập tài khoản để xem Két sắt 24h.' });
      }
      const state = getUserSafeBoxState(user.email);
      return sendJson(res, 200, { ok: true, ...state });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/vault') {
    const user = getAuthenticatedUser(req);
    if (!user) {
      return sendJson(res, 401, { ok: false, error: 'Vui lòng đăng nhập tài khoản để sử dụng Két sắt 24h.' });
    }
    try {
      expireOldVaultLocks();
      const data = await readBody(req);
      const productId = String(data.productId || '').trim();
      if (!productId) {
        return sendJson(res, 400, { ok: false, error: 'Thiếu mã sản phẩm cần khóa.' });
      }

      const now = Date.now();
      const config = getSafeBoxConfig();
      const monthKey = getMonthKey(now);

      // Quy tắc 2: Không tạo lại ưu đãi bằng cách mở rồi khóa lại; một sản phẩm đã hưởng/kích hoạt ưu đãi không thể nhận lại
      const existingProd = db.prepare(`
        SELECT * FROM vault
        WHERE LOWER(COALESCE(NULLIF(user_email, ''), user_contact, '')) = ? AND product_id = ?
        ORDER BY created_at DESC LIMIT 1
      `).get(user.email, productId);

      if (existingProd) {
        if (existingProd.status === 'locked' && Number(existingProd.expires_at) > now) {
          return sendJson(res, 409, {
            ok: false,
            code: 'ALREADY_LOCKED',
            error: 'Sản phẩm này hiện đang được khóa trong Két sắt 24h của bạn.',
            item: formatVaultRow(existingProd)
          });
        }
        if (existingProd.status === 'unlocked') {
          return sendJson(res, 409, {
            ok: false,
            code: 'CANNOT_RELOCK_AFTER_UNLOCK',
            error: 'Không thể tạo lại ưu đãi bằng cách mở rồi khóa lại! Sản phẩm này đã được kích hoạt Két sắt 24h trước đó.'
          });
        }
        if (existingProd.status === 'converted') {
          return sendJson(res, 409, {
            ok: false,
            code: 'PRODUCT_ALREADY_USED_SAFEBOX',
            error: 'Sản phẩm này đã được hưởng ưu đãi Két sắt 24h trước đó, không thể đưa vào két để nhận lại ưu đãi lần nữa.'
          });
        }
        return sendJson(res, 409, {
          ok: false,
          code: 'PRODUCT_ALREADY_EXPIRED_SAFEBOX',
          error: 'Sản phẩm này đã từng nhận ưu đãi Két sắt 24h trên tài khoản của bạn, không thể đưa vào két lần nữa.'
        });
      }

      // Quy tắc 1: Mỗi tài khoản chỉ được nhận ưu đãi SafeBox tối đa 2 lần/tháng
      const monthCount = db.prepare(`
        SELECT COUNT(*) as c FROM vault
        WHERE LOWER(COALESCE(NULLIF(user_email, ''), user_contact, '')) = ? AND month_key = ?
      `).get(user.email, monthKey).c;

      if (monthCount >= config.monthlyLimit) {
        return sendJson(res, 403, {
          ok: false,
          code: 'MONTHLY_LIMIT_REACHED',
          error: `Bạn đã sử dụng hết ${monthCount}/${config.monthlyLimit} lượt ưu đãi Két sắt 24h trong tháng ${monthKey}. Mỗi tài khoản chỉ được nhận ưu đãi tối đa ${config.monthlyLimit} lần/tháng.`
        });
      }

      // Quy tắc 3: Ghi nhận và bảo lưu mức ưu đãi + giá tại thời điểm khóa thành công
      const invRow = db.prepare('SELECT * FROM inventory WHERE id = ?').get(productId);
      const basePrice = invRow ? Number(invRow.price) : (Number(data.originalPrice || data.productPrice) || 0);
      const variantDelta = Math.max(0, Number(data.variantDelta) || 0);
      const originalPrice = basePrice > 0 ? basePrice + variantDelta : (Number(data.originalPrice || data.productPrice) || 0);
      const discountPercent = config.discountPercent;
      const lockedPrice = computeVaultLockedPrice(originalPrice, discountPercent);
      const expiresAt = now + config.durationHours * 3600 * 1000;
      const vaultCode = 'V' + crypto.randomInt(100000, 999999);
      const variantText = String(data.variant || 'Tiêu chuẩn').trim();
      const productName = (invRow && invRow.name) || String(data.productName || productId);
      const hasPreannouncedException = config.exceptionClauseEnabled ? 1 : 0;
      const exceptionClauseSnapshot = config.exceptionClauseEnabled ? config.exceptionClauseText : '';

      db.prepare(`
        INSERT INTO vault (
          vault_code, user_contact, user_email, product_id, product_name, variant_text,
          product_price, original_price, locked_price, discount_percent,
          locked_at, expires_at, month_key, status,
          program_version, has_preannounced_exception, exception_clause_snapshot,
          discount_preserved, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'locked', ?, ?, ?, 1, ?)
      `).run(
        vaultCode,
        user.email,
        user.email,
        productId,
        productName,
        variantText,
        lockedPrice,
        originalPrice,
        lockedPrice,
        discountPercent,
        now,
        expiresAt,
        monthKey,
        config.programVersion,
        hasPreannouncedException,
        exceptionClauseSnapshot,
        now
      );

      const state = getUserSafeBoxState(user.email);
      const inserted = state.items.find(i => i.vaultCode === vaultCode);
      return sendJson(res, 201, { ok: true, vaultCode, item: inserted, ...state });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && (pathname === '/api/vault/unlock' || (pathname.startsWith('/api/vault/') && pathname.endsWith('/unlock')))) {
    const user = getAuthenticatedUser(req);
    if (!user) {
      return sendJson(res, 401, { ok: false, error: 'Vui lòng đăng nhập tài khoản.' });
    }
    try {
      expireOldVaultLocks();
      const data = await readBody(req);
      const pathCode = pathname !== '/api/vault/unlock' ? decodeURIComponent(pathname.split('/')[3] || '') : '';
      const vaultCode = String(pathCode || data.vaultCode || '').trim();
      const productId = String(data.productId || '').trim();

      let row = null;
      if (vaultCode) {
        row = db.prepare(`
          SELECT * FROM vault
          WHERE vault_code = ? AND LOWER(COALESCE(NULLIF(user_email, ''), user_contact, '')) = ? AND status = 'locked'
        `).get(vaultCode, user.email);
      } else if (productId) {
        row = db.prepare(`
          SELECT * FROM vault
          WHERE product_id = ? AND LOWER(COALESCE(NULLIF(user_email, ''), user_contact, '')) = ? AND status = 'locked'
          ORDER BY created_at DESC LIMIT 1
        `).get(productId, user.email);
      }

      if (!row) {
        return sendJson(res, 404, { ok: false, error: 'Không tìm thấy sản phẩm đang khóa trong Két sắt 24h của bạn.' });
      }

      db.prepare("UPDATE vault SET status = 'unlocked', unlocked_at = ? WHERE id = ?").run(Date.now(), row.id);
      const state = getUserSafeBoxState(user.email);
      return sendJson(res, 200, { ok: true, unlockedVaultCode: row.vault_code, productId: row.product_id, ...state });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && pathname.startsWith('/api/vault/') && pathname.endsWith('/claim')) {
    const user = getAuthenticatedUser(req);
    if (!user) {
      return sendJson(res, 401, { ok: false, error: 'Vui lòng đăng nhập tài khoản.' });
    }
    const parts = pathname.split('/');
    const code = decodeURIComponent(parts[3] || '');
    try {
      expireOldVaultLocks();
      const row = db.prepare(`
        SELECT * FROM vault
        WHERE vault_code = ? AND LOWER(COALESCE(NULLIF(user_email, ''), user_contact, '')) = ?
      `).get(code, user.email);
      if (!row) {
        return sendJson(res, 404, { ok: false, error: 'Không tìm thấy mã két sắt hợp lệ.' });
      }
      if (row.status !== 'locked' || Number(row.expires_at) <= Date.now()) {
        return sendJson(res, 400, { ok: false, error: 'Ưu đãi Két sắt 24h này đã hết hạn hoặc không còn hiệu lực.' });
      }
      db.prepare("UPDATE vault SET status = 'converted', converted_at = ? WHERE id = ?").run(Date.now(), row.id);
      return sendJson(res, 200, { ok: true, vaultCode: code, status: 'converted', ...getUserSafeBoxState(user.email) });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // --- API GỢI Ý COMBO & MUA KÈM THÔNG MINH (CROSS-SELL & UP-SELL) ---
  if (req.method === 'GET' && pathname.startsWith('/api/recommendations/')) {
    const productId = decodeURIComponent(pathname.replace('/api/recommendations/', '')).trim();
    try {
      const mainProd = db.prepare('SELECT * FROM inventory WHERE id = ?').get(productId);
      if (!mainProd) {
        return sendJson(res, 404, { ok: false, error: 'Không tìm thấy sản phẩm chính' });
      }

      const allInv = db.prepare('SELECT * FROM inventory').all();
      const invMap = new Map(allInv.map(i => [i.id, i]));
      const recommendations = [];
      const seenIds = new Set([productId]);

      // Tầng 1: Quan hệ ghim thủ công từ Admin (product_relations)
      const pinnedRows = db.prepare(`
        SELECT * FROM product_relations
        WHERE main_product_id = ?
        ORDER BY priority ASC, id ASC
      `).all(productId);

      for (const rel of pinnedRows) {
        const addon = invMap.get(rel.addon_product_id);
        if (!addon || seenIds.has(addon.id) || Number(addon.stock) <= 0) continue;
        seenIds.add(addon.id);

        const origPrice = Number(addon.price) || 0;
        const discPct = Number(rel.discount_percent) || 0;
        const dealPrice = rel.fixed_deal_price != null
          ? Number(rel.fixed_deal_price)
          : Math.round(origPrice * (1 - discPct / 100) / 1000) * 1000;

        recommendations.push({
          id: addon.id,
          name: addon.name,
          cat: addon.cat,
          originalPrice: origPrice,
          dealPrice,
          discountPercent: origPrice > 0 ? Math.round((1 - dealPrice / origPrice) * 100) : 0,
          relationType: rel.relation_type,
          badge: rel.badge_text || `Giảm ${discPct}%`,
          source: 'pinned',
          stock: addon.stock
        });
      }

      // Tầng 2: Khai phá giỏ hàng đồng xuất hiện (Market Basket / Co-occurrence) từ đơn hàng thành công
      if (recommendations.length < 4 && ['dien-thoai', 'laptop', 'tablet'].includes(mainProd.cat)) {
        const recentOrders = db.prepare("SELECT items_json FROM orders WHERE status != 'Đã hủy' ORDER BY created_at DESC LIMIT 200").all();
        const coCount = new Map();

        for (const ord of recentOrders) {
          const items = JSON.parse(ord.items_json || '[]');
          const hasMain = items.some(it => it.id === productId);
          if (!hasMain) continue;
          for (const it of items) {
            if (it.id && it.id !== productId) {
              coCount.set(it.id, (coCount.get(it.id) || 0) + (Number(it.qty) || 1));
            }
          }
        }

        const sortedCo = [...coCount.entries()].sort((a, b) => b[1] - a[1]);
        for (const [addonId, freq] of sortedCo) {
          if (recommendations.length >= 4) break;
          if (seenIds.has(addonId)) continue;
          const addon = invMap.get(addonId);
          if (!addon || !isStrictCompatible(mainProd, addon)) continue;
          seenIds.add(addon.id);

          const origPrice = Number(addon.price) || 0;
          const dealPrice = Math.round(origPrice * 0.88 / 1000) * 1000; // Ưu đãi 12% combo
          recommendations.push({
            id: addon.id,
            name: addon.name,
            cat: addon.cat,
            originalPrice: origPrice,
            dealPrice,
            discountPercent: 12,
            relationType: 'co_occurrence',
            badge: freq >= 2 ? `Khách hay mua cùng (${freq}+)` : 'Mua kèm -12%',
            source: 'basket',
            stock: addon.stock
          });
        }
      }

      // Tầng 3: Bổ sung theo luật tương thích thông minh (Rule-based Compatibility) nếu chưa đủ 3-4 món
      if (recommendations.length < 4 && ['dien-thoai', 'laptop', 'tablet'].includes(mainProd.cat)) {
        const mBrand = inferBrand(mainProd);
        const candidates = allInv
          .filter(item => !seenIds.has(item.id) && (['phu-kien', 'tai-nghe'].includes(item.cat) || item.id.startsWith('srv-')))
          .filter(item => isStrictCompatible(mainProd, item))
          .sort((a, b) => {
            const aMatch = inferBrand(a) === mBrand ? 1 : 0;
            const bMatch = inferBrand(b) === mBrand ? 1 : 0;
            if (bMatch !== aMatch) return bMatch - aMatch;
            return (Number(b.sold) || 0) - (Number(a.sold) || 0);
          });

        for (const addon of candidates) {
          if (recommendations.length >= 4) break;
          seenIds.add(addon.id);
          const origPrice = Number(addon.price) || 0;
          const discPct = addon.id.startsWith('srv-') ? 20 : 12;
          const dealPrice = Math.round(origPrice * (1 - discPct / 100) / 1000) * 1000;

          recommendations.push({
            id: addon.id,
            name: addon.name,
            cat: addon.cat,
            originalPrice: origPrice,
            dealPrice,
            discountPercent: discPct,
            relationType: addon.id.startsWith('srv-') ? 'digital' : 'compatible',
            badge: addon.id.startsWith('srv-') ? 'Bảo vệ toàn diện -20%' : 'Chuẩn tương thích -12%',
            source: 'rule',
            stock: addon.stock
          });
        }
      }

      // Lựa chọn 1 bản nâng cấp cấu hình (Up-sell Tier) nếu cùng dòng máy
      let upsellProduct = null;
      const basePrefix = productId.replace(/-(128|256|512|1tb|16|32|64)$/i, '');
      if (basePrefix !== productId) {
        const higherTier = allInv
          .filter(i => i.id.startsWith(basePrefix + '-') && i.id !== productId && Number(i.price) > Number(mainProd.price) && Number(i.stock) > 0)
          .sort((a, b) => Number(a.price) - Number(b.price))[0];
        if (higherTier) {
          upsellProduct = {
            id: higherTier.id,
            name: higherTier.name,
            price: Number(higherTier.price),
            diff: Number(higherTier.price) - Number(mainProd.price)
          };
        }
      }

      return sendJson(res, 200, {
        ok: true,
        mainProduct: { id: mainProd.id, name: mainProd.name, price: Number(mainProd.price), cat: mainProd.cat },
        recommendations,
        upsellProduct
      });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // --- [ADMIN] API QUẢN LÝ CẤU HÌNH COMBO / MUA KÈM ---
  if (req.method === 'GET' && pathname === '/api/admin/relations') {
    const adminUser = requireAdmin(req, res);
    if (!adminUser) return;
    try {
      const rows = db.prepare('SELECT * FROM product_relations ORDER BY main_product_id ASC, priority ASC, id DESC').all();
      return sendJson(res, 200, { ok: true, relations: rows });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/admin/relations') {
    const adminUser = requireAdmin(req, res);
    if (!adminUser) return;
    try {
      const data = await readBody(req);
      const mainId = (data.main_product_id || '').trim();
      const addonId = (data.addon_product_id || '').trim();
      if (!mainId || !addonId || mainId === addonId) {
        return sendJson(res, 400, { ok: false, error: 'Vui lòng chọn sản phẩm chính và phụ kiện hợp lệ.' });
      }
      const disc = Math.min(80, Math.max(0, Number(data.discount_percent) || 15));
      const relType = data.relation_type || 'enhancement';
      const badge = (data.badge_text || `Ưu đãi mua kèm -${disc}%`).trim();
      const priority = Number(data.priority) || 1;

      db.prepare(`
        INSERT OR REPLACE INTO product_relations
        (main_product_id, addon_product_id, relation_type, discount_percent, priority, badge_text, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(mainId, addonId, relType, disc, priority, badge, Date.now());

      console.log(`[Admin ${adminUser.email}] Ghim combo: ${mainId} + ${addonId} (-${disc}%)`);
      return sendJson(res, 201, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/admin/relations/')) {
    const adminUser = requireAdmin(req, res);
    if (!adminUser) return;
    const id = Number(pathname.replace('/api/admin/relations/', ''));
    try {
      db.prepare('DELETE FROM product_relations WHERE id = ?').run(id);
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // --- PHỤC VỤ FILE TĨNH (FRONTEND HTML/JS/CSS) ---
  let filePath = pathname === '/' ? '/index.html' : pathname;
  filePath = path.join(__dirname, decodeURIComponent(filePath));

  if (!filePath.startsWith(__dirname)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 - Không tìm thấy trang');
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType });
    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(PORT, () => {
  console.log('====================================================');
  console.log(`🚀 USBAK TECHSTORE BACKEND ĐANG CHẠY TẠI: http://localhost:${PORT}`);
  console.log(`📂 Cơ sở dữ liệu SQLite: ${DB_PATH}`);
  console.log(`🔐 Admin mặc định: ${DEFAULT_ADMIN_EMAIL} / ${DEFAULT_ADMIN_PASS}`);
  console.log('====================================================');
});
