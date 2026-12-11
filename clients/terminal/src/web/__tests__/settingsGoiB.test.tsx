import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { TokensPanel } from "../../surfaces/tokens";
import { SharedWorkspacesPanel } from "../SharedWorkspacesPanel";

vi.mock("../../surfaces/tokensApi", () => ({
  TOKEN_SCOPES: ["bot", "tx", "browser"],
  listTokens: vi.fn(),
  createToken: vi.fn(),
  revokeToken: vi.fn(),
}));

vi.mock("../../surfaces/workspaceApi", () => ({
  getGitToken: vi.fn(),
  setGitToken: vi.fn(),
  readAttachedWorkspaces: vi.fn(),
  readActiveSet: vi.fn(),
  listSharedMemberships: vi.fn(),
  listWorkspaceMembers: vi.fn(),
  listWorkspaceInvites: vi.fn(),
  mintInvite: vi.fn(),
  sendWorkspaceInviteLinkByEmail: vi.fn(),
  createSharedWorkspace: vi.fn(),
  leaveWorkspace: vi.fn(),
  removeWorkspaceMember: vi.fn(),
  revokeWorkspaceInvite: vi.fn(),
  setSharedActive: vi.fn(),
  setWorkspaceMemberRole: vi.fn(),
  shareEnableWorkspace: vi.fn(),
}));

import * as tokensApi from "../../surfaces/tokensApi";
import * as workspaceApi from "../../surfaces/workspaceApi";

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("Settings Hub Gói B Lucian upgrades", () => {
  it("TokensPanel uses #031 Custom select listbox, #433 checkboxes, #008 one-time token copy, and #003 hold-to-revoke", async () => {
    vi.mocked(tokensApi.listTokens).mockResolvedValue([
      { id: 7, name: "CLI key", scopes: ["bot", "tx"], created_at: "2026-12-01T00:00:00Z", expires_at: null },
    ]);
    vi.mocked(tokensApi.createToken).mockResolvedValue({
      id: 8,
      token: "tina_live_secret_xyz",
      scopes: ["bot", "tx", "browser"],
    } as never);
    vi.mocked(tokensApi.revokeToken).mockResolvedValue(undefined as never);

    render(<TokensPanel />);
    expect(await screen.findByText("CLI key")).toBeTruthy();

    // #031 Custom select listbox: accessible name includes both label and selected value (P0 #5)
    const expiryBtn = screen.getByRole("button", { name: /Expiration.*Never expires/i });
    expect(expiryBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(expiryBtn);
    expect(expiryBtn.getAttribute("aria-expanded")).toBe("true");
    const listbox = screen.getByRole("listbox", { name: "Token expiration" });
    fireEvent.click(within(listbox).getByRole("option", { name: /30 days/i }));
    expect(expiryBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("button", { name: /Expiration.*30 days/i })).toBe(expiryBtn);

    // #433 Checkboxes for scopes toggle cleanly
    const browserBox = screen.getByRole("checkbox", { name: "Browse web" }) as HTMLInputElement;
    expect(browserBox.checked).toBe(true);
    fireEvent.click(browserBox);
    expect(browserBox.checked).toBe(false);

    // Minting a token shows #008 LucianCopyInvite with the one-time token
    fireEvent.change(screen.getByLabelText("Token name"), { target: { value: "Deploy script" } });
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));
    await waitFor(() =>
      expect(tokensApi.createToken).toHaveBeenCalledWith({
        scopes: ["bot", "tx"],
        name: "Deploy script",
        expiresIn: 30 * 86400,
      }),
    );
    const tokenField = (await screen.findByLabelText("Created API token")) as HTMLInputElement;
    expect(tokenField.value).toBe("tina_live_secret_xyz");
    expect(screen.getByRole("button", { name: "Copy token" })).toBeTruthy();

    // #003 Hold-to-revoke does not revoke on accidental single click
    const revokeBtn = screen.getByRole("button", { name: "Hold to revoke CLI key" });
    fireEvent.click(revokeBtn);
    expect(tokensApi.revokeToken).not.toHaveBeenCalled();
  });

  it("SharedWorkspacesPanel uses #473 Invite people email chips + role selector and #008 copy invite link", async () => {
    vi.mocked(workspaceApi.readAttachedWorkspaces).mockResolvedValue({ active: null, slots: {} });
    vi.mocked(workspaceApi.readActiveSet).mockResolvedValue({ subject: "u_1", active: [] });
    vi.mocked(workspaceApi.listSharedMemberships).mockResolvedValue([
      { workspace_id: "eng-syncs", role: "owner" } as never,
    ]);
    vi.mocked(workspaceApi.listWorkspaceMembers).mockResolvedValue([
      { subject: "u_1", email: "owner@company.com", role: "owner" } as never,
    ]);
    vi.mocked(workspaceApi.listWorkspaceInvites).mockResolvedValue([]);
    vi.mocked(workspaceApi.mintInvite).mockResolvedValue({
      token: "inv_abc123",
      email_delivery: { sent: ["alice@company.com"], failed: [], skipped: false },
    } as never);

    render(<SharedWorkspacesPanel />);
    const inviteCard = await screen.findByTestId("lucian-invite-card");

    // Typing an invalid email shows validation feedback without calling mintInvite
    const emailInput = within(inviteCard).getByLabelText("Optional invite emails") as HTMLInputElement;
    fireEvent.change(emailInput, { target: { value: "not-an-email" } });
    fireEvent.keyDown(emailInput, { key: "Enter" });
    expect(within(inviteCard).getByText("Enter a valid email address")).toBeTruthy();

    // Typing a valid email turns it into an initial-avatar chip
    fireEvent.change(emailInput, { target: { value: "alice@company.com" } });
    fireEvent.keyDown(emailInput, { key: "Enter" });
    expect(within(inviteCard).getByText("alice@company.com")).toBeTruthy();
    expect(emailInput.value).toBe("");

    // Switching role to Owner and clicking Send invites calls mintInvite & renders #008 copy bar
    fireEvent.change(within(inviteCard).getByLabelText("Invite role"), { target: { value: "owner" } });
    fireEvent.click(within(inviteCard).getByRole("button", { name: /Send invites/i }));

    await waitFor(() =>
      expect(workspaceApi.mintInvite).toHaveBeenCalledWith(
        expect.objectContaining({
          workspace_id: "eng-syncs",
          role: "owner",
          mode: "open",
          notify_emails: ["alice@company.com"],
        }),
      ),
    );
    const linkInput = (await screen.findByLabelText("Generated invite link")) as HTMLInputElement;
    expect(linkInput.value).toContain("?invite=inv_abc123");
    expect(screen.getByRole("button", { name: "Copy link" })).toBeTruthy();
  });
});
