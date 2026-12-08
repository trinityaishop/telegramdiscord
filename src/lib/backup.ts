import { gunzipSync, gzipSync } from "node:zlib";
import { decryptSecret, encryptSecret } from "./security";

// A backup is the pg_dump bytes, gzipped, then sealed with the same AES-256-GCM helper used
// for stored keys (one crypto implementation to audit). The dump holds buyer data, so it must
// never be written to disk or storage unencrypted.
export function sealBackup(dump: Buffer, keyB64: string): string {
  return encryptSecret(gzipSync(dump).toString("base64"), keyB64);
}

export function openBackup(sealed: string, keyB64: string): Buffer {
  return gunzipSync(Buffer.from(decryptSecret(sealed, keyB64), "base64"));
}

export function backupFileName(now: Date): string {
  return `shop-backup-${now.toISOString().replace(/[:.]/g, "-")}.enc`;
}
