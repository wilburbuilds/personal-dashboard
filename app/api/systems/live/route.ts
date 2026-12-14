import { collectStudioSnapshot } from '@/lib/sources/studio-monitor.mjs';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const url = new URL(request.url);
  const force = url.searchParams.get('force') === '1';
  try {
    const snapshot = await collectStudioSnapshot({ force });
    return Response.json(snapshot, {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (e) {
    return Response.json(
      { error: e instanceof Error ? e.message : 'Failed to collect Studio metrics' },
      { status: 500 }
    );
  }
}
