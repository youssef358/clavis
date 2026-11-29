import { lstat, open, readdir } from "node:fs/promises";
import { resolveInsideRoot } from "../clone/safe-path.js";

/** One file of the checkout, as the outline planner sees it. */
export interface InventoryFile {
  /** Repo-relative, POSIX separators. */
  path: string;
  sizeBytes: number;
  /** A human-readable language name from the file name, or null when unknown. */
  language: string | null;
}

export interface Inventory {
  /** Sorted by path. At most `maxFiles` entries: the shallowest ones when there are more. */
  files: InventoryFile[];
  /** Every file outside the ignore list, including those `files` leaves out. */
  totalFiles: number;
  truncated: boolean;
  /** README, manifests, configs and entry points, most important first; each may be cut short. */
  highSignal: Array<{ path: string; content: string }>;
}

const DEFAULT_LIMITS = {
  maxFiles: 4000,
  maxHighSignalBytes: 60_000,
  maxHighSignalFileBytes: 12_000,
};

/**
 * Directories skipped wherever they appear: version control, dependencies,
 * build output, caches and editor settings. They describe nothing a wiki
 * should cover, and a committed node_modules alone can hold more files than
 * the whole listing has room for.
 */
const IGNORED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "vendor",
  ".next",
  ".nuxt",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".gradle",
  ".idea",
  ".vscode",
]);

/** Generated dependency pins: long, machine-written, and never what a page is about. */
const LOCKFILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "Cargo.lock",
  "poetry.lock",
  "Gemfile.lock",
  "composer.lock",
  "go.sum",
]);

/** Extensions of files that are not text a model can read: images, fonts, archives, media, binaries. */
const BINARY_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "bmp",
  "ico",
  "webp",
  "avif",
  "tif",
  "tiff",
  "psd",
  "svg",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "zip",
  "tar",
  "gz",
  "tgz",
  "bz2",
  "xz",
  "7z",
  "rar",
  "zst",
  "mp3",
  "mp4",
  "wav",
  "ogg",
  "flac",
  "mov",
  "avi",
  "mkv",
  "webm",
  "pdf",
  "wasm",
  "so",
  "dll",
  "dylib",
  "exe",
  "o",
  "a",
  "class",
  "jar",
  "pyc",
]);

/** Languages whose files can be a program's entry point. */
const CODE_LANGUAGES = new Map([
  ["ts", "TypeScript"],
  ["tsx", "TypeScript"],
  ["mts", "TypeScript"],
  ["cts", "TypeScript"],
  ["js", "JavaScript"],
  ["jsx", "JavaScript"],
  ["mjs", "JavaScript"],
  ["cjs", "JavaScript"],
  ["py", "Python"],
  ["go", "Go"],
  ["rs", "Rust"],
  ["java", "Java"],
  ["kt", "Kotlin"],
  ["scala", "Scala"],
  ["rb", "Ruby"],
  ["php", "PHP"],
  ["cs", "C#"],
  ["swift", "Swift"],
  ["c", "C"],
  ["cc", "C++"],
  ["cpp", "C++"],
  ["dart", "Dart"],
  ["ex", "Elixir"],
  ["exs", "Elixir"],
  ["lua", "Lua"],
]);

/** Everything else the listing names by language. A Map, not an object: "constructor" is a file extension too. */
const OTHER_LANGUAGES = new Map([
  ["h", "C"],
  ["hpp", "C++"],
  ["kts", "Kotlin"],
  ["gradle", "Groovy"],
  ["groovy", "Groovy"],
  ["sh", "Shell"],
  ["bash", "Shell"],
  ["ps1", "PowerShell"],
  ["sql", "SQL"],
  ["html", "HTML"],
  ["css", "CSS"],
  ["scss", "SCSS"],
  ["vue", "Vue"],
  ["svelte", "Svelte"],
  ["md", "Markdown"],
  ["mdx", "Markdown"],
  ["rst", "reStructuredText"],
  ["json", "JSON"],
  ["yaml", "YAML"],
  ["yml", "YAML"],
  ["toml", "TOML"],
  ["xml", "XML"],
  ["proto", "Protocol Buffers"],
  ["graphql", "GraphQL"],
  ["tf", "Terraform"],
]);

const LANGUAGES_BY_NAME = new Map([
  ["Dockerfile", "Dockerfile"],
  ["Makefile", "Makefile"],
]);

const README = /^readme(\.(md|markdown|mdx|rst|txt|adoc|org))?$/i;

const MANIFESTS = new Set([
  "package.json",
  "pyproject.toml",
  "setup.py",
  "requirements.txt",
  "go.mod",
  "Cargo.toml",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "Gemfile",
  "composer.json",
]);

const ROOT_CONFIGS = new Set([
  "tsconfig.json",
  "Dockerfile",
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
]);

/** `[^/.]+` rules out `src/index.test.ts` and `src/index.d.ts`: neither is where a program starts. */
const ENTRY_POINTS = [
  /^src\/(index|main|app|lib)\.[^/.]+$/,
  /^(index|main|app)\.[^/.]+$/,
  /^cmd\/[^/]+\/main\.go$/,
];

/** Plain code-unit order, so the listing is identical on every machine and locale. */
function byPath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function nameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** How many directories deep a path sits: 0 at the root. */
function depthOf(path: string): number {
  return path.split("/").length - 1;
}

/** The extension, lowercased; "" when there is none (a leading dot alone, as in `.env`, is not one). */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

function languageOf(path: string): string | null {
  const name = nameOf(path);
  const extension = extensionOf(name);
  return (
    LANGUAGES_BY_NAME.get(name) ??
    CODE_LANGUAGES.get(extension) ??
    OTHER_LANGUAGES.get(extension) ??
    null
  );
}

function isIgnoredFile(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    LOCKFILES.has(name) ||
    lower.endsWith(".min.js") ||
    lower.endsWith(".min.css") ||
    lower.endsWith(".map") ||
    BINARY_EXTENSIONS.has(extensionOf(lower))
  );
}

/**
 * Where a file ranks among the high-signal reads, or null when it is not one:
 * the README first, then root manifests, root configs, entry points, and last
 * the manifests of a monorepo's packages (at most two directories deep).
 */
function highSignalRank(path: string): number | null {
  const name = nameOf(path);
  const depth = depthOf(path);
  if (depth === 0 && README.test(name)) return 0;
  if (MANIFESTS.has(name) || name.endsWith(".csproj")) {
    if (depth === 0) return 1;
    return depth <= 2 ? 4 : null;
  }
  if (depth === 0 && ROOT_CONFIGS.has(name)) return 2;
  if (ENTRY_POINTS.some((pattern) => pattern.test(path)) && CODE_LANGUAGES.has(extensionOf(name))) {
    return 3;
  }
  return null;
}

/**
 * Every regular file outside the ignore list, as repo-relative POSIX paths.
 * Ignored directories are pruned, never entered. Only regular files are kept:
 * a symlink is skipped rather than followed, so even a checkout made without
 * `core.symlinks=false` cannot point this walk outside the root.
 */
async function walk(root: string): Promise<string[]> {
  const found: string[] = [];
  const pending = [""];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    const entries = await readdir(resolveInsideRoot(root, dir), { withFileTypes: true });
    for (const entry of entries) {
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) pending.push(path);
      } else if (entry.isFile() && !isIgnoredFile(entry.name)) {
        found.push(path);
      }
    }
  }
  return found;
}

/**
 * The first `maxBytes` bytes of a file as text, cut on a character boundary;
 * null when they hold a NUL byte (a binary file under a text-like name).
 */
async function readPrefix(root: string, path: string, maxBytes: number): Promise<string | null> {
  const handle = await open(resolveInsideRoot(root, path), "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    let filled = 0;
    while (filled < maxBytes) {
      const { bytesRead } = await handle.read(buffer, filled, maxBytes - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    const bytes = buffer.subarray(0, filled);
    if (bytes.includes(0)) return null;
    // `stream: true` holds back a multi-byte character the cut split in two,
    // instead of decoding its first bytes as U+FFFD.
    return new TextDecoder("utf-8").decode(bytes, { stream: true });
  } finally {
    await handle.close();
  }
}

/**
 * How many of the listed files are code: their extension is one of a
 * programming language's that a program's entry point can have (.ts, .tsx,
 * .js, .py, .go, .rs, .java, .rb, .php, .cs, .swift, .c, .cpp, …), tests
 * included. Markdown, configuration, data, styles and markup do not count. The
 * outline's floor of topic pages is scaled to it.
 */
export function countCodeFiles(inventory: Inventory): number {
  return inventory.files.filter((file) => CODE_LANGUAGES.has(extensionOf(nameOf(file.path))))
    .length;
}

/**
 * Walks a checkout and reads its most informative files: the input the
 * outline planner works from.
 *
 * This reads the filesystem directly, not through the agent tools, because no
 * model chooses the paths; still, every path goes through resolveInsideRoot,
 * the containment check for every path taken from repository content, as a
 * second line of defence.
 */
export async function buildInventory(
  root: string,
  limits: { maxFiles?: number; maxHighSignalBytes?: number; maxHighSignalFileBytes?: number } = {},
): Promise<Inventory> {
  const { maxFiles, maxHighSignalBytes, maxHighSignalFileBytes } = { ...DEFAULT_LIMITS, ...limits };
  const all = await walk(root);

  // Over the cap, keep the shallowest files: the top of the tree describes the
  // repository's structure, and a deep generated or vendored tree must not
  // crowd it out of the listing.
  const kept = [...all]
    .sort((a, b) => depthOf(a) - depthOf(b) || byPath(a, b))
    .slice(0, maxFiles)
    .sort(byPath);
  const files = await Promise.all(
    kept.map(async (path) => ({
      path,
      sizeBytes: (await lstat(resolveInsideRoot(root, path))).size,
      language: languageOf(path),
    })),
  );

  const candidates = all
    .map((path) => ({ path, rank: highSignalRank(path) }))
    .filter((candidate): candidate is { path: string; rank: number } => candidate.rank !== null)
    .sort((a, b) => a.rank - b.rank || depthOf(a.path) - depthOf(b.path) || byPath(a.path, b.path));
  const highSignal: Inventory["highSignal"] = [];
  let used = 0;
  for (const { path } of candidates) {
    const budget = Math.min(maxHighSignalFileBytes, maxHighSignalBytes - used);
    if (budget <= 0) break;
    const content = await readPrefix(root, path, budget);
    if (content === null || content.trim() === "") continue;
    highSignal.push({ path, content });
    used += Buffer.byteLength(content);
  }

  return { files, totalFiles: all.length, truncated: all.length > files.length, highSignal };
}
