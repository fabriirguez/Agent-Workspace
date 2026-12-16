import { t } from '../i18n/en.mjs';

/** Expected, user-facing deployment failure. The message comes from i18n. */
export class DeployError extends Error {
  constructor(key, vars) {
    super(t(key, vars));
    this.name = 'DeployError';
    this.key = key;
  }
}
