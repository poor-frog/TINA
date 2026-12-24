import { describe, expect, it } from "vitest";
import { resolveUserAvatarImage } from "../Avatar";

describe("resolveUserAvatarImage", () => {
  const user = { name: "Nam Thái Việt", image: "https://example.com/nam.jpg" };

  it("matches exact and reordered Vietnamese names with diacritics", () => {
    expect(resolveUserAvatarImage("Nam Thái Việt", user)).toBe(user.image);
    expect(resolveUserAvatarImage("Thái Việt Nam", user)).toBe(user.image);
    expect(resolveUserAvatarImage("Nam Viet", user)).toBe(user.image);
  });

  it("matches abbreviated Microsoft Teams display names against the signed-in user", () => {
    expect(resolveUserAvatarImage("v nam", user)).toBe(user.image);
    expect(resolveUserAvatarImage("Nam V.", user)).toBe(user.image);
    expect(resolveUserAvatarImage("T. V. Nam", user)).toBe(user.image);
    expect(resolveUserAvatarImage("v nam (Guest)", user)).toBe(user.image);
    expect(resolveUserAvatarImage("v nam (Bạn)", user)).toBe(user.image);
    expect(resolveUserAvatarImage("v nam (Ba\u0323n)", user)).toBe(user.image);
    expect(resolveUserAvatarImage("v nam (Kha\u0301ch)", user)).toBe(user.image);
  });

  it("blocks unverified spoofing, reverse-direction leaks, digits, and catastrophic backtracking", () => {
    expect(resolveUserAvatarImage("v nam (External) (Unverified)", user)).toBeNull();
    expect(resolveUserAvatarImage("Nam Thái Việt (Unverified)", user)).toBeNull();
    expect(resolveUserAvatarImage("Văn Nam", { name: "v nam", image: user.image })).toBeNull();
    expect(resolveUserAvatarImage("Nam 2", { name: "Nam 2026", image: user.image })).toBeNull();

    const repeatedUser = {
      name: "x aa ab ac ad ae af ag ah ai aj ak ba",
      image: user.image,
    };
    const repeatedPerson = "x " + "a ".repeat(12).trim();
    const started = performance.now();
    expect(resolveUserAvatarImage(repeatedPerson, repeatedUser)).toBeNull();
    expect(performance.now() - started).toBeLessThan(50);
  });

  it("does not leak the user's avatar onto other participants or ambiguous initials", () => {
    expect(resolveUserAvatarImage("Văn Nam", user)).toBeNull();
    expect(resolveUserAvatarImage("v minh", user)).toBeNull();
    expect(resolveUserAvatarImage("n v", user)).toBeNull();
    expect(resolveUserAvatarImage("v v nam", user)).toBeNull();
    expect(resolveUserAvatarImage("Nam", user)).toBeNull();
    expect(resolveUserAvatarImage("Unknown speaker", user)).toBeNull();
    expect(resolveUserAvatarImage("", user)).toBeNull();
  });

  it("returns null when the signed-in user has no avatar image", () => {
    expect(resolveUserAvatarImage("v nam", { name: "Nam Thái Việt", image: null })).toBeNull();
  });
});
