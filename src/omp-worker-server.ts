import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import childProcess from 'node:child_process';
import { z } from 'zod';
import { buildDefaultOmpPrintArgs, parseOmpBrandPlanFromText } from './omp-brand-client.js';

export interface OmpWorkerOptions {
  env?: NodeJS.ProcessEnv;
  spawn?: typeof childProcess.spawn;
  execFile?: typeof childProcess.execFile;
  ompCommand?: string;
  timeoutMs?: number;
}

export interface LocalDefaultOmpArgsOptions {
  thinking?: string;
  skills?: string;
  autoApprove?: boolean;
  disableTools?: boolean;
  disableSkills?: boolean;
}

export const requestSchema = z.object({
  requestId: z.string().optional(),
  contractVersion: z.literal(1),
  prompt: z.string().min(1),
  business: z.record(z.string(), z.unknown()),
  options: z.object({
    model: z.string().optional(),
    fallbackModel: z.string().optional(),
    thinking: z.string().optional(),
    toolsEnabled: z.boolean().optional(),
    skillsEnabled: z.boolean().optional(),
    autoApprove: z.boolean().optional(),
    skills: z.string().optional(),
    timeoutMs: z.number().int().positive().max(1800000).optional()
  }).optional(),
  placeholders: z.record(z.string(), z.unknown()).optional()
});

export function isConfigValid(env: NodeJS.ProcessEnv = process.env): boolean {
  if ('OMP_WORKER_TOKEN' in env) {
    const token = env.OMP_WORKER_TOKEN;
    return token !== undefined && token.trim() !== '';
  }
  return true;
}

export function checkOmpVersion(options: OmpWorkerOptions = {}): Promise<boolean> {
  const execFileFn = options.execFile || childProcess.execFile;
  const command = options.ompCommand || 'omp';
  const { promise, resolve } = Promise.withResolvers<boolean>();

  execFileFn(command, ['--version'], (error) => {
    if (error) {
      resolve(false);
    } else {
      resolve(true);
    }
  });

  return promise;
}

export function verifyWorkerAuth(
  req: http.IncomingMessage,
  env: NodeJS.ProcessEnv = process.env
): { authenticated: boolean; error?: string } {
  const token = env.OMP_WORKER_TOKEN;
  if (!token || token.trim() === '') {
    return { authenticated: true };
  }

  const authHeader = req.headers.authorization;
  if (!authHeader) {
    return { authenticated: false, error: 'Unauthorized: Missing Authorization header.' };
  }

  if (!authHeader.startsWith('Bearer ')) {
    return { authenticated: false, error: 'Unauthorized: Invalid Authorization header scheme.' };
  }

  const providedToken = authHeader.substring(7).trim();
  if (providedToken !== token.trim()) {
    return { authenticated: false, error: 'Unauthorized: Invalid token.' };
  }

  return { authenticated: true };
}

export function redactError(
  error: unknown,
  context?: {
    token?: string;
    prompt?: string;
    requestBody?: string;
    url?: string;
  },
  env: NodeJS.ProcessEnv = process.env
): string {
  const rawMessage = error instanceof Error ? error.message : String(error);
  let message = rawMessage;

  const stderrIndex = message.indexOf('Stderr:');
  if (stderrIndex !== -1) {
    message = message.substring(0, stderrIndex) + 'Stderr: [redacted/omitted]';
  }

  const valuesToRedact: string[] = [];
  if (context?.token) {
    valuesToRedact.push(context.token);
  }
  if (context?.prompt) {
    valuesToRedact.push(context.prompt);
  }
  if (context?.requestBody) {
    valuesToRedact.push(context.requestBody);
  }
  if (context?.url) {
    valuesToRedact.push(context.url);
  }

  for (const [key, value] of Object.entries(env)) {
    if (value && /key|secret|token|pass|auth/i.test(key)) {
      valuesToRedact.push(value);
    }
  }

  for (const val of valuesToRedact) {
    if (val && val.length > 3) {
      const escaped = val.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
      message = message.replace(new RegExp(escaped, 'g'), '[redacted]');
    }
  }

  message = message.replace(/sk-[a-zA-Z0-9_-]+/gi, '[redacted]');
  message = message.replace(/AIzaSy[a-zA-Z0-9_-]+/gi, '[redacted]');
  message = message.replace(/(?:key|secret|token)-[a-zA-Z0-9_-]+/gi, '[redacted]');

  message = message.replace(/[a-zA-Z]:\\[a-zA-Z0-9_.-]+(?:\\[a-zA-Z0-9_.-]+)*/g, '[redacted]');
  message = message.replace(/(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]+/g, '[redacted]');
  message = message.replace(/https?:\/\/[^\s]+/gi, '[redacted]');
  message = message.replace(/(?:openai|google|places|mastra|llm|googleapis|maps\.google|gemini)/gi, '[redacted]');

  if (message.length > 1000) {
    message = message.slice(0, 1000) + '... [truncated]';
  }

  return message;
}

export async function runOmpCommand(
  prompt: string,
  args: string[],
  options: OmpWorkerOptions = {}
): Promise<string> {
  const spawnFn = options.spawn || childProcess.spawn;
  const command = options.ompCommand || 'omp';
  const env = options.env || process.env;

  const disableTools = args.includes('--no-tools');
  let tempDir: string | undefined;
  let promptArg = prompt;

  if (disableTools) {
    tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'local-business-prospector-omp-'));
    const promptPath = path.join(tempDir, 'prompt.md');
    await fs.promises.writeFile(promptPath, prompt, 'utf8');
    promptArg = `@${promptPath}`;
  }

  const spawnArgs = [...args, promptArg];
  const { promise, resolve, reject } = Promise.withResolvers<string>();

  let stdoutBuffer = '';
  let stderrBuffer = '';
  const child = spawnFn(command, spawnArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env
  });

  const timeoutMs = options.timeoutMs || Number(env.OMP_GENERATION_TIMEOUT_MS) || 900000;
  const timer = setTimeout(() => {
    child.kill('SIGTERM');
    reject(new Error(`OMP process timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  child.stdout?.on('data', (chunk: Buffer | string) => {
    stdoutBuffer += chunk.toString('utf8');
  });

  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderrBuffer += chunk.toString('utf8');
  });

  child.on('error', (err) => {
    clearTimeout(timer);
    if (tempDir) {
      fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
    reject(err);
  });

  child.on('close', (code, signal) => {
    clearTimeout(timer);
    if (tempDir) {
      fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (code !== 0) {
      reject(new Error(`OMP process exited with code ${code} and signal ${signal}. Stderr: ${stderrBuffer.trim() || 'none'}`));
    } else {
      resolve(stdoutBuffer);
    }
  });

  return promise;
}

export function readJsonBody(req: http.IncomingMessage, maxBytes = 1048576): Promise<unknown> {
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
      const err = new Error('Body exceeded maximum allowed size');
      (err as any).statusCode = 413;
      fail(err);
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

export async function handleOmpWorkerRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: OmpWorkerOptions = {}
): Promise<void> {
  const env = options.env || process.env;
  const urlStr = req.url || '/';
  const pathname = urlStr.split('?')[0] || '/';
  const method = req.method || 'GET';

  if (pathname === '/livez') {
    if (method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('Method Not Allowed');
      return;
    }

    if (!isConfigValid(env)) {
      sendJson(res, 500, { status: 'error', error: 'Invalid configuration' });
      return;
    }

    sendJson(res, 200, { status: 'ok' });
    return;
  }

  if (pathname === '/healthz') {
    if (method !== 'GET') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('Method Not Allowed');
      return;
    }

    if (!isConfigValid(env)) {
      sendJson(res, 500, { status: 'error', error: 'Invalid configuration' });
      return;
    }

    const ompAvailable = await checkOmpVersion(options);
    if (!ompAvailable) {
      sendJson(res, 503, { status: 'error', error: 'OMP binary not available' });
      return;
    }

    sendJson(res, 200, { status: 'ok', omp: 'available' });
    return;
  }

  if (pathname === '/v1/brand-plans') {
    if (method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('Method Not Allowed');
      return;
    }

    const authResult = verifyWorkerAuth(req, env);
    if (!authResult.authenticated) {
      sendJson(res, 401, { error: authResult.error || 'Unauthorized' });
      return;
    }

    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req);
    } catch (err) {
      const errMessage = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: errMessage });
      return;
    }

    const parseResult = requestSchema.safeParse(rawBody);
    if (!parseResult.success) {
      sendJson(res, 400, { error: 'Validation failed', details: parseResult.error.format() });
      return;
    }

    const body = parseResult.data;
    const optionsPayload = body.options || {};
    const defaultArgsOptions: LocalDefaultOmpArgsOptions = {
      thinking: optionsPayload.thinking,
      disableTools: optionsPayload.toolsEnabled === false,
      disableSkills: optionsPayload.skillsEnabled === false,
      skills: optionsPayload.skills,
      autoApprove: optionsPayload.autoApprove,
    };

    const defaultModel = env.OMP_RPC_MODEL || 'google-antigravity/gemini-3.5-flash:high';
    const model = optionsPayload.model || defaultModel;
    const initialArgs = buildDefaultOmpPrintArgs(model, defaultArgsOptions);

    try {
      let stdout: string;
      try {
        stdout = await runOmpCommand(body.prompt, initialArgs, { ...options, timeoutMs: optionsPayload.timeoutMs });
      } catch (cmdErr) {
        const cmdErrMessage = cmdErr instanceof Error ? cmdErr.message : String(cmdErr);
        const fallbackModel = optionsPayload.fallbackModel || env.OMP_RPC_FALLBACK_MODEL || 'gpt-5.4-mini';
        const isAuthError = /no api key found for (google|gemini)/i.test(cmdErrMessage);
        
        if (isAuthError && fallbackModel) {
          const fallbackArgs = buildDefaultOmpPrintArgs(fallbackModel, defaultArgsOptions);
          stdout = await runOmpCommand(body.prompt, fallbackArgs, { ...options, timeoutMs: optionsPayload.timeoutMs });
        } else {
          throw cmdErr;
        }
      }

      const brandPlan = parseOmpBrandPlanFromText(stdout);
      sendJson(res, 200, { brandPlan });
    } catch (err) {
      const redacted = redactError(err, {
        token: env.OMP_WORKER_TOKEN,
        prompt: body.prompt,
        requestBody: JSON.stringify(body),
        url: req.url,
      }, env);
      sendJson(res, 500, { error: redacted });
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
}

export function createOmpWorkerServer(options: OmpWorkerOptions = {}): http.Server {
  const server = http.createServer((req, res) => {
    handleOmpWorkerRequest(req, res, options).catch((err) => {
      if (!res.headersSent) {
        const env = options.env || process.env;
        const redacted = redactError(err, {
          token: env.OMP_WORKER_TOKEN,
          url: req.url,
        }, env);
        sendJson(res, 500, { error: redacted });
      }
    });
  });
  return server;
}

export async function startOmpWorkerServer(
  options: OmpWorkerOptions & { port?: number; host?: string } = {}
): Promise<{ host: string; port: number; server: http.Server }> {
  const env = options.env || process.env;
  const port = options.port !== undefined ? options.port : Number(env.PORT || 8788);
  const host = options.host !== undefined ? options.host : (env.HOST || '0.0.0.0');

  const server = createOmpWorkerServer(options);
  const { promise, resolve, reject } = Promise.withResolvers<{ host: string; port: number; server: http.Server }>();

  server.on('error', (err) => {
    reject(err);
  });

  server.listen(port, host, () => {
    resolve({ host, port, server });
  });

  return promise;
}
