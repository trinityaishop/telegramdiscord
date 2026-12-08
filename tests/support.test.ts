import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { DomainError } from "../src/db/client";
import { MAX_OPEN_TICKETS, openTicket, openTickets, replyTicket } from "../src/domain/support";
import { runWorker } from "../src/jobs/worker";
import { ADMIN, createTestDb, fakeTelegram, makeUser, workerDeps } from "./helpers";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await makeUser(db, 11, 0);
});

describe("support tickets", () => {
  it("opens a ticket, tells the admin how to answer, and delivers the reply to the buyer", async () => {
    const id = await openTicket(db, 11, "  My key does not work  ");
    const tg = fakeTelegram();
    await runWorker(workerDeps(db, tg.tg), { deadlineMs: 3000 });
    const notice = tg.sent.find((m) => m.chatId === ADMIN);
    expect(notice?.html).toContain(`Ticket #${id}`);
    expect(notice?.html).toContain(`/reply ${id}`);
    expect(notice?.html).toContain("My key does not work");

    expect(await replyTicket(db, id, "Try this one: ABC")).toBe(true);
    const tg2 = fakeTelegram();
    await runWorker(workerDeps(db, tg2.tg), { deadlineMs: 3000 });
    const answer = tg2.sent.find((m) => m.chatId === 11);
    expect(answer?.html).toContain("Try this one: ABC");
  });

  it("escapes user text so it cannot inject markup into the admin notice", async () => {
    await openTicket(db, 11, "<b>hi</b> & <a href=x>bad</a>");
    const tg = fakeTelegram();
    await runWorker(workerDeps(db, tg.tg), { deadlineMs: 3000 });
    const notice = tg.sent.find((m) => m.chatId === ADMIN)!;
    expect(notice.html).toContain("&lt;b&gt;hi&lt;/b&gt;");
    expect(notice.html).not.toContain("<a href=x>");
  });

  it("limits each person to three open tickets", async () => {
    for (let i = 0; i < MAX_OPEN_TICKETS; i++) await openTicket(db, 11, `question number ${i}`);
    await expect(openTicket(db, 11, "one more")).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });

  it("answering frees a slot, and a ticket can only be answered once", async () => {
    const ids: number[] = [];
    for (let i = 0; i < MAX_OPEN_TICKETS; i++) ids.push(await openTicket(db, 11, `question number ${i}`));
    expect(await replyTicket(db, ids[0], "done")).toBe(true);
    expect(await replyTicket(db, ids[0], "second answer")).toBe(false);
    await expect(openTicket(db, 11, "now it fits")).resolves.toBeGreaterThan(0);
    const [row] = await db.query<{ reply: string }>("select reply from support_tickets where id = $1", [ids[0]]);
    expect(row.reply).toBe("done");
  });

  it("validates message length, ticket number and unknown tickets", async () => {
    await expect(openTicket(db, 11, "hi")).rejects.toBeInstanceOf(DomainError);
    await expect(openTicket(db, 11, "x".repeat(1001))).rejects.toBeInstanceOf(DomainError);
    await expect(replyTicket(db, 0, "x")).rejects.toBeInstanceOf(DomainError);
    await expect(replyTicket(db, 999, "x")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("lists only open tickets", async () => {
    const a = await openTicket(db, 11, "first question");
    await openTicket(db, 11, "second question");
    await replyTicket(db, a, "ok");
    const rows = await openTickets(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].message).toBe("second question");
  });
});
