import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PlacesClient } from '../src/client.js';
import { type BrandPlan, type BrandInput, buildBrandInput } from '../src/llm-client.js';
import { FixtureBrandClient } from '../src/fixture-brand-client.js';
import {
  contrastAuditTool,
  photoPlanAuditTool,
  staticMarkupAuditTool,
  reviewAndFactAuditTool,
  extractPaletteFromImageBuffer
} from '../src/mastra/site-design-tools.js';
import sharp from 'sharp';
import { runProspecting } from '../src/prospector.js';
import { hasPublicProvenance, FORBIDDEN_PROVENANCE_PHRASES, OMP_WEBPAGE_CONTRACT } from '../src/brand-guidance.js';
import { ReferenceDraftClient } from '../src/reference-draft-client.js';
import { Agent } from '@mastra/core/agent';
import { sectionDraftingStep } from '../src/mastra/site-design-workflow.js';
import { generateBusinessSites, renderBusinessSite, sanitizeHtml, sanitizeCss, processPhotosAndAttributions, isPrivateIp, fetchWithSsrfGuard, normalizeMaps, validateBookingEmbedConfig } from '../src/site-generator.js';
import { type DnsLookupCallback, type DnsLookupFn, type MergedBusiness } from '../src/site-generator.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = __dirname.includes('dist')
  ? path.resolve(__dirname, '..', '..')
  : path.resolve(__dirname, '..');
const fixtureDir = path.join(projectRoot, 'test', 'fixtures');
const placesFixturePath = path.join(fixtureDir, 'places.json');
const detailsFixturePath = path.join(fixtureDir, 'place-details.json');
const photoFixturePath = path.join(fixtureDir, 'photo-media.json');
const llmFixturePath = path.join(fixtureDir, 'brand-sites.json');

const validBrand: BrandPlan = {
  voice: 'warm',
  palette: {
    background: '#fffaf5',
    surface: '#ffffff',
    primary: '#2f1f1b',
    accent: '#b86b5d',
    text: '#211815',
    muted: '#6f625e'
  },
  hero: {
    eyebrow: 'Austin nail studio',
    headline: 'Thoughtful nail care',
    subheadline: 'Local Google Places details shaped into copy.',
    primaryCta: 'Booking coming soon'
  },
  services: ['Manicures', 'Pedicures', 'Polish care'],
  about: { heading: 'About', body: 'A non-deceptive local business draft.' },
  reviewsIntro: 'Google reviews guide the tone.',
  photosIntro: 'Google Place photos guide the layout.',
  photoPlan: [{ photoId: 'photo_1', placement: 'hero', alt: 'Salon photo', caption: 'Hero photo' }],
  booking: { heading: 'Booking', body: 'Booking is reserved for later.', disabledCta: 'Booking coming soon' },
  page_html: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Mock Page</title></head><body><main class="mock-page"><h1>Mock Page</h1></main></body></html>',
  page_css: '.mock-page h1 { color: red; }',
  design_rationale: 'Mock rationale'
};

test('contrastAuditTool audits WCAG text contrast ratios', async () => {
  // Use as unknown as to cast the optional execute method to a simpler signature for library compatibility
  const executeContrast = contrastAuditTool.execute as unknown as (input: {
    palette: typeof validBrand.palette;
    pageCss: string;
  }) => Promise<{ pass: boolean; ratios: Record<string, number>; failures: string[] }>;

  const result = await executeContrast({
    palette: {
      background: '#ffffff',
      surface: '#ffffff',
      primary: '#000000',
      accent: '#000000',
      text: '#000000',
      muted: '#555555'
    },
    pageCss: '.btn { background: var(--primary); color: #ffffff; }'
  });
  assert.strictEqual(result.pass, true);
  assert.strictEqual(result.failures.length, 0);

  const resultFail = await executeContrast({
    palette: {
      background: '#ffffff',
      surface: '#ffffff',
      primary: '#ffffff',
      accent: '#ffffff',
      text: '#eeeeee',
      muted: '#dddddd'
    },
    pageCss: 'body { background: var(--background); color: var(--text); }'
  });
  assert.strictEqual(resultFail.pass, false);
  assert.ok(resultFail.failures.length > 0);
});

test('photoPlanAuditTool verifies selected photos are candidates and appear in pageHtml', async () => {
  // Use as unknown as to cast the optional execute method to a simpler signature for library compatibility
  const executePhotoPlan = photoPlanAuditTool.execute as unknown as (input: {
    photoPlan: BrandPlan['photoPlan'];
    pageHtml: string;
    photoCandidates: Array<{ photoId: string; src: string }>;
  }) => Promise<{ pass: boolean; failures: string[] }>;

  const result = await executePhotoPlan({
    photoPlan: [
      { photoId: 'photo_1', placement: 'hero', alt: 'Alt', caption: 'Caption' }
    ],
    pageHtml: '<html><body><img src="https://lh3.googleusercontent.com/test-photo-1"></body></html>',
    photoCandidates: [
      { photoId: 'photo_1', src: 'https://lh3.googleusercontent.com/test-photo-1' }
    ]
  });
  assert.strictEqual(result.pass, true);

  const resultFail = await executePhotoPlan({
    photoPlan: [
      { photoId: 'photo_2', placement: 'hero', alt: 'Alt', caption: 'Caption' }
    ],
    pageHtml: '<html><body></body></html>',
    photoCandidates: [
      { photoId: 'photo_1', src: 'https://lh3.googleusercontent.com/test-photo-1' }
    ]
  });
  assert.strictEqual(resultFail.pass, false);
});

test('staticMarkupAuditTool sanitizes and audits generated HTML/CSS', async () => {
  // Use as unknown as to cast the optional execute method to a simpler signature for library compatibility
  const executeStaticMarkup = staticMarkupAuditTool.execute as unknown as (input: {
    pageHtml: string;
    pageCss: string;
  }) => Promise<{ pass: boolean; failures: string[]; sanitizedHtml: string; sanitizedCss: string }>;

  const result = await executeStaticMarkup({
    pageHtml: `
      <!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8">
          <title>Mock</title>
        </head>
        <body class="page-body">
          <main class="main-content">
            <section data-section="hero" class="hero-section"><h1>Mock Salon</h1><p>Local nail care with verified neighborhood details.</p></section>
            <section data-section="about" class="about-section"><h2>About Our Business</h2><p>Our salon offers premium beauty treatments tailored for everyday elegance, bringing decades of combined aesthetic expertise directly to our local neighborhood.</p></section>
            <section data-section="services" class="services-list"><h2>Our Services</h2><p>We provide full-service manicure care, rejuvenating organic pedicures, and artistic gel extensions using high-quality botanical products.</p></section>
            <section data-section="reviewsProof" class="reviews-proof"><h2>Reviews</h2><p>Guests regularly highlight our calm environment, meticulous detail, and welcoming team of experienced technicians.</p></section>
            <section data-section="gallery" class="photo-gallery"><h2>Photo Gallery</h2><img src="https://lh3.googleusercontent.com/test-1" alt="gallery image"><img src="https://lh3.googleusercontent.com/test-2" alt="gallery image"></section>
            <div data-section="bookingPreview" class="booking-section"><h2>Booking</h2><button class="booking-button" disabled>Book online</button></div>
            <footer data-section="contactVisit" class="contact-footer"><h2>Contact Us</h2><p>Address: 123 Main St</p></footer>
          </main>
        </body>
      </html>
    `,
    pageCss: `
      body { color: blue; }
      .page-body { background: white; }
      .main-content { padding: 10px; }
      .hero-section { display: block; }
      .about-section { display: block; }
      .services-list { display: block; }
      .photo-gallery { display: block; }
      .reviews-proof { display: block; }
      .booking-section { display: block; }
      .booking-button { color: red; }
      .contact-footer { display: block; }
    `
  });
  assert.strictEqual(result.pass, true);

  const resultFail = await executeStaticMarkup({
    pageHtml: '<div>Missing doctype/html/head/body</div>',
    pageCss: 'body { behavior: url(evil.htc); }'
  });
  assert.strictEqual(resultFail.pass, false);
  assert.ok(resultFail.failures.length > 0);
});

test('staticMarkupAuditTool fails on HTML classes missing CSS coverage (84x failure shape)', async () => {
  const executeStaticMarkup = staticMarkupAuditTool.execute as unknown as (input: {
    pageHtml: string;
    pageCss: string;
  }) => Promise<{ pass: boolean; failures: string[]; sanitizedHtml: string; sanitizedCss: string }>;

  const result = await executeStaticMarkup({
    pageHtml: `
      <!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8">
          <title>Failure Shape</title>
        </head>
        <body class="site-header">
          <nav class="nav-shell">Nav</nav>
          <main>
            <section data-section="hero" class="hero-section">Hero <button class="button-primary">Click</button></section>
            <section data-section="about" class="about-section">About</section>
            <section data-section="services" class="services-list">Services <div class="proof-band">Proof</div></section>
            <div data-section="reviewsProof" class="review-layout">Reviews</div>
            <section data-section="gallery" class="gallery-section">Gallery</section>
            <section data-section="bookingPreview" class="booking-preview">Booking</section>
            <div data-section="contactVisit" class="visit-section">Visit</div>
          </main>
        </body>
      </html>
    `,
    pageCss: `
      :root { --main-color: blue; }
      body { font-family: sans-serif; }
      .site-header { display: flex; }
      .nav-shell { list-style: none; }
      .about-section { display: block; }
      .services-list { display: block; }
      .booking-preview { display: block; }
    `
  });

  assert.strictEqual(result.pass, false);
  assert.ok(result.failures.some(f => f.includes('HTML classes lack CSS coverage')));

  const failureMsg = result.failures.find(f => f.includes('HTML classes lack CSS coverage'));
  assert.ok(failureMsg);

  const expectedMissing = [
    'button-primary',
    'gallery-section',
    'hero-section',
    'proof-band',
    'review-layout',
    'visit-section'
  ];

  for (const cls of expectedMissing) {
    assert.ok(failureMsg.includes(cls), `Expected failure message to name missing class: ${cls}`);
  }
});

test('staticMarkupAuditTool fails when required semantic sections are missing', async () => {
  const executeStaticMarkup = staticMarkupAuditTool.execute as unknown as (input: {
    pageHtml: string;
    pageCss: string;
  }) => Promise<{ pass: boolean; failures: string[]; sanitizedHtml: string; sanitizedCss: string }>;

  // Lacks about section
  const result = await executeStaticMarkup({
    pageHtml: `
      <!doctype html>
      <html lang="en">
        <head><meta charset="utf-8"><title>Mock</title></head>
        <body class="page-body">
          <main class="main-content">
            <section data-section="hero" class="hero-section"><h1>Mock Salon</h1><p>Local nail care with verified neighborhood details.</p></section>
            <div data-section="about">Generic text without semantic keywords.</div>
            <section data-section="services" class="services-list"><h2>Our Services</h2><p>We provide full-service manicure care, rejuvenating organic pedicures, and artistic gel extensions using high-quality botanical products.</p></section>
            <section data-section="reviewsProof" class="reviews-proof"><h2>Reviews</h2><p>Guests regularly highlight our calm environment, meticulous detail, and welcoming team of experienced technicians.</p></section>
            <section data-section="gallery" class="photo-gallery"><h2>Photo Gallery</h2><img src="https://lh3.googleusercontent.com/test-1" alt="gallery image"><img src="https://lh3.googleusercontent.com/test-2" alt="gallery image"></section>
            <div data-section="bookingPreview" class="booking-section"><h2>Booking</h2><button class="booking-button" disabled>Book online</button></div>
            <footer data-section="contactVisit" class="contact-footer"><h2>Contact Us</h2><p>Address: 123 Main St</p></footer>
          </main>
        </body>
      </html>
    `,
    pageCss: `
      body { color: blue; }
      .page-body { background: white; }
      .main-content { padding: 10px; }
      .hero-section { display: block; }
      .services-list { display: block; }
      .photo-gallery { display: block; }
      .reviews-proof { display: block; }
      .booking-section { display: block; }
      .booking-button { color: red; }
      .contact-footer { display: block; }
    `
  });

  assert.strictEqual(result.pass, false);
  assert.ok(result.failures.some(f => f.includes('lacks semantic evidence for the about section')));
});

test('staticMarkupAuditTool rejects unsupported commercial claims without source evidence', async () => {
  const executeStaticMarkup = staticMarkupAuditTool.execute as unknown as (input: {
    pageHtml: string;
    pageCss: string;
  }) => Promise<{ pass: boolean; failures: string[]; sanitizedHtml: string; sanitizedCss: string }>;

  const result = await executeStaticMarkup({
    pageHtml: `
      <!doctype html>
      <html lang="en">
        <head><meta charset="utf-8"><title>Mock</title></head>
        <body class="page-body">
          <main class="main-content">
            <section data-section="hero" class="hero-section"><h1>Mock Salon</h1><p>Available today at 9 AM with $25 manicures.</p></section>
            <section data-section="about" class="about-section"><h2>About</h2><p>Local care with verified neighborhood details.</p></section>
            <section data-section="services" class="services-list"><h2>Services</h2><p>Manicure and pedicure care.</p></section>
            <section data-section="reviewsProof" class="reviews-proof"><h2>Reviews</h2><p>Review highlights from guests.</p></section>
            <section data-section="gallery" class="photo-gallery"><h2>Gallery</h2><img src="https://lh3.googleusercontent.com/test-1" alt="gallery image"><img src="https://lh3.googleusercontent.com/test-2" alt="gallery image"></section>
            <section data-section="bookingPreview" class="booking-section"><h2>Booking</h2><button class="booking-button" disabled>Choose preferred date</button></section>
            <footer data-section="contactVisit" class="contact-footer"><h2>Contact</h2><p>Address: 123 Main St</p></footer>
          </main>
        </body>
      </html>
    `,
    pageCss: `
      .page-body { background: white; }
      .main-content { padding: 10px; }
      .hero-section, .about-section, .services-list, .photo-gallery, .reviews-proof, .booking-section, .booking-button, .contact-footer { display: block; }
    `
  });

  assert.strictEqual(result.pass, false);
  assert.ok(result.failures.some(f => f.includes('unsupported commercial claim')));
});

test('staticMarkupAuditTool fails when hero section is missing', async () => {
  const executeStaticMarkup = staticMarkupAuditTool.execute as unknown as (input: {
    pageHtml: string;
    pageCss: string;
  }) => Promise<{ pass: boolean; failures: string[]; sanitizedHtml: string; sanitizedCss: string }>;

  const result = await executeStaticMarkup({
    pageHtml: `
      <!doctype html>
      <html lang="en">
        <head><meta charset="utf-8"><title>Mock</title></head>
        <body class="page-body">
          <main class="main-content">
            <div data-section="hero">Just some generic header text without headings or keywords.</div>
            <section data-section="about" class="about-section"><h2>About Our Business</h2><p>Our salon offers premium beauty treatments tailored for everyday elegance.</p></section>
            <section data-section="services" class="services-list"><h2>Our Services</h2><p>We provide full-service manicure care.</p></section>
            <section data-section="reviewsProof" class="reviews-proof"><h2>Reviews</h2><p>Guests regularly highlight our calm environment.</p></section>
            <section data-section="gallery" class="photo-gallery"><h2>Photo Gallery</h2><img src="https://lh3.googleusercontent.com/test-1" alt="gallery image"><img src="https://lh3.googleusercontent.com/test-2" alt="gallery image"></section>
            <div data-section="bookingPreview" class="booking-section"><h2>Booking</h2><button class="booking-button" disabled>Book online</button></div>
            <footer data-section="contactVisit" class="contact-footer"><h2>Contact Us</h2><p>Address: 123 Main St</p></footer>
          </main>
        </body>
      </html>
    `,
    pageCss: `
      body { color: blue; }
      .page-body { background: white; }
      .main-content { padding: 10px; }
      .about-section { display: block; }
      .services-list { display: block; }
      .photo-gallery { display: block; }
      .reviews-proof { display: block; }
      .booking-section { display: block; }
      .booking-button { color: red; }
      .contact-footer { display: block; }
    `
  });

  assert.strictEqual(result.pass, false);
  assert.ok(result.failures.some(f => f.includes('lacks semantic evidence for the hero section')));
});

test('staticMarkupAuditTool fails when generic AI-slop placeholder copy is present', async () => {
  const executeStaticMarkup = staticMarkupAuditTool.execute as unknown as (input: {
    pageHtml: string;
    pageCss: string;
  }) => Promise<{ pass: boolean; failures: string[]; sanitizedHtml: string; sanitizedCss: string }>;

  const result = await executeStaticMarkup({
    pageHtml: `
      <!doctype html>
      <html lang="en">
        <head><meta charset="utf-8"><title>Mock</title></head>
        <body class="page-body">
          <main class="main-content">
            <section data-section="hero" class="hero-section"><h1>Mock Salon</h1><p>Local nail care with verified neighborhood details.</p></section>
            <section data-section="about" class="about-section"><h2>About Our Business</h2><p>Lorem ipsum dolor sit amet.</p></section>
            <section data-section="services" class="services-list"><h2>Our Services</h2><p>We provide full-service manicure care.</p></section>
            <section data-section="reviewsProof" class="reviews-proof"><h2>Reviews</h2><p>Guests regularly highlight our calm environment.</p></section>
            <section data-section="gallery" class="photo-gallery"><h2>Photo Gallery</h2><img src="https://lh3.googleusercontent.com/test-1" alt="gallery image"><img src="https://lh3.googleusercontent.com/test-2" alt="gallery image"></section>
            <div data-section="bookingPreview" class="booking-section"><h2>Booking</h2><button class="booking-button" disabled>Book online</button></div>
            <footer data-section="contactVisit" class="contact-footer"><h2>Contact Us</h2><p>Address: 123 Main St</p></footer>
          </main>
        </body>
      </html>
    `,
    pageCss: `
      body { color: blue; }
      .page-body { background: white; }
      .main-content { padding: 10px; }
      .hero-section { display: block; }
      .about-section { display: block; }
      .services-list { display: block; }
      .photo-gallery { display: block; }
      .reviews-proof { display: block; }
      .booking-section { display: block; }
      .booking-button { color: red; }
      .contact-footer { display: block; }
    `
  });

  assert.strictEqual(result.pass, false);
  assert.ok(result.failures.some(f => f.includes('HTML contains placeholder or AI-slop copy')));
});

test('reviewAndFactAuditTool verifies business facts are in pageHtml', async () => {
  // Use as unknown as to cast the optional execute method to a simpler signature for library compatibility
  const executeReviewAndFact = reviewAndFactAuditTool.execute as unknown as (input: {
    business: {
      name: string;
      address: string;
      website: string;
      phone: string;
      internationalPhone: string;
      rating: number | string;
      userRatingCount: number | string;
      businessStatus: string;
      primaryType: string;
      types: string[];
      googleMapsUri: string;
      weekdayHours: string;
      reviews: Array<{ author: string; authorUri: string; rating: number; text: string; relativePublishTimeDescription: string; googleMapsUri: string }>;
      photoCandidates: Array<{ photoId: string; src: string }>;
    };
    pageHtml: string;
  }) => Promise<{ pass: boolean; failures: string[] }>;

  // Passes when business name, website, and review text are present, even if street address is omitted
  const result = await executeReviewAndFact({
    business: {
      name: 'Austin Salon',
      address: '123 Main St, Austin, TX',
      website: 'https://austinsalon.com',
      phone: '123-456-7890',
      internationalPhone: '+1-123-456-7890',
      rating: 4.5,
      userRatingCount: 100,
      businessStatus: 'OPERATIONAL',
      primaryType: 'nail_salon',
      types: ['nail_salon'],
      googleMapsUri: 'https://maps.google.com',
      weekdayHours: 'Mon-Sun',
      reviews: [
        { author: 'User', authorUri: 'https://author.com', rating: 5, text: 'This is a great nail salon with careful work and clean surroundings.', relativePublishTimeDescription: 'a week ago', googleMapsUri: 'https://google.com' }
      ],
      photoCandidates: []
    },
    pageHtml: '<html><body><h1>Austin Salon</h1><a href="https://austinsalon.com">Website</a><p>This is a great nail salon with careful work and clean surroundings.</p></body></html>'
  });
  assert.strictEqual(result.pass, true);

  // Fails when business name is missing
  const resultFail = await executeReviewAndFact({
    business: {
      name: 'Austin Salon',
      address: '123 Main St, Austin, TX',
      website: 'https://austinsalon.com',
      phone: '123-456-7890',
      internationalPhone: '+1-123-456-7890',
      rating: 4.5,
      userRatingCount: 100,
      businessStatus: 'OPERATIONAL',
      primaryType: 'nail_salon',
      types: ['nail_salon'],
      googleMapsUri: 'https://maps.google.com',
      weekdayHours: 'Mon-Sun',
      reviews: [
        { author: 'User', authorUri: 'https://author.com', rating: 5, text: 'This is a great nail salon with careful work and clean surroundings.', relativePublishTimeDescription: 'a week ago', googleMapsUri: 'https://google.com' }
      ],
      photoCandidates: []
    },
    pageHtml: '<html><body><h1>Other Salon</h1><a href="https://austinsalon.com">Website</a><p>This is a great nail salon with careful work and clean surroundings.</p></body></html>'
  });
  assert.strictEqual(resultFail.pass, false);
  assert.ok(resultFail.failures.some(f => f.includes('business name is missing')));
});

test('extractPaletteFromImageBuffer extracts colors from generated PNG', async () => {
  const buffer = await sharp({
    create: {
      width: 2,
      height: 2,
      channels: 3,
      background: { r: 255, g: 0, b: 0 }
    }
  }).png().toBuffer();

  const result = await extractPaletteFromImageBuffer(buffer);
  assert.ok(Array.isArray(result.colors));
  assert.ok(result.colors.length > 0);
  assert.ok(result.colors.some(c => c.startsWith('#')));
});

test('sanitizeCss regression test for scroll-behavior vs behavior:url', () => {
  const css = 'html { scroll-behavior: smooth; } .evil { behavior: url(evil.htc); color: red; }';
  const clean = sanitizeCss(css);
  assert.ok(clean.includes('scroll-behavior: smooth'));
  assert.ok(!clean.includes('behavior: url'));
  assert.ok(clean.includes('color: red'));
  const escaped = sanitizeCss('.evil { background: u\\72l("javascript:alert(1)"); color: blue; }');
  assert.ok(!escaped.toLowerCase().includes('url('));
  assert.ok(escaped.includes('color: blue'));
});


test('generateBusinessSites generates files matching manifest, containing data and no keys', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-test-'));

  const placesClient = new PlacesClient({
    apiKey: 'fake-api-key',
    fixturePath: placesFixturePath,
    detailsFixturePath: detailsFixturePath,
    photoFixturePath: photoFixturePath
  });

  const llmClient = new FixtureBrandClient({
    fixturePath: llmFixturePath
  });

  const leads = await runProspecting({
    area: 'Austin, TX',
    categories: ['nail salon'],
    limit: 1,
    client: placesClient
  });

  assert.strictEqual(leads.length, 1);
  assert.strictEqual(leads[0].place_id, 'place_nail_1');

  const progressEvents: Array<{ stage: string; message: string }> = [];
  const manifest = await generateBusinessSites({
    businesses: leads,
    placesClient,
    llmClient,
    outputDir: tempDir,
    businessId: 'place_nail_1',
    onProgress: (event) => {
      progressEvents.push(event);
    }
  });

  const stages = progressEvents.map(e => e.stage);
  assert.ok(stages.includes('details'));
  assert.ok(stages.includes('assets'));
  assert.ok(stages.includes('strategy'));
  assert.ok(stages.includes('rendering'));
  assert.ok(stages.includes('done'));

  assert.strictEqual(manifest.sites.length, 1);
  const site = manifest.sites[0];
  assert.strictEqual(site.place_id, 'place_nail_1');
  assert.strictEqual(site.slug, 'austin-nail-spa-placenai');

  const siteIndex = path.join(tempDir, 'austin-nail-spa-placenai', 'index.html');
  const siteDataJson = path.join(tempDir, 'austin-nail-spa-placenai', 'site-data.json');
  const manifestJson = path.join(tempDir, 'manifest.json');

  const indexHtml = await fs.readFile(siteIndex, 'utf8');
  const siteData = JSON.parse(await fs.readFile(siteDataJson, 'utf8')) as { business: { place_id?: string }; warnings: unknown[] };
  const manifestData = JSON.parse(await fs.readFile(manifestJson, 'utf8')) as { sites: Array<{ place_id?: string }> };

  assert.ok(indexHtml.includes('Austin Nail Spa'));
  assert.ok(indexHtml.includes('austin-editorial-page'));
  assert.ok(indexHtml.includes('Custom Austin nail care'));
  assert.ok(!indexHtml.includes('hero-grid'));
  
  assert.strictEqual(siteData.business.place_id, 'place_nail_1');
  assert.ok(Array.isArray(siteData.warnings));

  assert.strictEqual(manifestData.sites[0].place_id, 'place_nail_1');

  // Verify no keys leaked
  assert.ok(!indexHtml.includes('fake-api-key'));
  assert.ok(!JSON.stringify(siteData).includes('fake-api-key'));
  assert.ok(!JSON.stringify(manifestData).includes('fake-api-key'));

  await fs.rm(tempDir, { recursive: true, force: true });
});

test('renderBusinessSite rejects absent or incomplete model pages instead of templating', () => {
  const business = {
    name: 'Template Reject Salon',
    reviews: [],
    photoCandidates: [],
    photoPlan: [],
    weekday_hours: ''
  } as unknown as MergedBusiness;

  assert.throws(
    () => renderBusinessSite({
      business,
      brand: { ...validBrand, page_html: '', page_css: '' }
    }),
    /page_html and page_css/
  );

  assert.throws(
    () => renderBusinessSite({
      business,
      brand: {
        ...validBrand,
        page_html: '<section class="hero-grid"><h1>Old template fragment</h1></section>',
        page_css: '.hero-grid { display: grid; }'
      }
    }),
    /complete HTML document/
  );
});
test('sanitizeHtml and sanitizeCss strip unsafe content and renderBusinessSite handles complete custom HTML/CSS', () => {
  const unsafeHtml = `
    <!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8">
        <meta http-equiv="refresh" content="0;url=http://attacker.example.com">
        <title>Welcome</title>
        <style>body { background: url("javascript:alert(4)"); color: red; }</style>
      </head>
      <body>
        <main class="custom-page" data-layout="salon" aria-describedby="intro">
          <div id="intro">Welcome to our salon</div>
          <picture><img src="https://lh3.googleusercontent.com/allowed-photo" alt="Allowed" loading="lazy" decoding="async" width="800" height="600"></picture>
          <blockquote cite="https://reviews.example.com"><q>Careful local service.</q></blockquote>
          <time datetime="2026-07-03">Open today</time>
          <address>123 Main St</address>
          <p style="color: red; background-image: url('javascript:alert(5)'); behavior: url(evil.htc); width: expression(alert(6));">Styled safely</p>
          <script>alert("xss")</script>
          <div onclick="doBadThing()">Click me</div>
          <a href="javascript:alert(1)">Link 1</a>
          <a href=j&#x61;vascript:alert(2)>Link 2</a>
          <a href="javascript  :  alert(3)">Link 3</a>
          <iframe src="https://attacker.example.com"></iframe>
        </main>
      </body>
    </html>
  `;
  const cleanHtml = sanitizeHtml(unsafeHtml);
  assert.ok(cleanHtml.includes('<!doctype html>'));
  assert.ok(cleanHtml.includes('<html lang="en">'));
  assert.ok(cleanHtml.includes('<body>'));
  assert.ok(!cleanHtml.includes('<script>'));
  assert.ok(!cleanHtml.includes('alert("xss")'));
  assert.ok(!cleanHtml.includes('onclick='));
  assert.ok(!cleanHtml.includes('onload='));
  assert.ok(!cleanHtml.includes('javascript:'));
  assert.ok(!cleanHtml.includes('iframe'));
  assert.ok(cleanHtml.includes('<style>'));
  assert.ok(cleanHtml.includes('background: none'));
  assert.ok(cleanHtml.includes('data-layout="salon"'));
  assert.ok(cleanHtml.includes('aria-describedby="intro"'));
  assert.ok(cleanHtml.includes('<picture>'));
  assert.ok(cleanHtml.includes('<blockquote cite="https://reviews.example.com">'));
  assert.ok(cleanHtml.includes('<time datetime="2026-07-03">Open today</time>'));
  assert.ok(cleanHtml.includes('<address>123 Main St</address>'));
  assert.ok(cleanHtml.includes('style="color: red; background-image: none'));
  assert.ok(!cleanHtml.includes('expression'));
  assert.ok(!cleanHtml.includes('behavior'));
  assert.ok(!cleanHtml.includes('<base'));
  assert.ok(!cleanHtml.includes('<form'));
  assert.ok(!cleanHtml.includes('<svg'));
  assert.ok(cleanHtml.includes('Welcome to our salon'));

  const unsafeCss = `
    body {
      background: url("javascript:alert(1)");
      list-style-image: url('http://attacker.example.com/image.png');
      behavior: url(some.htc);
      width: expression(document.body.clientWidth > 400 ? "400px" : "auto");
    }
    @import url("dangerous.css");
  `;
  const cleanCss = sanitizeCss(unsafeCss);
  assert.ok(!cleanCss.includes('expression'));
  assert.ok(!cleanCss.includes('behavior'));
  assert.ok(!cleanCss.includes('@import'));
  assert.ok(!cleanCss.includes('url'));
  assert.strictEqual(cleanCss.includes('none'), true);

  const customBrand = {
    voice: 'custom',
    palette: validBrand.palette,
    hero: validBrand.hero,
    services: [],
    about: validBrand.about,
    reviewsIntro: '',
    photosIntro: '',
    photoPlan: [],
    booking: validBrand.booking,
    html: '<h1>Ignored legacy field</h1>',
    css: 'h1 { color: green; }',
    page_html: '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Custom Title</title></head><body><main class="custom-complete-page"><h1>Custom Title</h1><img src="https://lh3.googleusercontent.com/allowed-photo" alt="Allowed"><img src="https://attacker.example.com/unallowed-photo" alt="Unallowed"></main></body></html>',
    page_css: '.custom-complete-page h1 { color: blue; }',
    design_rationale: 'Custom rationale'
  };

  const fakeCandidates = [
    {
      photoId: 'photo_1',
      src: 'https://lh3.googleusercontent.com/allowed-photo',
      widthPx: 800,
      heightPx: 600,
      authorAttributions: [{ displayName: 'John Doe', uri: 'https://maps.google.com/john' }],
      googleMapsUri: ''
    }
  ];

  const html = renderBusinessSite({
    business: {
      name: 'Custom Biz',
      reviews: [],
      photoCandidates: fakeCandidates,
      photoPlan: [],
      weekday_hours: ''
    } as unknown as MergedBusiness,
    brand: customBrand
  });

  // Verify model-authored complete content, injected sanitized CSS, and CSP
  assert.ok(html.includes('Custom Title'));
  assert.ok(html.includes('.custom-complete-page h1 { color: blue; }'));
  assert.ok(!html.includes('Ignored legacy field'));
  assert.ok(!html.includes('h1 { color: green; }'));
  assert.ok(html.includes('<!doctype html>'));
  assert.ok(html.includes('<html lang="en">'));
  assert.ok(html.includes('Content-Security-Policy'));

  // Verify photo source restriction (allowed candidate is preserved, untrusted is stripped)
  assert.ok(html.includes('src="https://lh3.googleusercontent.com/allowed-photo"'));
  assert.ok(html.includes('src=""'));
  assert.ok(!html.includes('src="https://attacker.example.com/unallowed-photo"'));

  // Verify attribution block generation
  assert.ok(html.includes('photo-attributions'));
  assert.ok(html.includes('John Doe'));
  assert.ok(html.includes('https://maps.google.com/john'));
});

test('renderBusinessSite in OMP/trusted mode preserves script tags, page_js, forms, custom elements, and replaces maps key placeholders', () => {
  const originalEnvBrowserKey = process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  const originalEnvMapId = process.env.GOOGLE_MAPS_MAP_ID;

  process.env.GOOGLE_MAPS_BROWSER_API_KEY = 'test-browser-api-key';
  process.env.GOOGLE_MAPS_MAP_ID = 'test-map-id';

  try {
    const customBrand = {
      voice: 'omp',
      palette: validBrand.palette,
      hero: validBrand.hero,
      services: [],
      about: validBrand.about,
      reviewsIntro: '',
      photosIntro: '',
      photoPlan: [],
      booking: validBrand.booking,
      html: '',
      css: '',
      page_html: `
        <!doctype html>
        <html lang="en">
          <head>
            <meta charset="utf-8">
            <title>OMP Salon Preview</title>
          </head>
          <body>
            <main class="omp-custom-page">
              <div data-section="bookingPreview">
                <!-- custom booking and maps element -->
                <form id="booking-form">
                  <input type="text" id="cust-name" placeholder="Name">
                  <button type="submit">Submit</button>
                </form>
                <gmp-map id="map" center="37.4220,-122.0841" zoom="14" api-key="__GOOGLE_MAPS_BROWSER_API_KEY__" map-id="__GOOGLE_MAPS_MAP_ID__"></gmp-map>
              </div>
              <script>const key = "__GOOGLE_MAPS_BROWSER_API_KEY__"; console.log("Inline OMP script");</script>
            </main>
          </body>
        </html>
      `,
      page_css: '.omp-custom-page { background: #fff; }',
      page_js: 'console.log("Injected page_js script");',
      trustedOmpOutput: true,
      design_rationale: 'OMP custom layout rationale'
    };

    const fakeCandidates = [
      {
        photoId: 'photo_1',
        src: 'https://lh3.googleusercontent.com/allowed-photo',
        widthPx: 800,
        heightPx: 600,
        authorAttributions: [],
        googleMapsUri: ''
      }
    ];

    const html = renderBusinessSite({
      // Cast simple mock business object to MergedBusiness for testing
      business: {
        name: 'Custom OMP Biz',
        reviews: [],
        photoCandidates: fakeCandidates,
        photoPlan: [],
        weekday_hours: '',
        category: 'nail salon' // Typically isNailSalon replaces the booking section, but OMP mode must NOT replace it!
      } as unknown as MergedBusiness,
      brand: customBrand
    });

    // 1. Verify page_css and page_js are injected
    assert.ok(html.includes('.omp-custom-page { background: #fff; }'), 'Should inject page_css into head');
    assert.ok(html.includes('console.log("Injected page_js script");'), 'Should inject page_js before </body>');

    // 2. Verify script tags and inline scripts are preserved (not sanitized away)
    assert.ok(html.includes('Inline OMP script'), 'Should preserve OMP inline script');

    // 3. Verify form elements and inputs are preserved (not sanitized away)
    assert.ok(html.includes('<form id="booking-form">'), 'Should preserve form tag');
    assert.ok(html.includes('<input type="text" id="cust-name"'), 'Should preserve form input');

    // 4. Verify custom elements (gmp-map) are preserved
    assert.ok(html.includes('<gmp-map'), 'Should preserve gmp-map custom element');

    // 5. Verify the booking section is NOT replaced with the default nail salon booking preview
    assert.ok(!html.includes('booking-service-card'), 'Should not replace OMP booking section with default booking preview');

    // 6. Verify placeholders replacement
    assert.ok(html.includes('test-browser-api-key'), 'Should replace browser API key placeholder');
    assert.ok(html.includes('test-map-id'), 'Should replace map ID placeholder');
    assert.ok(!html.includes('__GOOGLE_MAPS_BROWSER_API_KEY__'), 'Should not have raw key placeholder left');
    assert.ok(!html.includes('__GOOGLE_MAPS_MAP_ID__'), 'Should not have raw map ID placeholder left');
    const liveHtml = renderBusinessSite({
      business: {
        name: 'Custom OMP Biz',
        reviews: [],
        photoCandidates: fakeCandidates,
        photoPlan: [],
        weekday_hours: '',
        category: 'nail salon'
      } as unknown as MergedBusiness,
      brand: customBrand,
      bookingEmbed: {
        scriptUrl: 'https://cdn.example.test/embed/v1/booking.js',
        apiOrigin: 'https://book.example.test',
        tenantKey: 'bk_pub_demo',
        mode: 'modal'
      }
    });
    assert.ok(liveHtml.includes('data-booking-trigger'), 'Configured trusted output should include a live modal trigger');
    assert.ok(liveHtml.includes('api-origin="https://book.example.test"'), 'Configured trusted output should pass the booking API origin');
    assert.ok(liveHtml.includes('connect-src \'self\' https://cdn.example.test https://book.example.test'), 'Configured trusted output should allow script and API origins');
  } finally {
    process.env.GOOGLE_MAPS_BROWSER_API_KEY = originalEnvBrowserKey;
    process.env.GOOGLE_MAPS_MAP_ID = originalEnvMapId;
  }
});

test('renderBusinessSite in OMP/trusted mode tolerates __omp_* markers and injects browser compatibility shim', () => {
  const customBrand = {
    voice: 'omp',
    palette: validBrand.palette,
    hero: validBrand.hero,
    services: [],
    about: validBrand.about,
    reviewsIntro: '',
    photosIntro: '',
    photoPlan: [],
    booking: validBrand.booking,
    html: '',
    css: '',
    page_html: `
      <!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8">
          <title>OMP Salon Preview</title>
        </head>
        <body>
          <main class="omp-custom-page">
            <div data-section="bookingPreview">
              <p>Booking with helper __omp_html_helper</p>
              <script>
                if (__omp_html_helper()) {
                  console.log("HTML helper works");
                }
              </script>
            </div>
          </main>
        </body>
      </html>
    `,
    page_css: '.omp-custom-page { background: #fff; } /* style helper __omp_css_helper */',
    page_js: 'console.log("Safe script calling " + typeof __omp_js_helper);',
    trustedOmpOutput: true,
    design_rationale: 'OMP custom layout rationale'
  };

  const businessMock = {
    name: 'Custom OMP Biz',
    reviews: [],
    photoCandidates: [],
    photoPlan: [],
    weekday_hours: '',
    category: 'nail salon'
  } as unknown as MergedBusiness;

  // 1. Proving that renderBusinessSite succeeds and markers render
  const html = renderBusinessSite({
    business: businessMock,
    brand: customBrand
  });

  // Verify all markers are present in the final markup
  assert.ok(html.includes('__omp_html_helper'), 'Should render html helper marker');
  assert.ok(html.includes('__omp_css_helper'), 'Should render css helper marker');
  assert.ok(html.includes('__omp_js_helper'), 'Should render js helper marker');

  // 2. Proving the compatibility shim is injected immediately after the <head> tag and before generated helper usage
  const headIndex = html.indexOf('<head>');
  const immediateShimIndex = html.indexOf('<head>\n<script>\n(function() {');
  const shimIndex = html.indexOf('<script>\n(function() {');
  const htmlHelperUsageIndex = html.indexOf('if (__omp_html_helper())');
  const jsHelperUsageIndex = html.indexOf('typeof __omp_js_helper');

  assert.ok(headIndex !== -1, 'HTML must contain <head> tag');
  assert.ok(immediateShimIndex !== -1, 'Shim must be injected immediately after <head>');
  assert.ok(shimIndex > headIndex, 'Shim must be injected after <head>');
  assert.ok(htmlHelperUsageIndex !== -1, 'HTML helper usage must remain in generated HTML');
  assert.ok(jsHelperUsageIndex !== -1, 'JS helper usage must remain in generated page_js');
  assert.ok(shimIndex < htmlHelperUsageIndex, 'Shim must run before HTML helper usage');
  assert.ok(shimIndex < jsHelperUsageIndex, 'Shim must run before JS helper usage');

  // 3. Proving all detected helper names are covered in the shim
  assert.ok(html.includes('"__omp_css_helper"'), 'Shim must cover __omp_css_helper');
  assert.ok(html.includes('"__omp_html_helper"'), 'Shim must cover __omp_html_helper');
  assert.ok(html.includes('"__omp_js_helper"'), 'Shim must cover __omp_js_helper');

  // 4. Proving script tags in page_js still reject
  assert.throws(() => {
    renderBusinessSite({
      business: businessMock,
      brand: {
        ...customBrand,
        page_js: '<script>console.log("XSS");</script>'
      }
    });
  }, /page_js must be plain JavaScript and cannot contain <script> or <\/script> tags/);
});

test('renderBusinessSite in OMP/trusted mode rejects script tags in page_js', () => {
  const customBrand = {
    voice: 'omp',
    palette: validBrand.palette,
    hero: validBrand.hero,
    services: [],
    about: validBrand.about,
    reviewsIntro: '',
    photosIntro: '',
    photoPlan: [],
    booking: validBrand.booking,
    html: '',
    css: '',
    page_html: `
      <!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8">
          <title>OMP Salon Preview</title>
        </head>
        <body>
          <main class="omp-custom-page">
            <div data-section="bookingPreview">
              <p>Booking</p>
            </div>
          </main>
        </body>
      </html>
    `,
    page_css: '.omp-custom-page { background: #fff; }',
    page_js: 'console.log("Safe script");',
    trustedOmpOutput: true,
    design_rationale: 'OMP custom layout rationale'
  };

  const businessMock = {
    name: 'Custom OMP Biz',
    reviews: [],
    photoCandidates: [],
    photoPlan: [],
    weekday_hours: '',
    category: 'nail salon'
  } as unknown as MergedBusiness;

  // 1. Proving trusted OMP page_js with <script> tag is rejected
  assert.throws(() => {
    renderBusinessSite({
      business: businessMock,
      brand: {
        ...customBrand,
        page_js: '<script>console.log("embedded tag");</script>'
      }
    });
  }, /page_js must be plain JavaScript and cannot contain <script> or <\/script> tags/);

  // 2. Proving trusted OMP page_js with closing </script> tag is rejected
  assert.throws(() => {
    renderBusinessSite({
      business: businessMock,
      brand: {
        ...customBrand,
        page_js: 'console.log("safe part");\n</script>\n<script>alert("xss");'
      }
    });
  }, /page_js must be plain JavaScript and cannot contain <script> or <\/script> tags/);

  // 3. Proving trusted OMP page_js with case-insensitive /script tags is rejected
  assert.throws(() => {
    renderBusinessSite({
      business: businessMock,
      brand: {
        ...customBrand,
        page_js: '/* </SCRIPT> */'
      }
    });
  }, /page_js must be plain JavaScript and cannot contain <script> or <\/script> tags/);
});

test('OMP generation contract mentions standalone browser JavaScript and forbids __omp_shell', () => {
  // Verify OMP_WEBPAGE_CONTRACT contains expected safety constraints
  assert.ok(/standalone browser/i.test(OMP_WEBPAGE_CONTRACT), 'OMP contract must require standalone browser JavaScript');
  assert.ok(OMP_WEBPAGE_CONTRACT.includes('__omp_shell'), 'OMP contract must explicitly forbid __omp_shell');
  assert.ok(OMP_WEBPAGE_CONTRACT.includes('__omp_*'), 'OMP contract must explicitly forbid __omp_* helpers');
  assert.ok(OMP_WEBPAGE_CONTRACT.includes('<script>'), 'OMP contract must explicitly forbid script tags in page_js');
  assert.ok(OMP_WEBPAGE_CONTRACT.includes('__GOOGLE_MAPS_BROWSER_API_KEY__'), 'OMP contract must mention __GOOGLE_MAPS_BROWSER_API_KEY__ as allowed');
  assert.ok(OMP_WEBPAGE_CONTRACT.includes('__GOOGLE_MAPS_MAP_ID__'), 'OMP contract must mention __GOOGLE_MAPS_MAP_ID__ as allowed');
  assert.ok(/factual discipline/i.test(OMP_WEBPAGE_CONTRACT), 'OMP contract must preserve local-business factual discipline');
  assert.ok(/Do not invent awards/i.test(OMP_WEBPAGE_CONTRACT), 'OMP contract must forbid invented awards and credentials');
});
test('isPrivateIp correctly flags private and local IP addresses', () => {
  assert.strictEqual(isPrivateIp('127.0.0.1'), true);
  assert.strictEqual(isPrivateIp('127.255.255.255'), true);
  assert.strictEqual(isPrivateIp('10.0.0.1'), true);
  assert.strictEqual(isPrivateIp('192.168.1.50'), true);
  assert.strictEqual(isPrivateIp('172.16.0.1'), true);
  assert.strictEqual(isPrivateIp('172.31.255.255'), true);
  assert.strictEqual(isPrivateIp('169.254.169.254'), true);
  assert.strictEqual(isPrivateIp('::1'), true);
  assert.strictEqual(isPrivateIp('fc00::'), true);
  assert.strictEqual(isPrivateIp('fe80::1'), true);
  assert.strictEqual(isPrivateIp('0.0.0.0'), true);
  assert.strictEqual(isPrivateIp('100.64.0.1'), true);
  assert.strictEqual(isPrivateIp('100.127.255.255'), true);
  assert.strictEqual(isPrivateIp('::ffff:127.0.0.1'), true);
  assert.strictEqual(isPrivateIp('::ffff:7f00:1'), true);
  assert.strictEqual(isPrivateIp('[::ffff:169.254.169.254]'), true);

  assert.strictEqual(isPrivateIp('8.8.8.8'), false);
  assert.strictEqual(isPrivateIp('142.250.190.46'), false);
  assert.strictEqual(isPrivateIp('2001:4860:4860::8888'), false);
});

test('fetchWithSsrfGuard rejects private addresses, private domains, and invalid protocols', async () => {
  await assert.rejects(
    fetchWithSsrfGuard('http://127.0.0.1:8787/api/searches'),
    /SSRF Blocked/i
  );
  await assert.rejects(
    fetchWithSsrfGuard('http://localhost:8787/api/searches'),
    /SSRF Blocked/i
  );
  await assert.rejects(
    fetchWithSsrfGuard('ftp://google.com'),
    /Only HTTP\/HTTPS/i
  );
});

test('fetchWithSsrfGuard intercepts DNS rebinding during request lookup', async () => {
  // Mock dns.lookup to simulate a DNS rebinding attack where a public domain resolves to a private IP
  const mockLookup: DnsLookupFn = (hostname: string, options: unknown, callback?: DnsLookupCallback) => {
    const cb: DnsLookupCallback | undefined = typeof options === 'function'
      ? (err, address, family) => { options(err, address, family); }
      : callback;
    if (!cb) {
      throw new Error(`Missing DNS lookup callback for ${hostname}`);
    }
    // Simulate resolving to local loopback IP
    cb(null, '127.0.0.1', 4);
  };

  await assert.rejects(
    fetchWithSsrfGuard('https://example.com/api/searches', { lookupFn: mockLookup }),
    /SSRF Blocked: Access to private\/local IP address 127.0.0.1 is forbidden/i
  );
});

test('staticMarkupAuditTool fails on missing or out-of-order data-section markers', async () => {
  const executeStaticMarkup = staticMarkupAuditTool.execute as unknown as (input: {
    pageHtml: string;
    pageCss: string;
  }) => Promise<{ pass: boolean; failures: string[] }>;

  // Missing sections
  const resultMissing = await executeStaticMarkup({
    pageHtml: `
      <!doctype html>
      <html>
        <head><title>Test</title></head>
        <body>
          <div data-section="hero">Hero</div>
          <div data-section="about">About</div>
        </body>
      </html>
    `,
    pageCss: ''
  });
  assert.strictEqual(resultMissing.pass, false);
  assert.ok(resultMissing.failures.some(f => f.includes('Generated page sections must be exactly')));

  // Out of order sections
  const resultOutOfOrder = await executeStaticMarkup({
    pageHtml: `
      <!doctype html>
      <html>
        <head><title>Test</title></head>
        <body>
          <div data-section="about">About</div>
          <div data-section="hero">Hero</div>
          <div data-section="services">Services</div>
          <div data-section="reviewsProof">Reviews</div>
          <div data-section="gallery">Gallery</div>
          <div data-section="bookingPreview">Booking</div>
          <div data-section="contactVisit">Contact</div>
        </body>
      </html>
    `,
    pageCss: ''
  });
  assert.strictEqual(resultOutOfOrder.pass, false);
  assert.ok(resultOutOfOrder.failures.some(f => f.includes('Generated page sections must be exactly')));
});

test('photoPlanAuditTool fails when photo candidates exist but none are present in pageHtml', async () => {
  const executePhotoPlanAudit = photoPlanAuditTool.execute as unknown as (input: {
    photoPlan: Array<{ photoId: string; category: string }>;
    pageHtml: string;
    photoCandidates: Array<{ photoId: string; src: string }>;
  }) => Promise<{ pass: boolean; failures: string[] }>;

  const result = await executePhotoPlanAudit({
    photoPlan: [],
    pageHtml: `<html><body>No photos here</body></html>`,
    photoCandidates: [{ photoId: 'photo1', src: 'https://lh3.googleusercontent.com/photo1' }]
  });

  assert.strictEqual(result.pass, false);
  assert.ok(result.failures.some(f => f.includes('must include at least one allowed candidate')));
});

test('photoPlanAuditTool fails when pageHtml uses a non-candidate image URL', async () => {
  const executePhotoPlanAudit = photoPlanAuditTool.execute as unknown as (input: {
    photoPlan: Array<{ photoId: string; category: string }>;
    pageHtml: string;
    photoCandidates: Array<{ photoId: string; src: string }>;
  }) => Promise<{ pass: boolean; failures: string[] }>;

  const result = await executePhotoPlanAudit({
    photoPlan: [],
    pageHtml: `<html><body><img src="https://example.com/unauthorized.jpg" alt="test"></body></html>`,
    photoCandidates: [{ photoId: 'photo1', src: 'https://lh3.googleusercontent.com/photo1' }]
  });

  assert.strictEqual(result.pass, false);
  assert.ok(result.failures.some(f => f.includes('image tag in page_html uses non-candidate URL')));
});

test('staticMarkupAuditTool rejects invented pricing, availability, awards, and credentials', async () => {
  const executeStaticMarkup = staticMarkupAuditTool.execute as unknown as (input: {
    pageHtml: string;
    pageCss: string;
  }) => Promise<{ pass: boolean; failures: string[] }>;

  // Invented pricing (using a dollar claim pattern)
  const resultPrice = await executeStaticMarkup({
    pageHtml: `
      <!doctype html>
      <html>
        <head><title>Mock</title></head>
        <body>
          <div data-section="hero">Hero</div>
          <div data-section="about">About</div>
          <div data-section="services">Our service costs $50</div>
          <div data-section="reviewsProof">Reviews</div>
          <div data-section="gallery">Gallery</div>
          <div data-section="bookingPreview">Booking</div>
          <div data-section="contactVisit">Contact</div>
        </body>
      </html>
    `,
    pageCss: ''
  });
  assert.strictEqual(resultPrice.pass, false);
  assert.ok(resultPrice.failures.some(f => f.includes('commercial claim') || f.includes('pricing') || f.includes('$')));

  // Invented credentials
  const resultCreds = await executeStaticMarkup({
    pageHtml: `
      <!doctype html>
      <html>
        <head><title>Mock</title></head>
        <body>
          <div data-section="hero">Hero</div>
          <div data-section="about">We have certified technicians on staff.</div>
          <div data-section="services">Services</div>
          <div data-section="reviewsProof">Reviews</div>
          <div data-section="gallery">Gallery</div>
          <div data-section="bookingPreview">Booking</div>
          <div data-section="contactVisit">Contact</div>
        </body>
      </html>
    `,
    pageCss: ''
  });
  assert.strictEqual(resultCreds.pass, false);
  assert.ok(resultCreds.failures.some(f => f.includes('commercial claim') || f.includes('certified')));
});

test('staticMarkupAuditTool rejects forbidden public provenance phrases but allows customer-safe copy', async () => {
  const executeStaticMarkup = staticMarkupAuditTool.execute as unknown as (input: {
    pageHtml: string;
    pageCss: string;
  }) => Promise<{ pass: boolean; failures: string[] }>;

  const forbiddenPhrases = [
    'cached local search metadata',
    'cached primary type',
    'cached row',
    'offline source',
    'not live Google/OpenAI/Mastra',
    'this simulated page',
    'OMP simulation',
    'no API keys used',
    'cached source/data/metadata',
    'source_path',
    'api_usage',
    'live_agent_pipeline',
    'simulated_agents'
  ];

  // Test failure case for each forbidden phrase
  for (const phrase of forbiddenPhrases) {
    const resultFail = await executeStaticMarkup({
      pageHtml: `
        <!doctype html>
        <html>
          <head><title>Mock</title></head>
          <body>
            <div data-section="hero">Hero</div>
            <div data-section="about">Some info here: ${phrase}</div>
            <div data-section="services">Services</div>
            <div data-section="reviewsProof">Reviews</div>
            <div data-section="gallery">Gallery</div>
            <div data-section="bookingPreview">Booking</div>
            <div data-section="contactVisit">Contact</div>
          </body>
        </html>
      `,
      pageCss: ''
    });
    assert.strictEqual(resultFail.pass, false);
    assert.ok(
      resultFail.failures.some(f => f.includes('forbidden public provenance phrase')),
      `Expected failure for phrase: "${phrase}"`
    );
  }

  // Test success case with customer-safe copy (should not fail on public provenance check)
  const resultPass = await executeStaticMarkup({
    pageHtml: `
      <!doctype html>
      <html>
        <head><title>Mock</title></head>
        <body>
          <div data-section="hero">Hero</div>
          <div data-section="about">We provide professional salon care. Photos coming soon and please call us to book your appointment.</div>
          <div data-section="services">Services</div>
          <div data-section="reviewsProof">Reviews</div>
          <div data-section="gallery">Gallery</div>
          <div data-section="bookingPreview">Booking</div>
          <div data-section="contactVisit">Contact</div>
        </body>
      </html>
    `,
    pageCss: ''
  });
  assert.ok(!resultPass.failures.some(f => f.includes('forbidden public provenance phrase')));
});

test('renderBusinessSite throws error if page_html contains forbidden public provenance phrase', () => {
  const business = {
    place_id: 'place_123',
    name: 'Test Salon',
    reviews: [],
    photoCandidates: [],
    photoPlan: []
  } as unknown as MergedBusiness;

  const brand = {
    ...validBrand,
    page_html: `
      <!doctype html>
      <html>
        <head><title>Mock</title></head>
        <body>
          <div data-section="hero">Hero</div>
          <div data-section="about">Offline source details here.</div>
          <div data-section="services">Services</div>
          <div data-section="reviewsProof">Reviews</div>
          <div data-section="gallery">Gallery</div>
          <div data-section="bookingPreview">Booking</div>
          <div data-section="contactVisit">Contact</div>
        </body>
      </html>
    `,
    page_css: 'body { color: red; }',
    design_rationale: 'Rationale'
  };

  assert.throws(() => {
    renderBusinessSite({ business, brand });
  }, /forbidden public provenance phrase/);
});

test('staticMarkupAuditTool rejects variations (casing, underscores, hyphens) of forbidden phrases and ensures metadata remains internal', async () => {
  const executeStaticMarkup = staticMarkupAuditTool.execute as unknown as (input: {
    pageHtml: string;
    pageCss: string;
  }) => Promise<{ pass: boolean; failures: string[] }>;

  const variations = [
    'cached_local_search_metadata',
    'CACHED-PRIMARY-TYPE',
    'cached_row',
    'this-simulated-page',
    'not_live_google/openai/mastra',
    'live-agent-pipeline',
    'cached source details',
    'cached metadata',
    'offline fixture mode',
    'simulated website',
    'not live Google'
  ];

  for (const variation of variations) {
    const resultFail = await executeStaticMarkup({
      pageHtml: `
        <!doctype html>
        <html>
          <head><title>Mock</title></head>
          <body>
            <div data-section="hero">Hero</div>
            <div data-section="about">Some info here: ${variation}</div>
            <div data-section="services">Services</div>
            <div data-section="reviewsProof">Reviews</div>
            <div data-section="gallery">Gallery</div>
            <div data-section="bookingPreview">Booking</div>
            <div data-section="contactVisit">Contact</div>
          </body>
        </html>
      `,
      pageCss: ''
    });
    assert.strictEqual(resultFail.pass, false);
    assert.ok(
      resultFail.failures.some(f => f.includes('forbidden public provenance phrase')),
      `Expected variation to be rejected: "${variation}"`
    );
  }

  // Verify the Public/Internal Boundary: site-data.json can contain warnings with these phrases while HTML rejects them
  const business = {
    place_id: 'place_boundary_123',
    name: 'Boundary Salon',
    reviews: [],
    photoCandidates: [],
    photoPlan: []
  } as unknown as MergedBusiness;

  const cleanBrand = {
    ...validBrand,
    page_html: `
      <!doctype html>
      <html>
        <head><title>Mock</title></head>
        <body>
          <div data-section="hero">Hero</div>
          <div data-section="about">Customer-safe professional copy. Photos coming soon!</div>
          <div data-section="services">Services</div>
          <div data-section="reviewsProof">Reviews</div>
          <div data-section="gallery">Gallery</div>
          <div data-section="bookingPreview">Booking</div>
          <div data-section="contactVisit">Contact</div>
        </body>
      </html>
    `,
    page_css: 'body { color: red; }'
  };

  // Render business site succeeds because page_html is clean
  const html = renderBusinessSite({ business, brand: cleanBrand });
  assert.ok(html);

  // The generated index.html contains no provenance phrases
  const checkHtml = hasPublicProvenance(html);
  assert.strictEqual(checkHtml, null);

  // But the site-data.json payload (representing internal diagnostics and metadata) can store warnings and debug details
  const siteData = {
    generated_at: new Date().toISOString(),
    source: 'google_places',
    business,
    brand: cleanBrand,
    warnings: ['Simulation warning: no API keys used and offline source used.']
  };

  const siteDataStr = JSON.stringify(siteData);
  // site-data.json retains the internal metadata / warnings containing these phrases
  assert.ok(siteDataStr.includes('no API keys used'));
  assert.ok(siteDataStr.includes('offline source'));
});

test('ReferenceDraftClient generates deterministic reference draft containing all required details and sections', async () => {
  const business: MergedBusiness = {
    id: 'place_nail_1',
    place_id: 'place_nail_1',
    name: 'Austin Nail Spa',
    category: 'nail_salon',
    primaryType: 'nail_salon',
    formattedAddress: '123 Main St, Austin, TX 78701',
    address: '123 Main St, Austin, TX 78701',
    phone: '(512) 555-0199',
    nationalPhoneNumber: '(512) 555-0199',
    international_phone: '+1 512-555-0199',
    internationalPhoneNumber: '+1 512-555-0199',
    website: 'https://austinnailspa.example.com',
    websiteUri: 'https://austinnailspa.example.com',
    rating: 4.5,
    user_rating_count: 120,
    userRatingCount: 120,
    business_status: 'OPERATIONAL',
    businessStatus: 'OPERATIONAL',
    primary_type: 'nail_salon',
    types: ['nail_salon', 'beauty_salon'],
    google_maps_uri: 'https://maps.google.com/?cid=1',
    googleMapsUri: 'https://maps.google.com/?cid=1',
    weekday_hours: 'Monday: 9:00 AM – 7:00 PM',
    regularOpeningHours: {
      weekdayDescriptions: [
        'Monday: 9:00 AM – 7:00 PM',
        'Tuesday: 9:00 AM – 7:00 PM',
        'Wednesday: 9:00 AM – 7:00 PM',
        'Thursday: 9:00 AM – 7:00 PM',
        'Friday: 9:00 AM – 7:00 PM',
        'Saturday: 9:00 AM – 6:00 PM',
        'Sunday: 10:00 AM – 5:00 PM'
      ]
    },
    reviews: [
      {
        authorAttribution: { displayName: 'Jane Doe' },
        text: 'Careful work, calm surroundings, and friendly service during my appointment.',
        rating: 5
      }
    ],
    photoCandidates: [
      {
        photoId: 'photo_1',
        src: 'https://lh3.googleusercontent.com/photo_1',
        widthPx: 800,
        heightPx: 600,
        authorAttributions: [],
        googleMapsUri: ''
      },
      {
        photoId: 'photo_2',
        src: 'https://lh3.googleusercontent.com/photo_2',
        widthPx: 1024,
        heightPx: 768,
        authorAttributions: [],
        googleMapsUri: ''
      }
    ],
    photoPlan: []
  } as unknown as MergedBusiness;

  const client = new ReferenceDraftClient();
  const plan = await client.generateBrandPlan({ business });

  // 1. Structure validation
  assert.ok(plan.page_html, 'Should return page_html');
  assert.ok(plan.page_css, 'Should return page_css');
  assert.ok(plan.design_rationale, 'Should return design_rationale');

  // 2. data-section order validation
  const sectionMatches = [...plan.page_html.matchAll(/data-section\s*=\s*["']([^"']+)["']/g)];
  const foundSections = sectionMatches.map(m => m[1]);
  const expectedSections = ['hero', 'about', 'services', 'reviewsProof', 'gallery', 'bookingPreview', 'contactVisit'];
  assert.deepStrictEqual(foundSections, expectedSections, 'Must contain all 7 sections in order');

  // 3. Factual business data checks
  assert.ok(plan.page_html.includes('Austin Nail Spa'), 'Should contain business name');
  assert.ok(plan.page_html.includes('123 Main St'), 'Should contain business address');
  assert.ok(plan.page_html.includes('(512) 555-0199'), 'Should contain phone number');
  assert.ok(plan.page_html.includes('Monday: 9:00 AM – 7:00 PM'), 'Should contain weekday hours');
  assert.ok(plan.page_html.includes('Jane Doe'), 'Should contain reviewer name');
  assert.ok(plan.page_html.includes('Careful work, calm surroundings'), 'Should contain review text snippet');
  assert.ok(plan.page_html.includes('https://lh3.googleusercontent.com/photo_1') || plan.page_html.includes('https://lh3.googleusercontent.com/photo_2'), 'Should contain photo candidate URL');
  assert.ok(plan.page_html.includes('https://maps.google.com'), 'Should include Google Maps link');

  // 4. Provenance phrase check
  for (const phrase of FORBIDDEN_PROVENANCE_PHRASES) {
    const hasPhrase = plan.page_html.toLowerCase().includes(phrase.toLowerCase());
    assert.strictEqual(hasPhrase, false, `Should not contain provenance phrase: "${phrase}"`);
  }

  // 5. Photo plan mapping verification
  assert.ok(Array.isArray(plan.photoPlan), 'Should return photoPlan array');
  assert.ok(plan.photoPlan.length > 0, 'Should have mapped photos');
  for (const item of plan.photoPlan) {
    assert.ok(item.photoId, 'Photo plan item should have photoId');
    assert.ok(
      ['photo_1', 'photo_2'].includes(item.photoId),
      `Photo ID ${item.photoId} should match candidate IDs`
    );
  }

  // 6. Audit tools verification
  const executeStaticMarkup = staticMarkupAuditTool.execute as unknown as (input: {
    pageHtml: string;
    pageCss: string;
  }) => Promise<{ pass: boolean; failures: string[]; sanitizedHtml: string; sanitizedCss: string }>;
  const executeReviewAndFact = reviewAndFactAuditTool.execute as unknown as (input: {
    business: BrandInput;
    pageHtml: string;
  }) => Promise<{ pass: boolean; failures: string[] }>;
  const auditResult = await executeStaticMarkup({
    pageHtml: plan.page_html,
    pageCss: plan.page_css
  });
  assert.strictEqual(auditResult.pass, true, `Audit should pass. Failures: ${auditResult.failures.join(', ')}`);

  const factResult = await executeReviewAndFact({
    business: buildBrandInput(business),
    pageHtml: plan.page_html
  });
  assert.strictEqual(factResult.pass, true, `Fact audit should pass. Failures: ${factResult.failures.join(', ')}`);
});

test('renderBusinessSite replaces bookingPreview section for nail salons with generic preview and passes audits', async () => {
  const business: MergedBusiness = {
    id: 'place_nail_1',
    place_id: 'place_nail_1',
    name: 'Austin Nail Spa',
    category: 'nail_salon',
    primaryType: 'nail_salon',
    formattedAddress: '123 Main St, Austin, TX 78701',
    address: '123 Main St, Austin, TX 78701',
    phone: '(512) 555-0199',
    rating: 4.5,
    userRatingCount: 120,
    website: 'https://austinnailspa.example.com',
    googleMapsUri: 'https://maps.google.com/?cid=1',
    reviews: [],
    photoCandidates: [],
    photoPlan: []
  } as unknown as MergedBusiness;

  const brand: BrandPlan = {
    page_html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Austin Nail Spa</title>
</head>
<body>
  <main class="page-container">
    <section data-section="hero" class="hero-section">Hero for Austin Nail Spa</section>
    <section data-section="about" class="about-section">About</section>
    <section data-section="services" class="services-section">Services</section>
    <section data-section="reviewsProof" class="reviews-section">Reviews</section>
    <section data-section="gallery" class="gallery-section">Gallery</section>
    <section data-section="bookingPreview" class="booking-section">
      Old Model Booking Content
    </section>
    <section data-section="contactVisit" class="contact-section">Contact at 123 Main St</section>
  </main>
</body>
</html>`,
    page_css: `
      .page-container { display: block; }
      .hero-section { display: block; }
      .about-section { display: block; }
      .services-section { display: block; }
      .reviews-section { display: block; }
      .gallery-section { display: block; }
      .booking-section { display: block; }
      .contact-section { display: block; }
    `,
    design_rationale: 'Mock rationale'
  } as unknown as BrandPlan;

  // Extract HTML and CSS helper for verification
  const extractHtmlAndCss = (renderedHtml: string) => {
    const styleStart = renderedHtml.indexOf('<style>\n');
    const styleEnd = renderedHtml.indexOf('\n</style>');
    if (styleStart === -1 || styleEnd === -1) {
      return { html: renderedHtml, css: '' };
    }
    const css = renderedHtml.substring(styleStart + 8, styleEnd);
    const html = renderedHtml.replace(/<style>[\s\S]*?<\/style>/i, '');
    return { html, css };
  };

  // Render for business with website
  const renderedWithWebsite = renderBusinessSite({ business, brand });
  const { html: htmlWithWebsite, css: cssWithWebsite } = extractHtmlAndCss(renderedWithWebsite);

  // 1. Replaces model-authored bookingPreview section
  assert.ok(!htmlWithWebsite.includes('Old Model Booking Content'), 'Should not contain old model content');
  assert.ok(!htmlWithWebsite.includes('class="booking-section"'), 'Should not contain old booking section class in HTML');
  assert.ok(htmlWithWebsite.includes('data-section="bookingPreview"'), 'Should preserve bookingPreview data-section attribute');

  // 2. Includes progress rail, generic service cards, team/artist cards, preference chips, and CTA
  assert.ok(htmlWithWebsite.includes('booking-progress-rail'), 'Should contain progress step rail');
  assert.ok(htmlWithWebsite.includes('Classic Manicure'), 'Should contain manicure service');
  assert.ok(htmlWithWebsite.includes('Gel Nail Extension'), 'Should contain gel extension service');
  assert.ok(htmlWithWebsite.includes('Signature Pedicure'), 'Should contain pedicure service');
  assert.ok(htmlWithWebsite.includes('Custom Nail Art'), 'Should contain custom nail art service');
  
  assert.ok(htmlWithWebsite.includes('Nail Care Specialist'), 'Should contain nail care specialist');
  assert.ok(htmlWithWebsite.includes('Senior Technician'), 'Should contain senior technician');
  assert.ok(htmlWithWebsite.includes('Aesthetic Artist'), 'Should contain aesthetic artist');

  assert.ok(htmlWithWebsite.includes('Morning Preference'), 'Should contain morning preference chip');
  assert.ok(htmlWithWebsite.includes('Afternoon Preference'), 'Should contain afternoon preference chip');
  assert.ok(htmlWithWebsite.includes('Evening Preference'), 'Should contain evening preference chip');
  assert.ok(htmlWithWebsite.includes('Weekday Schedule'), 'Should contain weekday schedule chip');
  assert.ok(htmlWithWebsite.includes('Weekend Schedule'), 'Should contain weekend schedule chip');

  // 3. No copied Queen Nails staff names or prices
  assert.ok(!htmlWithWebsite.includes('Queen Nails'), 'Should not mention Queen Nails');
  assert.ok(!htmlWithWebsite.includes('$'), 'Should not contain prices (no dollar signs)');
  const commonQueenNailsStaff = ['Sarah', 'Tina', 'Jennifer', 'Michelle', 'Chloe', 'Emily', 'Ashley'];
  for (const name of commonQueenNailsStaff) {
    assert.ok(!htmlWithWebsite.includes(name), `Should not contain staff name: ${name}`);
  }

  // 4. Booking CTA opens the trusted preview modal without linking to the existing website
  assert.ok(!htmlWithWebsite.includes('href="https://austinnailspa.example.com"'), 'Should not contain link to business website');
  assert.ok(htmlWithWebsite.includes('class="booking-cta-button"'), 'Should contain booking-cta-button class');
  assert.ok(htmlWithWebsite.includes('data-booking-open'), 'CTA should open the trusted booking modal');
  assert.ok(htmlWithWebsite.includes('Book Online'), 'CTA should show Book Online');
  assert.ok(htmlWithWebsite.includes('data-lbp-trusted-booking-script="booking-modal-v1"'), 'Trusted booking script should be embedded');
  // 5. No-website business keeps the same preview CTA and uses phone-safe supporting copy
  const businessNoWebsite = {
    ...business,
    website: undefined,
    phone: '(512) 555-0199'
  } as unknown as MergedBusiness;

  const renderedNoWebsite = renderBusinessSite({ business: businessNoWebsite, brand });
  assert.ok(renderedNoWebsite.includes('data-booking-open'), 'CTA should still open the preview modal when website is absent');
  assert.ok(renderedNoWebsite.includes('You can still call (512) 555-0199 while reviewing this draft.'), 'Supporting copy should use contact number');
  assert.ok(!renderedNoWebsite.includes('href="https'), 'Should not contain any active links in the booking area');

  // Test case for no-website and no-phone
  const businessNoWebsiteNoPhone = {
    ...business,
    website: undefined,
    phone: undefined
  } as unknown as MergedBusiness;
  const renderedNoWebsiteNoPhone = renderBusinessSite({ business: businessNoWebsiteNoPhone, brand });
  assert.ok(renderedNoWebsiteNoPhone.includes('data-booking-open'), 'CTA should still open the preview modal when website and phone are absent');
  assert.ok(renderedNoWebsiteNoPhone.includes('connect this preview to its preferred booking process'), 'Supporting copy should avoid unavailable contact details');

  // 6. Non-nail salon business should NOT have booking preview replaced or custom CSS appended
  const businessBarber: MergedBusiness = {
    ...business,
    category: 'barber_shop',
    primaryType: 'barber_shop',
    types: ['barber_shop']
  } as unknown as MergedBusiness;

  const renderedBarber = renderBusinessSite({ business: businessBarber, brand });
  assert.ok(renderedBarber.includes('Old Model Booking Content'), 'Non-nail salon should keep original booking section HTML');
  assert.ok(renderedBarber.includes('class="booking-section"'), 'Non-nail salon should keep original booking section class in HTML');
  assert.ok(!renderedBarber.includes('booking-preview-module'), 'Non-nail salon should not have generic booking preview classes');
  assert.ok(!renderedBarber.includes('/* Booking Preview Module CSS */'), 'Non-nail salon should not have module CSS appended');

  // 7. staticMarkupAuditTool and reviewAndFactAuditTool still pass on the rendered output
  const executeStaticMarkup = staticMarkupAuditTool.execute as unknown as (input: {
    pageHtml: string;
    pageCss: string;
  }) => Promise<{ pass: boolean; failures: string[]; sanitizedHtml: string; sanitizedCss: string }>;

  const executeReviewAndFact = reviewAndFactAuditTool.execute as unknown as (input: {
    business: BrandInput;
    pageHtml: string;
  }) => Promise<{ pass: boolean; failures: string[] }>;


  const { html, css } = extractHtmlAndCss(renderedWithWebsite);

  const auditResult = await executeStaticMarkup({
    pageHtml: html,
    pageCss: css
  });
  assert.strictEqual(auditResult.pass, true, `Audit should pass. Failures: ${auditResult.failures.join(', ')}`);

  const factResult = await executeReviewAndFact({
    business: buildBrandInput(business),
    pageHtml: html
  });
  assert.strictEqual(factResult.pass, true, `Fact audit should pass. Failures: ${factResult.failures.join(', ')}`);
});

test('sectionDraftingStep drafts sections sequentially', async () => {
  const originalGenerate = Agent.prototype.generate;
  let activeCalls = 0;
  const callSequence: string[] = [];

  // Overriding generate on Agent prototype to intercept LLM calls structurally
  const agentProto = Agent.prototype as unknown as {
    generate: (messages: unknown, options?: unknown) => Promise<unknown>;
  };

  agentProto.generate = async function (prompt: unknown) {
    assert.strictEqual(activeCalls, 0, 'Expected no concurrent agent generate calls');
    activeCalls++;

    const promptStr = String(prompt);
    const sectionKeyMatch = /key: "([^"]+)"/.exec(promptStr);
    const key = sectionKeyMatch ? sectionKeyMatch[1] : 'unknown';
    callSequence.push(key);

    activeCalls--;

    return {
      object: {
        html: `<div class="${key}">Draft for ${key}</div>`,
        css: `.${key} { color: red; }`,
        classes: [key]
      }
    };
  };

  const mockInputData = {
    'brand-strategy': {
      brandVoice: 'warm',
      archetype: 'creator',
      factualPriorities: ['services'],
      factsToAvoid: [],
      conversionStrategy: 'lead-form'
    },
    'hue-palette': {
      palette: {
        background: '#fffaf5',
        surface: '#ffffff',
        primary: '#2f1f1b',
        accent: '#b86b5d',
        text: '#211815',
        muted: '#6f625e'
      },
      hueRationale: 'Warm and inviting colors',
      paletteCandidates: [],
      warnings: []
    },
    'content-plan': {
      services: ['Manicures', 'Pedicures'],
      about: { heading: 'About', body: 'A non-deceptive local business draft.' },
      reviewsIntro: 'Google reviews guide the tone.',
      photosIntro: 'Google Place photos guide the layout.',
      booking: { heading: 'Booking', body: 'Booking is reserved for later.', disabledCta: 'Booking coming soon' }
    },
    'layout-design': {
      layoutRhythm: 'cozy',
      typographyGuidance: 'inter',
      responsiveSectionOrder: ['hero', 'about', 'services', 'reviewsProof', 'gallery', 'bookingPreview', 'contactVisit'],
      ctaHierarchy: 'primary',
      componentVocabulary: []
    },
    'photo-direction': {
      photoPlan: [
        { photoId: 'photo_1', placement: 'hero' as const, alt: 'Salon photo', caption: 'Hero photo' }
      ]
    },
    business: {
      place_id: 'test-business',
      name: 'Test Business',
      category: 'test category',
      photoCandidates: []
    },
    brandInput: {
      place_id: 'test-business',
      name: 'Test Business',
      category: 'test category',
      photoCandidates: []
    },
    sectionPlan: {
      sections: [
        {
          key: 'hero' as const,
          requirements: 'Test hero requirements',
          layoutNotes: 'Test hero layout notes',
          photos: [],
          rationales: 'Test hero rationales'
        },
        {
          key: 'about' as const,
          requirements: 'Test about requirements',
          layoutNotes: 'Test about layout notes',
          photos: [],
          rationales: 'Test about rationales'
        },
        {
          key: 'services' as const,
          requirements: 'Test services requirements',
          layoutNotes: 'Test services layout notes',
          photos: [],
          rationales: 'Test services rationales'
        }
      ]
    }
  };

  // Cast sectionDraftingStep to a simpler interface for test runner compatibility
  const step = sectionDraftingStep as unknown as {
    execute: (args: { inputData: Record<string, unknown> }) => Promise<{
      sectionDrafts: Array<{ key: string; html: string; css: string; classes: string[] }>;
    }>;
  };

  try {
    const result = await step.execute({ inputData: mockInputData });
    assert.ok(result.sectionDrafts, 'Should return sectionDrafts');
    assert.strictEqual(result.sectionDrafts.length, 3);
    assert.deepStrictEqual(callSequence, ['hero', 'about', 'services']);
  } finally {
    Agent.prototype.generate = originalGenerate;
  }
});


test('renderBusinessSite in OMP/trusted mode fills empty/missing img src attributes with allowed photo candidates', () => {
  const customBrand = {
    voice: 'omp',
    palette: validBrand.palette,
    hero: validBrand.hero,
    services: [],
    about: validBrand.about,
    reviewsIntro: '',
    photosIntro: '',
    photoPlan: [],
    booking: validBrand.booking,
    html: '',
    css: '',
    page_html: `
      <!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8">
          <title>OMP Fill Images</title>
        </head>
        <body>
          <main>
            <img id="img1" data-photo-id="photo_2" src="">
            <img id="img2" src="">
            <img id="img3" data-photo-id="photo_1">
            <img id="img4" src="https://example.com/already-present.jpg">
          </main>
        </body>
      </html>
    `,
    page_css: 'body { background: #fff; }',
    page_js: '',
    trustedOmpOutput: true,
    design_rationale: 'OMP custom layout rationale'
  };

  const fakeCandidates = [
    {
      photoId: 'photo_1',
      src: 'https://lh3.googleusercontent.com/allowed-photo-1',
      widthPx: 800,
      heightPx: 600,
      authorAttributions: [],
      googleMapsUri: ''
    },
    {
      photoId: 'photo_2',
      src: 'https://lh3.googleusercontent.com/allowed-photo-2',
      widthPx: 800,
      heightPx: 600,
      authorAttributions: [],
      googleMapsUri: ''
    }
  ];

  const html = renderBusinessSite({
    business: {
      name: 'Custom OMP Biz',
      reviews: [],
      photoCandidates: fakeCandidates,
      photoPlan: [],
      weekday_hours: ''
    } as unknown as MergedBusiness,
    brand: customBrand
  });

  // Verify img1 matches photo_2 because data-photo-id="photo_2"
  assert.ok(html.includes('id="img1"') && html.includes('data-photo-id="photo_2"') && html.includes('src="https://lh3.googleusercontent.com/allowed-photo-2"'), 'img1 should match photo_2');

  // Verify img2 uses sequential candidate because it has no data-photo-id and missing src.
  assert.ok(html.includes('id="img2"') && html.includes('src="https://lh3.googleusercontent.com/allowed-photo-1"'), 'img2 should fall back to first photo sequentially');

  // Verify img3 matches photo_1 because data-photo-id="photo_1"
  assert.ok(html.includes('id="img3"') && html.includes('data-photo-id="photo_1"') && html.includes('src="https://lh3.googleusercontent.com/allowed-photo-1"'), 'img3 should match photo_1');

  // Verify img4 keeps its original src
  assert.ok(html.includes('id="img4"') && html.includes('src="https://example.com/already-present.jpg"'), 'img4 should keep already present src');

});

test('renderBusinessSite in OMP/trusted mode normalizes malformed JS identifier escapes', () => {
  const customBrand = {
    voice: 'omp',
    palette: validBrand.palette,
    hero: validBrand.hero,
    services: [],
    about: validBrand.about,
    reviewsIntro: '',
    photosIntro: '',
    photoPlan: [],
    booking: validBrand.booking,
    html: '',
    css: '',
    page_html: `
      <!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8">
          <title>OMP JS Escapes</title>
        </head>
        <body>
          <h1>Hello</h1>
        </body>
      </html>
    `,
    page_css: 'body { background: #fff; }',
    page_js: '=>{\\const c = 42; \\let x = 10; \\document.getElementById("test"); console.log("hello \\n world"); const pattern = /\\bword\\b/; }',
    trustedOmpOutput: true,
    design_rationale: 'OMP custom layout rationale'
  };

  const html = renderBusinessSite({
    business: {
      name: 'Custom OMP Biz',
      reviews: [],
      photoCandidates: [],
      photoPlan: [],
      weekday_hours: ''
    } as unknown as MergedBusiness,
    brand: customBrand
  });

  // Verify normalizations: \const -> const, \let -> let, \document -> document
  assert.ok(html.includes('=>{const c = 42; let x = 10; document.getElementById("test");'), 'Should normalize malformed identifier escapes');
  // Verify standard escape sequences are preserved: \n should remain \n, \b should remain \b
  assert.ok(html.includes('hello \\n world'), 'Should preserve standard string escape sequences');
  assert.ok(html.includes('/\\bword\\b/'), 'Should preserve regex escape sequences');
});

test('renderBusinessSite in OMP/trusted mode rejects script tags in page_js even with malformed escapes', () => {
  const customBrand = {
    voice: 'omp',
    palette: validBrand.palette,
    hero: validBrand.hero,
    services: [],
    about: validBrand.about,
    reviewsIntro: '',
    photosIntro: '',
    photoPlan: [],
    booking: validBrand.booking,
    html: '',
    css: '',
    page_html: `
      <!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8">
          <title>OMP JS Reject Scripts</title>
        </head>
        <body>
          <h1>Hello</h1>
        </body>
      </html>
    `,
    page_css: 'body { background: #fff; }',
    page_js: 'console.log("hello"); <sc\\ript>alert(1)</script>',
    trustedOmpOutput: true,
    design_rationale: 'OMP custom layout rationale'
  };

  assert.throws(() => {
    renderBusinessSite({
      business: {
        name: 'Custom OMP Biz',
        reviews: [],
        photoCandidates: [],
        photoPlan: [],
        weekday_hours: ''
      } as unknown as MergedBusiness,
      brand: customBrand
    });
  }, /page_js must be plain JavaScript and cannot contain <script> or <\/script> tags\./);
});


test('renderBusinessSite in OMP/trusted mode output includes usable photo src attributes and executable interaction JS', () => {
  const customBrand = {
    voice: 'omp',
    palette: validBrand.palette,
    hero: validBrand.hero,
    services: [],
    about: validBrand.about,
    reviewsIntro: '',
    photosIntro: '',
    photoPlan: [],
    booking: validBrand.booking,
    html: '',
    css: '',
    page_html: `
      <!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8">
          <title>OMP Output Test</title>
        </head>
        <body>
          <main>
            <img id="biz-photo-1" src="">
            <img id="biz-photo-2" src="">
          </main>
        </body>
      </html>
    `,
    page_css: 'body { background: #fff; }',
    page_js: 'const element = document.getElementById("biz-photo-1"); \\let value = 10; \\const action = () => { console.log(value); };',
    trustedOmpOutput: true,
    design_rationale: 'OMP custom layout rationale'
  };

  const fakeCandidates = [
    {
      photoId: 'photo_1',
      src: 'https://lh3.googleusercontent.com/photo-1-url',
      widthPx: 800,
      heightPx: 600,
      authorAttributions: [],
      googleMapsUri: ''
    },
    {
      photoId: 'photo_2',
      src: 'https://lh3.googleusercontent.com/photo-2-url',
      widthPx: 800,
      heightPx: 600,
      authorAttributions: [],
      googleMapsUri: ''
    }
  ];

  const html = renderBusinessSite({
    business: {
      name: 'OMP Biz Test',
      reviews: [],
      photoCandidates: fakeCandidates,
      photoPlan: [],
      weekday_hours: ''
    } as unknown as MergedBusiness,
    brand: customBrand
  });

  // 1. Verify photo src attributes are not empty and are set to usable candidate urls
  assert.ok(html.includes('id="biz-photo-1"'), 'Should contain first photo element');
  assert.ok(html.includes('src="https://lh3.googleusercontent.com/photo-1-url"'), 'First photo should have correct src');
  assert.ok(html.includes('id="biz-photo-2"'), 'Should contain second photo element');
  assert.ok(html.includes('src="https://lh3.googleusercontent.com/photo-2-url"'), 'Second photo should fall back sequentially');

  // 2. Extract and verify page_js is injected and normalized to executable JS
  const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  let pageJsScript = '';
  while ((match = scriptRegex.exec(html)) !== null) {
    if (match[1].includes('document.getElementById("biz-photo-1")') || match[1].includes('let value = 10')) {
      pageJsScript = match[1];
    }
  }

  assert.ok(pageJsScript, 'Should find normalized page_js inside a script tag');
  assert.ok(!pageJsScript.includes('\\let'), 'Backslashes in front of JS keywords must be normalized');

  // 3. Verify the script is syntactically valid and executable
  assert.doesNotThrow(() => {
    new Function(pageJsScript);
  }, 'The generated script should execute/parse without syntax errors');
});

test('renderBusinessSite in OMP/trusted mode injects Google Maps API loader when <gmp-map> or <gmp-advanced-marker> is present and key is set', () => {
  const originalEnvBrowserKey = process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  const originalEnvMapId = process.env.GOOGLE_MAPS_MAP_ID;

  process.env.GOOGLE_MAPS_BROWSER_API_KEY = 'env-browser-key';
  process.env.GOOGLE_MAPS_MAP_ID = 'env-map-id';

  try {
    const customBrand = {
      voice: 'omp',
      palette: validBrand.palette,
      hero: validBrand.hero,
      services: [],
      about: validBrand.about,
      reviewsIntro: '',
      photosIntro: '',
      photoPlan: [],
      booking: validBrand.booking,
      html: '',
      css: '',
      page_html: `
        <!doctype html>
        <html lang="en">
          <head>
            <meta charset="utf-8">
            <title>OMP Maps Test</title>
          </head>
          <body>
            <main>
              <gmp-map id="map" center="37.4220,-122.0841" zoom="14" api-key="__GOOGLE_MAPS_BROWSER_API_KEY__" map-id="__GOOGLE_MAPS_MAP_ID__">
                <gmp-advanced-marker position="37.4220,-122.0841" title="Test Location"></gmp-advanced-marker>
              </gmp-map>
            </main>
          </body>
        </html>
      `,
      page_css: 'body { background: #fff; }',
      trustedOmpOutput: true,
      design_rationale: 'OMP custom layout rationale'
    };

    const html = renderBusinessSite({
      business: {
        name: 'OMP Maps Biz',
        reviews: [],
        photoCandidates: [],
        photoPlan: [],
        weekday_hours: ''
      } as unknown as MergedBusiness,
      brand: customBrand
    });

    // 1. Verify custom elements remain
    assert.ok(html.includes('<gmp-map'), 'Should preserve gmp-map custom element');
    assert.ok(html.includes('<gmp-advanced-marker'), 'Should preserve gmp-advanced-marker custom element');

    // 2. Verify placeholders are replaced
    assert.ok(html.includes('env-browser-key'), 'Should replace browser API key placeholder');
    assert.ok(html.includes('env-map-id'), 'Should replace map ID placeholder');
    assert.ok(!html.includes('__GOOGLE_MAPS_BROWSER_API_KEY__'), 'Should not have raw key placeholder left');
    assert.ok(!html.includes('__GOOGLE_MAPS_MAP_ID__'), 'Should not have raw map ID placeholder left');

    // 3. Verify exactly one Maps JS loader script is injected
    const scriptRegex = /<script\b[^>]*src=["'](https:\/\/maps\.googleapis\.com\/maps\/api\/js\?[^"']*)["'][^>]*>/gi;
    const matches: string[] = [];
    let match;
    while ((match = scriptRegex.exec(html)) !== null) {
      matches.push(match[1]);
    }
    assert.strictEqual(matches.length, 1, 'Should inject exactly one Maps JS loader script');

    // 4. Verify loader script has correct parameters
    const params = new URLSearchParams(matches[0].replace(/&amp;/g, '&').split('?')[1]);
    assert.strictEqual(params.get('key'), 'env-browser-key', 'Maps loader should use environment browser key');
    assert.strictEqual(params.get('loading'), 'async', 'Maps loader should use loading=async');
    assert.strictEqual(params.get('v'), 'beta', 'Maps loader should use v=beta');
    const libs = params.get('libraries')?.split(',') ?? [];
    assert.ok(libs.includes('maps'), 'Libraries should include maps');
    assert.ok(libs.includes('marker'), 'Libraries should include marker');
    assert.ok(libs.includes('places'), 'Libraries should include places');
  } finally {
    process.env.GOOGLE_MAPS_BROWSER_API_KEY = originalEnvBrowserKey;
    process.env.GOOGLE_MAPS_MAP_ID = originalEnvMapId;
  }
});

test('renderBusinessSite in OMP/trusted mode injects Google Maps API loader using explicit arguments when environment is not set', () => {
  const originalEnvBrowserKey = process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  const originalEnvMapId = process.env.GOOGLE_MAPS_MAP_ID;

  delete process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  delete process.env.GOOGLE_MAPS_MAP_ID;

  try {
    const customBrand = {
      voice: 'omp',
      palette: validBrand.palette,
      hero: validBrand.hero,
      services: [],
      about: validBrand.about,
      reviewsIntro: '',
      photosIntro: '',
      photoPlan: [],
      booking: validBrand.booking,
      html: '',
      css: '',
      page_html: `
        <!doctype html>
        <html lang="en">
          <head>
            <meta charset="utf-8">
            <title>OMP Maps Test</title>
          </head>
          <body>
            <main>
              <gmp-map id="map" center="37.4220,-122.0841" zoom="14" api-key="__GOOGLE_MAPS_BROWSER_API_KEY__" map-id="__GOOGLE_MAPS_MAP_ID__"></gmp-map>
            </main>
          </body>
        </html>
      `,
      page_css: 'body { background: #fff; }',
      trustedOmpOutput: true,
      design_rationale: 'OMP custom layout rationale'
    };

    const html = renderBusinessSite({
      business: {
        name: 'OMP Maps Biz',
        reviews: [],
        photoCandidates: [],
        photoPlan: [],
        weekday_hours: ''
      } as unknown as MergedBusiness,
      brand: customBrand,
      googleMapsBrowserApiKey: 'explicit-arg-key',
      googleMapsMapId: 'explicit-arg-map-id'
    });

    const scriptRegex = /<script\b[^>]*src=["'](https:\/\/maps\.googleapis\.com\/maps\/api\/js\?[^"']*)["'][^>]*>/gi;
    const matches: string[] = [];
    let match;
    while ((match = scriptRegex.exec(html)) !== null) {
      matches.push(match[1]);
    }
    assert.strictEqual(matches.length, 1, 'Should inject exactly one Maps JS loader script');

    const params = new URLSearchParams(matches[0].replace(/&amp;/g, '&').split('?')[1]);
    assert.strictEqual(params.get('key'), 'explicit-arg-key', 'Maps loader should use explicit argument browser key');
    assert.strictEqual(params.get('loading'), 'async', 'Maps loader should use loading=async');
    assert.strictEqual(params.get('v'), 'beta', 'Maps loader should use v=beta');
    const libs = params.get('libraries')?.split(',') ?? [];
    assert.ok(libs.includes('maps'), 'Libraries should include maps');
    assert.ok(libs.includes('marker'), 'Libraries should include marker');
    assert.ok(libs.includes('places'), 'Libraries should include places');
  } finally {
    process.env.GOOGLE_MAPS_BROWSER_API_KEY = originalEnvBrowserKey;
    process.env.GOOGLE_MAPS_MAP_ID = originalEnvMapId;
  }
});

test('renderBusinessSite in OMP/trusted mode normalizes existing Maps loader without duplicating, overwriting key when browser key is provided', () => {
  const originalEnvBrowserKey = process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  const originalEnvMapId = process.env.GOOGLE_MAPS_MAP_ID;

  process.env.GOOGLE_MAPS_BROWSER_API_KEY = 'new-browser-key';
  process.env.GOOGLE_MAPS_MAP_ID = 'new-map-id';

  try {
    const customBrand = {
      voice: 'omp',
      palette: validBrand.palette,
      hero: validBrand.hero,
      services: [],
      about: validBrand.about,
      reviewsIntro: '',
      photosIntro: '',
      photoPlan: [],
      booking: validBrand.booking,
      html: '',
      css: '',
      page_html: `
        <!doctype html>
        <html lang="en">
          <head>
            <meta charset="utf-8">
            <title>OMP Maps Test</title>
            <script src="https://maps.googleapis.com/maps/api/js?key=old-existing-key&libraries=maps,geometry"></script>
          </head>
          <body>
            <main>
              <gmp-map id="map" center="37.4220,-122.0841" zoom="14" api-key="__GOOGLE_MAPS_BROWSER_API_KEY__" map-id="__GOOGLE_MAPS_MAP_ID__"></gmp-map>
            </main>
          </body>
        </html>
      `,
      page_css: 'body { background: #fff; }',
      trustedOmpOutput: true,
      design_rationale: 'OMP custom layout rationale'
    };

    const html = renderBusinessSite({
      business: {
        name: 'OMP Maps Biz',
        reviews: [],
        photoCandidates: [],
        photoPlan: [],
        weekday_hours: ''
      } as unknown as MergedBusiness,
      brand: customBrand
    });

    // Verify exactly one Maps JS loader script in the output
    const scriptRegex = /<script\b[^>]*src=["'](https:\/\/maps\.googleapis\.com\/maps\/api\/js\?[^"']*)["'][^>]*>/gi;
    const matches: string[] = [];
    let match;
    while ((match = scriptRegex.exec(html)) !== null) {
      matches.push(match[1]);
    }
    assert.strictEqual(matches.length, 1, 'Should keep only one Maps JS loader script');

    const params = new URLSearchParams(matches[0].replace(/&amp;/g, '&').split('?')[1]);
    assert.strictEqual(params.get('key'), 'new-browser-key', 'Existing key should be overwritten by the new browser key');
    assert.strictEqual(params.get('loading'), 'async', 'Maps loader should use loading=async');
    assert.strictEqual(params.get('v'), 'beta', 'Maps loader should use v=beta');
    const libs = params.get('libraries')?.split(',') ?? [];
    assert.ok(libs.includes('maps'), 'Libraries should preserve maps');
    assert.ok(libs.includes('geometry'), 'Libraries should preserve geometry');
    assert.ok(libs.includes('marker'), 'Libraries should add marker');
    assert.ok(libs.includes('places'), 'Libraries should add places');
    assert.strictEqual(libs.filter(l => l === 'maps').length, 1, 'No duplicate maps in libraries');
  } finally {
    process.env.GOOGLE_MAPS_BROWSER_API_KEY = originalEnvBrowserKey;
    process.env.GOOGLE_MAPS_MAP_ID = originalEnvMapId;
  }
});

test('renderBusinessSite in OMP/trusted mode normalizes existing Maps loader without duplicating, preserving existing key when no browser key is provided', () => {
  const originalEnvBrowserKey = process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  const originalEnvMapId = process.env.GOOGLE_MAPS_MAP_ID;

  delete process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  delete process.env.GOOGLE_MAPS_MAP_ID;

  try {
    const customBrand = {
      voice: 'omp',
      palette: validBrand.palette,
      hero: validBrand.hero,
      services: [],
      about: validBrand.about,
      reviewsIntro: '',
      photosIntro: '',
      photoPlan: [],
      booking: validBrand.booking,
      html: '',
      css: '',
      page_html: `
        <!doctype html>
        <html lang="en">
          <head>
            <meta charset="utf-8">
            <title>OMP Maps Test</title>
            <script src="https://maps.googleapis.com/maps/api/js?key=old-existing-key&libraries=maps"></script>
          </head>
          <body>
            <main>
              <gmp-map id="map" center="37.4220,-122.0841" zoom="14"></gmp-map>
            </main>
          </body>
        </html>
      `,
      page_css: 'body { background: #fff; }',
      trustedOmpOutput: true,
      design_rationale: 'OMP custom layout rationale'
    };

    const html = renderBusinessSite({
      business: {
        name: 'OMP Maps Biz',
        reviews: [],
        photoCandidates: [],
        photoPlan: [],
        weekday_hours: ''
      } as unknown as MergedBusiness,
      brand: customBrand
    });

    const scriptRegex = /<script\b[^>]*src=["'](https:\/\/maps\.googleapis\.com\/maps\/api\/js\?[^"']*)["'][^>]*>/gi;
    const matches: string[] = [];
    let match;
    while ((match = scriptRegex.exec(html)) !== null) {
      matches.push(match[1]);
    }
    assert.strictEqual(matches.length, 1, 'Should keep only one Maps JS loader script');

    const params = new URLSearchParams(matches[0].replace(/&amp;/g, '&').split('?')[1]);
    assert.strictEqual(params.get('key'), 'old-existing-key', 'Existing key should be preserved when no browser API key is provided');
    assert.strictEqual(params.get('loading'), 'async', 'Maps loader should use loading=async');
    assert.strictEqual(params.get('v'), 'beta', 'Maps loader should use v=beta');
    const libs = params.get('libraries')?.split(',') ?? [];
    assert.ok(libs.includes('maps'), 'Libraries should include maps');
    assert.ok(libs.includes('marker'), 'Libraries should include marker');
    assert.ok(libs.includes('places'), 'Libraries should include places');
  } finally {
    process.env.GOOGLE_MAPS_BROWSER_API_KEY = originalEnvBrowserKey;
    process.env.GOOGLE_MAPS_MAP_ID = originalEnvMapId;
  }
});

test('renderBusinessSite in OMP/trusted mode does not inject a key-less Maps JS loader when no browser API key is provided and no loader exists', () => {
  const originalEnvBrowserKey = process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  const originalEnvMapId = process.env.GOOGLE_MAPS_MAP_ID;

  delete process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  delete process.env.GOOGLE_MAPS_MAP_ID;

  try {
    const customBrand = {
      voice: 'omp',
      palette: validBrand.palette,
      hero: validBrand.hero,
      services: [],
      about: validBrand.about,
      reviewsIntro: '',
      photosIntro: '',
      photoPlan: [],
      booking: validBrand.booking,
      html: '',
      css: '',
      page_html: `
        <!doctype html>
        <html lang="en">
          <head>
            <meta charset="utf-8">
            <title>OMP Maps Test</title>
          </head>
          <body>
            <main>
              <gmp-map id="map" center="37.4220,-122.0841" zoom="14"></gmp-map>
            </main>
          </body>
        </html>
      `,
      page_css: 'body { background: #fff; }',
      trustedOmpOutput: true,
      design_rationale: 'OMP custom layout rationale'
    };

    const html = renderBusinessSite({
      business: {
        name: 'OMP Maps Biz',
        reviews: [],
        photoCandidates: [],
        photoPlan: [],
        weekday_hours: ''
      } as unknown as MergedBusiness,
      brand: customBrand
    });

    const scriptRegex = /<script\b[^>]*src=["'](https:\/\/maps\.googleapis\.com\/maps\/api\/js\?[^"']*)["']/i;
    const hasLoader = scriptRegex.test(html);
    assert.strictEqual(hasLoader, false, 'Should not inject any Maps JS loader script when no browser key is provided');
  } finally {
    process.env.GOOGLE_MAPS_BROWSER_API_KEY = originalEnvBrowserKey;
    process.env.GOOGLE_MAPS_MAP_ID = originalEnvMapId;
  }
});

test('renderBusinessSite in OMP/trusted mode normalizes existing Maps loader containing HTML-escaped &amp; separators without producing amp; or amp%3B parameters', () => {
  const originalEnvBrowserKey = process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  const originalEnvMapId = process.env.GOOGLE_MAPS_MAP_ID;

  process.env.GOOGLE_MAPS_BROWSER_API_KEY = 'normalized-browser-key';
  process.env.GOOGLE_MAPS_MAP_ID = 'normalized-map-id';

  try {
    const customBrand = {
      voice: 'omp',
      palette: validBrand.palette,
      hero: validBrand.hero,
      services: [],
      about: validBrand.about,
      reviewsIntro: '',
      photosIntro: '',
      photoPlan: [],
      booking: validBrand.booking,
      html: '',
      css: '',
      page_html: `
        <!doctype html>
        <html lang="en">
          <head>
            <meta charset="utf-8">
            <title>OMP Maps Ampersand Test</title>
            <script src="https://maps.googleapis.com/maps/api/js?key=old-key&amp;libraries=maps&amp;v=beta&amp;loading=async"></script>
          </head>
          <body>
            <main>
              <gmp-map id="map" center="37.4220,-122.0841" zoom="14" api-key="__GOOGLE_MAPS_BROWSER_API_KEY__" map-id="__GOOGLE_MAPS_MAP_ID__"></gmp-map>
            </main>
          </body>
        </html>
      `,
      page_css: 'body { background: #fff; }',
      trustedOmpOutput: true,
      design_rationale: 'OMP custom layout rationale'
    };

    const html = renderBusinessSite({
      business: {
        name: 'OMP Maps Biz',
        reviews: [],
        photoCandidates: [],
        photoPlan: [],
        weekday_hours: ''
      } as unknown as MergedBusiness,
      brand: customBrand
    });

    const scriptRegex = /<script\b[^>]*src=["'](https:\/\/maps\.googleapis\.com\/maps\/api\/js\?[^"']*)["'][^>]*>/gi;
    const matches: string[] = [];
    let match;
    while ((match = scriptRegex.exec(html)) !== null) {
      matches.push(match[1]);
    }
    assert.strictEqual(matches.length, 1, 'Should keep only one Maps JS loader script');

    const rawUrl = matches[0];
    assert.ok(!rawUrl.includes('amp%3B'), 'Should not contain URL-encoded amp%3B in URL');
    assert.ok(!rawUrl.includes('amp&amp;'), 'Should not contain double HTML-escaped ampersands');
    assert.ok(!rawUrl.includes('&amp;amp;'), 'Should not contain double HTML-escaped ampersands');

    const params = new URLSearchParams(rawUrl.replace(/&amp;/g, '&').split('?')[1]);
    assert.strictEqual(params.get('key'), 'normalized-browser-key', 'Key should be updated');
    assert.strictEqual(params.get('loading'), 'async', 'Loading parameter should be preserved as async');
    assert.strictEqual(params.get('v'), 'beta', 'Version parameter should be beta');

    for (const key of params.keys()) {
      assert.ok(!key.includes('amp'), `Parameter key should not contain amp: ${key}`);
    }

    const libs = params.get('libraries')?.split(',') ?? [];
    assert.ok(libs.includes('maps'), 'Libraries should include maps');
    assert.ok(libs.includes('marker'), 'Libraries should include marker');
    assert.ok(libs.includes('places'), 'Libraries should include places');
  } finally {
    process.env.GOOGLE_MAPS_BROWSER_API_KEY = originalEnvBrowserKey;
    process.env.GOOGLE_MAPS_MAP_ID = originalEnvMapId;
  }
});

test('renderBusinessSite in OMP/trusted mode removes existing Maps loader when it has an empty/absent key and no browser key is configured', () => {
  const originalEnvBrowserKey = process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  const originalEnvMapId = process.env.GOOGLE_MAPS_MAP_ID;

  delete process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  delete process.env.GOOGLE_MAPS_MAP_ID;

  try {
    const customBrandEmptyKey = {
      voice: 'omp',
      palette: validBrand.palette,
      hero: validBrand.hero,
      services: [],
      about: validBrand.about,
      reviewsIntro: '',
      photosIntro: '',
      photoPlan: [],
      booking: validBrand.booking,
      html: '',
      css: '',
      page_html: `
        <!doctype html>
        <html lang="en">
          <head>
            <meta charset="utf-8">
            <title>OMP Maps Empty Key Test</title>
            <script src="https://maps.googleapis.com/maps/api/js?key=&amp;libraries=maps"></script>
          </head>
          <body>
            <main>
              <gmp-map id="map" center="37.4220,-122.0841" zoom="14"></gmp-map>
            </main>
          </body>
        </html>
      `,
      page_css: 'body { background: #fff; }',
      trustedOmpOutput: true,
      design_rationale: 'OMP custom layout rationale'
    };

    const htmlEmptyKey = renderBusinessSite({
      business: {
        name: 'OMP Maps Biz',
        reviews: [],
        photoCandidates: [],
        photoPlan: [],
        weekday_hours: ''
      } as unknown as MergedBusiness,
      brand: customBrandEmptyKey
    });

    const scriptRegex = /<script\b[^>]*src=["'](https:\/\/maps\.googleapis\.com\/maps\/api\/js\?[^"']*)["']/i;
    assert.strictEqual(scriptRegex.test(htmlEmptyKey), false, 'Should remove loader script if key is empty');

    const customBrandNoKeyParam = {
      voice: 'omp',
      palette: validBrand.palette,
      hero: validBrand.hero,
      services: [],
      about: validBrand.about,
      reviewsIntro: '',
      photosIntro: '',
      photoPlan: [],
      booking: validBrand.booking,
      html: '',
      css: '',
      page_html: `
        <!doctype html>
        <html lang="en">
          <head>
            <meta charset="utf-8">
            <title>OMP Maps No Key Test</title>
            <script src="https://maps.googleapis.com/maps/api/js?libraries=maps"></script>
          </head>
          <body>
            <main>
              <gmp-map id="map" center="37.4220,-122.0841" zoom="14"></gmp-map>
            </main>
          </body>
        </html>
      `,
      page_css: 'body { background: #fff; }',
      trustedOmpOutput: true,
      design_rationale: 'OMP custom layout rationale'
    };

    const htmlNoKeyParam = renderBusinessSite({
      business: {
        name: 'OMP Maps Biz',
        reviews: [],
        photoCandidates: [],
        photoPlan: [],
        weekday_hours: ''
      } as unknown as MergedBusiness,
      brand: customBrandNoKeyParam
    });

    assert.strictEqual(scriptRegex.test(htmlNoKeyParam), false, 'Should remove loader script if key parameter is absent');
  } finally {
    process.env.GOOGLE_MAPS_BROWSER_API_KEY = originalEnvBrowserKey;
    process.env.GOOGLE_MAPS_MAP_ID = originalEnvMapId;
  }
});


test('normalizeMaps replaces <gmp-map> with iframe fallback and removes key-less loader when browser key is absent', () => {
  const html = `
    <!doctype html>
    <html>
      <head>
        <script src="https://maps.googleapis.com/maps/api/js?libraries=maps"></script>
      </head>
      <body>
        <gmp-map id="map1" class="map-style" style="border: 1px solid red;" center="37.4220,-122.0841" zoom="14">
          <p>Inner content to be replaced</p>
        </gmp-map>
      </body>
    </html>
  `;

  const result = normalizeMaps(html, '', '');

  // 1. Replaces <gmp-map> with iframe fallback
  assert.ok(!result.includes('<gmp-map'), 'Should remove gmp-map tag');
  assert.ok(!result.includes('Inner content to be replaced'), 'Should remove inner content of gmp-map');
  assert.ok(result.includes('<iframe'), 'Should insert iframe fallback');

  // 2. Iframe src matches center and zoom correctly
  assert.ok(result.includes('src="https://www.google.com/maps?'), 'Iframe should have correct base URL');
  assert.ok(result.includes('q=37.4220%2C-122.0841') || result.includes('q=37.4220,-122.0841'), 'Iframe src should encode center coordinates');
  assert.ok(result.includes('z=14'), 'Iframe src should include zoom');
  assert.ok(result.includes('output=embed'), 'Iframe src should include output=embed');

  // 3. Iframe preserves attributes
  assert.ok(result.includes('id="map1"'), 'Should preserve id');
  assert.ok(result.includes('class="map-style"'), 'Should preserve class');
  assert.ok(result.includes('style="border: 1px solid red;"'), 'Should preserve style');

  // 4. Does not leave key-less maps.googleapis.com loader
  assert.ok(!result.includes('maps.googleapis.com/maps/api/js'), 'Should remove key-less maps.googleapis.com loader');
});

test('normalizeMaps leaves <gmp-map> unchanged if center is invalid/unparseable', () => {
  const html = `
    <!doctype html>
    <html>
      <body>
        <gmp-map center="invalid-center" zoom="14"></gmp-map>
      </body>
    </html>
  `;

  const result = normalizeMaps(html, '', '');
  assert.ok(result.includes('<gmp-map center="invalid-center" zoom="14"></gmp-map>'), 'Should leave gmp-map unchanged on invalid center');
});

test('normalizeMaps keeps <gmp-map>, normalizes maps JS loader, and fills map-id when key is provided', () => {
  const html = `
    <!doctype html>
    <html>
      <head>
        <script src="https://maps.googleapis.com/maps/api/js?libraries=maps"></script>
      </head>
      <body>
        <gmp-map center="37.4220,-122.0841" zoom="14" api-key="__GOOGLE_MAPS_BROWSER_API_KEY__" map-id="__GOOGLE_MAPS_MAP_ID__"></gmp-map>
      </body>
    </html>
  `;

  const result = normalizeMaps(html, 'my-browser-key', 'my-map-id');

  // 1. Keeps <gmp-map>
  assert.ok(result.includes('<gmp-map'), 'Should keep gmp-map tag');
  assert.ok(!result.includes('__GOOGLE_MAPS_BROWSER_API_KEY__'), 'Should replace browser API key placeholder');
  assert.ok(!result.includes('__GOOGLE_MAPS_MAP_ID__'), 'Should replace map ID placeholder');

  // 2. Fills map-id and api-key on gmp-map
  assert.ok(result.includes('map-id="my-map-id"'), 'Should fill map-id');
  assert.ok(result.includes('api-key="my-browser-key"'), 'Should fill api-key');

  // 3. Has normalized maps JS loader with browser key
  assert.ok(result.includes('maps.googleapis.com/maps/api/js?'), 'Should keep loader');
  const scriptRegex = /<script\b[^>]*src=["'](https:\/\/maps\.googleapis\.com\/maps\/api\/js\?[^"']*)["'][^>]*>/gi;
  const match = scriptRegex.exec(result);
  assert.ok(match, 'Should find loader script tag');
  const url = new URL(match[1].replace(/&amp;/g, '&'));
  assert.strictEqual(url.searchParams.get('key'), 'my-browser-key', 'Loader should have key');
  assert.strictEqual(url.searchParams.get('loading'), 'async', 'Loader should be async');
  assert.strictEqual(url.searchParams.get('v'), 'beta', 'Loader version should be beta');
});

test('normalizeMaps injects fallback helper when inline JS dynamically creates gmp-map without key, avoids duplicates, and removes keyless loader', () => {
  const html = `
    <!doctype html>
    <html>
      <head>
        <script src="https://maps.googleapis.com/maps/api/js?libraries=maps"></script>
        <script>
          const lat = 37.4220;
          const lng = -122.0841;
          const el = document.getElementById('map-container');
          el.innerHTML = '<gmp-map center="' + lat + ',' + lng + '" zoom="16" style="width: 100%; height: 300px;"></gmp-map>';
          const key = '';
          if (key) {
            const script = document.createElement('script');
            script.src = 'https://maps.googleapis.com/maps/api/js?key=' + key + '&libraries=maps';
            document.head.appendChild(script);
          } else {
            initMap();
          }
        </script>
      </head>
      <body>
        <div id="map-container"></div>
      </body>
    </html>
  `;

  // 1. First normalization with empty keys
  const result = normalizeMaps(html, '', '');

  // Assert fallback helper is injected
  assert.ok(result.includes('data-gmp-fallback="true"'), 'Should inject the fallback helper script marked with data-gmp-fallback="true"');
  assert.ok(result.includes('replaceMap'), 'Should contain the replaceMap helper function');
  assert.ok(result.includes('MutationObserver'), 'Should contain MutationObserver for dynamic scanning');

  // Assert external key-less Maps loader is removed
  assert.ok(!result.includes('src="https://maps.googleapis.com/maps/api/js'), 'Should remove key-less maps JS loader');

  // 2. Second normalization (Idempotence)
  const result2 = normalizeMaps(result, '', '');

  // Count occurrences of data-gmp-fallback="true"
  const marker = 'data-gmp-fallback="true"';
  const firstIdx = result2.indexOf(marker);
  const lastIdx = result2.lastIndexOf(marker);
  assert.ok(firstIdx !== -1, 'Marker should be present');
  assert.strictEqual(firstIdx, lastIdx, 'Fallback script helper should only be injected once (idempotent)');
});


test('normalizeMaps injects server-side iframe inside map-wrapper when inline JS dynamically creates gmp-map and browser key is absent (Joe-shaped)', () => {
  const html = `
    <!doctype html>
    <html>
      <head>
        <script src="https://maps.googleapis.com/maps/api/js?libraries=maps"></script>
        <script>
          const q = s => document.querySelector(s);
          window.initMap = function() {
            const el = q('#map-wrapper');
            const lat = 43.8341, lng = -79.3364;
            // Simulated malformed generated JS with harmless escaped quote fragments
            const malformed = "\\\"";
            el.innerHTML = '<gmp-map center="' + lat + ',' + lng + '" zoom="16" class="map-style" style="border: 0;"></gmp-map>';
          }
        </script>
      </head>
      <body>
        <div id="map-wrapper" class="map-wrapper-inner"></div>
      </body>
    </html>
  `;

  // 1. First normalization with empty keys
  const result = normalizeMaps(html, '', '');

  // Assert fallback helper is injected
  assert.ok(result.includes('data-gmp-fallback="true"'), 'Should inject fallback helper script');

  // Assert external key-less Maps loader is removed
  assert.ok(!result.includes('src="https://maps.googleapis.com/maps/api/js'), 'Should remove key-less maps JS loader');

  // Assert output includes an iframe inside/for map-wrapper with correct params
  assert.ok(result.includes('<iframe'), 'Should insert iframe fallback');
  assert.ok(
    result.includes('q=43.8341%2C-79.3364') || result.includes('q=43.8341,-79.3364'),
    'Iframe src should encode center coordinates'
  );
  assert.ok(result.includes('z=16'), 'Iframe src should include zoom=16');
  assert.ok(result.includes('output=embed'), 'Iframe src should include output=embed');

  // Assert the iframe is inside or associated with map-wrapper
  assert.ok(
    /id="map-wrapper"[^>]*>[\s\S]*?<iframe/i.test(result),
    'Iframe should be injected inside/for map-wrapper'
  );

  // 2. Second normalization (Idempotence)
  const result2 = normalizeMaps(result, '', '');
  const marker = 'data-gmp-fallback="true"';
  const firstIdx = result2.indexOf(marker);
  const lastIdx = result2.lastIndexOf(marker);
  assert.ok(firstIdx !== -1, 'Marker should be present');
  assert.strictEqual(firstIdx, lastIdx, 'Fallback script helper should only be injected once (idempotent)');
});

test('generation injects prior brand as currentDraft only for revisions', async () => {
  const placesClient = new PlacesClient({ apiKey: 'fake', fixturePath: placesFixturePath, detailsFixturePath, photoFixturePath });
  const leads = await runProspecting({ area: 'Austin, TX', categories: ['nail salon'], limit: 1, client: placesClient });
  const captured: Array<{ revisionRequest?: string; currentDraft?: BrandPlan }> = [];
  const llmClient = { generateBrandPlan: async ({ business }: { business: BrandInput }) => { captured.push({ revisionRequest: business.revisionRequest, currentDraft: business.currentDraft }); return validBrand; } };
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-revision-draft-'));
  const slug = 'old-austin-nail-spa-placenai'; const prior = { ...validBrand, hero: { ...validBrand.hero, headline: 'Prior headline' } };
  await fs.mkdir(path.join(outputDir, slug), { recursive: true });
  await fs.writeFile(path.join(outputDir, slug, 'site-data.json'), JSON.stringify({ brand: prior }));
  await fs.writeFile(path.join(outputDir, 'manifest.json'), JSON.stringify({
    generated_at: null,
    output_dir: outputDir,
    sites: [{ place_id: leads[0].place_id, name: 'Old Austin Nail Spa', slug, site_dir: path.join(outputDir, slug), site_index: path.join(outputDir, slug, 'index.html'), status: 'generated', warnings: [] }]
  }));
  try {
    await generateBusinessSites({ businesses: leads, placesClient, llmClient, outputDir, businessId: leads[0].place_id, revisionRequest: 'Make it calmer' });
    assert.equal(captured[0].revisionRequest, 'Make it calmer'); assert.deepEqual(captured[0].currentDraft, prior);
    captured.length = 0;
    const outsideDir = path.join(path.dirname(outputDir), 'lbp-revision-outside');
    await fs.mkdir(outsideDir, { recursive: true });
    const outsideBrand = { ...validBrand, hero: { ...validBrand.hero, headline: 'Escaped headline' } };
    await fs.writeFile(path.join(outsideDir, 'site-data.json'), JSON.stringify({ brand: outsideBrand }));
    await fs.writeFile(path.join(outputDir, 'manifest.json'), JSON.stringify({
      generated_at: null,
      output_dir: outputDir,
      sites: [{ place_id: leads[0].place_id, name: 'Unsafe', slug: 'unsafe', site_dir: '../lbp-revision-outside', site_index: '', status: 'generated', warnings: [] }]
    }));
    await generateBusinessSites({ businesses: leads, placesClient, llmClient, outputDir, businessId: leads[0].place_id, revisionRequest: 'Do not escape' });
    assert.equal(captured[0].currentDraft, undefined);
    await fs.rm(outsideDir, { recursive: true, force: true });
    captured.length = 0;
    await generateBusinessSites({ businesses: leads, placesClient, llmClient, outputDir: path.join(outputDir, 'ordinary'), businessId: leads[0].place_id });
    assert.equal(captured[0].revisionRequest, undefined); assert.equal(captured[0].currentDraft, undefined);
  } finally { await fs.rm(outputDir, { recursive: true, force: true }); }
});

test('booking embed config validates allowlisted script/API origins, key, and mode', () => {
  const valid = validateBookingEmbedConfig({
    scriptUrl: 'https://cdn.example.test/embed/v1/booking.js',
    apiOrigin: 'https://book.example.test',
    tenantKey: 'bk_pub_demo_123',
    mode: 'modal'
  }, 'https://cdn.example.test', 'https://book.example.test');
  assert.deepStrictEqual(valid, {
    scriptUrl: 'https://cdn.example.test/embed/v1/booking.js',
    apiOrigin: 'https://book.example.test',
    tenantKey: 'bk_pub_demo_123',
    mode: 'modal'
  });
  assert.equal(validateBookingEmbedConfig(undefined, 'https://book.example.test'), undefined);
  assert.equal(validateBookingEmbedConfig({ scriptUrl: 'https://evil.test/x.js', tenantKey: 'bk_pub_demo', mode: 'inline' }, 'https://book.example.test'), undefined);
  assert.equal(validateBookingEmbedConfig({ scriptUrl: 'https://book.example.test/x.js', apiOrigin: 'https://evil.test', tenantKey: 'bk_pub_demo', mode: 'inline' }, 'https://book.example.test', 'https://book.example.test'), undefined);
  assert.equal(validateBookingEmbedConfig({ scriptUrl: 'https://book.example.test/x.js', tenantKey: 'secret', mode: 'inline' }, 'https://book.example.test'), undefined);
  assert.equal(validateBookingEmbedConfig({ scriptUrl: 'https://book.example.test/x.js', tenantKey: 'bk_pub_demo', mode: 'popup' }, 'https://book.example.test'), undefined);
});

test('live modal booking render includes trigger, API origin, CSP, and no privileged secret', () => {
  const business = {
    name: 'Austin Nail Spa', category: 'nail salon', types: ['nail salon'],
    reviews: [], photoCandidates: [], photoPlan: [], weekday_hours: '',
    bookingEmbed: { scriptUrl: 'https://cdn.example.test/embed/v1/booking.js', apiOrigin: 'https://book.example.test', tenantKey: 'bk_pub_demo', mode: 'modal' }
  } as unknown as MergedBusiness;
  const brand = {
    page_html: '<!doctype html><html><head></head><body><section data-section="bookingPreview">old</section></body></html>',
    page_css: '.booking-preview-module{}', design_rationale: 'test', photoPlan: []
  } as unknown as BrandPlan;
  const html = renderBusinessSite({ business, brand, bookingEmbed: business.bookingEmbed });
  assert.match(html, /https:\/\/cdn\.example\.test\/embed\/v1\/booking\.js/);
  assert.match(html, /data-booking-trigger/);
  assert.match(html, /api-origin="https:\/\/book\.example\.test"/);
  assert.match(html, /script-src 'unsafe-inline' https:\/\/cdn\.example\.test/);
  assert.match(html, /connect-src 'self' https:\/\/cdn\.example\.test https:\/\/book\.example\.test/);
  assert.doesNotMatch(html, /BOOKING_HANDOFF_TOKEN|sk-[A-Za-z0-9_-]+|Bearer\s+/i);
});
