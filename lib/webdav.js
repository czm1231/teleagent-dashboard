// 极简 WebDAV 客户端：只需要建目录 / 上传 / 列目录 / 删除，支持 Basic 与 Digest 认证
'use strict';

const crypto = require('crypto');

const TIMEOUT_MS = 20000;

function md5(s) {
  return crypto.createHash('md5').update(s, 'utf8').digest('hex');
}

function basicAuthHeader(user, pass) {
  return 'Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
}

function parseDigestChallenge(header) {
  const out = {};
  const body = String(header || '').replace(/^Digest\s+/i, '');
  const re = /([a-zA-Z0-9_-]+)=("([^"]*)"|[^,]*)/g;
  let m;
  while ((m = re.exec(body))) {
    out[m[1].toLowerCase()] = m[3] !== undefined ? m[3] : String(m[2] || '').trim();
  }
  return out;
}

function digestAuthHeader(method, url, user, pass, challenge) {
  const u = new URL(url);
  const uri = `${u.pathname}${u.search || ''}`;
  const c = parseDigestChallenge(challenge);
  const qop = (c.qop || '').split(',')[0].trim() || 'auth';
  const nc = '00000001';
  const cnonce = crypto.randomBytes(8).toString('hex');
  const ha1 = md5(`${user}:${c.realm || ''}:${pass}`);
  const ha2 = md5(`${method}:${uri}`);
  const response = md5(`${ha1}:${c.nonce || ''}:${nc}:${cnonce}:${qop}:${ha2}`);
  const parts = [
    `username="${user}"`,
    `realm="${c.realm || ''}"`,
    `nonce="${c.nonce || ''}"`,
    `uri="${uri}"`,
    `response="${response}"`,
    `qop=${qop}`,
    `nc=${nc}`,
    `cnonce="${cnonce}"`,
  ];
  if (c.algorithm) parts.push(`algorithm=${c.algorithm}`);
  if (c.opaque) parts.push(`opaque="${c.opaque}"`);
  return 'Digest ' + parts.join(', ');
}

// 先试 Basic；服务端回 401 Digest 时按挑战重算一次
async function send(method, url, opts = {}) {
  const { user = '', pass = '', headers = {}, body } = opts;
  const doFetch = (authorization) => fetch(url, {
    method,
    headers: { ...headers, ...(authorization ? { Authorization: authorization } : {}) },
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(opts.timeout || TIMEOUT_MS),
  });

  let res = await doFetch(user ? basicAuthHeader(user, pass) : '');
  if (res.status !== 401) return res;
  const challenge = res.headers.get('www-authenticate') || '';
  if (!/^digest/i.test(challenge) || !user) return res;
  res = await doFetch(digestAuthHeader(method, url, user, pass, challenge));
  return res;
}

function joinUrl(baseUrl, dir) {
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  const d = String(dir || '').trim();
  if (!d) return base;
  if (/^https?:\/\//i.test(d)) return d.replace(/\/+$/, '');
  const segs = d.split('/').filter(Boolean).map(encodeURIComponent);
  return `${base}/${segs.join('/')}`;
}

async function ensureDir(baseUrl, dir, auth) {
  const full = joinUrl(baseUrl, dir);
  if (/^https?:\/\//i.test(String(dir || '').trim())) return full;
  const base = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (full === base) return base;
  const segs = String(dir || '').split('/').filter(Boolean).map(encodeURIComponent);
  let cur = base;
  for (const seg of segs) {
    cur += `/${seg}`;
    const res = await send('MKCOL', cur, auth);
    // 201 创建成功；405/301 表示已存在
    if (![200, 201, 204, 301, 405].includes(res.status)) {
      const text = await res.text().catch(() => '');
      throw new Error(`创建目录 ${seg} 失败：HTTP ${res.status} ${text.slice(0, 150)}`.trim());
    }
  }
  return full;
}

async function upload(dirUrl, fileName, content, auth) {
  const url = `${String(dirUrl).replace(/\/+$/, '')}/${encodeURIComponent(fileName)}`;
  const res = await send('PUT', url, {
    ...auth,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: content,
  });
  if (![200, 201, 204].includes(res.status)) {
    const text = await res.text().catch(() => '');
    throw new Error(`上传失败：HTTP ${res.status} ${text.slice(0, 150)}`.trim());
  }
  return url;
}

function hrefsOf(xml) {
  const out = [];
  const re = /<(?:[a-z0-9]+:)?href>([^<]*)<\/(?:[a-z0-9]+:)?href>/gi;
  let m;
  while ((m = re.exec(String(xml || '')))) {
    try { out.push(decodeURIComponent(m[1].trim())); } catch { out.push(m[1].trim()); }
  }
  return out;
}

async function listDir(dirUrl, auth) {
  const res = await send('PROPFIND', String(dirUrl).replace(/\/+$/, '') + '/', {
    ...auth,
    headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' },
    body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
  });
  if (![200, 207].includes(res.status)) {
    const text = await res.text().catch(() => '');
    throw new Error(`读取目录失败：HTTP ${res.status} ${text.slice(0, 150)}`.trim());
  }
  const xml = await res.text();
  return hrefsOf(xml).map((h) => h.replace(/\/+$/, '').split('/').pop()).filter(Boolean);
}

async function remove(dirUrl, fileName, auth) {
  const url = `${String(dirUrl).replace(/\/+$/, '')}/${encodeURIComponent(fileName)}`;
  const res = await send('DELETE', url, auth);
  if (![200, 204, 404].includes(res.status)) {
    throw new Error(`删除 ${fileName} 失败：HTTP ${res.status}`);
  }
}

// 连通性自检：能 PROPFIND 到基准地址即可
async function test(baseUrl, dir, auth) {
  if (!/^https?:\/\//i.test(String(baseUrl || '').trim())) throw new Error('WebDAV 地址必须以 http:// 或 https:// 开头');
  const res = await send('PROPFIND', String(baseUrl).trim().replace(/\/+$/, '') + '/', {
    ...auth,
    headers: { Depth: '0' },
  });
  if (res.status === 401) throw new Error('认证失败（用户名或密码不正确）');
  if (![200, 207].includes(res.status)) throw new Error(`连接失败：HTTP ${res.status}`);
  const dirUrl = await ensureDir(baseUrl, dir, auth);
  return { ok: true, dirUrl };
}

module.exports = { test, ensureDir, upload, listDir, remove, joinUrl, parseDigestChallenge, digestAuthHeader };
