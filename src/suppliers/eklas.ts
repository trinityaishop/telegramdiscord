import { z } from "zod";

const product = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  price: z.number().nonnegative(),
  currency: z.string(),
  in_stock: z.boolean(),
  delivery: z.enum(["instant", "manual"]),
});

const catalog = z.object({
  success: z.literal(true),
  data: z.array(product).max(8),
  meta: z.object({ total: z.number().int().nonnegative() }),
});

export const EKLAS_PAGE_SIZE = 8;

// Estimate 1 USDT as 1 USD and use Telegram's published USD reward per Star.
export function eklasRetailStars(costUsdt: number): number {
  const costMicros = Math.round(costUsdt * 1_000_000);
  return Math.max(1, Math.ceil((costMicros * 5) / 13_000));
}

export async function listEklasProducts(key: string, page: number, search: string) {
  const url = new URL("https://api.eklas.dev/v1/products");
  url.searchParams.set("in_stock", "true");
  url.searchParams.set("page", String(page));
  url.searchParams.set("limit", String(EKLAS_PAGE_SIZE));
  if (search) url.searchParams.set("search", search);

  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(4_000),
  });
  if (!response.ok) throw new Error(`Eklas catalog returned HTTP ${response.status}`);
  return catalog.parse(await response.json());
}
