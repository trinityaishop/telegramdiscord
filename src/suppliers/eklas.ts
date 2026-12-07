import { z } from "zod";

const product = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  price: z.union([z.number(), z.string().regex(/^\d+(?:\.\d+)?$/).transform(Number)]).pipe(z.number().nonnegative()),
  currency: z.string(),
  in_stock: z.boolean(),
  delivery: z.enum(["instant", "manual"]),
});

export class EklasCatalogError extends Error {
  readonly reason: string;
  readonly status?: number;

  constructor(reason: string, status?: number) {
    super(reason);
    this.reason = reason;
    this.status = status;
  }
}

const catalog = z.object({
  success: z.literal(true),
  data: z.array(product).max(100),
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

  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
  } catch (error) {
    const timeout = error instanceof Error && error.name === "TimeoutError";
    throw new EklasCatalogError(timeout ? "timeout" : "connection");
  }
  if (!response.ok) throw new EklasCatalogError("supplier_http", response.status);
  const body: unknown = await response.json().catch(() => null);
  const result = catalog.safeParse(body);
  if (!result.success) throw new EklasCatalogError("invalid_response");
  return { ...result.data, data: result.data.data.slice(0, EKLAS_PAGE_SIZE) };
}
