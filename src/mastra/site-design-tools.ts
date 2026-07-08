import sharp from 'sharp';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { sanitizeCss, sanitizeHtml } from '../site-generator.js';
import { hasPublicProvenance } from '../brand-guidance.js';
import type { BrandInput, BrandPalette, BrandPhoto } from '../llm-client.js';

const MAX_HUE_PHOTOS = 6;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

const brandPaletteSchema = z.object({
  background: z.string(),
  surface: z.string(),
  primary: z.string(),
  accent: z.string(),
  text: z.string(),
  muted: z.string()
});

const brandPhotoSchema = z.object({
  photoId: z.string(),
  placement: z.enum(['hero', 'gallery', 'detail', 'atmosphere']),
  alt: z.string(),
  caption: z.string()
});

const photoCandidateSchema = z.object({
  photoId: z.string(),
  src: z.string()
});

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function toHexByte(value: number): string {
  return clampByte(value).toString(16).padStart(2, '0');
}

function bucketChannel(value: number): number {
  return clampByte(Math.round(value / 24) * 24);
}

function bucketKey(r: number, g: number, b: number): string {
  return `${bucketChannel(r)},${bucketChannel(g)},${bucketChannel(b)}`;
}

function bucketToHex(key: string): string {
  const [r, g, b] = key.split(',').map(value => Number.parseInt(value, 10));
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
}

export async function extractPaletteFromImageBuffer(buffer: Buffer): Promise<{ colors: string[]; dominant: string | null }> {
  try {
    const { data, info } = await sharp(buffer)
      .resize(64, 64, { fit: 'inside' })
      .raw()
      .toBuffer({ resolveWithObject: true });

    const buckets = new Map<string, number>();
    const channels = info.channels || 3;
    for (let offset = 0; offset + channels <= data.length; offset += channels) {
      const alpha = channels >= 4 ? data[offset + 3] : 255;
      if (alpha === 0) {
        continue;
      }
      const key = bucketKey(data[offset], data[offset + 1], data[offset + 2]);
      buckets.set(key, (buckets.get(key) || 0) + 1);
    }

    const colors = [...buckets.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([key]) => bucketToHex(key));

    return { colors, dominant: colors[0] || null };
  } catch {
    return { colors: [], dominant: null };
  }
}

async function responseToCappedBuffer(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new Error(`image response exceeded ${maxBytes} bytes`);
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    const chunk = Buffer.from(value);
    totalBytes += chunk.byteLength;
    if (totalBytes > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // Ignore stream cancellation errors.
      }
      throw new Error(`image response exceeded ${maxBytes} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export const huePaletteTool = createTool({
  id: 'hue-palette',
  description: 'Extract coarse Hue-style color candidates from supplied photo URLs.',
  inputSchema: z.object({
    photoCandidates: z.array(photoCandidateSchema)
  }),
  outputSchema: z.object({
    paletteCandidates: z.array(z.object({
      photoId: z.string(),
      colors: z.array(z.string()),
      dominant: z.string().nullable()
    })),
    warnings: z.array(z.string())
  }),
  execute: async ({ photoCandidates }) => {
    const paletteCandidates: Array<{ photoId: string; colors: string[]; dominant: string | null }> = [];
    const warnings: string[] = [];

    for (const candidate of photoCandidates.slice(0, MAX_HUE_PHOTOS)) {
      let url: URL;
      try {
        url = new URL(candidate.src);
      } catch {
        warnings.push(`Palette skipped ${candidate.photoId}: invalid URL`);
        continue;
      }

      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        warnings.push(`Palette skipped ${candidate.photoId}: unsupported URL protocol`);
        continue;
      }

      try {
        const response = await fetch(url);
        if (!response.ok) {
          warnings.push(`Palette skipped ${candidate.photoId}: fetch status ${response.status}`);
          continue;
        }
        const buffer = await responseToCappedBuffer(response, MAX_IMAGE_BYTES);
        const palette = await extractPaletteFromImageBuffer(buffer);
        paletteCandidates.push({ photoId: candidate.photoId, ...palette });
        if (palette.colors.length === 0) {
          warnings.push(`Palette skipped ${candidate.photoId}: no decodable opaque pixels`);
        }
      } catch (error) {
        warnings.push(`Palette skipped ${candidate.photoId}: ${(error as Error).message}`);
      }
    }

    return { paletteCandidates, warnings };
  }
});

function parseHexColor(value: string | undefined): [number, number, number] | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(value || '');
  if (!match) {
    return null;
  }
  const hex = match[1];
  return [
    Number.parseInt(hex.slice(0, 2), 16),
    Number.parseInt(hex.slice(2, 4), 16),
    Number.parseInt(hex.slice(4, 6), 16)
  ];
}

function relativeLuminance(hex: string): number | null {
  const rgb = parseHexColor(hex);
  if (!rgb) {
    return null;
  }

  const [r, g, b] = rgb.map(channel => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(foreground: string, background: string): number {
  const fg = relativeLuminance(foreground);
  const bg = relativeLuminance(background);
  if (fg === null || bg === null) {
    return 0;
  }
  const lighter = Math.max(fg, bg);
  const darker = Math.min(fg, bg);
  return (lighter + 0.05) / (darker + 0.05);
}

function cssUsesPrimaryAsFill(palette: BrandPalette, pageCss: string): boolean {
  const primary = palette.primary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fillRegex = new RegExp(`(?:background|background-color)\\s*:\\s*(?:${primary}|var\\(--primary\\))`, 'i');
  return fillRegex.test(pageCss);
}

export const contrastAuditTool = createTool({
  id: 'contrast-audit',
  description: 'Audit required WCAG text contrast ratios for generated brand tokens.',
  inputSchema: z.object({
    palette: brandPaletteSchema,
    pageCss: z.string()
  }),
  outputSchema: z.object({
    pass: z.boolean(),
    ratios: z.record(z.string(), z.number()),
    failures: z.array(z.string())
  }),
  execute: async ({ palette, pageCss }) => {
    const ratios: Record<string, number> = {
      'text/background': Number(contrastRatio(palette.text, palette.background).toFixed(2)),
      'text/surface': Number(contrastRatio(palette.text, palette.surface).toFixed(2))
    };
    const failures: string[] = [];

    if (ratios['text/background'] < 4.5) {
      failures.push(`text on background contrast ${ratios['text/background']} is below 4.5`);
    }
    if (ratios['text/surface'] < 4.5) {
      failures.push(`text on surface contrast ${ratios['text/surface']} is below 4.5`);
    }

    if (cssUsesPrimaryAsFill(palette as BrandPalette, pageCss)) {
      ratios['white/primary'] = Number(contrastRatio('#ffffff', palette.primary).toFixed(2));
      if (ratios['white/primary'] < 4.5) {
        failures.push(`white on primary contrast ${ratios['white/primary']} is below 4.5`);
      }
    }

    return { pass: failures.length === 0, ratios, failures };
  }
});

export const photoPlanAuditTool = createTool({
  id: 'photo-plan-audit',
  description: 'Verify selected photo plan uses only candidate URLs embedded in page HTML.',
  inputSchema: z.object({
    photoPlan: z.array(brandPhotoSchema),
    pageHtml: z.string(),
    photoCandidates: z.array(photoCandidateSchema)
  }),
  outputSchema: z.object({
    pass: z.boolean(),
    failures: z.array(z.string())
  }),
  execute: async ({ photoPlan, pageHtml, photoCandidates }) => {
    const failures: string[] = [];
    const candidateById = new Map(photoCandidates.map(candidate => [candidate.photoId, candidate]));
    const candidateSrcs = new Set(photoCandidates.map(candidate => candidate.src).filter(Boolean));

    if (photoCandidates.length > 0) {
      const hasAnyCandidate = photoCandidates.some(c => c.src && pageHtml.includes(c.src));
      if (!hasAnyCandidate) {
        failures.push('page_html must include at least one allowed candidate photo image when photo candidates exist');
      }

      // Check all <img> tags in pageHtml
      const imgMatches = [...pageHtml.matchAll(/<img\b[^>]+src\s*=\s*["']([^"']+)["']/gi)];
      for (const match of imgMatches) {
        const src = match[1];
        if (!candidateSrcs.has(src)) {
          failures.push(`image tag in page_html uses non-candidate URL: ${src}`);
        }
      }
    }

    for (const selected of photoPlan) {
      const candidate = candidateById.get(selected.photoId);
      if (!candidate) {
        failures.push(`selected photoId is not a candidate: ${selected.photoId}`);
        continue;
      }
      if (!pageHtml.includes(candidate.src)) {
        failures.push(`selected photo src missing from page_html: ${selected.photoId}`);
      }
    }

    const googleImageUrls = pageHtml.match(/https?:\/\/[^"'\s>]*lh3\.googleusercontent\.com[^"'\s<)]*/gi) || [];
    for (const url of googleImageUrls) {
      if (!candidateSrcs.has(url)) {
        failures.push(`page_html includes non-candidate Google image URL: ${url}`);
      }
    }

    return { pass: failures.length === 0, failures };
  }
});

function isCompleteHtmlDocument(pageHtml: string): boolean {
  return /<!doctype\s+html/i.test(pageHtml)
    && /<html\b/i.test(pageHtml)
    && /<head\b/i.test(pageHtml)
    && /<body\b/i.test(pageHtml)
    && /<\/html>/i.test(pageHtml);
}

function hasForbiddenHtml(html: string): boolean {
  return /<\s*(script|iframe|embed|object|form|input|textarea|select|base|svg)\b/i.test(html)
    || /\son[a-z]+\s*=/i.test(html)
    || /(?:href|src)\s*=\s*["']?\s*(?:javascript|data|vbscript):/i.test(html)
    || /http-equiv\s*=\s*["']?refresh/i.test(html);
}

function stripTrustedRuntimeHtml(html: string): string {
  return html.replace(/<script\b(?=[^>]*\bdata-lbp-trusted-booking-script\s*=\s*["']booking-modal-v1["'])[^>]*>[\s\S]*?<\/script>/gi, '');
}

function decodeCssEscapesForAudit(css: string): string {
  return css.replace(/\\([0-9a-fA-F]{1,6}\s?|.)/g, (_match, escaped: string) => {
    const hex = /^[0-9a-fA-F]/.test(escaped) ? escaped.trim() : '';
    if (!hex) return escaped;
    const codePoint = parseInt(hex, 16);
    return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : '';
  });
}

function cssHasForbidden(css: string): boolean {
  const decoded = decodeCssEscapesForAudit(css);
  return /@import\b/i.test(decoded)
    || /expression\s*\(/i.test(decoded)
    || /url\s*\(/i.test(decoded)
    || /(^|[;{]\s*)behavior\s*:/i.test(decoded);
}

function hasSemanticEvidence(html: string, section: 'hero' | 'about' | 'services' | 'reviewsProof' | 'gallery' | 'bookingPreview' | 'contactVisit'): boolean {
  const cleanHtml = html.replace(/<!--[\s\S]*?-->/g, ''); // ignore comments
  const semanticAttr = '(?:class|id|aria-label|aria-labelledby)';
  const headings = [...cleanHtml.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)];

  switch (section) {
    case 'hero': {
      const regexAttr = new RegExp(`${semanticAttr}\\s*=\\s*["'][^"']*(?:hero|masthead|intro|welcome)[^"']*["']`, 'i');
      const hasHeading = headings.some(match => /hero|masthead|intro|welcome|salon|barber|spa|beauty/i.test(match[2]) || match[1] === '1');
      return regexAttr.test(cleanHtml) || hasHeading;
    }
    case 'about': {
      const regexAttr = new RegExp(`${semanticAttr}\\s*=\\s*["'][^"']*(?:about|story|history|who-we-are|our-team|background)[^"']*["']`, 'i');
      const hasHeading = headings.some(match => /about|story|history|who\s+we\s+are|our\s+team|background/i.test(match[2]));
      return regexAttr.test(cleanHtml) || hasHeading;
    }
    case 'services': {
      const regexAttr = new RegExp(`${semanticAttr}\\s*=\\s*["'][^"']*(?:service|menu|offering|treatment|what-we-do)[^"']*["']`, 'i');
      const hasHeading = headings.some(match => /service|menu|offering|treatment|what\s+we\s+do/i.test(match[2]));
      return regexAttr.test(cleanHtml) || hasHeading;
    }
    case 'reviewsProof': {
      const regexAttr = new RegExp(`${semanticAttr}\\s*=\\s*["'][^"']*(?:review|testimonial|proof|rating|star|feedback|guest)[^"']*["']`, 'i');
      const hasHeading = headings.some(match => /review|testimonial|proof|rating|star|feedback|guest/i.test(match[2]));
      return regexAttr.test(cleanHtml) || hasHeading;
    }
    case 'gallery': {
      const hasImages = (cleanHtml.match(/<img\b/gi) || []).length >= 2;
      const regexAttr = new RegExp(`${semanticAttr}\\s*=\\s*["'][^"']*(?:gallery|photo|media|portfolio|showcase|image|gallery-grid)[^"']*["']`, 'i');
      const hasHeading = headings.some(match => /gallery|photo|media|portfolio|showcase|image/i.test(match[2]));
      return hasImages || regexAttr.test(cleanHtml) || hasHeading;
    }
    case 'bookingPreview': {
      const regexAttr = new RegExp(`${semanticAttr}\\s*=\\s*["'][^"']*(?:book|reserve|schedule|appointment)[^"']*["']`, 'i');
      const hasHeading = headings.some(match => /book|reserve|schedule|appointment/i.test(match[2]));
      return regexAttr.test(cleanHtml) || hasHeading;
    }
    case 'contactVisit': {
      const regexAttr = new RegExp(`${semanticAttr}\\s*=\\s*["'][^"']*(?:contact|visit|address|location|phone|email|map|hour|footer)[^"']*["']`, 'i');
      const hasHeading = headings.some(match => /contact|visit|address|location|phone|email|map|hour|footer/i.test(match[2]));
      const hasTelMailto = /href\s*=\s*["']\s*(?:tel|mailto):/i.test(cleanHtml);
      return regexAttr.test(cleanHtml) || hasHeading || hasTelMailto;
    }
  }
}

function getAiSlopPhrase(text: string): string | null {
  const slopPhrases = [
    'lorem ipsum',
    'dummy text',
    'placeholder text',
    'insert text',
    'insert here',
    'story details',
    'service details',
    'testimonial text',
    'star rating and testimonials',
    'your tagline here',
    'your slogan here',
    '[business name]',
    '[insert',
    'nestled in the heart of',
    'ultimate pampering experience',
    'look no further than',
    'elevate your nail game',
    'rejuvenate your senses',
    'embark on a journey'
  ];
  const normalized = text.toLowerCase().replace(/\s+/g, ' ');
  for (const phrase of slopPhrases) {
    if (normalized.includes(phrase.toLowerCase())) {
      return phrase;
    }
  }
  return null;
}

function getUnsupportedCommercialClaim(text: string): string | null {
  const normalized = text.toLowerCase().replace(/\s+/g, ' ');
  const commercialClaims = [
    /\$\s*\d+/,
    /\b\d+\s*%\s*off\b/,
    /\bavailable\s+(?:today|now|at\s+\d)/,
    /\bopen\s+appointment\s+slots?\b/,
    /\bbook\s+(?:today|now)\s+at\s+\d/,
    /\bsame[-\s]?day\s+appointments?\b/,
    /\baward[-\s]?winning\b/,
    /\bcertified\s+(?:technicians?|specialists?|staff)\b/,
    /\blicensed\s+(?:technicians?|specialists?|staff)\b/,
    /\b(?:best|top|favorite|voted)\s+(?:nail\s+salon|salon|business)\b/,
    /\b(?:awards?|winner|nominee|nominated|first[-\s]place)\b/,
    /\b(?:certified|licensed|accredited|qualified|trained)\s+(?:nail\s+)?(?:techs?|technicians?|artists?|staff|stylists?)\b/,
    /\b(?:years?|decades?)\s+of\s+experience\b/,
    /\bbooking\s+(?:slots?|openings?)\b/,
    /\bavailable\s+(?:slots?|openings?)\b/,
    /\bopenings?\s+(?:this\s+week|today|tomorrow|now)\b/
  ];
  const match = commercialClaims.find(pattern => pattern.test(normalized));
  return match ? match.source : null;
}

export const staticMarkupAuditTool = createTool({
  id: 'static-markup-audit',
  description: 'Sanitize and audit generated static HTML/CSS for complete safe documents.',
  inputSchema: z.object({
    pageHtml: z.string(),
    pageCss: z.string()
  }),
  outputSchema: z.object({
    pass: z.boolean(),
    failures: z.array(z.string()),
    sanitizedHtml: z.string(),
    sanitizedCss: z.string()
  }),
  execute: async ({ pageHtml, pageCss }) => {
    const sanitizedHtml = sanitizeHtml(pageHtml);
    const sanitizedCss = sanitizeCss(pageCss);
    const failures: string[] = [];

    const cleanHtml = stripTrustedRuntimeHtml(pageHtml).replace(/<!--[\s\S]*?-->/g, '');
    const plainText = stripTags(cleanHtml);
    const provenancePhrase = hasPublicProvenance(pageHtml);
    if (provenancePhrase) {
      failures.push(`HTML contains forbidden public provenance phrase: "${provenancePhrase}"`);
    }
    const slop = getAiSlopPhrase(plainText);
    if (slop) {
      failures.push(`HTML contains placeholder or AI-slop copy: "${slop}"`);
    }
    const commercialClaim = getUnsupportedCommercialClaim(plainText);
    if (commercialClaim) {
      failures.push(`HTML contains unsupported commercial claim pattern: "${commercialClaim}"`);
    }

    const expectedSections = ['hero', 'about', 'services', 'reviewsProof', 'gallery', 'bookingPreview', 'contactVisit'] as const;

    // Extract data-section attributes in order
    const sectionMatches = [...cleanHtml.matchAll(/data-section\s*=\s*["']([^"']+)["']/g)];
    const foundSections = sectionMatches.map(m => m[1]);

    if (foundSections.length !== expectedSections.length || !foundSections.every((val, index) => val === expectedSections[index])) {
      failures.push(`Generated page sections must be exactly "${expectedSections.join(', ')}" in that order. Found data-sections: ${foundSections.join(', ') || 'none'}`);
    }

    for (const section of expectedSections) {
      if (!hasSemanticEvidence(sanitizedHtml, section)) {
        failures.push(`Generated page lacks semantic evidence for the ${section} section after sanitization`);
      }
    }
    if (!isCompleteHtmlDocument(pageHtml)) {
      failures.push('page_html must be a complete HTML document with doctype, html, head, and body tags');
    }
    const securityAuditHtml = stripTrustedRuntimeHtml(pageHtml);
    const securityAuditSanitizedHtml = sanitizeHtml(securityAuditHtml);
    if (hasForbiddenHtml(securityAuditHtml) || hasForbiddenHtml(securityAuditSanitizedHtml)) {
      failures.push('HTML contains forbidden tags, form controls, event handlers, refresh meta, or unsafe URLs');
    }
    if (cssHasForbidden(pageCss)) {
      failures.push('page_css contains forbidden @import, expression(), url(), or behavior properties');
    }
    if (cssHasForbidden(sanitizedCss)) {
      failures.push('sanitized CSS still contains forbidden @import, expression(), url(), or behavior properties');
    }
    if (securityAuditHtml.length > 0 && securityAuditSanitizedHtml.length < securityAuditHtml.length * 0.75) {
      failures.push('HTML sanitization stripped more than 25% of input length');
    }
    if (pageCss.length > 0 && sanitizedCss.length < pageCss.length * 0.75) {
      failures.push('CSS sanitization stripped more than 25% of input length');
    }

    // Collect classes from pageHtml class attributes
    const htmlClasses = new Set<string>();
    const classAttrRegex = /(?:^|\s)class\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s/>]+))/gi;
    let htmlMatch;
    // Strip comments first to avoid matching commented out class attributes
    // cleanHtml is already defined above
    while ((htmlMatch = classAttrRegex.exec(cleanHtml)) !== null) {
      const classVal = htmlMatch[1] || htmlMatch[2] || htmlMatch[3] || '';
      const tokens = classVal.split(/\s+/).filter(Boolean);
      for (const token of tokens) {
        htmlClasses.add(token);
      }
    }

    // Collect class selectors from pageCss
    const cssClasses = new Set<string>();
    const cssClassRegex = /\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g;
    let cssMatch;
    // Strip comments first to avoid matching classes in comments
    const cleanCss = pageCss.replace(/\/\*[\s\S]*?\*\//g, '');
    while ((cssMatch = cssClassRegex.exec(cleanCss)) !== null) {
      cssClasses.add(cssMatch[1]);
    }

    const missingClasses: string[] = [];
    for (const cls of htmlClasses) {
      if (!cssClasses.has(cls)) {
        missingClasses.push(cls);
      }
    }

    if (missingClasses.length > 0) {
      missingClasses.sort();
      failures.push(`HTML classes lack CSS coverage: ${missingClasses.join(', ')}`);
    }

    return { pass: failures.length === 0, failures, sanitizedHtml, sanitizedCss };
  }
});

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

function stripTags(value: string): string {
  return value.replace(/<[^>]+>/g, ' ');
}

function extractReviewText(review: unknown): string {
  if (typeof review === 'string') {
    return review;
  }
  if (!review || typeof review !== 'object') {
    return '';
  }
  const record = review as Record<string, unknown>;
  for (const key of ['text', 'originalText', 'comment', 'body', 'review']) {
    const value = record[key];
    if (typeof value === 'string') {
      return value;
    }
    if (value && typeof value === 'object' && typeof (value as Record<string, unknown>).text === 'string') {
      return (value as Record<string, string>).text;
    }
  }
  return '';
}

function normalizedUrl(value: string): string {
  return value.trim().replace(/\/+$/, '').toLowerCase();
}

function hasActiveBookingLink(pageHtml: string): boolean {
  const links = pageHtml.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi);
  for (const link of links) {
    const href = link[1] || '';
    const text = stripTags(link[0] || link[2] || '');
    if (/^https?:\/\//i.test(href) && /book|booking|schedule|reserve|reservation|appointment|visit\s+website/i.test(text)) {
      return true;
    }
  }
  return false;
}

function linksToWebsite(pageHtml: string, website: string): boolean {
  const target = normalizedUrl(website);
  if (!target) {
    return false;
  }
  const links = pageHtml.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["']/gi);
  for (const link of links) {
    if (normalizedUrl(link[1] || '') === target) {
      return true;
    }
  }
  return false;
}

export const reviewAndFactAuditTool = createTool({
  id: 'review-and-fact-audit',
  description: 'Verify generated copy includes required business facts and review evidence without unsafe booking CTAs.',
  inputSchema: z.object({
    business: z.custom<BrandInput>(),
    pageHtml: z.string()
  }),
  outputSchema: z.object({
    pass: z.boolean(),
    failures: z.array(z.string())
  }),
  execute: async ({ business, pageHtml }) => {
    const failures: string[] = [];
    const visibleText = normalizeText(stripTags(pageHtml));
    const businessName = normalizeText(business.name || '');

    if (businessName && !visibleText.includes(businessName)) {
      failures.push('business name is missing from page_html');
    }

    if (!business.website && hasActiveBookingLink(pageHtml)) {
      failures.push('page_html includes an active booking link when the business has no website');
    }

    if (business.reviews.length > 0) {
      const reviewSnippetFound = business.reviews
        .map(extractReviewText)
        .map(normalizeText)
        .filter(text => text.length >= 40)
        .some(text => visibleText.includes(text.slice(0, 40)));
      if (!reviewSnippetFound) {
        failures.push('page_html must include at least one normalized review text snippet of 40+ characters');
      }
    }

    return { pass: failures.length === 0, failures };
  }
});
