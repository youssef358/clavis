import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PageHeader } from "@/components/dashboard/page-header";
import { PageTrail } from "@/components/dashboard/page-trail";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

describe("PageTrail", () => {
  it("links each entry up the Workspace and marks the last one as the page itself", () => {
    render(
      <PageTrail
        entries={[
          { label: "Workspace", href: "/workspace" },
          { label: "acme/widgets", href: "/repos/acme/widgets" },
          { label: "Wiki" },
        ]}
      />,
    );
    const trail = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(
      within(trail)
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]),
    ).toEqual([
      ["Workspace", "/workspace"],
      ["acme/widgets", "/repos/acme/widgets"],
    ]);
    const current = within(trail).getByText("Wiki");
    expect(current.getAttribute("aria-current")).toBe("page");
    expect(current.closest("a")).toBeNull();
    // The separators are decoration: three entries, three list items.
    expect(within(trail).getAllByRole("listitem")).toHaveLength(3);
  });

  it("never links the last entry, even one given a link", () => {
    render(
      <PageTrail
        entries={[
          { label: "Workspace", href: "/workspace" },
          { label: "Settings", href: "/settings" },
        ]}
      />,
    );
    expect(screen.getAllByRole("link").map((link) => link.textContent)).toEqual(["Workspace"]);
    expect(screen.getByText("Settings").getAttribute("aria-current")).toBe("page");
  });
});

describe("PageHeader", () => {
  it("gives the page its one h1 with its trail, badges, description and actions", () => {
    render(
      <PageHeader
        title="acme/widgets"
        trail={[{ label: "Workspace", href: "/workspace" }, { label: "acme/widgets" }]}
        badges={<Badge variant="secondary">Public</Badge>}
        description="Its wiki, its Generation and its chats."
        actions={<Button>Refresh</Button>}
      />,
    );
    const titles = screen.getAllByRole("heading", { level: 1 });
    expect(titles.map((title) => title.textContent)).toEqual(["acme/widgets"]);
    // The display serif comes from the base layer's h1 rule; the size is the page title's.
    expect(titles[0]?.classList.contains("text-[2rem]")).toBe(true);
    expect(titles[0]?.className).not.toContain("font-semibold");
    expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toBeDefined();
    expect(screen.getByText("Public")).toBeDefined();
    expect(screen.getByText("Its wiki, its Generation and its chats.")).toBeDefined();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeDefined();
  });

  it("leaves out what a page does not pass", () => {
    render(<PageHeader title="Settings" />);
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeDefined();
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
