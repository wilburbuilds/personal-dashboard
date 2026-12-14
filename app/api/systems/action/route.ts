import { z } from 'zod';
import { validOrigin } from '@/lib/request-origin';
import { restartStudioService, signalStudioProcess } from '@/lib/sources/studio-monitor.mjs';

export const dynamic = 'force-dynamic';

const actionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('restart-service'),
    serviceId: z.string().regex(/^[a-z0-9-]+$/),
  }),
  z.object({
    action: z.literal('signal-process'),
    pid: z.number().int().positive(),
    signal: z.literal('SIGTERM').default('SIGTERM'),
  }),
]);

export async function POST(request: Request) {
  if (!validOrigin(request)) {
    return Response.json({ ok: false, error: 'Invalid origin' }, { status: 403 });
  }
  if (process.env.HD_DEMO === '1') {
    return Response.json({ ok: false, error: 'Actions are disabled in demo mode' }, { status: 403 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsed = actionSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ ok: false, error: 'Invalid action payload' }, { status: 400 });
  }
  const data = parsed.data;
  if (data.action === 'restart-service') {
    const res = await restartStudioService(data.serviceId);
    return Response.json(res, { status: res.ok ? 200 : 400 });
  }
  const res = await signalStudioProcess(data.pid, data.signal);
  return Response.json(res, { status: res.ok ? 200 : 400 });
}
