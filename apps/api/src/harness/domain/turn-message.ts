import type { UIMessage } from '@junction/shared/v1';

/** What a call left unanswered by a cancelled run is answered with. */
export const CANCELLED_CALL = 'Cancelled before it was answered.';
/** And by a run that failed. */
export const FAILED_CALL = 'The run failed before this call was answered.';

/** The transcript message an attempt of a turn streams into. A retry writes a new one rather than rewinding this. */
export function turnMessageId(frameId: string, attempt: number): string {
  return `${turnMessagePrefix(frameId)}${attempt}`;
}

/** What the messages of every attempt of a turn start with. */
export function turnMessagePrefix(frameId: string): string {
  return `msg_${frameId.slice(4)}_`;
}

/**
 * A turn's message as it stands when the turn will go no further, so the
 * next prompt has a result for every call in it: a call the model was still
 * writing is dropped, and one that was never answered is answered with
 * `errorText`. Null when there was nothing to settle.
 */
export function settleUnanswered(message: UIMessage, errorText: string): UIMessage | null {
  let changed = false;
  const parts: UIMessage['parts'] = [];
  for (const part of message.parts) {
    const tool = part as Record<string, unknown>;
    const isTool = typeof tool.toolCallId === 'string' && (part.type === 'dynamic-tool' || part.type.startsWith('tool-'));
    if (!isTool) {
      parts.push(part);
      continue;
    }
    if (tool.state === 'input-streaming') {
      changed = true;
      continue;
    }
    if (tool.state === 'input-available' || tool.state === 'approval-requested' || tool.state === 'approval-responded') {
      changed = true;
      const { output: _output, ...rest } = tool;
      parts.push({ ...rest, state: 'output-error', errorText } as unknown as UIMessage['parts'][number]);
      continue;
    }
    parts.push(part);
  }
  return changed ? { ...message, parts } : null;
}
