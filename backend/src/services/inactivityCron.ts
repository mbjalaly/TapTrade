// @ts-ignore - node-cron doesn't have type declarations
import cron from 'node-cron';
import supabase from './supabaseClient';

const INACTIVITY_DAYS = 14;
const PAGE = 1000;   // Supabase returns at most 1000 rows per request
const CHUNK = 200;   // keep id lists short so the request URL stays small

async function deactivateInactiveProducts(): Promise<void> {
  const cutoffISO = new Date(Date.now() - INACTIVITY_DAYS * 24 * 60 * 60 * 1000).toISOString();
  console.log(`[InactivityCron] Running check — cutoff date: ${cutoffISO}`);

  // Step 1: users not active for 14+ days (any signed-in request counts, see C6 in taptrade.ts).
  // Users with no last_active_at are never paused.
  const inactiveUserIds: string[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('users')
      .select('id')
      .lt('last_active_at', cutoffISO)
      .order('id')
      .range(from, from + PAGE - 1);

    if (error) {
      console.error('[InactivityCron] Error fetching inactive users:', error.message);
      return;
    }
    inactiveUserIds.push(...(data ?? []).map((u: any) => String(u.id)));
    if (!data || data.length < PAGE) break;
  }

  if (inactiveUserIds.length === 0) {
    console.log('[InactivityCron] No inactive users — nothing to do.');
    return;
  }

  // Step 2: pause their active products (they come back automatically when the user returns)
  let count = 0;
  for (let i = 0; i < inactiveUserIds.length; i += CHUNK) {
    const ids = inactiveUserIds.slice(i, i + CHUNK);
    const { data, error } = await supabase
      .from('products')
      .update({ status: 'inactive' })
      .eq('status', 'active')
      .in('user_id', ids)
      .select('id');

    if (error) {
      console.error('[InactivityCron] Error deactivating products:', error.message);
      return;
    }
    count += data?.length ?? 0;
  }

  console.log(`[InactivityCron] Deactivated ${count} product(s); ${inactiveUserIds.length} user(s) inactive for ${INACTIVITY_DAYS}+ days.`);
}

export function startInactivityCron(): void {
  // Testing only: set INACTIVITY_RUN_ON_START=true (staging variables) to run once at startup
  const env = (globalThis as any).process?.env ?? {};
  if (env.INACTIVITY_RUN_ON_START === 'true') {
    deactivateInactiveProducts().catch((err) => console.error('[InactivityCron] Unexpected error:', err));
  }
  // Run daily at 03:00 UTC
  cron.schedule('0 3 * * *', () => {
    deactivateInactiveProducts().catch((err) => {
      console.error('[InactivityCron] Unexpected error:', err);
    });
  });

  console.log('[InactivityCron] Scheduled daily at 03:00 UTC');
}
