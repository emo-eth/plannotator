/**
 * Canonical projects (GRO-512): with `inboxCanonicalProjectsOnly` on, an agent's path files only into a project the
 * Inbox already has; it never makes a new one. The allowlist is the store's own registered projects: every project
 * the person sees (`listProjects`, not hidden, not combined into another), plus the projects combined into those.
 *
 * A path is matched after the usual normalization (inbox-project-root.ts: realpath, so a symlink names its target;
 * a git work tree's toplevel, so a subfolder names its repository; a linked worktree's main repository), in order:
 *  1. the project at the normalized root;
 *  2. the project an older Inbox made for the linked worktree itself;
 *  3. the nearest registered project whose root holds the folder (a plain subfolder of a project that is not a
 *     git repository, a scratch folder inside a project), never a project at the home folder or `/`.
 * No match: `project_not_registered`, naming the registered projects, and nothing is written.
 *
 * Off (the default, and upstream's behaviour): an unknown path makes its project as before. The person still makes
 * a project on purpose with `plannotator inbox projects add <path>` (`POST /api/inbox/projects`), or by starting an
 * agent or a message from the window in that folder; those never go through this gate.
 */

import type { InboxProject } from "@plannotator/core/inbox-types";
import { InboxError } from "@plannotator/shared/inbox/schema";
import { isHomeOrRootFolder, nearestProjectHolding, type InboxProjectRoot } from "./inbox-project-root";

/** At most this many projects are named in the refusal's text (all of them are in its details). */
const NAMED_MAX = 40;

export interface CanonicalProjectStore {
  projectByRoot(root: string): InboxProject | null;
  allProjects(): InboxProject[];
  listProjects(): InboxProject[];
}

/** The registered project `resolved` belongs to, or null (rules 1 to 3 above). */
export function canonicalProjectOf(store: CanonicalProjectStore, resolved: Pick<InboxProjectRoot, "root" | "folder" | "worktree">, home: string | null): InboxProject | null {
  const exact = store.projectByRoot(resolved.root) ?? (resolved.worktree ? store.projectByRoot(resolved.worktree) : null);
  if (exact) return exact;
  const holders = store.allProjects().filter((project) => !project.hidden && !isHomeOrRootFolder(project.root, home, { shape: false }));
  return nearestProjectHolding(holders, resolved.folder) ?? (resolved.worktree ? nearestProjectHolding(holders, resolved.worktree) : null);
}

/** The refusal for a path no registered project holds: its text and details name the projects it may use. */
export function projectNotRegistered(path: string, root: string, projects: readonly InboxProject[]): InboxError {
  const listed = projects.map(({ name, root }) => ({ name, root }));
  const named = listed.slice(0, NAMED_MAX).map(({ name, root }) => `${name} (${root})`);
  const more = listed.length > NAMED_MAX ? `, and ${listed.length - NAMED_MAX} more` : "";
  const valid = listed.length > 0 ? ` Registered projects: ${named.join("; ")}${more}.` : " There are no registered projects yet.";
  return new InboxError(
    "project_not_registered",
    `${path} (project root ${root}) is not in a registered Inbox project, and agents may not make new projects. Nothing was sent or saved.${valid} Send with project_path set to one of those folders, or ask the person to add this one (plannotator inbox projects add <path>).`,
    { field: "project_path", path, root, projects: listed },
  );
}

/** An agent's project for `path` under the canonical rule: a registered one, or `project_not_registered`. */
export async function resolveCanonicalProject(
  store: CanonicalProjectStore,
  resolve: (path: string) => Promise<InboxProjectRoot>,
  path: string,
  home: string | null,
): Promise<InboxProject> {
  const resolved = await resolve(path);
  const found = canonicalProjectOf(store, resolved, home);
  if (found) return found;
  throw projectNotRegistered(path, resolved.root, store.listProjects());
}
