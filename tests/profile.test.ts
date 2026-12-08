import { describe, expect, it } from "vitest";
import { PROFILE, validateProfile } from "../src/bot/profile";

describe("bot profile", () => {
  it("fits Telegram's limits in every language", () => {
    expect(validateProfile(PROFILE)).toEqual([]);
  });

  it("offers the same commands in English and Spanish", () => {
    const names = PROFILE.map((p) => p.commands.map((c) => c.command));
    expect(names[0]).toEqual(names[1]);
  });

  it("flags values over the limits", () => {
    const bad = [{ ...PROFILE[0], shortDescription: "x".repeat(121), commands: [{ command: "Bad-Name", description: "ok desc" }] }];
    expect(validateProfile(bad).length).toBe(2);
  });
});
