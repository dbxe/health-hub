import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { HealthHub } from './core.ts';
import { openServiceDatabase } from './db.ts';
import { toolsFor } from './tools.ts';

function fail(error: unknown): void {
  console.error(`health-hub: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

try {
  const database = openServiceDatabase();
  try {
    const server = toolsFor(new HealthHub(database));
    server.server.onclose = () => database.close();
    await server.connect(new StdioServerTransport());
    process.stdin.once('end', () => { void server.close().catch(fail); });
  } catch (error) {
    database.close();
    throw error;
  }
} catch (error) {
  fail(error);
}
