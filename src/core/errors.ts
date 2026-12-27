/** Application errors shared by services and their HTTP adapter. */
export class AppError extends Error {
  public details?: unknown;

  constructor(
    public statusCode: number,
    message: string,
    public isOperational = true,
  ) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class NotFoundError extends AppError {
  constructor(message = "Resource not found") {
    super(404, message);
  }
}

export class BadRequestError extends AppError {
  constructor(message = "Bad request") {
    super(400, message);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Unauthorized") {
    super(401, message);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "Forbidden") {
    super(403, message);
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super(409, message);
  }
}

export class PayloadTooLargeError extends AppError {
  constructor(message = "Payload too large") {
    super(413, message);
  }
}

/**
 * The change was written and a reload was triggered, but the broker did not
 * confirm it within the verification budget. The files/settings are already
 * persisted, so the broker will apply them on its next reload or restart — this
 * signals that live confirmation did not land in time, not that the change was lost.
 */
export class BrokerNotConfirmedError extends AppError {
  constructor(message = "Broker did not confirm the change within the verification window") {
    super(503, message);
  }
}
