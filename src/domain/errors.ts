export interface PromptIssue {
  /** The request field the rule belongs to (`body`, `note`, `percent`, `reason`, ...). */
  field: string;
  message: string;
}

/** Base class: a stable machine `code` plus a message, mapped to HTTP by the interface layer. */
export abstract class RegistryError extends Error {
  abstract readonly code: string;
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** A draft or a transition breaks a registry rule; lists every broken rule. */
export class PromptInvalidError extends RegistryError {
  readonly code = 'PROMPT_INVALID';
  readonly issues: readonly PromptIssue[];
  constructor(issues: readonly PromptIssue[]) {
    super(issues[0]?.message ?? 'The prompt change breaks a registry rule');
    this.issues = issues;
  }
}

/** `expectedVersion` is stale: someone else changed the rollout first. Nothing was written. */
export class PromptConflictError extends RegistryError {
  readonly code = 'PROMPT_CONFLICT';
  constructor() {
    super('The prompt rollout was changed by someone else. Reload and try again.');
  }
}

/** A rollout needs a finished, passing offline eval of the candidate. */
export class PromptEvalRequiredError extends RegistryError {
  readonly code = 'PROMPT_EVAL_REQUIRED';
  constructor() {
    super('The candidate needs a finished offline eval run that passed the gate.');
  }
}

/** The passing eval compared the candidate with a version that no longer serves the stable arm. */
export class PromptEvalStaleError extends RegistryError {
  readonly code = 'PROMPT_EVAL_STALE';
  constructor() {
    super('The eval of this candidate ran against an older stable version. Run the eval again.');
  }
}

/** One eval run per key may be queued or running at a time. */
export class PromptEvalRunningError extends RegistryError {
  readonly code = 'PROMPT_EVAL_RUNNING';
  constructor() {
    super('An eval of this prompt key is already queued or running.');
  }
}

export class PromptNotFoundError extends RegistryError {
  readonly code = 'NOT_FOUND';
}
