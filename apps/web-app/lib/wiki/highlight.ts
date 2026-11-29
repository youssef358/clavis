import { common } from "lowlight";
import type { Options } from "rehype-highlight";

/**
 * How WikiMarkdown highlights code: rehype-highlight on lowlight, with lowlight's 37 common
 * grammars from highlight.js. Only a fence that names its language is highlighted: guessing an
 * unlabelled fence's language would colour prose or a command's output as code. A `mermaid`
 * fence is a diagram, never code, and a language lowlight does not know stays plain text. The
 * colours are the brand's code tokens (app/globals.css), never a highlight.js theme.
 */
export const HIGHLIGHT_OPTIONS: Options = {
  detect: false,
  plainText: ["mermaid"],
  languages: common,
};
