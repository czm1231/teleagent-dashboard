// 通知模块：按 settings.notify.channel 适配推送渠道；按事件类型过滤、按账号标注
'use strict';

const crypto = require('crypto');

const CHANNELS = new Set([
  'webhook', 'qywx', 'dingtalk', 'feishu', 'serverchan', 'pushplus', 'bark', 'telegram',
]);

// 事件类型：与前端「通知类型」勾选项一一对应
const EVENT_TYPES = {
  down: '云电脑关机（已自动开机保活）',
  up: '云电脑已自动开机恢复',
  keepaliveFail: '保活失败',
  logout: '登录失效',
  pointsOk: '每日积分领取成功',
  pointsFail: '每日积分领取失败',
  restart: '平台重启已下发',
  rebuild: '重置云电脑已下发',
  restartPlan: '定时重启执行',
  restartPlanFail: '定时重启失败',
  backupOk: '配置备份成功',
  backupFail: '配置备份失败',
};

const CHANNEL_NAME = {
  webhook: '通用 Webhook', qywx: '企业微信', dingtalk: '钉钉', feishu: '飞书',
  serverchan: 'Server 酱', pushplus: 'PushPlus', bark: 'Bark', telegram: 'Telegram',
};

const TIMEOUT_MS = 12000;

class Notifier {
  constructor(store, logbus) {
    this.store = store;
    this.logbus = logbus;
    this.last = new Map();
  }

  render(tpl, fallback, vars) {
    if (!tpl) return fallback;
    return String(tpl).replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
  }

  // 该类型是否允许推送；旧配置没有 events 字段时一律视为开启
  typeEnabled(type) {
    if (!EVENT_TYPES[type]) return true;
    const events = (this.store.settings.notify || {}).events || {};
    return events[type] !== false;
  }

  // 推给某个账号专用的包装：自动把账号名写进标题与正文
  forAccount(account) {
    const self = this;
    const pick = (opts) => (typeof opts === 'number' ? { dedupeSec: opts } : (opts || {}));
    return {
      event: (type, title, text, opts) => self.event(type, title, text, { ...pick(opts), account }),
      send: (title, text, opts) => self.send(title, text, opts),
    };
  }

  async event(type, title, text, opts = {}) {
    const o = typeof opts === 'number' ? { dedupeSec: opts } : (opts || {});
    if (!this.typeEnabled(type)) return { ok: false, skipped: true, error: '该类型通知未开启' };
    const account = o.account || '';
    const head = account ? `[${account}] ${title}` : title;
    const body = account ? `账号：${account}\n${text}` : text;
    const dedupeKey = o.dedupeKey
      || `${type}|${account}|${head}|${String(body).replace(/\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{2}:\d{2}/g, '')}`;
    return this.send(head, body, { dedupeSec: o.dedupeSec || 0, dedupeKey });
  }

  async send(title, text, { dedupeSec = 0, dedupeKey = '', cfg = null, vars = {} } = {}) {
    const conf = { ...(this.store.settings.notify || {}), ...(cfg || {}) };
    if (!conf.enabled) return { ok: false, skipped: true, error: '通知开关未开启' };
    const channel = CHANNELS.has(conf.channel) ? conf.channel : 'webhook';
    const target = String(conf.webhookUrl || '').trim();
    if (!target) {
      return { ok: false, skipped: true, error: `未填写${CHANNEL_NAME[channel]}的地址 / Token` };
    }

    const allVars = { title, text, content: text, time: new Date().toLocaleString('zh-CN'), ...vars };
    const finalTitle = this.render(conf.customTitleTemplate, title, allVars);
    const finalText = this.render(conf.customContentTemplate, text, allVars);

    const key = channel + '|' + (dedupeKey || (finalTitle + '|' + finalText));
    if (dedupeSec) {
      const lastAt = this.last.get(key) || 0;
      if (Date.now() - lastAt < dedupeSec * 1000) return { ok: false, skipped: true, error: '重复通知已抑制' };
      this.last.set(key, Date.now());
    }

    try {
      await this.dispatch(channel, target, conf.secret || '', finalTitle, finalText);
      return { ok: true };
    } catch (e) {
      const msg = `${CHANNEL_NAME[channel]} 推送失败: ${e.message}`;
      this.logbus.push('Notify', msg, 'warning');
      return { ok: false, error: msg };
    }
  }

  async dispatch(channel, target, secret, title, text) {
    switch (channel) {
      case 'qywx': return this.sendQywx(target, title, text);
      case 'dingtalk': return this.sendDingtalk(target, secret, title, text);
      case 'feishu': return this.sendFeishu(target, secret, title, text);
      case 'serverchan': return this.sendServerChan(target, title, text);
      case 'pushplus': return this.sendPushPlus(target, title, text);
      case 'bark': return this.sendBark(target, title, text);
      case 'telegram': return this.sendTelegram(target, title, text);
      default: return this.sendWebhook(target, title, text);
    }
  }

  async postJson(url, payload) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch { /* 非 JSON 视为普通文本响应 */ }
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(raw || '').slice(0, 160)}`);
    return data === null ? raw : data;
  }

  // 通用 webhook：原样 POST {title,text,timestamp}
  async sendWebhook(url, title, text) {
    if (!/^https?:\/\//i.test(url)) throw new Error('Webhook 地址需以 http:// 或 https:// 开头');
    await this.postJson(url, { title, text, timestamp: new Date().toISOString() });
  }

  // 企业微信机器人
  async sendQywx(url, title, text) {
    if (!/^https?:\/\//i.test(url)) {
      throw new Error('需填写企业微信机器人的完整 Webhook 地址（https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...）');
    }
    const data = await this.postJson(url, { msgtype: 'text', text: { content: `${title}\n${text}` } });
    if (data && typeof data === 'object' && data.errcode) {
      throw new Error(`errcode=${data.errcode} ${data.errmsg || ''}`.trim());
    }
  }

  // 钉钉机器人（支持加签）
  async sendDingtalk(url, secret, title, text) {
    let target = url;
    if (!/^https?:\/\//i.test(target)) {
      target = `https://oapi.dingtalk.com/robot/send?access_token=${encodeURIComponent(target)}`;
    }
    if (secret) {
      const ts = Date.now();
      const sign = crypto.createHmac('sha256', secret).update(`${ts}\n${secret}`).digest('base64');
      target += (target.includes('?') ? '&' : '?') + `timestamp=${ts}&sign=${encodeURIComponent(sign)}`;
    }
    const data = await this.postJson(target, {
      msgtype: 'markdown',
      markdown: { title, text: `### ${title}\n\n${text}` },
    });
    if (data && typeof data === 'object' && data.errcode) {
      throw new Error(`errcode=${data.errcode} ${data.errmsg || ''}`.trim());
    }
  }

  // 飞书 / Lark 机器人（支持签名校验）
  async sendFeishu(url, secret, title, text) {
    if (!/^https?:\/\//i.test(url)) {
      throw new Error('需填写飞书机器人的完整 Webhook 地址（https://open.feishu.cn/open-apis/bot/v2/hook/...）');
    }
    const payload = { msg_type: 'text', content: { text: `${title}\n${text}` } };
    if (secret) {
      const ts = Math.floor(Date.now() / 1000);
      const sign = crypto.createHmac('sha256', secret).update(`${ts}\n${secret}`).digest('base64');
      payload.timestamp = String(ts);
      payload.sign = sign;
    }
    const data = await this.postJson(url, payload);
    if (data && typeof data === 'object') {
      const code = data.code !== undefined ? data.code : data.StatusCode;
      if (code) throw new Error(`code=${code} ${data.msg || data.StatusMessage || ''}`.trim());
    }
  }

  // Server 酱 Turbo：SendKey 或完整地址
  async sendServerChan(target, title, text) {
    const url = /^https?:\/\//i.test(target)
      ? target
      : `https://sctapi.ftqq.com/${encodeURIComponent(target)}.send`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ title, desp: text }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} ${raw.slice(0, 160)}`);
    let data = null;
    try { data = JSON.parse(raw); } catch { /* ignore */ }
    if (data && typeof data === 'object' && data.code !== undefined && Number(data.code) !== 0) {
      throw new Error(`code=${data.code} ${data.message || data.info || ''}`.trim());
    }
  }

  // PushPlus：token
  async sendPushPlus(token, title, text) {
    const data = await this.postJson('https://www.pushplus.plus/send', {
      token,
      title,
      content: String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>'),
      template: 'html',
    });
    if (data && typeof data === 'object' && Number(data.code) !== 200) {
      throw new Error(`code=${data.code} ${data.msg || ''}`.trim());
    }
  }

  // Bark：完整地址或 Key
  async sendBark(target, title, text) {
    const url = /^https?:\/\//i.test(target) ? target.replace(/\/+$/, '') : `https://api.day.app/${encodeURIComponent(target)}`;
    const data = await this.postJson(url, { title, body: text, group: 'TeleAgent' });
    if (data && typeof data === 'object' && data.code !== undefined && Number(data.code) !== 200) {
      throw new Error(`code=${data.code} ${data.message || ''}`.trim());
    }
  }

  // Telegram：BotToken@chatId
  async sendTelegram(target, title, text) {
    const at = target.lastIndexOf('@');
    if (at <= 0) throw new Error('请按 BotToken@chatId 的格式填写，例如 123456:ABC-DEF@123456789');
    const botToken = target.slice(0, at).trim();
    const chatId = target.slice(at + 1).trim();
    const data = await this.postJson(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      chat_id: chatId,
      text: `${title}\n${text}`,
      disable_web_page_preview: true,
    });
    if (data && typeof data === 'object' && data.ok === false) {
      throw new Error(data.description || 'Telegram 返回 ok=false');
    }
  }
}

Notifier.EVENT_TYPES = EVENT_TYPES;

module.exports = Notifier;
