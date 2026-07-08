import { parseArgs } from 'node:util';

export const DEFAULT_CATEGORIES = ['nail salon', 'barber shop'];

export interface SearchInputOptions {
  area?: unknown;
  categories?: unknown;
  limit?: unknown;
}

export interface NormalizedSearchInput {
  area: string;
  categories: string[];
  limit: number;
}

export function normalizeSearchInput({ area, categories, limit }: SearchInputOptions = {}): NormalizedSearchInput {
  const trimmedArea = typeof area === 'string' ? area.trim() : '';
  if (!trimmedArea) {
    throw new Error('Missing required area');
  }

  let normalizedCategories: string[];
  if (categories === undefined || categories === null || (Array.isArray(categories) && categories.length === 0)) {
    normalizedCategories = [...DEFAULT_CATEGORIES];
  } else {
    const categoryList = Array.isArray(categories) ? categories : [categories];
    normalizedCategories = categoryList
      .map(category => String(category).trim())
      .filter(Boolean);
    if (normalizedCategories.length === 0) {
      throw new Error('At least one category is required');
    }
  }

  const limitValue = limit === undefined || limit === null || limit === '' ? '60' : limit;
  const limitText = typeof limitValue === 'number' ? String(limitValue) : String(limitValue).trim();
  if (!/^[1-9]\d*$/.test(limitText)) {
    throw new Error('Invalid limit: must be an integer from 1 to 60');
  }
  const normalizedLimit = Number(limitText);
  if (!Number.isInteger(normalizedLimit) || normalizedLimit < 1 || normalizedLimit > 60) {
    throw new Error('Invalid limit: must be an integer from 1 to 60');
  }

  return {
    area: trimmedArea,
    categories: normalizedCategories,
    limit: normalizedLimit
  };
}

export interface CliOptions {
  area?: string;
  category?: string[];
  format?: string;
  out?: string;
  limit?: string | number;
  fixture?: string;
  help?: boolean;
}

export function parseCliArgs(args: string[]): CliOptions {
  const optionsConfig = {
    area: { type: 'string', short: 'a' },
    category: { type: 'string', short: 'c', multiple: true },
    format: { type: 'string', short: 'f', default: 'csv' },
    out: { type: 'string', short: 'o' },
    limit: { type: 'string', short: 'l', default: '60' },
    fixture: { type: 'string', short: 'x' },
    help: { type: 'boolean', short: 'h' }
  } as const;

  const { values } = parseArgs({
    options: optionsConfig,
    args,
    allowPositionals: false,
    strict: true
  });

  return values as unknown as CliOptions;
}

export function validateCliArgs(options: CliOptions): void {
  if (options.help) {
    return;
  }

  const normalized = normalizeSearchInput({
    area: options.area,
    categories: options.category,
    limit: options.limit
  });
  options.area = normalized.area;
  options.category = normalized.categories;
  options.limit = normalized.limit;

  if (options.format !== 'csv' && options.format !== 'json') {
    throw new Error('Invalid format: must be "csv" or "json"');
  }
}

export function getHelpMessage(): string {
  return `Local Business Prospector CLI

Usage:
  node bin/local-business-prospector.mjs --area <area> [options]

Options:
  -a, --area <string>       Target geographic area (e.g., "Austin, TX") (Required)
  -c, --category <string>   Business category to search (can be specified multiple times)
                            (Defaults to: "nail salon", "barber shop")
  -f, --format <string>     Output format: "csv" or "json" (Default: "csv")
  -o, --out <string>        Output file path (If not specified, prints to stdout)
  -l, --limit <number>      Maximum number of leads to fetch per category (Default: 60)
  -x, --fixture <path>      Path to local JSON fixture file (runs in deterministic mode without API calls)
  -h, --help                Display this help message
`;
}
