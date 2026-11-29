import { apiError } from "@clavis/shared";

/** A sentence for a failure the API did not explain itself, by HTTP status. */
function genericMessage(status: number): string {
  if (status === 401) return "You are signed out. Sign in again to continue.";
  if (status === 403) return "You do not have access to this.";
  if (status === 404) return "This could not be found.";
  if (status === 429) return "Too many requests. Wait a moment and try again.";
  if (status >= 500) return "Clavis could not complete the request. Try again in a moment.";
  return "The request failed.";
}

/**
 * A failed call to api-service, from server or client code. `code` is the API's own `error`
 * when it sent an error body, else `http_<status>` (the CSRF check's plain-text 403, the
 * rewrite's plain-text 500 while api-service is down), `api_unreachable` when no answer came
 * back at all, or `invalid_response` when a success did not match its schema. `message` is
 * always a sentence fit to show: the API's own `message`, or a generic one. A body that is not
 * an API error (HTML, a proxy's text) is never echoed.
 */
export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message?: string, options?: { cause?: unknown }) {
    super(message ?? genericMessage(status), options);
    this.status = status;
    this.code = code;
  }
}

/**
 * Whether a call under /api/orgs/:orgId was refused because the reader no longer belongs to that
 * Organization (orgContext's `403 forbidden`): another admin removed them, or deleted it. Nothing
 * on the page can work again; "/" takes them to the Organization they belong to now.
 */
export function noLongerMember(caught: unknown): boolean {
  return caught instanceof ApiError && caught.code === "forbidden";
}

/**
 * The sentence to show for a failed call: an ApiError's own message, else `fallback` (anything
 * else that was thrown is a bug, never an answer of the API).
 */
export function failureMessage(caught: unknown, fallback: string): string {
  return caught instanceof ApiError ? caught.message : fallback;
}

/** The ApiError a non-2xx response stands for. Reads the body. */
export async function readApiError(response: Response): Promise<ApiError> {
  let body: unknown = null;
  try {
    body = JSON.parse(await response.text());
  } catch {
    // Plain text or HTML: there is no code to read.
  }
  // The shared schema is not strict: an error body with more fields keeps its code.
  const parsed = apiError.safeParse(body);
  if (!parsed.success) return new ApiError(response.status, `http_${response.status}`);
  return new ApiError(response.status, parsed.data.error, parsed.data.message || undefined);
}

/** No answer at all: connection refused, a timeout, the browser offline. */
export function unreachableApiError(cause: unknown): ApiError {
  return new ApiError(
    503,
    "api_unreachable",
    "Clavis cannot reach its API right now. Try again in a moment.",
    { cause },
  );
}
