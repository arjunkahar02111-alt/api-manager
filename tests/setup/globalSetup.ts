import { MongoMemoryServer } from 'mongodb-memory-server';

export async function setup() {
  // Pre-download and cache the MongoDB binary once before parallel Vitest workers start,
  // avoiding concurrent download lockfile races on fresh CI runners.
  const server = await MongoMemoryServer.create();
  await server.stop();
}
