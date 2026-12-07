import { describe, expect, it } from "vitest";
import { parseAddKeys, parseCredit, parseProduct } from "../src/bot/admin";
import { consumeLoginToken, issueLoginToken } from "../src/domain/auth";
import { formatUsd, usdToCents } from "../src/lib/money";
import { decryptSecret, encryptSecret, safeNextPath, signSession, verifySession } from "../src/lib/security";
import { createTestDb, KEY, makeUser } from "./helpers";

describe("encryption", () => {
  it("round-trips and detects tampering", () => {
    const blob = encryptSecret("ABCD-1234", KEY);
    expect(decryptSecret(blob, KEY)).toBe("ABCD-1234");
    const raw = Buffer.from(blob, "base64");
    raw[raw.length - 1] ^= 1;
    expect(() => decryptSecret(raw.toString("base64"), KEY)).toThrow();
    expect(encryptSecret("same", KEY)).not.toBe(encryptSecret("same", KEY)); // random IV
  });
});

describe("sessions", () => {
  const secret = "s".repeat(40);
  it("accepts valid, rejects tampered / expired / wrong secret", () => {
    const tok = signSession({ uid: 5, exp: Math.floor(Date.now() / 1000) + 60 }, secret);
    expect(verifySession(tok, secret)?.uid).toBe(5);
    const [body, sig] = tok.split(".");
    const forged = Buffer.from(JSON.stringify({ uid: 6, exp: 9e9 })).toString("base64url");
    expect(verifySession(`${forged}.${sig}`, secret)).toBeNull();
    expect(verifySession(`${body}.${sig}`, "x".repeat(40))).toBeNull();
    expect(verifySession(signSession({ uid: 5, exp: 1 }, secret), secret)).toBeNull();
    expect(verifySession(undefined, secret)).toBeNull();
  });
});

describe("login tokens", () => {
  it("are single use", async () => {
    const db = await createTestDb();
    await makeUser(db, 7);
    const tok = await issueLoginToken(db, 7);
    const [a, b] = await Promise.all([consumeLoginToken(db, tok), consumeLoginToken(db, tok)]);
    expect([a, b].filter((x) => x === 7)).toHaveLength(1);
    expect(await consumeLoginToken(db, "garbage")).toBeNull();
  });

  it("expire", async () => {
    const db = await createTestDb();
    await makeUser(db, 7);
    const tok = await issueLoginToken(db, 7);
    await db.query("update login_tokens set expires_at = now() - interval '1 second'");
    expect(await consumeLoginToken(db, tok)).toBeNull();
  });
});

describe("open redirect guard", () => {
  it.each([["/orders", "/orders"], ["//evil.com", "/"], ["https://evil.com", "/"], ["/\\evil.com", "/"], [null, "/"]])("%s → %s", (input, out) => {
    expect(safeNextPath(input)).toBe(out);
  });
});

describe("money", () => {
  it("formats and converts without float drift", () => {
    expect(formatUsd(123456)).toBe("$1,234.56");
    expect(formatUsd(-5)).toBe("-$0.05");
    expect(usdToCents("19.99")).toBe(1999);
    expect(usdToCents(0.1 + 0.2)).toBe(30);
  });
});

describe("admin parsers", () => {
  it("parses /addkeys", () => {
    expect(parseAddKeys("/addkeys win11\nA\nB")).toEqual({ sku: "win11", keys: ["A", "B"] });
    expect(parseAddKeys("/addkeys@ShopBot win11")).toEqual({ sku: "win11", keys: [] });
    expect(parseAddKeys("/addkeys bad sku")).toBeNull();
  });
  it("parses /credit", () => {
    expect(parseCredit("/credit 12 10.5")).toEqual({ userId: 12, cents: 1050, paymentId: null });
    expect(parseCredit("/credit 12 0")).toBeNull();
    expect(parseCredit("/credit 12 -5")).toBeNull();
  });
  it("validates /product JSON", () => {
    const ok = parseProduct('/product {"sku":"w","kind":"key","title_en":"W","title_es":"W","price_usd":19.9}');
    expect(ok.ok && ok.product.price_cents).toBe(1990);
    const bad = parseProduct('/product {"sku":"c","kind":"course","title_en":"C","title_es":"C","price_usd":5}');
    expect(bad.ok).toBe(false);
    expect(parseProduct("/product {nope").ok).toBe(false);
  });
});
