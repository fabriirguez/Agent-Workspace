#!/usr/bin/env node
// Measures MCP server startup: time from spawn to the initialize response, to
// tools/list, and the resident memory after startup. Runs against an isolated
// root and home (nothing real is read). Usage: node bench/server-startup.mjs [--runs 5]
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const runs = Number(process.argv[process.argv.indexOf('--runs') + 1]) || 5;
const server = new URL('../server.mjs', import.meta.url).pathname;

function once() {
  return new Promise((resolve, reject) => {
    const home = mkdtempSync(join(tmpdir(), 'aw-bench-home-'));
    const t0 = performance.now();
    const child = spawn(process.execPath, [server], { env: { PATH: process.env.PATH, HOME: home, AGENT_WORKSPACE_ROOT: join(home, '.agent-workspace') }, stdio: ['pipe', 'pipe', 'ignore'] });
    let buffer = '';
    const marks = {};
    child.stdout.on('data', d => {
      buffer += d;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        if (msg.id === 1) {
          marks.initialize = performance.now() - t0;
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
        } else if (msg.id === 2) {
          marks.toolsList = performance.now() - t0;
          marks.tools = msg.result.tools.length;
          marks.rssMiB = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)]).toString().trim()) / 1024;
          child.kill();
          rmSync(home, { recursive: true, force: true });
          resolve(marks);
        }
      }
    });
    child.on('error', reject);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bench', version: '0' } } }) + '\n');
  });
}

const results = [];
for (let i = 0; i < runs; i++) results.push(await once());
const median = k => results.map(r => r[k]).sort((a, b) => a - b)[Math.floor(results.length / 2)];
console.log(JSON.stringify({ runs, initializeMs: Math.round(median('initialize')), toolsListMs: Math.round(median('toolsList')), rssMiB: Math.round(median('rssMiB')), tools: results[0].tools }));
