import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  buildApprovalResponseBody,
  parseToolApprovalRequest,
  parseToolApprovalResolved,
  type ToolApprovalState,
} from "../../workbench/toolApproval";
import { sanitizeInflightApprovals } from "../askSessionPersistence";
import { LucianToolApprovalCard } from "../lucian/LucianToolApprovalCard";

const UUID = "00000000-0000-4000-8000-000000000002";

function makeV2Approval(overrides: Partial<ToolApprovalState> = {}): ToolApprovalState {
  return {
    type: "tool-approval-request",
    version: 2,
    approval_id: UUID,
    turn_id: "t1",
    server: "demo",
    tool: "deploy",
    title: "Deploy service",
    description: "Deploy a build tag",
    message: "Allow demo tool 'deploy'?",
    parameters: [
      { name: "env", display_name: "env", value: "prod", editable: true, redacted: false },
      { name: "replicas", display_name: "replicas", value: "2", editable: true, redacted: false },
      { name: "api_token", display_name: "api_token", value: "[redacted]", editable: false, redacted: true },
    ],
    editable_arguments: { env: "prod", replicas: 2, api_token: "[redacted]" },
    interrupt_id: "strands:tina_mcp_approval:call_1",
    resumable: true,
    expires_at: Date.now() + 90_000,
    status: "pending",
    ...overrides,
  };
}

describe("tool-approval.v2 client parser & payload builder", () => {
  it("parses v2 request/resolved metadata and keeps v1 payloads unchanged", () => {
    const req = parseToolApprovalRequest({
      type: "tool-approval-request",
      version: 2,
      approval_id: UUID,
      turn_id: "t1",
      server: "demo",
      tool: "deploy",
      title: "Deploy",
      description: "Desc",
      message: "Msg",
      parameters: [
        { name: "env", display_name: "env", value: "prod", editable: true, redacted: false },
        { name: "token", display_name: "token", value: "[redacted]", editable: false, redacted: true },
      ],
      editable_arguments: { env: "prod", token: "[redacted]" },
      interrupt_id: "intr-1",
      resumable: true,
      expires_at: 1800000000000,
    });
    expect(req?.version).toBe(2);
    expect(req?.resumable).toBe(true);
    expect(req?.interrupt_id).toBe("intr-1");
    expect(req?.parameters[1].redacted).toBe(true);

    const res = parseToolApprovalResolved({
      type: "tool-approval-resolved",
      version: 2,
      approval_id: UUID,
      turn_id: "t1",
      outcome: "transformed",
      interrupt_id: "intr-1",
      reason: "scoped to staging",
    });
    expect(res).toMatchObject({ outcome: "transformed", version: 2, reason: "scoped to staging" });

    expect(buildApprovalResponseBody("s1", { approval_id: UUID, turn_id: "t1" }, "approve")).toEqual({
      session: "s1",
      approval_id: UUID,
      turn_id: "t1",
      decision: "approve",
    });
    expect(
      buildApprovalResponseBody(
        "s1",
        { approval_id: UUID, turn_id: "t1" },
        { decision: "transform", argument_patch: { env: "staging" }, reason: "safer" },
      ),
    ).toEqual({
      session: "s1",
      approval_id: UUID,
      turn_id: "t1",
      version: 2,
      decision: "transform",
      argument_patch: { env: "staging" },
      reason: "safer",
    });
    expect(
      buildApprovalResponseBody(
        "s1",
        { approval_id: UUID, turn_id: "t1" },
        { decision: "resume", interrupt_id: "intr-1" },
      ),
    ).toEqual({
      session: "s1",
      approval_id: UUID,
      turn_id: "t1",
      version: 2,
      decision: "resume",
      interrupt_id: "intr-1",
    });
  });

  it("preserves v2 fields and transformed/resumed statuses across inflight sanitization", () => {
    const out = sanitizeInflightApprovals([
      makeV2Approval({ status: "transformed", reason: "staging only" }),
      makeV2Approval({ approval_id: "00000000-0000-4000-8000-000000000003", status: "resumed" }),
    ]);
    expect(out).toHaveLength(2);
    expect(out[0].status).toBe("transformed");
    expect(out[0].reason).toBe("staging only");
    expect(out[0].resumable).toBe(true);
    expect(out[0].parameters[2].redacted).toBe(true);
    expect(out[1].status).toBe("resumed");
  });
});

describe("LucianToolApprovalCard Beautiful UI Phase 2B", () => {
  afterEach(() => cleanup());

  it("opens inline Fine-tune inspector, locks redacted fields, and submits typed argument_patch", () => {
    const onDecision = vi.fn();
    render(<LucianToolApprovalCard approval={makeV2Approval()} onDecision={onDecision} />);

    // Never renders an "always allow" control (forbidden by tool-approval.v1/v2).
    expect(screen.queryByText(/always allow/i)).toBeNull();
    expect(screen.getByText("Resumable")).toBeTruthy();

    fireEvent.click(screen.getByTestId("approval-edit-btn"));
    expect(screen.getByTestId("approval-transform-editor")).toBeTruthy();

    // Redacted secret field is locked & disabled.
    const secretInput = screen.getByLabelText(/api_token/i) as HTMLInputElement;
    expect(secretInput.disabled).toBe(true);
    expect(secretInput.value).toBe("[redacted]");

    // Rejects submitting without edits.
    fireEvent.click(screen.getByTestId("approval-apply-transform-btn"));
    expect(screen.getByTestId("approval-transform-error").textContent).toMatch(/No parameter changes/i);
    expect(onDecision).not.toHaveBeenCalled();

    // Escape inside editor closes edit mode without denying the call.
    fireEvent.keyDown(screen.getByTestId("approval-transform-editor"), { key: "Escape" });
    expect(screen.queryByTestId("approval-transform-editor")).toBeNull();
    expect(onDecision).not.toHaveBeenCalled();

    // Re-open, edit string + number + reason, submit via Ctrl+Enter.
    fireEvent.click(screen.getByTestId("approval-edit-btn"));
    fireEvent.change(screen.getByLabelText(/^env$/i), { target: { value: "staging" } });
    fireEvent.change(screen.getByLabelText(/^replicas$/i), { target: { value: "4" } });
    fireEvent.change(screen.getByLabelText(/Reason/i), { target: { value: "Verify on staging" } });
    fireEvent.keyDown(screen.getByTestId("approval-transform-editor"), { key: "Enter", ctrlKey: true });

    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(onDecision).toHaveBeenCalledWith(UUID, {
      decision: "transform",
      argument_patch: { env: "staging", replicas: 4 },
      reason: "Verify on staging",
    });
  });

  it("hides Edit for legacy v1 requests and renders Resume on resumable expired/cancelled cards", () => {
    const onDecision = vi.fn();
    const { rerender } = render(
      <LucianToolApprovalCard
        approval={makeV2Approval({
          version: undefined,
          resumable: false,
          interrupt_id: undefined,
          editable_arguments: undefined,
        })}
        onDecision={onDecision}
      />,
    );
    expect(screen.queryByTestId("approval-edit-btn")).toBeNull();

    rerender(
      <LucianToolApprovalCard
        approval={makeV2Approval({ status: "expired" })}
        onDecision={onDecision}
      />,
    );
    fireEvent.click(screen.getByTestId("approval-resume-btn"));
    expect(onDecision).toHaveBeenCalledWith(UUID, {
      decision: "resume",
      interrupt_id: "strands:tina_mcp_approval:call_1",
    });

    rerender(
      <LucianToolApprovalCard
        approval={makeV2Approval({ status: "transformed", reason: "staging only" })}
        onDecision={onDecision}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("Approved with edits · staging only");

    // P1 #4: v2 card WITHOUT editable_arguments hides Edit button.
    rerender(
      <LucianToolApprovalCard
        approval={makeV2Approval({ editable_arguments: undefined })}
        onDecision={onDecision}
      />,
    );
    expect(screen.queryByTestId("approval-edit-btn")).toBeNull();

    // P2 #9: cancelled resumable card shows Cancelled badge (not Paused).
    rerender(
      <LucianToolApprovalCard
        approval={makeV2Approval({ status: "cancelled" })}
        onDecision={onDecision}
      />,
    );
    expect(screen.getByText("Cancelled")).toBeTruthy();
    expect(screen.getByTestId("approval-resume-btn")).toBeTruthy();
  });

  it("caps oversized editable_arguments in inflight persistence and keeps drafts open on submit", () => {
    const sanitized = sanitizeInflightApprovals([
      makeV2Approval({ editable_arguments: { big: "x".repeat(20_000) } }),
    ]);
    expect(sanitized).toHaveLength(1);
    expect(sanitized[0].editable_arguments).toBeUndefined();

    const onDecision = vi.fn();
    render(<LucianToolApprovalCard approval={makeV2Approval()} onDecision={onDecision} />);
    fireEvent.click(screen.getByTestId("approval-edit-btn"));
    fireEvent.change(screen.getByLabelText(/^env$/i), { target: { value: "canary" } });
    fireEvent.click(screen.getByTestId("approval-apply-transform-btn"));
    expect(onDecision).toHaveBeenCalledTimes(1);
    // Editor stays open while POST is pending/fails so typed drafts are preserved.
    expect(screen.getByTestId("approval-transform-editor")).toBeTruthy();
    expect((screen.getByLabelText(/^env$/i) as HTMLInputElement).value).toBe("canary");
  });
});
