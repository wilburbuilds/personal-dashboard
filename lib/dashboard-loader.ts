import { readHeadlineSource } from '@/lib/headline-source';
import { readXTrends } from '@/lib/x-trends.mjs';
import { readWorkoutSource } from '@/lib/workout.mjs';
import { readWorkouts } from '@/lib/workouts.mjs';
import { homeConfig } from '@/lib/home-config.mjs';
import { readWeatherSource } from '@/lib/weather';
import { readHealthSource } from '@/lib/health.mjs';
import { readCalendarSource } from '@/lib/calendar.mjs';
import { readGmailSources } from '@/lib/gmail.mjs';
import { applyOvernightCuration, CURATION_RECORD_ID } from '@/lib/overnight-curate.mjs';
import {
  applyHeadlinesCuration,
  HEADLINES_CURATION_RECORD_ID,
  readMorningBriefHeadlines,
} from '@/lib/headlines-curate.mjs';
import { homeRooms } from '@/lib/homekit.mjs';
import { readRecord } from '@/lib/dashboard-store';
import { emptySnapshot, type Preferences, type Snapshot } from '@/lib/dashboard';
import { readPrefs } from '@/lib/prefs';
import { isDemo, demoDashboard } from '@/lib/demo/fixtures.mjs';
import { cachedSwr, invalidateCache, peekCache } from '@/lib/cache.mjs';

export type DashboardPayload = {
  snapshot: Snapshot;
  homeRooms: ReturnType<typeof homeRooms>;
  preferences: Preferences;
  workout: Awaited<ReturnType<typeof readWorkoutSource>>;
  tonight: { title: string; time: string | null; duration: number[] | null } | null;
  xTrends: Awaited<ReturnType<typeof readXTrends>>;
};

const CACHE_KEY = 'dashboard:payload';

async function buildDashboardPayload(): Promise<DashboardPayload> {
  if (isDemo()) {
    return { ...(demoDashboard() as Omit<DashboardPayload, 'xTrends'>), xTrends: await readXTrends() };
  }
  const [snapshotRaw, preferences] = await Promise.all([readRecord('snapshot'), readPrefs()]);
  const snapshot: Snapshot = snapshotRaw ?? emptySnapshot();

  const [
    health,
    weather,
    headlinesRss,
    calendar,
    gmail,
    overnightCuration,
    headlinesCuration,
    vaultHeadlines,
    workout,
    program,
    xTrends,
  ] = await Promise.all([
    readHealthSource(),
    readWeatherSource(preferences.city),
    readHeadlineSource(),
    readCalendarSource(),
    readGmailSources(),
    readRecord(CURATION_RECORD_ID),
    readRecord(HEADLINES_CURATION_RECORD_ID),
    readMorningBriefHeadlines(),
    readWorkoutSource(),
    readWorkouts(homeConfig.health.vault).catch(() => null),
    readXTrends(),
  ]);

  const tonight = program?.tonight
    ? { title: program.tonight.title, time: program.tonight.time ?? null, duration: program.tonight.duration ?? null }
    : null;

  snapshot.sources.health = health;
  snapshot.sources.weather = weather;
  snapshot.sources.headlines = applyHeadlinesCuration(
    headlinesRss ?? { status: 'error', updatedAt: null, note: 'Headlines unavailable.', items: [] },
    { vault: vaultHeadlines, record: headlinesCuration }
  );
  snapshot.sources.calendar = calendar;
  snapshot.sources.overnight = applyOvernightCuration(gmail.overnight, overnightCuration);
  snapshot.sources.followups = gmail.followups;

  const rooms = homeRooms();
  snapshot.sources.home = rooms.length
    ? {
        status: rooms.some((r) => r.stale) ? 'error' : 'ready',
        updatedAt: rooms.map((r) => r.observedAt).sort().at(-1) ?? null,
        note: rooms.some((r) => r.stale)
          ? 'Some room readings are more than an hour old.'
          : 'HomePod sensors · saved on your Mac Studio',
        items: [],
      }
    : {
        status: 'unconnected',
        updatedAt: null,
        note: 'Receiver ready. Waiting for your first HomePod reading.',
        items: [],
      };

  return { snapshot, homeRooms: rooms, preferences, workout, tonight, xTrends };
}

/** SWR cached dashboard payload (fresh 45s, serves stale up to 10m while refreshing in background). */
export function loadDashboardPayload(force = false): Promise<DashboardPayload> {
  if (force) invalidateCache(CACHE_KEY);
  return cachedSwr(CACHE_KEY, { ttlMs: 45_000, staleMs: 10 * 60_000 }, buildDashboardPayload);
}

/** Instant peek without blocking (used by Today SSR when already warm). */
export function peekDashboardPayload(): DashboardPayload | undefined {
  return peekCache<DashboardPayload>(CACHE_KEY);
}

export function invalidateDashboardCache() {
  invalidateCache(CACHE_KEY);
}
