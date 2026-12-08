import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { addKeys, getProductBySku, upsertProduct } from "../src/domain/catalog";
import { markDelivered, purchase } from "../src/domain/orders";
import { runWorker } from "../src/jobs/worker";
import { makeBot } from "./bot-harness";
import { ADMIN, createTestDb, fakeTelegram, KEY, makeUser, workerDeps } from "./helpers";

let db: Db;
let productId: string;
beforeEach(async () => {
  db = await createTestDb();
  productId = (await getProductBySku(db, "demo-key"))!.id;
  await addKeys(db, "demo-key", ["B-1", "B-2", "B-3"], KEY);
});

const text = (c: { payload: Record<string, any> }) => String(c.payload.text ?? c.payload.caption ?? "");

describe("bot commands", () => {
  it("/shop opens the catalog while /menu and /help open the home menu", async () => {
    const bot = await makeBot(db);
    await bot.say(21, "/shop");
    expect(text(bot.sent().at(-1)!)).toContain("Shop");
    await bot.say(21, "/help");
    expect(text(bot.sent().at(-1)!)).toContain("Welcome");
    await bot.say(21, "/menu");
    expect(text(bot.sent().at(-1)!)).toContain("Welcome");
  });

  it("/support opens a ticket and /reply from an admin reaches the buyer", async () => {
    const bot = await makeBot(db);
    await bot.say(22, "/support my key is wrong");
    expect(text(bot.sent().at(-1)!)).toMatch(/Ticket #\d+ received/);
    const [t] = await db.query<{ id: number }>("select id from support_tickets");

    await bot.say(ADMIN, `/reply ${t.id} we sent a new one`);
    expect(text(bot.sent().at(-1)!)).toContain(`Answered ticket #${t.id}`);
    const tg = fakeTelegram();
    await runWorker(workerDeps(db, tg.tg), { deadlineMs: 3000 });
    expect(tg.sent.find((m) => m.chatId === 22)?.html).toContain("we sent a new one");
  });

  it("/support with no text explains the format, and a non-admin cannot /reply", async () => {
    const bot = await makeBot(db);
    await bot.say(23, "/support");
    expect(text(bot.sent().at(-1)!)).toContain("/support your message");
    expect(await db.query("select 1 from support_tickets")).toHaveLength(0);
    await bot.say(23, "/support a real question");
    const [t] = await db.query<{ id: number }>("select id from support_tickets");
    await bot.say(23, `/reply ${t.id} I answer myself`); // 23 is not an admin
    const [row] = await db.query<{ status: string; reply: string | null }>("select status, reply from support_tickets where id = $1", [t.id]);
    expect(row).toEqual({ status: "open", reply: null });
  });

  it("stops a fourth open ticket with a clear message", async () => {
    const bot = await makeBot(db);
    for (let i = 0; i < 3; i++) await bot.say(24, `/support question ${i}`);
    await bot.say(24, "/support one more");
    expect(text(bot.sent().at(-1)!)).toContain("3 open tickets");
  });
});

describe("product page", () => {
  it("shows the delivery line and pay buttons", async () => {
    const bot = await makeBot(db, { starsPerUsd: 80 });
    await makeUser(db, 25, 0);
    await bot.tap(25, `p:${productId}`);
    const msg = bot.sent().at(-1)!;
    expect(text(msg)).toContain("Delivered here in this chat after payment");
    const buttons = JSON.stringify(msg.payload.reply_markup);
    expect(buttons).toContain(`buybal:${productId}`);
    expect(buttons).toContain(`stars:${productId}`);
  });

  it("sends a photo with the page as caption when the product has an image", async () => {
    await upsertProduct(db, { sku: "pic-key", kind: "key", title_en: "Pic", title_es: "Foto", description_en: "d", description_es: "d", price_cents: 500, image_url: "https://img.test/a.png" } as never);
    await addKeys(db, "pic-key", ["PIC-1"], KEY);
    const pic = (await getProductBySku(db, "pic-key"))!;
    const bot = await makeBot(db);
    await bot.tap(26, `p:${pic.id}`);
    const msg = bot.calls.filter((c) => c.method === "sendPhoto").at(-1)!;
    expect(msg.payload.photo).toBe("https://img.test/a.png");
    expect(text(msg)).toContain("Pic");
  });

  it("shows the admin's delivery time instead of the generic promise", async () => {
    await upsertProduct(db, { sku: "slow-key", kind: "key", title_en: "Slow", title_es: "Lento", description_en: "d", description_es: "d", price_cents: 500, delivery_note_en: "Within 1 hour", delivery_note_es: "En 1 hora" } as never);
    await addKeys(db, "slow-key", ["SLOW-1"], KEY);
    const slow = (await getProductBySku(db, "slow-key"))!;
    const bot = await makeBot(db);
    await bot.tap(29, `p:${slow.id}`);
    expect(text(bot.sent().at(-1)!)).toContain("Within 1 hour");
    expect(text(bot.sent().at(-1)!)).not.toContain("Delivered here in this chat after payment");
  });

  it("tells buyers a pre-order is a pre-order", async () => {
    await upsertProduct(db, { sku: "pre-key", kind: "key", title_en: "Pre", title_es: "Pre", description_en: "d", description_es: "d", price_cents: 500, preorder: true } as never);
    await addKeys(db, "pre-key", ["PRE-1"], KEY);
    const pre = (await getProductBySku(db, "pre-key"))!;
    const bot = await makeBot(db);
    await bot.tap(30, `p:${pre.id}`);
    expect(text(bot.sent().at(-1)!)).toContain("Pre-order");
  });

  it("offers what past buyers also bought", async () => {
    await upsertProduct(db, { sku: "second", kind: "course", title_en: "Second Course", title_es: "Segundo", description_en: "d", description_es: "d", price_cents: 700, course_chat_id: -100123 } as never);
    const second = (await getProductBySku(db, "second"))!;
    await makeUser(db, 27, 5000);
    const a = await purchase(db, 27, productId, "bot-order-0001");
    const b = await purchase(db, 27, second.id, "bot-order-0002");
    await markDelivered(db, a.id);
    await markDelivered(db, b.id);
    const bot = await makeBot(db);
    await bot.tap(28, `p:${productId}`);
    expect(JSON.stringify(bot.sent().at(-1)!.payload.reply_markup)).toContain(`p:${second.id}`);
  });
});

describe("terms", () => {
  it("/terms links the public terms page", async () => {
    const bot = await makeBot(db);
    await bot.say(31, "/terms");
    expect(text(bot.sent().at(-1)!)).toContain("https://shop.test/terms");
  });
});

describe("community commands", () => {
  it("/giveaway shows the running giveaway and entering requires a purchase", async () => {
    const { createGiveaway } = await import("../src/domain/giveaways");
    const id = await createGiveaway(db, { title: "Weekly buyer giveaway", prize_cents: 1000, winners: 1, days: 7, repeat: false });
    const bot = await makeBot(db);
    await bot.say(40, "/giveaway");
    expect(text(bot.sent().at(-1)!)).toContain("Weekly buyer giveaway");
    await bot.say(40, `/start gw_${id}`);
    expect(text(bot.sent().at(-1)!)).toContain("buyers");
  });

  it("/request saves a request and /requests lists it with a vote button", async () => {
    const bot = await makeBot(db);
    await bot.say(41, "/request Photoshop 2026");
    expect(text(bot.sent().at(-1)!)).toContain("Request saved");
    await bot.say(42, "/requests");
    expect(JSON.stringify(bot.sent().at(-1)!.payload.reply_markup)).toContain("Photoshop 2026");
  });

  it("/admin shows what needs attention and the panel button to admins only", async () => {
    const bot = await makeBot(db);
    await bot.say(ADMIN, "/admin");
    const msg = bot.sent().at(-1)!;
    expect(text(msg)).toContain("Admin");
    expect(JSON.stringify(msg.payload.reply_markup)).toContain("%2Fadmin");
    await bot.say(43, "/admin");
    expect(text(bot.sent().at(-1)!)).not.toContain("Admin");
  });
});
