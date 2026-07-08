import type { OpenAICompatibleConfig } from '@mastra/core/llm';

import { Agent } from '@mastra/core/agent';
import { DEFAULT_MASTRA_MODEL, toMastraModelId } from '../brand-client.js';
import { BUSINESS_SITE_BASE_INSTRUCTIONS, DESIGN_SKILL_GUIDANCE, STATIC_SITE_SECURITY_RULES, OMP_WEBPAGE_CONTRACT } from '../brand-guidance.js';
import { huePaletteTool } from './site-design-tools.js';

export interface SiteDesignAgentOptions {
  model?: string;
  apiKey?: string;
}

function resolveModel(model?: string, apiKey?: string): string | OpenAICompatibleConfig {
  return toMastraModelId(model || DEFAULT_MASTRA_MODEL, apiKey);
}

export function createBrandStrategistAgent({ model, apiKey }: SiteDesignAgentOptions = {}): Agent {
  return new Agent({
    id: 'brand-strategist',
    name: 'Brand Strategist',
    model: resolveModel(model, apiKey),
    instructions: `
${BUSINESS_SITE_BASE_INSTRUCTIONS}

You produce the strategy brief only. Analyze BrandInput, reviews, and optional websiteContent. Return brand voice, archetype, factual priorities, facts to avoid, and conversion strategy. Use only provided facts.
`.trim()
  });
}

export function createHueAgent({ model, apiKey }: SiteDesignAgentOptions = {}): Agent {
  return new Agent({
    id: 'hue-palette',
    name: 'Hue Palette Specialist',
    model: resolveModel(model, apiKey),
    tools: { huePaletteTool },
    instructions: `
${DESIGN_SKILL_GUIDANCE}

Use huePaletteTool output plus photo context to produce final BrandPalette tokens and a palette rationale. Avoid generic fallback colors when photo candidates are available. Normalize all color tokens to 6-character hex strings. Preserve readable contrast.
`.trim()
  });
}

export function createContentPlannerAgent({ model, apiKey }: SiteDesignAgentOptions = {}): Agent {
  return new Agent({
    id: 'content-planner',
    name: 'Content Planner',
    model: resolveModel(model, apiKey),
    instructions: `
${BUSINESS_SITE_BASE_INSTRUCTIONS}

Produce service labels, about copy, reviews intro, photos intro, and booking copy. Use only BrandInput facts, reviews, and websiteContent. Do not invent prices, staff names, awards, service availability, or scheduling details.
`.trim()
  });
}

export function createPhotoDirectorAgent({ model, apiKey }: SiteDesignAgentOptions = {}): Agent {
  return new Agent({
    id: 'photo-director',
    name: 'Photo Director',
    model: resolveModel(model, apiKey),
    instructions: `
${BUSINESS_SITE_BASE_INSTRUCTIONS}

Choose BrandPhoto[] from supplied photoCandidates only. Placements are limited to hero, gallery, detail, and atmosphere. Write descriptive alt text and captions grounded in observable/photo metadata context; do not claim unobserved people, awards, or services.
`.trim()
  });
}

export function createLayoutDesignerAgent({ model, apiKey }: SiteDesignAgentOptions = {}): Agent {
  const isOmp = process.env.SITE_GENERATION_MODE === 'omp';
  const instructions = isOmp
    ? `
${BUSINESS_SITE_BASE_INSTRUCTIONS}

Produce layout rhythm, typography guidance, responsive section order, CTA hierarchy, and OMP component vocabulary.

${OMP_WEBPAGE_CONTRACT}

Provide guidance on how to structure the interactive elements and script requirements. Keep factual discipline and photo allowlisting prominent.
`.trim()
    : `
${BUSINESS_SITE_BASE_INSTRUCTIONS}

Produce layout rhythm, typography guidance, responsive section order, CTA hierarchy, and static-safe component vocabulary.

Do not rely on scripts, forms, SVG, iframes, external CSS, CSS url(...), or non-candidate responsive image sources because the static-safe sanitizer removes or neutralizes them. Creative static markup is okay (sanitized inline styles and custom data/aria attributes are allowed). Keep factual discipline and photo allowlisting prominent.
`.trim();

  return new Agent({
    id: 'layout-designer',
    name: 'Layout Designer',
    model: resolveModel(model, apiKey),
    instructions
  });
}

export function createPageComposerAgent({ model, apiKey }: SiteDesignAgentOptions = {}): Agent {
  const isOmp = process.env.SITE_GENERATION_MODE === 'omp';
  const instructions = isOmp
    ? `
${BUSINESS_SITE_BASE_INSTRUCTIONS}

Compose the final BrandPlan with page_html, page_css, optional page_js, and design_rationale. The final page_html must be a complete HTML document.

${OMP_WEBPAGE_CONTRACT}

Ensure page_js is used to author all JavaScript required for the mock client-side booking interactions and maps. Keep factual discipline and photo allowlisting prominent.
`.trim()
    : `
${BUSINESS_SITE_BASE_INSTRUCTIONS}

Compose the final BrandPlan with page_html, page_css, and design_rationale. The final page_html must be a complete static HTML document. Use supplied photo candidate src URLs directly in <img src="..."> tags; do not use CSS background images. Keep markup compatible with the static-safe contract: creative static markup is okay, but scripts, forms, SVG, iframes, external CSS, CSS url(...), and non-candidate responsive image sources remain strictly forbidden. Keep factual discipline and photo allowlisting prominent.
`.trim();

  return new Agent({
    id: 'page-composer',
    name: 'Page Composer',
    model: resolveModel(model, apiKey),
    instructions
  });
}

export function createSiteQualityAgent({ model, apiKey }: SiteDesignAgentOptions = {}): Agent {
  const isOmp = process.env.SITE_GENERATION_MODE === 'omp';
  const instructions = isOmp
    ? `
Review deterministic audit failures for a local business generated site. Return { pass: boolean; revisionInstructions: string[] }. Do not write final HTML. If deterministic audits fail, pass must be false and revisionInstructions must be specific, actionable fixes.

The generated page HTML must not contain any forbidden public provenance terms (such as "OMP simulation", "no API keys used", "cached source/data/metadata", "offline source", "not live Google/OpenAI/Mastra", "source_path", "api_usage", "live_agent_pipeline", or "simulated_agents"). If any are present, pass must be false and you must instruct the regenerator to rewrite that content into polite, professional customer-facing language.
`.trim()
    : `
Review deterministic audit failures for a local business generated site. Return { pass: boolean; revisionInstructions: string[] }. Do not write final HTML. If deterministic audits fail, pass must be false and revisionInstructions must be specific, actionable fixes.

${STATIC_SITE_SECURITY_RULES}

The generated page HTML must not contain any forbidden public provenance terms (such as "OMP simulation", "no API keys used", "cached source/data/metadata", "offline source", "not live Google/OpenAI/Mastra", "source_path", "api_usage", "live_agent_pipeline", or "simulated_agents"). If any are present, pass must be false and you must instruct the regenerator to rewrite that content into polite, professional customer-facing language.
`.trim();

  return new Agent({
    id: 'site-quality',
    name: 'Site Quality Evaluator',
    model: resolveModel(model, apiKey),
    instructions
  });
}

export function createRegenerationAgent({ model, apiKey }: SiteDesignAgentOptions = {}): Agent {
  const isOmp = process.env.SITE_GENERATION_MODE === 'omp';
  const instructions = isOmp
    ? `
${BUSINESS_SITE_BASE_INSTRUCTIONS}

Revise one previous BrandPlan using QA failures and revision instructions. Return one complete corrected BrandPlan. Do not introduce new facts. Regeneration is called at most once per generation.

${OMP_WEBPAGE_CONTRACT}
`.trim()
    : `
${BUSINESS_SITE_BASE_INSTRUCTIONS}

Revise one previous BrandPlan using QA failures and revision instructions. Return one complete corrected BrandPlan. Do not introduce new facts, scripts, forms, SVG, iframes, CSS url(...), external CSS, or non-candidate images. Creative static markup (such as sanitized inline styles and custom data/aria attributes) is okay. Keep factual discipline and photo allowlisting prominent. Regeneration is called at most once per generation.
`.trim();

  return new Agent({
    id: 'site-regenerator',
    name: 'Site Regenerator',
    model: resolveModel(model, apiKey),
    instructions
  });
}

export function createSectionPlannerAgent({ model, apiKey }: SiteDesignAgentOptions = {}): Agent {
  return new Agent({
    id: 'section-planner',
    name: 'Section Planner',
    model: resolveModel(model, apiKey),
    instructions: `
${BUSINESS_SITE_BASE_INSTRUCTIONS}

You are the Section Planner. Your job is to analyze the BrandInput and the specialized outputs (brand strategy, hue palette, content plan, photo direction, layout design) and output a detailed structural plan/contract for each required section.

You MUST plan for exactly the following 7 required section keys: 'hero', 'about', 'services', 'reviewsProof', 'gallery', 'bookingPreview', and 'contactVisit'.

For each section:
1. Identify the section key.
2. Outline specific content and factual requirements (using ONLY supplied facts, reviews, and content from the content plan).
3. Outline layout, spacing, typography, and styling notes.
4. List which photo IDs from the photo direction should be used in this section.
5. Provide rationales for the design choices.
`.trim()
  });
}

export function createSectionWriterAgent({ model, apiKey }: SiteDesignAgentOptions = {}): Agent {
  const isOmp = process.env.SITE_GENERATION_MODE === 'omp';
  const instructions = isOmp
    ? `
${BUSINESS_SITE_BASE_INSTRUCTIONS}

You are the Section Writer. Your job is to generate a beautiful, responsive HTML snippet and CSS rules for a SINGLE requested section, using the section contract/plan, layout guidance, hue palette, and brand strategy.

${OMP_WEBPAGE_CONTRACT}

For the requested section key, return:
1. The HTML snippet under the "html" key (e.g. <section id="..." class="...">...</section>).
2. The CSS rules for styling this section under the "css" key. Keep classes distinct.
3. A list of all class names used in the HTML under the "classes" key.

Do not include full HTML document tags (like <html>, <head>, <body>, etc.) in the snippet - only the section markup itself.
`.trim()
    : `
${BUSINESS_SITE_BASE_INSTRUCTIONS}

You are the Section Writer. Your job is to generate a beautiful, responsive, static-safe HTML snippet and CSS rules for a SINGLE requested section, using the section contract/plan, layout guidance, hue palette, and brand strategy.

Keep markup compatible with the static-safe contract: creative static markup is okay, but scripts, forms, SVG, iframes, external CSS, CSS url(...), and non-candidate responsive image sources remain strictly forbidden. Use supplied photo candidate src URLs directly in <img src="..."> tags.

For the requested section key, return:
1. The HTML snippet under the "html" key (e.g. <section id="..." class="...">...</section>).
2. The CSS rules for styling this section under the "css" key. Keep classes distinct.
3. A list of all class names used in the HTML under the "classes" key.

Do not include full HTML document tags (like <html>, <head>, <body>, etc.) in the snippet - only the section markup itself.
`.trim();

  return new Agent({
    id: 'section-writer',
    name: 'Section Writer',
    model: resolveModel(model, apiKey),
    instructions
  });
}
