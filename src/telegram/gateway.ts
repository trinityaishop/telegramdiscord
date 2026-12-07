import { Api, GrammyError, InputFile, type InlineKeyboard } from "grammy/web";

// Everything the worker needs from Telegram, behind one interface so job
// handlers are testable without the network.
export interface TelegramGateway {
  send(chatId: number, html: string, keyboard?: InlineKeyboard): Promise<void>;
  /** Channel post: photo with caption when an image is given, text otherwise. */
  post(chatId: number, html: string, opts?: { keyboard?: InlineKeyboard; imageUrl?: string | null }): Promise<void>;
  /** `unlimited` omits the member limit (campaign links); otherwise links are single-use by default. */
  createInviteLink(chatId: number, opts: { name: string; memberLimit?: number; joinRequest?: boolean; unlimited?: boolean; expiresInSec: number }): Promise<string>;
  removeFromChat(chatId: number, userId: number): Promise<void>;
  approveJoin(chatId: number, userId: number): Promise<void>;
  declineJoin(chatId: number, userId: number): Promise<void>;
  /** Downloads a text file a user sent to the bot (used for bulk key uploads). */
  downloadFile(fileId: string, maxBytes: number): Promise<string>;
  /** Downloads a binary file (used to watermark PDFs before delivery). */
  downloadBinary(fileId: string, maxBytes: number): Promise<Uint8Array>;
  /** Sends freshly-built bytes as a document (watermarked file delivery). */
  sendDocument(chatId: number, filename: string, bytes: Uint8Array, caption?: string): Promise<void>;
  /** Re-sends an already-uploaded Telegram file by id (non-watermarked delivery). */
  sendDocumentById(chatId: number, fileId: string, caption?: string): Promise<void>;
  /** Membership status for the free-sample channel gate. */
  memberStatus(chatId: number, userId: number): Promise<string>;
}

/** The user blocked the bot / chat not found — retrying will never succeed. */
export class PermanentTelegramError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentTelegramError";
  }
}

function classify(err: unknown): never {
  if (err instanceof GrammyError && (err.error_code === 403 || (err.error_code === 400 && /chat not found|user not found|USER_ID_INVALID/i.test(err.description)))) {
    throw new PermanentTelegramError(err.description);
  }
  throw err;
}

export function createTelegramGateway(token: string): TelegramGateway {
  const api = new Api(token);
  return {
    async send(chatId, html, keyboard) {
      await api
        .sendMessage(chatId, html, { parse_mode: "HTML", reply_markup: keyboard, link_preview_options: { is_disabled: true } })
        .catch(classify);
    },
    async post(chatId, html, o = {}) {
      if (o.imageUrl) {
        await api
          .sendPhoto(chatId, o.imageUrl, { caption: html.slice(0, 1024), parse_mode: "HTML", reply_markup: o.keyboard })
          .catch(classify);
      } else {
        await api
          .sendMessage(chatId, html, { parse_mode: "HTML", reply_markup: o.keyboard, link_preview_options: { is_disabled: true } })
          .catch(classify);
      }
    },
    async createInviteLink(chatId, o) {
      const link = await api
        .createChatInviteLink(chatId, {
          name: o.name.slice(0, 32),
          expire_date: Math.floor(Date.now() / 1000) + o.expiresInSec,
          // Telegram forbids combining member_limit with join requests.
          ...(o.joinRequest ? { creates_join_request: true } : o.unlimited ? {} : { member_limit: o.memberLimit ?? 1 }),
        })
        .catch(classify);
      return link.invite_link;
    },
    async removeFromChat(chatId, userId) {
      // ban + unban = remove without a permanent ban, so they can rejoin after renewing.
      await api.banChatMember(chatId, userId).catch(classify);
      await api.unbanChatMember(chatId, userId, { only_if_banned: true }).catch(classify);
    },
    async approveJoin(chatId, userId) {
      await api.approveChatJoinRequest(chatId, userId).catch(classify);
    },
    async declineJoin(chatId, userId) {
      await api.declineChatJoinRequest(chatId, userId).catch(classify);
    },
    async downloadFile(fileId, maxBytes) {
      return new TextDecoder().decode(await downloadRaw(fileId, maxBytes));
    },
    async downloadBinary(fileId, maxBytes) {
      return downloadRaw(fileId, maxBytes);
    },
    async sendDocument(chatId, filename, bytes, caption) {
      await api.sendDocument(chatId, new InputFile(bytes, filename), { caption, parse_mode: "HTML" }).catch(classify);
    },
    async sendDocumentById(chatId, fileId, caption) {
      await api.sendDocument(chatId, fileId, { caption, parse_mode: "HTML" }).catch(classify);
    },
    async memberStatus(chatId, userId) {
      return (await api.getChatMember(chatId, userId)).status;
    },
  };

  async function downloadRaw(fileId: string, maxBytes: number): Promise<Uint8Array> {
    const file = await api.getFile(fileId);
    if (!file.file_path) throw new Error("file has no path");
    if ((file.file_size ?? 0) > maxBytes) throw new Error(`file larger than ${maxBytes} bytes`);
    const res = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`file download failed: ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
}
