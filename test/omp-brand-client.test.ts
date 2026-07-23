import test from 'node:test';
import assert from 'node:assert';
import child_process from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { OmpBrandClient, OmpWorkerBrandClient, DEFAULT_OMP_MODEL, DEFAULT_OMP_FALLBACK_MODEL, buildDefaultOmpArgs, buildDefaultOmpPrintArgs, parseOmpBrandPlanFromText, buildOmpPrompt } from '../src/omp-brand-client.js';
import type { GenerateBrandPlanArgs } from '../src/brand-client.js';
import type { BrandInputBusiness } from '../src/llm-client.js';

// Define MockChildProcess to simulate the RPC subprocess
class MockChildProcess extends EventEmitter {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  killedSignal: string | null = null;
  writtenData = '';

  constructor() {
    super();
    const self = this;
    this.stdin = new Writable({
      write(chunk, encoding, callback) {
        self.writtenData += chunk.toString();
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

  kill(signal: string): boolean {
    this.killedSignal = signal;
    return true;
  }
}

test('OmpBrandClient defaults and configuration', () => {
  assert.strictEqual(DEFAULT_OMP_MODEL, 'google-antigravity/gemini-3.6-flash-high');
  const originalEnvCommand = process.env.OMP_RPC_COMMAND;
  const originalEnvArgs = process.env.OMP_RPC_ARGS;
  const originalEnvTimeout = process.env.OMP_GENERATION_TIMEOUT_MS;

  try {
    process.env.OMP_RPC_COMMAND = 'custom-omp';
    process.env.OMP_RPC_ARGS = '--arg1 value1';
    process.env.OMP_GENERATION_TIMEOUT_MS = '5000';

    const client = new OmpBrandClient();
    // Cast to read private configuration properties for testing validation
    const clientPrivates = client as unknown as {
      command: string;
      args: string[];
      timeout: number;
    };

    assert.strictEqual(clientPrivates.command, 'custom-omp');
    assert.deepStrictEqual(clientPrivates.args, ['--arg1', 'value1']);
    assert.strictEqual(clientPrivates.timeout, 5000);
  } finally {
    if (originalEnvCommand === undefined) {
      delete process.env.OMP_RPC_COMMAND;
    } else {
      process.env.OMP_RPC_COMMAND = originalEnvCommand;
    }
    if (originalEnvArgs === undefined) {
      delete process.env.OMP_RPC_ARGS;
    } else {
      process.env.OMP_RPC_ARGS = originalEnvArgs;
    }
    if (originalEnvTimeout === undefined) {
      delete process.env.OMP_GENERATION_TIMEOUT_MS;
    } else {
      process.env.OMP_GENERATION_TIMEOUT_MS = originalEnvTimeout;
    }
  }
});

test('OmpBrandClient fallback defaults when env vars are unset', () => {
  const originalEnvCommand = process.env.OMP_RPC_COMMAND;
  const originalEnvArgs = process.env.OMP_RPC_ARGS;

  try {
    delete process.env.OMP_RPC_COMMAND;
    delete process.env.OMP_RPC_ARGS;

    const client = new OmpBrandClient();
    const clientPrivates = client as unknown as {
      command: string;
      args: string[];
    };

    assert.strictEqual(clientPrivates.command, 'omp');
    assert.deepStrictEqual(clientPrivates.args, buildDefaultOmpArgs(DEFAULT_OMP_MODEL));
  } finally {
    if (originalEnvCommand === undefined) {
      delete process.env.OMP_RPC_COMMAND;
    } else {
      process.env.OMP_RPC_COMMAND = originalEnvCommand;
    }
    if (originalEnvArgs === undefined) {
      delete process.env.OMP_RPC_ARGS;
    } else {
      process.env.OMP_RPC_ARGS = originalEnvArgs;
    }
  }
});

test('OmpBrandClient supports preferred model and thinking env overrides without replacing safety args', () => {
  const originalEnvArgs = process.env.OMP_RPC_ARGS;
  const originalEnvModel = process.env.OMP_RPC_MODEL;
  const originalEnvThinking = process.env.OMP_RPC_THINKING;

  try {
    delete process.env.OMP_RPC_ARGS;
    process.env.OMP_RPC_MODEL = 'gpt-5.4';
    process.env.OMP_RPC_THINKING = 'low';

    const client = new OmpBrandClient();
    const clientPrivates = client as unknown as {
      args: string[];
      thinking: string | undefined;
    };

    assert.deepStrictEqual(clientPrivates.args, buildDefaultOmpArgs('gpt-5.4', 'low'));
    assert.strictEqual(clientPrivates.thinking, 'low');
  } finally {
    if (originalEnvArgs === undefined) {
      delete process.env.OMP_RPC_ARGS;
    } else {
      process.env.OMP_RPC_ARGS = originalEnvArgs;
    }
    if (originalEnvModel === undefined) {
      delete process.env.OMP_RPC_MODEL;
    } else {
      process.env.OMP_RPC_MODEL = originalEnvModel;
    }
    if (originalEnvThinking === undefined) {
      delete process.env.OMP_RPC_THINKING;
    } else {
      process.env.OMP_RPC_THINKING = originalEnvThinking;
    }
  }
});

test('OmpBrandClient print transport uses print args and preserves safety flags', () => {
  const originalEnvArgs = process.env.OMP_RPC_ARGS;
  const originalEnvModel = process.env.OMP_RPC_MODEL;
  const originalEnvThinking = process.env.OMP_RPC_THINKING;
  const originalEnvTransport = process.env.OMP_RPC_TRANSPORT;

  try {
    delete process.env.OMP_RPC_ARGS;
    process.env.OMP_RPC_MODEL = 'gpt-5.4';
    process.env.OMP_RPC_THINKING = 'low';
    process.env.OMP_RPC_TRANSPORT = 'print';

    const client = new OmpBrandClient();
    const clientPrivates = client as unknown as {
      args: string[];
      transport: 'rpc' | 'print';
    };

    assert.strictEqual(clientPrivates.transport, 'print');
    assert.deepStrictEqual(clientPrivates.args, buildDefaultOmpPrintArgs('gpt-5.4', 'low'));
    assert.ok(!clientPrivates.args.includes('--no-tools'));
    assert.ok(!clientPrivates.args.includes('--no-skills'));
    assert.ok(clientPrivates.args.includes('--skills'));
    assert.ok(clientPrivates.args.includes('design-taste-frontend'));
    assert.ok(clientPrivates.args.includes('--no-session'));
  } finally {
    if (originalEnvArgs === undefined) {
      delete process.env.OMP_RPC_ARGS;
    } else {
      process.env.OMP_RPC_ARGS = originalEnvArgs;
    }
    if (originalEnvModel === undefined) {
      delete process.env.OMP_RPC_MODEL;
    } else {
      process.env.OMP_RPC_MODEL = originalEnvModel;
    }
    if (originalEnvThinking === undefined) {
      delete process.env.OMP_RPC_THINKING;
    } else {
      process.env.OMP_RPC_THINKING = originalEnvThinking;
    }
    if (originalEnvTransport === undefined) {
      delete process.env.OMP_RPC_TRANSPORT;
    } else {
      process.env.OMP_RPC_TRANSPORT = originalEnvTransport;
    }
  }
});
test('OmpBrandClient supports OMP_RPC_DISABLE_TOOLS and OMP_RPC_DISABLE_SKILLS env vars', () => {
  const originalDisableTools = process.env.OMP_RPC_DISABLE_TOOLS;
  const originalDisableSkills = process.env.OMP_RPC_DISABLE_SKILLS;
  const originalEnvArgs = process.env.OMP_RPC_ARGS;

  try {
    delete process.env.OMP_RPC_ARGS;
    process.env.OMP_RPC_DISABLE_TOOLS = 'true';
    process.env.OMP_RPC_DISABLE_SKILLS = 'true';

    const client1 = new OmpBrandClient();
    const clientPrivates1 = client1 as unknown as { args: string[] };
    assert.ok(clientPrivates1.args.includes('--no-tools'));
    assert.ok(clientPrivates1.args.includes('--no-skills'));

    process.env.OMP_RPC_DISABLE_TOOLS = 'false';
    process.env.OMP_RPC_DISABLE_SKILLS = 'false';

    const client2 = new OmpBrandClient();
    const clientPrivates2 = client2 as unknown as { args: string[] };
    assert.ok(!clientPrivates2.args.includes('--no-tools'));
    assert.ok(!clientPrivates2.args.includes('--no-skills'));
  } finally {
    if (originalDisableTools === undefined) {
      delete process.env.OMP_RPC_DISABLE_TOOLS;
    } else {
      process.env.OMP_RPC_DISABLE_TOOLS = originalDisableTools;
    }
    if (originalDisableSkills === undefined) {
      delete process.env.OMP_RPC_DISABLE_SKILLS;
    } else {
      process.env.OMP_RPC_DISABLE_SKILLS = originalDisableSkills;
    }
    if (originalEnvArgs === undefined) {
      delete process.env.OMP_RPC_ARGS;
    } else {
      process.env.OMP_RPC_ARGS = originalEnvArgs;
    }
  }
});

test('OmpBrandClient defaults timeout to fifteen minutes', () => {
  const originalEnvTimeout = process.env.OMP_GENERATION_TIMEOUT_MS;

  try {
    delete process.env.OMP_GENERATION_TIMEOUT_MS;

    const client = new OmpBrandClient();
    const clientPrivates = client as unknown as {
      timeout: number;
    };

    assert.strictEqual(clientPrivates.timeout, 900000);
  } finally {
    if (originalEnvTimeout === undefined) {
      delete process.env.OMP_GENERATION_TIMEOUT_MS;
    } else {
      process.env.OMP_GENERATION_TIMEOUT_MS = originalEnvTimeout;
    }
  }
});

test('OmpBrandClient successful streaming generation', async (t) => {
  const mockProcess = new MockChildProcess();

  // Mock child_process.spawn
  const spawnMock = t.mock.method(child_process, 'spawn', () => {
    return mockProcess;
  });

  const client = new OmpBrandClient();

  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const progressEvents: Array<{ stage: string; message: string }> = [];
  const onProgress = (event: { stage: string; message: string }) => {
    progressEvents.push(event);
  };

  const promise = client.generateBrandPlan({ business, onProgress });

  // Simulate streaming output from process
  mockProcess.stdout.push(JSON.stringify({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'text_delta',
      delta: '```json\n{\n  "page_html": "<html></html>",\n'
    }
  }) + '\n');

  mockProcess.stdout.push(JSON.stringify({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'text_delta',
      delta: '  "page_css": "body {}",\n  "design_rationale": "rationale",\n  "page_js": "console.log();"\n}\n```'
    }
  }) + '\n');

  mockProcess.stdout.push(JSON.stringify({
    type: 'agent_end'
  }) + '\n');

  // Push EOF to close streams
  mockProcess.stdout.push(null);
  mockProcess.stderr.push(null);
  
  // Emit process close event to complete promise
  process.nextTick(() => {
    mockProcess.emit('close', 0, null);
  });

  const result = await promise;

  assert.strictEqual(spawnMock.mock.callCount(), 1);
  assert.strictEqual(result.page_html, '<html></html>');
  assert.strictEqual(result.page_css, 'body {}');
  assert.strictEqual(result.design_rationale, 'rationale');
  assert.strictEqual(result.page_js, 'console.log();');

  // Verify progress callbacks
  assert.ok(progressEvents.some(e => e.stage === 'strategy'));
  assert.ok(progressEvents.some(e => e.stage === 'composition'));
  assert.ok(progressEvents.some(e => e.stage === 'evaluation'));

  // Verify that the prompt sent to OMP RPC contains standalone browser JavaScript instruction and forbids __omp_shell
  assert.ok(mockProcess.writtenData.includes('__omp_shell'), 'Prompt text must mention __omp_shell');
  assert.ok(/standalone browser/i.test(mockProcess.writtenData), 'Prompt text must mention standalone browser JavaScript');
});

test('OmpBrandClient print transport parses final stdout without RPC frame stream', async (t) => {
  const originalEnvTransport = process.env.OMP_RPC_TRANSPORT;
  const originalEnvModel = process.env.OMP_RPC_MODEL;
  const originalEnvThinking = process.env.OMP_RPC_THINKING;
  const originalEnvArgs = process.env.OMP_RPC_ARGS;
  const mockProcess = new MockChildProcess();
  const spawnArgsList: string[][] = [];

  try {
    process.env.OMP_RPC_TRANSPORT = 'print';
    process.env.OMP_RPC_MODEL = 'gpt-5.4';
    process.env.OMP_RPC_THINKING = 'low';
    delete process.env.OMP_RPC_ARGS;

    t.mock.method(child_process, 'spawn', (_command: string, args: string[]) => {
      spawnArgsList.push(args);
      process.nextTick(() => {
        mockProcess.stdout.emit('data', Buffer.from(JSON.stringify({
          page_html: '<html>Print</html>',
          page_css: 'body { color: green; }',
          page_js: 'console.log("print");',
          design_rationale: 'print rationale'
        }) + '\n'));
        mockProcess.emit('close', 0, null);
      });
      return mockProcess;
    });

    const client = new OmpBrandClient();
    const business: BrandInputBusiness = {
      place_id: 'place_1',
      name: 'Test Business',
      category: 'nail salon',
      photoCandidates: []
    };

    const result = await client.generateBrandPlan({ business });

    assert.strictEqual(result.page_html, '<html>Print</html>');
    assert.strictEqual(result.page_css, 'body { color: green; }');
    assert.strictEqual(result.page_js, 'console.log("print");');
    assert.strictEqual(result.design_rationale, 'print rationale');
    assert.strictEqual(spawnArgsList.length, 1);
    assert.deepStrictEqual(spawnArgsList[0].slice(0, -1), buildDefaultOmpPrintArgs('gpt-5.4', 'low'));
    assert.ok(spawnArgsList[0].at(-1)?.includes('Business input JSON'), 'Should pass prompt text directly when tools are enabled');
  } finally {
    if (originalEnvTransport === undefined) {
      delete process.env.OMP_RPC_TRANSPORT;
    } else {
      process.env.OMP_RPC_TRANSPORT = originalEnvTransport;
    }
    if (originalEnvModel === undefined) {
      delete process.env.OMP_RPC_MODEL;
    } else {
      process.env.OMP_RPC_MODEL = originalEnvModel;
    }
    if (originalEnvThinking === undefined) {
      delete process.env.OMP_RPC_THINKING;
    } else {
      process.env.OMP_RPC_THINKING = originalEnvThinking;
    }
    if (originalEnvArgs === undefined) {
      delete process.env.OMP_RPC_ARGS;
    } else {
      process.env.OMP_RPC_ARGS = originalEnvArgs;
    }
  }
});

test('OmpBrandClient fallback get_last_assistant_text logic', async (t) => {
  const mockProcess = new MockChildProcess();

  t.mock.method(child_process, 'spawn', () => {
    return mockProcess;
  });

  // Track stdin writes to verify fallback command is sent
  const stdinWrites: string[] = [];
  mockProcess.stdin.write = (chunk: unknown): boolean => {
    stdinWrites.push(String(chunk));
    return true;
  };

  const client = new OmpBrandClient();
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const promise = client.generateBrandPlan({ business });

  // 1. Send invalid JSON in text_delta which fails initial parse on agent_end
  mockProcess.stdout.push(JSON.stringify({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'text_delta',
      delta: 'invalid json content...'
    }
  }) + '\n');

  mockProcess.stdout.push(JSON.stringify({
    type: 'agent_end'
  }) + '\n');

  // 2. Wait for stdin write of fallback command, then push response frame
  process.nextTick(() => {
    assert.ok(stdinWrites.some(w => w.includes('get_last_assistant_text')), 'Should request last assistant text on parse failure');
    
    mockProcess.stdout.push(JSON.stringify({
      type: 'response',
      command: 'get_last_assistant_text',
      data: {
        text: JSON.stringify({
          page_html: '<html>Fallback</html>',
          page_css: 'body { color: red; }',
          design_rationale: 'fallback rationale'
        })
      }
    }) + '\n');

    mockProcess.stdout.push(null);
    mockProcess.stderr.push(null);
    mockProcess.emit('close', 0, null);
  });

  const result = await promise;
  assert.strictEqual(result.page_html, '<html>Fallback</html>');
  assert.strictEqual(result.page_css, 'body { color: red; }');
  assert.strictEqual(result.design_rationale, 'fallback rationale');
});

test('OmpBrandClient resolves assistant text from OMP prompt lifecycle frames', async (t) => {
  const mockProcess = new MockChildProcess();
  t.mock.method(child_process, 'spawn', () => {
    return mockProcess;
  });

  const client = new OmpBrandClient();
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const promise = client.generateBrandPlan({ business });

  process.nextTick(() => {
    mockProcess.stdout.push(JSON.stringify({
      type: 'response',
      command: 'prompt',
      success: true
    }) + '\n');

    mockProcess.stdout.push(JSON.stringify({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'text_end',
        partial: {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                page_html: '<html>Prompt success</html>',
                page_css: 'body { color: blue; }',
                design_rationale: 'prompt success rationale'
              })
            }
          ]
        }
      },
      message: {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              page_html: '<html>Prompt success</html>',
              page_css: 'body { color: blue; }',
              design_rationale: 'prompt success rationale'
            })
          }
        ]
      }
    }) + '\n');

    mockProcess.stdout.push(JSON.stringify({
      type: 'agent_end'
    }) + '\n');
    mockProcess.stdout.push(null);
    mockProcess.stderr.push(null);
    mockProcess.emit('close', 0, null);
  });

  const result = await promise;
  assert.strictEqual(result.page_html, '<html>Prompt success</html>');
  assert.strictEqual(result.page_css, 'body { color: blue; }');
  assert.strictEqual(result.design_rationale, 'prompt success rationale');
});

test('OmpBrandClient parses prose-wrapped JSON from OMP lifecycle frames', async (t) => {
  const mockProcess = new MockChildProcess();
  t.mock.method(child_process, 'spawn', () => {
    return mockProcess;
  });

  const client = new OmpBrandClient();
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const promise = client.generateBrandPlan({ business });

  process.nextTick(() => {
    mockProcess.stdout.push(JSON.stringify({
      type: 'response',
      command: 'prompt',
      success: true
    }) + '\n');

    mockProcess.stdout.push(JSON.stringify({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'text_end',
        partial: {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: [
                JSON.stringify({ summary: true }),
                'The premium local business web design implementation is complete.',
                JSON.stringify({
                  page_html: '<html>Wrapped</html>',
                  page_css: '.wrapped { color: green; }',
                  page_js: 'const copy = "{not json}";',
                  design_rationale: 'wrapped rationale'
                }),
                'All required sections were generated.'
              ].join('\n\n')
            }
          ]
        }
      }
    }) + '\n');

    mockProcess.stdout.push(JSON.stringify({
      type: 'agent_end'
    }) + '\n');
    mockProcess.stdout.push(null);
    mockProcess.stderr.push(null);
    mockProcess.emit('close', 0, null);
  });

  const result = await promise;
  assert.strictEqual(result.page_html, '<html>Wrapped</html>');
  assert.strictEqual(result.page_css, '.wrapped { color: green; }');
  assert.strictEqual(result.page_js, 'const copy = "{not json}";');
  assert.strictEqual(result.design_rationale, 'wrapped rationale');
});

test('OmpBrandClient parses JSON after an unclosed fenced marker', async (t) => {
  const mockProcess = new MockChildProcess();
  t.mock.method(child_process, 'spawn', () => {
    return mockProcess;
  });

  const client = new OmpBrandClient();
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const promise = client.generateBrandPlan({ business });

  process.nextTick(() => {
    mockProcess.stdout.push(JSON.stringify({
      type: 'response',
      command: 'prompt',
      success: true
    }) + '\n');

    mockProcess.stdout.push(JSON.stringify({
      type: 'message_update',
      assistantMessageEvent: {
        type: 'text_end',
        partial: {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: [
                '```json',
                JSON.stringify({
                  page_html: '<html>Unclosed fence</html>',
                  page_css: '.unclosed { color: purple; }',
                  page_js: 'console.log("ok");',
                  design_rationale: 'unclosed fence rationale'
                })
              ].join('\n')
            }
          ]
        }
      }
    }) + '\n');

    mockProcess.stdout.push(JSON.stringify({
      type: 'agent_end'
    }) + '\n');
    mockProcess.stdout.push(null);
    mockProcess.stderr.push(null);
    mockProcess.emit('close', 0, null);
  });

  const result = await promise;
  assert.strictEqual(result.page_html, '<html>Unclosed fence</html>');
  assert.strictEqual(result.page_css, '.unclosed { color: purple; }');
  assert.strictEqual(result.page_js, 'console.log("ok");');
  assert.strictEqual(result.design_rationale, 'unclosed fence rationale');
});

test('OmpBrandClient process spawning failure', async (t) => {
  const mockProcess = new MockChildProcess();
  t.mock.method(child_process, 'spawn', () => {
    return mockProcess;
  });

  const client = new OmpBrandClient();
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const promise = client.generateBrandPlan({ business });

  // Simulate spawn error
  process.nextTick(() => {
    mockProcess.emit('error', new Error('Spawn error simulated'));
  });

  await assert.rejects(promise, /Spawn error simulated/);
});

test('OmpBrandClient exit with non-zero code failure', async (t) => {
  const mockProcess = new MockChildProcess();
  t.mock.method(child_process, 'spawn', () => {
    return mockProcess;
  });

  const client = new OmpBrandClient();
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const promise = client.generateBrandPlan({ business });

  process.nextTick(() => {
    mockProcess.stdout.push(null);
    mockProcess.stderr.push('Error: RPC process crashed');
    mockProcess.stderr.push(null);
    mockProcess.emit('close', 1, null);
  });

  await assert.rejects(promise, /OMP RPC process exited with code 1/);
});

test('OmpBrandClient fallback retry behavior on Google auth failure', async (t) => {
  const mockProcess1 = new MockChildProcess();
  const mockProcess2 = new MockChildProcess();

  const spawnArgsList: any[][] = [];
  const spawnMock = t.mock.method(child_process, 'spawn', (_command: string, args: string[], _options: unknown) => {
    spawnArgsList.push(args);
    if (spawnArgsList.length === 1) {
      return mockProcess1;
    }
    return mockProcess2;
  });

  const client = new OmpBrandClient();
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const progressEvents: Array<{ stage: string; message: string }> = [];
  const onProgress = (event: { stage: string; message: string }) => {
    progressEvents.push(event);
  };

  const promise = client.generateBrandPlan({ business, onProgress });

  // 1. Simulate process 1 failing because of Google auth issue
  process.nextTick(() => {
    mockProcess1.stdout.push(JSON.stringify({
      type: 'response',
      command: 'prompt',
      success: false,
      error: 'No API key found for google'
    }) + '\n');
    mockProcess1.stdout.push(null);
    mockProcess1.stderr.push(null);
    mockProcess1.emit('close', 1, null);
  });

  // 2. Process 2 should be spawned with fallback args and succeed
  process.nextTick(() => {
    const checkAndPush = () => {
      if (spawnArgsList.length < 2) {
        setTimeout(checkAndPush, 10);
        return;
      }
      mockProcess2.stdout.push(JSON.stringify({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'text_delta',
          delta: '```json\n{\n  "page_html": "<html>Fallback success</html>",\n'
        }
      }) + '\n');
      mockProcess2.stdout.push(JSON.stringify({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'text_delta',
          delta: '  "page_css": "body {}",\n  "design_rationale": "rationale",\n  "page_js": "console.log();"\n}\n```'
        }
      }) + '\n');
      mockProcess2.stdout.push(JSON.stringify({
        type: 'agent_end'
      }) + '\n');
      mockProcess2.stdout.push(null);
      mockProcess2.stderr.push(null);
      mockProcess2.emit('close', 0, null);
    };
    checkAndPush();
  });

  const result = await promise;

  assert.strictEqual(spawnMock.mock.callCount(), 2);
  // Verify first attempt args
  assert.deepStrictEqual(spawnArgsList[0], buildDefaultOmpArgs(DEFAULT_OMP_MODEL));
  // Verify retry attempt args
  assert.deepStrictEqual(spawnArgsList[1], buildDefaultOmpArgs(DEFAULT_OMP_FALLBACK_MODEL));

  assert.strictEqual(result.page_html, '<html>Fallback success</html>');

  // Verify progress callbacks reported fallback retry
  assert.ok(progressEvents.some(e => e.message.includes('auth failed; retrying with fallback model')));
});

test('OmpBrandClient fallback retry behavior on Gemini auth failure', async (t) => {
  const mockProcess1 = new MockChildProcess();
  const mockProcess2 = new MockChildProcess();

  const spawnArgsList: any[][] = [];
  const spawnMock = t.mock.method(child_process, 'spawn', (_command: string, args: string[], _options: unknown) => {
    spawnArgsList.push(args);
    if (spawnArgsList.length === 1) {
      return mockProcess1;
    }
    return mockProcess2;
  });

  const client = new OmpBrandClient();
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const progressEvents: Array<{ stage: string; message: string }> = [];
  const onProgress = (event: { stage: string; message: string }) => {
    progressEvents.push(event);
  };

  const promise = client.generateBrandPlan({ business, onProgress });

  // 1. Simulate process 1 failing because of Gemini auth issue
  process.nextTick(() => {
    mockProcess1.stdout.push(JSON.stringify({
      type: 'response',
      command: 'prompt',
      success: false,
      error: 'No API key found for gemini'
    }) + '\n');
    mockProcess1.stdout.push(null);
    mockProcess1.stderr.push(null);
    mockProcess1.emit('close', 1, null);
  });

  // 2. Process 2 should be spawned with fallback args and succeed
  process.nextTick(() => {
    const checkAndPush = () => {
      if (spawnArgsList.length < 2) {
        setTimeout(checkAndPush, 10);
        return;
      }
      mockProcess2.stdout.push(JSON.stringify({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'text_delta',
          delta: '```json\n{\n  "page_html": "<html>Fallback Gemini success</html>",\n'
        }
      }) + '\n');
      mockProcess2.stdout.push(JSON.stringify({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'text_delta',
          delta: '  "page_css": "body {}",\n  "design_rationale": "rationale",\n  "page_js": "console.log();"\n}\n```'
        }
      }) + '\n');
      mockProcess2.stdout.push(JSON.stringify({
        type: 'agent_end'
      }) + '\n');
      mockProcess2.stdout.push(null);
      mockProcess2.stderr.push(null);
      mockProcess2.emit('close', 0, null);
    };
    checkAndPush();
  });

  const result = await promise;

  assert.strictEqual(spawnMock.mock.callCount(), 2);
  // Verify first attempt args
  assert.deepStrictEqual(spawnArgsList[0], buildDefaultOmpArgs(DEFAULT_OMP_MODEL));
  // Verify retry attempt args
  assert.deepStrictEqual(spawnArgsList[1], buildDefaultOmpArgs(DEFAULT_OMP_FALLBACK_MODEL));

  assert.strictEqual(result.page_html, '<html>Fallback Gemini success</html>');

  // Verify progress callbacks reported fallback retry
  assert.ok(progressEvents.some(e => e.message.includes('auth failed; retrying with fallback model')));
});

test('OmpBrandClient manual OMP_RPC_ARGS disables fallback', async (t) => {
  const originalEnvArgs = process.env.OMP_RPC_ARGS;
  process.env.OMP_RPC_ARGS = '--mode rpc --model google-antigravity/gemini-3.5-flash:high';

  try {
    const mockProcess = new MockChildProcess();
    const spawnArgsList: any[][] = [];
    const spawnMock = t.mock.method(child_process, 'spawn', (_command: string, args: string[], _options: unknown) => {
      spawnArgsList.push(args);
      return mockProcess;
    });

    const client = new OmpBrandClient();
    const business: BrandInputBusiness = {
      place_id: 'place_1',
      name: 'Test Business',
      category: 'nail salon',
      photoCandidates: []
    };

    const promise = client.generateBrandPlan({ business });

    // Simulate process failing because of Google auth issue
    process.nextTick(() => {
      mockProcess.stdout.push(JSON.stringify({
        type: 'response',
        command: 'prompt',
        success: false,
        error: 'No API key found for google'
      }) + '\n');
      mockProcess.stdout.push(null);
      mockProcess.stderr.push(null);
      mockProcess.emit('close', 1, null);
    });

    await assert.rejects(promise, /OMP RPC prompt failed: No API key found for google/);

    // Verify only 1 spawn attempt was made (no retry)
    assert.strictEqual(spawnMock.mock.callCount(), 1);
    assert.deepStrictEqual(spawnArgsList[0], ['--mode', 'rpc', '--model', 'google-antigravity/gemini-3.5-flash:high']);
  } finally {
    if (originalEnvArgs === undefined) {
      delete process.env.OMP_RPC_ARGS;
    } else {
      process.env.OMP_RPC_ARGS = originalEnvArgs;
    }
  }
});

test('OmpBrandClient manual OMP_RPC_ARGS allows fallback when force fallback env var is set', async (t) => {
  const originalEnvArgs = process.env.OMP_RPC_ARGS;
  const originalEnvForce = process.env.OMP_RPC_FORCE_FALLBACK;
  process.env.OMP_RPC_ARGS = '--mode rpc --model google-antigravity/gemini-3.5-flash:high';
  process.env.OMP_RPC_FORCE_FALLBACK = 'true';

  try {
    const mockProcess1 = new MockChildProcess();
    const mockProcess2 = new MockChildProcess();

    const spawnArgsList: any[][] = [];
    const spawnMock = t.mock.method(child_process, 'spawn', (_command: string, args: string[], _options: unknown) => {
      spawnArgsList.push(args);
      if (spawnArgsList.length === 1) {
        return mockProcess1;
      }
      return mockProcess2;
    });

    const client = new OmpBrandClient();
    const business: BrandInputBusiness = {
      place_id: 'place_1',
      name: 'Test Business',
      category: 'nail salon',
      photoCandidates: []
    };

    const promise = client.generateBrandPlan({ business });

    // 1. Simulate process 1 failing because of Google auth issue
    process.nextTick(() => {
      mockProcess1.stdout.push(JSON.stringify({
        type: 'response',
        command: 'prompt',
        success: false,
        error: 'No API key found for google'
      }) + '\n');
      mockProcess1.stdout.push(null);
      mockProcess1.stderr.push(null);
      mockProcess1.emit('close', 1, null);
    });

    // 2. Process 2 should be spawned with fallback args and succeed
    process.nextTick(() => {
      const checkAndPush = () => {
        if (spawnArgsList.length < 2) {
          setTimeout(checkAndPush, 10);
          return;
        }
        mockProcess2.stdout.push(JSON.stringify({
          type: 'message_update',
          assistantMessageEvent: {
            type: 'text_delta',
            delta: '```json\n{\n  "page_html": "<html>Fallback success optin</html>",\n'
          }
        }) + '\n');
        mockProcess2.stdout.push(JSON.stringify({
          type: 'message_update',
          assistantMessageEvent: {
            type: 'text_delta',
            delta: '  "page_css": "body {}",\n  "design_rationale": "rationale",\n  "page_js": "console.log();"\n}\n```'
          }
        }) + '\n');
        mockProcess2.stdout.push(JSON.stringify({
          type: 'agent_end'
        }) + '\n');
        mockProcess2.stdout.push(null);
        mockProcess2.stderr.push(null);
        mockProcess2.emit('close', 0, null);
      };
      checkAndPush();
    });

    const result = await promise;

    assert.strictEqual(spawnMock.mock.callCount(), 2);
    // Verify first attempt args
    assert.deepStrictEqual(spawnArgsList[0], ['--mode', 'rpc', '--model', 'google-antigravity/gemini-3.5-flash:high']);
    // Verify retry attempt args
    assert.deepStrictEqual(spawnArgsList[1], buildDefaultOmpArgs(DEFAULT_OMP_FALLBACK_MODEL));

    assert.strictEqual(result.page_html, '<html>Fallback success optin</html>');
  } finally {
    if (originalEnvArgs === undefined) {
      delete process.env.OMP_RPC_ARGS;
    } else {
      process.env.OMP_RPC_ARGS = originalEnvArgs;
    }
    if (originalEnvForce === undefined) {
      delete process.env.OMP_RPC_FORCE_FALLBACK;
    } else {
      process.env.OMP_RPC_FORCE_FALLBACK = originalEnvForce;
    }
  }
});

test('OmpBrandClient logs diagnostics safely without system prompt secrets', async (t) => {
  const logCalls: any[][] = [];
  t.mock.method(console, 'log', (...args: any[]) => {
    logCalls.push(args);
  });

  const mockProcess = new MockChildProcess();
  t.mock.method(child_process, 'spawn', () => {
    return mockProcess;
  });

  const client = new OmpBrandClient();
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const promise = client.generateBrandPlan({ business });

  mockProcess.stdout.push(JSON.stringify({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'text_delta',
      delta: '```json\n{\n  "page_html": "<html></html>",\n'
    }
  }) + '\n');

  mockProcess.stdout.push(JSON.stringify({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'text_delta',
      delta: '  "page_css": "body {}",\n  "design_rationale": "rationale",\n  "page_js": "console.log();"\n}\n```'
    }
  }) + '\n');

  mockProcess.stdout.push(JSON.stringify({
    type: 'agent_end'
  }) + '\n');

  mockProcess.stdout.push(null);
  mockProcess.stderr.push(null);

  process.nextTick(() => {
    mockProcess.emit('close', 0, null);
  });

  await promise;

  // Verify log calls
  const logStrings = logCalls.map(args => args.join(' '));
  
  // Verify start log is present
  const startLog = logStrings.find(l => l.includes('OMP RPC spawn start'));
  assert.ok(startLog, 'Should contain spawn start log');
  assert.ok(startLog.includes('command='), 'Start log should contain command');
  assert.ok(startLog.includes('args='), 'Start log should contain args');
  assert.ok(startLog.includes('timeout='), 'Start log should contain timeout');
  assert.ok(startLog.includes('requestId='), 'Start log should contain requestId');

  // Verify args sanitization (should contain [REDACTED] instead of the system prompt)
  assert.ok(startLog.includes('[REDACTED]'), 'System prompt in arguments should be redacted');
  assert.ok(!startLog.includes('premium local business web design agent'), 'Start log should not contain system prompt content');

  // Verify close log is present
  const closeLog = logStrings.find(l => l.includes('OMP RPC close'));
  assert.ok(closeLog, 'Should contain close log');
  assert.ok(closeLog.includes('code=0'), 'Close log should contain code=0');
  assert.ok(closeLog.includes('stdoutBytes='), 'Close log should contain stdoutBytes');
  assert.ok(closeLog.includes('stderrBytes='), 'Close log should contain stderrBytes');
  assert.ok(closeLog.includes('duration='), 'Close log should contain duration');

  // Ensure prompt text is not logged anywhere
  for (const logLine of logStrings) {
    assert.strictEqual(logLine.includes('You are a premium local business web design agent'), false, 'Should not log prompt text');
    assert.strictEqual(logLine.includes(String(business.name)), false, 'Should not log business payload');
  }
});

test('OmpBrandClient logs parse fallback request when parsing fails initially', async (t) => {
  const logCalls: any[][] = [];
  t.mock.method(console, 'log', (...args: any[]) => {
    logCalls.push(args);
  });

  const mockProcess = new MockChildProcess();
  t.mock.method(child_process, 'spawn', () => {
    return mockProcess;
  });

  const client = new OmpBrandClient();
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const promise = client.generateBrandPlan({ business });

  // 1. Send invalid JSON in text_delta which fails initial parse on agent_end
  mockProcess.stdout.push(JSON.stringify({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'text_delta',
      delta: 'invalid json content...'
    }
  }) + '\n');

  mockProcess.stdout.push(JSON.stringify({
    type: 'agent_end'
  }) + '\n');

  // 2. Wait for stdin write of fallback command, then push response frame
  process.nextTick(() => {
    mockProcess.stdout.push(JSON.stringify({
      type: 'response',
      command: 'get_last_assistant_text',
      data: {
        text: JSON.stringify({
          page_html: '<html>Fallback</html>',
          page_css: 'body { color: red; }',
          design_rationale: 'fallback rationale'
        })
      }
    }) + '\n');

    mockProcess.stdout.push(null);
    mockProcess.stderr.push(null);
    mockProcess.emit('close', 0, null);
  });

  await promise;

  const logStrings = logCalls.map(args => args.join(' '));
  const fallbackLog = logStrings.find(l => l.includes('parse fallback request'));
  assert.ok(fallbackLog, 'Should contain parse fallback request log');
  assert.ok(fallbackLog.includes('error='), 'Fallback log should contain parse error details');
  
  // Verify stdin writes were logged
  const promptWriteLog = logStrings.find(l => l.includes('stdin write') && l.includes('type=prompt'));
  const fallbackWriteLog = logStrings.find(l => l.includes('stdin write') && l.includes('type=get_last_assistant_text'));
  assert.ok(promptWriteLog, 'Should log prompt stdin write');
  assert.ok(fallbackWriteLog, 'Should log get_last_assistant_text stdin write');
});

test('OmpBrandClient logs spawn error on spawn failure', async (t) => {
  const logCalls: any[][] = [];
  t.mock.method(console, 'log', (...args: any[]) => {
    logCalls.push(args);
  });

  const mockProcess = new MockChildProcess();
  t.mock.method(child_process, 'spawn', () => {
    return mockProcess;
  });

  const client = new OmpBrandClient();
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const promise = client.generateBrandPlan({ business });

  process.nextTick(() => {
    mockProcess.emit('error', new Error('Spawn error simulated'));
  });

  await assert.rejects(promise, /Spawn error simulated/);

  const logStrings = logCalls.map(args => args.join(' '));
  const spawnErrorLog = logStrings.find(l => l.includes('spawn error'));
  assert.ok(spawnErrorLog, 'Should contain spawn error log');
  assert.ok(spawnErrorLog.includes('Spawn error simulated'), 'Spawn error log should contain the message');
});

test('OmpBrandClient logs prompt failure on response failure', async (t) => {
  const logCalls: any[][] = [];
  t.mock.method(console, 'log', (...args: any[]) => {
    logCalls.push(args);
  });

  const mockProcess = new MockChildProcess();
  t.mock.method(child_process, 'spawn', () => {
    return mockProcess;
  });

  const client = new OmpBrandClient();
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const promise = client.generateBrandPlan({ business });

  process.nextTick(() => {
    mockProcess.stdout.push(JSON.stringify({
      type: 'response',
      command: 'prompt',
      success: false,
      error: 'Simulated prompt failure'
    }) + '\n');
    mockProcess.stdout.push(null);
    mockProcess.stderr.push(null);
    mockProcess.emit('close', 1, null);
  });

  await assert.rejects(promise, /OMP RPC prompt failed/);

  const logStrings = logCalls.map(args => args.join(' '));
  const promptFailureLog = logStrings.find(l => l.includes('prompt failure'));
  assert.ok(promptFailureLog, 'Should contain prompt failure log');
  assert.ok(promptFailureLog.includes('Simulated prompt failure'), 'Prompt failure log should contain error message');
});

test('OmpBrandClient logs timeout on timeout error', async (t) => {
  const logCalls: any[][] = [];
  t.mock.method(console, 'log', (...args: any[]) => {
    logCalls.push(args);
  });

  const mockProcess = new MockChildProcess();
  t.mock.method(child_process, 'spawn', () => {
    return mockProcess;
  });

  const originalTimeout = process.env.OMP_GENERATION_TIMEOUT_MS;
  process.env.OMP_GENERATION_TIMEOUT_MS = '10'; // 10ms

  try {
    const client = new OmpBrandClient();
    const business: BrandInputBusiness = {
      place_id: 'place_1',
      name: 'Test Business',
      category: 'nail salon',
      photoCandidates: []
    };

    const promise = client.generateBrandPlan({ business });

    await assert.rejects(promise, /OMP RPC process timed out/);

    const logStrings = logCalls.map(args => args.join(' '));
    const timeoutLog = logStrings.find(l => l.includes('OMP RPC timeout'));
    assert.ok(timeoutLog, 'Should contain timeout log');
    assert.ok(timeoutLog.includes('process timed out after 10ms'), 'Timeout log should contain duration details');
  } finally {
    if (originalTimeout === undefined) {
      delete process.env.OMP_GENERATION_TIMEOUT_MS;
    } else {
      process.env.OMP_GENERATION_TIMEOUT_MS = originalTimeout;
    }
  }
});


test('OmpBrandClient sanitizes process environment for spawned OMP child process (RPC and print)', async (t) => {
  const originalEnv = { ...process.env };

  // Set up both secret and innocuous env vars
  process.env.GOOGLE_MAPS_API_KEY = 'secret-maps-key';
  process.env.GOOGLE_API_KEY = 'secret-google-key';
  process.env.GEMINI_API_KEY = 'secret-gemini-key';
  process.env.OPENAI_API_KEY = 'secret-openai-key';
  process.env.ANTHROPIC_API_KEY = 'secret-anthropic-key';
  process.env.SOME_INNOCUOUS_VAR = 'innocuous-value';

  try {
    const mockProcess1 = new MockChildProcess();
    const mockProcess2 = new MockChildProcess();
    let spawnedEnv: NodeJS.ProcessEnv | undefined = undefined;
    let spawnCount = 0;

    t.mock.method(child_process, 'spawn', (_command: string, _args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
      spawnedEnv = options?.env;
      spawnCount++;
      return spawnCount === 1 ? mockProcess1 : mockProcess2;
    });

    const client = new OmpBrandClient();
    const business: BrandInputBusiness = {
      place_id: 'place_1',
      name: 'Test Business',
      category: 'nail salon',
      photoCandidates: []
    };

    // Trigger RPC generation
    const promise = client.generateBrandPlan({ business });

    // Instantly simulate output to resolve the generation
    process.nextTick(() => {
      mockProcess1.stdout.push(JSON.stringify({
        type: 'message_update',
        assistantMessageEvent: {
          type: 'text_delta',
          delta: '```json\n{\n  "page_html": "<html></html>",\n  "page_css": "body {}",\n  "design_rationale": "rationale"\n}\n```'
        }
      }) + '\n');
      mockProcess1.stdout.push(JSON.stringify({ type: 'agent_end' }) + '\n');
      mockProcess1.stdout.push(null);
      mockProcess1.stderr.push(null);
      mockProcess1.emit('close', 0, null);
    });

    await promise;

    // Cast to work around control flow type narrowing limitations
    const rpcEnv = spawnedEnv as unknown as Record<string, string | undefined>;
    assert.ok(rpcEnv, 'Should have spawned with an environment');
    assert.strictEqual(rpcEnv.GOOGLE_MAPS_API_KEY, undefined);
    assert.strictEqual(rpcEnv.GOOGLE_API_KEY, undefined);
    assert.strictEqual(rpcEnv.GEMINI_API_KEY, undefined);
    assert.strictEqual(rpcEnv.OPENAI_API_KEY, undefined);
    assert.strictEqual(rpcEnv.ANTHROPIC_API_KEY, undefined);
    assert.strictEqual(rpcEnv.SOME_INNOCUOUS_VAR, 'innocuous-value');

    // Reset spawnedEnv and mock print transport
    spawnedEnv = undefined;
    
    // Switch to print transport using environment variable overrides
    process.env.OMP_RPC_TRANSPORT = 'print';
    const printClient = new OmpBrandClient();
    
    const printPromise = printClient.generateBrandPlan({ business });
    process.nextTick(() => {
      mockProcess2.stdout.push('```json\n{\n  "page_html": "<html></html>",\n  "page_css": "body {}",\n  "design_rationale": "rationale"\n}\n```');
      mockProcess2.stdout.push(null);
      mockProcess2.stderr.push(null);
      mockProcess2.emit('close', 0, null);
    });

    await printPromise;

    // Cast to work around control flow type narrowing limitations
    const printEnv = spawnedEnv as unknown as Record<string, string | undefined>;
    assert.ok(printEnv, 'Should have spawned with an environment');
    assert.strictEqual(printEnv.GOOGLE_MAPS_API_KEY, undefined);
    assert.strictEqual(printEnv.GOOGLE_API_KEY, undefined);
    assert.strictEqual(printEnv.GEMINI_API_KEY, undefined);
    assert.strictEqual(printEnv.OPENAI_API_KEY, undefined);
    assert.strictEqual(printEnv.ANTHROPIC_API_KEY, undefined);
    assert.strictEqual(printEnv.SOME_INNOCUOUS_VAR, 'innocuous-value');

  } finally {
    // Restore original environment
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    for (const [key, val] of Object.entries(originalEnv)) {
      process.env[key] = val;
    }
  }
});

test('OmpWorkerBrandClient successful generation', async (t) => {
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const fetchFn = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input.toString();
    assert.strictEqual(url, 'http://worker.local/v1/brand-plans');
    assert.strictEqual(init?.method, 'POST');
    
    const headers = init?.headers as Record<string, string>;
    assert.strictEqual(headers['Content-Type'], 'application/json');
    assert.strictEqual(headers['Authorization'], 'Bearer test-token');
    assert.ok(headers['X-Request-Id']);

    const body = JSON.parse(init?.body as string);
    assert.strictEqual(body.contractVersion, 1);
    assert.strictEqual(body.requestId, headers['X-Request-Id']);
    assert.strictEqual(body.prompt.includes('design_rationale'), true);
    assert.strictEqual(body.business.name, 'Test Business');
    assert.strictEqual(body.options.model, 'gemini-1.5-pro');
    assert.strictEqual(body.options.toolsEnabled, true);
    assert.strictEqual(body.placeholders.googleMapsBrowserApiKey, '__GOOGLE_MAPS_BROWSER_API_KEY__');

    return {
      ok: true,
      status: 200,
      json: async () => ({
        requestId: body.requestId,
        brandPlan: {
          page_html: '<html></html>',
          page_css: 'body {}',
          design_rationale: 'rationale'
        }
      })
    } as unknown as Response;
  };

  const env = {
    OMP_WORKER_URL: 'http://worker.local',
    OMP_WORKER_TOKEN: 'test-token',
    OMP_RPC_MODEL: 'gemini-1.5-pro',
  };

  const client = new OmpWorkerBrandClient({ env, fetchFn });
  const result = await client.generateBrandPlan({ business });

  assert.strictEqual(result.page_html, '<html></html>');
  assert.strictEqual(result.page_css, 'body {}');
  assert.strictEqual(result.design_rationale, 'rationale');
  assert.strictEqual(result.trustedOmpOutput, true);
});

test('OmpWorkerBrandClient validation failure rejects with validation message', async (t) => {
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  // case A: missing brandPlan
  const fetchFnMissingPlan = async (): Promise<Response> => {
    return {
      ok: true,
      status: 200,
      json: async () => ({})
    } as unknown as Response;
  };

  const clientA = new OmpWorkerBrandClient({
    env: { OMP_WORKER_URL: 'http://worker.local' },
    fetchFn: fetchFnMissingPlan
  });
  await assert.rejects(clientA.generateBrandPlan({ business }), /Parsed JSON does not contain required/i);

  // case B: missing required fields in brandPlan (e.g. missing page_html)
  const fetchFnMissingFields = async (): Promise<Response> => {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        brandPlan: {
          page_css: 'body {}',
          design_rationale: 'rationale'
        }
      })
    } as unknown as Response;
  };

  const clientB = new OmpWorkerBrandClient({
    env: { OMP_WORKER_URL: 'http://worker.local' },
    fetchFn: fetchFnMissingFields
  });
  await assert.rejects(clientB.generateBrandPlan({ business }), /Parsed JSON does not contain required/i);
});

test('OmpWorkerBrandClient non-2xx error rejects without leaking URL or token', async (t) => {
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const fetchFnError = async (): Promise<Response> => {
    const encoder = new TextEncoder();
    const errorJson = JSON.stringify({ error: { message: 'Failed to generate plan because of API limit' } });
    const chunk = encoder.encode(errorJson);
    
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(chunk);
        controller.close();
      }
    });

    return {
      ok: false,
      status: 500,
      body: stream
    } as unknown as Response;
  };

  const client = new OmpWorkerBrandClient({
    env: {
      OMP_WORKER_URL: 'http://worker.local/v1/brand-plans?secret=secret_url_param',
      OMP_WORKER_TOKEN: 'super-secret-token'
    },
    fetchFn: fetchFnError
  });

  const promise = client.generateBrandPlan({ business });
  await assert.rejects(promise, (err: Error) => {
    assert.strictEqual(err.message.includes('http://worker.local'), false);
    assert.strictEqual(err.message.includes('super-secret-token'), false);
    assert.strictEqual(err.message.includes('secret_url_param'), false);
    assert.strictEqual(err.message.includes('Failed to generate plan because of API limit'), true);
    return true;
  });
});

test('OmpWorkerBrandClient timeout rejects with request timed out', async (t) => {
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const fetchFnTimeout = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    await new Promise<void>((resolve, reject) => {
      if (init?.signal?.aborted) {
        return reject(new DOMException('Aborted', 'AbortError'));
      }
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      });
    });
    throw new Error('Should not reach here');
  };

  const client = new OmpWorkerBrandClient({
    env: {
      OMP_WORKER_URL: 'http://worker.local',
      OMP_GENERATION_TIMEOUT_MS: '10'
    },
    fetchFn: fetchFnTimeout
  });

  const promise = client.generateBrandPlan({ business });
  await assert.rejects(promise, /OMP worker request timed out after 10ms/);
});

test('parseOmpBrandPlanFromText accepts a fully escaped JSON object body', () => {
  const text = '{\\"page_html\\":\\"<div class=\\\\\\"hero\\\\\\\">Hello</div>\\",\\"page_css\\":\\"some-css\\",\\"page_js\\":\\"const msg = \\\\\\\"Hello \\\\\\\\\\\\\\\"world\\\\\\\\\\\\\\\"\\\\\\\";\\",\\"design_rationale\\":\\"some-rationale\\"}';
  const result = parseOmpBrandPlanFromText(text);
  assert.strictEqual(result.page_html, '<div class="hero">Hello</div>');
  assert.strictEqual(result.page_css, 'some-css');
  assert.strictEqual(result.page_js, 'const msg = "Hello \\"world\\"";');
  assert.strictEqual(result.design_rationale, 'some-rationale');
});

test('parseOmpBrandPlanFromText parses an escaped JSON object embedded in noisy OMP text', () => {
  const text = 'Here is your plan:\n\n{\\"page_html\\":\\"<div class=\\\\\\"hero\\\\\\\">Hello</div>\\",\\"page_css\\":\\"some-css\\",\\"page_js\\":\\"const msg = \\\\\\\"Hello \\\\\\\\\\\\\\\"world\\\\\\\\\\\\\\\"\\\\\\\";\\",\\"design_rationale\\":\\"some-rationale\\"}\n\nHope you like it!';
  const result = parseOmpBrandPlanFromText(text);
  assert.strictEqual(result.page_html, '<div class="hero">Hello</div>');
  assert.strictEqual(result.page_css, 'some-css');
  assert.strictEqual(result.page_js, 'const msg = "Hello \\"world\\"";');
  assert.strictEqual(result.design_rationale, 'some-rationale');
});

test('parseOmpBrandPlanFromText parses an escaped JSON object embedded in a code fence', () => {
  const text = '```json\n{\\"page_html\\":\\"<div class=\\\\\\"hero\\\\\\\">Hello</div>\\",\\"page_css\\":\\"some-css\\",\\"page_js\\":\\"const msg = \\\\\\\"Hello \\\\\\\\\\\\\\\"world\\\\\\\\\\\\\\\"\\\\\\\";\\",\\"design_rationale\\":\\"some-rationale\\"}\n```';
  const result = parseOmpBrandPlanFromText(text);
  assert.strictEqual(result.page_html, '<div class="hero">Hello</div>');
  assert.strictEqual(result.page_css, 'some-css');
  assert.strictEqual(result.page_js, 'const msg = "Hello \\"world\\"";');
  assert.strictEqual(result.design_rationale, 'some-rationale');
});

test('parseOmpBrandPlanFromText accepts a JSON object body with backslash-escaped delimiters and property quotes', () => {
  const text = '\\{\\"page_html\\":\\"<div class=\\\\\\"hero\\\\\\\">Hello</div>\\",\\"page_css\\":\\"some-css\\",\\"page_js\\":\\"const msg = \\\\\\\"Hello \\\\\\\\\\\\\\\"world\\\\\\\\\\\\\\\"\\\\\\\";\\",\\"design_rationale\\":\\"some-rationale\\"\\}';
  const result = parseOmpBrandPlanFromText(text);
  assert.strictEqual(result.page_html, '<div class="hero">Hello</div>');
  assert.strictEqual(result.page_css, 'some-css');
  assert.strictEqual(result.page_js, 'const msg = "Hello \\"world\\"";');
  assert.strictEqual(result.design_rationale, 'some-rationale');
});

test('parseOmpBrandPlanFromText parses a JSON object with backslash-escaped delimiters and property quotes embedded in noisy text', () => {
  const text = 'Some leading noise... \\{\\"page_html\\":\\"<div class=\\\\\\"hero\\\\\\\">Hello</div>\\",\\"page_css\\":\\"some-css\\",\\"page_js\\":\\"const msg = \\\\\\\"Hello \\\\\\\\\\\\\\\"world\\\\\\\\\\\\\\\"\\\\\\\";\\",\\"design_rationale\\":\\"some-rationale\\"\\} ...some trailing noise.';
  const result = parseOmpBrandPlanFromText(text);
  assert.strictEqual(result.page_html, '<div class="hero">Hello</div>');
  assert.strictEqual(result.page_css, 'some-css');
  assert.strictEqual(result.page_js, 'const msg = "Hello \\"world\\"";');
  assert.strictEqual(result.design_rationale, 'some-rationale');
});

test('parseOmpBrandPlanFromText parses an escaped JSON object with backslash-escaped delimiters and property quotes within a code fence', () => {
  const text = '```json\n\\{\\"page_html\\":\\"<div class=\\\\\\"hero\\\\\\\">Hello</div>\\",\\"page_css\\":\\"some-css\\",\\"page_js\\":\\"const msg = \\\\\\\"Hello \\\\\\\\\\\\\\\"world\\\\\\\\\\\\\\\"\\\\\\\";\\",\\"design_rationale\\":\\"some-rationale\\"\\}\n```';
  const result = parseOmpBrandPlanFromText(text);
  assert.strictEqual(result.page_html, '<div class="hero">Hello</div>');
  assert.strictEqual(result.page_css, 'some-css');
  assert.strictEqual(result.page_js, 'const msg = "Hello \\"world\\"";');
  assert.strictEqual(result.design_rationale, 'some-rationale');
});


test('parseOmpBrandPlanFromText accepts OMP action envelope with extra as a JSON object containing nested escaped quotes', () => {
  const text = JSON.stringify({
    action: "generate_brand_plan",
    reason: "successful generation",
    extra: {
      page_html: '<div class="hero" data-options="{\\"theme\\":\\"dark\\"}">Hello</div>',
      page_css: 'some-css',
      page_js: 'const user = { name: "John \\"Doe\\"" };',
      design_rationale: 'some-rationale'
    }
  });

  const result = parseOmpBrandPlanFromText(text);
  assert.strictEqual(result.page_html, '<div class="hero" data-options="{\\"theme\\":\\"dark\\"}">Hello</div>');
  assert.strictEqual(result.page_css, 'some-css');
  assert.strictEqual(result.page_js, 'const user = { name: "John \\"Doe\\"" };');
  assert.strictEqual(result.design_rationale, 'some-rationale');
});

test('parseOmpBrandPlanFromText accepts OMP action envelope with extra as an escaped JSON string containing nested escaped quotes', () => {
  const innerJson = JSON.stringify({
    page_html: '<div class="hero" data-options="{\\"theme\\":\\"dark\\"}">Hello</div>',
    page_css: 'some-css',
    page_js: 'const user = { name: "John \\"Doe\\"" };',
    design_rationale: 'some-rationale'
  });
  const text = JSON.stringify({
    action: "generate_brand_plan",
    reason: "successful generation",
    extra: innerJson
  });

  const result = parseOmpBrandPlanFromText(text);
  assert.strictEqual(result.page_html, '<div class="hero" data-options="{\\"theme\\":\\"dark\\"}">Hello</div>');
  assert.strictEqual(result.page_css, 'some-css');
  assert.strictEqual(result.page_js, 'const user = { name: "John \\"Doe\\"" };');
  assert.strictEqual(result.design_rationale, 'some-rationale');
});

test('OmpWorkerBrandClient default transport works without globalThis.fetch and supports delayed response headers', async () => {
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const mockBrandPlan = {
    page_html: '<html><body>Delayed Hello</body></html>',
    page_css: 'body { color: blue; }',
    design_rationale: 'delays are cool'
  };

  const requestHolder = {
    req: null as { headers: http.IncomingHttpHeaders; body: string } | null
  };

  // We use a real Node.js http server because we are testing the actual Node transport implementation
  // which integrates with the real network stack. Real timeouts and delays are required to test
  // socket-level progress.
  const server = http.createServer((req, res) => {
    let bodyData = '';
    req.on('data', (chunk) => {
      bodyData += chunk.toString();
    });
    req.on('end', () => {
      requestHolder.req = { headers: req.headers, body: bodyData };
      
      // We use a small real delay (50ms) to test delayed headers. Real clock timers are necessary
      // here because Node's native HTTP server runs on the real event loop, and fake timers would
      // halt socket operations.
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          brandPlan: mockBrandPlan
        }));
      }, 50);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  const workerUrl = `http://127.0.0.1:${address.port}`;

  // Temporarily disable global fetch using type-safe cast instead of "as any"
  const globalObj = globalThis as unknown as { fetch: typeof globalThis.fetch | undefined };
  const originalFetch = globalObj.fetch;
  globalObj.fetch = undefined;

  try {
    const client = new OmpWorkerBrandClient({
      env: {
        OMP_WORKER_URL: workerUrl,
        OMP_WORKER_TOKEN: 'secret-token-123',
        OMP_GENERATION_TIMEOUT_MS: '2000',
      }
    });

    const result = await client.generateBrandPlan({ business });

    assert.strictEqual(result.page_html, '<html><body>Delayed Hello</body></html>');
    assert.strictEqual(result.page_css, 'body { color: blue; }');
    assert.strictEqual(result.design_rationale, 'delays are cool');

    if (!requestHolder.req) {
      throw new Error('Request was not received by the local server');
    }
    const reqInfo = requestHolder.req;
    const headers = reqInfo.headers;
    assert.strictEqual(headers['content-type'], 'application/json');
    assert.strictEqual(headers['authorization'], 'Bearer secret-token-123');
    assert.ok(headers['x-request-id']);

    const bodyObj = JSON.parse(reqInfo.body) as Record<string, unknown>;
    assert.strictEqual(bodyObj.contractVersion, 1);
    const businessObj = bodyObj.business as Record<string, unknown>;
    assert.strictEqual(businessObj.name, 'Test Business');
  } finally {
    globalObj.fetch = originalFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('OmpWorkerBrandClient default transport surfaces HTTP error bodies without leaking URL or token', async () => {
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const server = http.createServer((req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      error: {
        message: 'Failed to generate plan because of API limit'
      }
    }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  const workerUrl = `http://127.0.0.1:${address.port}/v1/brand-plans?secret=secret_url_param`;

  // Temporarily disable global fetch using type-safe cast instead of "as any"
  const globalObj = globalThis as unknown as { fetch: typeof globalThis.fetch | undefined };
  const originalFetch = globalObj.fetch;
  globalObj.fetch = undefined;

  try {
    const client = new OmpWorkerBrandClient({
      env: {
        OMP_WORKER_URL: workerUrl,
        OMP_WORKER_TOKEN: 'super-secret-token'
      }
    });

    const promise = client.generateBrandPlan({ business });
    await assert.rejects(promise, (err: Error) => {
      // Assert it contains the error body message
      assert.ok(err.message.includes('Failed to generate plan because of API limit'), `Expected error message to contain API limit message, got: ${err.message}`);
      // Assert it does NOT contain the sensitive URL, port, token, or query param
      assert.strictEqual(err.message.includes(`127.0.0.1:${address.port}`), false, `Error message contains local address: ${err.message}`);
      assert.strictEqual(err.message.includes('super-secret-token'), false, `Error message contains token: ${err.message}`);
      assert.strictEqual(err.message.includes('secret_url_param'), false, `Error message contains query param: ${err.message}`);
      return true;
    });
  } finally {
    globalObj.fetch = originalFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('OmpWorkerBrandClient uses injected fetchFn when provided, bypassing default transport', async () => {
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  let fetchFnCalled = false;
  const fetchFn = async (input: string | URL, init?: RequestInit): Promise<Response> => {
    fetchFnCalled = true;
    // Cast here as unknown as Response because we are mocking the fetch return value in-process
    return {
      ok: true,
      status: 200,
      json: async () => ({
        brandPlan: {
          page_html: '<html>Injected</html>',
          page_css: 'body {}',
          design_rationale: 'injected fetch'
        }
      })
    } as unknown as Response;
  };

  // Temporarily disable global fetch using type-safe cast instead of "as any"
  const globalObj = globalThis as unknown as { fetch: typeof globalThis.fetch | undefined };
  const originalFetch = globalObj.fetch;
  globalObj.fetch = undefined;

  try {
    const client = new OmpWorkerBrandClient({
      env: {
        OMP_WORKER_URL: 'http://non-existent-url.local',
        OMP_WORKER_TOKEN: 'test-token',
      },
      fetchFn
    });

    const result = await client.generateBrandPlan({ business });
    assert.strictEqual(fetchFnCalled, true);
    assert.strictEqual(result.page_html, '<html>Injected</html>');
  } finally {
    globalObj.fetch = originalFetch;
  }
});


test('buildOmpPrompt promptText includes hard output-size, valid-JSON, no-markdown, and per-field budgets constraints', () => {
  const business: BrandInputBusiness = {
    place_id: 'place_1',
    name: 'Test Business',
    category: 'nail salon',
    photoCandidates: []
  };

  const { promptText } = buildOmpPrompt(business);

  // Assert output must be compact valid JSON only
  assert.ok(/compact valid JSON/i.test(promptText), 'Prompt must enforce compact valid JSON');

  // Assert no Markdown fences/commentary/text outside
  assert.ok(/do not include Markdown fences/i.test(promptText), 'Prompt must forbid Markdown fences');
  assert.ok(/prose, comments, or text outside/i.test(promptText), 'Prompt must forbid prose/comments/text outside the JSON object');

  // Assert explicit total output budget
  const totalBudgetMatch = /stay under (\d+) characters/i.exec(promptText);
  assert.ok(totalBudgetMatch, 'Prompt must specify a total character budget');
  const totalBudget = parseInt(totalBudgetMatch[1], 10);

  // Assert explicit per-field budgets
  const htmlBudgetMatch = /page_html under (\d+) characters/i.exec(promptText);
  const cssBudgetMatch = /page_css under (\d+) characters/i.exec(promptText);
  const jsBudgetMatch = /page_js under (\d+) characters/i.exec(promptText);
  const rationaleBudgetMatch = /design_rationale under (\d+) characters/i.exec(promptText);

  assert.ok(htmlBudgetMatch, 'Prompt must specify page_html budget');
  assert.ok(cssBudgetMatch, 'Prompt must specify page_css budget');
  assert.ok(jsBudgetMatch, 'Prompt must specify page_js budget');
  assert.ok(rationaleBudgetMatch, 'Prompt must specify design_rationale budget');

  const htmlBudget = parseInt(htmlBudgetMatch[1], 10);
  const cssBudget = parseInt(cssBudgetMatch[1], 10);
  const jsBudget = parseInt(jsBudgetMatch[1], 10);
  const rationaleBudget = parseInt(rationaleBudgetMatch[1], 10);

  // Assert budget values are positive and sum is under the total budget
  assert.ok(totalBudget > 0, 'Total budget must be positive');
  assert.ok(htmlBudget > 0, 'page_html budget must be positive');
  assert.ok(cssBudget > 0, 'page_css budget must be positive');
  assert.ok(jsBudget > 0, 'page_js budget must be positive');
  assert.ok(rationaleBudget > 0, 'design_rationale budget must be positive');

  const sumOfBudgets = htmlBudget + cssBudget + jsBudget + rationaleBudget;
  assert.ok(sumOfBudgets <= totalBudget, `Sum of field budgets (${sumOfBudgets}) must be <= total budget (${totalBudget})`);
});

test('parseOmpBrandPlanFromText accepts loose object-shaped OMP output with unescaped double quotes inside page_html/page_js values and escaped newlines', () => {
  const text = `{
    "page_html": "<div class="hero-section">\\n<span class="title">Welcome to Our Shop</span>\\n<button class="btn btn-primary">Book Now</button>\\n</div>",
    "page_css": ".hero-section {\\n  color: #333;\\n  font-family: 'Helvetica';\\n}",
    "page_js": "const btn = document.querySelector('.btn-primary');\\nbtn.addEventListener('click', () => {\\n  console.log("Booking button clicked");\\n});",
    "design_rationale": "A clean and modern layout with high contrast."
  }`;

  const result = parseOmpBrandPlanFromText(text);
  assert.strictEqual(result.page_html, '<div class="hero-section">\n<span class="title">Welcome to Our Shop</span>\n<button class="btn btn-primary">Book Now</button>\n</div>');
  assert.strictEqual(result.page_css, ".hero-section {\n  color: #333;\n  font-family: 'Helvetica';\n}");
  assert.strictEqual(result.page_js, "const btn = document.querySelector('.btn-primary');\nbtn.addEventListener('click', () => {\n  console.log(\"Booking button clicked\");\n});");
  assert.strictEqual(result.design_rationale, "A clean and modern layout with high contrast.");
});

test('parseOmpBrandPlanFromText accepts loose object-shaped OMP output with unescaped double quotes and escaped newlines without optional page_js', () => {
  const text = `{
    "page_html": "<div class="hero-section">\\n<span class="title">Welcome to Our Shop</span>\\n<button class="btn btn-primary">Book Now</button>\\n</div>",
    "page_css": ".hero-section {\\n  color: #333;\\n  font-family: 'Helvetica';\\n}",
    "design_rationale": "A clean and modern layout with high contrast."
  }`;

  const result = parseOmpBrandPlanFromText(text);
  assert.strictEqual(result.page_html, '<div class="hero-section">\n<span class="title">Welcome to Our Shop</span>\n<button class="btn btn-primary">Book Now</button>\n</div>');
  assert.strictEqual(result.page_css, ".hero-section {\n  color: #333;\n  font-family: 'Helvetica';\n}");
  assert.strictEqual(result.page_js, undefined);
  assert.strictEqual(result.design_rationale, "A clean and modern layout with high contrast.");
});

test('parseOmpBrandPlanFromText parses loose object-shaped OMP output embedded in a markdown code fence', () => {
  const text = `Some leading commentary.
\`\`\`json
{
  "page_html": "<div class="hero-section">\\n<span class="title">Welcome to Our Shop</span>\\n<button class="btn btn-primary">Book Now</button>\\n</div>",
  "page_css": ".hero-section {\\n  color: #333;\\n  font-family: 'Helvetica';\\n}",
  "page_js": "const btn = document.querySelector('.btn-primary');\\nbtn.addEventListener('click', () => {\\n  console.log("Booking button clicked");\\n});",
  "design_rationale": "A clean and modern layout with high contrast."
}
\`\`\`
Some trailing commentary.`;

  const result = parseOmpBrandPlanFromText(text);
  assert.strictEqual(result.page_html, '<div class="hero-section">\n<span class="title">Welcome to Our Shop</span>\n<button class="btn btn-primary">Book Now</button>\n</div>');
  assert.strictEqual(result.page_css, ".hero-section {\n  color: #333;\n  font-family: 'Helvetica';\n}");
  assert.strictEqual(result.page_js, "const btn = document.querySelector('.btn-primary');\nbtn.addEventListener('click', () => {\n  console.log(\"Booking button clicked\");\n});");
  assert.strictEqual(result.design_rationale, "A clean and modern layout with high contrast.");
});
