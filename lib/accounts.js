// 多账号管理：账号 CRUD + 运行时装配 + 每日福利社领取调度
'use strict';

const { AccountRuntime, todayCST } = require('./runtime');

const KEEPALIVE_REFRESH_SEC = 300;

class AccountManager {
  constructor(ctx) {
    this.ctx = ctx;
    this.store = ctx.store;
    this.logbus = ctx.logbus;
    this.runtimes = new Map();
    ctx.notifier = ctx.notifier;
  }

  start() {
    for (const acc of this.store.accounts) {
      const rt = this.runtime(acc);
      if (acc.jwt) {
        rt.refreshInstances().catch((e) => this.logbus.push('System', `[${acc.name}] 实例信息刷新失败: ${e.message}`, 'warning', acc.name));
        rt.refreshPoints().catch(() => {});
      }
      if (acc.enabled !== false && acc.features.keepAlive && acc.jwt) rt.startKeepAlive();
    }
    this.tickTimer = setInterval(() => this.tick().catch(() => {}), 30 * 1000);
    this.tickTimer.unref();
  }

  // 导入配置后就地生效：丢掉旧运行时，按新账号列表重建保活与登录
  reload() {
    for (const rt of this.runtimes.values()) {
      try { rt.ka.stop(true); } catch { /* 忽略 */ }
    }
    this.runtimes.clear();
    this.lastPointsRunDay = ''; // 新导入的账号可能今天还没领，允许再判定一次；已领的会被 lastSignDate 过滤掉

    let started = 0;
    let pendingLogin = 0;
    const logins = [];
    for (const acc of this.store.accounts) {
      if (acc.enabled === false) continue;
      const rt = this.runtime(acc);
      if (acc.jwt) {
        rt.refreshInstances().catch((e) => this.logbus.push('System', `[${acc.name}] 实例信息刷新失败: ${e.message}`, 'warning', acc.name));
        rt.refreshPoints().catch(() => {});
        if (acc.features.keepAlive) { rt.startKeepAlive(); started++; }
        continue;
      }
      if (!acc.password) continue;
      pendingLogin++;
      logins.push(rt.loginWithPassword(acc.user, acc.password)
        .catch((e) => this.logbus.push('System', `[${acc.name}] 导入后自动登录失败: ${e.message}`, 'warning', acc.name)));
    }
    if (logins.length) Promise.allSettled(logins).then(() => this.store.save());
    this.store.save();
    return { started, pendingLogin };
  }

  runtime(acc) {
    let rt = this.runtimes.get(acc.id);
    if (!rt) {
      rt = new AccountRuntime(acc, this.ctx);
      this.runtimes.set(acc.id, rt);
    }
    return rt;
  }

  get(id) { return this.store.accounts.find((a) => a.id === id) || null; }

  list(ownerId) {
    return this.store.accounts.filter((a) => !ownerId || a.ownerId === ownerId);
  }

  async create({ name, account, password, keepaliveInterval }) {
    if (!account || !password) throw new Error('账号和密码都要填');
    const acc = {
      id: AccountRuntime.newId(),
      platform: 'teleagent',
      ownerId: 'u_admin',
      name: String(name || `TeleAgent-${String(account).slice(-4)}`).slice(0, 40),
      user: String(account).trim(),
      password,
      jwt: null,
      jwtExpiresAt: 0,
      instanceId: null,
      instanceName: '',
      instanceStatus: null,
      keepaliveInterval: Math.max(60, Number(keepaliveInterval) || KEEPALIVE_REFRESH_SEC),
      displayConfig: { width: 2560, height: 1440, scale: 150 },
      enabled: true,
      bound: false,
      sessionExpired: false,
      features: { keepAlive: true, autoSign: true, aiChat: false, cloudHang: false, autoRedeem: false, autoBoot: true },
      stats: { lastSignTime: '', lastAiChatTime: '', lastHangTime: '', hangMinutesToday: 0, points: 0, keepAliveStatus: 'offline', lastError: '', todaySuccessCount: 0, lastSuccessDate: '', lastSignDate: '' },
      restartPlan: { enabled: false, mode: 'daily', time: '04:30', weekday: 0 },
      createdAt: Date.now(),
    };
    // 先登录成功再入库：登录失败不留半成品账号（否则重试会产生重复条目）
    const rt = new AccountRuntime(acc, this.ctx);
    await rt.loginWithPassword(acc.user, password);
    this.store.accounts.push(acc);
    this.runtimes.set(acc.id, rt);
    this.store.save();
    this.logbus.push('System', `已添加 TeleAgent 账号 [${acc.name}]（${rt.maskAccount(acc.user)}）并完成登录`, 'success', acc.name);
    return { ok: true, account: acc };
  }

  remove(id) {
    const i = this.store.accounts.findIndex((a) => a.id === id);
    if (i < 0) return false;
    const [acc] = this.store.accounts.splice(i, 1);
    const rt = this.runtimes.get(id);
    if (rt) { try { rt.ka.stop(true); } catch { /* 忽略 */ } this.runtimes.delete(id); }
    this.store.save();
    this.logbus.push('System', `已删除账号 [${acc.name}]`, 'warning');
    return true;
  }

  update(id, body) {
    const acc = this.get(id);
    if (!acc) return null;
    if (body.name) acc.name = String(body.name).slice(0, 40);
    if (typeof body.enabled === 'boolean') acc.enabled = body.enabled;
    if (body.features) acc.features = { ...acc.features, ...body.features };
    if (body.restartPlan) {
      acc.restartPlan = { ...acc.restartPlan, ...body.restartPlan };
      this.runtime(acc).power.applyPlan(acc.restartPlan);
    }
    if (body.instanceId) {
      acc.instanceId = String(body.instanceId);
      const rt2 = this.runtime(acc);
      rt2.ka.instanceId = acc.instanceId;
    }
    if (body.keepaliveInterval) {
      acc.keepaliveInterval = Math.max(60, Number(body.keepaliveInterval) || KEEPALIVE_REFRESH_SEC);
    }
    const rt = this.runtime(acc);
    if (body.features && 'keepAlive' in body.features) {
      if (body.features.keepAlive) rt.startKeepAlive(); else rt.stopKeepAlive();
    }
    this.store.save();
    return acc;
  }

  // 每日福利社积分：settings.cron.executeTime（默认 08:05）触发，每天只跑一批
  async tick() {
    const now = new Date();
    const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const target = this.store.settings.cron.executeTime || '08:05';
    if (hm !== target) return;
    const today = todayCST();
    if (this.lastPointsRunDay === today) return;
    this.lastPointsRunDay = today;

    // 积分到期提醒（每天一次）
    for (const acc of this.store.accounts) {
      if (acc.stats.lastExpiryCheck === today) continue;
      acc.stats.lastExpiryCheck = today;
      this.store.save();
      this.runtime(acc).activityCenter().then((d) => {
        for (const a of d.expiring || []) {
          this.logbus.push('Activity', `[${acc.name}] ${a.name} 剩 ${a.expireDays} 天过期，余额 ${a.balance}`, 'warn', acc.name);
        }
      }).catch(() => {});
    }

    const targets = this.store.accounts.filter(
      (acc) => acc.enabled !== false && acc.features.autoSign && acc.stats.lastSignDate !== today,
    );
    if (!targets.length) return;
    const startedAt = new Date();
    const settled = await Promise.allSettled(targets.map((acc) => this.runtime(acc).claimDaily()));
    const rows = settled.map((r, i) => {
      if (r.status === 'fulfilled') return { acc: targets[i], ...r.value };
      return { acc: targets[i], ok: false, error: (r.reason && r.reason.message) || '未知错误' };
    });
    return this.notifyPointsBatch(rows, startedAt);
  }

  // 一批领取结果合并成一条通知：全部成功走 pointsOk，只要有一个失败就走 pointsFail
  async notifyPointsBatch(rows, at) {
    const okRows = rows.filter((r) => r.ok);
    const failRows = rows.filter((r) => !r.ok);
    const lines = [
      `时间：${at.toLocaleString('zh-CN')}`,
      `结果：成功 ${okRows.length} 个，失败 ${failRows.length} 个（共 ${rows.length} 个账号）`,
      '',
      ...okRows.map((r) => `✅ ${r.acc.name}：${r.already ? '今日已领取' : `领取成功${r.balance != null ? `，余额 ${r.balance}` : ''}`}`),
      ...failRows.map((r) => `❌ ${r.acc.name}：${String(r.error || r.message || '领取失败').slice(0, 120)}`),
    ];
    const text = lines.join('\n');
    const notifier = this.ctx.notifier;
    if (!notifier || !notifier.event) return;
    if (failRows.length) {
      await notifier.event('pointsFail', `每日积分领取失败（${failRows.length} 个账号）`, text);
    } else {
      await notifier.event('pointsOk', `每日积分领取完成（${okRows.length}/${rows.length}）`, text);
    }
  }
}

module.exports = AccountManager;
