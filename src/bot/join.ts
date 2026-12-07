import type { Db } from "../db/client";
import { getMembership, isVipActive } from "../domain/vip";
import { getUser } from "../domain/users";
import { t } from "../i18n";
import { PermanentTelegramError, type TelegramGateway } from "../telegram/gateway";

export type JoinDecision = "approved" | "declined" | "ignored";

/**
 * The VIP gate. Every join request to the VIP channel lands here; only an
 * active membership is approved. Because the check happens at join time,
 * leaked or forwarded invite links grant nothing.
 */
export async function decideVipJoin(
  db: Db,
  tg: TelegramGateway,
  vipChannelId: number,
  chatId: number,
  userId: number,
): Promise<JoinDecision> {
  if (chatId !== vipChannelId) return "ignored";
  if (isVipActive(await getMembership(db, userId))) {
    await tg.approveJoin(chatId, userId);
    return "approved";
  }
  await tg.declineJoin(chatId, userId);
  const lang = (await getUser(db, userId))?.lang ?? "en";
  await tg.send(userId, t(lang).vipJoinDenied).catch((err) => {
    if (!(err instanceof PermanentTelegramError)) throw err;
  });
  return "declined";
}
