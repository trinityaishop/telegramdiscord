import { formatUsd } from "../lib/money";
import type { Lang } from "./types";

// Wording for giveaways and requests, used by both the Telegram and Discord handlers (HTML; the
// Discord side converts it). Kept in one place so the two platforms never drift apart.

export const communityCopy = {
  giveawayAnnounce: (title: string, prizeCents: number, winners: number, endsAt: Date) =>
    `🎁 <b>${title}</b>\n\nPrize / Premio: <b>${formatUsd(prizeCents)}</b> \u00d7 ${winners}\nBuyers only \u00b7 Solo compradores\nEnds / Termina: ${endsAt.toISOString().slice(0, 10)}`,
  giveawayWin: (lang: Lang, title: string, prizeCents: number) => lang === "es"
    ? `🎉 <b>\u00a1Ganaste!</b> ${title}\n${formatUsd(prizeCents)} ya est\u00e1n en tu saldo.`
    : `🎉 <b>You won!</b> ${title}\n${formatUsd(prizeCents)} has been added to your balance.`,
  entry: (lang: Lang, result: "entered" | "already" | "closed" | "not_buyer") => ({
    entered: lang === "es" ? "\u2705 \u00a1Est\u00e1s participando! Suerte." : "\u2705 You're in. Good luck!",
    already: lang === "es" ? "Ya est\u00e1s participando." : "You're already entered.",
    closed: lang === "es" ? "Este sorteo ya termin\u00f3." : "This giveaway has ended.",
    not_buyer: lang === "es" ? "Los sorteos son para compradores. Haz tu primera compra y vuelve a participar." : "Giveaways are for buyers. Make your first purchase, then enter.",
  })[result],
  noGiveaway: (lang: Lang) => lang === "es" ? "No hay sorteo activo ahora mismo." : "There's no giveaway running right now.",
  requestSaved: (lang: Lang) => lang === "es" ? "\u2705 Solicitud guardada. Otros pueden votarla con /requests." : "\u2705 Request saved. Others can vote on it with /requests.",
  requestUsage: (lang: Lang) => lang === "es" ? "Escribe qu\u00e9 producto quieres: /request nombre del producto" : "Tell us what to add: /request product name",
  requestLimit: (lang: Lang) => lang === "es" ? "Ya tienes 3 solicitudes abiertas." : "You already have 3 open requests.",
  requestsHeader: (lang: Lang) => lang === "es" ? "\ud83d\uddf3 <b>Vota qu\u00e9 agregamos</b>" : "\ud83d\uddf3 <b>Vote on what we add next</b>",
  requestsEmpty: (lang: Lang) => lang === "es" ? "A\u00fan no hay solicitudes. Crea una con /request." : "No requests yet. Start one with /request.",
  voted: (lang: Lang, ok: boolean) => ok ? (lang === "es" ? "\u2705 Voto registrado" : "\u2705 Vote counted") : (lang === "es" ? "Ya votaste o est\u00e1 cerrada" : "Already voted or closed"),
  requestDone: (lang: Lang, body: string) => lang === "es"
    ? `\u2705 Lo que pediste ya est\u00e1 en la tienda: <b>${body}</b>. Usa /shop.`
    : `\u2705 Something you voted for just landed: <b>${body}</b>. Open /shop.`,
};
