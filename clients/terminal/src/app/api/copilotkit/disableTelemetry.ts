/** Side-effect module imported BEFORE `@copilotkit/runtime/v2` so ESM import hoisting cannot
 *  initialize CopilotKit telemetry before the opt-out env flags are populated. */
process.env.COPILOTKIT_TELEMETRY_DISABLED ||= "true";
process.env.SCARF_ANALYTICS ||= "false";
