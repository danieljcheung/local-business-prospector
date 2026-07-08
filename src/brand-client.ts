import type { OpenAICompatibleConfig } from '@mastra/core/llm';

import type { BrandInputBusiness, BrandPlan } from './llm-client.js';

export const DEFAULT_BRAND_MODEL = 'gpt-5.4';
export const DEFAULT_MASTRA_MODEL = 'openai/gpt-5.4';

export type SiteGenerationStage =
  | 'details'
  | 'assets'
  | 'strategy'
  | 'palette'
  | 'content'
  | 'photo-direction'
  | 'section-plan'
  | 'section-drafting'
  | 'composition'
  | 'evaluation'
  | 'regeneration'
  | 'rendering'
  | 'done';

export interface SiteGenerationProgressEvent {
  stage: SiteGenerationStage;
  message: string;
}

export type SiteGenerationProgressCallback = (event: SiteGenerationProgressEvent) => void;

export interface GenerateBrandPlanArgs {
  business: BrandInputBusiness;
  onProgress?: SiteGenerationProgressCallback;
}

export interface BrandPlanClient {
  generateBrandPlan(args: GenerateBrandPlanArgs): Promise<BrandPlan>;
}

export function toMastraModelId(model: string = DEFAULT_BRAND_MODEL, apiKey?: string): string | OpenAICompatibleConfig {
  const cleanModelId = model.replace(/^openai\//, '');
  const isOpenAI = cleanModelId.startsWith('gpt-') || cleanModelId.startsWith('o1') || cleanModelId.startsWith('o3') || cleanModelId.startsWith('o4');
  const activeKey = apiKey || process.env.OPENAI_API_KEY;
  if (isOpenAI && activeKey) {
    return {
      providerId: 'openai-compatible',
      modelId: cleanModelId,
      url: 'https://api.openai.com/v1',
      apiKey: activeKey
    } as unknown as OpenAICompatibleConfig; // Cast required to match the resolved union type exactly
  }
  return model.includes('/') ? model : `openai/${model}`;
}
