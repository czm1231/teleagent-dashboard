// 单账号运行时：把平台模块（登录 / 保活 / 积分 / 电源）按账号组合起来
'use strict';

const path = require('path');
const crypto = require('crypto');

const Login = require('./platform/login');
const KeepAlive = require('./platform/keepalive');
const Api = require('./platform/api');
const Power = require('./platform/power');

const SAPI_BASE = 'https://agent.teleai.com.cn/superCowork/sapi';

function todayCST() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
}

class AccountRuntime {
  constructor(acc, ctx) {
    this.acc = acc;
    this.store = ctx.store;
    this.ctx = ctx;
    this.dataDir = path.join(ctx.store.dataDir, 'accounts', acc.id);
    this.log = {
      info: (s, m) => ctx.logbus.push(s, m, 'info', acc.name),
      warn: (s, m) => ctx.logbus.push(s, m, 'warning', acc.name),
      error: (s, m) => ctx.logbus.push(s, m, 'error', acc.name),
    };
    this.login = new Login(this.dataDir, this.log);
    // 账号级通知器：自动在标题与正文里带上账号名
    this.notifier = ctx.notifier && ctx.notifier.forAccount ? ctx.notifier.forAccount(acc.name) : ctx.notifier;
    this.authRef = { jwt: acc.jwt || null };
    this.ka = new KeepAlive(
      this.authRef,
      { keepalive: { enabled: true, mode: 'ticket', refreshSec: Math.max(60, Number(acc.keepaliveInterval) || 300) } },
      this.log,
      this.notifier,
      {
        // 10012/agreement flow has reach：先核对并补签平台协议（与登录会话无关，重登无效）
        checkAgreement: () => this.checkAgreement(),
        // 平台接口连续 403（code 10012）时，用保存的密码重登一次；30 分钟内最多一次
        relogin: async () => {
          if (!this.acc.password) return null;
          const now = Date.now();
          if (now - (this.lastReloginAt || 0) < 30 * 60 * 1000) {
            this.log.info('Login', '距上次自动重登不足 30 分钟，跳过重登');
            return null;
          }
          this.lastReloginAt = now;
          this.log.warn('Login', '平台接口连续返回 403，尝试用保存的密码重新登录…');
          await this.loginWithPassword(this.acc.user, this.acc.password);
          return this.authRef.jwt;
        },
      },
    );
    this.api = new Api(this.authRef, { api_base: SAPI_BASE }, this.log);
    this.power = new Power({ power: { restart_plan: acc.restartPlan || {} } }, this.log, this.notifier, this.ka);
    if (acc.jwt) {
      this.ka.bindToken(acc.jwt);
      this.api.bindToken(acc.jwt);
    }
    this.lastSignDate = acc.stats.lastSignDate || '';
    this.lastReloginAt = 0;
    this.busy = false;
    this.lastAgreementCheckAt = 0;
    this.agreementPending = false;
  }

  get jwt() { return this.authRef.jwt; }

  persist() { this.store.save(); }

  maskAccount(a) {
    const s = String(a || '');
    if (/^\d{11}$/.test(s)) return `${s.slice(0, 3)}****${s.slice(7)}`;
    return s.length > 4 ? `${s.slice(0, 2)}***${s.slice(-1)}` : s;
  }

  async loginWithPassword(account, password) {
    const r = await this.login.loginByPassword(account, password);
    if (!r || !r.operationToken) throw new Error('未获取到 operationToken');
    this.authRef.jwt = r.operationToken;
    this.acc.jwt = r.operationToken;
    this.acc.jwtExpiresAt = (r.expiresAt || 0) * 1000 || Date.now() + 20 * 86400000;
    this.acc.user = String(account).trim();
    this.acc.bound = true;
    this.acc.sessionExpired = false;
    if (password) this.acc.password = password;
    this.ka.bindToken(this.authRef.jwt);
    this.api.bindToken(this.authRef.jwt);
    await this.refreshInstances().catch((e) => this.log.warn('Login', `实例列表拉取失败: ${e.message}`));
    this.persist();
    this.startKeepAlive();
    this.refreshPoints().catch(() => {});
    return { ok: true, account: this.maskAccount(account) };
  }

  // 会话失效且存有密码时自动重登；重登失败推一条「登录失效」通知
  async ensureJwt() {
    if (this.authRef.jwt) return this.authRef.jwt;
    if (!this.acc.password) {
      const msg = '会话已失效，且未保存密码，请在面板重新登录';
      this.notifyLogout(msg);
      throw new Error(msg);
    }
    try {
      await this.loginWithPassword(this.acc.user, this.acc.password);
    } catch (e) {
      this.notifyLogout(`自动重新登录失败：${e.message}`);
      throw e;
    }
    return this.authRef.jwt;
  }

  notifyLogout(detail) {
    this.acc.sessionExpired = true;
    if (this.notifier && this.notifier.event) {
      this.notifier.event('logout', '账号登录失效',
        `${detail}\n时间：${new Date().toLocaleString('zh-CN')}`,
        { dedupeSec: 3600 });
    }
  }

  startKeepAlive() {
    if (!this.acc.features.keepAlive) { this.ka.enabled = false; return; }
    this.ka.enabled = true;
    if (this.authRef.jwt) this.ka.start(this.authRef.jwt);
  }

  stopKeepAlive() {
    this.ka.enabled = false;
    this.ka.stop(true);
  }

  async refreshInstances() {
    if (!this.authRef.jwt) return [];
    const list = await this.ka.listInstances();
    this.acc.instances = list;
    const pick = list.find((x) => x.id === this.acc.instanceId) || list[0] || null;
    if (pick) {
      this.acc.instanceId = pick.id;
      this.acc.instanceName = pick.name || pick.instanceName || 'TeleAgent 云电脑';
      this.acc.instanceStatus = pick.status;
      this.ka.instanceId = pick.id;
      this.ka.instanceStatus = pick.status;
      this.ka.instanceInfo = pick;
    }
    return list;
  }

  async refreshPoints() {
    if (!this.authRef.jwt) return null;
    const r = await this.api.refreshPoints();
    if (r && r.ok) {
      this.acc.stats.points = r.balance;
      this.acc.stats.pointsPlan = r.plan;
    }
    return r;
  }

  async activityCenter() {
    await this.ensureJwt();
    this.api.bindToken(this.authRef.jwt);
    const [uc, promos, task, ctype] = await Promise.allSettled([
      this.api.userCenter(), this.api.activityPromos(), this.api.dayTaskV3(), this.api.campaignType(),
    ]);
    const val = (r) => (r.status === 'fulfilled' ? r.value : null);
    const err = (r) => (r.status === 'rejected' ? r.reason.message : null);
    const unwrap = (r) => { const v = val(r); return v && v.data !== undefined ? v.data : v; };
    const clean = (x) => String(x == null ? '' : x).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

    const ucD = unwrap(uc) || {};
    const activities = (ucD.activities || []).map((a) => ({
      name: clean(a.name),
      balance: a.balance,
      total: a.total_activity_points,
      remaining: a.remaining_activity_points,
      expireDays: a.expire_days,
      usagePercent: a.usage_percent,
      expiring: typeof a.expire_days === 'number' && a.expire_days <= 7,
    }));

    const promoD = unwrap(promos) || {};
    const campaigns = (promoD.activities || []).map((c) => {
      const promo = c.promo || {};
      return {
        id: c.campaign_id,
        name: clean(promo.title || c.name || c.title),
        desc: clean(promo.desc || c.desc || ''),
        jumpUrl: c.jump_url || `/meter/teleagent/user/portal/campaign?id=${c.campaign_id}`,
        showJump: promoD.show_web_jump !== false,
      };
    });

    const taskD = unwrap(task) || {};
    const rawAd = taskD.activity_data;
    const arr = Array.isArray(rawAd) ? rawAd : (rawAd ? [rawAd] : []);
    const main = arr.find((x) => x.is_main_activity) || arr[0] || null;
    const subs = arr.filter((x) => x.action_type === 'api');
    const daily = {
      brand: clean(taskD.brand_title),
      main: main ? { name: clean(main.activity_title) || clean(main.name), actionType: main.action_type, status: main.action_status, jumpUrl: main.jump_url } : null,
      sub: subs.map((x) => ({
        name: clean(x.activity_title) || clean(x.name),
        type: x.action_type,
        status: x.action_status,
        jumpUrl: x.jump_url,
      })),
    };

    return {
      ok: !!(uc.status === 'fulfilled' || task.status === 'fulfilled'),
      points: ucD.current_points_balance ?? null,
      plan: ucD.plan_display_name || null,
      maxConcurrent: ucD.max_concurrent_tasks ?? null,
      storeUrl: ucD.company_store_web_url || '',
      benefitUrl: ucD.benefit_url || '',
      activities,
      campaigns,
      daily,
      campaignType: unwrap(ctype) || null,
      expiring: activities.filter((a) => a.expiring),
      errors: [err(uc), err(promos), err(task), err(ctype)].filter(Boolean),
    };
  }

  async pointsDetail(page, pageSize) {
    await this.ensureJwt();
    this.api.bindToken(this.authRef.jwt);
    const r = await this.api.pointsDetail(page, pageSize);
    return (r && r.data !== undefined) ? r.data : r;
  }

  async usageStats(page, pageSize) {
    await this.ensureJwt();
    this.api.bindToken(this.authRef.jwt);
    const [ov, rec] = await Promise.allSettled([this.api.usageOverview(), this.api.usageRecords(page, pageSize)]);
    const unwrap = (r) => (r.status === 'fulfilled' ? ((r.value && r.value.data !== undefined) ? r.value.data : r.value) : { error: r.reason.message });
    return { overview: unwrap(ov) || {}, records: unwrap(rec) || {} };
  }

  async claimDaily() {
    if (this.busy) return { ok: false, error: '该账号有任务进行中' };
    this.busy = true;
    try {
      await this.ensureJwt();
      this.api.bindToken(this.authRef.jwt);
      const today = todayCST();
      if (this.lastSignDate === today) return { ok: true, already: true, message: '今日已领取' };
      const r = await this.api.claimDailyLogin();
      const msg = r && (r.message || (r.data && r.data.message)) || JSON.stringify(r || {}).slice(0, 120);
      const code = r && r.code != null ? String(r.code) : '0';
      const accepted = !(r && r.error) && ['0', '200', '10980001'].includes(code);

      // 双回读：任务状态 + 积分余额（平台有时返回成功但任务未推进）
      let confirmed = false;
      let balance = null;
      for (let i = 0; i < 3 && !confirmed; i++) {
        const [dt, uc] = await Promise.allSettled([this.api.dayTaskV3(), this.api.userCenter()]);
        if (uc.status === 'fulfilled') {
          const b = uc.value && uc.value.data && uc.value.data.current_points_balance;
          if (b != null) balance = b;
        }
        if (dt.status === 'fulfilled') {
          const d = dt.value && dt.value.data;
          const rawAd = d && d.activity_data;
          const arr = Array.isArray(rawAd) ? rawAd : (rawAd ? [rawAd] : []);
          confirmed = arr.some((x) => x.action_type === 'api'
            && String(x.jump_url || '').includes('daily_login')
            && x.action_status === 'completed');
        }
        if (!confirmed && i < 2) await new Promise((res) => setTimeout(res, 2000));
      }
      if (balance != null) this.acc.stats.points = balance;

      const success = accepted;
      if (success) {
        this.lastSignDate = today;
        this.acc.stats.lastSignTime = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
        this.acc.stats.lastSignDate = today;
        this.log.info('Welfare', `每日福利社积分领取${confirmed ? '成功（回读已确认）' : '已提交（回读未确认）'}: ${msg}`);
      } else {
        this.log.warn('Welfare', `每日福利社积分领取返回: ${msg}`);
      }
      this.persist();
      return { ok: success, message: msg, balance };
    } catch (e) {
      this.log.warn('Welfare', `每日福利社积分领取失败: ${e.message}`);
      if (/401|失效|过期/.test(e.message)) this.notifyLogout(`领取积分时检测到会话失效：${e.message}`);
      return { ok: false, error: e.message };
    } finally {
      this.busy = false;
    }
  }

  async openDesktop(instanceId) {
    await this.ensureJwt();
    this.ka.bindToken(this.authRef.jwt);
    if (!this.ka.instanceId) await this.refreshInstances();
    return this.ka.freshConnectUrl(instanceId);
  }

  async createInstance(payload) {
    await this.ensureJwt();
    this.ka.bindToken(this.authRef.jwt);
    const r = await this.ka.createInstance(payload);
    await this.refreshInstances().catch(() => {});
    return r;
  }

  async power(action, instanceId) {
    await this.ensureJwt();
    this.ka.bindToken(this.authRef.jwt);
    if (!this.ka.instanceId) await this.refreshInstances();
    if (action === 'poweron' || action === 'start') {
      const r = await this.ka.startInstance(instanceId);
      this.log.info('Power', `已下发开机（instance/start，实例 ${instanceId || this.ka.instanceId}）`);
      return r;
    }
    if (action === 'restart' || action === 'reboot') return this.ka.platformRestart(instanceId);
    if (action === 'rebuild') return this.ka.platformRebuild(instanceId);
    if (action === 'cancel') return this.ka.platformCancel(instanceId);
    throw new Error(`不支持的电源动作: ${action}`);
  }

  async notifications(page, pageSize) {
    await this.ensureJwt();
    this.api.bindToken(this.authRef.jwt);
    const [unread, list] = await Promise.allSettled([this.api.notifyUnread(), this.api.notifyList(page, pageSize)]);
    const val = (r) => (r.status === 'fulfilled' ? r.value : null);
    const u = val(unread);
    const l = val(list);
    const items = (l && l.data && l.data.data) || (l && l.data) || [];
    return {
      unread: (u && u.data && u.data.total) ?? 0,
      items: (Array.isArray(items) ? items : []).map((n) => ({
        id: n.id,
        title: n.title,
        content: String(n.content || '').slice(0, 600),
        type: n.notif_type || '',
        urgency: n.urgency || '',
        read: !!n.read,
        createdAt: n.create_time || n.created_at || '',
      })),
    };
  }

  async readNotification(id) {
    await this.ensureJwt();
    this.api.bindToken(this.authRef.jwt);
    return this.api.notifyRead(id);
  }

  async readAllNotifications() {
    await this.ensureJwt();
    this.api.bindToken(this.authRef.jwt);
    return this.api.notifyReadAll();
  }

  async serviceStatus() {
    await this.ensureJwt();
    this.ka.bindToken(this.authRef.jwt);
    return this.ka.pollServiceStatus();
  }

  // 立即跑一轮换票（对应旧面板「立即保活」）
  // 平台升级《用户协议》/《隐私政策》后，manager 接口会对未签署账号统一返回
  // http-403 / CTAPI_10012（agreement flow has reach）。签署接口在 compliance 模块，
  // 走 X-Token 安全头而不校验协议，所以可以在这里自动补签并把结果显示到日志。
  _isAgreementError(msg) {
    return /CTAPI_10012|agreement flow has reach|10012/i.test(String(msg || ''));
  }

  // 供 keepalive 的 checkAgreement hook 调用：永不抛错，失败带 error 字段
  async checkAgreement() {
    try {
      this.lastAgreementCheckAt = Date.now();
      const r = await this.ensureAgreements('keepalive');
      return r.signed ? { signed: true } : { signed: false, error: '当前协议已签署（平台仍返回 10012）' };
    } catch (e) {
      return { signed: false, error: e.message };
    }
  }

  async ensureAgreements(trigger) {
    const items = await this.api.listComplianceAgreements();
    if (!items || items.status !== 200 || !items.body || items.body.code !== 0) {
      throw new Error(`协议状态查询失败（HTTP ${items && items.status}）`);
    }
    const list = (items.body.data && items.body.data.items) || [];
    const pending = list.filter((x) => x.accepted === false || x.need_resign === true);
    if (!pending.length) return { signed: false, pending: [] };
    const titles = pending.map((x) => `${x.title || x.agreement_type} ${x.agreement_version}`).join('、');
    this.log.warn('Auth', `平台协议未签署：${titles}，尝试自动补签…`);
    const r = await this.api.acceptComplianceAgreements(pending);
    if (!r || r.status !== 200 || !r.body || r.body.code !== 0) {
      throw new Error(`协议补签失败（HTTP ${r && r.status}）${r && r.raw ? '：' + String(r.raw).slice(0, 120) : ''}`);
    }
    const left = (((r.body.data && r.body.data.items) || [])).filter((x) => x.accepted === false || x.need_resign === true);
    this.log.info('Auth', `平台协议已自动补签：${titles}`);
    return { signed: true, pending: left };
  }

  async kick() {
    await this.ensureJwt();
    this.api.bindToken(this.authRef.jwt);
    this.ka.bindToken(this.authRef.jwt);
    // 每 10 分钟主动核对一次协议签署状态（平台升版后不签就会 403/10012）
    if (Date.now() - this.lastAgreementCheckAt > 10 * 60 * 1000) {
      this.lastAgreementCheckAt = Date.now();
      try {
        const ar = await this.ensureAgreements('kick');
        if (ar.signed) this.lastAgreementCheckAt = 0; // 补签成功 → 立即再核对一次签名已生效
      } catch (e) {
        this.lastAgreementCheckAt = 0; // 失败不缓存，下次立即重试
        this.log.warn('Auth', `协议检查失败：${e.message}`);
      }
    }
    if (!this.ka.instanceId) await this.refreshInstances();
    try {
      const url = await this.ka.ticketRound();
      this.agreementPending = false;
      return { ok: !!url, cycles: this.ka.cycles, instanceStatus: this.ka.instanceStatus };
    } catch (e) {
      if (this._isAgreementError(e.message)) {
        this.log.warn('Auth', '平台返回协议未签署（403/10012），立即核对并补签…');
        this.agreementPending = true;
        let agreementBlocked = true;
        try {
          const r = await this.ensureAgreements('403');
          if (r.signed) {
            this.lastAgreementCheckAt = Date.now();
            const url = await this.ka.ticketRound();
            this.agreementPending = false;
            return { ok: !!url, cycles: this.ka.cycles, instanceStatus: this.ka.instanceStatus };
          }
        } catch (err2) { this.log.warn('Auth', `协议补签失败：${err2.message}`); }
        // 10012 是协议未签署，重新登录无效；重抛错误让 keepalive 走 10012 分支（不再盲目重登）
        throw Object.assign(new Error(e.message), { agreementBlocked });
      }
      throw e;
    }
  }

  // 清空登录凭据（保留账号条目，对应旧面板「清除登录」）
  clearCredentials() {
    this.authRef.jwt = null;
    this.acc.jwt = null;
    this.acc.jwtExpiresAt = 0;
    this.acc.password = '';
    this.acc.bound = false;
    this.acc.sessionExpired = true;
    this.stopKeepAlive();
    this.persist();
    this.log.warn('Auth', '已清除登录凭据（JWT + 密码），账号保留');
    return { ok: true };
  }

  status() {
    const acc = this.acc;
    const ins = acc.instances && acc.instances.find((x) => x.id === acc.instanceId);
    return {
      jwt: !!this.authRef.jwt,
      jwtExpiresAt: acc.jwtExpiresAt || null,
      instanceId: acc.instanceId || null,
      instanceName: acc.instanceName || (ins && ins.name) || '',
      instanceStatus: this.ka.instanceStatus != null ? this.ka.instanceStatus : acc.instanceStatus,
      keepAliveState: this.ka.state,
      cycles: this.ka.cycles,
      heartbeats: this.ka.heartbeatCount,
      healed: this.ka.healCount,
      lastError: this.ka.lastError || acc.stats.lastError || '',
      lastTicketAt: this.ka.lastTicketAt,
      points: acc.stats.points,
      pointsPlan: acc.stats.pointsPlan,
      lastSignTime: acc.stats.lastSignTime || '',
      lastSignDate: acc.stats.lastSignDate || '',
    };
  }

  static newId() { return 'ta_' + crypto.randomBytes(4).toString('hex'); }
}

module.exports = { AccountRuntime, todayCST };
