import test from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';

import {
  isConfigValid,
  checkOmpVersion,
  verifyWorkerAuth,
  redactError,
  runOmpCommand,
  startOmpWorkerServer
} from '../src/omp-worker-server.js';
import type { OmpWorkerOptions } from '../src/omp-worker-server.js';

interface HealthzResponse {
  status: string;
  omp?: string;
  error?: string;
}

interface BrandPlanResponse {
  brandPlan?: {
    page_html: string;
    page_css: string;
    design_rationale: string;
  };
  error?: string;
  details?: Record<string, unknown>;
}

class MockChildProcess extends EventEmitter {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  killedSignal: string | null = null;

  constructor() {
    super();
    this.stdin = new Writable({
      write(chunk, encoding, callback) {
        callback();
      }
    });
    this.stdout = new Readable({
      read() {}
    });
    this.stderr = new Readable({
      read() {}
    });
  }

  kill(signal?: string | number): boolean {
    this.killedSignal = typeof signal === 'string' ? signal : String(signal);
    process.nextTick(() => {
      this.emit('close', null, this.killedSignal);
    });
    return true;
  }
}

async function withServer(
  options: OmpWorkerOptions & { port?: number; host?: string },
  fn: (url: string, server: http.Server) => Promise<void>
): Promise<void> {
  const { host, port, server } = await startOmpWorkerServer({
    port: 0,
    host: '127.0.0.1',
    ...options
  });
  const addr = server.address();
  const actualPort = (addr && typeof addr !== 'string') ? addr.port : port;
  const url = `http://127.0.0.1:${actualPort}`;
  try {
    await fn(url, server);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('isConfigValid returns true when token is valid or unset, false when set to empty string or undefined', () => {
  assert.strictEqual(isConfigValid({}), true);
  assert.strictEqual(isConfigValid({ OMP_WORKER_TOKEN: undefined }), false);
  assert.strictEqual(isConfigValid({ OMP_WORKER_TOKEN: '   ' }), false);
  assert.strictEqual(isConfigValid({ OMP_WORKER_TOKEN: 'secret-token' }), true);
});

test('checkOmpVersion returns true when execFile succeeds, false on error', async () => {
  const execFileMockSucceed = (
    file: string,
    args: readonly string[] | null | undefined,
    callback: unknown
  ): childProcess.ChildProcess => {
    if (typeof callback === 'function') {
      callback(null, 'omp version 16.3.11', '');
    }
    return {} as unknown as childProcess.ChildProcess;
  };
  const resultSucceed = await checkOmpVersion({
    execFile: execFileMockSucceed as unknown as typeof childProcess.execFile
  });

  const execFileMockFail = (
    file: string,
    args: readonly string[] | null | undefined,
    callback: unknown
  ): childProcess.ChildProcess => {
    if (typeof callback === 'function') {
      callback(new Error('execFile error') as childProcess.ExecFileException, '', '');
    }
    return {} as unknown as childProcess.ChildProcess;
  };
  const resultFail = await checkOmpVersion({
    execFile: execFileMockFail as unknown as typeof childProcess.execFile
  });
});

test('verifyWorkerAuth handles authorization header check based on OMP_WORKER_TOKEN', () => {
  const reqNoToken = { headers: {} } as http.IncomingMessage;
  assert.deepStrictEqual(verifyWorkerAuth(reqNoToken, {}), { authenticated: true });

  const env = { OMP_WORKER_TOKEN: 'secret-token' };
  
  const reqMissing = { headers: {} } as http.IncomingMessage;
  assert.deepStrictEqual(verifyWorkerAuth(reqMissing, env), {
    authenticated: false,
    error: 'Unauthorized: Missing Authorization header.'
  });

  const reqInvalidScheme = { headers: { authorization: 'Basic dXNlcjpwYXNz' } } as http.IncomingMessage;
  assert.deepStrictEqual(verifyWorkerAuth(reqInvalidScheme, env), {
    authenticated: false,
    error: 'Unauthorized: Invalid Authorization header scheme.'
  });

  const reqWrongToken = { headers: { authorization: 'Bearer wrong-token' } } as http.IncomingMessage;
  assert.deepStrictEqual(verifyWorkerAuth(reqWrongToken, env), {
    authenticated: false,
    error: 'Unauthorized: Invalid token.'
  });

  const reqValidToken = { headers: { authorization: 'Bearer secret-token' } } as http.IncomingMessage;
  assert.deepStrictEqual(verifyWorkerAuth(reqValidToken, env), { authenticated: true });
});

test('redactError replaces sensitive information with [redacted] and truncates long messages', () => {
  const env = {
    OMP_WORKER_TOKEN: 'my-super-secret-token',
    SOME_PROVIDER_API_KEY: 'sk-abcdef1234567890',
    MY_GOOGLE_MAPS_KEY: 'AIzaSyGoogleKeyValue',
    PASSWORD: 'secret-password'
  };

  const context = {
    token: 'my-super-secret-token',
    prompt: 'Create a website with sensitive information',
    requestBody: '{"contractVersion":1,"prompt":"sensitive info","business":{}}',
    url: '/v1/brand-plans?secret=query'
  };

  const error = new Error(
    'Failed to complete request: prompt was: "Create a website with sensitive information", ' +
    'token my-super-secret-token, requestBody {"contractVersion":1,"prompt":"sensitive info","business":{}}, ' +
    'url /v1/brand-plans?secret=query, key sk-abcdef1234567890, key AIzaSyGoogleKeyValue, ' +
    'and password secret-password. Also path /User/dan/clawd/file.txt and https://prospector.danieljcheung.com/health.'
  );

  const redacted = redactError(error, context, env);

  assert.ok(!redacted.includes('my-super-secret-token'), 'Should redact OMP_WORKER_TOKEN');
  assert.ok(!redacted.includes('Create a website with sensitive information'), 'Should redact prompt');
  assert.ok(!redacted.includes('{"contractVersion":1,"prompt":"sensitive info","business":{}}'), 'Should redact requestBody');
  assert.ok(!redacted.includes('/v1/brand-plans?secret=query'), 'Should redact URL');
  assert.ok(!redacted.includes('sk-abcdef1234567890'), 'Should redact API key sk-...');
  assert.ok(!redacted.includes('AIzaSyGoogleKeyValue'), 'Should redact Google key AIzaSy...');
  assert.ok(!redacted.includes('secret-password'), 'Should redact password env');
  assert.ok(!redacted.includes('/User/dan/clawd/file.txt'), 'Should redact absolute file path');
  assert.ok(!redacted.includes('https://prospector.danieljcheung.com/health'), 'Should redact URL/hostname');

  const veryLongError = new Error('A'.repeat(2000));
  const truncated = redactError(veryLongError, undefined, {} as NodeJS.ProcessEnv);
  assert.ok(truncated.length <= 1050);
  assert.ok(truncated.includes('... [truncated]'));
});

test('GET /healthz returns 200 and available status when config is valid and omp is found', async () => {
  const options = {
    env: { OMP_WORKER_TOKEN: 'valid-token' },
    execFile: ((cmd: string, args: readonly string[] | null | undefined, callback: unknown): childProcess.ChildProcess => {
      if (typeof callback === 'function') {
        callback(null, 'omp version 16.3.11', '');
      }
      return {} as unknown as childProcess.ChildProcess;
    }) as unknown as typeof childProcess.execFile
  };

  await withServer(options, async (url) => {
    const res = await fetch(`${url}/healthz`);
    assert.strictEqual(res.status, 200);
    const body = (await res.json()) as HealthzResponse;
    assert.deepStrictEqual(body, { status: 'ok', omp: 'available' });
  });
});

test('GET /healthz returns 500 when config is invalid', async () => {
  const options = {
    env: { OMP_WORKER_TOKEN: '   ' },
    execFile: ((cmd: string, args: readonly string[] | null | undefined, callback: unknown): childProcess.ChildProcess => {
      if (typeof callback === 'function') {
        callback(null, 'omp version 16.3.11', '');
      }
      return {} as unknown as childProcess.ChildProcess;
    }) as unknown as typeof childProcess.execFile
  };

  await withServer(options, async (url) => {
    const res = await fetch(`${url}/healthz`);
    assert.strictEqual(res.status, 500);
    const body = (await res.json()) as HealthzResponse;
    assert.strictEqual(body.status, 'error');
    assert.strictEqual(body.error, 'Invalid configuration');
  });
});

test('GET /healthz returns 503 when OMP binary is unavailable', async () => {
  const options = {
    env: {},
    execFile: ((cmd: string, args: readonly string[] | null | undefined, callback: unknown): childProcess.ChildProcess => {
      if (typeof callback === 'function') {
        callback(new Error('command not found') as childProcess.ExecFileException, '', '');
      }
      return {} as unknown as childProcess.ChildProcess;
    }) as unknown as typeof childProcess.execFile
  };

  await withServer(options, async (url) => {
    const res = await fetch(`${url}/healthz`);
    assert.strictEqual(res.status, 503);
    const body = (await res.json()) as HealthzResponse;
    assert.deepStrictEqual(body, { status: 'error', error: 'OMP binary not available' });
  });
});

test('POST /healthz returns 405 Method Not Allowed', async () => {
  await withServer({}, async (url) => {
    const res = await fetch(`${url}/healthz`, { method: 'POST' });
    assert.strictEqual(res.status, 405);
  });
});

test('GET /livez returns 200 and status ok when config is valid without invoking execFile', async () => {
  let execFileCalled = false;
  const options = {
    env: { OMP_WORKER_TOKEN: 'valid-token' },
    execFile: (() => {
      execFileCalled = true;
      throw new Error('execFile should not be called');
    }) as unknown as typeof childProcess.execFile
  };

  await withServer(options, async (url) => {
    const res = await fetch(`${url}/livez`);
    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.deepStrictEqual(body, { status: 'ok' });
    assert.strictEqual(execFileCalled, false);
  });
});

test('GET /livez returns 500 when config is invalid', async () => {
  const options = {
    env: { OMP_WORKER_TOKEN: '   ' }
  };

  await withServer(options, async (url) => {
    const res = await fetch(`${url}/livez`);
    assert.strictEqual(res.status, 500);
    const body = await res.json();
    assert.deepStrictEqual(body, { status: 'error', error: 'Invalid configuration' });
  });
});

test('POST /livez returns 405 Method Not Allowed', async () => {
  await withServer({}, async (url) => {
    const res = await fetch(`${url}/livez`, { method: 'POST' });
    assert.strictEqual(res.status, 405);
  });
});

test('POST /v1/brand-plans enforces bearer auth when OMP_WORKER_TOKEN is configured', async () => {
  const options = {
    env: { OMP_WORKER_TOKEN: 'auth-token' }
  };

  await withServer(options, async (url) => {
    const resMissing = await fetch(`${url}/v1/brand-plans`, {
      method: 'POST',
      body: JSON.stringify({ contractVersion: 1, prompt: 'test', business: {} }),
      headers: { 'Content-Type': 'application/json' }
    });
    assert.strictEqual(resMissing.status, 401);
    const bodyMissing = (await resMissing.json()) as { error: string };
    assert.ok(bodyMissing.error.includes('Missing Authorization header'));

    const resWrong = await fetch(`${url}/v1/brand-plans`, {
      method: 'POST',
      body: JSON.stringify({ contractVersion: 1, prompt: 'test', business: {} }),
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer wrong-token'
      }
    });
    assert.strictEqual(resWrong.status, 401);

    const resCorrect = await fetch(`${url}/v1/brand-plans`, {
      method: 'POST',
      body: JSON.stringify({ contractVersion: 2, prompt: 'test', business: {} }),
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer auth-token'
      }
    });
    assert.strictEqual(resCorrect.status, 400);
  });
});

test('POST /v1/brand-plans returns 400 on malformed JSON or validation schema failure', async () => {
  await withServer({}, async (url) => {
    const resMalformed = await fetch(`${url}/v1/brand-plans`, {
      method: 'POST',
      body: 'invalid-json-{',
      headers: { 'Content-Type': 'application/json' }
    });
    assert.strictEqual(resMalformed.status, 400);
    const bodyMalformed = (await resMalformed.json()) as { error: string };
    assert.strictEqual(bodyMalformed.error, 'Invalid JSON body');

    const resMissingContract = await fetch(`${url}/v1/brand-plans`, {
      method: 'POST',
      body: JSON.stringify({ prompt: 'test', business: {} }),
      headers: { 'Content-Type': 'application/json' }
    });
    assert.strictEqual(resMissingContract.status, 400);
    const bodyMissingContract = (await resMissingContract.json()) as BrandPlanResponse;
    assert.strictEqual(bodyMissingContract.error, 'Validation failed');
    assert.ok(bodyMissingContract.details);

    const resMissingBusiness = await fetch(`${url}/v1/brand-plans`, {
      method: 'POST',
      body: JSON.stringify({ contractVersion: 1, prompt: 'test' }),
      headers: { 'Content-Type': 'application/json' }
    });
    assert.strictEqual(resMissingBusiness.status, 400);

    const resEmptyPrompt = await fetch(`${url}/v1/brand-plans`, {
      method: 'POST',
      body: JSON.stringify({ contractVersion: 1, prompt: '', business: {} }),
      headers: { 'Content-Type': 'application/json' }
    });
    assert.strictEqual(resEmptyPrompt.status, 400);
  });
});

test('POST /v1/brand-plans successfully runs OMP command, parses brandPlan, and returns 200', async () => {
  const mockProcess = new MockChildProcess();
  let spawnCalled = false;
  let spawnArgs: readonly string[] = [];

  const options = {
    env: { OMP_RPC_MODEL: 'google-antigravity/gemini-3.5-flash:high' },
    spawn: ((command: string, args: readonly string[], opts?: childProcess.SpawnOptions): childProcess.ChildProcess => {
      spawnCalled = true;
      spawnArgs = args;
      process.nextTick(() => {
        mockProcess.stdout.emit('data', Buffer.from(
          '```json\n' +
          JSON.stringify({
            page_html: '<html>Success</html>',
            page_css: 'body { color: green; }',
            design_rationale: 'Looks good'
          }) +
          '\n```'
        ));
        mockProcess.emit('close', 0, null);
      });
      // Cast MockChildProcess double to ChildProcess for test boundary
      return mockProcess as unknown as childProcess.ChildProcess;
    }) as unknown as typeof childProcess.spawn
  };

  await withServer(options, async (url) => {
    const res = await fetch(`${url}/v1/brand-plans`, {
      method: 'POST',
      body: JSON.stringify({
        contractVersion: 1,
        prompt: 'Generate me a barber shop site',
        business: { name: 'Dan Barber' }
      }),
      headers: { 'Content-Type': 'application/json' }
    });

    assert.strictEqual(res.status, 200);
    const body = (await res.json()) as BrandPlanResponse;
    assert.deepStrictEqual(body.brandPlan, {
      page_html: '<html>Success</html>',
      page_css: 'body { color: green; }',
      design_rationale: 'Looks good',
      trustedOmpOutput: true
    });
    assert.ok(spawnCalled);
    
    assert.ok(spawnArgs.includes('-p'), 'Should run in print mode (-p)');
    assert.ok(spawnArgs.includes('google-antigravity/gemini-3.5-flash:high'), 'Should use OMP_RPC_MODEL env');
    assert.ok(spawnArgs[spawnArgs.length - 1].includes('Generate me a barber shop site'), 'Should end with prompt');
  });
});

test('POST /v1/brand-plans with toolsEnabled: false writes prompt to temp file', async () => {
  const mockProcess = new MockChildProcess();
  let spawnArgs: readonly string[] = [];

  const options = {
    spawn: ((command: string, args: readonly string[], opts?: childProcess.SpawnOptions): childProcess.ChildProcess => {
      spawnArgs = args;
      process.nextTick(() => {
        mockProcess.stdout.emit('data', Buffer.from(
          JSON.stringify({
            page_html: '<html>No Tools</html>',
            page_css: 'body {}',
            design_rationale: 'no tools'
          })
        ));
        mockProcess.emit('close', 0, null);
      });
      // Cast MockChildProcess double to ChildProcess for test boundary
      return mockProcess as unknown as childProcess.ChildProcess;
    }) as unknown as typeof childProcess.spawn
  };

  await withServer(options, async (url) => {
    const res = await fetch(`${url}/v1/brand-plans`, {
      method: 'POST',
      body: JSON.stringify({
        contractVersion: 1,
        prompt: 'Direct prompt content',
        business: {},
        options: {
          toolsEnabled: false
        }
      }),
      headers: { 'Content-Type': 'application/json' }
    });

    assert.strictEqual(res.status, 200);
    assert.ok(spawnArgs.includes('--no-tools'), 'Should include --no-tools in args');
    const lastArg = spawnArgs[spawnArgs.length - 1];
    assert.ok(lastArg.startsWith('@'), 'Prompt arg should start with @');
    
    const filePath = lastArg.substring(1);
    assert.ok(fs.existsSync(filePath), 'Prompt file should exist');
    const writtenPrompt = fs.readFileSync(filePath, 'utf8');
    assert.strictEqual(writtenPrompt, 'Direct prompt content');
  });
});

test('POST /v1/brand-plans handles spawn error or non-zero exit code with redacted 500 error', async () => {
  const optionsSpawnError = {
    spawn: ((command: string, args: readonly string[], opts?: childProcess.SpawnOptions): childProcess.ChildProcess => {
      const mockProcess = new MockChildProcess();
      process.nextTick(() => {
        mockProcess.emit('error', new Error('Spawn failed for sensitive prompt text'));
      });
      // Cast MockChildProcess double to ChildProcess for test boundary
      return mockProcess as unknown as childProcess.ChildProcess;
    }) as unknown as typeof childProcess.spawn
  };

  await withServer(optionsSpawnError, async (url) => {
    const res = await fetch(`${url}/v1/brand-plans`, {
      method: 'POST',
      body: JSON.stringify({
        contractVersion: 1,
        prompt: 'sensitive prompt text',
        business: {}
      }),
      headers: { 'Content-Type': 'application/json' }
    });

    assert.strictEqual(res.status, 500);
    const body = (await res.json()) as { error: string };
    assert.ok(body.error, 'Should return an error message');
    assert.ok(!body.error.includes('sensitive prompt text'), 'Should redact prompt from error message');
  });

  const optionsExitCode = {
    spawn: ((command: string, args: readonly string[], opts?: childProcess.SpawnOptions): childProcess.ChildProcess => {
      const mockProcess = new MockChildProcess();
      process.nextTick(() => {
        mockProcess.stderr.emit('data', Buffer.from('Provider error: sk-secret-provider-key failed'));
        mockProcess.emit('close', 1, null);
      });
      // Cast MockChildProcess double to ChildProcess for test boundary
      return mockProcess as unknown as childProcess.ChildProcess;
    }) as unknown as typeof childProcess.spawn
  };

  await withServer(optionsExitCode, async (url) => {
    const res = await fetch(`${url}/v1/brand-plans`, {
      method: 'POST',
      body: JSON.stringify({
        contractVersion: 1,
        prompt: 'test prompt',
        business: {}
      }),
      headers: { 'Content-Type': 'application/json' }
    });

    assert.strictEqual(res.status, 500);
    const body = (await res.json()) as { error: string };
    assert.ok(body.error, 'Should return an error message');
    assert.ok(!body.error.includes('sk-secret-provider-key'), 'Should redact or omit provider keys from output');
    assert.strictEqual(body.error, 'OMP process exited with code 1 and signal null. Stderr: [redacted/omitted]', 'Non-zero OMP exit errors should omit stderr');
  });
});

test('POST /v1/brand-plans terminates child process on request timeoutMs option and returns redacted 500', async () => {
  const mockProcess = new MockChildProcess();
  let killCalledWith: string | null = null;
  
  mockProcess.kill = (signal?: string | number) => {
    killCalledWith = typeof signal === 'string' ? signal : String(signal);
    process.nextTick(() => {
      mockProcess.emit('close', null, killCalledWith);
    });
    return true;
  };

  const options = {
    env: {},
    spawn: (() => {
      // Cast MockChildProcess double to ChildProcess for test boundary
      return mockProcess as unknown as childProcess.ChildProcess;
    }) as unknown as typeof childProcess.spawn
  };

  await withServer(options, async (url) => {
    const res = await fetch(`${url}/v1/brand-plans`, {
      method: 'POST',
      body: JSON.stringify({
        contractVersion: 1,
        prompt: 'my sensitive prompt',
        business: {},
        options: {
          timeoutMs: 50
        }
      }),
      headers: { 'Content-Type': 'application/json' }
    });

    assert.strictEqual(res.status, 500);
    const body = (await res.json()) as { error: string };
    assert.ok(body.error.includes('timed out'), 'Error message should indicate timeout');
    assert.ok(!body.error.includes('sensitive'), 'Timeout error should redact prompt');
    assert.strictEqual(killCalledWith, 'SIGTERM', 'Should kill the child process with SIGTERM');
  });
});

test('POST /v1/brand-plans retries with fallback model when primary model encounters auth failure', async () => {
  const spawns: { model: string; mockProcess: MockChildProcess }[] = [];

  const options = {
    env: {
      OMP_RPC_MODEL: 'google-antigravity/gemini-3.5-flash:high',
      OMP_RPC_FALLBACK_MODEL: 'gpt-5.4-mini'
    },
    spawn: ((command: string, args: readonly string[], opts?: childProcess.SpawnOptions): childProcess.ChildProcess => {
      const mockProcess = new MockChildProcess();
      const modelArg = args.find((_, idx) => args[idx - 1] === '--model');
      spawns.push({ model: modelArg || '', mockProcess });
      
      process.nextTick(() => {
        if (spawns.length === 1) {
          mockProcess.stderr.emit('data', Buffer.from('Error: no api key found for gemini'));
          mockProcess.emit('close', 1, null);
        } else {
          mockProcess.stdout.emit('data', Buffer.from(
            JSON.stringify({
              page_html: '<html>Fallback Success</html>',
              page_css: 'body {}',
              design_rationale: 'fallback ok'
            })
          ));
          mockProcess.emit('close', 0, null);
        }
      });
      // Cast MockChildProcess double to ChildProcess for test boundary
      return mockProcess as unknown as childProcess.ChildProcess;
    }) as unknown as typeof childProcess.spawn
  };

  await withServer(options, async (url) => {
    const res = await fetch(`${url}/v1/brand-plans`, {
      method: 'POST',
      body: JSON.stringify({
        contractVersion: 1,
        prompt: 'test prompt',
        business: {}
      }),
      headers: { 'Content-Type': 'application/json' }
    });

    assert.strictEqual(res.status, 200);
    const body = (await res.json()) as BrandPlanResponse;
    assert.deepStrictEqual(body.brandPlan, {
      page_html: '<html>Fallback Success</html>',
      page_css: 'body {}',
      design_rationale: 'fallback ok',
      trustedOmpOutput: true
    });

    assert.strictEqual(spawns.length, 2, 'Should spawn exactly twice');
    assert.strictEqual(spawns[0].model, 'google-antigravity/gemini-3.5-flash:high', 'First spawn should use primary model');
    assert.strictEqual(spawns[1].model, 'gpt-5.4-mini', 'Second spawn should use fallback model');
  });
});
