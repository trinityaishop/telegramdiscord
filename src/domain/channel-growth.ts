import type { Db } from "../db/client";
import { DomainError } from "../db/client";
import type { TelegramGateway } from "../telegram/gateway";

// Campaign invite links for the free channel and join attribution. A join is attributed
// to the campaign whose invite link was used; the first join from a person also queues
// one welcome message (deduped per person, so rejoining never welcomes twice).

const NAME = /^[\p{L}\p{N} _-]+$/u;
const YEAR_SECONDS = 365 * 24 * 3600;
// Member statuses that mean "in the channel". "left" and "kicked" do not.
const IN_CHANNEL = new Set(["member", "administrator", "creator"]);

export function validateCampaignName(raw: string): string {
  const name = raw.trim();
  if (name.length < 1 || name.length > 32) throw new DomainError("INVALID_INPUT", "campaign name must be 1–32 characters");
  if (!NAME.test(name)) throw new DomainError("INVALID_INPUT", "campaign name may use letters, numbers, spaces, _ and -");
  return name;
}

export async function createCampaign(db: Db, tg: TelegramGateway, freeChannelId: number, rawName: string): Promise<{ id: string; name: string; inviteLink: string }> {
  const name = validateCampaignName(rawName);
  // Unlimited, one-year link: a campaign link is meant to be shared publicly, unlike the single-use VIP links.
  const inviteLink = await tg.createInviteLink(freeChannelId, { name, unlimited: true, expiresInSec: YEAR_SECONDS });
  const [row] = await db.query<{ id: string }>(
    "insert into campaign_links (name, invite_link) values ($1, $2) returning id",
    [name, inviteLink],
  );
  return { id: row.id, name, inviteLink };
}

export interface ChannelMemberChange {
  chatId: number;
  userId: number;
  oldStatus: string;
  newStatus: string;
  inviteLink: string | null;
}

export type JoinOutcome = "joined" | "ignored";

/** Records a join to the free channel. Only a real join counts: leaving, kicks and re-announcements are ignored. */
export async function onFreeChannelJoin(db: Db, freeChannelId: number, change: ChannelMemberChange): Promise<JoinOutcome> {
  if (change.chatId !== freeChannelId) return "ignored";
  if (IN_CHANNEL.has(change.oldStatus) || !IN_CHANNEL.has(change.newStatus)) return "ignored";

  const [campaign] = change.inviteLink
    ? await db.query<{ id: string }>("select id from campaign_links where invite_link = $1", [change.inviteLink])
    : [undefined];
  const [{ first }] = await db.query<{ first: boolean }>(
    "select not exists (select 1 from channel_joins where user_id = $1) as first",
    [change.userId],
  );
  await db.query("insert into channel_joins (user_id, campaign_id) values ($1, $2)", [change.userId, campaign?.id ?? null]);
  if (first) {
    await db.query("select enqueue_job('channel_welcome', $1::jsonb, $2)", [
      JSON.stringify({ user_id: change.userId }),
      `welcome:${change.userId}`,
    ]);
  }
  return "joined";
}

export interface CampaignRow {
  id: string;
  name: string;
  invite_link: string;
  joins: number;
  last_join: Date | null;
}

export async function campaignReport(db: Db): Promise<{ campaigns: CampaignRow[]; untracked: number }> {
  const campaigns = await db.query<CampaignRow>(
    `select c.id, c.name, c.invite_link, count(j.id)::int as joins, max(j.joined_at) as last_join
       from campaign_links c left join channel_joins j on j.campaign_id = c.id
      group by c.id
      order by joins desc, c.created_at desc`,
  );
  const [{ untracked }] = await db.query<{ untracked: number }>(
    "select count(*)::int as untracked from channel_joins where campaign_id is null",
  );
  return { campaigns, untracked };
}
