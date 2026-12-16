import type { ApprovalOverride, ApprovalPolicy, RunApprovals, WorkflowNode } from '@junction/shared/v1';

/** `resolvedBy` on an approval an override cleared rather than a person. */
export const APPROVED_BY_OVERRIDE = 'junction:approval-override';

/**
 * What an override says about one tool: `allow` or `require`, or nothing.
 * A tool named in a list beats `'*'`.
 */
export function overrideSays(override: ApprovalOverride | undefined, toolName: string): 'allow' | 'require' | null {
  if (!override) return null;
  if (Array.isArray(override.require) && override.require.includes(toolName)) return 'require';
  if (Array.isArray(override.allow) && override.allow.includes(toolName)) return 'allow';
  if (override.require === '*') return 'require';
  if (override.allow === '*') return 'allow';
  return null;
}

/** The overrides alone: the run's, then its conversation's. Null when neither has a say. */
export function overridesSay(approvals: RunApprovals | null | undefined, toolName: string): 'allow' | 'require' | null {
  return overrideSays(approvals?.run, toolName) ?? overrideSays(approvals?.conversation, toolName);
}

/**
 * Whether a call to `toolName` asks first: the run's override, then its
 * conversation's, then the definition's `approval`. The SQL in
 * `PostgresHarnessStore.offerAll` says the same for `require`; keep them together.
 */
export function requiresApproval(policy: ApprovalPolicy | undefined, toolName: string, approvals?: RunApprovals | null): boolean {
  const said = overridesSay(approvals, toolName);
  if (said) return said === 'require';
  if (policy?.mode !== 'manual') return false;
  return policy.tools === undefined || policy.tools.includes(toolName);
}

/** A workflow node's `policy.approval` as the policy an agent would carry. */
export function nodeApproval(node: WorkflowNode): ApprovalPolicy | undefined {
  return node.policy?.approval === 'manual' ? { mode: 'manual' } : undefined;
}

/** What is wrong with an override as a caller sent it, or null. */
export function approvalOverrideProblem(override: unknown): string | null {
  if (typeof override !== 'object' || override === null || Array.isArray(override)) return 'An override is an object with `allow` and `require`.';
  const { allow, require, ...rest } = override as Record<string, unknown>;
  const extra = Object.keys(rest);
  if (extra.length > 0) return `Unknown field${extra.length > 1 ? 's' : ''}: ${extra.join(', ')}. An override has \`allow\` and \`require\`.`;
  for (const [name, list] of [['allow', allow], ['require', require]] as const) {
    if (list === undefined || list === '*') continue;
    if (!Array.isArray(list) || list.some((tool) => typeof tool !== 'string' || tool.length === 0)) return `\`${name}\` is "*" or a list of tool names.`;
  }
  if (allow === '*' && require === '*') return '`allow` and `require` cannot both be "*".';
  if (Array.isArray(allow) && Array.isArray(require)) {
    const both = allow.filter((tool) => (require as string[]).includes(tool));
    if (both.length > 0) return `Named in both \`allow\` and \`require\`: ${both.join(', ')}.`;
  }
  return null;
}

/** Null for an override that says nothing, so a cleared one is stored as none. */
export function normalizedOverride(override: ApprovalOverride | null | undefined): ApprovalOverride | null {
  if (!override) return null;
  const out: ApprovalOverride = {};
  if (override.allow !== undefined && (override.allow === '*' || override.allow.length > 0)) out.allow = override.allow;
  if (override.require !== undefined && (override.require === '*' || override.require.length > 0)) out.require = override.require;
  return out.allow === undefined && out.require === undefined ? null : out;
}
