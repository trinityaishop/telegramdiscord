import { container } from "../../../server/container";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const [jobs] = await container().db.query<{ backlog: number; dead: number }>(
      `select count(*) filter (where status = 'queued' and run_at < now() - interval '5 minutes')::int as backlog,
              count(*) filter (where status = 'dead')::int as dead from jobs`,
    );
    const healthy = jobs.backlog === 0;
    return Response.json({ ok: healthy, ...jobs }, { status: healthy ? 200 : 503 });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    console.error("database.health_failed", {
      code: typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : "UNKNOWN",
    });
    return Response.json({ ok: false, db: "unreachable" }, { status: 503 });
  }
}
