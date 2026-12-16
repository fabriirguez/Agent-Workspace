// Project identity rules, shared by the server, the hook collector and the
// view. Dependency-free and browser-safe.
//
// Projects come from the workspace registry
// (~/.agent-workspace/config/workspace.json, see workspace/registry.mjs). A new
// installation has no project: the first run asks the owner to register one,
// in the panel (Settings → Add project) or with
// `npm run admin -- projects add`. Roots are relative to the home directory; a
// project may have several roots (for example a checkout and its worktrees).
// Labels are proper nouns and are not translated.

export const PROJECT_ID = /^[a-z][a-z0-9-]{1,31}$/;
export const MAX_PROJECTS = 32;
export const MAX_ROOTS = 8;

// No project is built in: every project is registered by its owner.
export const BUILTIN_PROJECTS = Object.freeze([]);
export const DEFAULT_PROJECT = null;

/**
 * A root is a relative path below the home directory: no leading slash, no
 * "." or ".." segments, no empty segments, printable characters only.
 */
export function validRoot(root) {
  if (typeof root !== 'string' || root.length === 0 || root.length > 512) return false;
  if (root.startsWith('/') || root.startsWith('~') || root.includes('\\') || /[\u0000-\u001f]/.test(root)) return false;
  return root.split('/').every(seg => seg.length > 0 && seg !== '.' && seg !== '..');
}
