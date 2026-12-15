// 保活模块 v5：teleagent-manager 实例 API（官方接口表逆向自网页版前端包）
// 机制：每轮先发官方心跳（instance/refresh + instance/heartbeat，活跃信号），
//       再 instance/connect 换票（活跃信号，也是「打开云电脑」入口票据的来源）；
//       自愈——instance/list 发现 status=3(关机)/5(排队) 时 instance/start 拉起。
// 电源相关：instance/restart 重启、instance/rebuild 重置（高危）、instance/cancel 取消排队。
// 鉴权：JWT（页面登录换取）→ Cookie: operationToken=<JWT>
'use strict';

const https = require('https');

const MGR_BASE = 'https://agent.teleai.com.cn/teleagent-manager/v1';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/137.0.0.0';

// status 码含义（参考代码注释）
// 100 = 运行中；4 = 运行中(另一种)；3 = 关机；5 = 排队
const STATUS_TEXT = { 100: '运行中', 4: '运行中', 3: '已关机', 5: '排队中' };

// 平台自身繁忙（HTTP 503/500、ECPC_1001「系统繁忙」）时的短退避序列（毫秒）。
// 这类错误与账号/JWT 无关，干等 refreshSec(默认 300s) 会让掉线窗口拖到 5 分钟以上。
const BUSY_BACKOFF = [20000, 40000, 60000];

class KeepAlive {
  constructor(auth, config, log, notifier, hooks) {
    this.auth = auth;
    this.config = config;
    this.log = log;
    this.notifier = notifier || { event: async () => {} };
    // hooks.relogin：平台返回 403/10012（会话在平台侧失效）时由 runtime 注入的重登回调
    this.hooks = hooks || {};
    this.consecAuthFail = 0;
    this.consecBusy = 0; // 连续「平台系统繁忙」次数（503/500）
    this.reloginUntil = 0; // 重登失败后的冷却截止时间（避免每轮都去登录）
    this.jwt = null;
    this.instanceId = null;
    this.instanceInfo = null;
    this.enabled = config.keepalive.enabled !== false;
    this.refreshSec = Math.max(60, parseInt(config.keepalive.refreshSec || '300', 10));
    this.ticketMode = (config.keepalive.mode || 'ticket') === 'ticket';
    // 状态
    this.state = 'off'; // off/starting/online/healing/error
    this.lastTicketAt = null;
    this.lastError = '';
    this.cycles = 0;
    this.healCount = 0;
    this.heartbeatCount = 0;
    this.serviceStatusSnap = null; // { ok, http_status, text, at }
    this.instanceStatus = null;
    this.stopped = true;
    this.timer = null;
    this.healing = false;
    this.restartingUntil = 0; // 平台重启窗口内不误判掉线
  }

  status() {
    return {
      enabled: this.enabled,
      mode: this.ticketMode ? 'ticket' : 'claim',
      state: this.state,
      refresh_sec: this.refreshSec,
      instance_id: this.instanceId,
      instance_status: this.instanceStatus,
      instance_status_text: STATUS_TEXT[this.instanceStatus] || null,
      instance_info: this.instanceInfo, // 实例 API 返回的完整详情（名称/规格/到期等，有则展示）
      last_ticket_at: this.lastTicketAt,
      last_ticket_text: this.lastTicketAt ? humanAgo(this.lastTicketAt) : null,
      cycles: this.cycles,
      healed: this.healCount,
      heartbeats: this.heartbeatCount,
      service_status: this.serviceStatusSnap,
      last_error: this.lastError || null,
    };
  }

  toggle() {
    this.enabled = !this.enabled;
    if (this.enabled) this.start(this.auth.jwt);
    else this.stop(true);
    return { enabled: this.enabled };
  }

  // 外部注入 JWT（auth 模块解密后/续期后调用）
  bindToken(jwt) {
    this.jwt = jwt;
  }

  _headers() {
    return {
      'User-Agent': UA,
      'Content-Type': 'application/json',
      Cookie: `operationToken=${this.jwt}`,
      'x-client-platform': 'web',
      Referer: 'https://agent.teleai.com.cn/teleagent',
    };
  }

  _req(method, pathname, body) {
    return new Promise((resolve, reject) => {
      if (!this.jwt) return reject(new Error('无会话凭据'));
      const u = new URL(MGR_BASE);
      const data = body ? JSON.stringify(body) : null;
      const req = https.request({
        hostname: u.hostname,
        port: 443,
        path: u.pathname.replace(/\/+$/, '') + pathname,
        method,
        headers: Object.assign(this._headers(), data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        timeout: 20000,
      }, (res) => {
        let b = '';
        res.on('data', (c) => (b += c));
        res.on('end', () => {
          if (res.statusCode === 401) return reject(new Error('会话已失效(401)，等待客户端续期'));
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
          try {
            const j = JSON.parse(b);
            if (j.error && j.error.code !== 0) return reject(new Error(j.error.message || `code=${j.error.code}`));
            resolve(j);
          } catch { reject(new Error('响应非 JSON')); }
        });
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  async listInstances() {
    const j = await this._req('GET', '/instance/list');
    return j.data || [];
  }

  async resolveInstance() {
    const list = await this.listInstances();
    if (!list.length) throw new Error('账号名下没有实例');
    let ins = this.instanceId ? list.find((x) => x.id === this.instanceId) : list[0];
    if (!ins) ins = list[0];
    this.instanceId = ins.id;
    this.instanceStatus = ins.status;
    this.instanceInfo = ins; // 缓存完整详情供面板展示
    return ins;
  }

  // 换票：活跃信号（ticket 模式核心）
  async connectTicket() {
    const c = await this._req('POST', '/instance/connect', { id: this.instanceId });
    if (!c.data || !c.data.connectURL) throw new Error('connect 未返回 connectURL');
    return c.data.connectURL;
  }

  // 云电脑网页入口（「打开云电脑」用）
  async freshConnectUrl(instanceId) {
    if (instanceId) {
      if (!this.jwt) throw new Error('无会话凭据');
      const c = await this._req('POST', '/instance/connect', { id: instanceId });
      if (!c.data || !c.data.connectURL) throw new Error('connect 未返回 connectURL');
      return c.data.connectURL;
    }
    if (!this.instanceId) await this.resolveInstance();
    return this.connectTicket();
  }

  async startInstance(instanceId) {
    const id = instanceId || this.instanceId;
    const r = await this._req('POST', '/instance/start', { id });
    this.log.info('KeepAlive', `instance/start 已受理${r.data && r.data.status !== undefined ? '（status=' + r.data.status + '）' : ''}`);
    return r.data;
  }

  async waitReady(maxMs = 90000) {
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs) {
      try {
        const ins = await this.resolveInstance();
        if (ins && (ins.status === 100 || ins.status === 4)) return true;
      } catch { /* 单次失败忽略 */ }
      await sleep(6000);
    }
    return false;
  }

  // 自愈：发现关机/排队 → start 拉起
  async ensureRunning(ins) {
    const st = ins && ins.status;
    this.log.warn('KeepAlive', `实例状态 ${st}（${STATUS_TEXT[st] || '非运行'}），调用 start 拉起…`);
    this.notifier.event('down', '检测到云电脑关机，正在自动开机保活',
      `实例：${this.instanceId}\n检测到状态：${STATUS_TEXT[st] || '非运行'}（平台状态码 ${st}）\n`
      + `处理：保活已自动调用开机接口拉起，最多重试 3 次、每次等待 90 秒\n`
      + `说明：这是控制台的自愈行为，无需手动操作；若最终失败会另发「保活失败」通知\n`
      + `时间：${new Date().toLocaleString('zh-CN')}`);
    let ok = false;
    for (let i = 0; i < 3 && !ok; i++) {
      try {
        await this.startInstance();
      } catch (e) {
        this.log.warn('KeepAlive', `start 第 ${i + 1} 次失败：${e.message}`);
      }
      ok = await this.waitReady(90000);
      if (!ok) await sleep(5000);
    }
    if (!ok) {
      this.notifier.event('keepaliveFail', '保活失败：实例拉起超时',
        `实例：${this.instanceId}\n已重试 3 次（每次等待 90 秒）仍未恢复到运行状态\n时间：${new Date().toLocaleString('zh-CN')}`,
        { dedupeSec: 1800 });
      throw new Error('实例拉起超时');
    }
    this.healCount++;
    this.log.info('KeepAlive', '🎉 实例已回到运行中（自愈完成）');
    this.notifier.event('up', '云电脑已自动开机，保活恢复正常',
      `实例：${this.instanceId}\n原因：此前检测到关机/掉线，保活已自动调用开机接口\n`
      + `当前状态：运行中\n时间：${new Date().toLocaleString('zh-CN')}`, 1);
  }

  // 一轮 ticket 保活
  async ticketRound() {
    let ins = await this.resolveInstance();
    if (ins.status !== 100 && ins.status !== 4) {
      this.state = 'healing';
      if (Date.now() < this.restartingUntil) {
        this.log.info('KeepAlive', `平台重启进行中（实例${STATUS_TEXT[ins.status] || ins.status}），等待恢复`);
        return null;
      }
      await this.ensureRunning(ins);
    }
    // 官方活跃信号（refresh/heartbeat），失败不阻断换票
    try { await this.sendHeartbeat(); } catch { /* 心跳失败忽略 */ }
    // 换票（带重试：拉起后服务端未备好票会报错）
    let url = null;
    for (let i = 0; i < 3; i++) {
      try {
        url = await this.connectTicket();
        break;
      } catch (e) {
        this.log.warn('KeepAlive', `换票第 ${i + 1} 次失败：${e.message.slice(0, 100)}`);
        await sleep(4000);
      }
    }
    if (!url) throw new Error('换票失败');
    this.lastTicketAt = Date.now();
    this.instanceStatus = 100;
    this.state = 'online';
    this.cycles++;
    this.lastError = '';
    return url;
  }

  async loop() {
    while (!this.stopped) {
      if (!this.enabled) {
        this.state = 'off';
        await sleep(10000);
        continue;
      }
      try {
        await this.ticketRound();
        this.consecAuthFail = 0;
        this.consecBusy = 0;
        this.log.info('KeepAlive', `保活中（第 ${this.cycles} 轮换票，实例${STATUS_TEXT[this.instanceStatus] || this.instanceStatus}）`);
      } catch (e) {
        this.state = 'error';
        this.lastError = e.message;
        // 平台上文可能较长（含 requestId 与 error 体），保留 400 字符便于排查
        this.log.warn('KeepAlive', `本轮保活失败：${e.message.slice(0, 400)}`);
        const msg = String(e.message || '');
        // kick() 已识别并尝试补签过协议仍失败：直接按 10012 分支处理（不要走普通 403 重登）
        const alreadyAgreement = !!e.agreementBlocked || /CTAPI_10012|agreement flow has reach/i.test(msg);
        // 平台侧短时故障（503/500、ECPC_1001 系统繁忙）：20s/40s/60s 短退避重试，
        // 连续 3 次仍繁忙才回到正常间隔，避免把 5 分钟的间隔放大成掉线窗口。
        const busyLike = /http-50[03]|ECPC_1001|系统繁忙|Internal Server Error/i.test(msg);
        if (busyLike) {
          this.consecBusy = (this.consecBusy || 0) + 1;
          this.state = 'busy';
          const shortWait = this.consecBusy <= BUSY_BACKOFF.length ? BUSY_BACKOFF[this.consecBusy - 1] : 0;
          if (shortWait) {
            this.log.warn('KeepAlive', `平台系统繁忙（第 ${this.consecBusy} 次，503/500），${shortWait / 1000}s 后自动重试`);
            if (this.consecBusy === BUSY_BACKOFF.length) {
              this.notifier.event('keepaliveFail', '保活失败：平台系统繁忙',
                `连续 ${this.consecBusy} 次调用平台接口返回 503/500（系统繁忙）：${msg.slice(0, 300)}\n`
                + '说明：这是平台侧短时故障，与账号或登录状态无关。面板已按 20s/40s/60s 自动重试，'
                + '仍失败会回到 5 分钟一轮，平台恢复后自动重新在线，无需手动操作。\n'
                + `时间：${new Date().toLocaleString('zh-CN')}`,
                { dedupeSec: 1800 });
            }
            await sleep(shortWait);
            continue;
          }
          // 连续 3 次仍繁忙：本次不短退避，落到正常 refreshSec 间隔
          this.log.warn('KeepAlive', `平台持续繁忙（${this.consecBusy} 次），改为每 ${this.refreshSec}s 重试一次`);
          await sleep(this.refreshSec * 1000);
          continue;
        }
        const authLike = /401|失效|过期|http-403|10012/i.test(msg);
        this.consecAuthFail = authLike ? (this.consecAuthFail || 0) + 1 : 0;
        // 会话失效时立即向 auth 模块要新 JWT
        if (/401|失效|过期/.test(msg)) {
          this.jwt = this.auth.jwt;
          this.notifier.event('logout', '账号登录失效',
            `保活时检测到会话失效：${msg.slice(0, 300)}\n时间：${new Date().toLocaleString('zh-CN')}`,
            { dedupeSec: 3600 });
        } else if (authLike && this.consecAuthFail >= 2) {
          // 10012 / agreement flow has reach：平台升级《用户协议》/《隐私政策》后未签署，
          // 与登录会话无关 —— 重新登录不会恢复，必须先在 compliance 接口补签。
          const agreementErr = alreadyAgreement || /CTAPI_10012|agreement flow has reach|10012/i.test(msg);
          let agreed = null;
          if (agreementErr && this.hooks.checkAgreement) {
            try {
              agreed = await this.hooks.checkAgreement();
            } catch (err) {
              this.log.warn('KeepAlive', `协议核对/补签失败：${String(err && err.message).slice(0, 200)}`);
            }
            // 10012 是协议未签署，不靠重登解决：查不到协议/未补签成功时直接推送告警
            const agreementBlocked = agreementErr;
            if (agreed && agreed.signed) {
              this.consecAuthFail = 0;
              this.log.info('KeepAlive', '平台协议已补签，立即重试本轮保活');
              await sleep(1500);
              continue;
            }
            if (agreementBlocked) {
              this.notifier.event('keepaliveFail', '保活失败：平台协议未签署（403/10012）',
                `平台接口返回 403/10012（agreement flow has reach）：账号未签署最新的《用户协议》/《隐私政策》。\n`
                + `本次已尝试自动补签但未成功：${(agreed && agreed.error) || (agreed ? '协议仍未签署' : '协议查询/补签失败')}\n`
                + `说明：这是平台协议升级，重新登录解决不了；可在面板手动点一次「立即保活」重试，或登录星辰页面手动同意协议。\n`
                + `时间：${new Date().toLocaleString('zh-CN')}`,
                { dedupeSec: 1800 });
              await sleep(this.refreshSec * 1000);
              continue;
            }
          }
          let fresh = null;
          if (this.hooks.relogin && Date.now() >= this.reloginUntil) {
            try {
              fresh = await this.hooks.relogin();
            } catch (err) {
              this.log.warn('KeepAlive', `自动重新登录失败：${String(err && err.message).slice(0, 200)}`);
            }
            if (!fresh && !agreementErr) this.reloginUntil = Date.now() + 30 * 60 * 1000;
          }
          if (fresh) {
            this.jwt = fresh;
            this.consecAuthFail = 0;
            this.reloginUntil = 0;
            this.log.info('KeepAlive', '已重新登录，立即重试本轮保活');
            await sleep(1500);
            continue;
          }
          this.notifier.event('keepaliveFail', '保活失败：平台接口返回 403',
            `连续 ${this.consecAuthFail} 轮调用平台接口被拒（403/10012）：${msg.slice(0, 300)}\n`
            + `说明：临时登录会话在平台侧失效，且本次自动重登未成功（无密码或 30 分钟内已重登过）。\n`
            + `时间：${new Date().toLocaleString('zh-CN')}`,
            { dedupeSec: 1800 });
        } else if (authLike) {
          // 首轮 403/10012：先只记日志，下一轮仍失败才重登或推送，避免偶发抖动扰民
          this.log.info('KeepAlive', `平台接口疑似拒绝（第 ${this.consecAuthFail} 轮），下一轮仍失败将尝试重新登录`);
        } else {
          this.notifier.event('keepaliveFail', '保活失败',
            `保活轮次异常：${msg.slice(0, 300)}\n时间：${new Date().toLocaleString('zh-CN')}`,
            { dedupeSec: 1800 });
        }
      }
      await sleep(this.refreshSec * 1000);
    }
  }

  start(jwt) {
    if (!this.enabled) { this.log.info('KeepAlive', '保活未启用（配置）'); return; }
    this.jwt = jwt || this.auth.jwt;
    if (!this.jwt) { this.log.warn('KeepAlive', '无凭据，保活未启动'); return; }
    if (!this.stopped) return;
    this.stopped = false;
    this.state = 'starting';
    this.consecAuthFail = 0;
    this.consecBusy = 0;
    this.reloginUntil = 0;
    this.log.info('KeepAlive', `保活启动（模式 ticket，间隔 ${this.refreshSec}s）`);
    this.loop().catch((e) => this.log.error('KeepAlive', `循环异常: ${e.message}`));
  }

  stop(keepDisabled) {
    this.stopped = true;
    clearTimeout(this.timer);
    this.state = 'off';
    if (!keepDisabled) { this.lastTicketAt = null; }
    this.log.info('KeepAlive', '保活已停止');
  }

  async reconnect() {
    // 兼容旧 API：立即触发一轮
    this.stopped = false;
    this.enabled = true;
    try {
      await this.ticketRound();
      this.loop().catch(() => {});
    } catch (e) {
      this.lastError = e.message;
    }
    return { ok: !this.lastError, state: this.state };
  }

  // ---------- 平台远程重启（任意部署模式可用） ----------
  // 接口来自官方前端包（teleagent 网页版）：POST /teleagent-manager/v1/instance/restart
  //   body {"id":"<实例id>"}，与「设置 > 恢复与重置 > 重启云电脑」是同一个动作。
  // 不重装、不影响数据，服务随系统自动启动；remote 部署时不会碰部署机。
  async platformRestart(instanceId) {
    if (!this.jwt) throw new Error('无会话凭据（先在「账号登录」登录）');
    const target = instanceId || this.instanceId;
    if (!target) await this.resolveInstance();
    this.log.warn('KeepAlive', `调用平台重启接口（instance/restart，实例 ${instanceId || this.instanceId}）…`);
    const r = await this._req('POST', '/instance/restart', { id: instanceId || this.instanceId });
    // 重启窗口内（约 3 分钟）不做「掉线自愈」误判
    this.restartingUntil = Date.now() + 180000;
    this.state = 'healing';
    this.notifier.event('restart', '云电脑平台重启已下发', `接口：instance/restart\n实例：${this.instanceId}\n时间：${new Date().toLocaleString('zh-CN')}`, 60);
    this.log.warn('KeepAlive', '平台重启已受理，服务将随系统自动启动');
    return { ok: true, via: 'instance/restart', data: (r && r.data) || null };
  }

  // ---------- 重置云电脑服务（instance/rebuild，高危，页面二次确认后调用） ----------
  // 与官方「设置 > 恢复与重置 > 重置云电脑服务」同一动作：重装服务、恢复运行环境，
  // 历史任务/工作空间/个人设置保留，仅清除系统盘安装的软件与数据，约 2 分钟。
  async platformRebuild(instanceId) {
    if (!this.jwt) throw new Error('无会话凭据（先在「账号登录」登录）');
    const target = instanceId || this.instanceId;
    if (!target) await this.resolveInstance();
    this.log.warn('KeepAlive', `调用重置接口（instance/rebuild，实例 ${this.instanceId}）…`);
    const r = await this._req('POST', '/instance/rebuild', { id: instanceId || this.instanceId });
    this.restartingUntil = Date.now() + 300000; // 重置窗口约 5 分钟
    this.state = 'healing';
    this.notifier.event('rebuild', '云电脑重置已下发', `接口：instance/rebuild\n实例：${this.instanceId}\n时间：${new Date().toLocaleString('zh-CN')}\n注意：系统盘安装的软件与数据将被清除。`, 60);
    this.log.warn('KeepAlive', '重置已受理，约 2 分钟完成，历史任务/工作空间/设置保留');
    return { ok: true, via: 'instance/rebuild', data: (r && r.data) || null };
  }

  // ---------- 取消排队（instance/cancel，实例在排队时自救用） ----------
  async platformCancel(instanceId) {
    if (!this.jwt) throw new Error('无会话凭据（先在「账号登录」登录）');
    const target = instanceId || this.instanceId;
    if (!target) await this.resolveInstance();
    this.log.warn('KeepAlive', `取消排队（instance/cancel，实例 ${this.instanceId}）`);
    const r = await this._req('POST', '/instance/cancel', { id: instanceId || this.instanceId });
    this.log.warn('KeepAlive', '取消已受理');
    return { ok: true, via: 'instance/cancel', data: (r && r.data) || null };
  }

  // ---------- 平台心跳（instance/refresh / instance/heartbeat，官方活跃信号） ----------
  // 官方网页版停留页面时持续调用 refresh；heartbeat 为显式心跳上报。
  // ticket 模式保留 connect 换票（生成入口 URL 的唯一途径），
  // 每轮先发 refresh/heartbeat 增强活跃信号，失败不阻断换票。
  async sendHeartbeat() {
    if (!this.jwt || !this.instanceId) return { ok: false, skipped: true };
    const results = {};
    for (const ep of ['refresh', 'heartbeat']) {
      try {
        await this._req('POST', `/instance/${ep}`, { id: this.instanceId });
        results[ep] = 'ok';
      } catch (e) {
        results[ep] = e.message.slice(0, 60);
      }
    }
    this.heartbeatCount++;
    this.lastHeartbeatAt = Date.now();
    return { ok: true, results };
  }

  // ---------- 创建实例（配额/参数由平台校验，未实测） ----------
  async createInstance(payload) {
    if (!this.jwt) throw new Error('无会话凭据（先在「账号登录」登录）');
    const r = await this._req('POST', '/instance/create', payload || {});
    this.log.warn('KeepAlive', `instance/create 已提交：${JSON.stringify(payload || {})}`.slice(0, 300));
    return r;
  }

  // ---------- 平台服务状态（service/status） ----------
  // 周期查询（由 server 定时调用）+ 状态注入面板
  async pollServiceStatus() {
    try {
      const r = await this._req('GET', '/service/status');
      this.serviceStatusSnap = { ok: true, at: Date.now(), data: (r && r.data) || r || null };
    } catch (e) {
      this.serviceStatusSnap = { ok: false, at: Date.now(), error: e.message.slice(0, 100) };
    }
    return this.serviceStatusSnap;
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function humanAgo(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  return `${Math.floor(s / 3600)} 小时前`;
}

module.exports = KeepAlive;
