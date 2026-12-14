import { readServiceLogs } from '@/lib/sources/studio-monitor.mjs';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const url = new URL(request.url);
  const serviceId = (url.searchParams.get('service') || '').trim();
  const lines = Number(url.searchParams.get('lines') || '80');
  if (!serviceId || !/^[a-z0-9-]+$/.test(serviceId)) {
    return Response.json({ ok: false, error: 'Invalid service id' }, { status: 400 });
  }
  const result = await readServiceLogs(serviceId, lines);
  return Response.json(result, {
    status: result.ok ? 200 : 404,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
