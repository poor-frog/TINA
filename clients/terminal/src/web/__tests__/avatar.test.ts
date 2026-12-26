import { describe, expect, it } from "vitest";
import { resolveSpeakerAvatarImage, resolveUserAvatarImage, validGoogleAvatarUrl } from "../Avatar";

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

describe("resolveSpeakerAvatarImage", () => {
  const currentUser = { name: "Quang Thanh", image: "https://lh3.googleusercontent.com/a/me=s96-c" };
  const otherAvatar = "https://lh4.googleusercontent.com/a-/other-participant=s96-c";

  it("shows captured Google Meet avatars for other participants", () => {
    expect(resolveSpeakerAvatarImage(otherAvatar, "Minh Anh", currentUser)).toBe(otherAvatar);
  });

  it("prefers captured Google Meet avatar and falls back to signed-in user photo for self", () => {
    expect(resolveSpeakerAvatarImage(otherAvatar, "Quang Thanh", currentUser)).toBe(otherAvatar);
    expect(resolveSpeakerAvatarImage(undefined, "Quang Thanh", currentUser)).toBe(currentUser.image);
    expect(resolveSpeakerAvatarImage(undefined, "Minh Anh", currentUser)).toBeNull();
  });

  it("rejects untrusted URLs, unknown speakers, and unverified labels", () => {
    expect(validGoogleAvatarUrl("http://lh3.googleusercontent.com/a/me")).toBeNull();
    expect(validGoogleAvatarUrl("https://evil.example.com/a/me.png")).toBeNull();
    expect(validGoogleAvatarUrl("https://user@lh3.googleusercontent.com/a/me")).toBeNull();
    expect(validGoogleAvatarUrl("https://lh3.googleusercontent.com:8443/a/me")).toBeNull();
    expect(resolveSpeakerAvatarImage("https://evil.example.com/a/me.png", "Minh Anh", currentUser)).toBeNull();
    expect(resolveSpeakerAvatarImage(otherAvatar, "Unknown speaker", currentUser)).toBeNull();
    expect(resolveSpeakerAvatarImage(otherAvatar, "Minh Anh (Unverified)", currentUser)).toBeNull();
  });
});
