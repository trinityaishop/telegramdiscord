// The shop's slash commands, and the call that registers them. One list, used by both the
// admin panel button and `npm run discord:register`, so they can never disagree.

const S = 3; // STRING option type

export const COMMANDS = [
  { name: "shop", description: "Browse the shop and buy", type: 1 },
  { name: "balance", description: "Show your balance", type: 1 },
  { name: "topup", description: "Add funds with USDT or BTC", type: 1 },
  { name: "vip", description: "VIP membership", type: 1 },
  { name: "orders", description: "Your orders and keys", type: 1 },
  { name: "free", description: "Claim the free sample", type: 1 },
  { name: "help", description: "How the shop works", type: 1 },
  { name: "giveaway", description: "Enter the buyer giveaway", type: 1 },
  { name: "requests", description: "Vote on what we add next", type: 1 },
  {
    name: "request", description: "Ask for a product to be added", type: 1,
    options: [{ name: "text", description: "What should we add?", type: S, required: true }],
  },
  {
    name: "buy", description: "Buy a product by name", type: 1,
    options: [
      { name: "product", description: "Product name or SKU", type: S, required: true },
      { name: "coupon", description: "Coupon code (optional)", type: S, required: false },
    ],
  },
  {
    name: "redeem", description: "Apply a coupon to a product", type: 1,
    options: [
      { name: "code", description: "Coupon code", type: S, required: true },
      { name: "product", description: "Product name or SKU", type: S, required: true },
    ],
  },
];

export async function registerCommands(appId: string, token: string, fetchImpl: typeof fetch = fetch): Promise<{ status: number; count: number }> {
  const res = await fetchImpl(`https://discord.com/api/v10/applications/${appId}/commands`, {
    method: "PUT",
    headers: { authorization: `Bot ${token}`, "content-type": "application/json" },
    body: JSON.stringify(COMMANDS),
  });
  if (!res.ok) throw new Error(`register commands -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return { status: res.status, count: COMMANDS.length };
}
