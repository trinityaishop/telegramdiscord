import { beatAgeMinutes, claimStaleAlert, isStale, STALE_MINUTES } from "../../../domain/heartbeat";
import { container } from "../../../server/container";

export const dynamic = "force-dynamic";

// Point an external uptime monitor at this URL (every 1–5 minutes). It fails when the database
// is unreachable, jobs are overdue, or the cron has stopped, and it alerts admins once an hour.
export async function GET() {
  try {
    const c = container();
    const [jobs] = await c.db.query<{ backlog: number; dead: number }>(
      `select count(*) filter (where status = 'queued' and run_at < now() - interval '5 minutes')::int as backlog,
              count(*) filter (where status = 'dead')::int as dead from jobs`,
    );
    const age = await beatAgeMinutes(c.db);
    const cronStale = isStale(age);
    if (cronStale && (await claimStaleAlert(c.db))) {
      const text = `🚨 The scheduler has not run for ${Math.round(age ?? 0)} minutes (limit ${STALE_MINUTES}). Posts, deliveries and retries are paused. Check the Cloudflare cron trigger and CRON_SECRET.`;
      await Promise.allSettled(c.cfg.ADMIN_IDS.map((id) => c.tg.send(id, text)));
    }
    const healthy = jobs.backlog === 0 && !cronStale;
    return Response.json({ ok: healthy, ...jobs, cronAgeMinutes: age === null ? null : Math.round(age) }, { status: healthy ? 200 : 503 });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    console.error("database.health_failed", {
      code: typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : "UNKNOWN",
    });
    return Response.json({ ok: false, db: "unreachable" }, { status: 503 });
  }
}
