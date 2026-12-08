import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { backupFileName, openBackup, sealBackup } from "../src/lib/backup";

const key = randomBytes(32).toString("base64");

describe("backup sealing", () => {
  it("round-trips binary data", () => {
    const dump = randomBytes(5000);
    expect(openBackup(sealBackup(dump, key), key).equals(dump)).toBe(true);
  });

  it("fails on the wrong key or tampering", () => {
    const sealed = sealBackup(Buffer.from("secret rows"), key);
    expect(() => openBackup(sealed, randomBytes(32).toString("base64"))).toThrow();
    const raw = Buffer.from(sealed, "base64");
    raw[raw.length - 1] ^= 1;
    expect(() => openBackup(raw.toString("base64"), key)).toThrow();
  });

  it("does not leak plaintext", () => {
    expect(sealBackup(Buffer.from("buyer@example.com"), key)).not.toContain("buyer");
  });

  it("names files safely and sortably", () => {
    expect(backupFileName(new Date("2026-12-07T10:20:30.000Z"))).toBe("shop-backup-2026-12-07T10-20-30-000Z.enc");
  });
});
