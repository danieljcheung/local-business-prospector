#!/usr/bin/env node

import { startWebServer } from '../src/web-server.js';

try {
  const { host, port } = await startWebServer();
  console.log(`Local Business Prospector web UI listening on http://${host}:${port}`);
} catch (error) {
  const err = error as Error;
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
