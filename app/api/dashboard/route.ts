import { validOrigin } from '@/lib/request-origin';
import { saveRecord } from '@/lib/dashboard-store';
import { snapshotSchema } from '@/lib/dashboard';
import { invalidateDashboardCache, loadDashboardPayload } from '@/lib/dashboard-loader';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  const force = new URL(request.url).searchParams.get('force') === '1';
  try {
    return Response.json(await loadDashboardPayload(force), { headers });
  } catch {
    return Response.json(
      { error: 'Your dashboard could not be loaded. Try again shortly.' },
      { status: 503, headers }
    );
  }
}

// The production server binds to localhost and validates Host and Origin.
// Local automation may write without a browser Origin header.
export async function PUT(request: Request) {
  if (!validOrigin(request, true))
    return Response.json({ error: 'Invalid origin' }, { status: 403, headers });
  try {
    const body = await request.text();
    if (body.length > 100000)
      return Response.json({ error: 'Update too large' }, { status: 413, headers });
    const parsed = snapshotSchema.safeParse(JSON.parse(body));
    if (!parsed.success)
      return Response.json(
        { error: 'Invalid dashboard snapshot', details: parsed.error.flatten() },
        { status: 400, headers }
      );
    await saveRecord('snapshot', parsed.data);
    invalidateDashboardCache();
    return Response.json({ saved: true, date: parsed.data.date }, { headers });
  } catch {
    return Response.json({ error: 'Update could not be saved.' }, { status: 503, headers });
  }
}
