import fs from 'node:fs/promises';
import path from 'node:path';

async function scanSite(slug) {
  const siteDir = path.resolve('out/test-sites', slug);
  const indexPath = path.join(siteDir, 'index.html');
  const dataPath = path.join(siteDir, 'site-data.json');

  console.log(`\n==================================================`);
  console.log(`SCANNING SITE: ${slug}`);
  console.log(`==================================================`);

  // 1. Check file existence
  let html, data;
  try {
    html = await fs.readFile(indexPath, 'utf8');
    data = JSON.parse(await fs.readFile(dataPath, 'utf8'));
  } catch (err) {
    console.error(`  [FAIL] Failed to read files: ${err.message}`);
    return;
  }

  console.log(`  [OK] index.html loaded (${html.length} chars)`);
  console.log(`  [OK] site-data.json loaded`);

  // 2. Secret Exposure Check
  const keyMatch = /AIzaSy[A-Za-z0-9_-]{33}|sk-[A-Za-z0-9_-]{40}/i.exec(html) || /AIzaSy[A-Za-z0-9_-]{33}|sk-[A-Za-z0-9_-]{40}/i.exec(JSON.stringify(data));
  if (keyMatch) {
    console.log(`  [FAIL] Leak detected! Key pattern matched: ${keyMatch[0].slice(0, 8)}...`);
  } else {
    console.log(`  [PASS] No API keys detected in HTML or JSON.`);
  }

  // 3. Sanitization Check (Forbidden Tags)
  const forbiddenPatterns = [
    { name: '<script>', regex: /<script\b[^>]*>/i },
    { name: '<iframe>', regex: /<iframe\b[^>]*>/i },
    { name: '<embed>', regex: /<embed\b[^>]*>/i },
    { name: '<object>', regex: /<object\b[^>]*>/i },
    { name: '<form>', regex: /<form\b[^>]*>/i },
    { name: 'javascript: URI', regex: /href=["']\s*javascript:/i }
  ];

  let clean = true;
  for (const { name, regex } of forbiddenPatterns) {
    if (regex.test(html)) {
      console.log(`  [FAIL] Found forbidden element: ${name}`);
      clean = false;
    }
  }
  if (clean) {
    console.log(`  [PASS] All forbidden tags successfully stripped/absent.`);
  }

  // 4. Structural Integrity & Semantic Content
  const checks = [
    { name: 'Business Name', test: html.includes(data.business.name) },
    { name: 'Business Address', test: data.business.address ? html.includes(data.business.address.split(',')[0]) : true },
    { name: 'Style Archetype', test: Boolean(data.brand.voice) },
    { name: 'Color Palette', test: Boolean(data.brand.palette && data.brand.palette.primary) },
    { name: 'Reviews Section', test: html.toLowerCase().includes('review') || html.toLowerCase().includes('customer') },
    { name: 'Photo Gallery / Placements', test: data.brand.photoPlan && data.brand.photoPlan.length > 0 },
    { name: 'Booking CTA (Disabled)', test: html.includes(data.brand.booking?.disabledCta || 'Booking coming soon') || html.includes('Book') }
  ];

  for (const { name, test } of checks) {
    if (test) {
      console.log(`  [PASS] Content check: ${name}`);
    } else {
      console.log(`  [WARN] Content check failed/missing: ${name}`);
    }
  }

  // 5. Brand Summary
  console.log(`\n  --- BRAND DETAILS ---`);
  console.log(`  Voice: ${data.brand.voice}`);
  console.log(`  Palette: Primary: ${data.brand.palette?.primary}, Background: ${data.brand.palette?.background}, Text: ${data.brand.palette?.text}`);
  console.log(`  Services Offered: ${data.brand.services?.join(', ') || 'None'}`);
  console.log(`  Review Intro: "${data.brand.reviewsIntro}"`);
  console.log(`  Booking Title: "${data.brand.booking?.heading}"`);
  console.log(`  Design Rationale: "${data.brand.design_rationale}"`);
}

async function main() {
  const manifestPath = path.resolve('out/test-sites/manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  for (const site of manifest.sites) {
    await scanSite(site.slug);
  }
}

main().catch(err => console.error(err));
