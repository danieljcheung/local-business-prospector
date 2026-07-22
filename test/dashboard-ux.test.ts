import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = __dirname.includes('dist')
  ? path.resolve(__dirname, '..', '..')
  : path.resolve(__dirname, '..');

const appPath = path.join(projectRoot, 'web', 'src', 'App.tsx');

// Pre-grounding: check file existence and read content once
assert.ok(fs.existsSync(appPath), `App.tsx should exist at ${appPath}`);
const source = fs.readFileSync(appPath, 'utf8');

function readFunction(name: string): string {
  const start = source.indexOf(`function ${name}`);
  assert.notEqual(start, -1, `${name} should exist`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let index = bodyStart; index < source.length; index++) {
    if (source[index] === '{') depth++;
    if (source[index] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`Could not read ${name}`);
}

function evaluateFunction<T>(name: string): T {
  const javascript = readFunction(name)
    .replace(/:\s*unknown/g, '')
    .replace(/:\s*GeneratedSite\s*\|\s*null/g, '')
    .replace(/:\s*GeneratedSite/g, '')
    .replace(/\s+as\s+GeneratedSite\['[^']+'\]/g, '');
  return Function(`${javascript}; return ${name}`)() as T;
}

test('Global Keyboard Shortcut for Search (⌘ K / Ctrl K)', () => {
  // Assert there is a global event listener for 'keydown' that handles Ctrl/Cmd + K
  const hasKeyDownListener = source.includes("window.addEventListener('keydown', handleGlobalKeyDown)");
  assert.ok(hasKeyDownListener, "Should register window listener for handleGlobalKeyDown");

  const hasCtrlKCmdK = source.includes("e.metaKey || e.ctrlKey") && source.includes("e.key === 'k'");
  assert.ok(hasCtrlKCmdK, "Global keydown handler should check for metaKey/ctrlKey and key === 'k'");

  const focusesSearch = source.includes("topSearchInputRef.current?.focus()");
  assert.ok(focusesSearch, "Global keydown handler should focus top search input");

  const cleansUpListener = source.includes("window.removeEventListener('keydown', handleGlobalKeyDown)");
  assert.ok(cleansUpListener, "Should remove global keydown listener on cleanup");
});

test('Search-Success Dashboard Transition & Focus', () => {
  // Assert tab changes to 'dashboard' and triggers focus transition on successful search
  const setsTabDashboard = source.includes("setActiveTab('dashboard')") && source.includes("setShouldFocusResults(true)");
  assert.ok(setsTabDashboard, "Should change active tab to 'dashboard' and set shouldFocusResults to true upon search success");

  const hasFocusEffect = source.includes("shouldFocusResults") && source.includes("resultsHeadingRef.current.focus()");
  assert.ok(hasFocusEffect, "useEffect should focus resultsHeadingRef.current when shouldFocusResults is true");

  const hasResultsHeading = source.includes("ref={resultsHeadingRef}") && source.includes("tabIndex={-1}");
  assert.ok(hasResultsHeading, "Results heading element in JSX should have ref={resultsHeadingRef} and tabIndex={-1} for accessibility");
});

test('Accessible Dialog/Modal Attributes & Focus Trap & Escape Dismissal', () => {
  // Dialog/modal standard attributes
  const hasModalRole = source.includes('role="dialog"');
  const hasModalAria = source.includes('aria-modal="true"');
  const hasModalLabelledBy = source.includes('aria-labelledby="modal-title"');
  assert.ok(hasModalRole, "Modal should have role='dialog'");
  assert.ok(hasModalAria, "Modal should have aria-modal='true'");
  assert.ok(hasModalLabelledBy, "Modal should have aria-labelledby='modal-title'");

  // Close button
  const hasCloseButton = source.includes("onClick={() => setViewingSiteDataId(null)}");
  assert.ok(hasCloseButton, "Modal should have a close button or action that sets viewingSiteDataId to null");

  // Modal Keydown handling (Escape dismiss & Tab focus trap)
  const registersModalListener = source.includes("window.addEventListener('keydown', handleModalKeyDown)");
  const removesModalListener = source.includes("window.removeEventListener('keydown', handleModalKeyDown)");
  assert.ok(registersModalListener, "Modal useEffect should register handleModalKeyDown listener");
  assert.ok(removesModalListener, "Modal useEffect should clean up handleModalKeyDown listener");

  const handlesEscape = source.includes("e.key === 'Escape'") && source.includes("setViewingSiteDataId(null)");
  assert.ok(handlesEscape, "handleModalKeyDown should close the modal when Escape is pressed");

  const trapsTab = source.includes("e.key === 'Tab'") && source.includes("modalRef.current");
  assert.ok(trapsTab, "handleModalKeyDown should check for Tab key and trap focus using modalRef");

  const restoresFocus = source.includes("modalTriggerRef.current.focus()") && source.includes("modalTriggerRef.current = null");
  assert.ok(restoresFocus, "Modal cleanup should restore focus to modalTriggerRef.current");
});

test('Named Advanced Filters & Progressive Disclosures', () => {
  // Disclosure button
  const disclosureButton = source.includes("aria-expanded={showAdvancedFilters}") && source.includes('aria-controls="advanced-filters-panel"');
  assert.ok(disclosureButton, "Advanced filters button should set aria-expanded and aria-controls");

  // Disclosure panel ID
  const disclosurePanel = source.includes('id="advanced-filters-panel"');
  assert.ok(disclosurePanel, "Advanced filters panel should have id='advanced-filters-panel'");

  // Minimum 9 named advanced filters with correct IDs
  const filterIds = [
    'filter-min-rating',
    'filter-min-reviews',
    'filter-open-status',
    'filter-phone',
    'filter-gen-status',
    'filter-website-type',
    'filter-booking-app',
    'filter-call-status',
    'filter-reservable'
  ];

  for (const filterId of filterIds) {
    assert.ok(source.includes(filterId), `Should contain advanced filter element with id='${filterId}'`);
  }
});

test('First-Run CTA & Progressive-Filter Affordance', () => {
  // Onboarding CTA
  const checkWelcomeScreen = source.includes("businesses.length === 0");
  assert.ok(checkWelcomeScreen, "Should check businesses.length === 0 for rendering empty state");

  const welcomeHeader = source.includes("Welcome to the Business Prospector");
  assert.ok(welcomeHeader, "Empty state should render 'Welcome to the Business Prospector' welcome header");

  const startCTA = source.includes("Get Started: Find Leads") && source.includes("setActiveTab('find_leads')");
  assert.ok(startCTA, "Empty state should render a 'Get Started: Find Leads' CTA button that sets active tab to 'find_leads'");

  // Progressive filter visibility
  const conditionalFilters = source.includes("showAdvancedFilters") && source.includes("activeAdvancedFiltersCount");
  assert.ok(conditionalFilters, "Advanced filters should be progressively disclosed using showAdvancedFilters and activeAdvancedFiltersCount");
});

test('Active-site improvement request is accessible and posts the revision payload', () => {
  assert.ok(
    source.includes('htmlFor={`improvement-request-${activeProspect.place_id}`}') &&
      source.includes('id={`improvement-request-${activeProspect.place_id}`}'),
    'Improvement request textarea should have a visible associated label'
  );
  assert.ok(source.includes('Specific improvement request'), 'Improvement request should use a clear visible label');
  assert.ok(source.includes('maxLength={4000}'), 'Improvement request should enforce the server limit');
  assert.match(
    source,
    /body:\s*JSON\.stringify\(\{\s*searchId,\s*placeId,\s*force:\s*true,\s*improvementPrompt\s*\}\)/s,
    'Improve Site should post the exact revision payload'
  );
  assert.ok(source.includes('Improve Site'), 'Active-site controls should expose an Improve Site action');
});

test('Improvement state is independent and prompt clears only after success', () => {
  assert.ok(source.includes('improvingState') && source.includes('improvementErrors'), 'Improvement should have independent loading and error state');
  assert.match(
    source,
    /if\s*\(improved\)\s*\{\s*setImprovementPrompts/s,
    'Improvement prompt should clear only after successful regeneration'
  );
  assert.match(source, /\{improvementError\s*&&\s*\(\s*<div role="alert"/s, 'Improvement errors should render contextually');
  assert.ok(source.includes("isImproving ? 'Improving...' : 'Improve Site'"), 'Improve action should communicate its loading state');
});

test('Publish Demo posts independently and displays only a safe shareable URL', () => {
  assert.ok(
    source.includes('fetch(`/api/sites/${site.slug}/publish`'),
    'Publish Demo should use the site-specific publish endpoint'
  );
  assert.match(
    source,
    /body:\s*JSON\.stringify\(\{\s*placeId:\s*business\.place_id\s*\}\)/s,
    'Publish Demo should post only the placeId'
  );
  assert.ok(source.includes('publishingState') && source.includes('publishErrors'), 'Publishing should have independent loading and error state');
  assert.ok(source.includes("url.protocol !== 'https:' && url.protocol !== 'http:'"), 'Published links should reject unsafe URL schemes');
  assert.match(
    source,
    /\{publishedUrl\s*&&\s*\([\s\S]*href=\{publishedUrl\}[\s\S]*target="_blank"[\s\S]*rel="noopener noreferrer"/,
    'Published URL should be rendered as a safe external link'
  );
  assert.match(source, /\{publishError\s*&&\s*\(\s*<div role="alert"/s, 'Publish errors should render contextually');
  assert.ok(source.includes('Published demo URL'), 'Successful publishing should label the shareable URL');
});

test('Keep Site and Publish Demo are distinct actions with concurrent-state guards', () => {
  assert.ok(source.includes('Keep Site') && source.includes('Publish Demo'), 'Keep and publish actions should both remain available');
  assert.ok(source.includes('Cloudflare R2 Persistence'), 'Keep Site should remain described as private R2 persistence');
  assert.ok(source.includes('Public Demo Publishing'), 'Publish Demo should be described as a separate public action');
  assert.ok(
    source.includes('disabled={isGenerating || isImproving || isPublishing || isKeeping || !searchId || !improvementPrompt.trim()') &&
      source.includes('disabled={isGenerating || isImproving || isPublishing || isKeeping}'),
    'Improve and Publish actions should be disabled for invalid or conflicting states'
  );
});

test('Improving a published site makes the returned unpublished draft current', () => {
  type Site = {
    slug: string;
    site_dir: string;
    place_id: string;
    publish_status?: string;
    latest_published_deployment?: { id: string; url: string };
    published_deployments?: Array<{ id: string; url: string }>;
  };
  const mergeGeneratedSite = evaluateFunction<(value: unknown, fallback: Site) => Site | null>('mergeGeneratedSite');
  const oldDeployment = { id: 'old-deployment', url: 'https://old-demo.example.com/' };
  const publishedSite: Site = {
    slug: 'sample-business',
    site_dir: '/sites/sample-business',
    place_id: 'place-1',
    publish_status: 'published',
    latest_published_deployment: oldDeployment,
    published_deployments: [oldDeployment]
  };

  const improvedDraft = mergeGeneratedSite({
    slug: 'sample-business',
    site_dir: '/sites/sample-business',
    place_id: 'place-1',
    publish_status: 'unpublished',
    published_deployments: [oldDeployment]
  }, publishedSite);

  assert.equal(improvedDraft?.publish_status, 'unpublished', 'The server publication status should replace the fallback status');
  assert.equal(improvedDraft?.latest_published_deployment, undefined, 'A missing current deployment should clear the fallback deployment');
  assert.deepEqual(improvedDraft?.published_deployments, [oldDeployment], 'Server-returned publication history may remain');
  const draftWithoutPublicationFields = mergeGeneratedSite({
    slug: 'sample-business',
    site_dir: '/sites/sample-business',
    place_id: 'place-1'
  }, publishedSite);
  assert.equal(draftWithoutPublicationFields?.publish_status, undefined, 'An omitted server status should clear the fallback status');
  assert.equal(draftWithoutPublicationFields?.latest_published_deployment, undefined, 'An omitted deployment should clear the fallback deployment');
  assert.equal(draftWithoutPublicationFields?.published_deployments, undefined, 'History should remain only when the server returns it');
  assert.match(
    source,
    /site\?\.publish_status === 'published'\s*\?\s*\(\s*publishedUrls\[activeProspect\.place_id\]\s*\|\|\s*safePublishedUrl\(site\.latest_published_deployment\)\s*\)\s*:\s*null/,
    'An unpublished current draft should hide any cached URL from the older published revision'
  );
});
