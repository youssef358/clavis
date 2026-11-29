"use client";

import {
  LLM_API_KEY_MAX_LENGTH,
  LLM_MODEL_MAX_LENGTH,
  llmConfigInput,
  llmConfigView,
  type LlmConfigView,
} from "@clavis/shared";
import { type FormEvent, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { clientSend } from "@/lib/api/client";
import { failureMessage } from "@/lib/api/errors";
import {
  ADMIN_SAVES_KEY_TEXT,
  LLM_MODEL_EXAMPLE,
  NO_LLM_CONFIG_SAVED,
  PRIVATE_CODE_ON_CLAVIS_KEY,
  llmConfigPath,
} from "@/lib/llm-config";
import { formatUtc } from "@/lib/utc-time";

const PROVIDER_NAMES: Record<NonNullable<LlmConfigView["config"]>["provider"], string> = {
  openrouter: "OpenRouter",
};

/** What every member may see: the provider, the model and the last update, never the key. */
function LlmConfigSummary({ config }: { config: LlmConfigView["config"] }) {
  return (
    <section aria-label="Current LLM Configuration">
      {config ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-sm">
          <dt className="text-muted-foreground">Provider</dt>
          <dd>{PROVIDER_NAMES[config.provider]}</dd>
          <dt className="text-muted-foreground">Model</dt>
          <dd>
            <code className="font-mono">{config.model}</code>
          </dd>
          <dt className="text-muted-foreground">Last updated</dt>
          <dd>{formatUtc(config.updatedAt)}</dd>
        </dl>
      ) : (
        <p className="text-sm text-muted-foreground">
          {NO_LLM_CONFIG_SAVED} {ADMIN_SAVES_KEY_TEXT}
        </p>
      )}
    </section>
  );
}

/**
 * The Organization's LLM Configuration. Every member sees the summary; admins (`canManage`,
 * decided by api-service) also get the form. Saving sends the model and the key to
 * api-service, which pings OpenRouter with them before it stores anything, so a refusal arrives
 * here with the provider's reason. The key is never prefilled, never shown, and cleared once
 * saved.
 */
export function LlmConfigForm({ orgId, initial }: { orgId: string; initial: LlmConfigView }) {
  const [view, setView] = useState(initial);
  const [model, setModel] = useState(initial.config?.model ?? "");
  const [apiKey, setApiKey] = useState("");
  const [pending, setPending] = useState<"save" | "remove" | null>(null);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const id = useId();

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setNotice(null);
    const input = llmConfigInput.safeParse({ model, apiKey });
    if (!input.success) {
      setError("Enter an OpenRouter model id and an OpenRouter API key.");
      return;
    }
    setPending("save");
    try {
      const saved = await clientSend("PUT", llmConfigPath(orgId), input.data, llmConfigView);
      setView(saved);
      setModel(saved.config?.model ?? input.data.model);
      setApiKey("");
      setConfirmingRemove(false);
      setNotice("Saved. OpenRouter accepted the key and the model.");
    } catch (caught) {
      setError(failureMessage(caught, "Saving failed. Try again."));
    } finally {
      setPending(null);
    }
  }

  async function remove() {
    setError(null);
    setNotice(null);
    setPending("remove");
    try {
      await clientSend("DELETE", llmConfigPath(orgId));
      setView({ ...view, config: null });
      setConfirmingRemove(false);
      setNotice("The LLM Configuration was removed.");
    } catch (caught) {
      setError(failureMessage(caught, "Removing failed. Try again."));
    } finally {
      setPending(null);
    }
  }

  const busy = pending !== null;

  return (
    <div className="flex flex-col gap-6">
      <LlmConfigSummary config={view.config} />
      {view.canManage ? (
        <form className="flex flex-col gap-4" noValidate onSubmit={(event) => void save(event)}>
          {/*
            No `name` on either field: a form submitted before hydration falls back to a GET of
            this page with its named fields in the query string, and the key must never reach a
            URL, a log or the browser's history.
          */}
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-model`}>Model</Label>
            <Input
              id={`${id}-model`}
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              maxLength={LLM_MODEL_MAX_LENGTH}
              placeholder={LLM_MODEL_EXAMPLE}
              value={model}
              disabled={busy}
              aria-describedby={`${id}-model-help`}
              onChange={(event) => setModel(event.target.value)}
            />
            <p id={`${id}-model-help`} className="text-sm text-muted-foreground">
              An OpenRouter model id whose route supports tool calls and structured output, for
              example <code className="font-mono">{LLM_MODEL_EXAMPLE}</code>.
            </p>
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-key`}>OpenRouter API key</Label>
            <Input
              id={`${id}-key`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              maxLength={LLM_API_KEY_MAX_LENGTH}
              value={apiKey}
              disabled={busy}
              aria-describedby={`${id}-key-help`}
              onChange={(event) => setApiKey(event.target.value)}
            />
            <p id={`${id}-key-help`} className="text-sm text-muted-foreground">
              Needed for every save. It is stored encrypted and never shown again. Saving first
              checks the key and the model with four short requests to OpenRouter, a few dozen
              tokens each on this key.
            </p>
          </div>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          {notice ? (
            <p role="status" className="text-sm text-muted-foreground">
              {notice}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={busy}>
              {pending === "save" ? "Checking with OpenRouter…" : "Save"}
            </Button>
            {view.config && !confirmingRemove ? (
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setNotice(null);
                  setConfirmingRemove(true);
                }}
              >
                Remove
              </Button>
            ) : null}
          </div>
          {view.config && confirmingRemove ? (
            <div className="flex flex-col gap-2 rounded-lg border p-3">
              <p className="text-sm">
                Remove the LLM Configuration? Private repositories will be generated and answered on
                Clavis&apos;s key, within its daily limits. {PRIVATE_CODE_ON_CLAVIS_KEY}
              </p>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="destructive"
                  disabled={busy}
                  onClick={() => void remove()}
                >
                  Yes, remove it
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setConfirmingRemove(false)}
                >
                  Cancel
                </Button>
              </div>
            </div>
          ) : null}
        </form>
      ) : (
        <p className="text-sm text-muted-foreground">Only admins can change it.</p>
      )}
    </div>
  );
}
