import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readSmallText } from "./board-wait-store";

export const identity = "프로젝트 등록과 실제 경로를 확인하세요. / Could not verify the registered project and its root.";

// An unrelated stale registration may point at a removed directory. Only a confirmed
// absence can be skipped. A relative, unreadable or otherwise ambiguous root is an error.
export function existingRoot(path: string) {
  try {
    if (isAbsolute(path) && statSync(path).isDirectory()) return realpathSync.native(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
  }
  throw new Error(identity);
}

export function rootOf(path: string) {
  const root = existingRoot(path);
  if (!root) throw new Error(identity);
  return root;
}

// A binding is a canonical location, not a link that can be redirected along with the registry.
export function pinnedRoot(path: string) {
  const root = rootOf(path);
  if (relative(resolve(path), root) !== "") throw new Error(identity);
  return root;
}

export function inside(root: string, directory: string) {
  const path = relative(root, directory);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

// Find the nearest repository boundary. A nested checkout does not inherit its parent's provider.
function checkout(directory: string, stop?: string) {
  for (let current = directory; current !== stop; current = dirname(current)) {
    const file = join(current, ".git");
    try {
      const entry = lstatSync(file, { throwIfNoEntry: false });
      if (!entry) {
        if (current === dirname(current)) return;
        continue;
      }
      if (entry.isDirectory()) return { root: current, admin: file };
      if (!entry.isFile()) throw new Error(identity);
      const pointer = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readSmallText(file, 16_384));
      if (!pointer) throw new Error(identity);
      return { root: current, admin: rootOf(resolve(current, pointer[1])) };
    } catch { throw new Error(identity); }
  }
}

// Paseo may associate an arbitrary directory with a project ID. A linked Git worktree has
// a reciprocal entry owned by the main checkout. A copied .git pointer alone is insufficient.
export function requireProjectDirectory(root: string, directory: string) {
  if (root === directory) return;
  const owner = checkout(directory, root);
  if (!owner && inside(root, directory)) return;
  if (owner) {
    const common = join(root, ".git");
    const { admin } = owner;
    try {
      if (dirname(admin) === join(common, "worktrees") && pinnedRoot(common) === common &&
          rootOf(resolve(admin, readSmallText(join(admin, "commondir"), 16_384).trimEnd())) === common &&
          realpathSync.native(resolve(admin, readSmallText(join(admin, "gitdir"), 16_384).trimEnd())) === join(owner.root, ".git"))
        return;
    } catch { /* Missing or inconsistent worktree metadata. */ }
  }
  throw new Error(identity);
}

export function overlapsBinding(bound: string, directory: string) {
  if (inside(bound, directory) || inside(directory, bound)) return true;
  const owner = checkout(directory);
  return !!owner && inside(join(bound, ".git"), owner.admin);
}
