type FailureEvent = "trade_tick_failed" | "capture_failed" | "poll_plans_failed" | "backup_failed";

export function logFailure(event: FailureEvent, error: unknown) {
  const error_type = error instanceof Error ? error.constructor.name : "Unknown";
  console.error(JSON.stringify({ event, error_type }));
}

export class DomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
  ) {
    super(message);
    this.name = "DomainError";
  }
}
