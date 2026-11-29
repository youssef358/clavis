// Where the browser tests run, on 127.0.0.1 only. Next fixes its rewrites at `next build`, so
// the build under test must be made for these addresses:
//
//   API_INTERNAL_URL=http://127.0.0.1:3901 CHAT_INTERNAL_URL=http://127.0.0.1:3902 \
//     pnpm --filter @clavis/web-app build
//
// CI's browser job builds exactly so (.github/workflows/ci.yml).

/** `next start` on the last build. */
export const WEB_PORT = 3900;
/** The stub api-service (test/browser/stub-api.ts): the build's API_INTERNAL_URL. */
export const API_PORT = 3901;
/** The stub chat service (test/browser/stub-chat.ts): the build's CHAT_INTERNAL_URL. */
export const CHAT_PORT = 3902;

export const WEB_ORIGIN = `http://127.0.0.1:${WEB_PORT}`;
export const API_ORIGIN = `http://127.0.0.1:${API_PORT}`;
export const CHAT_ORIGIN = `http://127.0.0.1:${CHAT_PORT}`;

/**
 * The contact address `next start` gives the privacy policy and the terms (LEGAL_CONTACT_EMAIL),
 * set when the server starts and never at build, as a deployment sets it.
 */
export const LEGAL_CONTACT_EMAIL = "privacy@clavis.example";
