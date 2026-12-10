import type { ComponentManifest, SubsystemManifest } from '../../../../packages/protocols/client/extensions-contract';
import { saveComponent, saveSubsystem } from '../store';

export const INVESTMENT_SUMMARY_COMPONENT: ComponentManifest = {
  schemaVersion: 1,
  kind: 'component',
  id: 'investment-daily-summary',
  version: 1,
  enabled: true,
  tier: 'tier1_hot',
  title: '今日投资情况卡片',
  description: '用于 Bot 汇总展示持仓总览、当日盈亏及近 90 天收益曲线',
  renderer: 'sandboxed_web',
  triggerHints: ['今日投资情况', '投资汇总', '过去三个月投资', 'investment summary'],
  propsSchema: {
    type: 'object',
    properties: {
      totalValue: { type: 'number' },
      dailyPnL: { type: 'number' },
      positions: { type: 'array' },
    },
  },
  styleTokens: {
    accent: '#6366f1',
    positive: '#22c55e',
    negative: '#ef4444',
  },
  template: `<div style="padding:12px;border-radius:10px;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.03)">
  <div style="font-size:12px;opacity:.75;margin-bottom:6px">投资汇总快照</div>
  <pre style="margin:0;font-size:11.5px;white-space:pre-wrap">{{PAYLOAD}}</pre>
</div>`,
  updatedAt: '2026-12-10T00:00:00.000Z',
};

export const INVESTMENT_SUBSYSTEM_MANIFEST: SubsystemManifest = {
  schemaVersion: 1,
  kind: 'subsystem',
  id: 'investment-tracker',
  version: 1,
  enabled: true,
  tier: 'tier1_hot',
  title: '投资管理子系统',
  description: '管理持仓与交易记录，支持 90 天聚合查询、Bot 直接检索与主工作区浏览',
  permissions: {
    storageScope: 'isolated_sqlite',
    allowedCapabilities: ['finance.quote'],
    allowNetwork: false,
  },
  migrations: [
    {
      version: 1,
      description: 'Initialize investment_entries table',
      sql: `CREATE TABLE IF NOT EXISTS investment_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        asset_type TEXT NOT NULL DEFAULT 'equity',
        action TEXT NOT NULL,
        amount REAL NOT NULL,
        currency TEXT NOT NULL DEFAULT 'USD',
        recorded_at TEXT NOT NULL,
        note TEXT DEFAULT ''
      );`,
    },
  ],
  actions: [
    {
      name: 'record_entry',
      description: '记录一笔买入、卖出或估值快照',
      readOnly: false,
      inputSchema: {
        type: 'object',
        required: ['symbol', 'action', 'amount', 'recorded_at'],
      },
      sqlTemplate:
        'INSERT INTO investment_entries (symbol, asset_type, action, amount, currency, recorded_at, note) VALUES (?, ?, ?, ?, ?, ?, ?)',
    },
    {
      name: 'query_recent_summary',
      description: '按起止日期汇总各标的投资净额与记录次数（例如过去三个月）',
      readOnly: true,
      inputSchema: {
        type: 'object',
        required: ['sinceDate'],
      },
      sqlTemplate:
        'SELECT symbol, currency, COUNT(*) AS entry_count, SUM(amount) AS total_amount FROM investment_entries WHERE recorded_at >= ? GROUP BY symbol, currency ORDER BY total_amount DESC',
    },
    {
      name: 'list_entries',
      description: '列出最近投资流水记录',
      readOnly: true,
      inputSchema: { type: 'object' },
      sqlTemplate:
        'SELECT id, symbol, asset_type, action, amount, currency, recorded_at, note FROM investment_entries ORDER BY recorded_at DESC, id DESC LIMIT 100',
    },
  ],
  ui: {
    mode: 'sandboxed_web',
    entry: 'index.html',
  },
  linkedComponentIds: ['investment-daily-summary'],
  updatedAt: '2026-12-10T00:00:00.000Z',
};

export const INVESTMENT_SUBSYSTEM_HTML = `<div style="display:flex;flex-direction:column;gap:12px;">
  <div style="display:flex;justify-content:space-between;align-items:center;">
    <div>
      <div style="font-size:16px;font-weight:600;">投资管理子系统</div>
      <div style="font-size:12px;opacity:.7;">独立 SQLite 托管 · Bot 可直接检索过去三个月投资汇总</div>
    </div>
    <button id="refresh-btn"
      style="background:#6366f1;color:#fff;border:none;border-radius:6px;padding:6px 12px;font-size:12px;cursor:pointer;">
      刷新汇总
    </button>
  </div>
  <div id="summary-root" style="padding:12px;border-radius:10px;background:rgba(128,128,128,0.08);border:1px solid rgba(128,128,128,0.18);font-size:12px;">
    正在加载投资汇总...
  </div>
</div>
<script>
  async function loadSummary() {
    const root = document.getElementById('summary-root');
    if (!window.forge || typeof window.forge.invoke !== 'function') {
      root.textContent = '点击右上角“AI 调整功能”可随时新增指标、筛选器或图表，数据区自动快照保护。';
      return;
    }
    try {
      const since = new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const res = await window.forge.invoke('query_recent_summary', [since]);
      const rows = Array.isArray(res?.data) ? res.data : (Array.isArray(res) ? res : []);
      if (!rows.length) {
        root.textContent = '近 90 天暂无投资记录。可通过 Bot 或 record_entry 写入持仓流水。';
        return;
      }
      root.textContent = '';
      for (const row of rows) {
        const line = document.createElement('div');
        line.style.cssText = 'display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid rgba(128,128,128,0.15);';
        const left = document.createElement('span');
        left.textContent = row.symbol + ' (' + row.entry_count + ' 笔)';
        const right = document.createElement('strong');
        right.textContent = row.total_amount + ' ' + row.currency;
        line.appendChild(left);
        line.appendChild(right);
        root.appendChild(line);
      }
    } catch (err) {
      root.textContent = '加载失败：' + String(err?.message || err);
    }
  }
  document.getElementById('refresh-btn')?.addEventListener('click', loadSummary);
  loadSummary();
</script>`;

export function installInvestmentTrackerPreset(controllerHome?: string) {
  const component = saveComponent(INVESTMENT_SUMMARY_COMPONENT, controllerHome);
  const subsystem = saveSubsystem(
    INVESTMENT_SUBSYSTEM_MANIFEST,
    { 'index.html': INVESTMENT_SUBSYSTEM_HTML },
    controllerHome,
  );
  return { component, subsystem };
}
