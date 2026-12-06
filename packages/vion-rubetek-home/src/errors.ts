/**
 * The failures of the Rubetek clouds — the same ladder the Python wrapper raises: the sign-in problems, the
 * rate limit and the rest. Every one carries the status and the parsed body when the cloud sent them.
 */

export class RubetekError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** No refresh token yet — the account has to sign in first. */
export class AuthorizationRequiredError extends RubetekError {}

/** The cloud refused the token (401) and the refresh did not help. */
export class UnauthorizedError extends RubetekError {}

/** The request ran past its timeout. */
export class TimeoutError extends RubetekError {}

/** The connection to the cloud failed. */
export class ConnectorError extends RubetekError {}

/** The cloud pushed back with a 429 — the retries ran out. */
export class DdosError extends RubetekError {}

/** Any other unsuccessful answer: the error or error_description of the body. */
export class UnknownError extends RubetekError {}
