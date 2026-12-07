// Money is integer cents everywhere. Floats only exist at the provider
// boundary (NOWPayments speaks decimal USD) and are converted here.
export function formatUsd(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}$${Math.floor(abs / 100).toLocaleString("en-US")}.${String(abs % 100).padStart(2, "0")}`;
}

export function usdToCents(usd: number | string): number {
  const n = typeof usd === "string" ? Number(usd) : usd;
  if (!Number.isFinite(n)) throw new Error(`invalid usd amount: ${usd}`);
  return Math.round(n * 100);
}

export const centsToUsd = (cents: number) => Number((cents / 100).toFixed(2));
