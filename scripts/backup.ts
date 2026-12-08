// Encrypted logical backup of the shop database.
// Usage: DATABASE_URL=... BACKUP_ENCRYPTION_KEY=<32-byte base64> npm run backup [-- --out dir]
// Requires pg_dump on PATH. Schedule it (cron/GitHub Action) and copy the file off-site.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backupFileName, sealBackup } from "../src/lib/backup.ts";

const url = process.env.DATABASE_URL;
const key = process.env.BACKUP_ENCRYPTION_KEY;
if (!url) throw new Error("DATABASE_URL is required");
if (!key || Buffer.from(key, "base64").length !== 32) throw new Error("BACKUP_ENCRYPTION_KEY must be 32 bytes, base64");
const outIdx = process.argv.indexOf("--out");
const outDir = outIdx > -1 ? process.argv[outIdx + 1]! : "backups";

// Session port: the transaction pooler cannot give pg_dump a consistent snapshot.
const dump = execFileSync("pg_dump", ["--format=custom", "--no-owner", "--no-privileges", url.replace(":6543/", ":5432/")], {
  maxBuffer: 1024 * 1024 * 1024,
});
mkdirSync(outDir, { recursive: true });
const file = join(outDir, backupFileName(new Date()));
writeFileSync(file, sealBackup(dump, key), { mode: 0o600 });
console.log(`backup written: ${file} (${dump.length} bytes before compression)`);
