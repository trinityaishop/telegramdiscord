// The bot's public profile: command menu, short description (shown on the bot's page and
// in shares) and long description (shown on the empty-chat start screen), per language.
// Kept in one place so the setup script and tests read the same source of truth.

export interface ProfileLang {
  code: "en" | "es";
  commands: { command: string; description: string }[];
  shortDescription: string;
  description: string;
}

export const PROFILE: ProfileLang[] = [
  {
    code: "en",
    commands: [
      { command: "shop", description: "Browse the shop" },
      { command: "balance", description: "Your balance and top-up" },
      { command: "orders", description: "Your orders and keys" },
      { command: "vip", description: "VIP membership" },
      { command: "free", description: "Claim the free sample" },
      { command: "giveaway", description: "Enter the buyer giveaway" },
      { command: "requests", description: "Vote on what we add next" },
      { command: "invite", description: "Invite friends, earn balance" },
      { command: "support", description: "Contact support" },
      { command: "terms", description: "Terms and refund policy" },
      { command: "help", description: "Main menu" },
    ],
    shortDescription: "Instant keys, courses and files. Pay with crypto or Stars. Delivered in seconds.",
    description: "Instant digital goods — license keys, courses and files, delivered automatically the second you pay.\n\n• Pay with USDT, BTC or Telegram Stars\n• Free sample for new members\n• VIP: early access and member prices\n\nTap Start to open the shop.",
  },
  {
    code: "es",
    commands: [
      { command: "shop", description: "Ver la tienda" },
      { command: "balance", description: "Tu saldo y recargas" },
      { command: "orders", description: "Tus pedidos y claves" },
      { command: "vip", description: "Membresía VIP" },
      { command: "free", description: "Reclamar la muestra gratis" },
      { command: "giveaway", description: "Participa en el sorteo de compradores" },
      { command: "requests", description: "Vota qué agregamos" },
      { command: "invite", description: "Invita amigos y gana saldo" },
      { command: "support", description: "Contactar soporte" },
      { command: "terms", description: "Términos y reembolsos" },
      { command: "help", description: "Menú principal" },
    ],
    shortDescription: "Claves, cursos y archivos al instante. Paga con cripto o Stars. Entrega en segundos.",
    description: "Productos digitales al instante — licencias, cursos y archivos, entregados automáticamente en cuanto pagas.\n\n• Paga con USDT, BTC o Telegram Stars\n• Muestra gratis para nuevos miembros\n• VIP: acceso anticipado y precios de miembro\n\nToca Iniciar para abrir la tienda.",
  },
];

// Telegram limits: description ≤ 512, short description ≤ 120, command description ≤ 256, ≤ 100 commands.
export function validateProfile(profile: ProfileLang[]): string[] {
  const problems: string[] = [];
  for (const p of profile) {
    if (p.description.length > 512) problems.push(`${p.code}: description over 512`);
    if (p.shortDescription.length > 120) problems.push(`${p.code}: short description over 120`);
    for (const c of p.commands) {
      if (!/^[a-z0-9_]{1,32}$/.test(c.command)) problems.push(`${p.code}: bad command name ${c.command}`);
      if (c.description.length < 3 || c.description.length > 256) problems.push(`${p.code}: bad description for /${c.command}`);
    }
  }
  return problems;
}
