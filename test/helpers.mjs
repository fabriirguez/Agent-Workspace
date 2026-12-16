import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServer } from '../server.mjs';

export const home = '/test-home';
export const fixture = Object.freeze([
  { cwd: `${home}/Projects/woodland`, status: 'idle', kind: 'interactive', name: 'PRIVATE', sessionId: 'PRIVATE', pid: 99 },
  { cwd: `${home}/Projects/Airlock-Lab`, status: 'running', kind: 'background' },
  { cwd: `${home}/Projects/woodlandother`, status: 'idle', kind: 'interactive' },
  { cwd: `${home}/Smithy`, status: 'idle', kind: 'interactive' },
  { cwd: `${home}/Projects/woodland`, kind: 'arbitrary', status: 'arbitrary secret' }
]);

/** Connects a real MCP client to an in-process server. */
export async function connect(options = {}) {
  const server = createServer(options);
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'agent-workspace-tests', version: '0.0.0' });
  await client.connect(clientTransport);
  return { client, server, close: () => client.close() };
}
