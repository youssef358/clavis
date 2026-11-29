// @vitest-environment node
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import tseslint from "typescript-eslint";
import { beforeAll, describe, expect, it } from "vitest";

// Proves the root eslint.config.mjs's web-app blocks fire: boundary rules pass
// silently when misconfigured (an unresolvable import is simply not checked), so a
// green `pnpm lint` says nothing about them. Each case lints synthetic text as if it
// sat at the given path, with the type-checked rules off: most of these paths do not
// exist, and the project service refuses files outside the tsconfig project.

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const WEB = join(REPO_ROOT, "apps", "web-app");
const GOVERNED = /^(boundaries\/|no-restricted-imports$|@next\/next\/|react-hooks\/)/;

let eslint: ESLint;

beforeAll(async () => {
  eslint = new ESLint({ cwd: REPO_ROOT, overrideConfig: tseslint.configs.disableTypeChecked });
  // Warm-up: the first lint loads the config, its plugins (eslint-config-next's
  // included) and the import resolvers, about 5 s on an idle machine and much more
  // while the other suites run alongside. Paid here, under this hook's own 60 s, it
  // never lands on the first case. The import makes the resolvers load too.
  await eslint.lintText('import { cn } from "@/lib/utils";\nexport const warm = cn;\n', {
    filePath: join(WEB, "components", "lint-warm-up.tsx"),
  });
}, 60_000);

/** The governed rules a file reports, sorted; "fatal" when it does not even parse. */
async function violations(file: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: join(WEB, file) });
  if (!result) throw new Error(`ESLint returned no result for ${file}`);
  const ids = result.messages
    .filter((m) => m.fatal === true || GOVERNED.test(m.ruleId ?? ""))
    .map((m) => (m.fatal === true ? "fatal" : (m.ruleId ?? "fatal")));
  return [...new Set(ids)].sort();
}

// Each case lints up to four files; under a full parallel run of the web-app's suites one
// case can still take several seconds, so cases get 30 s instead of Vitest's 5 s.
describe("web-app module boundaries", { timeout: 30_000 }, () => {
  it("lets routes use components and lib through the @/ alias", async () => {
    // If the resolver broke, these would land in boundaries/no-unknown-dependencies.
    expect(
      await violations(
        "app/lint-probe/page.tsx",
        'import { Button } from "@/components/ui/button";\nimport { cn } from "@/lib/utils";\n' +
          "export default function Probe() {\n  return <Button className={cn()}>x</Button>;\n}\n",
      ),
    ).toEqual([]);
  });

  it("lets components use lib", async () => {
    expect(
      await violations(
        "components/lint-probe.tsx",
        'import { cn } from "@/lib/utils";\nexport const probe = cn;\n',
      ),
    ).toEqual([]);
  });

  it("treats @clavis/shared as a package, not as an unknown local file", async () => {
    expect(
      await violations(
        "lib/lint-probe.ts",
        'import { NOTIFICATION_TYPES } from "@clavis/shared";\nexport const probe = NOTIFICATION_TYPES;\n',
      ),
    ).toEqual([]);
  });

  it("keeps lib free of components and routes", async () => {
    expect(
      await violations(
        "lib/lint-probe.ts",
        'import { Button } from "@/components/ui/button";\nexport const probe = Button;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
    expect(
      await violations(
        "lib/lint-probe.ts",
        'import NotFound from "../app/not-found";\nexport const probe = NotFound;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
  });

  it("keeps components out of the routes", async () => {
    expect(
      await violations(
        "components/lint-probe.tsx",
        'import NotFound from "@/app/not-found";\nexport const probe = NotFound;\n',
      ),
    ).toEqual(["boundaries/dependencies"]);
  });

  it("fails a new folder until it has an element and a policy", async () => {
    expect(await violations("hooks/use-probe.ts", "export const probe = 1;\n")).toEqual([
      "boundaries/no-unknown-files",
    ]);
  });

  it("never imports api-service, by package name or by path", async () => {
    for (const specifier of [
      "@clavis/api-service",
      "@clavis/api-service/src/config.js",
      "../../api-service/src/config.js",
    ]) {
      expect(
        await violations(
          "lib/lint-probe.ts",
          `import * as api from "${specifier}";\nexport { api };\n`,
        ),
        specifier,
      ).toContain("no-restricted-imports");
    }
    expect(
      await violations(
        "test/lint-probe.test.ts",
        'import { parseApiConfig } from "../../api-service/src/config.js";\nexport { parseApiConfig };\n',
      ),
    ).toEqual(["no-restricted-imports"]);
  });

  it("applies Next's own rules to the web-app", async () => {
    expect(
      await violations(
        "app/lint-probe/page.tsx",
        "export default function Probe() {\n" + '  return <a href="/">Home</a>;\n' + "}\n",
      ),
    ).toEqual(["@next/next/no-html-link-for-pages"]);
    expect(
      await violations(
        "components/lint-probe.tsx",
        'import { useState } from "react";\n' +
          "export function Probe({ on }: { on: boolean }) {\n" +
          "  if (on) {\n    const [v] = useState(0);\n    return v;\n  }\n  return null;\n}\n",
      ),
    ).toEqual(["react-hooks/rules-of-hooks"]);
  });

  it("leaves api-service's files to their own rules", async () => {
    const [result] = await eslint.lintText('export const probe = <a href="/">x</a>;\n', {
      filePath: join(REPO_ROOT, "apps", "api-service", "src", "wiki", "lint-probe.tsx"),
    });
    expect(result?.messages.filter((m) => m.ruleId?.startsWith("@next/next/"))).toEqual([]);
  });
});
