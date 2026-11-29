import { act, render, screen, waitFor } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// jsdom has no layout engine, so mermaid itself is always mocked here; its real rendering, in
// both themes, is checked in a browser by test/browser/pages.spec.ts, and the colours its theme
// derives are measured by test/mermaid-theme-contrast.test.ts.
const mermaid = {
  loads: 0,
  /** How many of the next imports of "mermaid" fail, as a dropped download does. */
  failLoads: 0,
  initialize: vi.fn<(config: unknown) => void>(),
  render: vi.fn<(id: string, source: string) => Promise<{ svg: string }>>(),
};

const FLOW = "flowchart TD\n  A[Request] --> B[Router]";
const SEQUENCE = "sequenceDiagram\n  A->>B: hi";
const CLASSES = "classDiagram\n  Router <|-- Handler";

/** The SVG mermaid returns for a render: it carries the render's id. */
function drawn(id: string): string {
  return `<svg id="${id}" data-testid="svg-${id}"><g></g></svg>`;
}

/**
 * mermaid 12.1 starts every render by removing any element whose id is the render's id, then
 * draws: the mock does the same, so a render that reuses the id of the SVG on screen blanks it.
 */
function startRender(id: string): void {
  document.getElementById(id)?.remove();
}

/** Holds mermaid's renders until `finishAll`, as a slow diagram does. */
function holdRenders() {
  const pending: (() => void)[] = [];
  mermaid.render.mockImplementation((id: string) => {
    startRender(id);
    return new Promise((resolve) => {
      pending.push(() => resolve({ svg: drawn(id) }));
    });
  });
  return {
    finishAll: () => {
      for (const finish of pending.splice(0)) finish();
    },
  };
}

/** Lets every queued render run to its end. */
async function settle() {
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

/**
 * A fresh copy of the component, whose module state (mermaid loaded and initialized once
 * per page) would otherwise leak between tests, and a fresh mock, whose factory then runs
 * on the first import of "mermaid" in this test only: `loads` counts those imports.
 */
async function loadComponent() {
  vi.resetModules();
  vi.doMock("mermaid", () => {
    mermaid.loads += 1;
    if (mermaid.failLoads > 0) {
      mermaid.failLoads -= 1;
      throw new Error("Failed to fetch dynamically imported module");
    }
    return { default: { initialize: mermaid.initialize, render: mermaid.render } };
  });
  return import("@/components/wiki/mermaid-diagram");
}

beforeEach(() => {
  mermaid.loads = 0;
  mermaid.failLoads = 0;
  mermaid.initialize.mockReset();
  mermaid.render.mockReset();
  mermaid.render.mockImplementation((id: string) => {
    startRender(id);
    return Promise.resolve({ svg: drawn(id) });
  });
});

describe("mermaidConfig", () => {
  it("keeps mermaid's strict mode in both themes", async () => {
    const { mermaidConfig } = await loadComponent();
    for (const theme of ["light", "dark"] as const) {
      const config = mermaidConfig(theme);
      expect(config).toMatchObject({
        startOnLoad: false,
        securityLevel: "strict",
        suppressErrorRendering: true,
        theme: "base",
      });
      // A diagram's own configuration can change none of these, nor the theme's colours.
      expect(config.secure).toEqual(
        expect.arrayContaining([
          "securityLevel",
          "startOnLoad",
          "suppressErrorRendering",
          "theme",
          "themeVariables",
          "themeCSS",
          "darkMode",
          "fontFamily",
        ]),
      );
      // mermaid's base theme reads darkMode from its theme variables, and only there.
      expect(config.themeVariables.darkMode).toBe(theme === "dark");
      expect(config).not.toHaveProperty("darkMode");
    }
  });

  it("draws diagrams in the brand's colours for each theme", async () => {
    const { mermaidConfig } = await loadComponent();
    expect(mermaidConfig("light").themeVariables).toMatchObject({
      primaryColor: "#f5f3f2",
      primaryTextColor: "#1e2230",
      primaryBorderColor: "#2f5d62",
    });
    expect(mermaidConfig("dark").themeVariables).toMatchObject({
      primaryColor: "#1e2026",
      primaryTextColor: "#f5f3f1",
      primaryBorderColor: "#7abfc3",
    });
  });

  it("casts an ink-tinted shadow under nodes in light mode and none in dark", async () => {
    const { mermaidConfig } = await loadComponent();
    expect(mermaidConfig("light").themeVariables.dropShadow).toBe(
      "drop-shadow(1px 2px 2px rgba(30, 34, 48, 0.18))",
    );
    expect(mermaidConfig("dark").themeVariables.dropShadow).toBe("none");
  });
});

/** A generated diagram that styles its own subgraphs and edges, as a model writes one. */
const STYLED = [
  "flowchart TD",
  "  subgraph Registry",
  "    A[Registry] --> B[CLI]",
  "    style A stroke:#000,stroke-width:2px",
  "  end",
  "  B --> C[Site]",
  "  C:::accent",
  "  class B accent",
  "  style Registry fill:#f5f5f5,stroke:#333",
  "  classDef accent fill:#fff4f4,color:#111;",
  "  linkStyle 0,1 stroke:#4c1",
].join("\n");

/** STYLED as it reaches mermaid. */
const UNSTYLED = [
  "flowchart TD",
  "  subgraph Registry",
  "    A[Registry] --> B[CLI]",
  "  end",
  "  B --> C[Site]",
  "  C:::accent",
  "  class B accent",
].join("\n");

describe("withoutOwnColours", () => {
  it("drops a diagram's style, classDef and linkStyle lines, and keeps every other line", async () => {
    const { withoutOwnColours } = await loadComponent();
    expect(withoutOwnColours(STYLED)).toBe(UNSTYLED);
  });

  it("drops every form of the three statements", async () => {
    const { withoutOwnColours } = await loadComponent();
    const source = [
      "graph LR",
      "\tstyle A fill:#fff",
      "  style A,B fill:#fff",
      "  classDef a,b fill:#f00",
      "  classDef default fill:#f00",
      "  linkStyle default stroke:#333",
      "  linkStyle 0 interpolate basis stroke:#f00",
      "  A --> B",
    ].join("\n");
    expect(withoutOwnColours(source)).toBe(["graph LR", "  A --> B"].join("\n"));
  });

  it("drops a statement from a line of several and keeps the others", async () => {
    const { withoutOwnColours } = await loadComponent();
    expect(withoutOwnColours("graph LR; A-->B; style A fill:#fff")).toBe("graph LR; A-->B");
    expect(withoutOwnColours("flowchart TD\n  style A fill:#f00; A --> B")).toBe(
      "flowchart TD\n A --> B",
    );
  });

  it("keeps a line that sits inside a quoted label spanning lines", async () => {
    const { withoutOwnColours } = await loadComponent();
    const source = [
      "flowchart TD",
      '  A["Uses the',
      'style guide colours: red"] --> B["one; style B fill:#fff"]',
      "  style A fill:#fff",
    ].join("\n");
    expect(withoutOwnColours(source)).toBe(source.split("\n").slice(0, 3).join("\n"));
  });

  it("reads the type past front matter and comments, and keeps both", async () => {
    const { withoutOwnColours } = await loadComponent();
    const source = [
      "---",
      "title: Routing",
      "---",
      '%% the "main path',
      "%%{init: {}}%%",
      "stateDiagram-v2",
      "  [*] --> Idle",
      "  style Idle fill:#fff",
    ].join("\n");
    expect(withoutOwnColours(source)).toBe(source.split("\n").slice(0, 7).join("\n"));
  });

  it("keeps a class diagram's members that read like a statement", async () => {
    const { withoutOwnColours } = await loadComponent();
    const source = [
      "classDiagram",
      "  class Theme {",
      "    style : string",
      "    +style: CSSProperties",
      "  }",
    ].join("\n");
    expect(withoutOwnColours(source)).toBe(source);
  });

  it("leaves the diagram types that have no such statements whole", async () => {
    const { withoutOwnColours } = await loadComponent();
    const journey = "journey\n  section Design\n    style the page: 5: Me";
    const sequence = "sequenceDiagram\n  style ->> API: fetch";
    for (const source of [journey, sequence, FLOW, SEQUENCE, CLASSES]) {
      expect(withoutOwnColours(source)).toBe(source);
    }
  });

  it("reads the type past a directive that spans lines", async () => {
    const { withoutOwnColours } = await loadComponent();
    const source = [
      "%%{init: {",
      '  "flowchart": {}',
      "}}%%",
      "flowchart TD",
      "  style A fill:#fff",
    ];
    expect(withoutOwnColours(source.join("\n"))).toBe(source.slice(0, 4).join("\n"));
  });

  it("gives a sequence diagram's rect blocks a neutral grey and its boxes no colour", async () => {
    // The browser's CSS.supports decides what mermaid reads as a box's colour.
    vi.stubGlobal("CSS", {
      supports: (_property: string, value: string) => ["Aqua", "rgb(33,66,99)"].includes(value),
    });
    try {
      const { withoutOwnColours } = await loadComponent();
      const source = [
        "sequenceDiagram",
        "  box Aqua Frontend",
        "    participant A",
        "  end",
        "  box rgb(33,66,99)",
        "    participant B",
        "  end",
        "  box Backend services",
        "    participant C",
        "  end",
        "  rect rgb(230, 240, 255)",
        "    A ->> B: style the request",
        "  end",
      ].join("\n");
      const neutral = [
        "sequenceDiagram",
        "  box transparent Frontend",
        "    participant A",
        "  end",
        "  box transparent",
        "    participant B",
        "  end",
        "  box transparent Backend services",
        "    participant C",
        "  end",
        "  rect rgba(128, 128, 128, 0.12)",
        "    A ->> B: style the request",
        "  end",
      ].join("\n");
      expect(withoutOwnColours(source)).toBe(neutral);
      // Windows line endings: the same lines, each still ending in "\r\n".
      expect(withoutOwnColours(source.replaceAll("\n", "\r\n"))).toBe(
        neutral.replaceAll("\n", "\r\n"),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("MermaidDiagram", () => {
  it("draws a diagram without its own styles, and keeps them in its fallback source", async () => {
    const { MermaidDiagram } = await loadComponent();
    const { container } = render(<MermaidDiagram source={STYLED} />);
    expect(container.querySelector("pre")?.textContent).toBe(STYLED);

    await screen.findByTestId(/^svg-/);
    expect(mermaid.render.mock.calls[0]?.[1]).toBe(UNSTYLED);
  });

  it("shows the source whole when the diagram without its styles cannot render", async () => {
    mermaid.render.mockRejectedValue(new Error("Parse error on line 4"));
    const { MermaidDiagram } = await loadComponent();
    const { container } = render(<MermaidDiagram source={STYLED} />);

    expect(await screen.findByText("This diagram could not be rendered.")).toBeDefined();
    expect(container.querySelector("pre")?.textContent).toBe(STYLED);
  });

  it("renders the source in a <pre> on the server, without loading mermaid", async () => {
    const { MermaidDiagram } = await loadComponent();
    const html = renderToString(<MermaidDiagram source={FLOW} />);
    expect(html).toContain("<pre");
    expect(html).toContain("A[Request] --&gt; B[Router]");
    expect(html).not.toContain("<svg");
    expect(html).not.toContain("could not be rendered");
    expect(mermaid.loads).toBe(0);
  });

  it("imports mermaid only when a diagram mounts", async () => {
    await loadComponent();
    expect(mermaid.loads).toBe(0);
  });

  it("initializes mermaid with the strict config, then swaps the source for the SVG", async () => {
    const { MermaidDiagram, mermaidConfig } = await loadComponent();
    const { container } = render(<MermaidDiagram source={FLOW} />);
    // First render: the source, as the server sent it.
    expect(container.querySelector("pre")?.textContent).toBe(FLOW);

    const svg = await screen.findByTestId(/^svg-/);
    expect(mermaid.loads).toBe(1);
    expect(mermaid.initialize).toHaveBeenCalledTimes(1);
    expect(mermaid.initialize).toHaveBeenCalledWith(mermaidConfig("light"));
    expect(mermaid.initialize.mock.calls[0]?.[0]).toMatchObject({
      securityLevel: "strict",
      startOnLoad: false,
    });
    expect(mermaid.render).toHaveBeenCalledTimes(1);
    const [id, source] = mermaid.render.mock.calls[0] ?? [];
    expect(source).toBe(FLOW);
    // A DOM-safe id: mermaid selects it with "#<id>".
    expect(id).toMatch(/^mermaid-[A-Za-z0-9_-]+$/);
    expect(svg.getAttribute("id")).toBe(id);
    expect(container.querySelector("pre")).toBeNull();
    expect(container.textContent).not.toContain("could not be rendered");
  });

  it("keeps the source and says so when mermaid cannot render the diagram", async () => {
    mermaid.render.mockRejectedValue(new Error("Parse error on line 2"));
    const { MermaidDiagram } = await loadComponent();
    const { container } = render(<MermaidDiagram source={"flowchart TD\n  A -->"} />);

    expect(await screen.findByText("This diagram could not be rendered.")).toBeDefined();
    expect(container.querySelector("pre")?.textContent).toBe("flowchart TD\n  A -->");
    // The source scrolls sideways when a line is long, so the keyboard can reach it.
    expect(container.querySelector("pre")?.getAttribute("tabindex")).toBe("0");
    expect(container.querySelector("svg")).toBeNull();
  });

  it("keeps the source when mermaid itself fails to load", async () => {
    mermaid.initialize.mockImplementation(() => {
      throw new Error("chunk failed");
    });
    const { MermaidDiagram } = await loadComponent();
    const { container } = render(<MermaidDiagram source={FLOW} />);

    expect(await screen.findByText("This diagram could not be rendered.")).toBeDefined();
    expect(container.querySelector("pre")?.textContent).toBe(FLOW);
    expect(mermaid.render).not.toHaveBeenCalled();
  });

  it("initializes mermaid once for every diagram on the page, each with its own id", async () => {
    const { MermaidDiagram } = await loadComponent();
    render(
      <>
        <MermaidDiagram source={FLOW} />
        <MermaidDiagram source={SEQUENCE} />
      </>,
    );

    await waitFor(() => {
      expect(screen.getAllByTestId(/^svg-/)).toHaveLength(2);
    });
    expect(mermaid.loads).toBe(1);
    expect(mermaid.initialize).toHaveBeenCalledTimes(1);
    const calls = mermaid.render.mock.calls.map(([id, source]) => ({ id, source }));
    expect(calls.map((call) => call.source).sort()).toEqual([FLOW, SEQUENCE].sort());
    expect(new Set(calls.map((call) => call.id)).size).toBe(2);
  });

  it("shows a new source until it renders, never the old diagram", async () => {
    const { MermaidDiagram } = await loadComponent();
    const { container, rerender } = render(<MermaidDiagram source={FLOW} />);
    await screen.findByTestId(/^svg-/);

    let finish: (result: { svg: string }) => void = () => undefined;
    mermaid.render.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    rerender(<MermaidDiagram source={SEQUENCE} />);
    await waitFor(() => {
      expect(mermaid.render).toHaveBeenCalledTimes(2);
    });
    expect(container.querySelector("pre")?.textContent).toBe(SEQUENCE);
    expect(container.querySelector("svg")).toBeNull();

    await act(() => {
      finish({ svg: '<svg data-testid="second"></svg>' });
      return Promise.resolve();
    });
    expect(screen.getByTestId("second")).toBeDefined();
    expect(mermaid.render).toHaveBeenLastCalledWith(expect.any(String), SEQUENCE);
    expect(mermaid.initialize).toHaveBeenCalledTimes(1);
  });

  it("renders only the latest source when it changes before mermaid runs", async () => {
    const { MermaidDiagram } = await loadComponent();
    // A streaming answer: the source grows twice before mermaid has even loaded.
    const { rerender } = render(<MermaidDiagram source={FLOW} />);
    rerender(<MermaidDiagram source={SEQUENCE} />);
    rerender(<MermaidDiagram source={CLASSES} />);

    const svg = await screen.findByTestId(/^svg-/);
    await settle();
    expect(mermaid.render.mock.calls.map(([, source]) => source)).toEqual([CLASSES]);
    expect(svg.getAttribute("id")).toBe(mermaid.render.mock.calls[0]?.[0]);
    expect(mermaid.initialize).toHaveBeenCalledTimes(1);
  });

  it("writes nothing for a diagram removed while it renders, and does not throw", async () => {
    const { MermaidDiagram } = await loadComponent();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const held = holdRenders();
      const { unmount } = render(<MermaidDiagram source={FLOW} />);
      await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(1));

      unmount();
      await act(() => {
        held.finishAll();
        return Promise.resolve();
      });
      await settle();

      expect(document.body.querySelector("svg")).toBeNull();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it("runs no render for a diagram removed before mermaid loads", async () => {
    const { MermaidDiagram } = await loadComponent();
    const { unmount } = render(<MermaidDiagram source={FLOW} />);
    unmount();
    await settle();
    await waitFor(() => expect(mermaid.loads).toBe(1));
    await settle();

    expect(mermaid.initialize).not.toHaveBeenCalled();
    expect(mermaid.render).not.toHaveBeenCalled();
  });
});

describe("MermaidDiagram and the reader's theme", () => {
  afterEach(() => {
    localStorage.clear();
    document.documentElement.className = "";
  });

  it("renders in the mode shown, and again in the other when the reader switches", async () => {
    const { MermaidDiagram, mermaidConfig } = await loadComponent();
    const { setThemeChoice } = await import("@/lib/theme-store");
    // A reader who chose Dark: the choice is stored and the theme script has set the class.
    localStorage.setItem("clavis-theme", "dark");
    document.documentElement.classList.add("dark");
    render(<MermaidDiagram source={FLOW} />);
    await screen.findByTestId(/^svg-/);
    expect(mermaid.initialize).toHaveBeenLastCalledWith(mermaidConfig("dark"));

    act(() => setThemeChoice("light"));
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(2));
    expect(mermaid.initialize).toHaveBeenLastCalledWith(mermaidConfig("light"));
    expect(mermaid.initialize).toHaveBeenCalledTimes(2);
    expect(mermaid.loads).toBe(1);
  });

  it("keeps the diagram on screen while it renders again in the other mode", async () => {
    const { MermaidDiagram } = await loadComponent();
    const { setThemeChoice } = await import("@/lib/theme-store");
    const { container } = render(<MermaidDiagram source={FLOW} />);
    const light = await screen.findByTestId(/^svg-/);

    const held = holdRenders();
    act(() => setThemeChoice("dark"));
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(2));
    expect(container.contains(light)).toBe(true);

    await act(() => {
      held.finishAll();
      return Promise.resolve();
    });
    const dark = container.querySelector("svg");
    expect(dark?.getAttribute("id")).toBe(mermaid.render.mock.calls[1]?.[0]);
    expect(dark?.getAttribute("id")).not.toBe(light.getAttribute("id"));
  });

  it("shows a diagram after the reader switches to dark and back before it renders", async () => {
    const { MermaidDiagram } = await loadComponent();
    const { setThemeChoice } = await import("@/lib/theme-store");
    const { container } = render(<MermaidDiagram source={FLOW} />);
    await screen.findByTestId(/^svg-/);

    act(() => setThemeChoice("dark"));
    act(() => setThemeChoice("light"));
    await settle();

    const last = mermaid.render.mock.lastCall?.[0];
    expect(mermaid.render.mock.calls.length).toBeGreaterThan(1);
    expect(container.querySelector("svg")?.getAttribute("id")).toBe(last);
  });

  it("downloads mermaid again when a download failed", async () => {
    mermaid.failLoads = 1;
    const { MermaidDiagram } = await loadComponent();
    const { setThemeChoice } = await import("@/lib/theme-store");
    const { container } = render(<MermaidDiagram source={FLOW} />);
    expect(await screen.findByText("This diagram could not be rendered.")).toBeDefined();

    act(() => setThemeChoice("dark"));
    await screen.findByTestId(/^svg-/);
    expect(mermaid.loads).toBe(2);
    expect(container.textContent).not.toContain("could not be rendered");
  });
});
