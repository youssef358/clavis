import { llmConfigView, type LlmConfigView } from "@clavis/shared";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LlmConfigForm } from "@/components/dashboard/llm-config-form";
import { ApiError } from "@/lib/api/errors";

// The form writes through the web-app's client; the fake answers as api-service's PUT and
// DELETE of the LLM Configuration do.
const api = vi.hoisted(() => ({ clientGet: vi.fn(), clientSend: vi.fn() }));
vi.mock("@/lib/api/client", () => api);

const PATH = "/api/orgs/org_b/llm-config";
const KEY = "sk-or-v1-0123456789abcdef";
const NONE =
  "No LLM Configuration is saved: private repositories are generated and answered on " +
  "Clavis's key, within its daily limits. An admin can save an OpenRouter key in Settings to " +
  "use the Organization's own.";

function view(config: LlmConfigView["config"], canManage: boolean): LlmConfigView {
  return llmConfigView.parse({ config, canManage });
}

const SAVED = {
  provider: "openrouter",
  model: "qwen/qwen3-235b-a22b-2507",
  updatedAt: "2026-11-08T10:15:30.000Z",
} as const;

/** What every member sees of the configuration, as one string. */
function summary(): string | null {
  return screen.getByRole("region", { name: "Current LLM Configuration" }).textContent;
}

function field(name: string): HTMLInputElement {
  return screen.getByLabelText<HTMLInputElement>(name);
}

function type(name: string, value: string) {
  fireEvent.change(field(name), { target: { value } });
}

beforeEach(() => {
  api.clientSend.mockReset();
});

describe("LlmConfigForm for a member", () => {
  it("shows the provider, model and last update, and who can change them", () => {
    render(<LlmConfigForm orgId="org_b" initial={view(SAVED, false)} />);
    expect(summary()).toBe(
      "ProviderOpenRouterModelqwen/qwen3-235b-a22b-2507Last updated8 Nov 2026, 10:15 UTC",
    );
    expect(screen.getByText("Only admins can change it.")).toBeDefined();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByLabelText("OpenRouter API key")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says when there is none", () => {
    render(<LlmConfigForm orgId="org_b" initial={view(null, false)} />);
    expect(summary()).toBe(NONE);
    expect(screen.getByText("Only admins can change it.")).toBeDefined();
  });
});

describe("LlmConfigForm for an admin", () => {
  it("offers the model, prefilled, and an empty key field that cannot leak into a URL", () => {
    render(<LlmConfigForm orgId="org_b" initial={view(SAVED, true)} />);
    expect(field("Model").value).toBe("qwen/qwen3-235b-a22b-2507");
    const key = field("OpenRouter API key");
    expect(key.type).toBe("password");
    expect(key.value).toBe("");
    // Unnamed fields are never submitted: a submit before hydration sends no key anywhere.
    expect(key.getAttribute("name")).toBeNull();
    expect(field("Model").getAttribute("name")).toBeNull();
    expect(screen.getByText(/whose route supports tool calls and structured output/)).toBeDefined();
    expect(screen.queryByText("Only admins can change it.")).toBeNull();
  });

  it("saves through the ping, then shows the new summary and clears the key", async () => {
    const updated = { ...SAVED, model: "openai/gpt-6-luna", updatedAt: "2026-11-09T08:00:00.000Z" };
    api.clientSend.mockResolvedValue(view(updated, true));
    render(<LlmConfigForm orgId="org_b" initial={view(SAVED, true)} />);
    type("Model", "  openai/gpt-6-luna ");
    type("OpenRouter API key", ` ${KEY} `);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect((await screen.findByRole("status")).textContent).toBe(
      "Saved. OpenRouter accepted the key and the model.",
    );
    expect(api.clientSend).toHaveBeenCalledExactlyOnceWith(
      "PUT",
      PATH,
      { model: "openai/gpt-6-luna", apiKey: KEY },
      llmConfigView,
    );
    expect(field("OpenRouter API key").value).toBe("");
    expect(field("Model").value).toBe("openai/gpt-6-luna");
    expect(summary()).toBe(
      "ProviderOpenRouterModelopenai/gpt-6-lunaLast updated9 Nov 2026, 08:00 UTC",
    );
    expect(document.body.innerHTML).not.toContain(KEY);
  });

  it("waits for the ping with the fields locked", async () => {
    let answer: (value: LlmConfigView) => void = () => undefined;
    api.clientSend.mockReturnValue(new Promise<LlmConfigView>((resolve) => (answer = resolve)));
    render(<LlmConfigForm orgId="org_b" initial={view(null, true)} />);
    type("Model", "qwen/qwen3-235b-a22b-2507");
    type("OpenRouter API key", KEY);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    const busy = await screen.findByRole<HTMLButtonElement>("button", {
      name: "Checking with OpenRouter…",
    });
    expect(busy.disabled).toBe(true);
    expect(field("Model").disabled).toBe(true);
    expect(field("OpenRouter API key").disabled).toBe(true);
    answer(view(SAVED, true));
    expect(await screen.findByRole("button", { name: "Save" })).toBeDefined();
    expect(field("OpenRouter API key").disabled).toBe(false);
  });

  it("shows the API's reason when the ping refuses the key, and keeps what was typed", async () => {
    api.clientSend.mockRejectedValue(
      new ApiError(
        422,
        "llm_no_credits",
        "The OpenRouter account or key has run out of credits. (Insufficient credits)",
      ),
    );
    render(<LlmConfigForm orgId="org_b" initial={view(SAVED, true)} />);
    type("OpenRouter API key", KEY);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect((await screen.findByRole("alert")).textContent).toBe(
      "The OpenRouter account or key has run out of credits. (Insufficient credits)",
    );
    expect(field("OpenRouter API key").value).toBe(KEY);
    expect(summary()).toContain("Last updated8 Nov 2026, 10:15 UTC");
  });

  it("shows the API's reason when OpenRouter could not be reached", async () => {
    api.clientSend.mockRejectedValue(
      new ApiError(
        503,
        "llm_unreachable",
        "OpenRouter did not answer within 20 seconds. Try again in a few minutes.",
      ),
    );
    render(<LlmConfigForm orgId="org_b" initial={view(null, true)} />);
    type("Model", "qwen/qwen3-235b-a22b-2507");
    type("OpenRouter API key", KEY);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "OpenRouter did not answer within 20 seconds. Try again in a few minutes.",
    );
    expect(summary()).toBe(NONE);
  });

  it("asks for both fields before sending anything", () => {
    render(<LlmConfigForm orgId="org_b" initial={view(null, true)} />);
    type("Model", "qwen/qwen3-235b-a22b-2507");
    type("OpenRouter API key", "   ");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert").textContent).toBe(
      "Enter an OpenRouter model id and an OpenRouter API key.",
    );
    expect(api.clientSend).not.toHaveBeenCalled();
  });

  it("removes it after a confirmation", async () => {
    api.clientSend.mockResolvedValue(undefined);
    render(<LlmConfigForm orgId="org_b" initial={view(SAVED, true)} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(api.clientSend).not.toHaveBeenCalled();
    // The confirmation says who pays once the key is gone.
    expect(
      screen.getByText(
        "Remove the LLM Configuration? Private repositories will be generated and answered on " +
          "Clavis's key, within its daily limits. On Clavis's key, a private repository's code " +
          "is sent to Clavis's model provider.",
      ),
    ).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Yes, remove it" }));

    expect((await screen.findByRole("status")).textContent).toBe(
      "The LLM Configuration was removed.",
    );
    expect(api.clientSend).toHaveBeenCalledExactlyOnceWith("DELETE", PATH);
    expect(summary()).toBe(NONE);
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("keeps it when the removal is cancelled or refused", async () => {
    render(<LlmConfigForm orgId="org_b" initial={view(SAVED, true)} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Yes, remove it" })).toBeNull();
    expect(api.clientSend).not.toHaveBeenCalled();

    api.clientSend.mockRejectedValue(
      new ApiError(
        403,
        "forbidden_role",
        "Only an admin of this Organization can change its LLM Configuration.",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, remove it" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Only an admin of this Organization can change its LLM Configuration.",
    );
    expect(summary()).toContain("Modelqwen/qwen3-235b-a22b-2507");
  });
});
