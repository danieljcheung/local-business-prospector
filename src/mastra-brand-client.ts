import { DEFAULT_BRAND_MODEL, type BrandPlanClient, type GenerateBrandPlanArgs } from './brand-client.js';
import { FixtureBrandClient } from './fixture-brand-client.js';
import type { BrandPlan } from './llm-client.js';
import { runBusinessSiteNetwork, type BusinessSiteWorkflowInput, type BusinessSiteWorkflowOutput } from './mastra/site-design-workflow.js';

export type BusinessSiteNetworkRunner = (input: BusinessSiteWorkflowInput) => Promise<BusinessSiteWorkflowOutput>;

export interface MastraBrandClientOptions {
  apiKey?: string;
  model?: string;
  fixturePath?: string;
  runNetwork?: BusinessSiteNetworkRunner;
}

export class MastraBrandClient implements BrandPlanClient {
  model: string;
  fixtureClient?: FixtureBrandClient;
  runNetwork: BusinessSiteNetworkRunner;
  apiKey?: string;

  constructor({ apiKey, model, fixturePath, runNetwork = runBusinessSiteNetwork }: MastraBrandClientOptions = {}) {
    this.model = model || DEFAULT_BRAND_MODEL;
    this.runNetwork = runNetwork;

    if (fixturePath) {
      this.fixtureClient = new FixtureBrandClient({ fixturePath });
      return;
    }

    const activeKey = apiKey || process.env.OPENAI_API_KEY;
    if (!activeKey) {
      throw new Error('OPENAI_API_KEY is required for live Mastra site generation.');
    }
    this.apiKey = apiKey;
  }

  async generateBrandPlan({ business, onProgress }: GenerateBrandPlanArgs): Promise<BrandPlan> {
    if (this.fixtureClient) {
      return this.fixtureClient.generateBrandPlan({ business, onProgress });
    }

    const output = await this.runNetwork({ business, model: this.model, onProgress, apiKey: this.apiKey });
    return output.brandPlan;
  }
}
