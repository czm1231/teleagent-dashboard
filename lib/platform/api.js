// 平台 API 模块（只读）：userCenter / points detail / dayTask
'use strict';

const https = require('https');
const { URL } = require('url');

class Api {
  constructor(auth, config, log) {
    this.auth = auth;
    this.config = config;
    this.log = log;
    this.jwt = null;
    this.snap = { balance: null, plan: null, updated_at: null, error: null };
    this._t = null;
  }

  bindToken(jwt) { this.jwt = jwt; }

  pointsSnapshot() { return { ...this.snap }; }

  _req(pathname, opts = 12000) {
    let method = 'GET';
    let body = null;
    let timeoutMs = 12000;
    if (typeof opts === 'number') timeoutMs = opts;
    else {
      method = opts.method || 'GET';
      body = opts.body === undefined ? null : opts.body;
      timeoutMs = opts.timeout || 12000;
    }
    const base = new URL(this.config.api_base);
    // 关键：base.pathname 含 /superCowork/sapi 前缀，必须拼上（hostname+path 构造会丢弃它）
    const basePath = base.pathname.replace(/\/+$/, '');
    const fullPath = pathname.startsWith('/') ? basePath + pathname : pathname;
    return new Promise((resolve, reject) => {
      if (!this.jwt) return reject(new Error('无会话凭据'));
      const req = https.request({
        hostname: base.hostname,
        port: 443,
        path: fullPath,
        method,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) TeleAgentDashboard/1.0',
          Accept: 'application/json, text/plain, */*',
          Origin: `https://${base.hostname}`,
          Referer: `https://${base.hostname}/teleagent`,
          Cookie: `operationToken=${this.jwt}`,
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(JSON.stringify(body)) } : {}),
        },
        timeout: timeoutMs,
      }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => {
          if (res.statusCode === 401) return reject(new Error('会话已失效(401)，等待客户端续期或重新配置'));
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
          try { resolve(JSON.parse(b)); } catch (e) { reject(new Error('响应非 JSON')); }
        });
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
      req.on('error', reject);
      if (body) req.write(JSON.stringify(body));
      req.end();
    });
  }

  async refreshPoints() {
    try {
      const uc = await this._req('/user/portal/companyStore/userCenter');
      const d = (uc && uc.data) || {};
      this.snap = {
        balance: d.current_points_balance ?? null,
        plan: d.plan_display_name || null,
        updated_at: new Date().toISOString(),
        error: null,
      };
      this.log.info('Points', `积分状态已刷新：余额 ${this.snap.balance}${this.snap.plan ? '（' + this.snap.plan + '）' : ''}`);
      return { ok: true, ...this.snap };
    } catch (e) {
      this.snap.error = e.message;
      this.snap.updated_at = new Date().toISOString();
      this.log.warn('Points', `刷新失败: ${e.message}`);
      return { ok: false, error: e.message };
    }
  }

  // ---------- 平台协议（用户协议/隐私政策）状态与签署 ----------
  // 平台升级协议版本后（accepted=false / need_resign=true），manager 接口会统一返回
  // http-403 / CTAPI_10012（ctyun-EOP: agreement flow has reach）。这里走的是 compliance 接口，
  // 它不校验协议签署状态，只校验 X-Token 等安全头，因此可以在协议被拦时完成补签。
  // 注意：X-Token 必须是不带 "前缀:" 的纯 JWT；带前缀会被判 40105「疑似攻击请求」。
  _apiSecurityHeaders() {
    const crypto = require('crypto');
    const pure = String(this.jwt || '').split(':').pop();
    const b = crypto.randomBytes(16);
    b[5] = (b[5] & 15) | 112;
    b[7] = (b[7] & 63) | 128;
    return {
      'X-Token': pure,
      'X-Timestamp': String(Math.floor(Date.now() / 1000)),
      'X-Nonce': b.toString('hex'),
      'X-App-Version': '',
      'X-OS-Type': 'web',
      'X-SuperAgent-Device-Id': '',
      'X-Channel-Id': '',
      'X-Runtime-Env': '',
    };
  }

  async listComplianceAgreements() {
    const base = new URL(this.config.api_base);
    const fullPath = base.pathname.replace(/\/+$/, '') + '/api/v1/compliance/agreements/current';
    return this._rawJson('GET', base.hostname, fullPath, null);
  }

  async acceptComplianceAgreements(items) {
    const base = new URL(this.config.api_base);
    const fullPath = base.pathname.replace(/\/+$/, '') + '/api/v1/compliance/agreements/accept';
    const agreements = (items || []).map((x) => ({
      agreement_type: x.agreement_type,
      agreement_version: x.agreement_version,
      os_type: 'web',
      app_version: '',
      sign_source: 'desktop',
    }));
    return this._rawJson('POST', base.hostname, fullPath, { agreements });
  }

  _rawJson(method, hostname, fullPath, body) {
    return new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const req = https.request({
        hostname, port: 443, path: fullPath, method,
        headers: Object.assign({
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) TeleAgentDashboard/1.0',
          Accept: 'application/json',
          Origin: `https://${hostname}`,
          Referer: `https://${hostname}/teleagent`,
        }, this._apiSecurityHeaders(), data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        timeout: 15000,
      }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => {
          let j = null;
          try { j = JSON.parse(b); } catch { /* 保留原文 */ }
          resolve({ status: res.statusCode, body: j, raw: b });
        });
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  // 每日任务数据（活动/领取态的原始信息）
  async dayTask() {
    return this._req('/user/portal/companyStore/v3/checkDayTask?theme=light');
  }

  // ---------- 福利社每日登录积分（API 探测/领取） ----------
  // 页面 https://agent.teleai.com.cn/meter/teleagent/user/portal/star-welfare 的「每日登录积分」
  // 候选 API 探测（GET 版）
  async probeWelfareApis() {
    const candidates = [
      '/user/portal/star-welfare',
      '/user/portal/starWelfare',
      '/user/portal/welfare/daily',
      '/user/portal/companyStore/dailyLogin',
      '/user/portal/companyStore/starWelfare',
      '/user/portal/welfare/status',
      '/user/portal/dailyLogin/status',
    ];
    const results = [];
    for (const p of candidates) {
      try {
        const r = await this._req(p, 8000);
        results.push({ path: p, ok: true, data: JSON.stringify(r).slice(0, 200) });
        this.log.info('Welfare', `探测成功 ${p}: ${JSON.stringify(r).slice(0, 120)}`);
      } catch (e) {
        results.push({ path: p, ok: false, err: e.message });
      }
    }
    return results;
  }

  // 每日任务原始返回（checkDayTask 里可能就有领取态/领取 action 标识）
  async dayTaskRaw() {
    try {
      const r = await this._req('/user/portal/companyStore/v3/checkDayTask?theme=light');
      return r;
    } catch (e) { return { error: e.message }; }
  }

  // ---------- 通知中心 ----------
  notifyUnread() { return this._req('/user/portal/api/notify/unread_count'); }

  notifyList(page = 1, pageSize = 20) {
    return this._req(`/user/portal/api/notify/list?page=${page}&page_size=${pageSize}`);
  }

  notifyRead(id) { return this._req(`/user/portal/api/notify/${id}/read`, { method: 'POST', body: {} }); }

  notifyReadAll() { return this._req('/user/portal/api/notify/read-all', { method: 'POST', body: {} }); }

  // ---------- 活动中心 / 积分明细 / 用量 ----------
  userCenter() { return this._req('/user/portal/companyStore/userCenter'); }

  activityPromos() { return this._req('/user/portal/companyStore/activityPromoPages'); }

  dayTaskV3() { return this._req('/user/portal/companyStore/v3/checkDayTask?theme=light'); }

  campaignType() { return this._req('/user/portal/companyStore/getCampaignType'); }

  pointsDetail(page = 1, pageSize = 20) {
    return this._req(`/user/portal/points/detail?page=${page}&pageSize=${pageSize}`);
  }

  usageOverview() { return this._req('/user/portal/usage/stats/overview'); }

  usageRecords(page = 1, pageSize = 20) {
    return this._req(`/user/portal/usage/stats/record?page=${page}&pageSize=${pageSize}`);
  }

  // ---------- 每日登录积分领取（API 版，替代 UIA） ----------
  // dayTask 返回 action_type:api + jump_url:/superCowork/sapi/user/portal/companyStore/checkTask?type=daily_login
  claimDailyLogin() {
    return this._req('/user/portal/companyStore/checkTask?type=daily_login');
  }
}

module.exports = Api;
