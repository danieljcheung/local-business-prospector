import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { BRAND_SCHEMA, buildBrandInput, type BrandInput, type BrandInputBusiness, type BrandPalette, type BrandPlan } from '../llm-client.js';
import { toMastraModelId, type SiteGenerationProgressCallback } from '../brand-client.js';
import {
  contrastAuditTool,
  huePaletteTool,
  photoPlanAuditTool,
  reviewAndFactAuditTool,
  staticMarkupAuditTool
} from './site-design-tools.js';
import {
  createBrandStrategistAgent,
  createContentPlannerAgent,
  createHueAgent,
  createLayoutDesignerAgent,
  createPageComposerAgent,
  createPhotoDirectorAgent,
  createRegenerationAgent,
  createSiteQualityAgent,
  createSectionPlannerAgent,
  createSectionWriterAgent
} from './site-design-agents.js';
import { OMP_WEBPAGE_CONTRACT, buildRevisionGuidance, sanitizePromptPayload } from '../brand-guidance.js';

export interface BusinessSiteWorkflowInput {
  business: BrandInputBusiness;
  model?: string;
  onProgress?: SiteGenerationProgressCallback;
  apiKey?: string;
}

export interface BusinessSiteWorkflowOutput {
  brandPlan: BrandPlan;
  quality: { pass: boolean; failures: string[]; regenerated: boolean };
}

interface PreparedWorkflowInput {
  business: BrandInputBusiness;
  brandInput: BrandInput;
  model?: string;
  onProgress?: SiteGenerationProgressCallback;
  apiKey?: string;
}

interface StrategyOutput {
  brandVoice: string;
  archetype: string;
  factualPriorities: string[];
  factsToAvoid: string[];
  conversionStrategy: string;
}

interface HueOutput {
  palette: BrandPalette;
  paletteRationale: string;
  paletteCandidates: Array<{ photoId: string; colors: string[]; dominant: string | null }>;
  warnings: string[];
}

interface ContentOutput {
  services: string[];
  about: { heading: string; body: string };
  reviewsIntro: string;
  photosIntro: string;
  booking: { heading: string; body: string; disabledCta: string };
}

interface PhotoDirectionOutput {
  photoPlan: NonNullable<BrandPlan['photoPlan']>;
}

interface LayoutOutput {
  layoutRhythm: string;
  typographyGuidance: string;
  responsiveSectionOrder: string[];
  ctaHierarchy: string;
  componentVocabulary: string[];
}

interface ParallelDesignOutput {
  'brand-strategy': StrategyOutput;
  'hue-palette': HueOutput;
  'content-plan': ContentOutput;
  'photo-direction': PhotoDirectionOutput;
  'layout-design': LayoutOutput;
}

interface ComposeInput extends ParallelDesignOutput {
  business: BrandInputBusiness;
  brandInput: BrandInput;
  model?: string;
  onProgress?: SiteGenerationProgressCallback;
  apiKey?: string;
}

export interface SectionPlanItem {
  key: 'hero' | 'about' | 'services' | 'reviewsProof' | 'gallery' | 'bookingPreview' | 'contactVisit';
  requirements: string;
  layoutNotes: string;
  photos: string[];
  rationales: string;
}

export interface SectionPlanOutput {
  sections: SectionPlanItem[];
}

export interface SectionDraft {
  key: 'hero' | 'about' | 'services' | 'reviewsProof' | 'gallery' | 'bookingPreview' | 'contactVisit';
  html: string;
  css: string;
  classes: string[];
}

export interface SectionPlanStepOutput extends ComposeInput {
  sectionPlan: SectionPlanOutput;
}

export interface SectionDraftingStepOutput extends SectionPlanStepOutput {
  sectionDrafts: SectionDraft[];
}

export interface ComposeOutput extends SectionDraftingStepOutput {
  brandPlan: BrandPlan;
}

export interface QualityAgentOutput {
  pass: boolean;
  revisionInstructions: string[];
}

const workflowInputSchema = z.object({
  business: z.any(),
  model: z.string().optional(),
  onProgress: z.any().optional(),
  apiKey: z.string().optional()
});

const preparedInputSchema = z.object({
  business: z.any(),
  brandInput: z.any(),
  model: z.string().optional(),
  onProgress: z.any().optional(),
  apiKey: z.string().optional()
});

const strategySchema = z.object({
  brandVoice: z.string(),
  archetype: z.string(),
  factualPriorities: z.array(z.string()),
  factsToAvoid: z.array(z.string()),
  conversionStrategy: z.string()
});

const hueSchema = z.object({
  palette: z.object({
    background: z.string(),
    surface: z.string(),
    primary: z.string(),
    accent: z.string(),
    text: z.string(),
    muted: z.string()
  }),
  paletteRationale: z.string(),
  paletteCandidates: z.array(z.object({
    photoId: z.string(),
    colors: z.array(z.string()),
    dominant: z.string().nullable()
  })),
  warnings: z.array(z.string())
});

const contentSchema = z.object({
  services: z.array(z.string()),
  about: z.object({ heading: z.string(), body: z.string() }),
  reviewsIntro: z.string(),
  photosIntro: z.string(),
  booking: z.object({ heading: z.string(), body: z.string(), disabledCta: z.string() })
});

const photoDirectionSchema = z.object({
  photoPlan: z.array(z.object({
    photoId: z.string(),
    placement: z.enum(['hero', 'gallery', 'detail', 'atmosphere']),
    alt: z.string(),
    caption: z.string()
  }))
});

const layoutSchema = z.object({
  layoutRhythm: z.string(),
  typographyGuidance: z.string(),
  responsiveSectionOrder: z.array(z.string()),
  ctaHierarchy: z.string(),
  componentVocabulary: z.array(z.string())
});

const parallelOutputSchema = z.object({
  'brand-strategy': strategySchema,
  'hue-palette': hueSchema,
  'content-plan': contentSchema,
  'photo-direction': photoDirectionSchema,
  'layout-design': layoutSchema
});

const composeInputSchema = parallelOutputSchema.extend({
  business: z.any(),
  brandInput: z.any(),
  model: z.string().optional(),
  onProgress: z.any().optional(),
  apiKey: z.string().optional()
});

const sectionPlanItemSchema = z.object({
  key: z.enum(['hero', 'about', 'services', 'reviewsProof', 'gallery', 'bookingPreview', 'contactVisit']),
  requirements: z.string(),
  layoutNotes: z.string(),
  photos: z.array(z.string()),
  rationales: z.string()
});

const sectionPlanSchema = z.object({
  sections: z.array(sectionPlanItemSchema)
});

const sectionDraftSchema = z.object({
  key: z.enum(['hero', 'about', 'services', 'reviewsProof', 'gallery', 'bookingPreview', 'contactVisit']),
  html: z.string(),
  css: z.string(),
  classes: z.array(z.string())
});

const REQUIRED_SECTION_KEYS = ['hero', 'about', 'services', 'reviewsProof', 'gallery', 'bookingPreview', 'contactVisit'] as const;

export function assertCompleteSectionPlan(sectionPlan: SectionPlanOutput): void {
  const keys = new Set(sectionPlan.sections.map(section => section.key));
  const missing = REQUIRED_SECTION_KEYS.filter(key => !keys.has(key));
  if (missing.length > 0 || sectionPlan.sections.length !== REQUIRED_SECTION_KEYS.length) {
    throw new Error(`Generation failed: section plan must include exactly ${REQUIRED_SECTION_KEYS.join(', ')}; missing ${missing.join(', ') || 'none'}, received ${sectionPlan.sections.length}`);
  }
}

function collectHtmlClassNames(html: string): string[] {
  const classes = new Set<string>();
  const classAttrRegex = /(?:^|\s)class\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>]+))/gi;
  let match: RegExpExecArray | null;
  while ((match = classAttrRegex.exec(html)) !== null) {
    const classValue = match[1] || match[2] || match[3] || '';
    for (const token of classValue.split(/\s+/).filter(Boolean)) {
      classes.add(token);
    }
  }
  return [...classes].sort();
}

function collectSectionClassInventory(sectionDrafts: SectionDraft[]): string[] {
  return [...new Set(sectionDrafts.flatMap(draft => collectHtmlClassNames(draft.html)))].sort();
}

const sectionPlanStepOutputSchema = composeInputSchema.extend({
  sectionPlan: sectionPlanSchema
});

const sectionDraftingStepOutputSchema = sectionPlanStepOutputSchema.extend({
  sectionDrafts: z.array(sectionDraftSchema)
});

const composeOutputSchema = sectionDraftingStepOutputSchema.extend({
  brandPlan: z.any()
});

const qualityOutputSchema = z.object({
  pass: z.boolean(),
  revisionInstructions: z.array(z.string())
});

const workflowOutputSchema = z.object({
  brandPlan: z.any(),
  quality: z.object({
    pass: z.boolean(),
    failures: z.array(z.string()),
    regenerated: z.boolean()
  })
});

function emitProgress(onProgress: SiteGenerationProgressCallback | undefined, event: Parameters<SiteGenerationProgressCallback>[0]): void {
  onProgress?.(event);
}

export const retryConfig = {
  maxRetries: 3,
  baseDelayMs: 250,
  maxDelayMs: 60000
};

function getRecordValue(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function getRetryAfterMs(error: unknown): number | null {
  if (!error || typeof error !== 'object') {
    return null;
  }

  const record = error as Record<string, unknown>;
  const headers = getRecordValue(record, 'responseHeaders');
  if (headers && typeof headers === 'object') {
    const headerRecord = headers as Record<string, unknown>;
    const retryAfterMs = getRecordValue(headerRecord, 'retry-after-ms');
    if (typeof retryAfterMs === 'string' || typeof retryAfterMs === 'number') {
      const parsed = Number(retryAfterMs);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }

    const retryAfter = getRecordValue(headerRecord, 'retry-after');
    if (typeof retryAfter === 'string' || typeof retryAfter === 'number') {
      const parsed = Number(retryAfter);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed * 1000;
      }
    }
  }

  const cause = getRecordValue(record, 'cause');
  return getRetryAfterMs(cause);
}

function getRetryDelayMs(error: unknown, attempt: number): number {
  const retryAfterMs = getRetryAfterMs(error);
  const exponentialMs = retryConfig.baseDelayMs * Math.pow(2, attempt - 1);
  const preferredMs = retryAfterMs === null ? exponentialMs : Math.max(exponentialMs, retryAfterMs);
  return Math.min(preferredMs, retryConfig.maxDelayMs);
}

export function isTransientError(error: unknown): boolean {
  if (!error) {
    return false;
  }

  let message = '';
  let code = '';
  let name = '';
  let causeStr = '';

  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    const rawMessage = getRecordValue(record, 'message');
    const rawCode = getRecordValue(record, 'code');
    const rawName = getRecordValue(record, 'name');
    const rawStatusCode = getRecordValue(record, 'statusCode');
    const rawStatus = getRecordValue(record, 'status');
    const cause = getRecordValue(record, 'cause');

    if (typeof rawMessage === 'string') {
      message = rawMessage.toLowerCase();
    }
    if (typeof rawCode === 'string' || typeof rawCode === 'number') {
      code = String(rawCode).toLowerCase();
    }
    if (typeof rawName === 'string') {
      name = rawName.toLowerCase();
    }
    if (rawStatusCode === 429 || rawStatusCode === '429' || rawStatus === 429 || rawStatus === '429') {
      return true;
    }
    if (cause) {
      causeStr = String(cause).toLowerCase();
      if (isTransientError(cause)) {
        return true;
      }
    }
  }

  const stringified = String(error).toLowerCase();

  if (
    code === 'rate_limit_exceeded' ||
    message.includes('rate limit') ||
    causeStr.includes('rate limit') ||
    stringified.includes('rate limit')
  ) {
    return true;
  }

  const transientSubstrings = [
    'cannot connect to api',
    'other side closed',
    'connection closed',
    'connection refused',
    'connection reset',
    'timeout',
    'socket hang up',
    'und_err_socket',
    'econnreset',
    'econnrefused',
    'etimedout',
    'failedtoopensocket',
    'connectionrefused',
    'connectionclosed',
  ];

  for (const sub of transientSubstrings) {
    if (
      message.includes(sub) ||
      code.includes(sub) ||
      name.includes(sub) ||
      causeStr.includes(sub) ||
      stringified.includes(sub)
    ) {
      return true;
    }
  }

  return false;
}

export async function generateStructured<T>(
  agent: { generate: (messages: string, options: Record<string, unknown>) => Promise<{ object: T }> },
  prompt: string,
  schema: unknown,
  model?: string,
  apiKey?: string
): Promise<T> {
  const maxRetries = retryConfig.maxRetries;
  let attempt = 0;
  while (true) {
    try {
      const result = await agent.generate(prompt, {
        structuredOutput: {
          schema,
          model: toMastraModelId(model, apiKey)
        }
      });
      if (result.object === undefined || result.object === null) {
        throw new Error('Structured output object is missing');
      }
      return result.object;
    } catch (error: unknown) {
      attempt++;
      const isTransient = isTransientError(error);
      if (!isTransient || attempt > maxRetries) {
        let agentId = 'unknown';
        if (agent && typeof agent === 'object' && 'id' in agent && typeof agent.id === 'string') {
          agentId = agent.id;
        }

        let originalMsg = '';
        let errorCode: string | undefined;
        let errorStatus: number | undefined;

        if (error && typeof error === 'object') {
          if ('message' in error && typeof error.message === 'string') {
            originalMsg = error.message;
          }
          if ('code' in error && (typeof error.code === 'string' || typeof error.code === 'number')) {
            errorCode = String(error.code);
          }
          if ('status' in error && typeof error.status === 'number') {
            errorStatus = error.status;
          }
        }
        if (!originalMsg) {
          originalMsg = String(error);
        }

        const contextStr = `Mastra agent "${agentId}" failed after ${attempt} attempt${attempt === 1 ? '' : 's'}`;
        const finalError = new Error(`${contextStr}. Original error: ${originalMsg}`);

        if (error && typeof error === 'object') {
          finalError.cause = error;
        }
        // Use cast to attach standard properties on the error object for downstream consumption without using any
        const errorRecord = finalError as unknown as Record<string, unknown>;
        if (errorCode) {
          errorRecord.code = errorCode;
        }
        if (errorStatus) {
          errorRecord.status = errorStatus;
        }

        throw finalError;
      }

      if (retryConfig.baseDelayMs > 0) {
        const delayMs = getRetryDelayMs(error, attempt);
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, delayMs);
        await promise;
      }
    }
  }
}

async function executeTool<TOutput, TInput = unknown>(tool: unknown, input: TInput): Promise<TOutput> {
  const t = tool as { execute?: (input: TInput, context?: never) => Promise<unknown> };
  if (!t.execute) {
    throw new Error('Mastra tool is missing an execute function');
  }
  return (await t.execute(input)) as TOutput;
}

export function generationPrompt(title: string, payload: unknown): string {
  let revision = '';
  if (payload && typeof payload === 'object') {
    revision = buildRevisionGuidance('brandInput' in payload ? payload.brandInput : payload);
  }
  return `${title}\n\n${revision}\n\nReturn only structured output for the requested schema.\n\nInput JSON:\n${JSON.stringify(sanitizePromptPayload(payload), null, 2)}`;
}

function collectAuditFailures(results: Array<{ pass: boolean; failures: string[] }>): string[] {
  return results.flatMap(result => result.pass ? [] : result.failures);
}

export function assertBrandPlanForEvaluation(brandPlan: unknown): asserts brandPlan is BrandPlan {
  if (!brandPlan || typeof brandPlan !== 'object') {
    throw new Error('Page composition did not return a BrandPlan object; cannot evaluate generated site quality.');
  }
}

async function runDeterministicAudits(brandPlan: BrandPlan, brandInput: BrandInput): Promise<string[]> {
  const auditResults: Array<{ pass: boolean; failures: string[] }> = [];

  if (brandPlan.palette) {
    auditResults.push(await executeTool<{ pass: boolean; failures: string[] }>(contrastAuditTool, {
      palette: brandPlan.palette,
      pageCss: brandPlan.page_css
    }));
  } else {
    auditResults.push({ pass: false, failures: ['BrandPlan palette is required for contrast audit'] });
  }

  auditResults.push(await executeTool<{ pass: boolean; failures: string[] }>(photoPlanAuditTool, {
    photoPlan: brandPlan.photoPlan || [],
    pageHtml: brandPlan.page_html,
    photoCandidates: brandInput.photoCandidates.map(candidate => ({ photoId: candidate.photoId, src: candidate.src }))
  }));

  if (process.env.SITE_GENERATION_MODE !== 'omp') {
    auditResults.push(await executeTool<{ pass: boolean; failures: string[] }>(staticMarkupAuditTool, {
      pageHtml: brandPlan.page_html,
      pageCss: brandPlan.page_css
    }));
  }

  auditResults.push(await executeTool<{ pass: boolean; failures: string[] }>(reviewAndFactAuditTool, {
    business: brandInput,
    pageHtml: brandPlan.page_html
  }));

  return collectAuditFailures(auditResults);
}

const prepareInputStep = createStep({
  id: 'prepare-input',
  inputSchema: workflowInputSchema,
  outputSchema: preparedInputSchema,
  execute: async ({ inputData }) => {
    const input = inputData as BusinessSiteWorkflowInput;
    emitProgress(input.onProgress, { stage: 'assets', message: 'Preparing brand input and assets' });
    return {
      business: input.business,
      brandInput: buildBrandInput(input.business),
      model: input.model,
      onProgress: input.onProgress,
      apiKey: input.apiKey
    } satisfies PreparedWorkflowInput;
  }
});

const brandStrategyStep = createStep({
  id: 'brand-strategy',
  inputSchema: preparedInputSchema,
  outputSchema: strategySchema,
  execute: async ({ inputData }) => {
    const input = inputData as PreparedWorkflowInput;
    emitProgress(input.onProgress, { stage: 'strategy', message: 'Defining brand strategy' });
    return generateStructured<StrategyOutput>(
      createBrandStrategistAgent({ model: input.model, apiKey: input.apiKey }),
      generationPrompt('Produce brand strategy for this BrandInput.', input.brandInput),
      strategySchema,
      input.model,
      input.apiKey
    );
  }
});

const huePaletteStep = createStep({
  id: 'hue-palette',
  inputSchema: preparedInputSchema,
  outputSchema: hueSchema,
  execute: async ({ inputData }) => {
    const input = inputData as PreparedWorkflowInput;
    emitProgress(input.onProgress, { stage: 'palette', message: 'Extracting Hue palette' });
    const paletteAudit = await executeTool<{ paletteCandidates: Array<{ photoId: string; colors: string[]; dominant: string | null }>; warnings: string[] }>(huePaletteTool, {
      photoCandidates: input.brandInput.photoCandidates.map(candidate => ({ photoId: candidate.photoId, src: candidate.src }))
    });
    return generateStructured<HueOutput>(
      createHueAgent({ model: input.model, apiKey: input.apiKey }),
      generationPrompt('Produce final BrandPalette tokens and rationale from Hue candidates.', {
        brandInput: input.brandInput,
        huePaletteToolOutput: paletteAudit
      }),
      hueSchema,
      input.model,
      input.apiKey
    );
  }
});

const contentPlanStep = createStep({
  id: 'content-plan',
  inputSchema: preparedInputSchema,
  outputSchema: contentSchema,
  execute: async ({ inputData }) => {
    const input = inputData as PreparedWorkflowInput;
    emitProgress(input.onProgress, { stage: 'content', message: 'Planning factual content' });
    return generateStructured<ContentOutput>(
      createContentPlannerAgent({ model: input.model, apiKey: input.apiKey }),
      generationPrompt('Produce factual content plan for this BrandInput.', input.brandInput),
      contentSchema,
      input.model,
      input.apiKey
    );
  }
});

const photoDirectionStep = createStep({
  id: 'photo-direction',
  inputSchema: preparedInputSchema,
  outputSchema: photoDirectionSchema,
  execute: async ({ inputData }) => {
    const input = inputData as PreparedWorkflowInput;
    emitProgress(input.onProgress, { stage: 'photo-direction', message: 'Selecting photo direction' });
    return generateStructured<PhotoDirectionOutput>(
      createPhotoDirectorAgent({ model: input.model, apiKey: input.apiKey }),
      generationPrompt('Choose BrandPhoto[] from supplied photo candidates only.', input.brandInput),
      photoDirectionSchema,
      input.model,
      input.apiKey
    );
  }
});

const layoutDesignStep = createStep({
  id: 'layout-design',
  inputSchema: preparedInputSchema,
  outputSchema: layoutSchema,
  execute: async ({ inputData }) => {
    const input = inputData as PreparedWorkflowInput;
    return generateStructured<LayoutOutput>(
      createLayoutDesignerAgent({ model: input.model, apiKey: input.apiKey }),
      generationPrompt('Produce static-safe layout guidance.', input.brandInput),
      layoutSchema,
      input.model,
      input.apiKey
    );
  }
});

const sectionPlanStep = createStep({
  id: 'section-plan',
  inputSchema: composeInputSchema,
  outputSchema: sectionPlanStepOutputSchema,
  execute: async ({ inputData }) => {
    const input = inputData as ComposeInput;
    emitProgress(input.onProgress, { stage: 'section-plan', message: 'Generating section contracts' });
    const sectionPlan = await generateStructured<SectionPlanOutput>(
      createSectionPlannerAgent({ model: input.model, apiKey: input.apiKey }),
      generationPrompt('Generate section contracts for the 7 required sections: hero, about, services, reviewsProof, gallery, bookingPreview, contactVisit. Base them on the parallel design outputs.', {
        'brand-strategy': input['brand-strategy'],
        'hue-palette': input['hue-palette'],
        'content-plan': input['content-plan'],
        'photo-direction': input['photo-direction'],
        'layout-design': input['layout-design'],
        brandInput: input.brandInput
      }),
      sectionPlanSchema,
      input.model,
      input.apiKey
    );
    assertCompleteSectionPlan(sectionPlan);
    const normalizedSectionPlan: SectionPlanOutput = {
      sections: REQUIRED_SECTION_KEYS.map(key => sectionPlan.sections.find(section => section.key === key) as SectionPlanItem)
    };
    return {
      ...input,
      sectionPlan: normalizedSectionPlan
    } satisfies SectionPlanStepOutput;
  }
});

export const sectionDraftingStep = createStep({
  id: 'section-drafting',
  inputSchema: sectionPlanStepOutputSchema,
  outputSchema: sectionDraftingStepOutputSchema,
  execute: async ({ inputData }) => {
    const input = inputData as SectionPlanStepOutput;
    emitProgress(input.onProgress, { stage: 'section-drafting', message: 'Drafting page sections' });

    const sectionDrafts: SectionDraft[] = [];
    for (const section of input.sectionPlan.sections) {
      const prompt = `
Generate section draft for key: "${section.key}".

Section Contract:
- Requirements: ${section.requirements}
- Layout Notes: ${section.layoutNotes}
- Chosen Photos: ${JSON.stringify(section.photos)}
- Rationale: ${section.rationales}

Overall Design Context:
- Brand Strategy: ${JSON.stringify(input['brand-strategy'])}
- Hue Palette: ${JSON.stringify(input['hue-palette'])}
- Content Plan: ${JSON.stringify(input['content-plan'])}
- Layout Design: ${JSON.stringify(input['layout-design'])}
- Photo Direction: ${JSON.stringify(input['photo-direction'])}
- Brand Input: ${JSON.stringify(input.brandInput)}

Follow the section writer instructions to produce static-safe HTML and CSS for this section only.
      `.trim();

      const draft = await generateStructured<{ html: string; css: string; classes: string[] }>(
        createSectionWriterAgent({ model: input.model, apiKey: input.apiKey }),
        prompt,
        z.object({
          html: z.string(),
          css: z.string(),
          classes: z.array(z.string())
        }),
        input.model,
        input.apiKey
      );

      sectionDrafts.push({
        key: section.key,
        html: draft.html,
        css: draft.css,
        classes: collectHtmlClassNames(draft.html)
      } satisfies SectionDraft);
    }

    return {
      ...input,
      sectionDrafts
    } satisfies SectionDraftingStepOutput;
  }
});

const composePageStep = createStep({
  id: 'compose-page',
  inputSchema: sectionDraftingStepOutputSchema,
  outputSchema: composeOutputSchema,
  execute: async ({ inputData }) => {
    const input = inputData as SectionDraftingStepOutput;
    emitProgress(input.onProgress, { stage: 'composition', message: 'Composing complete static page' });
    const sectionClassInventory = collectSectionClassInventory(input.sectionDrafts);
    const sectionCssBundle = input.sectionDrafts.map(draft => `/* ${draft.key} */\n${draft.css}`).join('\n\n');
    const isOmp = process.env.SITE_GENERATION_MODE === 'omp';
    const composePrompt = `
Compose the final complete BrandPlan.
Instructions:
1. You MUST use the sectionDrafts as the source of truth.
2. Run a unified CSS-system pass against sectionClassInventory and produce complete page_css.
3. Every CSS class used in page_html must be fully styled in page_css. The page_css must be a cohesive, high-quality, and complete stylesheet (not a sparse header-only stylesheet), fully styling all layout grids, typography levels, cards, CTAs, and interactive elements.
4. Retain all 7 required sections in this exact order: hero, about, services, reviewsProof, gallery, bookingPreview, contactVisit.
5. You MUST explicitly wrap or tag each section container in page_html with a data-section attribute set to its section key (e.g. data-section="hero", data-section="about", data-section="services", data-section="reviewsProof", data-section="gallery", data-section="bookingPreview", data-section="contactVisit").
6. The data-section attributes MUST appear in the page_html in exactly this order: hero -> about -> services -> reviewsProof -> gallery -> bookingPreview -> contactVisit.
7. Use the sectionCssBundle as raw material, but remove duplicates and harmonize it into one coherent stylesheet.
8. If photo candidates exist in the input, you MUST include at least one allowed candidate image in the final page_html and the gallery/media section must use only allowed candidate photos.
9. Inspiration Only: Design should feel premium and editorial (inspired by high-end boutique salons like Elle Nail Bar), but you must NEVER copy or use any names, copy, addresses, prices, booking URLs, fonts, imagery, or factual claims from that reference salon.
10. JSON Schema compliance: If you populate 'photoPlan', it MUST contain at most 6 items. If you populate 'booking', its 'disabledCta' property MUST be a string (e.g., "Call to Confirm Availability" or "Book online"), NOT a boolean.
${isOmp ? `\nOMP Webpage Generation Rules:\n${OMP_WEBPAGE_CONTRACT}\n` : ''}
Input Context:
${JSON.stringify({
  'brand-strategy': input['brand-strategy'],
  'hue-palette': input['hue-palette'],
  'content-plan': input['content-plan'],
  'photo-direction': input['photo-direction'],
  'layout-design': input['layout-design'],
  brandInput: input.brandInput,
  sectionDrafts: input.sectionDrafts,
  sectionClassInventory,
  sectionCssBundle
}, null, 2)}
`;
    const brandPlan = await generateStructured<BrandPlan>(
      createPageComposerAgent({ model: input.model, apiKey: input.apiKey }),
      composePrompt,
      BRAND_SCHEMA,
      input.model,
      input.apiKey
    );
    return { ...input, brandPlan } satisfies ComposeOutput;
  }
});

export const evaluatePageStep = createStep({
  id: 'evaluate-page',
  inputSchema: composeOutputSchema,
  outputSchema: workflowOutputSchema,
  execute: async ({ inputData }) => {
    const input = inputData as ComposeOutput;
    emitProgress(input.onProgress, { stage: 'evaluation', message: 'Evaluating generated site quality' });

    assertBrandPlanForEvaluation(input.brandPlan);
    let failures = await runDeterministicAudits(input.brandPlan, input.brandInput);

    const forceLLMReview =
      process.env.FORCE_LLM_QUALITY_REVIEW === 'true' ||
      process.env.FORCE_QUALITY_REVIEW === 'true' ||
      process.env.CONSERVATIVE_QUALITY_REVIEW === 'true';

    if (failures.length === 0 && !forceLLMReview) {
      return { brandPlan: input.brandPlan, quality: { pass: true, failures: [], regenerated: false } } satisfies BusinessSiteWorkflowOutput;
    }

    const quality = await generateStructured<QualityAgentOutput>(
      createSiteQualityAgent({ model: input.model, apiKey: input.apiKey }),
      generationPrompt('Review deterministic audit failures and return pass plus revision instructions.', {
        failures,
        brandInput: input.brandInput,
        brandPlan: input.brandPlan
      }),
      qualityOutputSchema,
      input.model,
      input.apiKey
    );

    if (failures.length === 0 && quality.pass) {
      return { brandPlan: input.brandPlan, quality: { pass: true, failures: [], regenerated: false } } satisfies BusinessSiteWorkflowOutput;
    }
    failures = [...failures, ...quality.revisionInstructions.filter(Boolean)];
    const sectionClassInventory = collectSectionClassInventory(input.sectionDrafts);
    const sectionCssBundle = input.sectionDrafts.map(draft => `/* ${draft.key} */\n${draft.css}`).join('\n\n');
    const isOmp = process.env.SITE_GENERATION_MODE === 'omp';
    emitProgress(input.onProgress, { stage: 'regeneration', message: 'Regenerating once from quality feedback' });
    const regenerationPrompt = `
Regenerate one corrected BrandPlan from QA failures.
Instructions:
1. You MUST use the sectionDrafts as the source of truth.
2. Run a unified CSS-system pass against sectionClassInventory and produce complete page_css.
3. Every CSS class used in page_html must be fully styled in page_css. The page_css must be a cohesive, high-quality, and complete stylesheet (not a sparse header-only stylesheet), fully styling all layout grids, typography levels, cards, CTAs, and interactive elements.
4. Retain all 7 required sections in this exact order: hero, about, services, reviewsProof, gallery, bookingPreview, contactVisit.
5. You MUST explicitly wrap or tag each section container in page_html with a data-section attribute set to its section key (e.g. data-section="hero", data-section="about", data-section="services", data-section="reviewsProof", data-section="gallery", data-section="bookingPreview", data-section="contactVisit").
6. The data-section attributes MUST appear in the page_html in exactly this order: hero -> about -> services -> reviewsProof -> gallery -> bookingPreview -> contactVisit.
7. Use the sectionCssBundle as raw material, but remove duplicates and harmonize it into one coherent stylesheet.
8. If photo candidates exist in the input, you MUST include at least one allowed candidate image in the final page_html and the gallery/media section must use only allowed candidate photos.
9. Inspiration Only: Design should feel premium and editorial (inspired by high-end boutique salons like Elle Nail Bar), but you must NEVER copy or use any names, copy, addresses, prices, booking URLs, fonts, imagery, or factual claims from that reference salon.
10. Address the following QA failures:
${failures.map(f => `- ${f}`).join('\n')}
11. JSON Schema compliance: If you populate 'photoPlan', it MUST contain at most 6 items. If you populate 'booking', its 'disabledCta' property MUST be a string (e.g., "Call to Confirm Availability" or "Book online"), NOT a boolean.
${isOmp ? `\nOMP Webpage Generation Rules:\n${OMP_WEBPAGE_CONTRACT}\n` : ''}
Input Context:
${JSON.stringify({
  brandInput: input.brandInput,
  previousBrandPlan: input.brandPlan,
  sectionDrafts: input.sectionDrafts,
  sectionClassInventory,
  sectionCssBundle
}, null, 2)}
`;

    const regeneratedPlan = await generateStructured<BrandPlan>(
      createRegenerationAgent({ model: input.model, apiKey: input.apiKey }),
      regenerationPrompt,
      BRAND_SCHEMA,
      input.model,
      input.apiKey
    );

    const regeneratedFailures = await runDeterministicAudits(regeneratedPlan, input.brandInput);
    if (regeneratedFailures.length > 0) {
      throw new Error(`Generation failed: Mastra quality evaluation failed: ${regeneratedFailures.join('; ')}`);
    }

    return { brandPlan: regeneratedPlan, quality: { pass: true, failures: [], regenerated: true } } satisfies BusinessSiteWorkflowOutput;
  }
});

function createBusinessSiteWorkflow() {
  return (createWorkflow({
    id: 'business-site-network',
    inputSchema: workflowInputSchema,
    outputSchema: workflowOutputSchema
  }) as unknown as {
    then: (step: typeof prepareInputStep) => {
      parallel: (steps: unknown[]) => {
        map: (
          mapper: (args: { inputData: ParallelDesignOutput; getStepResult: <T>(step: string) => T }) => ComposeInput,
          options: { id: string }
        ) => {
          then: (step: typeof sectionPlanStep) => {
            then: (step: typeof sectionDraftingStep) => {
              then: (step: typeof composePageStep) => {
                then: (step: typeof evaluatePageStep) => {
                  commit: () => {
                    createRun: () => Promise<{
                      start: (args: { inputData: unknown }) => Promise<{
                        status: string;
                        result?: unknown;
                        error?: unknown;
                      }>;
                    }>;
                  };
                };
              };
            };
          };
        };
      };
    };
  })
    .then(prepareInputStep)
    .parallel([
      brandStrategyStep,
      huePaletteStep,
      contentPlanStep,
      photoDirectionStep,
      layoutDesignStep
    ])
    .map(({ inputData, getStepResult }: { inputData: ParallelDesignOutput; getStepResult: <T>(step: string) => T }) => {
      const prepared = getStepResult<PreparedWorkflowInput>('prepare-input');
      return {
        ...inputData,
        business: prepared.business,
        brandInput: prepared.brandInput,
        model: prepared.model,
        onProgress: prepared.onProgress,
        apiKey: prepared.apiKey
      } satisfies ComposeInput;
    }, { id: 'merge-parallel-design' })
    .then(sectionPlanStep)
    .then(sectionDraftingStep)
    .then(composePageStep)
    .then(evaluatePageStep)
    .commit();
}

export async function runBusinessSiteNetwork(input: BusinessSiteWorkflowInput): Promise<BusinessSiteWorkflowOutput> {
  const workflow = createBusinessSiteWorkflow();
  const run = await workflow.createRun();
  const result = await run.start({ inputData: input });
  if (result.status !== 'success') {
    throw result.status === 'failed' ? result.error : new Error(`Generation failed: Mastra workflow ended with status ${result.status}`);
  }
  return result.result as BusinessSiteWorkflowOutput;
}
