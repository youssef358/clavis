// The comments ESLint never reads: YAML, Dockerfiles, ignore files, .env.example, shell hooks,
// SQL and CSS. Checks them for the references eslint-plugin.mjs reports in code, and exits 1
// with one line per reference found.
//
//   node tools/lint/check-comments.mjs            every such file git tracks
//   node tools/lint/check-comments.mjs <file>…    those files only

import { execFileSync } from "node:child_process";
import console from "node:console";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { commentSyntax, commentsOf, findReferences } from "./comment-references.mjs";

const root = resolve(fileURLToPath(import.meta.url), "../../..");

const args = process.argv.slice(2);
const files =
  args.length > 0
    ? args.map((file) => relative(root, resolve(file)).replaceAll("\\", "/"))
    : execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
        .split("\0")
        .filter((file) => file.length > 0);

let count = 0;
for (const file of files) {
  const syntax = commentSyntax(file);
  if (syntax === null || file === "pnpm-lock.yaml") continue;
  const text = readFileSync(resolve(root, file), "utf8");
  for (const pieces of commentsOf(syntax, text)) {
    for (const reference of findReferences(pieces)) {
      const line = text.slice(0, reference.start).split("\n").length;
      console.error(
        `${file}:${line}: this comment cites ${reference.what} ("${reference.match}"). Say what the code does and why in the comment's own words.`,
      );
      count++;
    }
  }
}

if (count > 0) {
  console.error(`\n${count} comment reference${count === 1 ? "" : "s"} to fix.`);
  process.exit(1);
}
