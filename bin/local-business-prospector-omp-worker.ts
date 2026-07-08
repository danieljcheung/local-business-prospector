#!/usr/bin/env node

import { startOmpWorkerServer } from '../src/omp-worker-server.js';

try {
  const { host, port } = await startOmpWorkerServer();
  console.log(`OMP worker server listening on http://${host}:${port}`);
} catch (error) {
  const err = error as Error;
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
export {};
