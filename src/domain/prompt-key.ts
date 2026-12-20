/** Registry key: `<operation>` or `<operation>:<suffix>`, e.g. `summarize_ticket:short`. */
export const PROMPT_KEY_PATTERN = /^[a-z0-9_]+(:[a-z0-9_-]+)*$/;
export const PROMPT_KEY_MAX_LENGTH = 120;

export function isValidPromptKey(key: string): boolean {
  return key.length > 0 && key.length <= PROMPT_KEY_MAX_LENGTH && PROMPT_KEY_PATTERN.test(key);
}

/** The operation a key belongs to: the part before the first `:`. */
export function operationOfPromptKey(key: string): string {
  const colon = key.indexOf(':');
  return colon === -1 ? key : key.slice(0, colon);
}

/** Offline eval calls use their own operation name so they never count as traffic. */
export const EVAL_OPERATION_PREFIX = 'eval_';

export function evalOperationOf(operation: string): string {
  return `${EVAL_OPERATION_PREFIX}${operation}`;
}

export function isEvalOperation(operation: string): boolean {
  return operation.startsWith(EVAL_OPERATION_PREFIX);
}
