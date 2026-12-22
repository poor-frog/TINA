export type ToolApprovalParameter = {
  name: string;
  display_name: string;
  value: string;
  editable?: boolean;
  redacted?: boolean;
};

export type ToolApprovalRequest = {
  type: "tool-approval-request";
  version?: 2;
  approval_id: string;
  turn_id: string;
  server: string;
  tool: string;
  title: string;
  description: string;
  message: string;
  parameters: ToolApprovalParameter[];
  editable_arguments?: Record<string, unknown>;
  interrupt_id?: string;
  resumable?: boolean;
  expires_at: number;
};

export type ToolApprovalOutcome =
  | "approved"
  | "denied"
  | "transformed"
  | "resumed"
  | "expired"
  | "cancelled";

export type ToolApprovalDecision =
  | "approve"
  | "deny"
  | {
      decision: "transform";
      arguments?: Record<string, unknown>;
      argument_patch?: Record<string, unknown>;
      reason?: string;
    }
  | {
      decision: "resume";
      interrupt_id: string;
    };

export type ToolApprovalResolved = {
  type: "tool-approval-resolved";
  version?: 2;
  approval_id: string;
  turn_id: string;
  outcome: ToolApprovalOutcome;
  interrupt_id?: string;
  reason?: string;
};

export type ToolApprovalState = ToolApprovalRequest & {
  status: "pending" | "submitting" | ToolApprovalOutcome;
  error?: string;
  reason?: string;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const VALID_OUTCOMES = new Set<string>([
  "approved",
  "denied",
  "transformed",
  "resumed",
  "expired",
  "cancelled",
]);

export function parseToolApprovalRequest(value: unknown): ToolApprovalRequest | null {
  if (!isObject(value) || value.type !== "tool-approval-request") return null;
  if (typeof value.approval_id !== "string" || typeof value.turn_id !== "string"
      || typeof value.server !== "string" || typeof value.tool !== "string"
      || typeof value.title !== "string" || typeof value.description !== "string"
      || typeof value.message !== "string" || typeof value.expires_at !== "number"
      || !Number.isInteger(value.expires_at) || !Array.isArray(value.parameters)
      || value.parameters.length > 20) return null;
  const parameters: ToolApprovalParameter[] = [];
  for (const parameter of value.parameters) {
    if (!isObject(parameter) || typeof parameter.name !== "string"
        || typeof parameter.display_name !== "string" || typeof parameter.value !== "string") return null;
    parameters.push({
      name: parameter.name,
      display_name: parameter.display_name,
      value: parameter.value,
      ...(typeof parameter.editable === "boolean" ? { editable: parameter.editable } : {}),
      ...(typeof parameter.redacted === "boolean" ? { redacted: parameter.redacted } : {}),
    });
  }
  const editable_arguments =
    isObject(value.editable_arguments) && Object.keys(value.editable_arguments).length <= 64
      ? { ...value.editable_arguments }
      : undefined;
  const interrupt_id =
    typeof value.interrupt_id === "string" && value.interrupt_id.trim()
      ? value.interrupt_id.trim().slice(0, 256)
      : undefined;
  const resumable = typeof value.resumable === "boolean" ? value.resumable : undefined;
  const version = value.version === 2 ? 2 : undefined;

  return {
    type: "tool-approval-request",
    ...(version ? { version } : {}),
    approval_id: value.approval_id,
    turn_id: value.turn_id,
    server: value.server,
    tool: value.tool,
    title: value.title,
    description: value.description,
    message: value.message,
    parameters,
    ...(editable_arguments ? { editable_arguments } : {}),
    ...(interrupt_id ? { interrupt_id } : {}),
    ...(resumable !== undefined ? { resumable } : {}),
    expires_at: value.expires_at,
  };
}

export function parseToolApprovalResolved(value: unknown): ToolApprovalResolved | null {
  if (!isObject(value) || value.type !== "tool-approval-resolved"
      || typeof value.approval_id !== "string" || typeof value.turn_id !== "string"
      || !VALID_OUTCOMES.has(String(value.outcome))) return null;
  const interrupt_id =
    typeof value.interrupt_id === "string" && value.interrupt_id.trim()
      ? value.interrupt_id.trim().slice(0, 256)
      : undefined;
  const reason =
    typeof value.reason === "string" && value.reason.trim()
      ? value.reason.trim().slice(0, 240)
      : undefined;
  return {
    type: "tool-approval-resolved",
    ...(value.version === 2 ? { version: 2 as const } : {}),
    approval_id: value.approval_id,
    turn_id: value.turn_id,
    outcome: value.outcome as ToolApprovalOutcome,
    ...(interrupt_id ? { interrupt_id } : {}),
    ...(reason ? { reason } : {}),
  };
}

export function buildApprovalResponseBody(
  session: string,
  approval: Pick<ToolApprovalRequest, "approval_id" | "turn_id">,
  decision: ToolApprovalDecision,
): Record<string, unknown> {
  if (typeof decision === "string") {
    return {
      session,
      approval_id: approval.approval_id,
      turn_id: approval.turn_id,
      decision,
    };
  }
  if (decision.decision === "resume") {
    return {
      session,
      approval_id: approval.approval_id,
      turn_id: approval.turn_id,
      version: 2,
      decision: "resume",
      interrupt_id: decision.interrupt_id,
    };
  }
  return {
    session,
    approval_id: approval.approval_id,
    turn_id: approval.turn_id,
    version: 2,
    decision: "transform",
    ...(decision.arguments ? { arguments: decision.arguments } : {}),
    ...(decision.argument_patch ? { argument_patch: decision.argument_patch } : {}),
    ...(decision.reason?.trim() ? { reason: decision.reason.trim().slice(0, 240) } : {}),
  };
}
