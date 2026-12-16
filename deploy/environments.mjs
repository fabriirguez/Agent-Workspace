// Allowlist of deployment environments and the Claude Desktop connector name
// each one owns. The deployment tool never reads or writes any other entry.
import { DeployError } from './errors.mjs';

export const ENVIRONMENTS = Object.freeze({
  staging: Object.freeze({ connector: 'agent-workspace-staging' }),
  production: Object.freeze({ connector: 'agent-workspace' })
});
export const ENVIRONMENT_NAMES = Object.freeze(Object.keys(ENVIRONMENTS));
export const CONNECTOR_NAMES = Object.freeze(ENVIRONMENT_NAMES.map(e => ENVIRONMENTS[e].connector));

/**
 * Resolves `{ env }` or `{ connector }` (or both, if consistent) to an
 * allowlisted target. Anything else is rejected.
 */
export function resolveTarget({ env, connector } = {}) {
  if (env !== undefined && !(typeof env === 'string' && Object.hasOwn(ENVIRONMENTS, env))) {
    throw new DeployError('deploy.errors.unknownEnvironment', { name: String(env), allowed: ENVIRONMENT_NAMES.join(', ') });
  }
  if (connector !== undefined && !(typeof connector === 'string' && CONNECTOR_NAMES.includes(connector))) {
    throw new DeployError('deploy.errors.connectorNotAllowed', { name: String(connector), allowed: CONNECTOR_NAMES.join(', ') });
  }
  const fromConnector = connector === undefined ? undefined : ENVIRONMENT_NAMES.find(e => ENVIRONMENTS[e].connector === connector);
  if (env !== undefined && fromConnector !== undefined && env !== fromConnector) {
    throw new DeployError('deploy.errors.targetMismatch', { env, connector });
  }
  const resolved = env ?? fromConnector;
  if (!resolved) throw new DeployError('deploy.errors.targetRequired');
  return { env: resolved, connector: ENVIRONMENTS[resolved].connector };
}
