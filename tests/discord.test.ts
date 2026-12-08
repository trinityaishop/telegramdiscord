import { PDFDocument } from "pdf-lib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db/client";
import { handleInteraction, type Interaction } from "../src/discord/interactions";
import { makeState, verifyState, exchangeCode } from "../src/discord/oauth";
import { createDiscordGateway, DiscordUnreachableError, linkButtons } from "../src/discord/rest";
import { snowflakeOf, upsertDiscordUser } from "../src/discord/users";
import { verifyInteractionSignature } from "../src/discord/verify";
import { addKeys, setProductAsset, upsertProduct } from "../src/domain/catalog";
import { purchase } from "../src/domain/orders";
import { buyVip, getMembership, isVipActive, processVipExpiries } from "../src/domain/vip";
import { getBalanceCents } from "../src/domain/users";
import { runWorker } from "../src/jobs/worker";
import nacl from "tweetnacl";
import { createTestDb, DISCORD_BUYER_ROLE, DISCORD_TOP_BUYER_ROLE, DISCORD_VIP_ROLE, fakeDiscord, fakeTelegram, KEY, log, makeDiscordUser, workerDeps } from "./helpers";

let db: Db;
beforeEach(async () => { db = await createTestDb(); });

const SNOW = "900000000000000123";
const interaction = (over: Partial<Interaction>): Interaction => ({ type: 2, member: { user: { id: SNOW, username: "wild", global_name: "Wild" } }, guild_id: "g", ...over });
const content = (r: object) => (r as { data?: { content?: string } }).data?.content ?? "";
const components = (r: object) => (r as { data?: { components?: { components: { custom_id?: string; url?: string; label: string }[] }[] } }).data?.components ?? [];

function iDeps(discord = fakeDiscord()) {
  return { db, cfg: discord.cfg as never, botUsername: "ShopBot", appUrl: "https://shop.test", log, onQueued: () => {}, _d: discord };
}

describe("interaction signature", () => {
  it("accepts a correctly signed body and rejects tampering", () => {
    const kp = nacl.sign.keyPair();
    const pub = Buffer.from(kp.publicKey).toString("hex");
    const ts = "1700000000";
    const body = JSON.stringify({ type: 1 });
    const sig = Buffer.from(nacl.sign.detached(new TextEncoder().encode(ts + body), kp.secretKey)).toString("hex");
    expect(verifyInteractionSignature(body, sig, ts, pub)).toBe(true);
    expect(verifyInteractionSignature(body + "x", sig, ts, pub)).toBe(false);
    expect(verifyInteractionSignature(body, sig, "1700000001", pub)).toBe(false);
    expect(verifyInteractionSignature(body, "zz", ts, pub)).toBe(false);
  });
});

describe("OAuth", () => {
  it("round-trips signed state and rejects a mismatch", () => {
    const { state, cookie } = makeState("secret".repeat(6), "/wallet");
    expect(verifyState("secret".repeat(6), state, cookie)).toEqual({ next: "/wallet" });
    expect(verifyState("secret".repeat(6), state, "wrong")).toBeNull();
    expect(verifyState("other".repeat(7), state, cookie)).toBeNull();
    // open-redirect protection in the state payload
    const bad = makeState("secret".repeat(6), "//evil.com");
    expect(verifyState("secret".repeat(6), bad.state, bad.cookie)).toEqual({ next: "/" });
  });

  it("exchanges a code for the user profile", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "tok", token_type: "Bearer" })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: SNOW, username: "wild", global_name: "Wild" })));
    const profile = await exchangeCode("app", "secret", "code", "https://shop.test/cb", fetchMock);
    expect(profile.id).toBe(SNOW);
    expect(fetchMock.mock.calls[1][1].headers.authorization).toBe("Bearer tok");
  });
});

describe("identity", () => {
  it("mints a stable safe-integer surrogate id and maps back to the snowflake", async () => {
    const u1 = await upsertDiscordUser(db, { id: SNOW, username: "a" });
    const u2 = await upsertDiscordUser(db, { id: SNOW, username: "a2" });
    expect(u1.id).toBe(u2.id);
    expect(Number.isSafeInteger(u1.id)).toBe(true);
    expect(u1.platform).toBe("discord");
    expect(await snowflakeOf(db, u1.id)).toBe(SNOW);
  });
});

describe("interaction router", () => {
  async function seed() {
    const p = await upsertProduct(db, { sku: "win", kind: "key", title_en: "Windows", title_es: "Windows", description_en: "", description_es: "", price_cents: 1000, course_chat_id: null, image_url: null });
    await addKeys(db, "win", ["K1", "K2"], KEY);
    return p;
  }

  it("/shop lists products with buy buttons", async () => {
    await seed();
    const r = await handleInteraction(interaction({ data: { name: "shop" } }), iDeps());
    expect(content(r)).toContain("Windows");
    expect(components(r)[0].components[0].custom_id).toMatch(/^buy:/);
  });

  it("buy button purchases from balance and confirms", async () => {
    const p = await seed();
    await makeDiscordUser(db, SNOW, 5000);
    const r = await handleInteraction(interaction({ type: 3, data: { custom_id: `buy:${p.id}` } }), iDeps());
    expect(content(r)).toContain("Check your DMs");
    expect(await getBalanceCents(db, (await upsertDiscordUser(db, { id: SNOW })).id)).toBe(4000);
  });

  it("/buy by name short-circuits when balance is too low and offers top-up", async () => {
    await seed();
    await makeDiscordUser(db, SNOW, 100);
    const r = await handleInteraction(interaction({ data: { name: "buy", options: [{ name: "product", value: "windows" }] } }), iDeps());
    expect(content(r)).toMatch(/balance|short/i);
    expect(components(r)[0].components[0].url).toContain("/auth?t=");
  });

  it("/redeem validates a coupon and offers a confirm button carrying the code", async () => {
    const p = await seed();
    await makeDiscordUser(db, SNOW, 5000);
    await db.query("insert into coupons(code, percent) values ('SAVE50', 50)");
    const r = await handleInteraction(interaction({ data: { name: "redeem", options: [{ name: "code", value: "SAVE50" }, { name: "product", value: "win" }] } }), iDeps());
    expect(content(r)).toContain("$5.00");
    expect(components(r)[0].components[0].custom_id).toBe(`buy:${p.id}:SAVE50`);
    // confirming applies the discount
    const r2 = await handleInteraction(interaction({ type: 3, data: { custom_id: `buy:${p.id}:SAVE50` } }), iDeps());
    expect(content(r2)).toContain("✅");
    expect(await getBalanceCents(db, (await upsertDiscordUser(db, { id: SNOW })).id)).toBe(4500);
  });

  it("/vip shows plans and a plan button activates VIP", async () => {
    await makeDiscordUser(db, SNOW, 5000);
    const r = await handleInteraction(interaction({ data: { name: "vip" } }), iDeps());
    expect(components(r)[0].components[0].custom_id).toMatch(/^vipbuy:/);
    const r2 = await handleInteraction(interaction({ type: 3, data: { custom_id: "vipbuy:monthly" } }), iDeps());
    expect(content(r2)).toContain("👑");
    const uid = (await upsertDiscordUser(db, { id: SNOW })).id;
    expect(isVipActive(await getMembership(db, uid))).toBe(true);
  });

  it("domain errors surface as friendly ephemerals (insufficient funds)", async () => {
    const p = await seed();
    await makeDiscordUser(db, SNOW, 100);
    const r = await handleInteraction(interaction({ type: 3, data: { custom_id: `buy:${p.id}` } }), iDeps());
    expect(content(r).toLowerCase()).toContain("balance");
  });

  it("free sample gates on server membership", async () => {
    const p = await upsertProduct(db, { sku: "freebie", kind: "file", title_en: "Pack", title_es: "Pack", description_en: "", description_es: "", price_cents: 1, course_chat_id: null, image_url: null, free_sample: true });
    await setProductAsset(db, "freebie", "FID", "p.pdf", true, false);
    const prev = process.env.FREE_SAMPLE_SKU;
    process.env.FREE_SAMPLE_SKU = "freebie";
    try {
      const notMember = await handleInteraction(interaction({ data: { name: "free" } }), iDeps(fakeDiscord({ members: [] })));
      expect(content(notMember)).toMatch(/join the server/i);
      const member = await handleInteraction(interaction({ data: { name: "free" } }), iDeps(fakeDiscord({ members: [SNOW] })));
      expect(content(member)).toContain("Pack");
      const uid = (await upsertDiscordUser(db, { id: SNOW })).id;
      expect(await db.query("select 1 from free_claims where user_id = $1", [uid])).toHaveLength(1);
      void p;
    } finally {
      process.env.FREE_SAMPLE_SKU = prev;
    }
  });
});

describe("worker dispatch by platform", () => {
  it("delivers a Discord key purchase to the user's DMs", async () => {
    const p = await upsertProduct(db, { sku: "k", kind: "key", title_en: "K", title_es: "K", description_en: "", description_es: "", price_cents: 1000, course_chat_id: null, image_url: null });
    await addKeys(db, "k", ["SECRET-123"], KEY);
    const uid = await makeDiscordUser(db, SNOW, 5000);
    await purchase(db, uid, p.id, "disc-ord-1");
    const dc = fakeDiscord();
    const stats = await runWorker(workerDeps(db, fakeTelegram().tg, dc.cfg), { deadlineMs: 3000 });
    expect(stats.failed).toBe(0);
    expect(dc.dms.find((m) => m.snowflake === SNOW)?.content).toContain("SECRET-123");
  });

  it("grants the Buyer role after a delivery and Top Buyer after five", async () => {
    const p = await upsertProduct(db, { sku: "rk", kind: "key", title_en: "K", title_es: "K", description_en: "", description_es: "", price_cents: 100, course_chat_id: null, image_url: null });
    await addKeys(db, "rk", ["R-1", "R-2", "R-3", "R-4", "R-5", "R-6"], KEY);
    const uid = await makeDiscordUser(db, SNOW, 5000);
    const dc = fakeDiscord();
    await purchase(db, uid, p.id, "role-ord-001");
    await runWorker(workerDeps(db, fakeTelegram().tg, dc.cfg), { deadlineMs: 3000 });
    expect(dc.grants.map((g) => g.roleId)).toContain(DISCORD_BUYER_ROLE);
    expect(dc.grants.map((g) => g.roleId)).not.toContain(DISCORD_TOP_BUYER_ROLE);
    for (let i = 2; i <= 5; i++) await purchase(db, uid, p.id, `role-ord-00${i}`);
    await runWorker(workerDeps(db, fakeTelegram().tg, dc.cfg), { deadlineMs: 3000 });
    expect(dc.grants.map((g) => g.roleId)).toContain(DISCORD_TOP_BUYER_ROLE);
  });

  it("does not fail a delivery when the role grant is rejected", async () => {
    const p = await upsertProduct(db, { sku: "rk2", kind: "key", title_en: "K", title_es: "K", description_en: "", description_es: "", price_cents: 100, course_chat_id: null, image_url: null });
    await addKeys(db, "rk2", ["Q-1"], KEY);
    const uid = await makeDiscordUser(db, SNOW, 5000);
    await purchase(db, uid, p.id, "role-ord-101");
    const dc = fakeDiscord();
    dc.gateway.grantRole = async () => { throw new Error("Missing Permissions"); };
    const stats = await runWorker(workerDeps(db, fakeTelegram().tg, dc.cfg), { deadlineMs: 3000 });
    expect(stats.failed).toBe(0);
    expect(dc.dms.find((m) => m.snowflake === SNOW)?.content).toContain("Q-1");
  });

  it("delivers a watermarked PDF file product to Discord DMs as an attachment", async () => {
    const doc = await PDFDocument.create(); doc.addPage();
    const pdf = await doc.save();
    const p = await upsertProduct(db, { sku: "g", kind: "file", title_en: "Guide", title_es: "Guide", description_en: "", description_es: "", price_cents: 1000, course_chat_id: null, image_url: null, watermark: true });
    await setProductAsset(db, "g", "FID", "g.pdf", true, true);
    const uid = await makeDiscordUser(db, SNOW, 5000);
    await purchase(db, uid, p.id, "disc-ord-2");
    const dc = fakeDiscord();
    await runWorker(workerDeps(db, fakeTelegram({ assetBytes: pdf }).tg, dc.cfg), { deadlineMs: 3000 });
    expect(dc.files[0]).toMatchObject({ snowflake: SNOW, filename: "g.pdf" });
    expect(await PDFDocument.load(dc.files[0].bytes)).toBeTruthy();
  });

  it("VIP purchase grants the role; expiry revokes it", async () => {
    const uid = await makeDiscordUser(db, SNOW, 5000);
    await buyVip(db, uid, "monthly", "disc-vip-1");
    const dc = fakeDiscord();
    await runWorker(workerDeps(db, fakeTelegram().tg, dc.cfg), { deadlineMs: 3000 });
    expect(dc.grants).toEqual([{ snowflake: SNOW, roleId: DISCORD_VIP_ROLE }]);
    // expire and remove
    await db.query("update vip_memberships set expires_at = now() - interval '1 minute', auto_renew = false where user_id = $1", [uid]);
    await processVipExpiries(db, log);
    const dc2 = fakeDiscord();
    await runWorker(workerDeps(db, fakeTelegram().tg, dc2.cfg), { deadlineMs: 3000 });
    expect(dc2.revokes).toEqual([{ snowflake: SNOW, roleId: DISCORD_VIP_ROLE }]);
  });

  it("a Telegram user and a Discord user are served by their own gateways in one run", async () => {
    const p = await upsertProduct(db, { sku: "k", kind: "key", title_en: "K", title_es: "K", description_en: "", description_es: "", price_cents: 500, course_chat_id: null, image_url: null });
    await addKeys(db, "k", ["TG-KEY", "DC-KEY"], KEY);
    // telegram user id 1
    await db.query("select upsert_user(1,'t','T','en')"); await db.query("select admin_credit(1, 5000)");
    await purchase(db, 1, p.id, "mix-tg-0001");
    const uid = await makeDiscordUser(db, SNOW, 5000);
    await purchase(db, uid, p.id, "mix-dc-0001");
    const tg = fakeTelegram();
    const dc = fakeDiscord();
    await runWorker(workerDeps(db, tg.tg, dc.cfg), { deadlineMs: 3000 });
    expect(tg.sent.some((m) => m.chatId === 1 && /TG-KEY|DC-KEY/.test(m.html))).toBe(true);
    expect(dc.dms.some((m) => m.snowflake === SNOW)).toBe(true);
    // telegram gateway never saw the discord user and vice-versa
    expect(tg.sent.every((m) => m.chatId !== uid)).toBe(true);
  });

  it("tolerates a Discord user who closed DMs (marks delivered, no failure)", async () => {
    const p = await upsertProduct(db, { sku: "k", kind: "key", title_en: "K", title_es: "K", description_en: "", description_es: "", price_cents: 500, course_chat_id: null, image_url: null });
    await addKeys(db, "k", ["K"], KEY);
    const uid = await makeDiscordUser(db, SNOW, 5000);
    await purchase(db, uid, p.id, "disc-blocked");
    const dc = fakeDiscord({ unreachable: [SNOW] });
    const stats = await runWorker(workerDeps(db, fakeTelegram().tg, dc.cfg), { deadlineMs: 3000 });
    expect(stats.failed).toBe(0);
    const [o] = await db.query<{ status: string }>("select status from orders where user_id = $1", [uid]);
    expect(o.status).toBe("delivered");
  });
});

describe("Discord REST gateway", () => {
  it("retries once on 429 then succeeds", async () => {
    let n = 0;
    const fetchMock = vi.fn().mockImplementation(() => {
      n++;
      if (n === 1) return Promise.resolve(new Response(JSON.stringify({ id: "ch1" }), { status: 200 }));
      if (n === 2) return Promise.resolve(new Response(JSON.stringify({ retry_after: 0.01 }), { status: 429 }));
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    const g = createDiscordGateway("tok", fetchMock);
    await g.dm("123", "hi");
    expect(n).toBe(3); // open DM channel, 429, retry
  });

  it("maps a 403 DM to an unreachable error", async () => {
    const g = createDiscordGateway("tok", vi.fn().mockResolvedValue(new Response("forbidden", { status: 403 })));
    await expect(g.dm("123", "hi")).rejects.toBeInstanceOf(DiscordUnreachableError);
  });

  it("builds link-button rows capped at 5 per row", () => {
    const rows = linkButtons(Array.from({ length: 7 }, (_, i) => ({ label: `b${i}`, url: `https://x/${i}` })));
    expect(rows).toHaveLength(2);
    expect(rows[0].components).toHaveLength(5);
    expect(rows[1].components).toHaveLength(2);
  });
});
