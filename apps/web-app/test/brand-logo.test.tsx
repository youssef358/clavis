import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import Icon from "@/app/icon";
import { ClavisLockup, ClavisMark } from "@/components/brand/logo";
import { OXBLOOD, OXBLOOD_ON_DARK } from "@/lib/brand/identity";
import {
  colouredLogo,
  inlineLogo,
  lockupSvg,
  logoAspect,
  logoProblems,
  readLogo,
  svgDataUrl,
  viewBoxOf,
} from "@/lib/brand/logo";

const SQUARE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">';
const shape = (attributes = 'fill="currentColor"') => `<path ${attributes} d="M0 0h64v64H0z"/>`;
const file = (inner: string, root = SQUARE) => `${root}${inner}</svg>`;

describe("logoProblems", () => {
  it("accepts shapes in currentColor, grouped, clipped or left unfilled", () => {
    expect(logoProblems("mark", file(shape()))).toEqual([]);
    expect(
      logoProblems(
        "mark",
        `<?xml version="1.0"?><!-- exported -->${file(
          `<defs><clipPath id="c">${shape()}</clipPath></defs><g clip-path="url(#c)">${shape(
            'fill="none" stroke="currentColor" stroke-width="2"',
          )}</g>`,
        )}`,
      ),
    ).toEqual([]);
  });

  it("refuses a fixed colour: the page decides it", () => {
    expect(logoProblems("mark", file(shape('fill="#852416"')))).toEqual([
      'fill="#852416": use currentColor',
    ]);
    expect(logoProblems("mark", file(shape('stroke="black"')))).toEqual([
      'stroke="black": use currentColor',
    ]);
  });

  it("refuses anything that styles, links, loads or runs", () => {
    for (const inner of [
      "<style>path{fill:red}</style>",
      "<script>alert(1)</script>",
      '<image href="logo.png"/>',
      "<text>Clavis</text>",
      '<use href="#a"/>',
      '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>',
      '<linearGradient id="g"/>',
    ]) {
      expect(logoProblems("mark", file(inner)).length, inner).toBeGreaterThan(0);
    }
    for (const attributes of ['style="fill:red"', 'class="a"', 'onclick="x()"', 'color="red"']) {
      expect(logoProblems("mark", file(shape(attributes))).length, attributes).toBeGreaterThan(0);
    }
  });

  it("refuses a fixed colour in single quotes too", () => {
    expect(logoProblems("mark", file(shape("fill='#ff0000'")))).toEqual([
      expect.stringMatching(/currentColor/),
    ]);
    expect(logoProblems("mark", file(shape("stroke='red'")))).toEqual([
      expect.stringMatching(/currentColor/),
    ]);
  });

  it("refuses a forbidden attribute glued to the previous value", () => {
    for (const inner of [
      '<path d="M0 0h64v64H0z"onclick="alert(1)"/>',
      '<path d="M0 0h64v64H0z"style="fill:red"/>',
      '<path d="M0 0h64v64H0z"href="x"/>',
      "<path d=\"M0 0h64v64H0z\"class='a'/>",
    ]) {
      expect(logoProblems("mark", file(inner)).length, inner).toBeGreaterThan(0);
    }
    expect(logoProblems("mark", file('<path d="M0 0h64v64H0z"fill="red"/>'))).toEqual([
      expect.stringMatching(/currentColor/),
    ]);
  });

  it("refuses a url() that leaves the file", () => {
    for (const attributes of [
      'mask="url(https://example.com/m.svg#m)"',
      'clip-path="url(http://example.com/c.svg#c)"',
      'filter="url(/x.svg#f)"',
      "mask='url(https://example.com/m.svg#m)'",
      'mask="url( https://example.com/m.svg#m)"',
    ]) {
      expect(logoProblems("mark", file(shape(attributes))).length, attributes).toBeGreaterThan(0);
    }
  });

  it("needs a viewBox, and a square one for both cuts of the mark", () => {
    expect(logoProblems("mark", '<svg width="64" height="64"></svg>')).toEqual([
      "the root <svg> has no viewBox of four numbers",
    ]);
    const wide = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 56">';
    expect(logoProblems("mark", file(shape(), wide))).toEqual(["the mark's viewBox is not square"]);
    expect(logoProblems("markSmall", file(shape(), wide))).toEqual([
      "the mark's viewBox is not square",
    ]);
    expect(logoProblems("wordmark", file(shape(), wide))).toEqual([]);
    expect(viewBoxOf(file(shape(), wide))).toEqual([0, 0, 220, 56]);
  });
});

describe("the brand's logo files (public/brand/)", () => {
  it("are fit to use: shapes only, in currentColor, both cuts of the mark square", () => {
    for (const logo of ["mark", "markSmall", "wordmark"] as const) {
      expect(() => readLogo(logo), logo).not.toThrow();
    }
    expect(logoAspect("mark")).toBe(1);
    expect(logoAspect("markSmall")).toBe(1);
    expect(logoAspect("wordmark")).toBeGreaterThan(1);
  });

  it("inline into a page hidden from assistive technology, sized by CSS", () => {
    const svg = inlineLogo("mark");
    const root = /<svg\b[^>]*>/.exec(svg)?.[0] ?? "";
    expect(root).toContain('aria-hidden="true"');
    expect(root).toContain('focusable="false"');
    expect(root).not.toMatch(/\s(width|height)=/);
  });

  it("stand alone in one colour, with another for a dark browser theme", () => {
    expect(colouredLogo("mark", "#ffffff")).toMatch(/^<svg color="#ffffff"/);
    const favicon = colouredLogo("markSmall", "#852416", "#e39a86");
    expect(favicon).toMatch(/^<svg color="#852416"/);
    expect(favicon).toContain(
      "<style>@media (prefers-color-scheme: dark) { svg { color: #e39a86; } }</style>",
    );
    expect(svgDataUrl("<svg/>")).toBe("data:image/svg+xml;base64,PHN2Zy8+");
  });
});

describe("the logo components", () => {
  it("name the lockup Clavis and draw it as one image of the two files", () => {
    const { container } = render(<ClavisLockup />);
    expect(screen.getByRole("img", { name: "Clavis" })).toBeDefined();
    const drawing = container.querySelector("span > svg");
    expect(drawing?.getAttribute("aria-hidden")).toBe("true");
    expect(drawing?.querySelectorAll(":scope > svg")).toHaveLength(2);
  });

  it("draw the lockup's mark in the primary colour, or everything in one colour", () => {
    const [brandMark] = new DOMParser()
      .parseFromString(lockupSvg("brand"), "image/svg+xml")
      .querySelectorAll("svg > svg");
    expect(brandMark?.getAttribute("style")).toBe("color: var(--primary)");
    const mono = new DOMParser().parseFromString(lockupSvg("mono"), "image/svg+xml");
    expect([...mono.querySelectorAll("svg > svg")].map((svg) => svg.getAttribute("style"))).toEqual(
      [null, null],
    );
  });

  it("leave the mark decorative unless it is labelled", () => {
    const { container, unmount } = render(<ClavisMark />);
    expect(container.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
    unmount();
    render(<ClavisMark label="Clavis" />);
    expect(screen.getByRole("img", { name: "Clavis" })).toBeDefined();
  });
});

describe("the small cut of the mark", () => {
  it("is what ClavisMark draws with small", () => {
    const paths = (svg: string) => [...svg.matchAll(/ d="([^"]*)"/g)].map(([, d]) => d);
    const { container, unmount } = render(<ClavisMark small />);
    const small = paths(container.innerHTML);
    unmount();
    const { container: regular } = render(<ClavisMark />);
    expect(small).toEqual(paths(inlineLogo("markSmall")));
    expect(small).not.toEqual(paths(inlineLogo("mark")));
    expect(paths(regular.innerHTML)).toEqual(paths(inlineLogo("mark")));
  });
});

describe("the lockup's proportions (docs/brand.md)", () => {
  it("lays the mark and the wordmark out in the wordmark's units", () => {
    const drawing = new DOMParser().parseFromString(lockupSvg("brand"), "image/svg+xml");
    const root = drawing.documentElement;
    expect(root.getAttribute("viewBox")).toBe("0 -75.6 292.7 79.2");
    const place = (svg: Element | undefined) =>
      ["x", "y", "width", "height", "viewBox"].map((name) => svg?.getAttribute(name));
    const [mark, wordmark] = root.querySelectorAll(":scope > svg");
    // The mark: 1.1 times the cap height (72), centred on the cap band.
    expect(place(mark)).toEqual(["0", "-75.6", "79.2", "79.2", "0 0 100 100"]);
    // The wordmark: a quarter of the mark's height after it, at its own scale.
    expect(place(wordmark)).toEqual(["99", "-74", "193.7", "74.9", "4 -74 193.7 74.9"]);
  });
});

describe("the favicon (app/icon.tsx)", () => {
  it("is the mark's small cut as SVG, oxblood, lighter oxblood on a dark browser theme", async () => {
    const response = Icon();
    expect(response.headers.get("content-type")).toBe("image/svg+xml");
    expect(await response.text()).toBe(colouredLogo("markSmall", OXBLOOD, OXBLOOD_ON_DARK));
    expect(OXBLOOD).toBe("#852416");
    expect(OXBLOOD_ON_DARK).toBe("#e39a86");
  });
});
