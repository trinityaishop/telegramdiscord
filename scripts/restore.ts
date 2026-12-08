// Restores an encrypted backup into a database. DESTRUCTIVE: replaces existing objects.
// Usage: TARGET_DATABASE_URL=... BACKUP_ENCRYPTION_KEY=... npm run restore -- <file> --confirm
// Use a fresh/staging database first to prove the backup is good before touching production.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { openBackup } from "../src/lib/backup.ts";

const file = process.argv[2];
const url = process.env.TARGET_DATABASE_URL;
const key = process.env.BACKUP_ENCRYPTION_KEY;
if (!file || file.startsWith("--")) throw new Error("usage: npm run restore -- <file> --confirm");
if (!url) throw new Error("TARGET_DATABASE_URL is required (deliberately not DATABASE_URL, so production is never hit by accident)");
if (!key) throw new Error("BACKUP_ENCRYPTION_KEY is required");
if (!process.argv.includes("--confirm")) throw new Error("refusing to restore without --confirm: this overwrites data in the target database");

const dump = openBackup(readFileSync(file, "utf8"), key);
execFileSync("pg_restore", ["--clean", "--if-exists", "--no-owner", "--no-privileges", "--single-transaction", "-d", url.replace(":6543/", ":5432/")], { input: dump, stdio: ["pipe", "inherit", "inherit"] });
console.log("restore complete");
