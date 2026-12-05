export type ErrorCode =
  | "INVALID_REQUEST"
  | "NO_CONTEXT"
  | "NOT_A_MEMBER"
  | "NAME_IN_USE"
  | "NOT_READY"
  | "STALE_ATTEMPT"
  | "KEY_CONFLICT"
  | "SUBMISSION_CONFLICT"
  | "UNKNOWN_GOAL"
  | "UNKNOWN_TASK"
  | "UNKNOWN_ARTIFACT"
  | "NO_CURRENT_GOAL"
  | "SERVICE_UNAVAILABLE"
  | "INTERNAL";

const EXIT_CODES: Record<ErrorCode, number> = {
  INVALID_REQUEST: 2,
  UNKNOWN_GOAL: 2,
  UNKNOWN_TASK: 2,
  UNKNOWN_ARTIFACT: 2,
  NO_CURRENT_GOAL: 2,
  NO_CONTEXT: 3,
  NOT_A_MEMBER: 3,
  NAME_IN_USE: 3,
  NOT_READY: 3,
  STALE_ATTEMPT: 3,
  KEY_CONFLICT: 3,
  SUBMISSION_CONFLICT: 3,
  SERVICE_UNAVAILABLE: 4,
  INTERNAL: 4,
};

export class WeftError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "WeftError";
    this.code = code;
  }

  get exitCode(): number {
    return EXIT_CODES[this.code];
  }
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && value in EXIT_CODES;
}
