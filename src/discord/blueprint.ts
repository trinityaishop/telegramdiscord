// The community layout, as data. The setup script only executes this, so the structure is
// reviewable and testable without touching Discord. Permission bits per Discord's docs.

export const PERM = { VIEW: 1n << 10n, SEND: 1n << 11n, HISTORY: 1n << 16n, REACT: 1n << 6n } as const;

export interface RoleSpec { key: "vip" | "topBuyer" | "buyer"; name: string; color: number; hoist: boolean }
export type Access = "public-readonly" | "public" | "buyers" | "vip-readonly" | "vip";
export interface ChannelSpec { name: string; topic: string; access: Access; announce?: boolean }
export interface CategorySpec { name: string; channels: ChannelSpec[] }

export const ROLES: RoleSpec[] = [
  { key: "vip", name: "VIP", color: 0xf1c40f, hoist: true },
  { key: "topBuyer", name: "Top Buyer", color: 0x9b59b6, hoist: true },
  { key: "buyer", name: "Buyer", color: 0x2ecc71, hoist: false },
];

export const LAYOUT: CategorySpec[] = [
  { name: "START", channels: [
    { name: "start-here", topic: "Rules and how the shop works", access: "public-readonly" },
    { name: "announcements", topic: "Restocks, flash sales and news", access: "public-readonly", announce: true },
  ] },
  { name: "DROPS", channels: [
    { name: "free-drops", topic: "Free drops for everyone", access: "public-readonly" },
    { name: "new-products", topic: "Every new product, the moment it lands", access: "public-readonly" },
  ] },
  { name: "COMMUNITY", channels: [
    { name: "general", topic: "Talk about anything", access: "public" },
    { name: "proof-of-delivery", topic: "Buyers: share your results", access: "buyers" },
    { name: "requests", topic: "Ask for products you want us to add", access: "public" },
    { name: "help", topic: "Questions about orders and delivery. Use /orders first.", access: "public" },
  ] },
  { name: "VIP", channels: [
    { name: "vip-drops", topic: "VIP-only drops and early access", access: "vip-readonly" },
    { name: "vip-lounge", topic: "VIP members chat", access: "vip" },
  ] },
];

export const RULES = [
  "**Welcome to the shop.**",
  "",
  "**How it works**",
  "• Use `/shop` to browse and `/buy` to purchase. Everything is delivered by DM within seconds.",
  "• Use `/topup` to add funds, `/orders` to see your keys, `/vip` for VIP access.",
  "• Turn on DMs from server members so we can deliver to you.",
  "",
  "**Rules**",
  "1. Be respectful. No harassment or spam.",
  "2. No advertising other shops or sharing invite links.",
  "3. Never share your keys publicly. Staff will never ask for your payment details.",
  "4. Order problems: use `#help` or `/orders`. Refunds go to your balance.",
  "",
  "Buy once to get the **Buyer** role and unlock `#proof-of-delivery`.",
].join("\n");

type Overwrite = { id: string; type: 0 | 1; allow: string; deny: string };

/**
 * Permission overwrites for one channel. `everyoneId` is the guild id (the @everyone role).
 * The bot gets an explicit allow so read-only channels stay writable for announcements.
 */
export function overwritesFor(access: Access, ids: { everyone: string; bot: string; vip: string; buyer: string }): Overwrite[] {
  const s = (n: bigint) => n.toString();
  const readOnly = PERM.VIEW | PERM.HISTORY | PERM.REACT;
  const talk = PERM.VIEW | PERM.HISTORY | PERM.SEND | PERM.REACT;
  const botOw: Overwrite = { id: ids.bot, type: 1, allow: s(talk), deny: "0" };
  switch (access) {
    case "public-readonly":
      return [{ id: ids.everyone, type: 0, allow: s(readOnly), deny: s(PERM.SEND) }, botOw];
    case "public":
      return [{ id: ids.everyone, type: 0, allow: s(talk), deny: "0" }, botOw];
    case "buyers":
      return [
        { id: ids.everyone, type: 0, allow: s(readOnly), deny: s(PERM.SEND) },
        { id: ids.buyer, type: 0, allow: s(PERM.SEND), deny: "0" },
        { id: ids.vip, type: 0, allow: s(PERM.SEND), deny: "0" },
        botOw,
      ];
    case "vip-readonly":
      return [
        { id: ids.everyone, type: 0, allow: "0", deny: s(PERM.VIEW) },
        { id: ids.vip, type: 0, allow: s(readOnly), deny: s(PERM.SEND) },
        botOw,
      ];
    case "vip":
      return [
        { id: ids.everyone, type: 0, allow: "0", deny: s(PERM.VIEW) },
        { id: ids.vip, type: 0, allow: s(talk), deny: "0" },
        botOw,
      ];
  }
}
