import worker from "./.open-next/worker.js";

export default {
  fetch: worker.fetch.bind(worker),
  async scheduled(_controller, env, ctx) {
    const url = new URL("/api/cron", env.APP_URL);
    const response = await worker.fetch(
      new Request(url, { headers: { Authorization: `Bearer ${env.CRON_SECRET}` } }),
      env,
      ctx,
    );
    if (!response.ok) throw new Error(`Cron endpoint returned HTTP ${response.status}`);
    await response.body?.cancel();
  },
};
