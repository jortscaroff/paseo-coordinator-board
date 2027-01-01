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

function commonDirectory(admin: string) {
  try {
    const file = join(admin, "commondir");
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return admin;
    if (!entry.isFile()) throw new Error(identity);
    const path = readSmallText(file, 16_384).replace(/\r?\n$/, "");
    if (!path || /[\r\n]/.test(path)) throw new Error(identity);
    return rootOf(resolve(admin, path));
  } catch { throw new Error(identity); }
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
          commonDirectory(admin) === common &&
          realpathSync.native(resolve(admin, readSmallText(join(admin, "gitdir"), 16_384).trimEnd())) === join(owner.root, ".git"))
        return;
    } catch { /* Missing or inconsistent worktree metadata. */ }
  }
  throw new Error(identity);
}

// A nested marker (even a malformed repository) cannot hide an enclosing worktree.
// Retain both pointers because Git can keep its common metadata outside the checkout.
function ownership(directory: string) {
  let common = join(directory, ".git");
  const enclosing: string[] = [];
  let owner = checkout(directory);
  while (owner) {
    const shared = commonDirectory(owner.admin);
    if (owner.root === directory) common = shared;
    enclosing.push(owner.admin, shared);
    const parent = dirname(owner.root);
    if (parent === owner.root) break;
    owner = checkout(parent);
  }
  return { directory, common, enclosing };
}

type Ownership = ReturnType<typeof ownership>;

function claims(owner: Ownership, other: Ownership) {
  return inside(owner.directory, other.directory) || inside(owner.directory, other.common) ||
    inside(owner.common, other.directory) || other.enclosing.some(path => inside(owner.common, path));
}

// Read the selected paths even on a one-project host. A new decision (including a retry)
// must check the current filesystem, so the evidence stays local to this call.
export function bindingConflict(root: string, cwd: string) {
  const selected = (root === cwd ? [root] : [root, cwd]).map(ownership);
  return (bound: string) => {
    const other = ownership(bound);
    return selected.some(target => claims(other, target) || claims(target, other));
  };
}
