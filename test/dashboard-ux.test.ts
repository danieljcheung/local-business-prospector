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
