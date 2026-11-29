import { ImageResponse } from "next/og";
import { OXBLOOD, WHITE } from "@/lib/brand/identity";
import { colouredLogo, svgDataUrl } from "@/lib/brand/logo";

export const size = { width: 180, height: 180 };
export const contentType = "image/png";

/**
 * The icon iOS shows for a page saved to the home screen: a tile, the mark in white on an
 * oxblood square with rounded corners, the mark 108 px and centred.
 */
export default function AppleIcon(): ImageResponse {
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: OXBLOOD,
        borderRadius: 40,
      }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- next/og draws plain img elements */}
      <img src={svgDataUrl(colouredLogo("mark", WHITE))} width={108} height={108} alt="" />
    </div>,
    size,
  );
}
