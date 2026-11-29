import { OXBLOOD, OXBLOOD_ON_DARK } from "@/lib/brand/identity";
import { colouredLogo } from "@/lib/brand/logo";

export const contentType = "image/svg+xml";

/**
 * The favicon: the mark's small cut, whose wider gap still shows at 16 px, in oxblood, and in
 * the lighter oxblood on a dark browser theme. An SVG, so it is sharp at every size; Next links
 * it from every page's <head>.
 */
export default function Icon(): Response {
  return new Response(colouredLogo("markSmall", OXBLOOD, OXBLOOD_ON_DARK), {
    headers: { "content-type": contentType },
  });
}
