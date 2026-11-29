/** A base no real path resolves against: only used to read a candidate the way a browser would. */
const PROBE_ORIGIN = "http://next-path.invalid";
const MAX_LENGTH = 2048;

/** A tab, a newline or another control character: URL parsers drop some of them silently. */
function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Where to send the browser after signing in: a path on this site, or "/". `next` arrives in
 * a query string anyone can write, so only a relative path that starts with exactly one "/"
 * survives, read the way a browser reads it (backslashes become slashes, tabs and newlines
 * vanish, "." and ".." segments resolve) and refused when that reading names another origin or
 * starts with "//", a protocol-relative URL. No open redirect, on the server's redirect() or in
 * Better Auth's callbackURL.
 */
export function safeNextPath(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_LENGTH) return "/";
  if (!value.startsWith("/") || hasControlCharacter(value)) return "/";
  let url: URL;
  try {
    url = new URL(value, PROBE_ORIGIN);
  } catch {
    return "/";
  }
  if (url.origin !== PROBE_ORIGIN) return "/";
  const path = `${url.pathname}${url.search}${url.hash}`;
  return path.startsWith("//") ? "/" : path;
}

/** The sign-in page, told to come back to `next` (left out when it is home or not safe). */
export function signInPath(next: string): string {
  const path = safeNextPath(next);
  return path === "/" ? "/sign-in" : `/sign-in?next=${encodeURIComponent(path)}`;
}
