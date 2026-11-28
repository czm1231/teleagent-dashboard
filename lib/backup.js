// 配置导出 / 导入：字段归一化、增量合并、导入前快照
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_ACCOUNTS = 200;
const KEEP_SNAPSHOTS = 20;
const SNAPSHOT_RE = /^pre-import-[0-9A-Za-z-]+\.json$/;

const FEATURE_DEFAULTS = {
  keepAlive: true, autoSign: true, aiChat: false, cloudHang: false, autoRedeem: false, autoBoot: true,
};
const STATS_DEFAULTS = {
  lastSignTime: '', lastAiChatTime: '', lastHangTime: '', hangMinutesToday: 0,
  points: 0, keepAliveStatus: 'offline', lastError: '', todaySuccessCount: 0,
  lastSuccessDate: '', lastSignDate: '',
};

function newId() {
  return 'ta_' + crypto.randomBytes(4).toString('hex');
}

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

// 导入的账号可能来自旧版本或其他分支，字段缺失会让运行时直接崩，这里统一补齐
function normalizeAccount(raw, idx) {
  const a = raw && typeof raw === 'object' ? raw : {};
  const user = String(a.user || a.account || '').trim();
  if (!user) throw new Error(`第 ${idx + 1} 个账号缺少账号名（user 字段）`);
  return {
    id: /^ta_[0-9a-f]{6,}$/i.test(String(a.id || '')) ? String(a.id) : newId(),
    platform: a.platform || 'teleagent',
    ownerId: a.ownerId || 'u_admin',
    name: String(a.name || `TeleAgent-${user.slice(-4)}`).slice(0, 40),
    user,
    password: typeof a.password === 'string' ? a.password : '',
    jwt: typeof a.jwt === 'string' && a.jwt ? a.jwt : null,
    jwtExpiresAt: num(a.jwtExpiresAt, 0),
    instanceId: a.instanceId || null,
    instanceName: a.instanceName || '',
    instanceStatus: a.instanceStatus == null ? null : a.instanceStatus,
    keepaliveInterval: Math.max(60, num(a.keepaliveInterval, 300)),
    displayConfig: { width: 2560, height: 1440, scale: 150, ...(a.displayConfig || {}) },
    enabled: a.enabled !== false,
    bound: !!a.bound,
    sessionExpired: !!a.sessionExpired,
    features: { ...FEATURE_DEFAULTS, ...(a.features || {}) },
    stats: { ...STATS_DEFAULTS, ...(a.stats || {}) },
    restartPlan: { enabled: false, mode: 'daily', time: '04:30', weekday: 0, ...(a.restartPlan || {}) },
    createdAt: num(a.createdAt, Date.now()),
  };
}

// plain=true 时保留明文凭据（换设备还原用），默认用本机主密钥加密
function buildExport(store, opts = {}) {
  const plain = opts.plain === true;
  const clone = JSON.parse(JSON.stringify(store.cfg));
  delete clone.users; // 管理员口令散列不在备份里流转
  for (const a of clone.accounts) {
    if (plain) continue;
    if (a.password) a.password = store.encrypt(a.password);
    if (a.jwt) a.jwt = store.encrypt(a.jwt);
  }
  return {
    meta: {
      app: 'teleagent-dashboard',
      schema: 2,
      exportedAt: new Date().toISOString(),
      accounts: clone.accounts.length,
      credential: plain ? 'plaintext' : 'encrypted',
      usersOmitted: true,
      note: plain
        ? '凭据为明文，可在任意设备导入还原，请勿外传或上传公开仓库'
        : '凭据已用本机主密钥加密，只能在同一 data 目录（.master.key 未变）的实例上还原；换设备请勾选明文导出',
    },
    version: clone.version,
    settings: clone.settings,
    accounts: clone.accounts,
  };
}

function snapshot(store) {
  const dir = path.join(store.dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const file = path.join(dir, `pre-import-${ts}.json`);
  fs.copyFileSync(store.cfgPath, file);
  try { fs.chmodSync(file, 0o600); } catch { /* 忽略 */ } // 快照里有加密凭据与通知 token，只留属主可读
  const files = fs.readdirSync(dir).filter((f) => SNAPSHOT_RE.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - KEEP_SNAPSHOTS))) {
    try { fs.unlinkSync(path.join(dir, f)); } catch { /* 忽略 */ }
  }
  return file;
}

function listSnapshots(store) {
  const dir = path.join(store.dataDir, 'backups');
  try {
    return fs.readdirSync(dir)
      .filter((f) => SNAPSHOT_RE.test(f))
      .map((f) => {
        const st = fs.statSync(path.join(dir, f));
        return { name: f, size: st.size, mtime: st.mtime.toISOString() };
      })
      .sort((a, b) => (a.name < b.name ? 1 : -1));
  } catch { return []; }
}

function importConfig(store, manager, body) {
  if (!body || !Array.isArray(body.accounts)) throw new Error('配置格式不正确：缺少 accounts 数组');
  if (body.accounts.length > MAX_ACCOUNTS) throw new Error(`账号数量超过上限 ${MAX_ACCOUNTS} 个`);
  const mode = body.mode === 'merge' ? 'merge' : 'overwrite';

  const seen = new Set();
  let undecryptable = 0;
  const incoming = body.accounts.map((raw, i) => {
    const dec = { ...(raw && typeof raw === 'object' ? raw : {}) };
    if (typeof dec.password === 'string' && dec.password.startsWith('ENC:')) {
      const p = store.decrypt(dec.password);
      if (!p) undecryptable++;
      dec.password = p || '';
    }
    if (typeof dec.jwt === 'string' && dec.jwt.startsWith('ENC:')) {
      dec.jwt = store.decrypt(dec.jwt) || null;
    }
    const acc = normalizeAccount(dec, i);
    const key = acc.user;
    if (seen.has(key)) throw new Error(`文件里账号 ${key} 重复出现`);
    seen.add(key);
    return acc;
  });

  const before = store.cfg.accounts.slice();
  let added = 0;
  let updated = 0;
  let removed = 0;

  if (mode === 'merge') {
    const byUser = new Map(before.map((a) => [String(a.user || '').trim(), a]));
    for (const inc of incoming) {
      const cur = byUser.get(inc.user);
      if (!cur) { before.push(inc); added++; continue; }
      Object.assign(cur, inc, {
        id: cur.id, // 保留本地 id：data/accounts/<id> 目录与前端引用都按它索引
        createdAt: cur.createdAt || inc.createdAt,
        stats: cur.stats || {}, // 运行统计以本地为准，避免文件里的默认值把在线状态/已领取标记冲掉
        instanceId: inc.instanceId || cur.instanceId || null,
      });
      updated++;
    }
    store.cfg.accounts = before;
  } else {
    removed = before.filter((a) => !seen.has(String(a.user || '').trim())).length;
    added = incoming.length;
    store.cfg.accounts = incoming;
  }

  if (body.settings && typeof body.settings === 'object') {
    store.cfg.settings = { ...store.cfg.settings, ...body.settings };
  }

  const snap = snapshot(store);
  store.save();
  const reload = manager ? manager.reload() : { started: 0, pendingLogin: 0 };
  return {
    mode,
    accounts: store.cfg.accounts.length,
    added,
    updated,
    removed,
    undecryptable,
    snapshot: snap,
    reload,
  };
}

module.exports = { buildExport, importConfig, normalizeAccount, listSnapshots, MAX_ACCOUNTS, SNAPSHOT_RE };
