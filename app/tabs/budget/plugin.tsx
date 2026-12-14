import { Wallet } from 'lucide-react';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { TabPlugin } from '../types';
import { ok, fail } from '../types';
import { homeConfig } from '@/lib/home-config.mjs';
import { buildBudgetView, ptDate } from '@/lib/budget/model.mjs';
import BudgetView from './view';

const cacheSchema = z.object({
  fetchedAt: z.string(), budgetName: z.string(),
  transactions: z.array(z.object({ date: z.string(), amount: z.number(), category: z.string(), account: z.string(), payee: z.string() })),
  budgets: z.record(z.record(z.number())),
  accounts: z.array(z.object({ name: z.string(), closed: z.boolean(), balance: z.number(), balance30: z.number() })),
});
const statusSchema = z.object({ ok: z.boolean(), error: z.string().optional(), finishedAt: z.string().optional() });

export type BudgetData = ReturnType<typeof buildBudgetView> & { actualURL: string; syncError: string | null; staleCache: boolean };

let memo: { key: string; data: BudgetData; fetchedAt: Date } | null = null;

const budget: TabPlugin<BudgetData> = {
  id: 'budget', title: 'Budget', icon: Wallet, order: 4, status: 'live', refreshSeconds: 300,
  async load({ now }) {
    const budgetFile = join(homeConfig.dataDir, 'budget.json');
    const statusFile = join(homeConfig.dataDir, 'budget-sync-status.json');
    const [bStat, sStat] = await Promise.all([stat(budgetFile).catch(() => null), stat(statusFile).catch(() => null)]);
    if (!bStat) {
      return fail(new Error('No Budget snapshot yet. The sync job writes one within 30 minutes of install, or press Sync now.'));
    }
    const cfgKey = `${homeConfig.budget.overThreshold}|${homeConfig.budget.billWindowDays}|${homeConfig.budget.fixedCategories.join(',')}`;
    const key = `${bStat.mtimeMs}|${sStat?.mtimeMs ?? 0}|${ptDate(now)}|${cfgKey}`;
    if (memo && memo.key === key) {
      const staleCache = now.getTime() - memo.fetchedAt.getTime() > 2 * homeConfig.actual.syncEverySeconds * 1000;
      return ok({ ...memo.data, staleCache }, memo.fetchedAt);
    }

    const [raw, statusRaw] = await Promise.all([readFile(budgetFile, 'utf8'), readFile(statusFile, 'utf8').catch(() => null)]);
    const cache = cacheSchema.parse(JSON.parse(raw));
    let syncError: string | null = null;
    if (statusRaw) {
      try {
        const s = statusSchema.parse(JSON.parse(statusRaw));
        if (!s.ok) syncError = s.error || 'Last sync failed';
      } catch {}
    }
    const view = buildBudgetView(cache, now, { ...homeConfig.budget, actualURL: homeConfig.actual.publicURL });
    const fetchedAt = new Date(cache.fetchedAt);
    const staleCache = now.getTime() - fetchedAt.getTime() > 2 * homeConfig.actual.syncEverySeconds * 1000;
    const data: BudgetData = { ...view, actualURL: homeConfig.actual.publicURL, syncError, staleCache };
    memo = { key, data, fetchedAt };
    return ok(data, fetchedAt);
  },
  View: BudgetView,
  settings: {
    description: 'Read-only view of Actual Budget.',
    fields: [
      { key: 'budget.overThreshold', label: 'Over-pace threshold', help: 'How far past pace a category goes before it turns red.', type: 'percent', min: 0, max: 0.5, step: 0.01 },
      { key: 'budget.fixedCategories', label: 'Bill categories', help: 'Fixed costs. Kept out of pace and tracked as bills.', type: 'tags' },
      { key: 'budget.billWindowDays', label: 'Remind about bills due within', type: 'number', min: 1, max: 31, step: 1, unit: 'days' },
    ],
  },
  attention: (d) => {
    const n = d.actions.filter((a) => a.tone === 'over' || a.tone === 'warn').length;
    return n ? { count: n, tone: d.actions.some((a) => a.tone === 'over') ? 'over' : 'warn' } : null;
  },
  summary: (d) => {
    const n = d.actions.filter((a) => a.tone === 'over' || a.tone === 'warn').length;
    if (n) return `${n} to act on`;
    return d.totals.target ? (d.totals.overPace > 0 ? `$${Math.round(d.totals.overPace / 100)} over pace` : 'On pace') : `$${Math.round(d.totals.spent / 100)} spent`;
  },
};
export default budget;
