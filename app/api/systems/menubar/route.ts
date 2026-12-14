import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const dynamic = 'force-dynamic';

/** Streams a gzip tarball of the StudioMonitor macOS menu bar app + source (tailnet-only). */
export async function GET() {
  const dir = join(process.cwd(), 'menubar');
  const items = ['StudioMonitor.swift', 'build.sh', ...(existsSync(join(dir, 'StudioMonitor.app')) ? ['StudioMonitor.app'] : [])];
  if (!existsSync(join(dir, 'StudioMonitor.swift'))) {
    return Response.json({ error: 'Menu bar source not found' }, { status: 404 });
  }
  const buf = await new Promise<Buffer | null>((res) => {
    execFile('/usr/bin/tar', ['-czf', '-', '-C', dir, ...items], { encoding: 'buffer', maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
      res(err ? null : (stdout as unknown as Buffer));
    });
  });
  if (!buf) return Response.json({ error: 'Failed to package StudioMonitor' }, { status: 500 });
  return new Response(new Uint8Array(buf), {
    headers: {
      'Content-Type': 'application/gzip',
      'Content-Disposition': 'attachment; filename="StudioMonitor.tar.gz"',
      'Cache-Control': 'private, no-store',
    },
  });
}
