// Observation and handoff providers (ADR-005). Neither is controlled.
//
// - TRAE: detected by its application bundle. Its bundled Claude Code CLI can
//   be observed through the shared hook protocol, and handoff packages can be
//   pasted into it. TRAE is never launched, patched or driven.
// - ChatGPT: handoff packages only (Markdown the owner pastes). No API adapter:
//   no credentials are configured, subscriptions are not assumed to include
//   API access, and app cookies or tokens are never read.
import { join } from 'node:path';
import { dirKind, readSmallFile } from '../tasks/fsafe.mjs';

export const TRAE_APP = '/Applications/Trae.app';
const PLIST_MAX = 256 * 1024;
const SAFE_VERSION = /^[0-9A-Za-z.+-]{1,40}$/;

/** Version from the bundle's XML Info.plist (bounded read, no link followed); null when unknown. */
export function bundleVersion(app) {
  try {
    const text = readSmallFile(join(app, 'Contents', 'Info.plist'), PLIST_MAX).toString('utf8');
    const m = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]{1,40})<\/string>/.exec(text);
    return m && SAFE_VERSION.test(m[1]) ? m[1] : null;
  } catch {
    return null;
  }
}

export function createTraeAdapter({ app = TRAE_APP } = {}) {
  return {
    id: 'trae',
    capabilities: Object.freeze(['observe', 'handoff']),
    installed: () => {
      try { return dirKind(app) === 'directory'; } catch { return false; }
    },
    async detect() {
      if (!this.installed()) return { installed: false, version: null };
      return { installed: true, version: bundleVersion(app) };
    }
  };
}

export function createChatGptAdapter() {
  return {
    id: 'chatgpt',
    capabilities: Object.freeze(['handoff']),
    installed: () => true,
    async detect() { return { installed: true, version: null }; }
  };
}
