// 定时备份：把配置导出成 teleagent-backup-<日期>-<时间>.json 上传到 WebDAV 目录，可按份数清理
'use strict';

const Backup = require('./backup');
const WebDAV = require('./webdav');

const FILE_RE = /^teleagent-backup-\d{8}-\d{6}\.json$/;
const TICK_MS = 20000;

function pad(n) {
  return String(n).padStart(2, '0');
}

// 8 位日期 + 6 位时分秒，统一所有导出文件名
function backupFileName(now = new Date()) {
  return `teleagent-backup-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.json`;
}

function clamp(v, min, max, def) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function daysInMonth(year, monthIndex) {
  return new Date(year, monthIndex + 1, 0).getDate();
}

// 下一次触发时间：daily/weekly/monthly/yearly + 第 X 天 + hh:mm:ss
function computeNext(from, sch = {}) {
  const freq = ['daily', 'weekly', 'monthly', 'yearly'].includes(sch.freq) ? sch.freq : 'daily';
  const hour = clamp(sch.hour, 0, 23, 3);
  const minute = clamp(sch.minute, 0, 59, 0);
  const second = clamp(sch.second, 0, 59, 0);
  const dayOfMonth = clamp(sch.dayOfMonth, 1, 31, 1);
  const month = clamp(sch.month, 1, 12, 1);
  const weekday = clamp(sch.weekday, 1, 7, 1); // 1=周一 … 7=周日
  if (freq === 'daily') {
    const cand = new Date(from.getFullYear(), from.getMonth(), from.getDate(), hour, minute, second, 0);
    if (cand > from) return cand;
    return new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1, hour, minute, second, 0);
  }
  if (freq === 'weekly') {
    const cur = from.getDay() === 0 ? 7 : from.getDay();
    let diff = (weekday - cur + 7) % 7;
    const today = new Date(from.getFullYear(), from.getMonth(), from.getDate(), hour, minute, second, 0);
    if (diff === 0 && today <= from) diff = 7;
    return new Date(from.getFullYear(), from.getMonth(), from.getDate() + diff, hour, minute, second, 0);
  }
  if (freq === 'monthly') {
    for (let i = 0; i < 14; i += 1) {
      const y = from.getFullYear();
      const m = from.getMonth() + i;
      const day = Math.min(dayOfMonth, daysInMonth(y, m));
      const cand = new Date(y, m, day, hour, minute, second, 0);
      if (cand > from) return cand;
    }
    return new Date(from.getFullYear(), from.getMonth() + 1, dayOfMonth, hour, minute, second, 0);
  }
  for (let i = 0; i < 5; i += 1) {
    const y = from.getFullYear() + i;
    const m = month - 1;
    const cand = new Date(y, m, Math.min(dayOfMonth, daysInMonth(y, m)), hour, minute, second, 0);
    if (cand > from) return cand;
  }
  return new Date(from.getFullYear() + 1, month - 1, dayOfMonth, hour, minute, second, 0);
}

class BackupJob {
  constructor(ctx) {
    this.store = ctx.store;
    this.logbus = ctx.logbus;
    this.notifier = ctx.notifier;
    this.nextAt = null;
    this.running = false;
    this.timer = null;
  }

  get cfg() {
    const s = this.store.settings || {};
    if (!s.backup) s.backup = {};
    return s.backup;
  }

  auth() {
    // WebDAV 密码落盘前用主密钥加密，这里解回来
    return { user: this.cfg.username || '', pass: this.store.decrypt(this.cfg.password || '') };
  }

  start() {
    if (this.timer) return;
    this.nextAt = this.cfg.enabled ? computeNext(new Date(), this.cfg.schedule) : null;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref();
  }

  tick() {
    try {
      if (!this.cfg.enabled) { this.nextAt = null; return; }
      if (!this.nextAt) this.nextAt = computeNext(new Date(), this.cfg.schedule);
      if (Date.now() < this.nextAt.getTime()) return;
      this.nextAt = computeNext(new Date(), this.cfg.schedule);
      this.run('scheduled').catch(() => {});
    } catch (e) {
      this.logbus.push('Backup', `定时备份调度异常: ${e.message}`, 'error');
    }
  }

  status() {
    const cfg = this.cfg;
    return {
      enabled: !!cfg.enabled,
      url: cfg.url || '',
      username: cfg.username || '',
      passwordSet: !!cfg.password,
      dir: cfg.dir || '',
      plain: !!cfg.plain,
      keep: Number.isFinite(Number(cfg.keep)) ? Number(cfg.keep) : 30,
      schedule: { ...(cfg.schedule || {}) },
      lastRunAt: cfg.lastRunAt || '',
      lastFile: cfg.lastFile || '',
      lastResult: cfg.lastResult || '',
      nextRunAt: cfg.enabled && this.nextAt ? this.nextAt.toISOString() : '',
    };
  }

  async run(trigger = 'manual') {
    if (this.running) throw new Error('上一次备份还在进行中');
    const cfg = this.cfg;
    if (!cfg.url) throw new Error('未配置 WebDAV 地址');
    this.running = true;
    this.logbus.push('Backup', `开始${trigger === 'scheduled' ? '定时' : '手动'}备份：上传到 ${cfg.url}${cfg.dir || ''}`);
    try {
      const data = Backup.buildExport(this.store, { plain: !!cfg.plain });
      const name = backupFileName();
      const content = JSON.stringify(data, null, 2);
      const dirUrl = await WebDAV.ensureDir(cfg.url, cfg.dir, this.auth());
      await WebDAV.upload(dirUrl, name, content, this.auth());
      const keep = clamp(cfg.keep, 1, 500, 30);
      let removed = 0;
      try {
        const files = (await WebDAV.listDir(dirUrl, this.auth())).filter((f) => FILE_RE.test(f)).sort();
        for (const f of files.slice(0, Math.max(0, files.length - keep))) {
          await WebDAV.remove(dirUrl, f, this.auth());
          removed += 1;
        }
      } catch (e) {
        this.logbus.push('Backup', `清理旧备份失败（不影响本次上传）: ${e.message}`, 'warning');
      }
      const sizeKb = (Buffer.byteLength(content) / 1024).toFixed(1);
      cfg.lastRunAt = new Date().toISOString();
      cfg.lastFile = name;
      cfg.lastResult = `成功：${name}（${sizeKb} KB${removed ? `，清理 ${removed} 份旧备份` : ''}）`;
      this.store.save();
      this.logbus.push('Backup', `备份完成：${name}（${sizeKb} KB）`, 'success');
      if (this.notifier && this.notifier.event) {
        this.notifier.event('backupOk', '配置备份已上传',
          `文件：${name}\n大小：${sizeKb} KB\n目录：${cfg.url}${cfg.dir || ''}\n时间：${new Date().toLocaleString('zh-CN')}`,
          { dedupeSec: 0 });
      }
      return { ok: true, file: name, size: Number(sizeKb), removed, dirUrl };
    } catch (e) {
      cfg.lastRunAt = new Date().toISOString();
      cfg.lastResult = `失败：${e.message}`;
      this.store.save();
      this.logbus.push('Backup', `备份失败: ${e.message}`, 'error');
      if (this.notifier && this.notifier.event) {
        this.notifier.event('backupFail', '配置备份失败',
          `原因：${e.message}\n目录：${cfg.url}${cfg.dir || ''}\n时间：${new Date().toLocaleString('zh-CN')}`,
          { dedupeSec: 1800 });
      }
      throw e;
    } finally {
      this.running = false;
    }
  }
}

module.exports = { BackupJob, computeNext, backupFileName, FILE_RE };
