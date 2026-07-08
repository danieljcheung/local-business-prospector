import fs from 'node:fs';
import type { BrandPlanClient, GenerateBrandPlanArgs } from './brand-client.js';
import type { BrandPlan } from './llm-client.js';

export interface FixtureBrandClientOptions {
  fixturePath?: string;
}

export class FixtureBrandClient implements BrandPlanClient {
  fixturePath?: string;

  constructor({ fixturePath }: FixtureBrandClientOptions = {}) {
    this.fixturePath = fixturePath;
  }

  async generateBrandPlan({ business }: GenerateBrandPlanArgs): Promise<BrandPlan> {
    const fixturePath = this.fixturePath;
    if (!fixturePath || !fs.existsSync(fixturePath)) {
      throw new Error(`LLM fixture file not found: ${fixturePath}`);
    }

    const data = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as Record<string, BrandPlan>;
    const placeId = business?.place_id;
    if (!placeId || !Object.prototype.hasOwnProperty.call(data, placeId)) {
      throw new Error(`LLM fixture missing place id: ${placeId}`);
    }

    return data[placeId];
  }
}
