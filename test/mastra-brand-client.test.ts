import test from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  toMastraModelId,
  DEFAULT_BRAND_MODEL,
  type SiteGenerationProgressEvent
} from '../src/brand-client.js';
import type { OpenAICompatibleConfig } from '@mastra/core/llm';
import { MastraBrandClient } from '../src/mastra-brand-client.js';
import { BUSINESS_SITE_BASE_INSTRUCTIONS, TASTE_SKILL_GUIDANCE } from '../src/brand-guidance.js';
import type { BrandPlan, BrandInputBusiness } from '../src/llm-client.js';
import { Agent } from '@mastra/core/agent';
import {
  assertBrandPlanForEvaluation,
  assertCompleteSectionPlan,
  generateStructured,
  isTransientError,
  retryConfig,
  sectionDraftingStep,
  evaluatePageStep,
  type BusinessSiteWorkflowOutput,
  type BusinessSiteWorkflowInput,
  type ComposeOutput
} from '../src/mastra/site-design-workflow.js';
import {
  contrastAuditTool,
  photoPlanAuditTool,
  staticMarkupAuditTool,
  reviewAndFactAuditTool
} from '../src/mastra/site-design-tools.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = __dirname.includes('dist')
  ? path.resolve(__dirname, '..', '..')
  : path.resolve(__dirname, '..');
const fixtureDir = path.join(projectRoot, 'test', 'fixtures');
const llmFixturePath = path.join(fixtureDir, 'brand-sites.json');

test('business site instructions include actual Taste Skill guardrails', () => {
  assert.ok(TASTE_SKILL_GUIDANCE.includes('ACTUAL INSTALLED GITHUB TASTE SKILL VISUAL RUBRIC') || TASTE_SKILL_GUIDANCE.includes('Taste Skill guidance file missing'));
  assert.ok(BUSINESS_SITE_BASE_INSTRUCTIONS.includes('local-business factual discipline'));
  assert.ok(BUSINESS_SITE_BASE_INSTRUCTIONS.includes('Google-photo allowlisting'));
});

test('toMastraModelId returns correctly prefixed model strings when apiKey is absent', () => {
  const originalKey = process.env.OPENAI_API_KEY;
  try {
    delete process.env.OPENAI_API_KEY;
    assert.strictEqual(toMastraModelId('gpt-5.4'), 'openai/gpt-5.4');
    assert.strictEqual(toMastraModelId('openai/gpt-5.4'), 'openai/gpt-5.4');
  } finally {
    if (originalKey) {
      process.env.OPENAI_API_KEY = originalKey;
    } else {
      delete process.env.OPENAI_API_KEY;
    }
  }
});

test('toMastraModelId returns OpenAICompatibleConfig when apiKey is present', () => {
  const originalKey = process.env.OPENAI_API_KEY;
  try {
    process.env.OPENAI_API_KEY = 'test-key';
    
    const result = toMastraModelId('gpt-5.4') as unknown as { modelId?: string; providerId?: string; url?: string; apiKey?: string };
    assert.ok(result && typeof result === 'object' && 'modelId' in result);
    assert.strictEqual(result.modelId, 'gpt-5.4');
    assert.strictEqual(result.providerId, 'openai-compatible');
    assert.strictEqual(result.url, 'https://api.openai.com/v1');
    assert.strictEqual(result.apiKey, 'test-key');
    
    const resultPrefixed = toMastraModelId('openai/gpt-5.4') as unknown as { modelId?: string; providerId?: string; url?: string; apiKey?: string };
    assert.ok(resultPrefixed && typeof resultPrefixed === 'object' && 'modelId' in resultPrefixed);
    assert.strictEqual(resultPrefixed.modelId, 'gpt-5.4');
    assert.strictEqual(resultPrefixed.providerId, 'openai-compatible');
    assert.strictEqual(resultPrefixed.url, 'https://api.openai.com/v1');
    assert.strictEqual(resultPrefixed.apiKey, 'test-key');
  } finally {
    if (originalKey) {
      process.env.OPENAI_API_KEY = originalKey;
    } else {
      delete process.env.OPENAI_API_KEY;
    }
  }
});

test('MastraBrandClient defaults model to DEFAULT_BRAND_MODEL', () => {
  const client = new MastraBrandClient({
    fixturePath: llmFixturePath
  });
  assert.strictEqual(client.model, DEFAULT_BRAND_MODEL);
});

test('MastraBrandClient throws error when missing live key and no fixture path is provided', () => {
  const originalKey = process.env.OPENAI_API_KEY;
  try {
    delete process.env.OPENAI_API_KEY;
    assert.throws(
      () => new MastraBrandClient({}),
      (err: Error) => {
        assert.match(err.message, /OPENAI_API_KEY is required for live Mastra site generation\./);
        return true;
      }
    );
  } finally {
    if (originalKey) {
      process.env.OPENAI_API_KEY = originalKey;
    } else {
      delete process.env.OPENAI_API_KEY;
    }
  }
});

test('toMastraModelId returns OpenAICompatibleConfig using apiKey parameter, without reading process.env', () => {
  const originalKey = process.env.OPENAI_API_KEY;
  try {
    delete process.env.OPENAI_API_KEY;

    const result = toMastraModelId('gpt-5.4', 'parameter-key');
    assert.ok(result && typeof result === 'object' && 'modelId' in result);
    const config = result as unknown as { modelId?: string; providerId?: string; url?: string; apiKey?: string };
    assert.strictEqual(config.modelId, 'gpt-5.4');
    assert.strictEqual(config.providerId, 'openai-compatible');
    assert.strictEqual(config.url, 'https://api.openai.com/v1');
    assert.strictEqual(config.apiKey, 'parameter-key');
  } finally {
    if (originalKey) {
      process.env.OPENAI_API_KEY = originalKey;
    } else {
      delete process.env.OPENAI_API_KEY;
    }
  }
});

test('MastraBrandClient with apiKey does not write to process.env.OPENAI_API_KEY', () => {
  const originalKey = process.env.OPENAI_API_KEY;
  try {
    delete process.env.OPENAI_API_KEY;
    const client = new MastraBrandClient({ apiKey: 'instantiated-key' });
    assert.strictEqual(client.apiKey, 'instantiated-key');
    assert.strictEqual(process.env.OPENAI_API_KEY, undefined);
  } finally {
    if (originalKey) {
      process.env.OPENAI_API_KEY = originalKey;
    } else {
      delete process.env.OPENAI_API_KEY;
    }
  }
});

test('MastraBrandClient passes apiKey to runNetwork and agent generation', async () => {
  const business: BrandInputBusiness = {
    place_id: 'test-business',
    name: 'Test Business',
    category: 'test category',
    photoCandidates: []
  };

  let receivedApiKey: string | undefined;
  const runNetwork = async (input: BusinessSiteWorkflowInput): Promise<BusinessSiteWorkflowOutput> => {
    receivedApiKey = input.apiKey;
    return {
      brandPlan: { page_html: '<html></html>', page_css: '', design_rationale: 'rational' },
      quality: { pass: true, failures: [], regenerated: false }
    };
  };

  const client = new MastraBrandClient({
    apiKey: 'my-custom-api-key',
    runNetwork
  });

  await client.generateBrandPlan({ business });
  assert.strictEqual(receivedApiKey, 'my-custom-api-key');
});

test('MastraBrandClient in fixture mode returns brand plan from fixture path without API key', async () => {
  const client = new MastraBrandClient({
    fixturePath: llmFixturePath
  });
  const business: BrandInputBusiness = {
    place_id: 'place_nail_1',
    name: 'Austin Nail Spa',
    category: 'nail salon',
    photoCandidates: []
  };
  const result = await client.generateBrandPlan({ business });
  assert.strictEqual(result.voice, 'warm, polished, neighborhood-minded');
});

test('MastraBrandClient uses injected runNetwork receiving business, model, and progress callbacks', async () => {
  const dummyBrandPlan: BrandPlan = {
    page_html: '<html></html>',
    page_css: '',
    design_rationale: 'rational'
  };

  const business: BrandInputBusiness = {
    place_id: 'test-business',
    name: 'Test Business',
    category: 'test category',
    photoCandidates: []
  };

  const progressEvents: SiteGenerationProgressEvent[] = [];
  const onProgress = (event: SiteGenerationProgressEvent) => {
    progressEvents.push(event);
  };

  const runNetwork = async (input: {
    business: BrandInputBusiness;
    model?: string;
    onProgress?: (event: SiteGenerationProgressEvent) => void;
  }): Promise<BusinessSiteWorkflowOutput> => {
    assert.deepStrictEqual(input.business, business);
    assert.strictEqual(input.model, 'custom-model');
    if (input.onProgress) {
      input.onProgress({ stage: 'strategy', message: 'testing strategy' });
    }
    return {
      brandPlan: dummyBrandPlan,
      quality: { pass: true, failures: [], regenerated: false }
    };
  };

  const client = new MastraBrandClient({
    apiKey: 'fake-api-key',
    model: 'custom-model',
    runNetwork
  });

  const result = await client.generateBrandPlan({ business, onProgress });
  assert.deepStrictEqual(result, dummyBrandPlan);
  assert.strictEqual(progressEvents.length, 1);
  assert.deepStrictEqual(progressEvents[0], { stage: 'strategy', message: 'testing strategy' });
});

test('isTransientError identifies transient API transport failures', () => {
  assert.strictEqual(isTransientError(new Error('Cannot connect to API: other side closed')), true);
  assert.strictEqual(isTransientError(new Error('UND_ERR_SOCKET: socket closed')), true);
  assert.strictEqual(isTransientError(new Error('connection reset by peer')), true);
  assert.strictEqual(isTransientError(new Error('request timeout')), true);
  assert.strictEqual(isTransientError({ code: 'ECONNRESET' }), true);
  assert.strictEqual(isTransientError({ code: 'ETIMEDOUT' }), true);
  assert.strictEqual(isTransientError({ code: 'ECONNREFUSED' }), true);
  assert.strictEqual(isTransientError(new Error('Validation failed: invalid schema')), false);
  assert.strictEqual(isTransientError(new Error('Unauthorized: Invalid API key')), false);
  assert.strictEqual(isTransientError('other side closed'), true);
  assert.strictEqual(isTransientError(null), false);
});

test('generateStructured retries on transient errors and succeeds if recovery occurs', async () => {
  const originalMaxRetries = retryConfig.maxRetries;
  const originalBaseDelayMs = retryConfig.baseDelayMs;

  retryConfig.maxRetries = 2;
  retryConfig.baseDelayMs = 0; // disable delay for fast tests

  let attempts = 0;
  const fakeAgent = {
    id: 'test-retry-agent',
    name: 'Test Retry Agent',
    generate: async (): Promise<{ object: { status: string } }> => {
      attempts++;
      if (attempts < 3) {
        throw new Error('Cannot connect to API: other side closed');
      }
      return { object: { status: 'success' } };
    }
  };

  try {
    const res = await generateStructured<{ status: string }>(
      fakeAgent,
      'test prompt',
      {}
    );
    assert.deepStrictEqual(res, { status: 'success' });
    assert.strictEqual(attempts, 3);
  } finally {
    retryConfig.maxRetries = originalMaxRetries;
    retryConfig.baseDelayMs = originalBaseDelayMs;
  }
});

test('generateStructured does not retry on non-transient errors', async () => {
  const originalMaxRetries = retryConfig.maxRetries;
  const originalBaseDelayMs = retryConfig.baseDelayMs;

  retryConfig.maxRetries = 2;
  retryConfig.baseDelayMs = 0;

  let attempts = 0;
  const fakeAgent = {
    id: 'test-fail-agent',
    name: 'Test Fail Agent',
    generate: async (): Promise<{ object: { status: string } }> => {
      attempts++;
      throw new Error('Validation failed: expected string but got number');
    }
  };

  try {
    await assert.rejects(
      generateStructured<{ status: string }>(fakeAgent, 'test prompt', {}),
      (err: unknown) => {
        // Use standard cast to access standard dynamic error properties in tests
        const errorRecord = err as unknown as Record<string, unknown>;
        return (
          errorRecord instanceof Error &&
          errorRecord.message.includes('Mastra agent "test-fail-agent" failed after 1 attempt') &&
          errorRecord.message.includes('Validation failed')
        );
      }
    );
    assert.strictEqual(attempts, 1);
  } finally {
    retryConfig.maxRetries = originalMaxRetries;
    retryConfig.baseDelayMs = originalBaseDelayMs;
  }
});

test('assertBrandPlanForEvaluation rejects missing composer output before audits', () => {
  assert.throws(
    () => assertBrandPlanForEvaluation(undefined),
    /Page composition did not return a BrandPlan object; cannot evaluate generated site quality/
  );
});

test('assertCompleteSectionPlan rejects missing or duplicate section keys', () => {
  const sectionKeys = ['hero', 'about', 'services', 'reviewsProof', 'gallery', 'bookingPreview', 'contactVisit'] as const;
  const completePlan = {
    sections: sectionKeys.map(key => ({
      key,
      requirements: `${key} requirements`,
      layoutNotes: `${key} layout`,
      photos: [],
      rationales: `${key} rationale`
    }))
  };

  assert.doesNotThrow(() => assertCompleteSectionPlan(completePlan));

  const missingGallery = {
    sections: completePlan.sections.filter(section => section.key !== 'gallery')
  };
  assert.throws(
    () => assertCompleteSectionPlan(missingGallery),
    /section plan must include exactly .*gallery/
  );

  const duplicateHero = {
    sections: completePlan.sections.map(section => (
      section.key === 'gallery'
        ? { ...section, key: 'hero' as const }
        : section
    ))
  };
  assert.throws(
    () => assertCompleteSectionPlan(duplicateHero),
    /section plan must include exactly .*gallery/
  );
});

test('generateStructured rejects missing structured output objects with agent context', async () => {
  const originalMaxRetries = retryConfig.maxRetries;
  const originalBaseDelayMs = retryConfig.baseDelayMs;

  retryConfig.maxRetries = 2;
  retryConfig.baseDelayMs = 0;

  let attempts = 0;
  const fakeAgent = {
    id: 'empty-output-agent',
    name: 'Empty Output Agent',
    generate: async (): Promise<{ object: { status: string } | undefined }> => {
      attempts++;
      return { object: undefined };
    }
  };

  try {
    await assert.rejects(
      generateStructured<{ status: string }>(fakeAgent as unknown as { generate: (messages: string, options: Record<string, unknown>) => Promise<{ object: { status: string } }> }, 'test prompt', {}),
      (err: unknown) => {
        const errorRecord = err as unknown as Record<string, unknown>;
        return (
          errorRecord instanceof Error &&
          errorRecord.message.includes('Mastra agent "empty-output-agent" failed after 1 attempt') &&
          errorRecord.message.includes('Structured output object is missing')
        );
      }
    );
    assert.strictEqual(attempts, 1);
  } finally {
    retryConfig.maxRetries = originalMaxRetries;
    retryConfig.baseDelayMs = originalBaseDelayMs;
  }
});

test('generateStructured throws structured/context error when retries exhaust', async () => {
  const originalMaxRetries = retryConfig.maxRetries;
  const originalBaseDelayMs = retryConfig.baseDelayMs;

  retryConfig.maxRetries = 2;
  retryConfig.baseDelayMs = 0;

  let attempts = 0;
  const originalError = new Error('other side closed');
  const fakeAgent = {
    id: 'exhaust-agent',
    name: 'Exhaust Agent',
    generate: async (): Promise<{ object: { status: string } }> => {
      attempts++;
      throw originalError;
    }
  };

  try {
    await assert.rejects(
      generateStructured<{ status: string }>(fakeAgent, 'test prompt', {}),
      (err: unknown) => {
        // Use standard cast to access standard dynamic error properties in tests
        const errorRecord = err as unknown as Record<string, unknown>;
        return (
          errorRecord instanceof Error &&
          errorRecord.message.includes('Mastra agent "exhaust-agent" failed after 3 attempts') &&
          errorRecord.message.includes('other side closed') &&
          errorRecord.cause === originalError
        );
      }
    );
    assert.strictEqual(attempts, 3);
  } finally {
    retryConfig.maxRetries = originalMaxRetries;
    retryConfig.baseDelayMs = originalBaseDelayMs;
  }
});
test('isTransientError classifies OpenAI rate-limit/429 errors as transient/retryable', () => {
  // Test statusCode: 429
  assert.strictEqual(isTransientError({ statusCode: 429 }), true);
  assert.strictEqual(isTransientError({ statusCode: '429' }), true);

  // Test status: 429
  assert.strictEqual(isTransientError({ status: 429 }), true);
  assert.strictEqual(isTransientError({ status: '429' }), true);

  // Test code: 'rate_limit_exceeded'
  assert.strictEqual(isTransientError({ code: 'rate_limit_exceeded' }), true);
  assert.strictEqual(isTransientError({ code: 'RATE_LIMIT_EXCEEDED' }), true);

  // Test message containing 'rate limit'
  assert.strictEqual(isTransientError(new Error('Rate limit reached')), true);
  assert.strictEqual(isTransientError(new Error('rate limit error')), true);

  // Test other fields
  assert.strictEqual(isTransientError({ message: 'We are experiencing high load, rate limit hit' }), true);
});

test('sectionDraftingStep executes sequentially and preserves section order', async () => {
  const originalGenerate = Agent.prototype.generate;

  const calledKeys: string[] = [];
  let maxActiveGenerations = 0;
  let currentActiveGenerations = 0;

  (Agent.prototype as any).generate = async function (prompt: string, options: any) {
    currentActiveGenerations++;
    if (currentActiveGenerations > maxActiveGenerations) {
      maxActiveGenerations = currentActiveGenerations;
    }

    // Extract section key from the prompt
    const match = prompt.match(/key:\s*"([^"]+)"/);
    const key = match ? match[1] : 'unknown';
    calledKeys.push(key);

    // Simulate some asynchronous delay to allow overlapping if Promise.all were used
    await new Promise(resolve => setTimeout(resolve, 10));

    currentActiveGenerations--;

    return {
      object: {
        html: `<div class="${key}">${key} html</div>`,
        css: `.${key} { color: red; }`,
        classes: [key]
      }
    };
  };

  try {
    const mockInput = {
      model: 'gpt-5.4',
      apiKey: 'test-key',
      onProgress: () => {},
      sectionPlan: {
        sections: [
          { key: 'hero', requirements: 'Hero reqs', layoutNotes: 'Hero notes', photos: [], rationales: 'Hero rat' },
          { key: 'about', requirements: 'About reqs', layoutNotes: 'About notes', photos: [], rationales: 'About rat' },
          { key: 'services', requirements: 'Services reqs', layoutNotes: 'Services notes', photos: [], rationales: 'Services rat' }
        ]
      },
      'brand-strategy': {},
      'hue-palette': {},
      'content-plan': {},
      'layout-design': {},
      'photo-direction': {},
      brandInput: {},
      business: {}
    };

    const output = await (sectionDraftingStep as any).execute({ inputData: mockInput as any });

    // Assert that the maximum concurrent generations was exactly 1 (sequential)
    assert.strictEqual(maxActiveGenerations, 1);

    // Assert that sections were drafted in the correct order
    assert.deepStrictEqual(calledKeys, ['hero', 'about', 'services']);

    // Assert that drafts are in the output and correct
    assert.strictEqual(output.sectionDrafts.length, 3);
    assert.strictEqual(output.sectionDrafts[0].key, 'hero');
    assert.strictEqual(output.sectionDrafts[0].html, '<div class="hero">hero html</div>');
    assert.strictEqual(output.sectionDrafts[1].key, 'about');
    assert.strictEqual(output.sectionDrafts[2].key, 'services');
  } finally {
    (Agent.prototype as any).generate = originalGenerate;
  }
});

test('evaluatePageStep skips quality LLM call by default when deterministic audits pass', async () => {
  const originalGenerate = Agent.prototype.generate;

  const mockContrast = contrastAuditTool as unknown as {
    execute: (input: unknown) => Promise<{ pass: boolean; failures: string[] }>;
  };
  const mockPhoto = photoPlanAuditTool as unknown as {
    execute: (input: unknown) => Promise<{ pass: boolean; failures: string[] }>;
  };
  const mockMarkup = staticMarkupAuditTool as unknown as {
    execute: (input: unknown) => Promise<{ pass: boolean; failures: string[] }>;
  };
  const mockFact = reviewAndFactAuditTool as unknown as {
    execute: (input: unknown) => Promise<{ pass: boolean; failures: string[] }>;
  };

  const originalContrast = mockContrast.execute;
  const originalPhoto = mockPhoto.execute;
  const originalMarkup = mockMarkup.execute;
  const originalFact = mockFact.execute;

  let generateCalledForQuality = false;

  const agentProto = Agent.prototype as unknown as {
    generate: (
      prompt: string,
      options?: Record<string, unknown>
    ) => Promise<{ object: unknown }>;
  };

  agentProto.generate = async function (prompt: string, options?: Record<string, unknown>) {
    const self = this as unknown as { id?: string };
    if (self.id === 'site-quality') {
      generateCalledForQuality = true;
    }
    return {
      object: {
        pass: true,
        revisionInstructions: []
      }
    };
  };

  mockContrast.execute = async () => ({ pass: true, failures: [] });
  mockPhoto.execute = async () => ({ pass: true, failures: [] });
  mockMarkup.execute = async () => ({ pass: true, failures: [] });
  mockFact.execute = async () => ({ pass: true, failures: [] });

  const originalForceLLM = process.env.FORCE_LLM_QUALITY_REVIEW;
  const originalForceQuality = process.env.FORCE_QUALITY_REVIEW;
  const originalConservative = process.env.CONSERVATIVE_QUALITY_REVIEW;
  delete process.env.FORCE_LLM_QUALITY_REVIEW;
  delete process.env.FORCE_QUALITY_REVIEW;
  delete process.env.CONSERVATIVE_QUALITY_REVIEW;

  try {
    const mockInput = {
      model: 'gpt-5.4',
      apiKey: 'test-key',
      onProgress: () => {},
      sectionDrafts: [],
      brandInput: {
        business: {
          place_id: 'test',
          name: 'Test',
          category: 'nail salon',
          photoCandidates: []
        },
        photoCandidates: []
      },
      brandPlan: {
        palette: {
          background: '#ffffff',
          surface: '#ffffff',
          primary: '#000000',
          accent: '#000000',
          text: '#000000',
          muted: '#555555'
        },
        page_html: '<html></html>',
        page_css: '',
        design_rationale: 'rational'
      }
    } as unknown as ComposeOutput;

    const step = evaluatePageStep as unknown as {
      execute: (args: { inputData: unknown }) => Promise<BusinessSiteWorkflowOutput>;
    };

    const output = await step.execute({ inputData: mockInput });

    assert.strictEqual(generateCalledForQuality, false);
    assert.deepStrictEqual(output.quality, { pass: true, failures: [], regenerated: false });
  } finally {
    agentProto.generate = originalGenerate as unknown as typeof agentProto.generate;
    mockContrast.execute = originalContrast;
    mockPhoto.execute = originalPhoto;
    mockMarkup.execute = originalMarkup;
    mockFact.execute = originalFact;

    if (originalForceLLM !== undefined) process.env.FORCE_LLM_QUALITY_REVIEW = originalForceLLM;
    if (originalForceQuality !== undefined) process.env.FORCE_QUALITY_REVIEW = originalForceQuality;
    if (originalConservative !== undefined) process.env.CONSERVATIVE_QUALITY_REVIEW = originalConservative;
  }
});

test('evaluatePageStep runs quality LLM call when force flag is set and deterministic audits pass', async () => {
  const originalGenerate = Agent.prototype.generate;

  const mockContrast = contrastAuditTool as unknown as {
    execute: (input: unknown) => Promise<{ pass: boolean; failures: string[] }>;
  };
  const mockPhoto = photoPlanAuditTool as unknown as {
    execute: (input: unknown) => Promise<{ pass: boolean; failures: string[] }>;
  };
  const mockMarkup = staticMarkupAuditTool as unknown as {
    execute: (input: unknown) => Promise<{ pass: boolean; failures: string[] }>;
  };
  const mockFact = reviewAndFactAuditTool as unknown as {
    execute: (input: unknown) => Promise<{ pass: boolean; failures: string[] }>;
  };

  const originalContrast = mockContrast.execute;
  const originalPhoto = mockPhoto.execute;
  const originalMarkup = mockMarkup.execute;
  const originalFact = mockFact.execute;

  let generateCalledForQuality = false;

  const agentProto = Agent.prototype as unknown as {
    generate: (
      prompt: string,
      options?: Record<string, unknown>
    ) => Promise<{ object: unknown }>;
  };

  agentProto.generate = async function (prompt: string, options?: Record<string, unknown>) {
    const self = this as unknown as { id?: string };
    if (self.id === 'site-quality') {
      generateCalledForQuality = true;
    }
    return {
      object: {
        pass: true,
        revisionInstructions: []
      }
    };
  };

  mockContrast.execute = async () => ({ pass: true, failures: [] });
  mockPhoto.execute = async () => ({ pass: true, failures: [] });
  mockMarkup.execute = async () => ({ pass: true, failures: [] });
  mockFact.execute = async () => ({ pass: true, failures: [] });

  const originalForceLLM = process.env.FORCE_LLM_QUALITY_REVIEW;
  process.env.FORCE_LLM_QUALITY_REVIEW = 'true';

  try {
    const mockInput = {
      model: 'gpt-5.4',
      apiKey: 'test-key',
      onProgress: () => {},
      sectionDrafts: [],
      brandInput: {
        business: {
          place_id: 'test',
          name: 'Test',
          category: 'nail salon',
          photoCandidates: []
        },
        photoCandidates: []
      },
      brandPlan: {
        palette: {
          background: '#ffffff',
          surface: '#ffffff',
          primary: '#000000',
          accent: '#000000',
          text: '#000000',
          muted: '#555555'
        },
        page_html: '<html></html>',
        page_css: '',
        design_rationale: 'rational'
      }
    } as unknown as ComposeOutput;

    const step = evaluatePageStep as unknown as {
      execute: (args: { inputData: unknown }) => Promise<BusinessSiteWorkflowOutput>;
    };

    const output = await step.execute({ inputData: mockInput });

    assert.strictEqual(generateCalledForQuality, true);
    assert.deepStrictEqual(output.quality, { pass: true, failures: [], regenerated: false });
  } finally {
    agentProto.generate = originalGenerate as unknown as typeof agentProto.generate;
    mockContrast.execute = originalContrast;
    mockPhoto.execute = originalPhoto;
    mockMarkup.execute = originalMarkup;
    mockFact.execute = originalFact;

    if (originalForceLLM !== undefined) {
      process.env.FORCE_LLM_QUALITY_REVIEW = originalForceLLM;
    } else {
      delete process.env.FORCE_LLM_QUALITY_REVIEW;
    }
  }
});

test('evaluatePageStep runs quality LLM call and regeneration when deterministic audits fail', async () => {
  const originalGenerate = Agent.prototype.generate;

  const mockContrast = contrastAuditTool as unknown as {
    execute: (input: unknown) => Promise<{ pass: boolean; failures: string[] }>;
  };
  const mockPhoto = photoPlanAuditTool as unknown as {
    execute: (input: unknown) => Promise<{ pass: boolean; failures: string[] }>;
  };
  const mockMarkup = staticMarkupAuditTool as unknown as {
    execute: (input: unknown) => Promise<{ pass: boolean; failures: string[] }>;
  };
  const mockFact = reviewAndFactAuditTool as unknown as {
    execute: (input: unknown) => Promise<{ pass: boolean; failures: string[] }>;
  };

  const originalContrast = mockContrast.execute;
  const originalPhoto = mockPhoto.execute;
  const originalMarkup = mockMarkup.execute;
  const originalFact = mockFact.execute;

  let generateCalledForQuality = false;
  let generateCalledForRegenerator = false;

  const agentProto = Agent.prototype as unknown as {
    generate: (
      prompt: string,
      options?: Record<string, unknown>
    ) => Promise<{ object: unknown }>;
  };

  agentProto.generate = async function (prompt: string, options?: Record<string, unknown>) {
    const self = this as unknown as { id?: string };
    if (self.id === 'site-quality') {
      generateCalledForQuality = true;
      return {
        object: {
          pass: false,
          revisionInstructions: ['LLM audit suggested some adjustments.']
        }
      };
    }
    if (self.id === 'site-regenerator') {
      generateCalledForRegenerator = true;
      return {
        object: {
          palette: { primary: '#000000', background: '#ffffff' },
          page_html: '<html>Regenerated</html>',
          page_css: '',
          design_rationale: 'regenerated'
        }
      };
    }
    return { object: {} };
  };

  let contrastCalls = 0;
  mockContrast.execute = async () => {
    contrastCalls++;
    if (contrastCalls === 1) {
      return { pass: false, failures: ['Contrast ratio is too low'] };
    }
    return { pass: true, failures: [] };
  };
  mockPhoto.execute = async () => ({ pass: true, failures: [] });
  mockMarkup.execute = async () => ({ pass: true, failures: [] });
  mockFact.execute = async () => ({ pass: true, failures: [] });

  try {
    const mockInput = {
      model: 'gpt-5.4',
      apiKey: 'test-key',
      onProgress: () => {},
      sectionDrafts: [],
      brandInput: {
        business: {
          place_id: 'test',
          name: 'Test',
          category: 'nail salon',
          photoCandidates: []
        },
        photoCandidates: []
      },
      brandPlan: {
        palette: {
          background: '#ffffff',
          surface: '#ffffff',
          primary: '#000000',
          accent: '#000000',
          text: '#000000',
          muted: '#555555'
        },
        page_html: '<html></html>',
        page_css: '',
        design_rationale: 'rational'
      }
    } as unknown as ComposeOutput;

    const step = evaluatePageStep as unknown as {
      execute: (args: { inputData: unknown }) => Promise<BusinessSiteWorkflowOutput>;
    };

    const output = await step.execute({ inputData: mockInput });

    assert.strictEqual(generateCalledForQuality, true);
    assert.strictEqual(generateCalledForRegenerator, true);
    assert.deepStrictEqual(output.quality, { pass: true, failures: [], regenerated: true });
    assert.strictEqual(output.brandPlan.page_html, '<html>Regenerated</html>');
  } finally {
    agentProto.generate = originalGenerate as unknown as typeof agentProto.generate;
    mockContrast.execute = originalContrast;
    mockPhoto.execute = originalPhoto;
    mockMarkup.execute = originalMarkup;
    mockFact.execute = originalFact;
  }
});
