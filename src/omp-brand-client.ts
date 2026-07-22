import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BrandPlanClient, GenerateBrandPlanArgs } from './brand-client.js';
import type { BrandInput, BrandInputBusiness, BrandPlan } from './llm-client.js';
import { buildBrandInput } from './llm-client.js';
import { OMP_WEBPAGE_CONTRACT, buildRevisionGuidance, sanitizePromptPayload } from './brand-guidance.js';

export const DEFAULT_OMP_MODEL = 'google-antigravity/gemini-3.5-flash:high';
export const DEFAULT_OMP_FALLBACK_MODEL = 'gpt-5.4-mini';
export const DEFAULT_SYSTEM_PROMPT = 'You are a premium local business web design agent. Output compact valid JSON only: no Markdown fences, prose, comments, or tool-call text.';
export const DEFAULT_OMP_SKILLS = 'design-taste-frontend';

type DefaultOmpArgsOptions = {
  thinking?: string;
  skills?: string;
  autoApprove?: boolean;
  disableTools?: boolean;
  disableSkills?: boolean;
};

function normalizeDefaultOmpArgsOptions(options?: string | DefaultOmpArgsOptions): DefaultOmpArgsOptions {
  const base = typeof options === 'string' ? { thinking: options } : (options || {});
  return {
    disableTools: process.env.OMP_RPC_DISABLE_TOOLS === 'true',
    disableSkills: process.env.OMP_RPC_DISABLE_SKILLS === 'true',
    ...base
  };
}

export function buildDefaultOmpArgs(model: string, options?: string | DefaultOmpArgsOptions): string[] {
  const normalized = normalizeDefaultOmpArgsOptions(options);
  return [
    '--mode', 'rpc',
    '--model', model,
    ...(normalized.thinking ? ['--thinking', normalized.thinking] : []),
    ...(normalized.disableTools ? ['--no-tools'] : []),
    ...(!normalized.disableTools && normalized.autoApprove !== false ? ['--auto-approve'] : []),
    ...(normalized.disableSkills ? ['--no-skills'] : ['--skills', normalized.skills || DEFAULT_OMP_SKILLS]),
    '--no-rules',
    '--no-extensions',
    '--no-session',
    '--system-prompt', DEFAULT_SYSTEM_PROMPT
  ];
}

export function buildDefaultOmpPrintArgs(model: string, options?: string | DefaultOmpArgsOptions): string[] {
  const normalized = normalizeDefaultOmpArgsOptions(options);
  return [
    '-p',
    '--model', model,
    ...(normalized.thinking ? ['--thinking', normalized.thinking] : []),
    ...(normalized.disableTools ? ['--no-tools'] : []),
    ...(!normalized.disableTools && normalized.autoApprove !== false ? ['--auto-approve'] : []),
    ...(normalized.disableSkills ? ['--no-skills'] : ['--skills', normalized.skills || DEFAULT_OMP_SKILLS]),
    '--no-rules',
    '--no-extensions',
    '--no-session',
    '--system-prompt', DEFAULT_SYSTEM_PROMPT
  ];
}

function sanitizeArgs(args: string[]): string[] {
  const sanitized = [...args];
  for (let i = 0; i < sanitized.length; i++) {
    if (sanitized[i] === '--system-prompt' && i + 1 < sanitized.length) {
      sanitized[i + 1] = '[REDACTED]';
    }
  }
  return sanitized;
}

function getSanitizedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val !== undefined && !/key|secret|token|pass|auth/i.test(key)) {
      env[key] = val;
    }
  }
  return env;
}

function sanitizeDiagnosticText(text: string, promptText?: string, businessPayload?: string): string {
  if (!text) return text;
  let clean = text;

  // 1. Redact Google/Gemini API keys
  clean = clean.replace(/AIzaSy[A-Za-z0-9-_]{35}/g, '[REDACTED_API_KEY]');

  // 2. Redact any sensitive environment variables
  for (const [key, val] of Object.entries(process.env)) {
    if (val && val.length > 5 && /key|secret|token|pass|auth/i.test(key)) {
      const escaped = val.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
      clean = clean.replace(new RegExp(escaped, 'g'), `[REDACTED_ENV_${key.toUpperCase()}]`);
    }
  }

  // 3. Redact prompt text if present
  if (promptText) {
    clean = clean.replace(promptText, '[REDACTED_PROMPT]');
    // Also redact parts of the prompt text if it got truncated or split
    const promptLines = promptText.split('\n').filter(line => line.trim().length > 20);
    for (const line of promptLines) {
      const escapedLine = line.trim().replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
      clean = clean.replace(new RegExp(escapedLine, 'g'), '[REDACTED_PROMPT_LINE]');
    }
  }

  // 4. Redact business payload if present
  if (businessPayload) {
    clean = clean.replace(businessPayload, '[REDACTED_BUSINESS_PAYLOAD]');
  }

  // 5. Redact full page content if it's printed (e.g. JSON output, html/css/js)
  // Let's also do a general truncation to prevent leaking huge payloads
  if (clean.length > 1000) {
    clean = clean.slice(0, 1000) + '... [TRUNCATED]';
  }

  return clean;
}

export interface OmpPromptPayload {
  brandInput: BrandInput;
  businessPayload: string;
  promptText: string;
}

export function buildOmpPrompt(business: BrandInputBusiness): OmpPromptPayload {
  const brandInput = buildBrandInput(business);
  const businessPayload = JSON.stringify(sanitizePromptPayload(brandInput), null, 2);
  const promptText = `
You are a premium local business web design agent running as the trusted OMP webpage generator.
You may use OMP generation-time tools, task subagents, and the installed design-taste-frontend Taste Skill to plan and improve the page. Use them only during generation. Do not describe tool usage in the final answer, and do not emit OMP helper calls or tool/subagent references into page_html, page_css, or page_js.

Quality bar: produce a premium, non-generic page with clear visual hierarchy, tasteful motion, polished hover/focus states, smooth modal behavior, accessible reduced-motion handling, and a client-side mock booking system that feels real while remaining frontend-only.


${OMP_WEBPAGE_CONTRACT}

Business input JSON:
${businessPayload}
${buildRevisionGuidance(brandInput)}

Return one compact valid JSON object only. Do not include Markdown fences, prose, comments, or text outside the object. Every value must be a valid JSON string: escape every internal double quote as \\" and every newline as \\n. Prefer single quotes for HTML attributes when possible to reduce escaping. The object must match:
{
  "page_html": "<complete HTML document>",
  "page_css": "<complete authored stylesheet>",
  "page_js": "<client-side JavaScript for booking/team/profile/portfolio/map interactions>",
  "design_rationale": "<concise design rationale>"
}

Hard output budget: the complete JSON response must stay under 45000 characters so transport never truncates it. Budgets by field: page_html under 18000 characters, page_css under 16000 characters, page_js under 7000 characters, design_rationale under 600 characters. Use concise markup, no comments, no decorative filler, and reuse classes/components instead of repeating large blocks.

page_html requirements:
- Start with <!doctype html> and include <html>, <head>, and <body>.
- Include the seven required top-level sections exactly once, in order: hero, about, services, reviewsProof, gallery, bookingPreview, contactVisit.
- Build the mock booking flow, synthetic team profiles, profile detail view, and portfolio/gallery interactions inside bookingPreview/contactVisit or nested components without changing those top-level data-section names.
- Include Google Maps UI Kit / Maps JavaScript API usage with __GOOGLE_MAPS_BROWSER_API_KEY__ and __GOOGLE_MAPS_MAP_ID__ placeholders. Do not hard-code real keys.
- Use only provided photoCandidates for real images. Synthetic team/profile avatars must be CSS/initials/gradients or provided candidate images, not external placeholder images.
- Do not create backend booking/network submission; mock booking is client-side only.

page_css must style all authored layout, typography, states, forms, booking widgets, team/profile cards, portfolio pieces, and map containers.
page_js must implement client-side interactions for booking, team/profile/portfolio, and maps where needed.
`.trim();

  return { brandInput, businessPayload, promptText };
}

function extractJSONObjectCandidates(text: string): string[] {
  const candidates: string[] = [];

  for (let candidateStart = text.indexOf('{'); candidateStart !== -1; candidateStart = text.indexOf('{', candidateStart + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = candidateStart; i < text.length; i++) {
      const char = text[i];

      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === '\\') {
          escaped = true;
        } else if (char === '"') {
          inString = false;
        }
        continue;
      }

      if (char === '"') {
        inString = true;
      } else if (char === '{') {
        depth++;
      } else if (char === '}') {
        depth--;
        if (depth === 0) {
          candidates.push(text.slice(candidateStart, i + 1));
          break;
        }
      }
    }
  }

  return candidates;
}

const BRAND_PLAN_VALIDATION_ERROR = 'Parsed JSON does not contain required page_html, page_css, and design_rationale fields.';

export function validateAndFormBrandPlan(value: unknown): BrandPlan {
  if (!value || typeof value !== 'object') {
    throw new Error(BRAND_PLAN_VALIDATION_ERROR);
  }
  const parsed = value as Record<string, unknown>;

  if (!parsed.page_html || typeof parsed.page_html !== 'string' ||
      !parsed.page_css || typeof parsed.page_css !== 'string' ||
      !parsed.design_rationale || typeof parsed.design_rationale !== 'string') {
    throw new Error(BRAND_PLAN_VALIDATION_ERROR);
  }

  const result: BrandPlan = {
    page_html: parsed.page_html,
    page_css: parsed.page_css,
    design_rationale: parsed.design_rationale,
    trustedOmpOutput: true,
  };

  if (typeof parsed.page_js === 'string') {
    result.page_js = parsed.page_js;
  }
  if (parsed.voice && typeof parsed.voice === 'string') {
    result.voice = parsed.voice;
  }
  if (parsed.services && Array.isArray(parsed.services)) {
    result.services = parsed.services.map(String);
  }
  if (parsed.reviewsIntro && typeof parsed.reviewsIntro === 'string') {
    result.reviewsIntro = parsed.reviewsIntro;
  }
  if (parsed.photosIntro && typeof parsed.photosIntro === 'string') {
    result.photosIntro = parsed.photosIntro;
  }

  return result;
}

function decodeEscapedJsonCandidate(candidate: string): string | null {
  if (!candidate.includes('\\"')) {
    return null;
  }

  try {
    const normalizedCandidate = candidate.replace(/\\([{}])/g, '$1');
    const stringLiteral = `"${normalizedCandidate.replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`;
    const decoded = JSON.parse(stringLiteral) as unknown;
    return typeof decoded === 'string' && decoded !== candidate ? decoded : null;
  } catch {
    return null;
  }
}

function decodeLooseJsonStringFragment(fragment: string): string {
  return fragment
    .replace(/\\u([0-9a-fA-F]{4})/g, (_match, code: string) => String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/\\r/g, '\r')
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\b/g, '\b')
    .replace(/\\f/g, '\f')
    .replace(/\\"/g, '"')
    .replace(/\\\//g, '/')
    .replace(/\\\\/g, '\\');
}

function findLooseFieldValue(text: string, field: string, nextFields: string[]): { value: string; nextIndex: number } | null {
  const fieldPattern = new RegExp(`"${field}"\\s*:\\s*"`, 'g');
  const fieldMatch = fieldPattern.exec(text);
  if (!fieldMatch) {
    return null;
  }

  const valueStart = fieldMatch.index + fieldMatch[0].length;
  if (nextFields.length > 0) {
    const nextPattern = new RegExp(`"\\s*,\\s*"(?:${nextFields.join('|')})"\\s*:\\s*"`, 'g');
    nextPattern.lastIndex = valueStart;
    const nextMatch = nextPattern.exec(text);
    if (!nextMatch) {
      return null;
    }
    return {
      value: decodeLooseJsonStringFragment(text.slice(valueStart, nextMatch.index)),
      nextIndex: nextMatch.index + nextMatch[0].length,
    };
  }

  const tail = text.slice(valueStart);
  const endMatch = /"\s*,?\s*}\s*$/.exec(tail);
  if (!endMatch) {
    return null;
  }

  return {
    value: decodeLooseJsonStringFragment(tail.slice(0, endMatch.index)),
    nextIndex: valueStart + endMatch.index + endMatch[0].length,
  };
}

function parseLooseBrandPlanObject(text: string): BrandPlan {
  const pageHtml = findLooseFieldValue(text, 'page_html', ['page_css']);
  const pageCss = findLooseFieldValue(text, 'page_css', ['page_js', 'design_rationale']);
  const designRationale = findLooseFieldValue(text, 'design_rationale', []);

  if (!pageHtml || !pageCss || !designRationale) {
    throw new Error(BRAND_PLAN_VALIDATION_ERROR);
  }

  const pageJs = findLooseFieldValue(text, 'page_js', ['design_rationale']);
  return validateAndFormBrandPlan({
    page_html: pageHtml.value,
    page_css: pageCss.value,
    ...(pageJs ? { page_js: pageJs.value } : {}),
    design_rationale: designRationale.value,
  });
}


function parseBrandPlanValue(value: unknown, depth: number): BrandPlan {
  if (typeof value === 'string' && depth < 3) {
    return parseBrandPlanCleanText(value, depth + 1);
  }

  try {
    return validateAndFormBrandPlan(value);
  } catch (err) {
    if (value && typeof value === 'object' && depth < 3) {
      const record = value as Record<string, unknown>;
      for (const key of ['brandPlan', 'extra', 'result', 'data', 'output']) {
        if (key in record) {
          try {
            return parseBrandPlanValue(record[key], depth + 1);
          } catch {
            // Continue checking known wrapper keys before surfacing the direct
            // validation failure for the parsed value.
          }
        }
      }
    }
    throw err;
  }
}

function parseBrandPlanCandidate(candidate: string, depth: number): BrandPlan {
  try {
    return parseBrandPlanValue(JSON.parse(candidate) as unknown, depth);
  } catch (err) {
    const decoded = depth < 3 ? decodeEscapedJsonCandidate(candidate) : null;
    if (decoded) {
      try {
        return parseBrandPlanCleanText(decoded, depth + 1);
      } catch {
        // Throw the original parse/validation error below; it is closer to the
        // response shape that failed.
      }
    }
    throw err;
  }
}

function parseBrandPlanCleanText(cleanText: string, depth = 0): BrandPlan {
  let lastError: unknown;
  for (const candidate of [cleanText, ...extractJSONObjectCandidates(cleanText)]) {
    try {
      return parseBrandPlanCandidate(candidate, depth);
    } catch (err) {
      lastError = err;
    }
  }

  try {
    return parseLooseBrandPlanObject(cleanText);
  } catch {
    throw lastError;
  }
}

export function parseOmpBrandPlanFromText(text: string): BrandPlan {
  let cleanText = text.trim();

  // Extract JSON from fenced code block if present. OMP can emit very large
  // final answers where the closing fence is omitted or truncated, so also
  // accept an opening fence and parse the JSON object inside it.
  const jsonBlockMatch = /```json\s*([\s\S]*?)\s*```/i.exec(cleanText);
  if (jsonBlockMatch) {
    cleanText = jsonBlockMatch[1].trim();
  } else {
    const genericBlockMatch = /```\s*([\s\S]*?)\s*```/.exec(cleanText);
    if (genericBlockMatch) {
      cleanText = genericBlockMatch[1].trim();
    } else {
      cleanText = cleanText
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```\s*$/i, '')
        .trim();
    }
  }

  return parseBrandPlanCleanText(cleanText);
}

export interface OmpWorkerBrandClientOptions {
  env?: NodeJS.ProcessEnv;
  fetchFn?: (input: string | URL, init?: RequestInit) => Promise<Response>;
}

type OmpWorkerOptionsPayload = {
  model: string;
  fallbackModel: string;
  thinking?: string;
  skills?: string;
  toolsEnabled: boolean;
  skillsEnabled: boolean;
  autoApprove: boolean;
  timeoutMs: number;
};

async function readWorkerResponsePreview(response: Response, maxLength: number): Promise<string> {
  const body = response.body;
  if (!body) {
    return '';
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';

  try {
    while (text.length < maxLength) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      text += decoder.decode(value, { stream: true });
      if (text.length >= maxLength) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    text += decoder.decode();
  } catch {
    return text.slice(0, maxLength);
  }

  return text.slice(0, maxLength);
}

function extractWorkerErrorMessage(text: string): string {
  if (!text.trim()) {
    return 'request failed';
  }

  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const error = parsed.error;
    if (error && typeof error === 'object' && typeof (error as Record<string, unknown>).message === 'string') {
      return (error as Record<string, string>).message;
    }
    if (typeof error === 'string') {
      return error;
    }
  } catch {
    // Fall through to a redacted body preview.
  }

  return text;
}

function redactWorkerMessage(message: string, secrets: Array<string | undefined>): string {
  let clean = message;
  for (const secret of secrets) {
    if (!secret) {
      continue;
    }
    const trimmed = secret.trim();
    if (trimmed.length < 3) {
      continue;
    }
    const escaped = trimmed.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
    clean = clean.replace(new RegExp(escaped, 'g'), '[REDACTED]');
  }
  clean = clean.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
  return clean.slice(0, 1000);
}

function createResponseHeaders(headers: http.IncomingHttpHeaders): Headers {
  const responseHeaders = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        responseHeaders.append(key, item);
      }
    } else if (value !== undefined) {
      responseHeaders.set(key, String(value));
    }
  }
  return responseHeaders;
}

function postJsonWithNodeHttp(
  endpoint: URL,
  body: string,
  headers: Record<string, string>,
  timeoutMs: number,
  signal: AbortSignal
): Promise<Response> {
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    return Promise.reject(new Error(`Unsupported OMP worker protocol: ${endpoint.protocol}`));
  }

  return new Promise<Response>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('This operation was aborted'));
      return;
    }

    let settled = false;
    let request: http.ClientRequest | undefined;

    const settle = (callback: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener('abort', abortRequest);
      callback();
    };

    const abortRequest = () => {
      request?.destroy(new Error('This operation was aborted'));
    };

    const transport = endpoint.protocol === 'https:' ? https : http;
    request = transport.request({
      protocol: endpoint.protocol,
      hostname: endpoint.hostname,
      port: endpoint.port || undefined,
      path: `${endpoint.pathname}${endpoint.search}`,
      method: 'POST',
      headers,
      timeout: timeoutMs,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on('end', () => {
        settle(() => {
          resolve(new Response(Buffer.concat(chunks), {
            status: response.statusCode || 500,
            headers: createResponseHeaders(response.headers),
          }));
        });
      });
      response.on('error', (err) => {
        settle(() => reject(err));
      });
    });

    request.on('timeout', () => {
      request?.destroy(new Error(`OMP worker request timed out after ${timeoutMs}ms`));
    });
    request.on('error', (err) => {
      settle(() => reject(err));
    });

    signal.addEventListener('abort', abortRequest, { once: true });
    request.end(body);
  });
}


export class OmpWorkerBrandClient implements BrandPlanClient {
  private baseUrl: URL;
  private token: string | undefined;
  private fetchFn: ((input: string | URL, init?: RequestInit) => Promise<Response>) | undefined;
  private model: string;
  private fallbackModel: string;
  private thinking: string | undefined;
  private skills: string | undefined;
  private toolsEnabled: boolean;
  private skillsEnabled: boolean;
  private autoApprove: boolean;
  private timeout: number;

  constructor(options: OmpWorkerBrandClientOptions = {}) {
    const env = options.env || process.env;
    const rawUrl = env.OMP_WORKER_URL?.trim();
    if (!rawUrl) {
      throw new Error('OMP_WORKER_URL must be a non-empty absolute URL');
    }

    try {
      const parsedUrl = new URL(rawUrl);
      if (!parsedUrl.protocol || !parsedUrl.host) {
        throw new Error('invalid URL');
      }
      this.baseUrl = parsedUrl;
    } catch {
      throw new Error('OMP_WORKER_URL must be a non-empty absolute URL');
    }

    this.token = env.OMP_WORKER_TOKEN?.trim() || undefined;
    this.model = env.OMP_RPC_MODEL?.trim() || DEFAULT_OMP_MODEL;
    this.fallbackModel = env.OMP_RPC_FALLBACK_MODEL?.trim() || DEFAULT_OMP_FALLBACK_MODEL;
    this.thinking = env.OMP_RPC_THINKING?.trim() || undefined;
    this.toolsEnabled = env.OMP_RPC_DISABLE_TOOLS !== 'true';
    this.skillsEnabled = env.OMP_RPC_DISABLE_SKILLS !== 'true';
    this.skills = this.skillsEnabled ? (env.OMP_RPC_SKILLS?.trim() || DEFAULT_OMP_SKILLS) : undefined;
    this.autoApprove = env.OMP_RPC_AUTO_APPROVE !== 'false';
    const timeoutMs = Number(env.OMP_GENERATION_TIMEOUT_MS);
    this.timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 900000;

    this.fetchFn = options.fetchFn;
  }

  async generateBrandPlan({ business, onProgress }: GenerateBrandPlanArgs): Promise<BrandPlan> {
    const { brandInput, promptText } = buildOmpPrompt(business);
    const requestId = `omp_worker_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const endpoint = new URL('/v1/brand-plans', this.baseUrl).toString();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Request-Id': requestId,
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    const workerOptions: OmpWorkerOptionsPayload = {
      model: this.model,
      fallbackModel: this.fallbackModel,
      toolsEnabled: this.toolsEnabled,
      skillsEnabled: this.skillsEnabled,
      autoApprove: this.autoApprove,
      timeoutMs: this.timeout,
    };
    if (this.thinking) {
      workerOptions.thinking = this.thinking;
    }
    if (this.skillsEnabled && this.skills) {
      workerOptions.skills = this.skills;
    }

    const body = JSON.stringify({
      requestId,
      contractVersion: 1,
      prompt: promptText,
      business: brandInput,
      options: workerOptions,
      placeholders: {
        googleMapsBrowserApiKey: '__GOOGLE_MAPS_BROWSER_API_KEY__',
        googleMapsMapId: '__GOOGLE_MAPS_MAP_ID__',
      },
    });

    onProgress?.({ stage: 'strategy', message: 'Sending generation request to OMP worker' });

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeout);

    let response: Response;
    try {
      if (this.fetchFn) {
        response = await this.fetchFn(endpoint, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
        });
      } else {
        response = await postJsonWithNodeHttp(new URL(endpoint), body, headers, this.timeout, controller.signal);
      }
    } catch (err) {
      if (timedOut) {
        throw new Error(`OMP worker request timed out after ${this.timeout}ms`);
      }
      const message = redactWorkerMessage((err as Error).message || String(err), [this.baseUrl.toString(), this.token]);
      throw new Error(`OMP worker request failed: ${message}`);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const preview = await readWorkerResponsePreview(response, 1000);
      const message = redactWorkerMessage(extractWorkerErrorMessage(preview), [this.baseUrl.toString(), this.token]);
      throw new Error(`OMP worker request failed with status ${response.status}: ${message}`);
    }

    onProgress?.({ stage: 'evaluation', message: 'Validating OMP worker response' });

    let json: unknown;
    try {
      json = await response.json();
    } catch (err) {
      const message = redactWorkerMessage((err as Error).message || String(err), [this.baseUrl.toString(), this.token]);
      throw new Error(`OMP worker request failed: ${message}`);
    }

    const record = json && typeof json === 'object' ? json as Record<string, unknown> : {};
    return validateAndFormBrandPlan(record.brandPlan);
  }
}


export class OmpBrandClient implements BrandPlanClient {
  private command: string;
  private args: string[];
  private fallbackModel: string;
  private thinking: string | undefined;
  private transport: 'rpc' | 'print';
  private skills: string | undefined;
  private autoApprove: boolean;
  private disableTools: boolean;
  private disableSkills: boolean;
  private timeout: number;

  constructor() {
    this.command = process.env.OMP_RPC_COMMAND || 'omp';
    const rawArgs = process.env.OMP_RPC_ARGS?.trim();
    const model = process.env.OMP_RPC_MODEL?.trim() || DEFAULT_OMP_MODEL;
    this.fallbackModel = process.env.OMP_RPC_FALLBACK_MODEL?.trim() || DEFAULT_OMP_FALLBACK_MODEL;
    this.thinking = process.env.OMP_RPC_THINKING?.trim() || undefined;
    this.transport = process.env.OMP_RPC_TRANSPORT?.trim() === 'print' ? 'print' : 'rpc';
    this.disableTools = process.env.OMP_RPC_DISABLE_TOOLS === 'true';
    this.disableSkills = process.env.OMP_RPC_DISABLE_SKILLS === 'true';
    this.autoApprove = process.env.OMP_RPC_AUTO_APPROVE !== 'false';
    this.skills = this.disableSkills ? undefined : (process.env.OMP_RPC_SKILLS?.trim() || DEFAULT_OMP_SKILLS);
    const defaultArgOptions = {
      thinking: this.thinking,
      skills: this.skills,
      autoApprove: this.autoApprove,
      disableTools: this.disableTools,
      disableSkills: this.disableSkills
    };
    this.args = rawArgs
      ? rawArgs.split(/\s+/)
      : (this.transport === 'print'
        ? buildDefaultOmpPrintArgs(model, defaultArgOptions)
        : buildDefaultOmpArgs(model, defaultArgOptions));
    const timeoutMs = Number(process.env.OMP_GENERATION_TIMEOUT_MS);
    this.timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 900000;
  }

  async generateBrandPlan({ business, onProgress }: GenerateBrandPlanArgs): Promise<BrandPlan> {
    const { businessPayload, promptText } = buildOmpPrompt(business);

    const runAttempt = (attemptArgs: string[]): Promise<BrandPlan> => {
      onProgress?.({ stage: 'strategy', message: 'Spawning OMP RPC subprocess and sending prompt' });

      return new Promise<BrandPlan>((resolve, reject) => {
        let isResolved = false;
        let accumulatedText = '';
        let latestMessageText = '';
        let compositionProgressReported = false;
        let stderrBuffer = '';
        let stdoutBuffer = '';
        let fallbackRequested = false;

        const promptRequestId = `omp_prompt_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const fallbackRequestId = `omp_fallback_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const startTime = Date.now();
        let stdoutBytes = 0;
        let stderrBytes = 0;

        const child = childProcess.spawn(this.command, attemptArgs, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: getSanitizedEnv()
        });
        const pidStr = child.pid !== undefined ? `, pid=${child.pid}` : '';
        console.log(`[local-business-prospector] OMP RPC spawn start: command=${this.command}, args=${JSON.stringify(sanitizeArgs(attemptArgs))}, timeout=${this.timeout}, requestId=${promptRequestId}${pidStr}`);

        child.stdin.on('error', (err) => {
          console.log(`[local-business-prospector] OMP RPC stdin error: ${sanitizeDiagnosticText(err.message, promptText, businessPayload)}`);
          if (!isResolved) {
            isResolved = true;
            cleanup();
            child.kill('SIGTERM');
            reject(new Error(`OMP RPC stdin error: ${err.message}`));
          }
        });

        const timer = setTimeout(() => {
          console.log(`[local-business-prospector] OMP RPC timeout: process timed out after ${this.timeout}ms`);
          if (!isResolved) {
            isResolved = true;
            child.kill('SIGTERM');
            reject(new Error(`OMP RPC process timed out after ${this.timeout}ms`));
          }
        }, this.timeout);

        const cleanup = () => {
          clearTimeout(timer);
        };

        const extractResponseText = (frame: Record<string, unknown>, fallbackText = ''): string => {
          const data = frame.data;
          if (typeof data === 'string') {
            return data;
          }
          if (data && typeof data === 'object') {
            const dataObj = data as Record<string, unknown>;
            if (typeof dataObj.text === 'string') {
              return dataObj.text;
            }
            if (typeof dataObj.string === 'string') {
              return dataObj.string;
            }
            if (typeof dataObj.content === 'string') {
              return dataObj.content;
            }
          }
          if (typeof frame.text === 'string') {
            return frame.text;
          }
          if (typeof frame.string === 'string') {
            return frame.string;
          }
          if (typeof frame.message === 'string') {
            return frame.message;
          }
          return fallbackText;
        };

        const extractAssistantText = (value: unknown): string => {
          if (!value || typeof value !== 'object') {
            return '';
          }
          const record = value as Record<string, unknown>;
          const content = Array.isArray(record.content) ? record.content : [];
          const textParts = content
            .map(item => {
              if (!item || typeof item !== 'object') {
                return '';
              }
              const contentItem = item as Record<string, unknown>;
              return contentItem.type === 'text' && typeof contentItem.text === 'string'
                ? contentItem.text
                : '';
            })
            .filter(Boolean);
          return textParts.join('\n').trim();
        };

        const extractFrameAssistantText = (frame: Record<string, unknown>): string => {
          const messageText = extractAssistantText(frame.message);
          if (messageText) {
            return messageText;
          }
          const event = frame.assistantMessageEvent as Record<string, unknown> | undefined;
          const partialText = extractAssistantText(event?.partial);
          if (partialText) {
            return partialText;
          }
          const messages = Array.isArray(frame.messages) ? frame.messages : [];
          for (let i = messages.length - 1; i >= 0; i--) {
            const text = extractAssistantText(messages[i]);
            if (text) {
              return text;
            }
          }
          return '';
        };

        const requestLastAssistantText = (reason: string, err?: Error): void => {
          if (fallbackRequested || isResolved) {
            return;
          }
          fallbackRequested = true;
          const errorText = err ? `, error=${sanitizeDiagnosticText(err.message, promptText, businessPayload)}` : '';
          console.log(`[local-business-prospector] OMP RPC parse fallback request: reason=${reason}${errorText}`);
          console.log(`[local-business-prospector] OMP RPC stdin write: type=get_last_assistant_text, requestId=${fallbackRequestId}`);
          child.stdin.write(JSON.stringify({ id: fallbackRequestId, type: 'get_last_assistant_text' }) + '\n');
        };

        console.log(`[local-business-prospector] OMP RPC stdin write: type=prompt, requestId=${promptRequestId}`);
        child.stdin.write(JSON.stringify({ id: promptRequestId, type: 'prompt', message: promptText }) + '\n');
        const handleLine = (lineStr: string) => {
          try {
            const frame = JSON.parse(lineStr) as Record<string, unknown>;
            
            if (frame.type === 'response' && frame.command === 'prompt' && frame.success === false) {
              const errStr = typeof frame.error === 'string' ? frame.error : 'unknown error';
              console.log(`[local-business-prospector] OMP RPC prompt failure: ${sanitizeDiagnosticText(errStr, promptText, businessPayload)}`);
              isResolved = true;
              cleanup();
              child.kill('SIGTERM');
              reject(new Error(`OMP RPC prompt failed: ${errStr}`));
              return;
            }

            if (frame.type === 'response' && frame.command === 'prompt') {
              return;
            }

            if (frame.type === 'message_update') {
              const frameText = extractFrameAssistantText(frame);
              if (frameText) {
                latestMessageText = frameText;
              }
              const deltaObj = frame.assistantMessageEvent as Record<string, unknown> | undefined;
              if (deltaObj && deltaObj.type === 'text_delta' && typeof deltaObj.delta === 'string') {
                accumulatedText += deltaObj.delta;
              }
              if ((frameText || (deltaObj && deltaObj.type === 'text_delta')) && !compositionProgressReported) {
                compositionProgressReported = true;
                onProgress?.({ stage: 'composition', message: 'OMP is streaming page composition...' });
              }
            } else if (frame.type === 'agent_end') {
              onProgress?.({ stage: 'evaluation', message: 'Evaluating and parsing generated site layout' });
              const finalText = extractFrameAssistantText(frame) || latestMessageText || accumulatedText;
              try {
                const brandPlan = parseOmpBrandPlanFromText(finalText);
                isResolved = true;
                cleanup();
                child.kill('SIGTERM');
                resolve(brandPlan);
              } catch (parseErr) {
                requestLastAssistantText('agent_end parse failed', parseErr as Error);
              }
            } else if (frame.type === 'response' && frame.command === 'get_last_assistant_text') {
              const fallbackText = extractResponseText(frame, latestMessageText || accumulatedText);

              try {
                const brandPlan = parseOmpBrandPlanFromText(fallbackText);
                isResolved = true;
                cleanup();
                child.kill('SIGTERM');
                resolve(brandPlan);
              } catch (err) {
                isResolved = true;
                cleanup();
                child.kill('SIGTERM');
                reject(new Error(`Failed to parse OMP brand plan JSON. Raw response: ${fallbackText.slice(0, 1000)}. Error: ${(err as Error).message}`));
              }
            }
          } catch (e) {
            // Ignored line if not valid JSON
          }
        };

        child.stdout.on('data', (chunk: Buffer) => {
          stdoutBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.length;
          stdoutBuffer += chunk.toString('utf8');
          let lineEndIndex: number;
          while ((lineEndIndex = stdoutBuffer.indexOf('\n')) !== -1) {
            const line = stdoutBuffer.slice(0, lineEndIndex).trim();
            stdoutBuffer = stdoutBuffer.slice(lineEndIndex + 1);
            if (line) {
              handleLine(line);
            }
          }
        });

        child.stderr.on('data', (chunk: Buffer) => {
          stderrBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.length;
          stderrBuffer += chunk.toString('utf8');
        });

        child.on('error', (err) => {
          console.log(`[local-business-prospector] OMP RPC spawn error: ${sanitizeDiagnosticText(err.message, promptText, businessPayload)}`);
          if (!isResolved) {
            isResolved = true;
            cleanup();
            reject(new Error(`Failed to spawn OMP RPC process: ${err.message}`));
          }
        });

        child.on('close', (code, signal) => {
          cleanup();
          
          // Process any remaining text in stdoutBuffer
          const remainingLine = stdoutBuffer.trim();
          if (remainingLine) {
            handleLine(remainingLine);
          }

          const stderrPreview = stderrBuffer.trim()
            ? `, stderrPreview=${JSON.stringify(sanitizeDiagnosticText(stderrBuffer.trim(), promptText, businessPayload))}`
            : '';
          console.log(`[local-business-prospector] OMP RPC close: code=${code}, signal=${signal}, duration=${Date.now() - startTime}ms, stdoutBytes=${stdoutBytes}, stderrBytes=${stderrBytes}${stderrPreview}`);

          if (!isResolved) {
            isResolved = true;
            reject(new Error(`OMP RPC process exited with code ${code} and signal ${signal}. Stderr: ${stderrBuffer.trim() || 'none'}`));
          }
        });
      });
    };

    const runPrintAttempt = async (attemptArgs: string[]): Promise<BrandPlan> => {
      onProgress?.({ stage: 'strategy', message: 'Spawning OMP print subprocess and sending prompt' });

      let tempDir: string | undefined;
      let promptArg = promptText;
      let promptArgLogLabel = '[PROMPT_TEXT]';
      if (this.disableTools) {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-business-prospector-omp-'));
        const promptPath = path.join(tempDir, 'prompt.md');
        await fs.writeFile(promptPath, promptText, 'utf8');
        promptArg = `@${promptPath}`;
        promptArgLogLabel = '@[PROMPT_FILE]';
      }

      try {
        return await new Promise<BrandPlan>((resolve, reject) => {
          let isResolved = false;
          let stdoutBuffer = '';
          let stderrBuffer = '';
          let stdoutBytes = 0;
          let stderrBytes = 0;
          const requestId = `omp_print_${Date.now()}_${Math.random().toString(36).slice(2)}`;
          const startTime = Date.now();
          const spawnArgs = [...attemptArgs, promptArg];
          const child = childProcess.spawn(this.command, spawnArgs, {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: getSanitizedEnv()
          });
          const pidStr = child.pid !== undefined ? `, pid=${child.pid}` : '';
          console.log(`[local-business-prospector] OMP print spawn start: command=${this.command}, args=${JSON.stringify([...sanitizeArgs(attemptArgs), promptArgLogLabel])}, timeout=${this.timeout}, requestId=${requestId}${pidStr}`);

          const timer = setTimeout(() => {
            console.log(`[local-business-prospector] OMP print timeout: process timed out after ${this.timeout}ms`);
            if (!isResolved) {
              isResolved = true;
              child.kill('SIGTERM');
              reject(new Error(`OMP print process timed out after ${this.timeout}ms`));
            }
          }, this.timeout);

          const cleanup = () => {
            clearTimeout(timer);
          };

          child.stdout.on('data', (chunk: Buffer) => {
            stdoutBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.length;
            stdoutBuffer += chunk.toString('utf8');
            onProgress?.({ stage: 'composition', message: 'OMP is composing page output...' });
          });

          child.stderr.on('data', (chunk: Buffer) => {
            stderrBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.length;
            stderrBuffer += chunk.toString('utf8');
          });

          child.on('error', (err) => {
            console.log(`[local-business-prospector] OMP print spawn error: ${sanitizeDiagnosticText(err.message, promptText, businessPayload)}`);
            if (!isResolved) {
              isResolved = true;
              cleanup();
              reject(new Error(`Failed to spawn OMP print process: ${err.message}`));
            }
          });

          child.on('close', (code, signal) => {
            cleanup();
            const stderrPreview = stderrBuffer.trim()
              ? `, stderrPreview=${JSON.stringify(sanitizeDiagnosticText(stderrBuffer.trim(), promptText, businessPayload))}`
              : '';
            console.log(`[local-business-prospector] OMP print close: code=${code}, signal=${signal}, duration=${Date.now() - startTime}ms, stdoutBytes=${stdoutBytes}, stderrBytes=${stderrBytes}${stderrPreview}`);

            if (isResolved) {
              return;
            }

            if (code !== 0) {
              isResolved = true;
              reject(new Error(`OMP print process exited with code ${code} and signal ${signal}. Stderr: ${stderrBuffer.trim() || 'none'}`));
              return;
            }

            onProgress?.({ stage: 'evaluation', message: 'Evaluating and parsing generated site layout' });
            try {
              const brandPlan = parseOmpBrandPlanFromText(stdoutBuffer);
              isResolved = true;
              resolve(brandPlan);
            } catch (err) {
              isResolved = true;
              reject(new Error(`Failed to parse OMP print brand plan JSON. Raw response: ${stdoutBuffer.slice(0, 1000)}. Error: ${(err as Error).message}`));
            }
          });
        });
      } finally {
        if (tempDir) {
          await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    };

    const runConfiguredAttempt = this.transport === 'print' ? runPrintAttempt : runAttempt;


    try {
      return await runConfiguredAttempt(this.args);
    } catch (err) {
      const errMessage = (err as Error).message;
      const isAuthError = /no api key found for (google|gemini)/i.test(errMessage);
      const isManualArgs = typeof process.env.OMP_RPC_ARGS === 'string';
      const optIn = process.env.OMP_RPC_FORCE_FALLBACK === 'true';
      const allowFallback = !isManualArgs || optIn;

      if (isAuthError && allowFallback) {
        onProgress?.({
          stage: 'strategy',
          message: `OMP preferred model auth failed; retrying with fallback model ${this.fallbackModel}...`
        });
        const fallbackArgs = this.transport === 'print'
          ? buildDefaultOmpPrintArgs(this.fallbackModel, this.thinking)
          : buildDefaultOmpArgs(this.fallbackModel, this.thinking);
        return await runConfiguredAttempt(fallbackArgs);
      }
      throw err;
    }
  }
}
