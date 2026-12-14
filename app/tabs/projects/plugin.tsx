import { SquareKanban } from 'lucide-react';
import type { TabPlugin } from '../types';
import { ok } from '../types';
import { homeConfig } from '@/lib/home-config.mjs';
import { loadOverview, type Overview } from '@/lib/sources/vikunja-projects';
import { readTodos, type Todos } from '@/lib/sources/todos';
import ProjectsView from './view';

export type ProjectsData = Overview & { todos: Todos; offline?: string | null };

let vikunjaFailAt = 0;

async function safeOverview(signal: AbortSignal): Promise<Overview & { offline?: string | null }> {
  // Short-circuit for 30s after a connection failure so /t/projects renders immediately.
  if (vikunjaFailAt && Date.now() - vikunjaFailAt < 30_000) {
    return { projects: [], publicURL: homeConfig.vikunja.publicURL, offline: 'Vikunja is not running on this machine.' };
  }
  try {
    const fastSignal = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
    const data = await loadOverview(fastSignal);
    vikunjaFailAt = 0;
    return { ...data, offline: null };
  } catch (e) {
    vikunjaFailAt = Date.now();
    const msg = e instanceof Error ? e.message : '';
    const offline = /token missing/i.test(msg)
      ? 'Vikunja is not configured.'
      : 'Vikunja is offline — showing Apple Reminders below.';
    return { projects: [], publicURL: homeConfig.vikunja.publicURL, offline };
  }
}

const projects: TabPlugin<ProjectsData> = {
  id: 'projects', title: 'Projects', icon: SquareKanban, order: 2, status: 'live', refreshSeconds: 120,
  async load({ signal }) {
    const [overview, todos] = await Promise.all([safeOverview(signal), readTodos()]);
    return ok({ ...overview, todos });
  },
  View: ProjectsView,
  settings: {
    title: 'To-dos',
    description: 'The read-only to-do list on Projects and “Due today” on Today.',
    fields: [
      { key: 'todos.excludeLists', label: 'Hide Reminders lists', help: 'List names to leave out, e.g. a work list.', type: 'tags' },
      { key: 'todos.vikunja', label: 'Include Vikunja tasks', type: 'toggle' },
    ],
  },
};
export default projects;
