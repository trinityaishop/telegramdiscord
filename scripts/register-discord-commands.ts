// Registers the shop's slash commands with Discord (global). Run once after
// deploy and whenever commands change:  npm run discord:register
// Reads DISCORD_APP_ID and DISCORD_BOT_TOKEN.
const appId = process.env.DISCORD_APP_ID;
const token = process.env.DISCORD_BOT_TOKEN;
if (!appId || !token) throw new Error("DISCORD_APP_ID and DISCORD_BOT_TOKEN are required");

const S = 3; // STRING option type
const commands = [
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

const res = await fetch(`https://discord.com/api/v10/applications/${appId}/commands`, {
  method: "PUT",
  headers: { authorization: `Bot ${token}`, "content-type": "application/json" },
  body: JSON.stringify(commands),
});
console.log(res.status, (await res.text()).slice(0, 400));
export {};
