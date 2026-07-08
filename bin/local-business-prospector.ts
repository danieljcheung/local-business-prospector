#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { parseCliArgs, validateCliArgs, getHelpMessage } from '../src/cli.js';
import { PlacesClient } from '../src/client.js';
import { runProspecting } from '../src/prospector.js';
import { toCsv, toJson } from '../src/exporter.js';

async function main(): Promise<void> {
  try {
    const options = parseCliArgs(process.argv.slice(2));

    if (options.help) {
      console.log(getHelpMessage());
      process.exit(0);
    }

    validateCliArgs(options);

    const apiKey = process.env.GOOGLE_MAPS_API_KEY;
    if (!apiKey && !options.fixture) {
      console.error('Error: GOOGLE_MAPS_API_KEY environment variable is required unless --fixture is specified.');
      process.exit(1);
    }

    const client = new PlacesClient({
      apiKey,
      fixturePath: options.fixture
    });

    const limitNum = typeof options.limit === 'number' ? options.limit : parseInt(options.limit || '60', 10);

    const places = await runProspecting({
      area: options.area || '',
      categories: options.category || [],
      limit: limitNum,
      client
    });

    let output: string;
    if (options.format === 'csv') {
      output = toCsv(places);
    } else {
      output = toJson(places);
    }

    if (options.out) {
      const dir = path.dirname(options.out);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(options.out, output, 'utf8');
    } else {
      process.stdout.write(output);
    }
  } catch (error) {
    const err = error as Error;
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

void main();
