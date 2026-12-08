import { describe, expect, it } from "vitest";
import { LAYOUT, overwritesFor, PERM, RULES } from "../src/discord/blueprint";

const ids = { everyone: "1", bot: "2", vip: "3", buyer: "4" };
const find = (access: Parameters<typeof overwritesFor>[0], id: string) => overwritesFor(access, ids).find((o) => o.id === id)!;

describe("discord blueprint", () => {
  it("has unique channel names and a start-here and announcements channel", () => {
    const names = LAYOUT.flatMap((c) => c.channels.map((ch) => ch.name));
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("start-here");
    expect(LAYOUT.flatMap((c) => c.channels).filter((c) => c.announce)).toHaveLength(1);
  });

  it("channel names are valid Discord names", () => {
    for (const ch of LAYOUT.flatMap((c) => c.channels)) expect(ch.name).toMatch(/^[a-z0-9-]{1,100}$/);
  });

  it("read-only channels deny sending to everyone but let the bot post", () => {
    expect(BigInt(find("public-readonly", "1").deny) & PERM.SEND).toBe(PERM.SEND);
    expect(BigInt(find("public-readonly", "2").allow) & PERM.SEND).toBe(PERM.SEND);
  });

  it("VIP channels are invisible to everyone and visible to VIP", () => {
    for (const a of ["vip", "vip-readonly"] as const) {
      expect(BigInt(find(a, "1").deny) & PERM.VIEW).toBe(PERM.VIEW);
      expect(BigInt(find(a, "3").allow) & PERM.VIEW).toBe(PERM.VIEW);
    }
  });

  it("only Buyers and VIP can talk in proof-of-delivery", () => {
    expect(BigInt(find("buyers", "1").deny) & PERM.SEND).toBe(PERM.SEND);
    expect(BigInt(find("buyers", "4").allow) & PERM.SEND).toBe(PERM.SEND);
  });

  it("rules fit one Discord message and never name the supplier", () => {
    expect(RULES.length).toBeLessThanOrEqual(2000);
    expect(RULES.toLowerCase()).not.toContain("eklas");
  });
});
