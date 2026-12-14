import { z } from 'zod';
import { appendFile } from 'node:fs/promises';
import { homeEnv } from '@/lib/home-env.mjs';
import { homeConfig } from '@/lib/home-config.mjs';

export const project = z.object({ id: z.number(), title: z.string(), is_archived: z.boolean().optional(), parent_project_id: z.number().optional() });
const label = z.object({ title: z.string(), hex_color: z.string().optional().default('') });
const user = z.object({ username: z.string(), name: z.string().optional().default('') });
export const task = z.object({
  id: z.number(), identifier: z.string().optional().default(''), index: z.number().optional(), title: z.string(), done: z.boolean(),
  due_date: z.string().nullable().optional(), percent_done: z.number().optional().default(0), priority: z.number().optional().default(0),
  labels: z.array(label).nullable().optional(), assignees: z.array(user).nullable().optional(),
});

/** The only HTTP verb this adapter can send is GET. Each request is logged. */
export async function vget<S extends z.ZodTypeAny>(path: string, schema: S, signal: AbortSignal): Promise<z.output<S>> {
  const { VIKUNJA_API_TOKEN: token, VIKUNJA_URL: base } = homeEnv();
  if (!token || !base) throw new Error('Vikunja token missing from ~/.config/home-dashboard/env');
  const res = await fetch(base + path, { method: 'GET', headers: { Authorization: `Bearer ${token}` }, signal, cache: 'no-store' });
  appendFile(homeConfig.loadLog, JSON.stringify({ at: new Date().toISOString(), source: 'vikunja', method: 'GET', path, status: res.status }) + '\n').catch(() => {});
  if (!res.ok) throw new Error(`Vikunja ${path} answered ${res.status}`);
  return schema.parse(await res.json());
}
