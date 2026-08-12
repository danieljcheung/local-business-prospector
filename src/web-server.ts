import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { validateHostStartup, verifyRequestAuth } from './auth.js';

import { normalizeSearchInput } from './cli.js';
import {
  normalizeAndExpandCategories,
  computeDuplicateAndChainHints,
  calculateLeadScore,
  analyzeWebsiteAndBooking,
  type QueryPlan,
  type Diagnostics
} from './search-model.js';
import { PlacesClient } from './client.js';
import { runProspecting, type ProspectPlace } from './prospector.js';
import { generateBusinessSites, readSiteManifest, normalizeMaps, validateBookingEmbedConfig, type ManifestSiteEntry, type PublishedDeployment, type BookingEmbedConfig } from './site-generator.js';
import { publishCloudflarePages, getCloudflarePagesStatus, type SitePublisherOptions } from './site-publisher.js';
import { DEFAULT_BRAND_MODEL, type BrandPlanClient, type SiteGenerationProgressCallback } from './brand-client.js';
import { FixtureBrandClient } from './fixture-brand-client.js';
import { MastraBrandClient } from './mastra-brand-client.js';
import { ReferenceDraftClient } from './reference-draft-client.js';
import { OmpBrandClient, OmpWorkerBrandClient, DEFAULT_OMP_MODEL, DEFAULT_OMP_FALLBACK_MODEL, DEFAULT_OMP_SKILLS } from './omp-brand-client.js';
import { SiteGenerationJobStore, getDefaultMaxActiveJobs } from './site-generation-jobs.js';
import { KeepSiteJobStore } from './keep-site-jobs.js';
import { getKeepSiteConfig, keepGeneratedSite, type KeepGeneratedSiteInput, type KeepSiteResult } from './site-keeper.js';
import { DataStore, type SavedSearch, type CallTracking } from './data-store.js';
import { handoffProspect } from './onboarding-handoff.js';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const MAX_JSON_BODY_BYTES = 1048576;
const MAX_CATEGORY_QUERIES = 20;
const MAX_CUSTOM_CATEGORIES_LENGTH = 500;
const MAX_ENRICH_PLACE_IDS = 25;
const MAX_CALL_ASSIGNED_TO_LENGTH = 100;
const MAX_CALL_NOTES_LENGTH = 2048;
const MAX_SESSIONS = 100;
const DEFAULT_SEARCH_HISTORY_LIMIT = 50;
const MAX_SEARCH_HISTORY_LIMIT = 100;

const REDACTED_ENV_NAMES = [
  'GOOGLE_MAPS_API_KEY',
  'OPENAI_API_KEY',
  'PLACES_FIXTURE',
  'DETAILS_FIXTURE',
  'PHOTO_FIXTURE',
  'LLM_FIXTURE',
  'SITES_OUT',
  'AUTH_MODE',
  'OPERATOR_TOKEN',
  'TRUSTED_PROXY_SECRET',
  'BOOKING_HANDOFF_TOKEN',
  'ALLOW_UNAUTHENTICATED_PUBLIC',
  'CLOUDFLARE_R2_ACCOUNT_ID',
  'CLOUDFLARE_R2_ENDPOINT',
  'CLOUDFLARE_R2_BUCKET',
  'CLOUDFLARE_R2_ACCESS_KEY_ID',
  'CLOUDFLARE_R2_SECRET_ACCESS_KEY',
  'CLOUDFLARE_R2_REGION',
  'CLOUDFLARE_R2_PREFIX',
  'CLOUDFLARE_PAGES_PROJECT_NAME',
  'CLOUDFLARE_PAGES_CUSTOMER_BASE_URL',
  'KEEP_SITE_MAX_ZIP_BYTES',
  'OMP_WORKER_URL',
  'OMP_WORKER_TOKEN',
  'OMP_RPC_COMMAND',
  'OMP_RPC_ARGS',
  'OMP_RPC_MODEL',
  'OMP_RPC_FALLBACK_MODEL',
  'OMP_RPC_SKILLS',
  'OMP_RPC_THINKING',
  'OMP_RPC_TRANSPORT',
  'OMP_RPC_AUTO_APPROVE',
  'OMP_RPC_DISABLE_TOOLS',
  'OMP_RPC_DISABLE_SKILLS',
  'OMP_RPC_FORCE_FALLBACK',
  'OMP_GENERATION_TIMEOUT_MS'
] as const;

function escapeRegexLiteral(value: string): string {
  return value.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
}

function httpError(message: string, statusCode: number): Error & { statusCode: number } {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = statusCode;
  return error;
}

function errorStatus(error: unknown, fallback: number): number {
  if (error && typeof error === 'object' && 'statusCode' in error && typeof error.statusCode === 'number') {
    return error.statusCode;
  }
  return fallback;
}

function boundedInteger(value: string | null, fallback: number, min: number, max: number): number {
  const parsed = value === null ? NaN : Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    return fallback;
  }
  return parsed;
}


export function readJsonBody(req: http.IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<unknown> {
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const chunks: Buffer[] = [];
  let bytesReceived = 0;
  let settled = false;

  const fail = (error: Error): void => {
    if (settled) return;
    settled = true;
    reject(error);
  };

  req.on('data', chunk => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    bytesReceived += buffer.length;
    if (bytesReceived > maxBytes) {
      req.resume();
      fail(httpError('Body exceeded maximum allowed size', 413));
      return;
    }
    chunks.push(buffer);
  });

  req.on('end', () => {
    if (settled) return;
    settled = true;
    try {
      const body = Buffer.concat(chunks).toString('utf8');
      resolve(body ? JSON.parse(body) : {});
    } catch {
      reject(new Error('Invalid JSON body'));
    }
  });

  req.on('error', err => {
    fail(err);
  });

  return promise;
}

export function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

export function redactErrorMessage(message: string): string {
  if (!message) return 'An internal server error occurred';
  let sanitized = message;
  // 1. Redact explicit environment values before generic token patterns can partially rewrite them.
  const redactEnvValues = REDACTED_ENV_NAMES
    .map(name => process.env[name])
    .filter((value): value is string => Boolean(value));
  for (const value of redactEnvValues) {
    sanitized = sanitized.split(value).join('[redacted]');
  }
  const envNamePattern = new RegExp(`(?:${REDACTED_ENV_NAMES.map(escapeRegexLiteral).join('|')})`, 'g');
  sanitized = sanitized.replace(envNamePattern, '[redacted]');
  // 2. Redact API Keys / secrets / tokens
  sanitized = sanitized.replace(/sk-[a-zA-Z0-9_-]+/gi, '[redacted]');
  sanitized = sanitized.replace(/AIzaSy[a-zA-Z0-9_-]+/gi, '[redacted]');
  sanitized = sanitized.replace(/(?:key|secret|token)-[a-zA-Z0-9_-]+/gi, '[redacted]');
  // 2. Redact file system paths / file-ish details
  sanitized = sanitized.replace(/[a-zA-Z]:\\[a-zA-Z0-9_.-]+(?:\\[a-zA-Z0-9_.-]+)*/g, '[redacted]');
  sanitized = sanitized.replace(/(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]+/g, '[redacted]');
  sanitized = sanitized.replace(/\b[a-zA-Z0-9_.-]+\.(?:json|ts|js|d\.ts|txt|cfg|html|css|yaml|yml|md|sh)\b/gi, '[redacted]');
  sanitized = sanitized.replace(/(?:\b|\/)(?:node_modules|src|dist|test|fixtures|out)\/[a-zA-Z0-9_/.-]+/gi, '[redacted]');
  // 3. Redact provider details / endpoints / hostnames
  sanitized = sanitized.replace(/(?:openai|google|places|mastra|llm|googleapis|maps\.google)/gi, '[redacted]');
  return sanitized;
}

export function sendError(res: http.ServerResponse, status: number, message: string): void {
  const finalMessage = status >= 500 ? redactErrorMessage(message) : message;
  sendJson(res, status, { error: finalMessage });
}

function sendPlain(res: http.ServerResponse, status: number, message: string): void {
  const finalMessage = status >= 500 ? redactErrorMessage(message) : message;
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(finalMessage);
}

export function validateMutatingRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const method = req.method || 'GET';
  const isMutating = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method.toUpperCase());
  if (!isMutating) {
    return true;
  }

  // Content-Type check for POST/PATCH API routes
  if (['POST', 'PATCH'].includes(method.toUpperCase())) {
    const contentType = req.headers['content-type'];
    if (!contentType) {
      sendError(res, 415, 'Content-Type must be application/json');
      return false;
    }
    const mimeType = contentType.split(';')[0].trim().toLowerCase();
    if (mimeType !== 'application/json') {
      sendError(res, 415, 'Content-Type must be application/json');
      return false;
    }
  }

  // Origin check
  const origin = req.headers.origin;
  if (origin) {
    const host = req.headers.host;
    let allowed = false;

    // Check ALLOWED_ORIGINS env first
    if (env.ALLOWED_ORIGINS) {
      const allowedOrigins = env.ALLOWED_ORIGINS.split(',').map(o => o.trim().toLowerCase());
      if (allowedOrigins.includes(origin.toLowerCase())) {
        allowed = true;
      }
    }

    // Check Host header
    if (!allowed && host) {
      try {
        const originUrl = new URL(origin);
        if (originUrl.host.toLowerCase() === host.toLowerCase()) {
          allowed = true;
        }
      } catch {
        allowed = false;
      }
    }

    if (!allowed) {
      sendError(res, 403, 'Forbidden: cross-origin mutating request rejected');
      return false;
    }
  }

  return true;
}

export function applySecurityHeaders(res: http.ServerResponse, pathname: string): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (pathname.startsWith('/sites/')) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  } else {
    res.setHeader('X-Frame-Options', 'DENY');
  }
  res.setHeader('X-XSS-Protection', '0');

  if (pathname.startsWith('/api/')) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none';");
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  } else if (pathname.startsWith('/sites/')) {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' https://maps.googleapis.com https://*.googleapis.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://maps.googleapis.com; img-src 'self' data: https://lh3.googleusercontent.com https://*.googleusercontent.com https://maps.googleapis.com https://*.googleapis.com https://*.gstatic.com; connect-src 'self' https://maps.googleapis.com https://*.googleapis.com; font-src 'self' https://fonts.gstatic.com; frame-src 'self' https://www.google.com https://maps.google.com; frame-ancestors 'self'; object-src 'none'; base-uri 'none';");
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  } else if (pathname === '/' || pathname.endsWith('.html')) {
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none';");
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  } else {
    res.setHeader('Content-Security-Policy', "default-src 'self';");
    res.setHeader('Referrer-Policy', 'no-referrer');
  }
}

async function serveFile(
  res: http.ServerResponse,
  filePath: string,
  contentType: string | null = null,
  normalizeOptions?: { mapsBrowserKey: string; mapsMapId: string }
): Promise<void> {
  try {
    const ext = path.extname(filePath).toLowerCase();
    const resolvedType = contentType || CONTENT_TYPES[ext] || 'application/octet-stream';
    if (normalizeOptions && resolvedType.startsWith('text/html')) {
      const contentStr = await fs.promises.readFile(filePath, 'utf8');
      const normalizedContent = normalizeMaps(
        contentStr,
        normalizeOptions.mapsBrowserKey,
        normalizeOptions.mapsMapId
      );
      res.writeHead(200, { 'Content-Type': resolvedType });
      res.end(normalizedContent);
    } else {
      const content = await fs.promises.readFile(filePath);
      res.writeHead(200, { 'Content-Type': resolvedType });
      res.end(content);
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      sendPlain(res, 404, 'Not found');
    } else {
      sendPlain(res, 500, 'Internal Server Error');
    }
  }
}

function resolvePublicFile(publicDir: URL | string, fileName: string): string {
  const publicRoot = publicDir instanceof URL ? fileURLToPath(publicDir) : String(publicDir);
  return path.join(publicRoot, fileName);
}

function isSafePath(base: string, target: string): boolean {
  const resolvedBase = path.resolve(base);
  const resolvedTarget = path.resolve(target);
  const rel = path.relative(resolvedBase, resolvedTarget);
  return resolvedTarget === resolvedBase || (rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveSitePath(outputDir: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const relative = decoded.replace(/^\/sites\//, '');
  const targetPath = path.resolve(outputDir, relative);
  if (!isSafePath(outputDir, targetPath)) {
    return null;
  }
  return targetPath;
}

function resolvePublicFilePath(publicDir: URL | string, pathname: string): string | null {
  const baseDir = path.resolve(publicDir instanceof URL ? fileURLToPath(publicDir) : String(publicDir));
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const relative = decoded.replace(/^\//, '');
  const targetPath = path.resolve(baseDir, relative);
  if (!isSafePath(baseDir, targetPath)) {
    return null;
  }
  return targetPath;
}

function resolveSearchHistoryPath(searchId: string): string | null {
  if (!/^[a-zA-Z0-9_-]+$/.test(searchId)) {
    return null;
  }
  const historyFile = path.resolve(`out/searches/${searchId}.json`);
  if (!isSafePath(path.resolve('out/searches'), historyFile)) {
    return null;
  }
  return historyFile;
}

function hasSearchConfig(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.GOOGLE_MAPS_API_KEY || env.PLACES_FIXTURE);
}

function hasDetailsConfig(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.GOOGLE_MAPS_API_KEY || (env.DETAILS_FIXTURE && env.PHOTO_FIXTURE));
}

export function hasLlmConfig(env: NodeJS.ProcessEnv): boolean {
  const mode = env.SITE_GENERATION_MODE;
  const isReferenceMode = mode === 'reference' || mode === 'reference-template';
  const isOmpMode = mode === 'omp';
  return Boolean(env.LLM_FIXTURE || env.OPENAI_API_KEY || isReferenceMode || isOmpMode);
}

export function hasOmpWorkerConfig(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.OMP_WORKER_URL && env.OMP_WORKER_URL.trim());
}

export function createLlmClient(env: NodeJS.ProcessEnv): BrandPlanClient {
  if (env.LLM_FIXTURE) {
    return new FixtureBrandClient({ fixturePath: env.LLM_FIXTURE });
  }
  const mode = env.SITE_GENERATION_MODE;
  if (mode === 'reference' || mode === 'reference-template') {
    return new ReferenceDraftClient();
  }
  if (mode === 'omp') {
    return hasOmpWorkerConfig(env) ? new OmpWorkerBrandClient({ env }) : new OmpBrandClient();
  }
  return new MastraBrandClient({
    apiKey: env.OPENAI_API_KEY,
    model: env.OPENAI_MODEL || DEFAULT_BRAND_MODEL
  });
}
export interface WebServerOptions {
  env?: NodeJS.ProcessEnv;
  placesClient?: PlacesClient | null;
  llmClient?: BrandPlanClient | null;
  outputDir?: string;
  publicDir?: URL | string;
  siteKeeper?: ((input: KeepGeneratedSiteInput) => Promise<KeepSiteResult>) | null;
  sitePublisher?: (outputDir: string, slug: string, sourceGeneratedAt: string, options?: SitePublisherOptions) => Promise<unknown>;
}

const defaultPublicDir = fileURLToPath(import.meta.url).includes(path.join('dist', 'src'))
  ? new URL('../../public/', import.meta.url)
  : new URL('../public/', import.meta.url);
export function createWebServer({
  env = process.env,
  placesClient = null,
  llmClient = null,
  outputDir = env.SITES_OUT || 'out/sites',
  publicDir = defaultPublicDir,
  siteKeeper = keepGeneratedSite,
  sitePublisher = publishCloudflarePages
}: WebServerOptions = {}): http.Server {
  const originalOpenaiApiKey = process.env.OPENAI_API_KEY;
  const originalGoogleMapsApiKey = process.env.GOOGLE_MAPS_API_KEY;
  const originalGoogleApiKey = process.env.GOOGLE_API_KEY;
  const originalGeminiApiKey = process.env.GEMINI_API_KEY;

  const publishFlights = new Map<string, Promise<PublishedDeployment>>();
  function syncEnvKeys(): void {
    if (env.CREDENTIAL_ENTRY_MODE !== 'session') {
      return;
    }

    if (sessionOpenAiApiKey) {
      process.env.OPENAI_API_KEY = sessionOpenAiApiKey;
    } else if (env.OPENAI_API_KEY) {
      process.env.OPENAI_API_KEY = env.OPENAI_API_KEY;
    } else {
      delete process.env.OPENAI_API_KEY;
    }

    if (sessionGoogleMapsApiKey) {
      process.env.GOOGLE_MAPS_API_KEY = sessionGoogleMapsApiKey;
    } else if (env.GOOGLE_MAPS_API_KEY) {
      process.env.GOOGLE_MAPS_API_KEY = env.GOOGLE_MAPS_API_KEY;
    } else {
      delete process.env.GOOGLE_MAPS_API_KEY;
    }

    if (env.GOOGLE_API_KEY) {
      process.env.GOOGLE_API_KEY = env.GOOGLE_API_KEY;
    } else if (originalGoogleApiKey !== undefined) {
      process.env.GOOGLE_API_KEY = originalGoogleApiKey;
    } else {
      delete process.env.GOOGLE_API_KEY;
    }

    if (env.GEMINI_API_KEY) {
      process.env.GEMINI_API_KEY = env.GEMINI_API_KEY;
    } else if (originalGeminiApiKey !== undefined) {
      process.env.GEMINI_API_KEY = originalGeminiApiKey;
    } else {
      delete process.env.GEMINI_API_KEY;
    }
  }

  const hasInjectedPlacesClient = placesClient !== null;
  const client = placesClient || new PlacesClient({
    apiKey: env.GOOGLE_MAPS_API_KEY,
    fixturePath: env.PLACES_FIXTURE,
    detailsFixturePath: env.DETAILS_FIXTURE,
    photoFixturePath: env.PHOTO_FIXTURE,
    cacheRoot: path.join(path.dirname(outputDir), 'cache')
  });
  let brandClient: BrandPlanClient | null = llmClient;
  let sessionGoogleMapsApiKey: string | null = null;
  let sessionOpenAiApiKey: string | null = null;
  let sessionOpenAiModel: string = '';

  let cachedSessionPlacesClient: PlacesClient | null = null;
  let lastSessionGoogleMapsApiKey: string | null = null;

  syncEnvKeys();
  function getPlacesClient(): PlacesClient {
    syncEnvKeys();
    if (hasInjectedPlacesClient) {
      return client;
    }
    if (sessionGoogleMapsApiKey) {
      if (sessionGoogleMapsApiKey !== lastSessionGoogleMapsApiKey || !cachedSessionPlacesClient) {
        lastSessionGoogleMapsApiKey = sessionGoogleMapsApiKey;
        cachedSessionPlacesClient = new PlacesClient({
          apiKey: sessionGoogleMapsApiKey,
          fixturePath: env.PLACES_FIXTURE,
          detailsFixturePath: env.DETAILS_FIXTURE,
          photoFixturePath: env.PHOTO_FIXTURE,
          cacheRoot: path.join(path.dirname(outputDir), 'cache')
        });
      }
      return cachedSessionPlacesClient;
    }
    return client;
  }

  let cachedSessionBrandClient: BrandPlanClient | null = null;
  let lastSessionOpenAiApiKey: string | null = null;
  let lastSessionOpenAiModel: string = '';
  let lastOmpRuntimeKey: 'worker' | 'subprocess' | null = null;

  function getBrandClient(): BrandPlanClient {
    syncEnvKeys();
    if (llmClient) {
      return llmClient;
    }
    const mode = env.SITE_GENERATION_MODE;
    if (mode === 'omp') {
      const runtimeKey = hasOmpWorkerConfig(env) ? 'worker' : 'subprocess';
      const runtimeChanged = runtimeKey !== lastOmpRuntimeKey;
      const missingExpectedClient = runtimeKey === 'worker'
        ? !(cachedSessionBrandClient instanceof OmpWorkerBrandClient)
        : !(cachedSessionBrandClient instanceof OmpBrandClient);
      if (!cachedSessionBrandClient || runtimeChanged || missingExpectedClient) {
        cachedSessionBrandClient = runtimeKey === 'worker'
          ? new OmpWorkerBrandClient({ env })
          : new OmpBrandClient();
        lastOmpRuntimeKey = runtimeKey;
      }
      return cachedSessionBrandClient;
    }
    const isReferenceMode = mode === 'reference' || mode === 'reference-template';
    if (sessionOpenAiApiKey || sessionOpenAiModel) {
      const currentKey = sessionOpenAiApiKey || (isReferenceMode ? null : env.OPENAI_API_KEY);
      if (!currentKey && !env.LLM_FIXTURE) {
        return createLlmClient(env);
      }
      const currentModel = sessionOpenAiModel || env.OPENAI_MODEL || DEFAULT_BRAND_MODEL;
      if (
        currentKey !== lastSessionOpenAiApiKey ||
        currentModel !== lastSessionOpenAiModel ||
        !cachedSessionBrandClient
      ) {
        lastSessionOpenAiApiKey = currentKey || null;
        lastSessionOpenAiModel = currentModel;
        cachedSessionBrandClient = env.LLM_FIXTURE
          ? new FixtureBrandClient({ fixturePath: env.LLM_FIXTURE })
          : new MastraBrandClient({
            apiKey: currentKey || '',
            model: currentModel
          });
      }
      return cachedSessionBrandClient;
    }
    if (!brandClient) {
      brandClient = createLlmClient(env);
    }
    return brandClient;
  }

  function getProviderStatus() {
    const isSessionMode = env.CREDENTIAL_ENTRY_MODE === 'session';

    const googleKey = sessionGoogleMapsApiKey || env.GOOGLE_MAPS_API_KEY || '';
    const googleSource = sessionGoogleMapsApiKey ? 'session' : (env.GOOGLE_MAPS_API_KEY ? 'environment' : 'missing');
    const googleConfigured = googleSource !== 'missing';
    const googleLast4 = googleConfigured ? googleKey.slice(-4) : undefined;

    const openaiKey = sessionOpenAiApiKey || env.OPENAI_API_KEY || '';
    const openaiSource = sessionOpenAiApiKey ? 'session' : (env.OPENAI_API_KEY ? 'environment' : 'missing');
    const openaiConfigured = openaiSource !== 'missing';
    const openaiLast4 = openaiConfigured ? openaiKey.slice(-4) : undefined;
    const openaiModel = sessionOpenAiModel || env.OPENAI_MODEL || DEFAULT_BRAND_MODEL;

    const mode = env.SITE_GENERATION_MODE;
    const isReferenceMode = mode === 'reference' || mode === 'reference-template';
    const isOmpMode = mode === 'omp';
    const ompModel = env.OMP_RPC_MODEL || DEFAULT_OMP_MODEL;
    const ompFallbackModel = env.OMP_RPC_FALLBACK_MODEL || DEFAULT_OMP_FALLBACK_MODEL;
    const ompThinking = env.OMP_RPC_THINKING;
    const ompWorkerConfigured = hasOmpWorkerConfig(env);
    const ompWorkerAuthConfigured = Boolean(env.OMP_WORKER_TOKEN && env.OMP_WORKER_TOKEN.trim());
    const ompRuntime = ompWorkerConfigured ? 'worker' : 'subprocess';
    const ompTransport = ompRuntime === 'worker' ? 'http' : (env.OMP_RPC_TRANSPORT === 'print' ? 'print' : 'rpc');
    const ompDisableTools = env.OMP_RPC_DISABLE_TOOLS === 'true';
    const ompDisableSkills = env.OMP_RPC_DISABLE_SKILLS === 'true';
    const ompSkills = ompDisableSkills ? null : (env.OMP_RPC_SKILLS || DEFAULT_OMP_SKILLS);
    const ompAutoApprove = env.OMP_RPC_AUTO_APPROVE !== 'false';

    return {
      credentialEntry: {
        enabled: isSessionMode,
        mode: isSessionMode ? 'session' : 'disabled'
      },
      generation: {
        mode: mode || 'live',
        provider: isOmpMode ? 'omp' : (isReferenceMode ? 'reference' : 'openai'),
        model: isOmpMode ? ompModel : (isReferenceMode ? 'reference-template' : openaiModel),
        ...(isOmpMode ? { fallbackModel: ompFallbackModel, runtime: ompRuntime, workerConfigured: ompWorkerConfigured, workerAuthConfigured: ompWorkerAuthConfigured, transport: ompTransport, toolsEnabled: !ompDisableTools, skills: ompSkills, autoApprove: ompAutoApprove, ...(ompThinking ? { thinking: ompThinking } : {}) } : {})
      },
      google: {
        configured: googleConfigured,
        source: googleSource,
        ...(googleLast4 !== undefined ? { last4: googleLast4 } : {})
      },
      openai: {
        configured: openaiConfigured,
        source: openaiSource,
        ...(openaiLast4 !== undefined ? { last4: openaiLast4 } : {}),
        model: openaiModel,
        ...((isReferenceMode || isOmpMode) ? { missingIsOkay: true } : {})
      },
      cloudflare: getCloudflarePagesStatus(env)
    };
  }

  const sessions = new Map<string, { createdAt: string; businesses: ProspectPlace[] }>();
  const dataStore = new DataStore(env);
  const jobStore = new SiteGenerationJobStore({
    dataStore,
    maxActiveJobs: getDefaultMaxActiveJobs(env)
  });
  const keepJobStore = new KeepSiteJobStore();
  const activeSiteKeeper = siteKeeper ?? keepGeneratedSite;

  function redactReadinessMessage(message: string): string {
    let sanitized = redactErrorMessage(message);
    for (const value of [env.OMP_WORKER_URL, env.OMP_WORKER_TOKEN]) {
      if (value && value.trim()) {
        sanitized = sanitized.split(value.trim()).join('[redacted]');
      }
    }
    return sanitized.slice(0, 1000);
  }

  async function checkOmpWorkerReadiness(): Promise<{ configured: boolean; ok: boolean | null; message?: string }> {
    if (env.SITE_GENERATION_MODE !== 'omp') {
      return { configured: false, ok: null };
    }
    if (!hasOmpWorkerConfig(env)) {
      return { configured: false, ok: false, message: 'OMP_WORKER_URL is not configured' };
    }

    let endpoint: string;
    try {
      endpoint = new URL('/healthz', env.OMP_WORKER_URL).toString();
    } catch {
      return { configured: true, ok: false, message: 'OMP worker configuration is invalid' };
    }

    const headers: Record<string, string> = {};
    const token = env.OMP_WORKER_TOKEN?.trim();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const controller = new AbortController();
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 5000);

    try {
      const response = await fetch(endpoint, {
        method: 'GET',
        headers,
        signal: controller.signal
      });
      if (response.ok) {
        return { configured: true, ok: true };
      }
      return {
        configured: true,
        ok: false,
        message: `OMP worker health check failed with status ${response.status}`
      };
    } catch (error) {
      if (timedOut) {
        return {
          configured: true,
          ok: false,
          message: 'OMP worker health check timed out after 5000ms'
        };
      }
      const errorMessage = String((error as Error)?.message || error || 'request failed');
      return {
        configured: true,
        ok: false,
        message: `OMP worker health check failed: ${redactReadinessMessage(errorMessage)}`
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function handleReadiness(res: http.ServerResponse): Promise<void> {
    const sqlite = dataStore.checkHealth();
    const outputDirCheck: { path: string; ok: boolean; message?: string } = {
      path: outputDir,
      ok: true
    };
    try {
      await fs.promises.access(outputDir, fs.constants.R_OK | fs.constants.W_OK);
    } catch {
      outputDirCheck.ok = false;
      outputDirCheck.message = 'Output directory is not readable and writable';
    }

    const ompWorker = await checkOmpWorkerReadiness();
    const ompRequired = env.SITE_GENERATION_MODE === 'omp';
    const ready = sqlite.ok && outputDirCheck.ok && (!ompRequired || ompWorker.ok === true);

    sendJson(res, ready ? 200 : 503, {
      status: ready ? 'ready' : 'not_ready',
      checks: {
        sqlite,
        outputDir: outputDirCheck,
        ompWorker
      }
    });
  }

  function rememberSession(searchId: string, session: { createdAt: string; businesses: ProspectPlace[] }): void {
    sessions.set(searchId, session);
    if (sessions.size <= MAX_SESSIONS) return;
    const ordered = [...sessions.entries()]
      .sort((a, b) => new Date(a[1].createdAt).getTime() - new Date(b[1].createdAt).getTime());
    for (const [oldestSearchId] of ordered.slice(0, sessions.size - MAX_SESSIONS)) {
      sessions.delete(oldestSearchId);
    }
  }

  async function getGeneratedPlaceIds(outputDir: string): Promise<Set<string>> {
    const manifestPath = path.join(outputDir, 'manifest.json');
    const genIds = new Set<string>();
    try {
      const content = await fs.promises.readFile(manifestPath, 'utf8');
      const manifest = JSON.parse(content) as { sites?: Array<{ place_id: string; status?: string }> };
      if (manifest.sites) {
        for (const site of manifest.sites) {
          if (site.place_id && site.status === 'generated') {
            genIds.add(site.place_id);
          }
        }
      }
    } catch {
      // Ignore error
    }
    return genIds;
  }

  async function updateGeneratedLeadState(searchId: string, session: { createdAt: string; businesses: ProspectPlace[] }): Promise<void> {
    const generatedPlaceIds = await getGeneratedPlaceIds(outputDir);
    for (const b of session.businesses) {
      calculateLeadScore(b, generatedPlaceIds);
    }

    if (dataStore.isSqliteEnabled) {
      const savedSearch = dataStore.getSearch(searchId);
      if (savedSearch) {
        savedSearch.businesses = session.businesses;
        dataStore.saveSearch(savedSearch);
      }
    } else {
      const historyFile = resolveSearchHistoryPath(searchId);
      if (historyFile && fs.existsSync(historyFile)) {
        try {
          const content = fs.readFileSync(historyFile, 'utf8');
          const savedSearch = JSON.parse(content) as Record<string, unknown>;
          savedSearch.businesses = session.businesses;
          fs.writeFileSync(historyFile, JSON.stringify(savedSearch, null, 2), 'utf8');
        } catch {
          // Ignore history update errors
        }
      }
    }
  }

  function sanitizeSiteGenerationError(error: unknown, stage?: string): string {
    const rawMessage = String((error as Error)?.message || error || 'Failed to generate website');
    const redactedMessage = rawMessage.replace(/sk-[a-zA-Z0-9_-]+/g, '[redacted]');

    const transientPatterns = [
      /cannot connect to api: other side closed/i,
      /socket closed/i,
      /socket reset/i,
      /econnreset/i,
      /etimedout/i,
      /timeout/i,
      /connection closed/i,
      /connection reset/i,
      /network error/i,
      /rate limit/i,
      /rate_limit_exceeded/i,
      /429/i
    ];

    const isTransient = transientPatterns.some(pat => pat.test(redactedMessage));

    let finalMessage = redactedMessage;
    if (isTransient) {
      finalMessage = `Model API connection failed. Please check your network connection, verify that the API endpoints are reachable, and ensure your environment configurations are correct. You can retry generating the site in a few moments. (Detail: ${redactedMessage})`;
    }

    if (stage) {
      let displayStage = stage;
      if (displayStage === 'photo-direction') {
        displayStage = 'photo';
      }
      finalMessage = `[Stage: ${displayStage}] ${finalMessage}`;
    }

    return redactErrorMessage(finalMessage).slice(0, 1000);
  }

  const knownKeepSiteErrors: Record<string, true> = {
    'Invalid site slug': true,
    'Missing required placeId': true,
    'Generated site not found': true,
    'Generated site data not found': true,
    'Generated site bundle is incomplete': true,
    'Generated site ZIP exceeds KEEP_SITE_MAX_ZIP_BYTES': true,
    'Cloudflare R2 storage is not configured': true
  };

  function sanitizeKeepSiteError(error: unknown): string {
    const rawMessage = String((error as Error)?.message || error || 'Failed to keep site');
    if (knownKeepSiteErrors[rawMessage]) {
      return rawMessage;
    }
    return redactErrorMessage(rawMessage).slice(0, 1000);
  }

  function getOrLoadSession(searchId: string): { createdAt: string; businesses: ProspectPlace[] } | null {
    if (sessions.has(searchId)) {
      return sessions.get(searchId)!;
    }
    if (dataStore.isSqliteEnabled) {
      try {
        const search = dataStore.getSearch(searchId);
        if (search) {
          const session = {
            createdAt: search.createdAt,
            businesses: search.businesses as ProspectPlace[]
          };
          rememberSession(searchId, session);
          return session;
        }
      } catch {
        // Ignore
      }
      return null;
    }
    const historyFile = resolveSearchHistoryPath(searchId);
    if (historyFile && fs.existsSync(historyFile)) {
      try {
        const content = fs.readFileSync(historyFile, 'utf8');
        const data = JSON.parse(content) as Record<string, unknown>;
        if (Array.isArray(data.businesses)) {
          const session = {
            createdAt: String(data.createdAt || ''),
            businesses: data.businesses as ProspectPlace[]
          };
          rememberSession(searchId, session);
          return session;
        }
      } catch {
        // Ignore
      }
    }
    return null;
  }
  async function handleApiOnboardingFromProspect(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!validateMutatingRequest(req, res, env)) return;
    let body: Record<string, unknown>;
    try { body = (await readJsonBody(req)) as Record<string, unknown>; }
    catch (error) { sendError(res, errorStatus(error, 400), 'Invalid request'); return; }
    const searchId = typeof body.searchId === 'string' ? body.searchId : '';
    const placeId = typeof body.placeId === 'string' ? body.placeId : '';
    const result = await handoffProspect({ searchId, placeId }, {
      dataStore, placesClient: getPlacesClient(),
      config: { bookingApiUrl: env.BOOKING_API_URL, bookingHandoffToken: env.BOOKING_HANDOFF_TOKEN }
    });
    sendJson(res, result.status, result.body);
  }


  async function handleApiSearch(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!validateMutatingRequest(req, res, env)) {
      return;
    }
    let bodyObj: Record<string, unknown>;
    try {
      bodyObj = (await readJsonBody(req)) as Record<string, unknown>;
    } catch (error) {
      const err = error as Error;
      sendError(res, errorStatus(error, 400), err.message);
      return;
    }

    const area = typeof bodyObj.area === 'string' ? bodyObj.area.trim() : '';
    if (!area) {
      sendError(res, 400, 'Missing required area');
      return;
    }

    const categoriesParam = Array.isArray(bodyObj.categories)
      ? (bodyObj.categories as string[])
      : (bodyObj.categories ? [String(bodyObj.categories)] : undefined);
    const customCategories = typeof bodyObj.customCategories === 'string' ? bodyObj.customCategories : undefined;
    if (customCategories && customCategories.length > MAX_CUSTOM_CATEGORIES_LENGTH) {
      sendError(res, 400, `customCategories must be ${MAX_CUSTOM_CATEGORIES_LENGTH} characters or fewer`);
      return;
    }


    const queries = normalizeAndExpandCategories(categoriesParam, customCategories);
    if (queries.length > MAX_CATEGORY_QUERIES) {
      sendError(res, 400, `Search category expansion is limited to ${MAX_CATEGORY_QUERIES} queries`);
      return;
    }

    const limitVal = bodyObj.limit !== undefined && bodyObj.limit !== null ? Number(bodyObj.limit) : 20;
    const limit = isNaN(limitVal) || limitVal < 1 || limitVal > 60 ? 20 : limitVal;

    // Map searchScope so that explicit 'cheap' remains 'cheap', while
    // 'rich' and UI geographic values ('city_area', 'neighborhood', 'zip_postal', 'near_address')
    // or default (undefined) use the 'rich' Places searchScope.
    const searchScope = bodyObj.searchScope === 'cheap' ? 'cheap' : 'rich';
    const searchMode = typeof bodyObj.searchMode === 'string' ? bodyObj.searchMode : 'presets';
    const radiusMeters = typeof bodyObj.radiusMeters === 'number' ? bodyObj.radiusMeters : undefined;
    const locationBias = bodyObj.locationBias;
    const locationRestriction = bodyObj.locationRestriction;
    let searchId = typeof bodyObj.searchId === 'string' ? bodyObj.searchId : '';
    if (searchId && !/^[a-zA-Z0-9_-]+$/.test(searchId)) {
      sendError(res, 400, 'Invalid searchId format');
      return;
    }

    let savedSearchData: SavedSearch | null = null;
    if (searchId) {
      if (dataStore.isSqliteEnabled) {
        savedSearchData = dataStore.getSearch(searchId);
      } else {
        const historyFile = resolveSearchHistoryPath(searchId);
        if (historyFile && fs.existsSync(historyFile)) {
          try {
            const content = fs.readFileSync(historyFile, 'utf8');
            const data = JSON.parse(content) as Record<string, unknown>;
            if (data && typeof data === 'object') {
              const qp = data.queryPlan as Record<string, unknown> | undefined;
              let sp: SavedSearch['selectedPresets'] = null;
              if (data.selectedPresets && typeof data.selectedPresets === 'object') {
                sp = data.selectedPresets as SavedSearch['selectedPresets'];
              } else if (qp && qp.selectedPresets && typeof qp.selectedPresets === 'object') {
                sp = qp.selectedPresets as SavedSearch['selectedPresets'];
              }
              savedSearchData = {
                searchId: String(data.searchId || ''),
                createdAt: String(data.createdAt || ''),
                area: String(data.area || ''),
                categories: Array.isArray(data.categories) ? (data.categories as string[]) : [],
                customCategories: Array.isArray(data.customCategories) ? (data.customCategories as string[]) : null,
                searchMode: String(data.searchMode || ''),
                searchScope: String(data.searchScope || ''),
                radiusMeters: typeof data.radiusMeters === 'number' ? data.radiusMeters : null,
                limit: typeof data.limit === 'number' ? data.limit : 20,
                businesses: Array.isArray(data.businesses) ? data.businesses : [],
                queryPlan: data.queryPlan,
                diagnostics: data.diagnostics,
                selectedPresets: sp
              };
            }
          } catch {
            // Ignore
          }
        }
      }
    }

    let pageTokenByQuery = bodyObj.pageTokenByQuery && typeof bodyObj.pageTokenByQuery === 'object'
      ? (bodyObj.pageTokenByQuery as Record<string, string>)
      : undefined;

    if (savedSearchData && !pageTokenByQuery) {
      const qp = savedSearchData.queryPlan as Record<string, unknown> | undefined;
      if (qp && qp.nextPageTokens && typeof qp.nextPageTokens === 'object') {
        pageTokenByQuery = qp.nextPageTokens as Record<string, string>;
      }
    }

    const normalizedPageTokenByQuery = pageTokenByQuery
      ? Object.fromEntries(
        Object.entries(pageTokenByQuery).map(([query, token]) => [query.trim().toLowerCase(), token])
      )
      : undefined;

    const selectedPresets = bodyObj.selectedPresets && typeof bodyObj.selectedPresets === 'object'
      ? (bodyObj.selectedPresets as {
          nailSalons?: boolean;
          barbers?: boolean;
          beautyServices?: boolean;
          custom?: boolean;
        })
      : (savedSearchData?.selectedPresets ? (savedSearchData.selectedPresets as {
          nailSalons?: boolean;
          barbers?: boolean;
          beautyServices?: boolean;
          custom?: boolean;
        }) : undefined);

    let createdAt = new Date().toISOString();
    let existingBusinesses: ProspectPlace[] = [];
    if (searchId) {
      const existingSession = getOrLoadSession(searchId);
      if (existingSession) {
        existingBusinesses = existingSession.businesses;
        createdAt = existingSession.createdAt;
      } else {
        searchId = crypto.randomUUID();
      }
    } else {
      searchId = crypto.randomUUID();
    }


    if (!hasInjectedPlacesClient && !hasSearchConfig(env) && !sessionGoogleMapsApiKey) {
      sendError(res, 500, 'GOOGLE_MAPS_API_KEY or PLACES_FIXTURE is required for search.');
      return;
    }

    const startTime = Date.now();
    let roundtrips = 0;
    const cachedQueries: string[] = [];
    const uncachedQueries: string[] = [];

    for (const query of queries) {
      const token = normalizedPageTokenByQuery?.[query] || pageTokenByQuery?.[query] || null;
      const cacheKey = JSON.stringify({
        textQuery: `${query} in ${area}`,
        pageToken: token,
        searchScope,
        locationBias,
        locationRestriction,
        radiusMeters
      });
      if (getPlacesClient().cache.get('search', cacheKey, 86400000)) {
        cachedQueries.push(query);
      } else {
        uncachedQueries.push(query);
        roundtrips++;
      }
    }

    try {
      const outNextPageTokens: Record<string, string | null> = {};
      const generatedPlaceIds = await getGeneratedPlaceIds(outputDir);

      const newBusinesses = await runProspecting({
        area,
        categories: queries,
        limit,
        client: getPlacesClient(),
        searchScope,
        radiusMeters,
        locationBias,
        locationRestriction,
        pageTokenByQuery: normalizedPageTokenByQuery,
        outNextPageTokens,
        generatedPlaceIds
      });

      const combinedMap = new Map<string, ProspectPlace>();
      for (const b of existingBusinesses) {
        combinedMap.set(b.place_id, b);
      }
      for (const b of newBusinesses) {
        const existing = combinedMap.get(b.place_id);
        if (existing && existing.call_tracking) {
          b.call_tracking = existing.call_tracking;
        }
        combinedMap.set(b.place_id, b);
      }
      const businesses = Array.from(combinedMap.values());

      const minRating = typeof bodyObj.minRating === 'number' ? bodyObj.minRating : undefined;
      const requireMissingWebsite = Boolean(bodyObj.requireMissingWebsite);
      const includeClosed = bodyObj.includeClosed !== undefined ? Boolean(bodyObj.includeClosed) : true;

      let filteredBusinesses = businesses;
      if (minRating !== undefined || requireMissingWebsite || !includeClosed) {
        filteredBusinesses = businesses.filter(b => {
          if (minRating !== undefined) {
            const r = typeof b.rating === 'number' ? b.rating : parseFloat(b.rating);
            if (isNaN(r) || r < minRating) return false;
          }
          if (requireMissingWebsite && b.has_website) {
            return false;
          }
          if (!includeClosed) {
            if (b.business_status === 'CLOSED' || b.business_status === 'CLOSED_TEMPORARILY') {
              return false;
            }
          }
          return true;
        });
      }

      if (dataStore.isSqliteEnabled) {
        filteredBusinesses = dataStore.overlayGlobalCallTracking(filteredBusinesses) as ProspectPlace[];
      }

      computeDuplicateAndChainHints(filteredBusinesses);
      for (const b of filteredBusinesses) {
        calculateLeadScore(b, generatedPlaceIds);
      }

      rememberSession(searchId, { createdAt, businesses: filteredBusinesses });

      const canLoadMore = Object.values(outNextPageTokens).some(t => t !== null);

      let center: { latitude: number; longitude: number } | undefined = undefined;
      const validCoords = filteredBusinesses.filter(
        (b) => typeof b.latitude === 'number' && typeof b.longitude === 'number' && !isNaN(b.latitude) && !isNaN(b.longitude)
      );

      if (validCoords.length > 0) {
        const sumLat = validCoords.reduce((sum, b) => sum + (b.latitude as number), 0);
        const sumLng = validCoords.reduce((sum, b) => sum + (b.longitude as number), 0);
        center = {
          latitude: sumLat / validCoords.length,
          longitude: sumLng / validCoords.length
        };
      } else {
        try {
          const geocoded = await getPlacesClient().geocode(area);
          if (geocoded) {
            center = geocoded;
          }
        } catch (error) {
          // Ignore geocoding errors without throwing
        }
      }

      const queryPlan: QueryPlan = {
        queries,
        nextPageTokens: outNextPageTokens,
        canLoadMore,
        searchMode,
        searchScope,
        radiusMeters,
        selectedPresets,
        center
      };

      const ratingValues = filteredBusinesses
        .map((business) => {
          if (typeof business.rating === 'number') return business.rating;
          if (typeof business.rating === 'string' && business.rating.trim()) return Number(business.rating);
          return NaN;
        })
        .filter((rating) => !Number.isNaN(rating));
      const averageRating = ratingValues.length > 0
        ? Number((ratingValues.reduce((sum, rating) => sum + rating, 0) / ratingValues.length).toFixed(2))
        : null;

      const diagnostics: Diagnostics = {
        totalRoundtrips: roundtrips,
        latencyMs: Date.now() - startTime,
        cachedQueries,
        uncachedQueries,
        area,
        categories: queries,
        searchMode,
        searchScope,
        rawResultCount: newBusinesses.length,
        dedupedResultCount: businesses.length,
        returnedResultCount: filteredBusinesses.length,
        missingWebsiteCount: filteredBusinesses.filter((business) => !business.has_website).length,
        averageRating,
        generatedCount: filteredBusinesses.filter((business) => generatedPlaceIds.has(business.place_id)).length
      };
      console.info(`[local-business-prospector] search diagnostics ${JSON.stringify(diagnostics)}`);

      const historyFile = resolveSearchHistoryPath(searchId);
      if (!historyFile) {
        sendError(res, 400, 'Invalid searchId');
        return;
      }
      const savedSearch = {
        searchId,
        createdAt,
        area,
        categories: queries,
        customCategories,
        searchMode,
        searchScope,
        radiusMeters,
        limit,
        businesses: filteredBusinesses,
        queryPlan,
        diagnostics,
        selectedPresets
      };

      if (dataStore.isSqliteEnabled) {
        dataStore.saveSearch(savedSearch as SavedSearch);
      } else {
        const searchesDir = path.dirname(historyFile);
        if (!fs.existsSync(searchesDir)) {
          fs.mkdirSync(searchesDir, { recursive: true });
        }
        fs.writeFileSync(historyFile, JSON.stringify(savedSearch, null, 2), 'utf8');
      }

      sendJson(res, 200, {
        searchId,
        businesses: filteredBusinesses,
        queryPlan,
        historyPath: dataStore.isSqliteEnabled ? dataStore.sqliteDbPath : `out/searches/${searchId}.json`,
        diagnostics
      });
    } catch (error) {
      const err = error as Error;
      sendError(res, 500, err.message);
    }
  }

  async function handleApiEnrich(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!validateMutatingRequest(req, res, env)) {
      return;
    }
    let bodyObj: Record<string, unknown>;
    try {
      bodyObj = (await readJsonBody(req)) as Record<string, unknown>;
    } catch (error) {
      const err = error as Error;
      sendError(res, errorStatus(error, 400), err.message);
      return;
    }

    const searchId = typeof bodyObj.searchId === 'string' ? bodyObj.searchId : '';
    if (!searchId || !/^[a-zA-Z0-9_-]+$/.test(searchId)) {
      sendError(res, 400, 'Invalid searchId format');
      return;
    }
    const placeIds = Array.isArray(bodyObj.placeIds) ? (bodyObj.placeIds as string[]) : [];

    const session = getOrLoadSession(searchId);
    if (!session) {
      sendError(res, 404, 'Search session not found');
      return;
    }
    if (placeIds.length === 0) {
      sendError(res, 400, 'Missing required placeIds');
      return;
    }
    if (placeIds.length > MAX_ENRICH_PLACE_IDS) {
      sendError(res, 400, `placeIds is limited to ${MAX_ENRICH_PLACE_IDS} entries`);
      return;
    }


    const enrichedPlaceIds: string[] = [];

    try {
      const generatedPlaceIds = await getGeneratedPlaceIds(outputDir);

      for (const placeId of placeIds) {
        const business = session.businesses.find(b => b.place_id === placeId);
        if (!business) continue;

        try {
          const details = await getPlacesClient().details({ placeId }) as Record<string, unknown>;
          if (details) {
            const displayName = (details.displayName as { text?: string } | undefined)?.text || (details.displayName as string | undefined) || business.name || '';
            const weekdayDescriptions = (details.regularOpeningHours as { weekdayDescriptions?: string[] } | undefined)?.weekdayDescriptions;
            const weekdayHours = Array.isArray(weekdayDescriptions)
              ? weekdayDescriptions.join('|')
              : business.weekday_hours;
            
            business.name = displayName;
            business.has_website = Boolean(details.websiteUri || business.website);
            business.website = (details.websiteUri as string) || business.website || '';
            business.phone = (details.nationalPhoneNumber as string) || business.phone || '';
            business.international_phone = (details.internationalPhoneNumber as string) || business.international_phone || '';
            business.address = (details.formattedAddress as string) || business.address || '';
            business.rating = details.rating !== undefined ? (details.rating as number) : business.rating;
            business.user_rating_count = details.userRatingCount !== undefined ? (details.userRatingCount as number) : business.user_rating_count;
            business.business_status = (details.businessStatus as string) || business.business_status || '';
            business.primary_type = (details.primaryType as string) || business.primary_type || '';
            
            if (Array.isArray(details.types)) {
              business.types = (details.types as string[]).join(', ');
            }
            business.weekday_hours = weekdayHours;

            const photos = details.photos as unknown[] | undefined;
            const photoCount = Array.isArray(photos) ? photos.length : 0;
            business.photo_count = photoCount;
            business.has_photos = photoCount > 0;
            
            const reviews = details.reviews as unknown[] | undefined;
            business.review_count = Array.isArray(reviews) ? reviews.length : 0;

            business.reservable = details.reservable !== undefined ? Boolean(details.reservable) : business.reservable;
            const { bookingService, websiteType } = analyzeWebsiteAndBooking(business.website);
            business.booking_service = bookingService;
            business.website_type = websiteType;

            business.details_loaded = true;
            enrichedPlaceIds.push(placeId);
          }
        } catch {
          // Skip individual enrichment failures
        }
      }

      computeDuplicateAndChainHints(session.businesses);
      for (const b of session.businesses) {
        calculateLeadScore(b, generatedPlaceIds);
      }

      if (dataStore.isSqliteEnabled) {
        const savedSearch = dataStore.getSearch(searchId);
        if (savedSearch) {
          savedSearch.businesses = session.businesses;
          dataStore.saveSearch(savedSearch);
        }
      } else {
        const historyFile = resolveSearchHistoryPath(searchId);
        if (historyFile && fs.existsSync(historyFile)) {
          try {
            const content = fs.readFileSync(historyFile, 'utf8');
            const savedSearch = JSON.parse(content) as Record<string, unknown>;
            savedSearch.businesses = session.businesses;
            fs.writeFileSync(historyFile, JSON.stringify(savedSearch, null, 2), 'utf8');
          } catch {
            // Ignore history write error
          }
        }
      }

      sendJson(res, 200, {
        businesses: session.businesses,
        enrichedPlaceIds
      });
    } catch (error) {
      const err = error as Error;
      sendError(res, 500, err.message);
    }
  }

  async function handleApiSearches(req: http.IncomingMessage, res: http.ServerResponse) {
    if (dataStore.isSqliteEnabled) {
      try {
        const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
        const limit = boundedInteger(requestUrl.searchParams.get('limit'), DEFAULT_SEARCH_HISTORY_LIMIT, 1, MAX_SEARCH_HISTORY_LIMIT);
        const offset = boundedInteger(requestUrl.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
        
        const list = dataStore.listSearches(limit, offset);
        sendJson(res, 200, list);
      } catch (error) {
        const err = error as Error;
        sendError(res, 500, err.message);
      }
      return;
    }
    const searchesDir = path.resolve('out/searches');
    if (!fs.existsSync(searchesDir)) {
      sendJson(res, 200, []);
      return;
    }
    try {
      const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const limit = boundedInteger(requestUrl.searchParams.get('limit'), DEFAULT_SEARCH_HISTORY_LIMIT, 1, MAX_SEARCH_HISTORY_LIMIT);
      const offset = boundedInteger(requestUrl.searchParams.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
      const files = fs.readdirSync(searchesDir)
        .filter(f => f.endsWith('.json'))
        .map(file => {
          const filePath = path.join(searchesDir, file);
          try {
            return { file, mtimeMs: fs.statSync(filePath).mtimeMs };
          } catch {
            return { file, mtimeMs: 0 };
          }
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(offset, offset + limit);
      const list: unknown[] = [];
      for (const { file } of files) {
        try {
          const content = fs.readFileSync(path.join(searchesDir, file), 'utf8');
          const data = JSON.parse(content) as Record<string, unknown>;
          if (data && typeof data === 'object') {
            const qp = data.queryPlan as Record<string, unknown> | undefined;
            if (!data.selectedPresets && qp && qp.selectedPresets) {
              data.selectedPresets = qp.selectedPresets;
            }
          }
          list.push(data);
        } catch {
          // Skip invalid JSON
        }
      }
      sendJson(res, 200, list);
    } catch (error) {
      const err = error as Error;
      sendError(res, 500, err.message);
    }
  }

  async function handleApiSearchSingle(searchId: string, res: http.ServerResponse) {
    if (!/^[a-zA-Z0-9_-]+$/.test(searchId)) {
      sendError(res, 400, 'Invalid searchId');
      return;
    }
    if (dataStore.isSqliteEnabled) {
      try {
        const search = dataStore.getSearch(searchId);
        if (!search) {
          sendError(res, 404, 'Search history not found');
          return;
        }
        if (!sessions.has(searchId)) {
          rememberSession(searchId, {
            createdAt: search.createdAt,
            businesses: search.businesses as ProspectPlace[]
          });
        }
        sendJson(res, 200, search);
      } catch (error) {
        const err = error as Error;
        sendError(res, 500, err.message);
      }
      return;
    }
    const historyFile = resolveSearchHistoryPath(searchId);
    if (!historyFile || !fs.existsSync(historyFile)) {
      sendError(res, 404, 'Search history not found');
      return;
    }
    try {
      const content = fs.readFileSync(historyFile, 'utf8');
      const data = JSON.parse(content) as Record<string, unknown>;
      if (data && typeof data === 'object') {
        const qp = data.queryPlan as Record<string, unknown> | undefined;
        if (!data.selectedPresets && qp && qp.selectedPresets) {
          data.selectedPresets = qp.selectedPresets;
        }
      }
      if (!sessions.has(searchId) && Array.isArray(data.businesses)) {
        rememberSession(searchId, {
          createdAt: String(data.createdAt || ''),
          businesses: data.businesses as ProspectPlace[]
        });
      }
      sendJson(res, 200, data);
    } catch (error) {
      const err = error as Error;
      sendError(res, 500, err.message);
    }
  }

  async function handleApiCallTracking(searchId: string, req: http.IncomingMessage, res: http.ServerResponse) {
    if (!validateMutatingRequest(req, res, env)) {
      return;
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(searchId)) {
      sendError(res, 400, 'Invalid searchId format');
      return;
    }

    const session = getOrLoadSession(searchId);
    if (!session) {
      sendError(res, 404, 'Search session not found');
      return;
    }

    let bodyObj: unknown;
    try {
      bodyObj = await readJsonBody(req);
    } catch (error) {
      const err = error as Error;
      sendError(res, errorStatus(error, 400), err.message);
      return;
    }

    if (!bodyObj || typeof bodyObj !== 'object') {
      sendError(res, 400, 'Invalid request body');
      return;
    }

    const bodyRecord = bodyObj as Record<string, unknown>;
    const placeId = typeof bodyRecord.placeId === 'string' ? bodyRecord.placeId.trim() : '';
    if (!placeId) {
      sendError(res, 400, 'Missing or invalid placeId');
      return;
    }

    const callTrackingData = bodyRecord.callTracking;
    if (!callTrackingData || typeof callTrackingData !== 'object') {
      sendError(res, 400, 'Missing or invalid callTracking object');
      return;
    }

    const ctRecord = callTrackingData as Record<string, unknown>;
    const rawStatus = ctRecord.status;
    if (
      rawStatus !== 'not_called' &&
      rawStatus !== 'queued' &&
      rawStatus !== 'called' &&
      rawStatus !== 'follow_up' &&
      rawStatus !== 'interested' &&
      rawStatus !== 'not_interested' &&
      rawStatus !== 'do_not_call'
    ) {
      sendError(res, 400, 'Invalid status value');
      return;
    }
    const status: 'not_called' | 'queued' | 'called' | 'follow_up' | 'interested' | 'not_interested' | 'do_not_call' = rawStatus;

    const business = session.businesses.find(b => b.place_id === placeId);
    if (!business) {
      sendError(res, 404, `Business not found: ${placeId}`);
      return;
    }

    const currentCt: Partial<CallTracking> = business.call_tracking || {};

    let priority: 'low' | 'medium' | 'high' | null | undefined = undefined;
    if ('priority' in ctRecord) {
      if (ctRecord.priority === null || ctRecord.priority === '') {
        priority = null;
      } else {
        const p = ctRecord.priority;
        if (p !== 'low' && p !== 'medium' && p !== 'high') {
          sendError(res, 400, 'Invalid priority value');
          return;
        }
        priority = p;
      }
    } else {
      priority = (currentCt.priority !== undefined && currentCt.priority !== null) ? currentCt.priority : null;
    }

    let assignedTo: string | null | undefined = undefined;
    if ('assignedTo' in ctRecord) {
      if (ctRecord.assignedTo === null) {
        assignedTo = null;
      } else if (typeof ctRecord.assignedTo === 'string') {
        assignedTo = ctRecord.assignedTo;
        if (assignedTo.length > MAX_CALL_ASSIGNED_TO_LENGTH) {
          sendError(res, 400, `assignedTo must be ${MAX_CALL_ASSIGNED_TO_LENGTH} characters or fewer`);
          return;
        }
      } else {
        sendError(res, 400, 'Invalid assignedTo type');
        return;
      }
    } else {
      assignedTo = (currentCt.assignedTo !== undefined && currentCt.assignedTo !== null) ? currentCt.assignedTo : null;
    }

    let notes: string | null | undefined = undefined;
    if ('notes' in ctRecord) {
      if (ctRecord.notes === null) {
        notes = null;
      } else if (typeof ctRecord.notes === 'string') {
        notes = ctRecord.notes;
        if (notes.length > MAX_CALL_NOTES_LENGTH) {
          sendError(res, 400, `notes must be ${MAX_CALL_NOTES_LENGTH} characters or fewer`);
          return;
        }
      } else {
        sendError(res, 400, 'Invalid notes type');
        return;
      }
    } else {
      notes = (currentCt.notes !== undefined && currentCt.notes !== null) ? currentCt.notes : null;
    }

    const updatedAt = new Date().toISOString();

    if (dataStore.isSqliteEnabled) {
      const updatedCt = dataStore.updateCallTracking(searchId, placeId, {
        status,
        priority,
        assignedTo,
        notes
      });
      if (!updatedCt) {
        sendError(res, 500, 'Failed to update call tracking in database');
        return;
      }
      business.call_tracking = updatedCt;
      for (const activeSession of sessions.values()) {
        for (const activeBusiness of activeSession.businesses) {
          if (activeBusiness.place_id === placeId) {
            activeBusiness.call_tracking = updatedCt;
          }
        }
      }
    } else {
      const callTracking = {
        status,
        priority,
        assignedTo,
        notes,
        updatedAt
      };
      business.call_tracking = callTracking;

      const historyFile = resolveSearchHistoryPath(searchId);
      if (historyFile && fs.existsSync(historyFile)) {
        try {
          const content = fs.readFileSync(historyFile, 'utf8');
          const savedSearch = JSON.parse(content) as Record<string, unknown>;
          savedSearch.businesses = session.businesses;
          fs.writeFileSync(historyFile, JSON.stringify(savedSearch, null, 2), 'utf8');
        } catch (error) {
          const err = error as Error;
          sendError(res, 500, `Failed to persist search: ${err.message}`);
          return;
        }
      }
    }

    sendJson(res, 200, {
      business,
      callTracking: business.call_tracking
    });
  }

  async function handleApiSearchDiagnostics(searchId: string, res: http.ServerResponse) {
    if (!/^[a-zA-Z0-9_-]+$/.test(searchId)) {
      sendError(res, 400, 'Invalid searchId');
      return;
    }
    if (dataStore.isSqliteEnabled) {
      try {
        const search = dataStore.getSearch(searchId);
        if (!search) {
          sendError(res, 404, 'Search history not found');
          return;
        }
        const diagnostics = search.diagnostics || {
          totalRoundtrips: 0,
          latencyMs: 0,
          cachedQueries: [],
          uncachedQueries: []
        };
        sendJson(res, 200, diagnostics);
      } catch (error) {
        const err = error as Error;
        sendError(res, 500, err.message);
      }
      return;
    }
    const historyFile = resolveSearchHistoryPath(searchId);
    if (!historyFile || !fs.existsSync(historyFile)) {
      sendError(res, 404, 'Search history not found');
      return;
    }
    try {
      const content = fs.readFileSync(historyFile, 'utf8');
      const data = JSON.parse(content) as Record<string, unknown>;
      const diagnostics = data.diagnostics || {
        totalRoundtrips: 0,
        latencyMs: 0,
        cachedQueries: [],
        uncachedQueries: []
      };
      sendJson(res, 200, diagnostics);
    } catch (error) {
      const err = error as Error;
      sendError(res, 500, err.message);
    }
  }

  async function handleApiSiteGeneration(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!validateMutatingRequest(req, res, env)) {
      return;
    }
    let bodyObj: Record<string, unknown>;
    try {
      bodyObj = (await readJsonBody(req)) as Record<string, unknown>;
    } catch (error) {
      const err = error as Error;
      sendError(res, errorStatus(error, 400), err.message);
      return;
    }
    let bookingEmbed: BookingEmbedConfig | undefined;
    if (Object.prototype.hasOwnProperty.call(bodyObj, 'bookingEmbed')) {
      bookingEmbed = validateBookingEmbedConfig(bodyObj.bookingEmbed, env.BOOKING_EMBED_ORIGIN, env.BOOKING_API_ORIGIN);
      if (!bookingEmbed) {
        sendError(res, 400, 'bookingEmbed must use an allowed HTTPS script/API origin, bk_pub_ tenant key, and inline, modal, or page mode');
        return;
      }
    }

    const searchId = typeof bodyObj.searchId === 'string' ? bodyObj.searchId : '';
    if (!searchId || !/^[a-zA-Z0-9_-]+$/.test(searchId)) {
      sendError(res, 400, 'Invalid searchId format');
      return;
    }
    const placeId = typeof bodyObj.placeId === 'string' ? bodyObj.placeId.trim() : '';
    const session = getOrLoadSession(searchId);
    if (!session) {
      sendError(res, 404, 'Search session not found');
      return;
    }
    if (!placeId) {
      sendError(res, 400, 'Missing required placeId');
      return;
    }

    const business = session.businesses.find(b => b.place_id === placeId);
    if (!business) {
      sendError(res, 404, `Business not found: ${placeId}`);
      return;
    }
    if (business.call_tracking && business.call_tracking.status === 'do_not_call') {
      sendError(res, 400, 'Cannot generate site for business marked as Do Not Call');
      return;
    }
    if (!hasInjectedPlacesClient && !hasDetailsConfig(env) && !sessionGoogleMapsApiKey) {
      sendError(res, 400, 'Google Places API credentials or details/photo fixtures are required for site generation. In session credential mode, re-enter the Google Maps API key in Provider Setup after restarting the server.');
      return;
    }
    if (!llmClient && !hasLlmConfig(env) && !sessionOpenAiApiKey) {
      sendError(res, 400, 'LLM fixture or OpenAI API credentials are required for live site generation.');
      return;
    }

    const manifestPath = path.join(outputDir, 'manifest.json');
    let existingSite: ManifestSiteEntry | undefined = undefined;
    try {
      const content = await fs.promises.readFile(manifestPath, 'utf8');
      const manifest = JSON.parse(content) as { sites?: ManifestSiteEntry[] };
      if (manifest && Array.isArray(manifest.sites)) {
        existingSite = manifest.sites.find(s => s.place_id === placeId);
      }
    } catch {
      // Ignore
    }
    const hasImprovementPrompt = Object.prototype.hasOwnProperty.call(bodyObj, 'improvementPrompt');
    const improvementPrompt = typeof bodyObj.improvementPrompt === 'string' ? bodyObj.improvementPrompt.trim() : '';
    if (hasImprovementPrompt && typeof bodyObj.improvementPrompt !== 'string') {
      sendError(res, 400, 'improvementPrompt must be a string');
      return;
    }
    if (hasImprovementPrompt && (!improvementPrompt || improvementPrompt.length > 4000)) {
      sendError(res, 400, 'improvementPrompt must be between 1 and 4000 characters');
      return;
    }
    if (hasImprovementPrompt && bodyObj.force !== true) {
      sendError(res, 400, 'improvementPrompt requires force=true');
      return;
    }
    if (hasImprovementPrompt && !existingSite) {
      sendError(res, 404, 'Cannot revise a site that has not been generated');
      return;
    }

    if (existingSite && bodyObj.force !== true) {
      sendJson(res, 409, {
        error: 'Conflict',
        message: 'A site has already been generated for this business',
        site: existingSite,
        url: `/sites/${existingSite.slug}/index.html`,
        needsConfirmation: true
      });
      return;
    }
    const runGeneration = async (onProgress?: SiteGenerationProgressCallback) => {
      const manifest = await generateBusinessSites({
        businesses: session.businesses,
        placesClient: getPlacesClient(),
        llmClient: getBrandClient(),
        outputDir,
        businessId: placeId,
        styleReferenceGuide: env.SITE_STYLE_REFERENCE_GUIDE || '',
        onProgress,
        googleMapsBrowserApiKey: env.GOOGLE_MAPS_BROWSER_API_KEY,
        revisionRequest: hasImprovementPrompt ? improvementPrompt : undefined,
        googleMapsMapId: env.GOOGLE_MAPS_MAP_ID,
        bookingEmbed
      });
      const site = manifest.sites.find(item => item.place_id === placeId);
      if (!site) {
        throw new Error(`Generation failed: generated site missing from manifest for ${placeId}`);
      }
      await updateGeneratedLeadState(searchId, session);
      return { site, url: `/sites/${site.slug}/index.html` };
    };

    let job: ReturnType<SiteGenerationJobStore['create']>;
    try {
      job = jobStore.create({ searchId, placeId });
    } catch (error) {
      const err = error as Error;
      sendError(res, 429, err.message);
      return;
    }
    queueMicrotask(() => {
      void (async () => {
        jobStore.update(job.jobId, {
          state: 'running',
          stage: 'details',
          message: 'Fetching Google details'
        });
        try {
          const result = await runGeneration(event => {
            jobStore.update(job.jobId, {
              state: 'running',
              stage: event.stage,
              message: event.message
            });
          });
          jobStore.update(job.jobId, {
            state: 'succeeded',
            stage: 'done',
            message: 'Generated static site',
            result
          });
        } catch (error) {
          const currentJob = jobStore.get(job.jobId);
          const lastStage = currentJob?.lastStage || currentJob?.stage || 'details';
          const sanitizedErr = sanitizeSiteGenerationError(error, lastStage);
          jobStore.update(job.jobId, {
            state: 'failed',
            stage: 'failed',
            message: 'Site generation failed',
            error: sanitizedErr
          });
          console.error(`Site generation job failed: jobId=${job.jobId}, placeId=${placeId}, stage=${lastStage}, error=${sanitizedErr}`);
        }
      })();
    });

    sendJson(res, 202, {
      jobId: job.jobId,
      status: 'queued',
      statusUrl: `/api/site-jobs/${job.jobId}`
    });
  }

  async function handleApiSiteJob(jobId: string, res: http.ServerResponse) {
    const job = jobStore.get(jobId);
    if (!job) {
      sendError(res, 404, 'Site generation job not found');
      return;
    }
    sendJson(res, 200, job);
  }

  async function handleApiKeepSite(slug: string, req: http.IncomingMessage, res: http.ServerResponse) {
    if (!validateMutatingRequest(req, res, env)) {
      return;
    }

    let bodyObj: unknown;
    try {
      bodyObj = await readJsonBody(req);
    } catch (error) {
      const err = error as Error;
      sendError(res, errorStatus(error, 400), err.message);
      return;
    }

    const bodyRecord = bodyObj && typeof bodyObj === 'object' ? bodyObj as Record<string, unknown> : {};
    const placeId = typeof bodyRecord.placeId === 'string' ? bodyRecord.placeId.trim() : '';
    if (!placeId) {
      sendError(res, 400, 'Missing required placeId');
      return;
    }

    try {
      getKeepSiteConfig(env);
    } catch {
      sendError(res, 400, 'Cloudflare R2 storage is not configured');
      return;
    }

    const manifestPath = path.join(outputDir, 'manifest.json');
    try {
      const manifest = await readSiteManifest(manifestPath, outputDir);
      const site = manifest.sites.find(item => item.slug === slug && item.place_id === placeId);
      const latestKeep = site?.latest_kept_version;
      if (site && latestKeep) {
        let sourceGeneratedAt = site.generated_at;
        const siteDir = path.resolve(outputDir, slug);
        const resolvedOutputDir = path.resolve(outputDir);
        const rel = path.relative(resolvedOutputDir, siteDir);
        const safeSiteDir = siteDir === resolvedOutputDir || (rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel));
        if (!sourceGeneratedAt && safeSiteDir) {
          try {
            const siteData = JSON.parse(await fs.promises.readFile(path.join(siteDir, 'site-data.json'), 'utf8')) as Record<string, unknown>;
            if (typeof siteData.generated_at === 'string') {
              sourceGeneratedAt = siteData.generated_at;
            }
          } catch {
            // Let the queued keeper surface the data-file validation error if needed.
          }
        }
        sourceGeneratedAt = sourceGeneratedAt || manifest.generated_at || new Date(0).toISOString();
        if (latestKeep.source_generated_at === sourceGeneratedAt) {
          sendJson(res, 200, {
            site,
            url: `/sites/${slug}/index.html`,
            keep: latestKeep,
            alreadyKept: true
          });
          return;
        }
      }
    } catch {
      // Let the queued keeper surface manifest/site validation errors.
    }

    const job = keepJobStore.create({ slug, placeId });
    queueMicrotask(() => {
      void (async () => {
        try {
          const result = await activeSiteKeeper({
            outputDir,
            slug,
            placeId,
            env,
            onProgress: event => {
              keepJobStore.update(job.jobId, {
                state: 'running',
                stage: event.stage,
                message: event.message
              });
            }
          });
          keepJobStore.update(job.jobId, {
            state: 'succeeded',
            stage: 'done',
            message: 'Kept site uploaded',
            result
          });
        } catch (error) {
          const sanitizedErr = sanitizeKeepSiteError(error);
          keepJobStore.update(job.jobId, {
            state: 'failed',
            stage: 'failed',
            message: 'Keep site failed',
            error: sanitizedErr
          });
          console.error(`Keep site job failed: jobId=${job.jobId}, placeId=${placeId}, slug=${slug}, error=${sanitizedErr}`);
        }
      })();
    });

    sendJson(res, 202, {
      jobId: job.jobId,
      status: 'queued',
      statusUrl: `/api/site-keep-jobs/${job.jobId}`
    });
  }

  async function handleApiKeepSiteJob(jobId: string, res: http.ServerResponse) {
    const job = keepJobStore.get(jobId);
    if (!job) {
      sendError(res, 404, 'Keep-site job not found');
      return;
    }
    sendJson(res, 200, job);
  }

  async function handleApiSitePublish(slug: string, req: http.IncomingMessage, res: http.ServerResponse) {
    if (!validateMutatingRequest(req, res, env)) return;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) { sendError(res, 400, 'Invalid site slug'); return; }
    let body: Record<string, unknown>;
    try { body = (await readJsonBody(req)) as Record<string, unknown>; } catch (error) { sendError(res, errorStatus(error, 400), (error as Error).message); return; }
    const placeId = typeof body.placeId === 'string' ? body.placeId.trim() : '';
    if (!placeId) { sendError(res, 400, 'Missing required placeId'); return; }
    try {
      const manifestPath = path.join(outputDir, 'manifest.json');
      const manifest = await readSiteManifest(manifestPath, outputDir);
      const site = manifest.sites.find(item => item.slug === slug);
      if (!site || site.place_id !== placeId) { sendError(res, 404, 'Site not found'); return; }
      const current = site as ManifestSiteEntry & { publish_status?: string; latest_published_deployment?: PublishedDeployment; published_deployments?: PublishedDeployment[] };
      const sourceGeneratedAt = site.generated_at || manifest.generated_at || new Date(0).toISOString();
      if (current.latest_published_deployment?.source_generated_at === sourceGeneratedAt) {
        sendJson(res, 200, current.latest_published_deployment); return;
      }
      const flightKey = `${slug}\u0000${placeId}\u0000${sourceGeneratedAt}`;
      let flight = publishFlights.get(flightKey);
      if (!flight) {
        flight = (async () => {
          const deployment = await sitePublisher(outputDir, slug, sourceGeneratedAt, { config: { accountId: env.CLOUDFLARE_ACCOUNT_ID || env.CLOUDFLARE_R2_ACCOUNT_ID, apiToken: env.CLOUDFLARE_API_TOKEN, projectName: env.CLOUDFLARE_PAGES_PROJECT_NAME } }) as PublishedDeployment;
          current.publish_status = 'published'; current.latest_published_deployment = deployment;
          current.published_deployments = [...(current.published_deployments || []), deployment];
          await fs.promises.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
          return deployment;
        })();
        publishFlights.set(flightKey, flight);
        void flight.then(
          () => { if (publishFlights.get(flightKey) === flight) publishFlights.delete(flightKey); },
          () => { if (publishFlights.get(flightKey) === flight) publishFlights.delete(flightKey); }
        );
      }
      const deployment = await flight;
      sendJson(res, 200, deployment);
    } catch (error) { sendError(res, errorStatus(error, 500), (error as Error).message); }
  }


  async function handleApiSites(req: http.IncomingMessage, res: http.ServerResponse) {
    const manifestPath = path.join(outputDir, 'manifest.json');
    try {
      const content = await fs.promises.readFile(manifestPath, 'utf8');
      sendJson(res, 200, JSON.parse(content));
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'ENOENT') {
        sendJson(res, 200, { generated_at: null, output_dir: outputDir, sites: [] });
        return;
      }
      sendError(res, 500, err.message);
    }
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = requestUrl.pathname;

      applySecurityHeaders(res, pathname);

      const authResult = verifyRequestAuth(req, env);
      if (!authResult.authenticated) {
        if (pathname.startsWith('/api/')) {
          sendError(res, authResult.statusCode || 401, authResult.errorMessage || 'Unauthorized');
        } else {
          sendPlain(res, authResult.statusCode || 401, authResult.errorMessage || 'Unauthorized');
        }
        return;
      }

      if (req.method === 'GET' && (pathname === '/health' || pathname === '/api/health')) {
        sendJson(res, 200, { status: 'healthy' });
        return;
      }
      if (req.method === 'GET' && (pathname === '/ready' || pathname === '/api/ready')) {
        await handleReadiness(res);
        return;
      }

      if (req.method === 'GET' && pathname === '/') {
        await serveFile(res, resolvePublicFile(publicDir, 'index.html'), 'text/html; charset=utf-8');
        return;
      }
      if (req.method === 'GET' && !pathname.startsWith('/api/') && !pathname.startsWith('/sites/')) {
        const filePath = resolvePublicFilePath(publicDir, pathname);
        if (!filePath) {
          sendPlain(res, 403, 'Forbidden');
          return;
        }
        await serveFile(res, filePath);
        return;
      }
      if (req.method === 'GET' && pathname.startsWith('/sites/')) {
        const filePath = resolveSitePath(outputDir, pathname);
        if (!filePath) {
          sendPlain(res, 403, 'Forbidden');
          return;
        }
        const isHtml = pathname.endsWith('.html');
        const normalizeOpts = isHtml ? {
          mapsBrowserKey: env.GOOGLE_MAPS_BROWSER_API_KEY || process.env.GOOGLE_MAPS_BROWSER_API_KEY || '',
          mapsMapId: env.GOOGLE_MAPS_MAP_ID || process.env.GOOGLE_MAPS_MAP_ID || ''
        } : undefined;
        await serveFile(res, filePath, null, normalizeOpts);
        return;
      }
      if (req.method === 'GET' && pathname === '/api/settings/providers') {
        sendJson(res, 200, getProviderStatus());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/settings/providers') {
        if (!validateMutatingRequest(req, res, env)) {
          return;
        }
        if (env.CREDENTIAL_ENTRY_MODE !== 'session') {
          sendError(res, 400, 'Credential entry is disabled');
          return;
        }
        let bodyObj: unknown;
        try {
          bodyObj = await readJsonBody(req);
        } catch (error) {
          sendError(res, errorStatus(error, 400), (error as Error).message);
          return;
        }

        let googleKey: string | undefined;
        let openaiKey: string | undefined;
        let openaiModelVal: string | undefined;

        if (bodyObj && typeof bodyObj === 'object') {
          const bodyRecord = bodyObj as Record<string, unknown>;
          if (typeof bodyRecord.googleMapsApiKey === 'string') {
            googleKey = bodyRecord.googleMapsApiKey;
          }
          if (typeof bodyRecord.openAiApiKey === 'string') {
            openaiKey = bodyRecord.openAiApiKey;
          }
          if (typeof bodyRecord.openAiModel === 'string') {
            openaiModelVal = bodyRecord.openAiModel;
          }
          if (bodyRecord.google && typeof bodyRecord.google === 'object') {
            const googleObj = bodyRecord.google as Record<string, unknown>;
            if (typeof googleObj.apiKey === 'string') {
              googleKey = googleObj.apiKey;
            }
          }
          if (bodyRecord.openai && typeof bodyRecord.openai === 'object') {
            const openaiObj = bodyRecord.openai as Record<string, unknown>;
            if (typeof openaiObj.apiKey === 'string') {
              openaiKey = openaiObj.apiKey;
            }
            if (typeof openaiObj.model === 'string') {
              openaiModelVal = openaiObj.model;
            }
          }
        }

        if (googleKey !== undefined && googleKey !== sessionGoogleMapsApiKey) {
          sessionGoogleMapsApiKey = googleKey;
          cachedSessionPlacesClient = null;
          lastSessionGoogleMapsApiKey = null;
        }
        if (
          (openaiKey !== undefined && openaiKey !== sessionOpenAiApiKey) ||
          (openaiModelVal !== undefined && openaiModelVal !== sessionOpenAiModel)
        ) {
          sessionOpenAiApiKey = openaiKey !== undefined ? openaiKey : sessionOpenAiApiKey;
          sessionOpenAiModel = openaiModelVal !== undefined ? openaiModelVal : sessionOpenAiModel;
          cachedSessionBrandClient = null;
          lastSessionOpenAiApiKey = null;
          lastSessionOpenAiModel = '';
        }
        syncEnvKeys();

        sendJson(res, 200, getProviderStatus());
        return;
      }

      const providersDeleteMatch = pathname.match(/^\/api\/settings\/providers\/([^/]+)$/);
      if (req.method === 'DELETE' && providersDeleteMatch) {
        if (!validateMutatingRequest(req, res, env)) {
          return;
        }
        if (env.CREDENTIAL_ENTRY_MODE !== 'session') {
          sendError(res, 400, 'Credential entry is disabled');
          return;
        }
        const provider = providersDeleteMatch[1];
        if (provider === 'google') {
          sessionGoogleMapsApiKey = null;
          cachedSessionPlacesClient = null;
          lastSessionGoogleMapsApiKey = null;
        } else if (provider === 'openai') {
          sessionOpenAiApiKey = null;
          sessionOpenAiModel = '';
          cachedSessionBrandClient = null;
          lastSessionOpenAiApiKey = null;
          lastSessionOpenAiModel = '';
        } else if (provider === 'session') {
          sessionGoogleMapsApiKey = null;
          cachedSessionPlacesClient = null;
          lastSessionGoogleMapsApiKey = null;
          sessionOpenAiApiKey = null;
          sessionOpenAiModel = '';
          cachedSessionBrandClient = null;
          lastSessionOpenAiApiKey = null;
          lastSessionOpenAiModel = '';
        } else {
          sendError(res, 400, 'Invalid provider');
          return;
        }
        syncEnvKeys();
        sendJson(res, 200, { success: true });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/onboarding/from-prospect') {
        await handleApiOnboardingFromProspect(req, res);
        return;
      }
      if (req.method === 'POST' && pathname === '/api/search') {
        await handleApiSearch(req, res);
        return;
      }
      if (req.method === 'POST' && pathname === '/api/enrich') {
        await handleApiEnrich(req, res);
        return;
      }
      const keepSiteMatch = pathname.match(/^\/api\/sites\/([^/]+)\/keep$/);
      if (req.method === 'POST' && keepSiteMatch) {
        await handleApiKeepSite(keepSiteMatch[1], req, res);
        return;
      }
      const publishSiteMatch = pathname.match(/^\/api\/sites\/([^/]+)\/publish$/);
      if (req.method === 'POST' && publishSiteMatch) {
        await handleApiSitePublish(publishSiteMatch[1], req, res);
        return;
      }
      if (req.method === 'POST' && pathname === '/api/sites') {
        await handleApiSiteGeneration(req, res);
        return;
      }
      if (req.method === 'GET' && pathname === '/api/sites') {
        await handleApiSites(req, res);
        return;
      }
      const siteJobMatch = pathname.match(/^\/api\/site-jobs\/([^/]+)$/);
      if (req.method === 'GET' && siteJobMatch) {
        await handleApiSiteJob(siteJobMatch[1], res);
        return;
      }
      const keepSiteJobMatch = pathname.match(/^\/api\/site-keep-jobs\/([^/]+)$/);
      if (req.method === 'GET' && keepSiteJobMatch) {
        await handleApiKeepSiteJob(keepSiteJobMatch[1], res);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/searches') {
        await handleApiSearches(req, res);
        return;
      }

      const diagnosticsMatch = pathname.match(/^\/api\/searches\/([^/]+)\/diagnostics$/);
      if (req.method === 'GET' && diagnosticsMatch) {
        const sId = diagnosticsMatch[1];
        await handleApiSearchDiagnostics(sId, res);
        return;
      }

      const callTrackingMatch = pathname.match(/^\/api\/searches\/([^/]+)\/call-tracking$/);
      if (req.method === 'PATCH' && callTrackingMatch) {
        const sId = callTrackingMatch[1];
        await handleApiCallTracking(sId, req, res);
        return;
      }

      const singleSearchMatch = pathname.match(/^\/api\/searches\/([^/]+)$/);
      if (req.method === 'GET' && singleSearchMatch) {
        const sId = singleSearchMatch[1];
        await handleApiSearchSingle(sId, res);
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendError(res, 404, 'Not found');
      } else {
        sendPlain(res, 404, 'Not found');
      }
    })().catch(error => {
      const err = error as Error;
      if (!res.headersSent) {
        if ((req.url || '').startsWith('/api/')) {
          sendError(res, 500, err.message);
        } else {
          sendPlain(res, 500, err.message);
        }
      } else {
        res.destroy(err);
      }
    });
  });

  const originalClose = server.close.bind(server);
  server.close = (callback?: (err?: Error) => void) => {
    dataStore.close();
    if (originalOpenaiApiKey !== undefined) {
      process.env.OPENAI_API_KEY = originalOpenaiApiKey;
    } else {
      delete process.env.OPENAI_API_KEY;
    }
    if (originalGoogleMapsApiKey !== undefined) {
      process.env.GOOGLE_MAPS_API_KEY = originalGoogleMapsApiKey;
    } else {
      delete process.env.GOOGLE_MAPS_API_KEY;
    }
    if (originalGoogleApiKey !== undefined) {
      process.env.GOOGLE_API_KEY = originalGoogleApiKey;
    } else {
      delete process.env.GOOGLE_API_KEY;
    }
    if (originalGeminiApiKey !== undefined) {
      process.env.GEMINI_API_KEY = originalGeminiApiKey;
    } else {
      delete process.env.GEMINI_API_KEY;
    }
    return originalClose(callback);
  };

  return server;
}

export interface StartWebServerResult {
  server: http.Server;
  host: string;
  port: number;
}

export async function startWebServer({
  env = process.env,
  port = Number(env.PORT || 8787),
  host = env.HOST || '127.0.0.1'
}: { env?: NodeJS.ProcessEnv; port?: number; host?: string } = {}): Promise<StartWebServerResult> {
  validateHostStartup(host, env);
  const server = createWebServer({ env });
  const { promise, resolve, reject } = Promise.withResolvers<void>();

  const onError = (error: Error) => {
    server.off('listening', onListening);
    reject(error);
  };
  const onListening = () => {
    server.off('error', onError);
    resolve();
  };

  server.once('error', onError);
  server.once('listening', onListening);
  server.listen(port, host);

  await promise;

  const address = server.address();
  return {
    server,
    host,
    port: typeof address === 'object' && address ? address.port : port
  };
}
