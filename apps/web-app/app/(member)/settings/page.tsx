import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { LlmConfigForm } from "@/components/dashboard/llm-config-form";
import { PageHeader } from "@/components/dashboard/page-header";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { PRIVATE_CODE_ON_CLAVIS_KEY } from "@/lib/llm-config";
import { readLlmConfig } from "@/lib/llm-setup";
import { requireMember } from "@/lib/organizations";
import { settingsPath } from "@/lib/workspace";

export const metadata: Metadata = { title: "Settings · Clavis" };

/** The Organization's settings: its LLM Configuration, under the page's header. */
export default async function SettingsPage() {
  // Next renders the layout and this page in parallel: the page checks membership itself.
  const { organization } = await requireMember(settingsPath());
  // The route answers 404 for an Organization api-service does not know.
  const llm = await readLlmConfig(organization.id);
  if (!llm) notFound();

  return (
    <div className="flex max-w-2xl flex-col gap-8">
      <PageHeader title="Settings" description={organization.name} />
      <Card>
        <CardHeader>
          <CardTitle>
            <h2>LLM Configuration</h2>
          </CardTitle>
          <CardDescription>
            The OpenRouter model and API key that this Organization&apos;s private repositories are
            generated and answered with. Public repositories are generated on Clavis&apos;s key.{" "}
            {PRIVATE_CODE_ON_CLAVIS_KEY}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {llm.kind === "view" ? (
            <LlmConfigForm orgId={organization.id} initial={llm.view} />
          ) : (
            <Alert>
              <AlertTitle>Not available</AlertTitle>
              <AlertDescription>{llm.message}</AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
