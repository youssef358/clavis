import { THEME_SCRIPT } from "@/lib/theme";

/**
 * The theme script, for the root layout's <head>: it runs before the body is parsed, so no page
 * flashes the wrong mode. Under a Content-Security-Policy the script is allowed by the request's
 * nonce, passed here; its hash alone is not enough, since the App Router emits other inline
 * scripts per request.
 */
export function ThemeScript({ nonce }: { nonce?: string }) {
  return <script nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />;
}
