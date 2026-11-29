import { isAbsolute, resolve, relative, sep } from "node:path";

/**
 * Resolves `candidate` against `root` and refuses anything that escapes it.
 *
 * The tools run without a sandbox, so this is the containment boundary. Cached
 * checkouts for every repository — and therefore every tenant — share one
 * parent directory, so a traversal escape is a cross-tenant read. Every tool
 * that opens a path from repository content must route through here.
 *
 * The comparison uses path.relative rather than string prefixing: `/a/b` is not
 * inside `/a/bc`, but naive `startsWith` says it is.
 *
 * Note what this does NOT do: it resolves lexically, not through the
 * filesystem, so it cannot follow a symlink. That is deliberate and sufficient
 * only because clones set `core.symlinks=false`, which materialises symlinks as
 * ordinary text files. If that flag is ever dropped, switch this to
 * fs.realpath before comparing.
 */
export function resolveInsideRoot(root: string, candidate: string): string {
  const resolvedRoot = resolve(root);
  const target = isAbsolute(candidate) ? resolve(candidate) : resolve(resolvedRoot, candidate);
  const rel = relative(resolvedRoot, target);

  if (rel === "" || rel === ".") return resolvedRoot;
  if (rel.startsWith("..") && (rel.length === 2 || rel[2] === sep)) {
    throw new Error(`path resolves outside the checkout root: ${candidate}`);
  }
  if (isAbsolute(rel)) {
    throw new Error(`path resolves outside the checkout root: ${candidate}`);
  }
  return target;
}
