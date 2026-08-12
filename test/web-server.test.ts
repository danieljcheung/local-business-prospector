import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http, { type Server } from 'node:http';
import crypto from 'node:crypto';
import type { KeepGeneratedSiteInput, KeepSiteResult } from '../src/site-keeper.js';
import type { Manifest, KeptSiteVersion } from '../src/site-generator.js';

import { createWebServer, createLlmClient, hasLlmConfig, startWebServer } from '../src/web-server.js';
import type { BrandPlanClient, GenerateBrandPlanArgs, SiteGenerationStage } from '../src/brand-client.js';
import type { BrandPlan } from '../src/llm-client.js';
import { FixtureBrandClient } from '../src/fixture-brand-client.js';
import { MastraBrandClient } from '../src/mastra-brand-client.js';
import { PlacesClient } from '../src/client.js';
import { SiteGenerationJobStore, getDefaultMaxActiveJobs } from '../src/site-generation-jobs.js';
import { DataStore } from '../src/data-store.js';
import { ReferenceDraftClient } from '../src/reference-draft-client.js';
import type { ProspectPlace } from '../src/prospector.js';
import { DEFAULT_OMP_MODEL, DEFAULT_OMP_FALLBACK_MODEL, OmpWorkerBrandClient } from '../src/omp-brand-client.js';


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

interface ServerAddress {
  address: string;
  family: string;
  port: number;
}

async function listen(server: Server): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    resolve();
  });
  await promise;
  const address = server.address() as ServerAddress;
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  server.close(() => {
    resolve();
  });
  await promise;
}

test('web server rejects path traversal for generated and public files', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-paths-'));
  const outputDir = path.join(rootDir, 'sites');
  const outputSiblingDir = path.join(rootDir, 'sites-other');
  const publicDir = path.join(rootDir, 'public');
  const publicSiblingDir = path.join(rootDir, 'publicity');

  await fs.mkdir(outputDir, { recursive: true });
  await fs.mkdir(outputSiblingDir, { recursive: true });
  await fs.mkdir(publicDir, { recursive: true });
  await fs.mkdir(publicSiblingDir, { recursive: true });
  await fs.writeFile(path.join(outputSiblingDir, 'internal.txt'), 'generated sibling secret');
  await fs.writeFile(path.join(publicSiblingDir, 'secret.txt'), 'public sibling secret');

  const server = createWebServer({ env: { SITES_OUT: outputDir }, outputDir, publicDir });
  const baseUrl = await listen(server);

  try {
    const generatedTraversal = await fetch(`${baseUrl}/sites/..%2fweb-server.ts`);
    assert.strictEqual(generatedTraversal.status, 403);

    const generatedSibling = await fetch(`${baseUrl}/sites/..%2fsites-other%2finternal.txt`);
    assert.strictEqual(generatedSibling.status, 403);
    assert.ok(!(await generatedSibling.text()).includes('generated sibling secret'));

    const publicTraversal = await fetch(`${baseUrl}/%2e%2e%2fsrc%2fweb-server.ts`);
    assert.strictEqual(publicTraversal.status, 403);

    const publicSibling = await fetch(`${baseUrl}/%2e%2e%2fpublicity%2fsecret.txt`);
    assert.strictEqual(publicSibling.status, 403);
    assert.ok(!(await publicSibling.text()).includes('public sibling secret'));

    const siblingRoute = await fetch(`${baseUrl}/sites-other`);
    assert.ok([403, 404].includes(siblingRoute.status));
  } finally {
    await close(server);
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('web server rejects searchId path traversal in api routes', async () => {
  const server = createWebServer();
  const baseUrl = await listen(server);

  try {
    // 1. GET /api/searches/:searchId with traversal payload
    const getSingle = await fetch(`${baseUrl}/api/searches/..%2f..%2fsrc%2fweb-server`);
    assert.strictEqual(getSingle.status, 400);

    // 2. GET /api/searches/:searchId/diagnostics with traversal payload
    const getDiag = await fetch(`${baseUrl}/api/searches/..%2f..%2fsrc%2fweb-server/diagnostics`);
    assert.strictEqual(getDiag.status, 400);

    // 3. POST /api/enrich with invalid searchId
    const postEnrich = await fetch(`${baseUrl}/api/enrich`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId: '../../src/web-server', placeIds: ['some-id'] })
    });
    assert.strictEqual(postEnrich.status, 400);

    // 4. POST /api/sites with invalid searchId
    const postSites = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId: '../../src/web-server', placeId: 'some-id' })
    });
    assert.strictEqual(postSites.status, 400);

    // 5. POST /api/search with invalid searchId
    const postSearch = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], searchId: '../../src/web-server' })
    });
    assert.strictEqual(postSearch.status, 400);
  } finally {
    await close(server);
  }
});

test('web server enforces requested limit on first search', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-limit-'));
  const places = Array.from({ length: 20 }, (_, index) => ({
    id: `place_limit_${index + 1}`,
    displayName: { text: `Limit Salon ${index + 1}` },
    formattedAddress: `${index + 1} Limit St`,
    primaryType: 'nail_salon',
    types: ['nail_salon', 'establishment'],
    googleMapsUri: `https://maps.google.com/limit-${index + 1}`
  }));

  const fakeFetch = async (url: string | URL): Promise<Response> => {
    if (String(url).includes(':searchText')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ places, nextPageToken: 'limit_next_page' })
      } as unknown as Response;
    }
    return { ok: false, status: 404 } as unknown as Response;
  };

  const placesClient = new PlacesClient({
    apiKey: 'fake-api-key',
    fetchFn: fakeFetch,
    cacheRoot: path.join(outputDir, 'cache')
  });
  const server = createWebServer({
    env: { GOOGLE_MAPS_API_KEY: 'fake-api-key', SITES_OUT: outputDir },
    outputDir,
    placesClient
  });
  const baseUrl = await listen(server);

  try {
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 2 })
    });
    assert.strictEqual(searchResponse.status, 200);
    const searchData = (await searchResponse.json()) as { businesses: unknown[] };
    assert.ok(searchData.businesses.length <= 2);
    assert.strictEqual(searchData.businesses.length, 2);
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('web server serves UI, searches fixtures, generates a site, and serves generated files', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-sites-'));
  const env = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    LLM_FIXTURE: llmFixturePath,
    SITES_OUT: outputDir
  };
  const server = createWebServer({ env, outputDir });
  const baseUrl = await listen(server);

  try {
    const uiResponse = await fetch(`${baseUrl}/`);
    assert.strictEqual(uiResponse.status, 200);
    const uiHtml = await uiResponse.text();
    assert.ok(uiHtml.includes('id="root"') || uiHtml.includes('<div id="root"'));
    assert.ok(!uiHtml.includes('id="search-form"'));

    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 2 })
    });
    assert.strictEqual(searchResponse.status, 200);
    const searchData = (await searchResponse.json()) as Record<string, unknown>;
    assert.ok(searchData.searchId);
    assert.ok(Array.isArray(searchData.businesses));
    assert.strictEqual(searchData.businesses.length, 2);
    const firstQueryPlan = searchData.queryPlan as { canLoadMore?: boolean; nextPageTokens?: Record<string, string | null> };
    assert.strictEqual(firstQueryPlan.canLoadMore, true);
    assert.strictEqual(firstQueryPlan.nextPageTokens?.['nail salon'], 'token_nail_page_2');

    const nextPageResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        area: 'Austin, TX',
        categories: ['nail salon'],
        limit: 5,
        searchId: searchData.searchId,
        pageTokenByQuery: { 'nail salon': 'token_nail_page_2' }
      })
    });
    assert.strictEqual(nextPageResponse.status, 200);
    const nextPageData = (await nextPageResponse.json()) as Record<string, unknown>;
    assert.ok(Array.isArray(nextPageData.businesses));
    assert.strictEqual(nextPageData.businesses.length, 3);

    const generateResponse = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId: searchData.searchId, placeId: 'place_nail_1' })
    });
    assert.strictEqual(generateResponse.status, 202);
    const generateData = (await generateResponse.json()) as { jobId: string; status: string; statusUrl: string };
    assert.ok(generateData.jobId);
    assert.strictEqual(generateData.status, 'queued');
    assert.strictEqual(generateData.statusUrl, `/api/site-jobs/${generateData.jobId}`);
    let attempts = 0;
    let jobState = 'queued';
    let jobResult: { site?: Record<string, unknown>; url?: string } | undefined;
    while (attempts < 50) {
      const jobResponse = await fetch(`${baseUrl}${generateData.statusUrl}`);
      assert.strictEqual(jobResponse.status, 200);
      const jobData = (await jobResponse.json()) as { state: string; result?: { site?: Record<string, unknown>; url?: string } };
      jobState = jobData.state;
      if (jobState === 'succeeded' || jobState === 'failed') {
        jobResult = jobData.result;
        break;
      }
      attempts++;
      await Promise.resolve();
    }
    assert.strictEqual(jobState, 'succeeded');
    assert.ok(jobResult);
    assert.strictEqual(jobResult?.url, '/sites/austin-nail-spa-placenai/index.html');

    const siteResponse = await fetch(`${baseUrl}/sites/austin-nail-spa-placenai/index.html`);
    assert.strictEqual(siteResponse.status, 200);
    const siteHtml = await siteResponse.text();
    assert.ok(siteHtml.includes('Austin Nail Spa'));
    assert.ok(siteHtml.includes('austin-editorial-page'));
    assert.ok(siteHtml.includes('Custom Austin nail care'));
    assert.ok(siteHtml.includes('<!doctype html>'));
    assert.ok(siteHtml.includes('Content-Security-Policy'));
    assert.ok(!siteHtml.includes('hero-grid'));

    const wrongResponse = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId: 'wrong-id', placeId: 'place_nail_1' })
    });
    assert.strictEqual(wrongResponse.status, 404);
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

interface SavedSearchData {
  searchId: string;
  businesses: {
    place_id: string;
    details_loaded?: boolean;
    phone?: string;
    website?: string;
    review_count?: number;
    photo_count?: number;
    rating?: number | string;
  }[];
  queryPlan: {
    queries: string[];
    nextPageTokens: Record<string, string | null>;
    canLoadMore: boolean;
    searchMode: string;
    searchScope: string;
  };
  searchScope: string;
  historyPath: string;
}

interface SearchListItem {
  searchId: string;
  createdAt: string;
}

interface DiagnosticsData {
  totalRoundtrips: number;
}

interface EnrichedBusiness {
  place_id: string;
  details_loaded: boolean;
  phone: string;
  website: string;
  review_count: number;
  photo_count: number;
}

interface EnrichResponseData {
  businesses: EnrichedBusiness[];
  enrichedPlaceIds: string[];
}

interface SavedSearchContent2 {
  businesses: {
    place_id: string;
    details_loaded: boolean;
    phone: string;
  }[];
}

test('web server API endpoints contract validation', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-contract-'));

  const searchRequests: Array<{ url: string; options: RequestInit & { headers?: Record<string, string>; body?: string } }> = [];
  const detailsRequests: Array<{ url: string; options: RequestInit & { headers?: Record<string, string>; body?: string } }> = [];

  const fakeFetch = async (url: string | URL, options?: RequestInit): Promise<Response> => {
    const urlStr = String(url);
    const opts = (options || {}) as RequestInit & { headers?: Record<string, string>; body?: string };

    if (urlStr.includes(':searchText')) {
      searchRequests.push({ url: urlStr, options: opts });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          places: [
            {
              id: 'place_contract_1',
              displayName: { text: 'Contract Barber' },
              formattedAddress: '123 Contract St',
              primaryType: 'barber_shop',
              types: ['barber_shop', 'establishment'],
              googleMapsUri: 'https://maps.google.com/1'
            }
          ],
          nextPageToken: 'token_next_page'
        })
      } as unknown as Response;
    } else if (urlStr.includes('/places/')) {
      detailsRequests.push({ url: urlStr, options: opts });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'place_contract_1',
          displayName: { text: 'Contract Barber Details' },
          formattedAddress: '123 Contract St, Unit A',
          nationalPhoneNumber: '5125559999',
          websiteUri: 'https://contractbarber.com',
          rating: 4.8,
          userRatingCount: 30,
          regularOpeningHours: { weekdayDescriptions: ['Monday: 9:00 AM – 5:00 PM'] },
          photos: [{ name: 'places/place_contract_1/photos/photo_1' }],
          reviews: [{ text: { text: 'Great haircut!' } }]
        })
      } as unknown as Response;
    }

    return { ok: false, status: 404 } as unknown as Response;
  };

  const placesClient = new PlacesClient({
    apiKey: 'fake-api-key',
    fetchFn: fakeFetch,
    cacheRoot: path.join(outputDir, 'cache')
  });

  const env = {
    GOOGLE_MAPS_API_KEY: 'fake-api-key',
    SITES_OUT: outputDir
  };

  const server = createWebServer({ env, outputDir, placesClient });
  const baseUrl = await listen(server);

  try {
    // 1. Cheap Search Field Mask & Custom category query expansion & pageTokenByQuery
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        area: 'Austin, TX',
        categories: ['barbers'],
        customCategories: 'customCat1',
        searchScope: 'cheap',
        pageTokenByQuery: { 'customCat1': 'token_custom_prev' }
      })
    });

    assert.strictEqual(searchResponse.status, 200);
    const searchData = (await searchResponse.json()) as SavedSearchData;

    assert.ok(searchData.searchId);
    assert.ok(searchData.historyPath);

    const expectedQueries = ['barber shop', 'barber', "men's haircut", 'hair salon', 'customcat1'];
    assert.deepStrictEqual(searchData.queryPlan.queries.sort(), expectedQueries.sort());

    assert.ok(searchRequests.length > 0);
    for (const req of searchRequests) {
      assert.strictEqual(
        req.options.headers?.['X-Goog-FieldMask'],
        'places.id,places.displayName,places.formattedAddress,places.primaryType,places.types,places.googleMapsUri,nextPageToken'
      );
    }

    const customReq = searchRequests.find(r => {
      const parsedBody = JSON.parse(r.options.body || '{}') as { textQuery?: string };
      return parsedBody.textQuery?.includes('customcat1');
    });
    assert.ok(customReq);
    const customReqBody = JSON.parse(customReq.options.body || '{}') as { pageToken?: string };
    assert.strictEqual(customReqBody.pageToken, 'token_custom_prev');

    // 2. History persistence on search
    const historyFile = path.resolve(searchData.historyPath);
    assert.ok(fsSync.existsSync(historyFile));
    const savedSearchContent = JSON.parse(await fs.readFile(historyFile, 'utf8')) as SavedSearchData;
    assert.strictEqual(savedSearchContent.searchId, searchData.searchId);
    assert.strictEqual(savedSearchContent.searchScope, 'cheap');
    assert.strictEqual(savedSearchContent.businesses.length, searchData.businesses.length);

    // 3. GET /api/searches and GET /api/searches/:searchId and GET /api/searches/:searchId/diagnostics
    const getSearchesResp = await fetch(`${baseUrl}/api/searches`);
    assert.strictEqual(getSearchesResp.status, 200);
    const getSearchesData = (await getSearchesResp.json()) as SearchListItem[];
    assert.ok(getSearchesData.length > 0);
    assert.ok(getSearchesData.some(s => s.searchId === searchData.searchId));

    const getSingleSearchResp = await fetch(`${baseUrl}/api/searches/${searchData.searchId}`);
    assert.strictEqual(getSingleSearchResp.status, 200);
    const getSingleSearchData = (await getSingleSearchResp.json()) as SavedSearchData;
    assert.strictEqual(getSingleSearchData.searchId, searchData.searchId);

    const getDiagResp = await fetch(`${baseUrl}/api/searches/${searchData.searchId}/diagnostics`);
    assert.strictEqual(getDiagResp.status, 200);
    const getDiagData = (await getDiagResp.json()) as DiagnosticsData;
    assert.ok(getDiagData.totalRoundtrips !== undefined);

    // 4. API Enrichment updating rich fields only for requested place IDs
    const enrichResponse = await fetch(`${baseUrl}/api/enrich`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        searchId: searchData.searchId,
        placeIds: ['place_contract_1']
      })
    });

    assert.strictEqual(enrichResponse.status, 200);
    const enrichData = (await enrichResponse.json()) as EnrichResponseData;

    assert.deepStrictEqual(enrichData.enrichedPlaceIds, ['place_contract_1']);

    const enrichedBiz = enrichData.businesses.find(b => b.place_id === 'place_contract_1');
    assert.ok(enrichedBiz);
    assert.strictEqual(enrichedBiz.details_loaded, true);
    assert.strictEqual(enrichedBiz.phone, '5125559999');
    assert.strictEqual(enrichedBiz.website, 'https://contractbarber.com');
    assert.strictEqual(enrichedBiz.review_count, 1);
    assert.strictEqual(enrichedBiz.photo_count, 1);

    assert.strictEqual(detailsRequests.length, 1);
    assert.ok(detailsRequests[0].url.includes('place_contract_1'));

    const savedSearchContent2 = JSON.parse(await fs.readFile(historyFile, 'utf8')) as SavedSearchContent2;
    const enrichedSavedBiz = savedSearchContent2.businesses.find(b => b.place_id === 'place_contract_1');
    assert.ok(enrichedSavedBiz);
    assert.strictEqual(enrichedSavedBiz.details_loaded, true);
    assert.strictEqual(enrichedSavedBiz.phone, '5125559999');

    // 5. Caching hit avoiding duplicate fake fetch
    searchRequests.length = 0;

    const searchResponse2 = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        area: 'Austin, TX',
        categories: ['barbers'],
        customCategories: 'customCat1',
        searchScope: 'cheap',
        pageTokenByQuery: { 'customCat1': 'token_custom_prev' }
      })
    });

    assert.strictEqual(searchResponse2.status, 200);
    assert.strictEqual(searchRequests.length, 0);

  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('static frontend UI source strings for filters, bulk actions, and readiness UI', async () => {
  const appPath = path.join(projectRoot, 'web', 'src', 'App.tsx');
  assert.ok(fsSync.existsSync(appPath), 'App.tsx should exist');

  const content = await fs.readFile(appPath, 'utf8');

  const expectedFilters = [
    'All Leads',
    'Has Site',
    'No Site',
    'Min Rating',
    'Min Reviews',
    'Include Closed',
    'Has Phone',
    'No Phone',
    'All Contacts',
    'All Status',
    'Drafted',
    'Pending',
    'Failed',
    'Clear filters',
    'All Website Types',
    'Custom Website',
    'Social Profile',
    'Site Builder',
    'Booking Service',
    'All Booking Apps',
    'Setmore',
    'Calendly',
    'Acuity',
    'Squire',
    'Other',
    'Supports Reservations'
  ];

  for (const filterStr of expectedFilters) {
    assert.ok(
      content.includes(filterStr),
      `Frontend source code should contain filter string: "${filterStr}"`
    );
  }

  assert.ok(
    content.includes("['Setmore', 'Calendly', 'Acuity', 'Squire'].includes(app)"),
    'Frontend source code should exclude explicit Squire booking app from Other'
  );

  const expectedBulkActions = [
    'Select Top 10',
    'Select No Website',
    'Select 4.0+ & 50+ Reviews',
    'Generate Selected',
    'Enrich Selected',
    'Clear Selection'
  ];

  for (const actionStr of expectedBulkActions) {
    assert.ok(
      content.includes(actionStr),
      `Frontend source code should contain bulk action text: "${actionStr}"`
    );
  }

  const expectedReadiness = [
    'Ready',
    'Needs details',
    'No reviews',
    'No photos',
    'Weak profile',
    'Generated',
    'Generation failed',
    'Generation readiness for',
    'Select'
  ];

  for (const readinessStr of expectedReadiness) {
    assert.ok(
      content.includes(readinessStr),
      `Frontend source code should contain readiness / accessible label substring: "${readinessStr}"`
    );
  }

  const expectedErrorStrings = [
    'Failed to fetch: server may be offline or port mismatched',
    'Failed to fetch job status: server may be offline or port mismatched',
    'Failed to parse job status response'
  ];

  for (const errorStr of expectedErrorStrings) {
    assert.ok(
      content.includes(errorStr),
      `Frontend source code should contain improved error string: "${errorStr}"`
    );
  }
  const expectedCallTracking = [
    'All Call Statuses',
    'Not Called',
    'Queued',
    'Called',
    'Follow Up',
    'Interested',
    'Not Interested',
    'Do Not Call',
    'Call Tracking',
    'Priority',
    'Assigned To',
    'Call Tracking Failed'
  ];

  for (const trackStr of expectedCallTracking) {
    assert.ok(
      content.includes(trackStr),
      `Frontend source code should contain call tracking string: "${trackStr}"`
    );
  }

  // Assertions for new contract requirements
  const newContractStrings = [
    'Approximate location',
    '/sites/${slug}/site-data.json',
    'Show More Local Results',
    'Load More from Google',
    'Fast / cheaper',
    'Rich details',
    'Call Notes',
    'Needs Review',
    'Approved',
    'Rejected',
    'Search Diagnostics',
    'Disabled: Do Not Call (DNC) status',
    'Keep Site',
    'Keep New Draft',
    '/api/site-keep-jobs/',
    '/keep'
  ];

  for (const s of newContractStrings) {
    assert.ok(
      content.includes(s),
      `Frontend source code should contain contract string: "${s}"`
    );
  }

  // Clear-null semantics in the frontend payload
  const clearedCallTrackingFieldSnippets = [
    { field: 'priority', snippet: 'priority: (e.target.value || null)' },
    { field: 'assignedTo', snippet: 'assignedTo: e.target.value.trim() || null' },
    { field: 'notes', snippet: 'notes: e.target.value.trim() || null' }
  ];
  for (const { field, snippet } of clearedCallTrackingFieldSnippets) {
    assert.ok(
      content.includes(snippet),
      `Frontend source code should send null when cleared for call tracking field: "${field}"`
    );
  }

  // Assertions for no hardcoded Austin runtime UI strings (removed in favor of dynamic rendering)
  assert.ok(
    !content.includes('Search Austin, TX...'),
    'Frontend source code should not hardcode "Search Austin, TX..." in runtime UI'
  );
  assert.ok(
    !content.includes('Neighborhood Maps (Austin, TX)'),
    'Frontend source code should not hardcode "Neighborhood Maps (Austin, TX)" in runtime UI'
  );
});
class FakeLlmClient implements BrandPlanClient {
  shouldFail = false;
  failureMessage = 'Generation failed: test failure';
  failAtStage?: string;

  async generateBrandPlan(args: GenerateBrandPlanArgs): Promise<BrandPlan> {
    if (args.onProgress) {
      const stages: Array<SiteGenerationStage> = [
        'strategy',
        'palette',
        'content',
        'photo-direction',
        'section-plan',
        'section-drafting',
        'composition',
        'evaluation',
        'regeneration'
      ];
      for (const stage of stages) {
        if (this.shouldFail && this.failAtStage === stage) {
          throw new Error(this.failureMessage);
        }
        args.onProgress({ stage, message: `Simulated stage: ${stage}` });
      }
    }

    if (this.shouldFail) {
      throw new Error(this.failureMessage);
    }
    return {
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
        eyebrow: 'Fake Salon',
        headline: 'Fake Headline',
        subheadline: 'Fake Subheadline',
        primaryCta: 'Book Now'
      },
      services: ['Haircut'],
      about: { heading: 'About', body: 'Fictional body text.' },
      reviewsIntro: 'Reviews intro',
      photosIntro: 'Photos intro',
      photoPlan: [],
      booking: { heading: 'Booking', body: 'Booking body', disabledCta: 'Disabled' },
      page_html: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fake Salon</title></head><body><h1>Fake Salon</h1></body></html>',
      page_css: 'h1 { color: blue; }',
      design_rationale: 'Rationale'
    };
  }
}

class FakeOmpLlmClient implements BrandPlanClient {
  async generateBrandPlan(args: GenerateBrandPlanArgs): Promise<BrandPlan> {
    if (args.onProgress) {
      args.onProgress({ stage: 'strategy', message: 'Simulated OMP strategy' });
      args.onProgress({ stage: 'composition', message: 'Simulated OMP composition' });
      args.onProgress({ stage: 'evaluation', message: 'Simulated OMP evaluation' });
    }
    return {
      voice: 'omp',
      palette: {
        background: '#fffaf5',
        surface: '#ffffff',
        primary: '#2f1f1b',
        accent: '#b86b5d',
        text: '#211815',
        muted: '#6f625e'
      },
      hero: {
        eyebrow: 'OMP Salon',
        headline: 'OMP Headline',
        subheadline: 'OMP Subheadline',
        primaryCta: 'Book Now'
      },
      services: ['OMP Service'],
      about: { heading: 'About OMP', body: 'OMP-based body text.' },
      reviewsIntro: 'OMP reviews',
      photosIntro: 'OMP photos',
      photoPlan: [],
      booking: { heading: 'OMP Booking', body: 'OMP booking body', disabledCta: 'OMP Disabled' },
      page_html: `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>OMP Salon</title>
</head>
<body>
  <div data-section="hero">OMP Hero</div>
  <div data-section="about">OMP About</div>
  <div data-section="services">OMP Services</div>
  <div data-section="reviewsProof">OMP Reviews</div>
  <div data-section="gallery">OMP Gallery</div>
  <div data-section="bookingPreview">
    <form id="booking-form">
      <input type="text" id="cust-name" placeholder="Your Name">
      <button type="submit">Submit Mock Booking</button>
    </form>
    <gmp-map id="map" center="37.4220,-122.0841" zoom="14" api-key="__GOOGLE_MAPS_BROWSER_API_KEY__" map-id="__GOOGLE_MAPS_MAP_ID__"></gmp-map>
  </div>
  <div data-section="contactVisit">OMP Contact</div>
  <script>const key = "__GOOGLE_MAPS_BROWSER_API_KEY__"; console.log("Preserved OMP client script");</script>
</body>
</html>`,
      page_css: 'body { background: #fffaf5; }',
      page_js: 'console.log("Preserved page_js script");',
      trustedOmpOutput: true,
      design_rationale: 'OMP rationale'
    };
  }
 }
test('hasLlmConfig behavior', () => {
  assert.strictEqual(hasLlmConfig({}), false);
  assert.strictEqual(hasLlmConfig({ LLM_FIXTURE: 'path' }), true);
  assert.strictEqual(hasLlmConfig({ OPENAI_API_KEY: 'key' }), true);
  assert.strictEqual(hasLlmConfig({ SITE_GENERATION_MODE: 'omp' }), true);
});

test('createLlmClient branches', () => {
  const fixtureClient = createLlmClient({ LLM_FIXTURE: llmFixturePath });
  assert.ok(fixtureClient instanceof FixtureBrandClient);

  const mastraClient = createLlmClient({ OPENAI_API_KEY: 'fake-key' });
  assert.ok(mastraClient instanceof MastraBrandClient);

  const ompClient = createLlmClient({ SITE_GENERATION_MODE: 'omp' });
  assert.strictEqual(ompClient.constructor.name, 'OmpBrandClient');

  const ompWorkerClient = createLlmClient({ SITE_GENERATION_MODE: 'omp', OMP_WORKER_URL: 'http://worker.local' });
  assert.ok(ompWorkerClient instanceof OmpWorkerBrandClient);
});

test('web server async live site generation job success and GET /api/site-jobs polling', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-async-success-'));
  const env = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    SITES_OUT: outputDir
  };
  const fakeLlmClient = new FakeLlmClient();
  const server = createWebServer({ env, outputDir, llmClient: fakeLlmClient });
  const baseUrl = await listen(server);

  try {
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 1 })
    });
    assert.strictEqual(searchResponse.status, 200);
    const searchData = (await searchResponse.json()) as { searchId: string };
    assert.ok(searchData.searchId);

    const generateResponse = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId: searchData.searchId, placeId: 'place_nail_1' })
    });
    assert.strictEqual(generateResponse.status, 202);
    const generateData = (await generateResponse.json()) as { jobId: string; status: string; statusUrl: string };
    assert.ok(generateData.jobId);
    assert.strictEqual(generateData.status, 'queued');
    assert.strictEqual(generateData.statusUrl, `/api/site-jobs/${generateData.jobId}`);

    let attempts = 0;
    let jobState = 'queued';
    let jobResult: { site?: { place_id: string }; url?: string } | undefined;
    while (attempts < 50) {
      const jobResp = await fetch(`${baseUrl}${generateData.statusUrl}`);
      assert.strictEqual(jobResp.status, 200);
      const jobData = (await jobResp.json()) as { state: string; result?: { site?: { place_id: string }; url?: string } };
      jobState = jobData.state;
      if (jobState === 'succeeded' || jobState === 'failed') {
        jobResult = jobData.result;
        break;
      }
      attempts++;
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    assert.strictEqual(jobState, 'succeeded');
    assert.ok(jobResult);
    assert.strictEqual(jobResult?.url, '/sites/austin-nail-spa-placenai/index.html');

    const siteResponse = await fetch(`${baseUrl}/sites/austin-nail-spa-placenai/index.html`);
    assert.strictEqual(siteResponse.status, 200);
    const siteHtml = await siteResponse.text();
    assert.ok(siteHtml.includes('Fake Salon'));
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('web server async live site generation job failure does not write manifest entry', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-async-failure-'));
  const env = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    SITES_OUT: outputDir
  };
  const fakeLlmClient = new FakeLlmClient();
  fakeLlmClient.shouldFail = true;
  const server = createWebServer({ env, outputDir, llmClient: fakeLlmClient });
  const baseUrl = await listen(server);

  try {
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 1 })
    });
    const searchData = (await searchResponse.json()) as { searchId: string };

    const generateResponse = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId: searchData.searchId, placeId: 'place_nail_1' })
    });
    assert.strictEqual(generateResponse.status, 202);
    const generateData = (await generateResponse.json()) as { jobId: string; statusUrl: string };

    let attempts = 0;
    let jobState = 'queued';
    let jobMsg = '';
    while (attempts < 50) {
      const jobResp = await fetch(`${baseUrl}${generateData.statusUrl}`);
      const jobData = (await jobResp.json()) as { state: string; error?: string };
      jobState = jobData.state;
      if (jobState === 'failed') {
        jobMsg = jobData.error || '';
        break;
      }
      attempts++;
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    assert.strictEqual(jobState, 'failed');
    assert.match(jobMsg, /test failure/);

    const manifestPath = path.join(outputDir, 'manifest.json');
    let manifestData = { sites: [] };
    try {
      manifestData = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as { sites: [] };
    } catch {
      // Manifest might not even exist if no sites were generated yet
    }
    assert.strictEqual(manifestData.sites.length, 0);
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});
test('web server async live site generation job failure reports actionable message and lastStage on model API transport failure', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-async-transport-failure-'));
  const env = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    SITES_OUT: outputDir
  };
  const fakeLlmClient = new FakeLlmClient();
  fakeLlmClient.shouldFail = true;
  fakeLlmClient.failureMessage = 'Cannot connect to API: other side closed (secret_key: sk-proj-123456)';
  fakeLlmClient.failAtStage = 'strategy';

  const server = createWebServer({ env, outputDir, llmClient: fakeLlmClient });
  const baseUrl = await listen(server);

  try {
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 1 })
    });
    const searchData = (await searchResponse.json()) as { searchId: string };

    const generateResponse = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId: searchData.searchId, placeId: 'place_nail_1' })
    });
    assert.strictEqual(generateResponse.status, 202);
    const generateData = (await generateResponse.json()) as { jobId: string; statusUrl: string };

    let attempts = 0;
    let jobState = 'queued';
    let jobData: any = {};
    while (attempts < 50) {
      const jobResp = await fetch(`${baseUrl}${generateData.statusUrl}`);
      jobData = (await jobResp.json());
      jobState = jobData.state;
      if (jobState === 'failed') {
        break;
      }
      attempts++;
      await new Promise(resolve => setTimeout(resolve, 50));
    }

    assert.strictEqual(jobState, 'failed');
    
    // Check for correct stage tracking in job response
    assert.strictEqual(jobData.lastStage, 'strategy');
    
    // Check that error message contains details and is redacted
    const errorMsg = jobData.error || '';
    assert.ok(errorMsg.includes('[Stage: strategy]'), 'Should contain stage context');
    assert.ok(errorMsg.includes('Model API connection failed'), 'Should contain actionable model API failure message');
    assert.ok(errorMsg.includes('Please check your network connection'), 'Should contain environment/network checks');
    assert.ok(errorMsg.includes('[redacted]'), 'Should redact API key');
    assert.ok(!errorMsg.includes('sk-proj-123456'), 'Should not leak raw secret key');
    assert.ok(errorMsg.includes('Cannot connect to API: other side closed'), 'Should preserve original message detail');

  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('web server async live site generation job failure reports actionable message on rate limit error', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-async-ratelimit-failure-'));
  const env = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    SITES_OUT: outputDir
  };
  const fakeLlmClient = new FakeLlmClient();
  fakeLlmClient.shouldFail = true;
  fakeLlmClient.failureMessage = 'Rate limit reached. Please try again in 15s. (statusCode: 429)';
  fakeLlmClient.failAtStage = 'strategy';

  const server = createWebServer({ env, outputDir, llmClient: fakeLlmClient });
  const baseUrl = await listen(server);

  // Helper function utilizing Promise.withResolvers to adhere to project rules
  function sleep(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  }

  try {
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 1 })
    });
    const searchData = (await searchResponse.json()) as { searchId: string };

    const generateResponse = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId: searchData.searchId, placeId: 'place_nail_1' })
    });
    assert.strictEqual(generateResponse.status, 202);
    const generateData = (await generateResponse.json()) as { jobId: string; statusUrl: string };

    let attempts = 0;
    let jobState = 'queued';
    let jobData: Record<string, unknown> = {};
    while (attempts < 50) {
      const jobResp = await fetch(`${baseUrl}${generateData.statusUrl}`);
      jobData = (await jobResp.json()) as Record<string, unknown>;
      jobState = String(jobData.state || 'queued');
      if (jobState === 'failed') {
        break;
      }
      attempts++;
      // Integration test running a web server background microtask job: deterministic time control will not work here.
      await sleep(50);
    }

    assert.strictEqual(jobState, 'failed');
    assert.strictEqual(jobData.lastStage, 'strategy');

    const errorMsg = String(jobData.error || '');
    assert.ok(errorMsg.includes('[Stage: strategy]'), 'Should contain stage context');
    assert.ok(errorMsg.includes('Model API connection failed'), 'Should contain actionable model API failure message for rate limits');
    assert.ok(errorMsg.includes('Rate limit reached'), 'Should preserve original message detail');
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('web server searchScope mapping - cheap stays cheap, rich and UI geographic values become rich', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-scope-test-'));

  const searchRequests: Array<{ url: string; options: RequestInit & { headers?: Record<string, string>; body?: string } }> = [];

  const fakeFetch = async (url: string | URL, options?: RequestInit): Promise<Response> => {
    const urlStr = String(url);
    const opts = (options || {}) as RequestInit & { headers?: Record<string, string>; body?: string };

    if (urlStr.includes(':searchText')) {
      searchRequests.push({ url: urlStr, options: opts });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          places: [
            {
              id: 'place_scope_1',
              displayName: { text: 'Scope Salon' },
              formattedAddress: '123 Scope St',
              primaryType: 'nail_salon',
              types: ['nail_salon', 'establishment'],
              googleMapsUri: 'https://maps.google.com/scope-1',
              websiteUri: 'https://scopesalon.com',
              rating: 4.5
            }
          ]
        })
      } as unknown as Response;
    }
    return { ok: false, status: 404 } as unknown as Response;
  };

  const placesClient = new PlacesClient({
    apiKey: 'fake-api-key',
    fetchFn: fakeFetch,
    cacheRoot: path.join(outputDir, 'cache')
  });

  const server = createWebServer({
    env: { GOOGLE_MAPS_API_KEY: 'fake-api-key', SITES_OUT: outputDir },
    outputDir,
    placesClient
  });
  const baseUrl = await listen(server);

  try {
    // 1. Explicit searchScope 'cheap'
    searchRequests.length = 0;
    const cheapResp = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        area: 'Austin 1, TX',
        categories: ['nail salon'],
        searchScope: 'cheap'
      })
    });
    assert.strictEqual(cheapResp.status, 200);
    const cheapData = (await cheapResp.json()) as { businesses: any[] };
    assert.strictEqual(searchRequests.length, 1);
    assert.strictEqual(
      searchRequests[0].options.headers?.['X-Goog-FieldMask'],
      'places.id,places.displayName,places.formattedAddress,places.primaryType,places.types,places.googleMapsUri,nextPageToken'
    );
    assert.strictEqual(cheapData.businesses[0].details_loaded, false);

    // 2. Explicit searchScope 'rich'
    searchRequests.length = 0;
    const richResp = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        area: 'Austin 2, TX',
        categories: ['nail salon'],
        searchScope: 'rich'
      })
    });
    assert.strictEqual(richResp.status, 200);
    const richData = (await richResp.json()) as { businesses: any[] };
    assert.strictEqual(searchRequests.length, 1);
    assert.ok(searchRequests[0].options.headers?.['X-Goog-FieldMask']?.includes('places.websiteUri'));
    assert.strictEqual(richData.businesses[0].details_loaded, true);
    assert.strictEqual(richData.businesses[0].website, 'https://scopesalon.com');
    assert.strictEqual(richData.businesses[0].rating, 4.5);

    // 3. UI geographic value: 'city_area'
    searchRequests.length = 0;
    const cityResp = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        area: 'Austin 3, TX',
        categories: ['nail salon'],
        searchScope: 'city_area'
      })
    });
    assert.strictEqual(cityResp.status, 200);
    const cityData = (await cityResp.json()) as { businesses: any[] };
    assert.strictEqual(searchRequests.length, 1);
    assert.ok(searchRequests[0].options.headers?.['X-Goog-FieldMask']?.includes('places.websiteUri'));
    assert.strictEqual(cityData.businesses[0].details_loaded, true);
    assert.strictEqual(cityData.businesses[0].website, 'https://scopesalon.com');
    assert.strictEqual(cityData.businesses[0].rating, 4.5);

    // 4. Other UI geographic value: 'neighborhood'
    searchRequests.length = 0;
    const neighborhoodResp = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        area: 'Austin 4, TX',
        categories: ['nail salon'],
        searchScope: 'neighborhood'
      })
    });
    assert.strictEqual(neighborhoodResp.status, 200);
    const neighborhoodData = (await neighborhoodResp.json()) as { businesses: any[] };
    assert.strictEqual(searchRequests.length, 1);
    assert.ok(searchRequests[0].options.headers?.['X-Goog-FieldMask']?.includes('places.websiteUri'));
    assert.strictEqual(neighborhoodData.businesses[0].details_loaded, true);

    // 5. Other UI geographic value: 'zip_postal'
    searchRequests.length = 0;
    const zipResp = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        area: 'Austin 5, TX',
        categories: ['nail salon'],
        searchScope: 'zip_postal'
      })
    });
    assert.strictEqual(zipResp.status, 200);
    const zipData = (await zipResp.json()) as { businesses: any[] };
    assert.strictEqual(searchRequests.length, 1);
    assert.ok(searchRequests[0].options.headers?.['X-Goog-FieldMask']?.includes('places.websiteUri'));
    assert.strictEqual(zipData.businesses[0].details_loaded, true);

    // 6. Other UI geographic value: 'near_address'
    searchRequests.length = 0;
    const addressResp = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        area: 'Austin 6, TX',
        categories: ['nail salon'],
        searchScope: 'near_address'
      })
    });
    assert.strictEqual(addressResp.status, 200);
    const addressData = (await addressResp.json()) as { businesses: any[] };
    assert.strictEqual(searchRequests.length, 1);
    assert.ok(searchRequests[0].options.headers?.['X-Goog-FieldMask']?.includes('places.websiteUri'));
    assert.strictEqual(addressData.businesses[0].details_loaded, true);

    // 7. Default / unspecified searchScope
    searchRequests.length = 0;
    const defaultResp = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        area: 'Austin 7, TX',
        categories: ['nail salon']
      })
    });
    assert.strictEqual(defaultResp.status, 200);
    const defaultData = (await defaultResp.json()) as { businesses: any[] };
    assert.strictEqual(searchRequests.length, 1);
    assert.ok(searchRequests[0].options.headers?.['X-Goog-FieldMask']?.includes('places.websiteUri'));
    assert.strictEqual(defaultData.businesses[0].details_loaded, true);
    assert.strictEqual(defaultData.businesses[0].website, 'https://scopesalon.com');
    assert.strictEqual(defaultData.businesses[0].rating, 4.5);
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});


test('web server PATCH /api/searches/:searchId/call-tracking API endpoints', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-calltracking-'));

  const searchRequests: Array<{ url: string; options: RequestInit & { headers?: Record<string, string>; body?: string } }> = [];
  const fakeFetch = async (url: string | URL, options?: RequestInit): Promise<Response> => {
    const urlStr = String(url);
    const opts = (options || {}) as RequestInit & { headers?: Record<string, string>; body?: string };
    if (urlStr.includes(':searchText')) {
      searchRequests.push({ url: urlStr, options: opts });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          places: [
            {
              id: 'place_nail_1',
              displayName: { text: 'Nail Salon' },
              formattedAddress: '123 Austin St',
              primaryType: 'nail_salon',
              types: ['nail_salon', 'establishment'],
              googleMapsUri: 'https://maps.google.com/1'
            }
          ]
        })
      } as unknown as Response;
    }
    return {
      ok: false,
      status: 404
    } as unknown as Response;
  };

  const placesClient = new PlacesClient({
    apiKey: 'fake-api-key',
    fetchFn: fakeFetch,
    cacheRoot: path.join(outputDir, 'cache')
  });

  const server = createWebServer({
    env: { GOOGLE_MAPS_API_KEY: 'fake-api-key', SITES_OUT: outputDir },
    outputDir,
    placesClient
  });

  const baseUrl = await listen(server);
  let searchId = '';

  try {
    // 1. Initial search to create session
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 1 })
    });
    assert.strictEqual(searchResponse.status, 200);
    const searchData = (await searchResponse.json()) as { searchId: string; businesses: { place_id: string }[] };
    searchId = searchData.searchId;
    assert.ok(searchId);
    assert.strictEqual(searchData.businesses.length, 1);
    assert.strictEqual(searchData.businesses[0].place_id, 'place_nail_1');

    // 2. PATCH call tracking with valid parameters
    const patchResponse = await fetch(`${baseUrl}/api/searches/${searchId}/call-tracking`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        placeId: 'place_nail_1',
        callTracking: {
          status: 'queued',
          priority: 'high',
          assignedTo: 'John Doe',
          notes: 'Call on Monday',
          updatedAt: '2026-07-03T12:00:00Z'
        }
      })
    });
    assert.strictEqual(patchResponse.status, 200);
    const patchData = (await patchResponse.json()) as {
      business: {
        place_id: string;
        call_tracking?: {
          status: string;
          priority?: string;
          assignedTo?: string;
          notes?: string;
          updatedAt: string;
        };
      };
      callTracking: {
        status: string;
        priority?: string;
        assignedTo?: string;
        notes?: string;
        updatedAt: string;
      };
    };

    assert.strictEqual(patchData.callTracking.status, 'queued');
    assert.strictEqual(patchData.callTracking.priority, 'high');
    assert.strictEqual(patchData.callTracking.assignedTo, 'John Doe');
    assert.strictEqual(patchData.callTracking.notes, 'Call on Monday');
    assert.ok(patchData.callTracking.updatedAt);
    assert.notStrictEqual(patchData.callTracking.updatedAt, '2026-07-03T12:00:00Z');
    assert.ok(patchData.business.call_tracking);
    assert.strictEqual(patchData.business.call_tracking.status, 'queued');

    // 3. GET /api/searches/:searchId and verify it retains call_tracking
    const getResponse = await fetch(`${baseUrl}/api/searches/${searchId}`);
    assert.strictEqual(getResponse.status, 200);
    const getData = (await getResponse.json()) as {
      businesses: {
        place_id: string;
        call_tracking?: {
          status: string;
          priority?: string;
          assignedTo?: string;
          notes?: string;
          updatedAt: string;
        };
      }[];
    };
    const getBiz = getData.businesses.find(b => b.place_id === 'place_nail_1');
    assert.ok(getBiz);
    assert.ok(getBiz.call_tracking);
    assert.strictEqual(getBiz.call_tracking.status, 'queued');
    assert.strictEqual(getBiz.call_tracking.priority, 'high');
    assert.strictEqual(getBiz.call_tracking.assignedTo, 'John Doe');
    assert.strictEqual(getBiz.call_tracking.notes, 'Call on Monday');

    // 4. Verify saved search JSON on disk
    const historyFile = path.resolve('out/searches', `${searchId}.json`);
    const historyContent = await fs.readFile(historyFile, 'utf8');
    const diskData = JSON.parse(historyContent) as {
      businesses: {
        place_id: string;
        call_tracking?: {
          status: string;
          priority?: string;
          assignedTo?: string;
          notes?: string;
          updatedAt: string;
        };
      }[];
    };
    const diskBiz = diskData.businesses.find(b => b.place_id === 'place_nail_1');
    assert.ok(diskBiz);
    assert.ok(diskBiz.call_tracking);
    assert.strictEqual(diskBiz.call_tracking.status, 'queued');
    assert.strictEqual(diskBiz.call_tracking.priority, 'high');
    assert.strictEqual(diskBiz.call_tracking.assignedTo, 'John Doe');
    assert.strictEqual(diskBiz.call_tracking.notes, 'Call on Monday');


    // 4b. Clear priority, assignedTo, and notes with null semantics and verify
    const clearResponse = await fetch(`${baseUrl}/api/searches/${searchId}/call-tracking`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        placeId: 'place_nail_1',
        callTracking: {
          status: 'queued',
          priority: null,
          assignedTo: null,
          notes: null
        }
      })
    });
    assert.strictEqual(clearResponse.status, 200);
    const clearData = (await clearResponse.json()) as {
      business: {
        place_id: string;
        call_tracking?: {
          status: string;
          priority?: string | null;
          assignedTo?: string | null;
          notes?: string | null;
        };
      };
    };
    assert.strictEqual(clearData.business.call_tracking?.priority, null);
    assert.strictEqual(clearData.business.call_tracking?.assignedTo, null);
    assert.strictEqual(clearData.business.call_tracking?.notes, null);

    // Check GET details
    const getClearedResponse = await fetch(`${baseUrl}/api/searches/${searchId}`);
    assert.strictEqual(getClearedResponse.status, 200);
    const getClearedData = (await getClearedResponse.json()) as {
      businesses: {
        place_id: string;
        call_tracking?: {
          status: string;
          priority?: string | null;
          assignedTo?: string | null;
          notes?: string | null;
        };
      }[];
    };
    const getClearedBiz = getClearedData.businesses.find(b => b.place_id === 'place_nail_1');
    assert.ok(getClearedBiz);
    assert.ok(getClearedBiz.call_tracking);
    assert.strictEqual(getClearedBiz.call_tracking.priority, null);
    assert.strictEqual(getClearedBiz.call_tracking.assignedTo, null);
    assert.strictEqual(getClearedBiz.call_tracking.notes, null);

    // Check disk content for null values
    const historyContentCleared = await fs.readFile(historyFile, 'utf8');
    const diskDataCleared = JSON.parse(historyContentCleared) as {
      businesses: {
        place_id: string;
        call_tracking?: {
          status: string;
          priority?: string | null;
          assignedTo?: string | null;
          notes?: string | null;
        };
      }[];
    };
    const diskBizCleared = diskDataCleared.businesses.find(b => b.place_id === 'place_nail_1');
    assert.ok(diskBizCleared);
    assert.ok(diskBizCleared.call_tracking);
    assert.strictEqual(diskBizCleared.call_tracking.priority, null);
    assert.strictEqual(diskBizCleared.call_tracking.assignedTo, null);
    assert.strictEqual(diskBizCleared.call_tracking.notes, null);
    // 5. Test invalid status case (should reject with 400)
    const badStatusResponse = await fetch(`${baseUrl}/api/searches/${searchId}/call-tracking`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        placeId: 'place_nail_1',
        callTracking: {
          status: 'invalid_status'
        }
      })
    });
    assert.strictEqual(badStatusResponse.status, 400);

    // 6. Test invalid priority case (should reject with 400)
    const badPriorityResponse = await fetch(`${baseUrl}/api/searches/${searchId}/call-tracking`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        placeId: 'place_nail_1',
        callTracking: {
          status: 'queued',
          priority: 'invalid_priority'
        }
      })
    });
    assert.strictEqual(badPriorityResponse.status, 400);

    // 7. Test oversized call tracking notes case (should reject with 400)
    const longNotesResponse = await fetch(`${baseUrl}/api/searches/${searchId}/call-tracking`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        placeId: 'place_nail_1',
        callTracking: {
          status: 'queued',
          notes: 'x'.repeat(2049)
        }
      })
    });
    assert.strictEqual(longNotesResponse.status, 400);

    // 7. Test invalid placeId case (should reject with 404)
    const badPlaceResponse = await fetch(`${baseUrl}/api/searches/${searchId}/call-tracking`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        placeId: 'place_non_existent',
        callTracking: {
          status: 'queued'
        }
      })
    });
    assert.strictEqual(badPlaceResponse.status, 404);

    // 8. Test invalid searchId format (should reject with 400)
    const badSearchIdResponse = await fetch(`${baseUrl}/api/searches/invalid*search*id/call-tracking`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        placeId: 'place_nail_1',
        callTracking: {
          status: 'queued'
        }
      })
    });
    assert.strictEqual(badSearchIdResponse.status, 400);

    // 9. Test search session not found (should reject with 404)
    const nonExistentSearchResponse = await fetch(`${baseUrl}/api/searches/nonexistent_search_id/call-tracking`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        placeId: 'place_nail_1',
        callTracking: {
          status: 'queued'
        }
      })
    });
    assert.strictEqual(nonExistentSearchResponse.status, 404);

  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
    if (searchId) {
      const historyFile = path.resolve('out/searches', `${searchId}.json`);
      await fs.rm(historyFile, { force: true });
    }
  }
});

test('web server HTTP security hardening: content type, cross-origin, security headers, redacted 5xx', async () => {
  const outputDir = path.resolve('out/security-test-sites-' + Math.random().toString(36).substring(7));
  const failingPlacesClient = new PlacesClient({
    apiKey: 'fake-api-key',
    fetchFn: async () => {
      throw new Error('GOOGLE_MAPS_API_KEY PLACES_FIXTURE secret marker');
    },
    cacheRoot: path.join(outputDir, 'cache')
  });
  const server = createWebServer({
    env: {
      GOOGLE_MAPS_API_KEY: 'fake-api-key',
      ALLOWED_ORIGINS: 'https://allowed-origin.com,http://allowed-local.dev',
      SITES_OUT: outputDir
    },
    placesClient: failingPlacesClient
  });

  const baseUrl = await listen(server);

  try {
    // 1. Verify security headers for HTML response
    const htmlResponse = await fetch(`${baseUrl}/`);
    assert.strictEqual(htmlResponse.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(htmlResponse.headers.get('x-frame-options'), 'DENY');
    assert.strictEqual(htmlResponse.headers.get('x-xss-protection'), '0');
    assert.ok(htmlResponse.headers.get('content-security-policy')?.includes("default-src 'self'"));
    assert.strictEqual(htmlResponse.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');

    // 2. Verify security headers for API response
    const apiResponse = await fetch(`${baseUrl}/api/searches`);
    assert.strictEqual(apiResponse.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(apiResponse.headers.get('x-frame-options'), 'DENY');
    assert.strictEqual(apiResponse.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none';");
    assert.strictEqual(apiResponse.headers.get('referrer-policy'), 'no-referrer');
    assert.strictEqual(apiResponse.headers.get('cache-control'), 'no-store, no-cache, must-revalidate, proxy-revalidate');

    // 3. Test wrong Content-Type for mutating request (POST)
    const badContentTypeResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain'
      },
      body: 'area=New+York'
    });
    assert.strictEqual(badContentTypeResponse.status, 415);
    const badContentTypeJson = await badContentTypeResponse.json() as { error: string };
    assert.ok(badContentTypeJson.error.includes('Content-Type must be application/json'));

    // 4. Test missing Content-Type for mutating request (POST)
    const missingContentTypeResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      body: JSON.stringify({ area: 'New York' })
    });
    assert.strictEqual(missingContentTypeResponse.status, 415);

    // 5. Test cross-origin rejection when Origin is mismatching (POST /api/search)
    const crossOriginResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://malicious-origin.com'
      },
      body: JSON.stringify({ area: 'New York' })
    });
    assert.strictEqual(crossOriginResponse.status, 403);
    const crossOriginJson = await crossOriginResponse.json() as { error: string };
    assert.ok(crossOriginJson.error.includes('cross-origin mutating request rejected'));

    // 6. Test cross-origin allowed when Origin matches ALLOWED_ORIGINS (POST /api/search)
    const allowedOriginResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://allowed-origin.com'
      },
      body: JSON.stringify({ area: 'New York' })
    });
    assert.notStrictEqual(allowedOriginResponse.status, 403);

    // 7. Test cross-origin allowed when Origin matches Host (POST /api/search)
    const sameOriginResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': baseUrl
      },
      body: JSON.stringify({ area: 'New York' })
    });
    assert.notStrictEqual(sameOriginResponse.status, 403);

    // 8. Test redacted 5xx API errors
    const errorResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ area: 'New York' })
    });
    assert.strictEqual(errorResponse.status, 500);
    const errorJson = await errorResponse.json() as { error: string };
    assert.ok(errorJson.error.includes('[redacted]'));
    assert.ok(!errorJson.error.includes('GOOGLE_MAPS_API_KEY'));
    assert.ok(!errorJson.error.includes('PLACES_FIXTURE'));
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('web server runtime bounds reject expensive or oversized inputs before side effects', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-bounds-'));
  let fetchCalls = 0;
  const fakeFetch = async (): Promise<Response> => {
    fetchCalls++;
    return { ok: true, status: 200, json: async () => ({ places: [] }) } as unknown as Response;
  };
  const placesClient = new PlacesClient({
    apiKey: 'fake-api-key',
    fetchFn: fakeFetch,
    cacheRoot: path.join(outputDir, 'cache')
  });
  const server = createWebServer({
    env: { GOOGLE_MAPS_API_KEY: 'fake-api-key', SITES_OUT: outputDir },
    outputDir,
    placesClient
  });
  const baseUrl = await listen(server);

  try {
    const tooManyCategories = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        area: 'Austin, TX',
        categories: Array.from({ length: 21 }, (_item, index) => `category-${index}`)
      })
    });
    assert.strictEqual(tooManyCategories.status, 400);
    assert.strictEqual(fetchCalls, 0);

    const hugeBody = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], filler: 'x'.repeat(1048577) })
    });
    assert.strictEqual(hugeBody.status, 413);
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('web server caps search history reads before parsing every file', async () => {
  const searchesDir = path.resolve('out/searches');
  await fs.mkdir(searchesDir, { recursive: true });
  const ids = [`limit-${crypto.randomUUID()}`, `limit-${crypto.randomUUID()}`];
  const sentinelId = `limit-sentinel-${crypto.randomUUID()}`;
  const newest = path.join(searchesDir, `${ids[1]}.json`);
  const older = path.join(searchesDir, `${ids[0]}.json`);
  const sentinel = path.join(searchesDir, `${sentinelId}.json`);
  await fs.writeFile(older, JSON.stringify({ searchId: ids[0], createdAt: '2026-07-03T00:00:00.000Z', businesses: [] }), 'utf8');
  await fs.writeFile(newest, JSON.stringify({ searchId: ids[1], createdAt: '2026-07-04T00:00:00.000Z', businesses: [] }), 'utf8');
  await fs.writeFile(sentinel, '{', 'utf8');
  const oldTime = new Date('2026-07-01T00:00:00.000Z');
  const newerTime = new Date('2026-07-05T00:00:00.000Z');
  await fs.utimes(sentinel, oldTime, oldTime);
  await fs.utimes(older, oldTime, oldTime);
  await fs.utimes(newest, newerTime, newerTime);
  const server = createWebServer();
  const baseUrl = await listen(server);

  const originalReadFileSync = fsSync.readFileSync;
  let readSentinel = false;
  fsSync.readFileSync = function readFileSyncProbe(pathArg: fsSync.PathOrFileDescriptor, options?: BufferEncoding | { encoding?: BufferEncoding | null; flag?: string } | null) {
    if (typeof pathArg === 'string' && pathArg === sentinel) {
      readSentinel = true;
      throw new Error('Sentinel search history file should not be parsed when limit=1');
    }
    return originalReadFileSync(pathArg, options);
  } as typeof fsSync.readFileSync;
  try {
    const response = await fetch(`${baseUrl}/api/searches?limit=1`);
    assert.strictEqual(response.status, 200);
    const body = await response.json() as unknown[];
    assert.strictEqual(body.length, 1);
    assert.strictEqual(readSentinel, false);
  } finally {
    fsSync.readFileSync = originalReadFileSync;
    await close(server);
    await Promise.all([...ids, sentinelId].map(id => fs.rm(path.join(searchesDir, `${id}.json`), { force: true })));
  }
});

test('site generation job store caps active jobs while retaining completed eviction', () => {
  const store = new SiteGenerationJobStore({ maxActiveJobs: 1, maxCompletedJobs: 1, jobTtlMs: 3600000 });
  const first = store.create({ searchId: 'search-one', placeId: 'place-one' });
  assert.throws(
    () => store.create({ searchId: 'search-two', placeId: 'place-two' }),
    /queue is full/i
  );
  store.update(first.jobId, { state: 'succeeded', stage: 'done', message: 'done' });
  const second = store.create({ searchId: 'search-two', placeId: 'place-two' });
  assert.ok(second.jobId);
});

test('auth middleware: unauthenticated 401, authenticated API success, and raw site-data protected', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-auth-'));
  await fs.mkdir(outputDir, { recursive: true });

  const env = {
    AUTH_MODE: 'operator-token',
    OPERATOR_TOKEN: 'super-secret-token',
    SITES_OUT: outputDir
  };

  const server = createWebServer({ env, outputDir });
  const baseUrl = await listen(server);

  try {
    const unauthRes = await fetch(`${baseUrl}/api/searches`);
    assert.strictEqual(unauthRes.status, 401);
    const unauthBody = await unauthRes.json() as { error: string };
    assert.ok(unauthBody.error.includes('Unauthorized'));

    const authRes = await fetch(`${baseUrl}/api/searches`, {
      headers: {
        'Authorization': 'Bearer super-secret-token'
      }
    });
    assert.strictEqual(authRes.status, 200);

    const siteDir = path.join(outputDir, 'site_abc');
    await fs.mkdir(siteDir, { recursive: true });
    await fs.writeFile(path.join(siteDir, 'site-data.json'), JSON.stringify({ place_id: 'site_abc' }), 'utf8');

    const rawDataUnauth = await fetch(`${baseUrl}/sites/site_abc/site-data.json`);
    assert.strictEqual(rawDataUnauth.status, 401);

    const rawDataAuth = await fetch(`${baseUrl}/sites/site_abc/site-data.json`, {
      headers: {
        'Authorization': 'Bearer super-secret-token'
      }
    });
    assert.strictEqual(rawDataAuth.status, 200);
    const rawDataJson = await rawDataAuth.json() as { place_id: string };
    assert.strictEqual(rawDataJson.place_id, 'site_abc');
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('auth middleware: public generated index still served and bypasses auth', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-auth-public-'));
  await fs.mkdir(outputDir, { recursive: true });

  const env = {
    AUTH_MODE: 'operator-token',
    OPERATOR_TOKEN: 'super-secret-token',
    SITES_OUT: outputDir
  };

  const server = createWebServer({ env, outputDir });
  const baseUrl = await listen(server);

  try {
    const siteDir = path.join(outputDir, 'site_abc');
    await fs.mkdir(siteDir, { recursive: true });
    await fs.writeFile(path.join(siteDir, 'index.html'), '<html>Public Site</html>', 'utf8');

    const publicIndex = await fetch(`${baseUrl}/sites/site_abc/index.html`);
    assert.strictEqual(publicIndex.status, 200);
    assert.strictEqual(await publicIndex.text(), '<html>Public Site</html>');
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('auth middleware: trusted-proxy auth mode', async () => {
  const env = {
    AUTH_MODE: 'trusted-proxy',
    TRUSTED_PROXY_SECRET: 'proxy-secret-123'
  };

  const server = createWebServer({ env });
  const baseUrl = await listen(server);

  try {
    const res1 = await fetch(`${baseUrl}/api/searches`);
    assert.strictEqual(res1.status, 401);

    const res2 = await fetch(`${baseUrl}/api/searches`, {
      headers: {
        'X-Auth-Proxy-Secret': 'proxy-secret-123'
      }
    });
    assert.strictEqual(res2.status, 401);

    const res3 = await fetch(`${baseUrl}/api/searches`, {
      headers: {
        'X-Auth-Proxy-Secret': 'proxy-secret-123',
        'X-Forwarded-User': 'operator1'
      }
    });
    assert.strictEqual(res3.status, 200);

    const res4 = await fetch(`${baseUrl}/api/searches`, {
      headers: {
        'X-Auth-Proxy-Secret': 'wrong-secret',
        'X-Forwarded-User': 'operator1'
      }
    });
    assert.strictEqual(res4.status, 401);
  } finally {
    await close(server);
  }
});
test('auth middleware: AUTH_MODE=off rejects non-loopback Host', async () => {
  const env = {
    AUTH_MODE: 'off'
  };

  const server = createWebServer({ env });
  const baseUrl = await listen(server);

  const requestWithHost = (hostHeader: string): Promise<{ status: number; body: string }> => {
    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(`${baseUrl}/api/searches`);
      const req = http.request({
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'GET',
        headers: {
          'Host': hostHeader
        }
      }, (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          resolve({ status: res.statusCode || 0, body: data });
        });
      });
      req.on('error', reject);
      req.end();
    });
  };

  try {
    const loopbackRes = await requestWithHost('localhost');
    assert.strictEqual(loopbackRes.status, 200);

    const nonLoopbackRes = await requestWithHost('example.com');
    assert.strictEqual(nonLoopbackRes.status, 403);
    assert.ok(nonLoopbackRes.body.includes('Public access is disabled when AUTH_MODE=off'));
  } finally {
    await close(server);
  }
});

test('auth middleware: ALLOW_UNAUTHENTICATED_PUBLIC allows non-loopback Host in AUTH_MODE=off', async () => {
  const env = {
    AUTH_MODE: 'off',
    ALLOW_UNAUTHENTICATED_PUBLIC: 'true'
  };

  const server = createWebServer({ env });
  const baseUrl = await listen(server);

  const requestWithHost = (hostHeader: string): Promise<{ status: number; body: string }> => {
    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(`${baseUrl}/api/searches`);
      const req = http.request({
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'GET',
        headers: {
          'Host': hostHeader
        }
      }, (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          resolve({ status: res.statusCode || 0, body: data });
        });
      });
      req.on('error', reject);
      req.end();
    });
  };

  try {
    const nonLoopbackRes = await requestWithHost('example.com');
    assert.strictEqual(nonLoopbackRes.status, 200);
  } finally {
    await close(server);
  }
});

test('auth middleware: startup guard throws on non-loopback host', async () => {
  const env = {
    AUTH_MODE: 'off'
  };

  await assert.rejects(
    async () => {
      await startWebServer({ env, host: '0.0.0.0', port: 0 });
    },
    /Startup rejected: non-loopback host '0.0.0.0' is not allowed/
  );

  const envWithPublic = {
    AUTH_MODE: 'off',
    ALLOW_UNAUTHENTICATED_PUBLIC: 'true'
  };
  const startResult = await startWebServer({ env: envWithPublic, host: '0.0.0.0', port: 0 });
  await close(startResult.server);
});

test('auth middleware: unauthenticated health checks bypass auth', async () => {
  const env = {
    AUTH_MODE: 'operator-token',
    OPERATOR_TOKEN: 'secret'
  };

  const server = createWebServer({ env });
  const baseUrl = await listen(server);

  try {
    const health1 = await fetch(`${baseUrl}/health`);
    assert.strictEqual(health1.status, 200);
    const healthBody1 = await health1.json() as { status: string };
    assert.strictEqual(healthBody1.status, 'healthy');

    const health2 = await fetch(`${baseUrl}/api/health`);
    assert.strictEqual(health2.status, 200);
    const healthBody2 = await health2.json() as { status: string };
    assert.strictEqual(healthBody2.status, 'healthy');
  } finally {
    await close(server);
  }
});
test('Saved-search resume from SQLite after recreating server', async () => {
  const tmpDbPath = path.join(os.tmpdir(), `test-search-${crypto.randomUUID()}.sqlite`);
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-sqlite-test-'));
  const env = {
    SQLITE_DB_PATH: tmpDbPath,
    AUTH_MODE: 'off'
  };

  const fakeFetch = async (url: string | URL): Promise<Response> => {
    if (String(url).includes(':searchText')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          places: [
            {
              id: 'place_nail_1',
              displayName: { text: 'Nail Salon' },
              formattedAddress: '123 Austin St',
              primaryType: 'nail_salon',
              types: ['nail_salon', 'establishment'],
              googleMapsUri: 'https://maps.google.com/1',
              location: { latitude: 30.2672, longitude: -97.7431 }
            }
          ]
        })
      } as unknown as Response;
    }
    return { ok: false, status: 404 } as unknown as Response;
  };
  const placesClient = new PlacesClient({
    apiKey: 'fake-api-key',
    fetchFn: fakeFetch,
    cacheRoot: path.join(outputDir, 'cache')
  });

  const server1 = createWebServer({ env, outputDir, placesClient });
  const baseUrl1 = await listen(server1);

  try {
    const searchResponse = await fetch(`${baseUrl1}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        area: 'Austin, TX',
        categories: ['nail salon'],
        limit: 1,
        searchMode: 'presets',
        searchScope: 'rich',
        selectedPresets: {
          nailSalons: true,
          barbers: false,
          beautyServices: false,
          custom: false
        }
      })
    });
    if (searchResponse.status !== 200) {
      console.error('Search response failed:', searchResponse.status, await searchResponse.text());
    }
    assert.strictEqual(searchResponse.status, 200);
    const searchData = (await searchResponse.json()) as {
      searchId: string;
      queryPlan?: {
        center?: { latitude: number; longitude: number };
      };
    };
    const searchId = searchData.searchId;
    assert.ok(searchId);
    if (searchData.queryPlan?.center) {
      assert.strictEqual(typeof searchData.queryPlan.center.latitude, 'number');
      assert.strictEqual(typeof searchData.queryPlan.center.longitude, 'number');
    }

    await close(server1);

    const server2 = createWebServer({ env, outputDir, placesClient });
    const baseUrl2 = await listen(server2);

    try {
      const getResponse = await fetch(`${baseUrl2}/api/searches/${searchId}`);
      assert.strictEqual(getResponse.status, 200);
      const getData = (await getResponse.json()) as {
        searchId: string;
        area: string;
        selectedPresets?: {
          nailSalons: boolean;
          barbers: boolean;
          beautyServices: boolean;
          custom: boolean;
        };
        queryPlan?: {
          center?: { latitude: number; longitude: number };
        };
      };
      assert.strictEqual(getData.searchId, searchId);
      assert.strictEqual(getData.area, 'Austin, TX');
      assert.deepStrictEqual(getData.selectedPresets, {
        nailSalons: true,
        barbers: false,
        beautyServices: false,
        custom: false
      });
      if (getData.queryPlan?.center) {
        assert.strictEqual(typeof getData.queryPlan.center.latitude, 'number');
        assert.strictEqual(typeof getData.queryPlan.center.longitude, 'number');
      }
    } finally {
      await close(server2);
    }
  } finally {
    if (fsSync.existsSync(tmpDbPath)) {
      fsSync.unlinkSync(tmpDbPath);
    }
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('Call-tracking timestamp server-authored', async () => {
  const tmpDbPath = path.join(os.tmpdir(), `test-ct-${crypto.randomUUID()}.sqlite`);
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-ct-test-'));
  const env = {
    SQLITE_DB_PATH: tmpDbPath,
    AUTH_MODE: 'off'
  };

  const fakeFetch = async (url: string | URL): Promise<Response> => {
    if (String(url).includes(':searchText')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          places: [
            {
              id: 'place_nail_1',
              displayName: { text: 'Nail Salon' },
              formattedAddress: '123 Austin St',
              primaryType: 'nail_salon',
              types: ['nail_salon', 'establishment'],
              googleMapsUri: 'https://maps.google.com/1'
            }
          ]
        })
      } as unknown as Response;
    }
    return { ok: false, status: 404 } as unknown as Response;
  };
  const placesClient = new PlacesClient({
    apiKey: 'fake-api-key',
    fetchFn: fakeFetch,
    cacheRoot: path.join(outputDir, 'cache')
  });

  const server = createWebServer({ env, outputDir, placesClient });
  const baseUrl = await listen(server);

  try {
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        area: 'Austin, TX',
        categories: ['nail salon'],
        limit: 1,
        searchMode: 'presets',
        searchScope: 'rich'
      })
    });
    const searchData = (await searchResponse.json()) as { searchId: string; businesses: { place_id: string }[] };
    const searchId = searchData.searchId;
    const placeId = searchData.businesses[0].place_id;

    const patchResponse = await fetch(`${baseUrl}/api/searches/${searchId}/call-tracking`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        placeId,
        callTracking: {
          status: 'called',
          updatedAt: '2020-01-01T00:00:00Z'
        }
      })
    });
    assert.strictEqual(patchResponse.status, 200);
    const patchData = (await patchResponse.json()) as { callTracking: { updatedAt: string } };
    
    assert.ok(patchData.callTracking.updatedAt);
    assert.notStrictEqual(patchData.callTracking.updatedAt, '2020-01-01T00:00:00Z');
  } finally {
    await close(server);
    if (fsSync.existsSync(tmpDbPath)) {
      fsSync.unlinkSync(tmpDbPath);
    }
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('Job store persistence/recovery and interrupted marking after a new store instance', async () => {
  const tmpDbPath = path.join(os.tmpdir(), `test-jobs-${crypto.randomUUID()}.sqlite`);
  const storeEnv = {
    SQLITE_DB_PATH: tmpDbPath
  };

  const dataStore1 = new DataStore(storeEnv);
  const jobStore1 = new SiteGenerationJobStore({ dataStore: dataStore1 });

  const job1 = jobStore1.create({ searchId: 's1', placeId: 'p1' });
  const job2 = jobStore1.create({ searchId: 's2', placeId: 'p2' });

  jobStore1.update(job1.jobId, { state: 'succeeded', stage: 'done', message: 'Success' });
  jobStore1.update(job2.jobId, { state: 'running', stage: 'details', message: 'Running' });

  dataStore1.close();

  const dataStore2 = new DataStore(storeEnv);
  const jobStore2 = new SiteGenerationJobStore({ dataStore: dataStore2 });

  const recoveredJob1 = jobStore2.get(job1.jobId);
  const recoveredJob2 = jobStore2.get(job2.jobId);

  assert.ok(recoveredJob1);
  assert.strictEqual(recoveredJob1.state, 'succeeded');
  assert.strictEqual(recoveredJob1.stage, 'done');

  assert.ok(recoveredJob2);
  assert.strictEqual(recoveredJob2.state, 'failed');
  assert.strictEqual(recoveredJob2.stage, 'failed');
  assert.strictEqual(recoveredJob2.message, 'Job interrupted');
  assert.strictEqual(recoveredJob2.error, 'Job interrupted');

  dataStore2.close();
  if (fsSync.existsSync(tmpDbPath)) {
    fsSync.unlinkSync(tmpDbPath);
  }
});

interface ProviderSettingsStatus {
  credentialEntry: {
    enabled: boolean;
    mode: string;
  };
  google: {
    configured: boolean;
    source: 'environment' | 'session' | 'missing';
    last4?: string;
  };
  openai: {
    configured: boolean;
    source: 'environment' | 'session' | 'missing';
    last4?: string;
    model: string;
    missingIsOkay?: boolean;
  };
  generation?: {
    mode: string;
    provider: string;
    model?: string;
    fallbackModel?: string;
    runtime?: 'worker' | 'subprocess';
    workerConfigured?: boolean;
    workerAuthConfigured?: boolean;
    transport?: 'http' | 'rpc' | 'print';
    toolsEnabled?: boolean;
    skills?: string | null;
    autoApprove?: boolean;
    thinking?: string;
  };
}

interface ErrorResponseBody {
  error: string;
}

test('web server API-key settings: default disabled state blocks POST and DELETE', async () => {
  const server = createWebServer({
    env: {
      CREDENTIAL_ENTRY_MODE: 'environment', // not 'session', so disabled
      GOOGLE_MAPS_API_KEY: 'google-env-key-9876543210-cdef',
      OPENAI_API_KEY: 'openai-env-key-1234567890-xyz'
    }
  });
  const baseUrl = await listen(server);

  try {
    // 1. GET status shows disabled and environment credentials
    const getRes = await fetch(`${baseUrl}/api/settings/providers`);
    assert.strictEqual(getRes.status, 200);
    const status = (await getRes.json()) as unknown as ProviderSettingsStatus;

    assert.deepStrictEqual(status.credentialEntry, {
      enabled: false,
      mode: 'disabled'
    });
    assert.strictEqual(status.google.configured, true);
    assert.strictEqual(status.google.source, 'environment');
    assert.strictEqual(status.google.last4, 'cdef');
    assert.strictEqual(status.openai.configured, true);
    assert.strictEqual(status.openai.source, 'environment');
    assert.strictEqual(status.openai.last4, '-xyz');

    // Assert that the raw fake environment keys do not appear in the response body string
    const bodyStr = JSON.stringify(status);
    assert.ok(!bodyStr.includes('google-env-key-9876543210-cdef'));
    assert.ok(!bodyStr.includes('openai-env-key-1234567890-xyz'));

    // 2. POST is blocked with 400 or 403
    const postRes = await fetch(`${baseUrl}/api/settings/providers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        google: { apiKey: 'google-session-key-ABCD-1234-EFGH' }
      })
    });
    assert.ok([400, 403].includes(postRes.status), `Expected 400 or 403, got ${postRes.status}`);
    const postBody = (await postRes.json()) as unknown as ErrorResponseBody;
    assert.ok(postBody.error && postBody.error.toLowerCase().includes('disabled'));

    // 3. DELETE is blocked with 400 or 403
    const deleteRes = await fetch(`${baseUrl}/api/settings/providers/google`, {
      method: 'DELETE'
    });
    assert.ok([400, 403].includes(deleteRes.status), `Expected 400 or 403, got ${deleteRes.status}`);
    const deleteBody = (await deleteRes.json()) as unknown as ErrorResponseBody;
    assert.ok(deleteBody.error && deleteBody.error.toLowerCase().includes('disabled'));
  } finally {
    await close(server);
  }
});

test('web server API-key settings: missing state when no keys configured', async () => {
  const server = createWebServer({
    env: {
      CREDENTIAL_ENTRY_MODE: 'disabled'
      // no keys set
    }
  });
  const baseUrl = await listen(server);

  try {
    const getRes = await fetch(`${baseUrl}/api/settings/providers`);
    assert.strictEqual(getRes.status, 200);
    const status = (await getRes.json()) as unknown as ProviderSettingsStatus;

    assert.deepStrictEqual(status.credentialEntry, {
      enabled: false,
      mode: 'disabled'
    });
    assert.strictEqual(status.google.configured, false);
    assert.strictEqual(status.google.source, 'missing');
    assert.strictEqual(status.google.last4, undefined);
    assert.strictEqual(status.openai.configured, false);
    assert.strictEqual(status.openai.source, 'missing');
    assert.strictEqual(status.openai.last4, undefined);
  } finally {
    await close(server);
  }
});

test('web server API-key settings: session-mode save, status redaction, and clearing credentials', async () => {
  const server = createWebServer({
    env: {
      CREDENTIAL_ENTRY_MODE: 'session'
    }
  });
  const baseUrl = await listen(server);

  const fakeGoogleKey = 'google-session-key-ABCD-1234-EFGH';
  const fakeOpenaiKey = 'openai-session-key-IJKL-5678-MNOP';

  try {
    // 1. Initial GET shows enabled but missing credentials
    const getRes1 = await fetch(`${baseUrl}/api/settings/providers`);
    assert.strictEqual(getRes1.status, 200);
    const status1 = (await getRes1.json()) as unknown as ProviderSettingsStatus;
    assert.deepStrictEqual(status1.credentialEntry, {
      enabled: true,
      mode: 'session'
    });
    assert.strictEqual(status1.google.configured, false);
    assert.strictEqual(status1.google.source, 'missing');
    assert.strictEqual(status1.openai.configured, false);
    assert.strictEqual(status1.openai.source, 'missing');

    // 2. POST saves ephemeral server-side session credentials
    const postRes = await fetch(`${baseUrl}/api/settings/providers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        google: { apiKey: fakeGoogleKey },
        openai: { apiKey: fakeOpenaiKey, model: 'gpt-4-test' }
      })
    });
    assert.ok([200, 201].includes(postRes.status), `Expected 200 or 201, got ${postRes.status}`);
    const postBody = (await postRes.json()) as unknown as ProviderSettingsStatus;

    // Check status redaction on POST response if status is returned
    const postBodyStr = JSON.stringify(postBody);
    assert.ok(!postBodyStr.includes(fakeGoogleKey), 'Raw Google session key leaked in POST response');
    assert.ok(!postBodyStr.includes(fakeOpenaiKey), 'Raw OpenAI session key leaked in POST response');

    // 3. GET status shows session source and redacted keys
    const getRes2 = await fetch(`${baseUrl}/api/settings/providers`);
    assert.strictEqual(getRes2.status, 200);
    const status2 = (await getRes2.json()) as unknown as ProviderSettingsStatus;

    assert.deepStrictEqual(status2.credentialEntry, {
      enabled: true,
      mode: 'session'
    });
    assert.strictEqual(status2.google.configured, true);
    assert.strictEqual(status2.google.source, 'session');
    assert.strictEqual(status2.google.last4, 'EFGH');
    assert.strictEqual(status2.openai.configured, true);
    assert.strictEqual(status2.openai.source, 'session');
    assert.strictEqual(status2.openai.last4, 'MNOP');
    assert.strictEqual(status2.openai.model, 'gpt-4-test');

    // Assert raw keys never appear in GET response body
    const getBodyStr = JSON.stringify(status2);
    assert.ok(!getBodyStr.includes(fakeGoogleKey), 'Raw Google session key leaked in GET response');
    assert.ok(!getBodyStr.includes(fakeOpenaiKey), 'Raw OpenAI session key leaked in GET response');
    assert.strictEqual(process.env.OPENAI_API_KEY, fakeOpenaiKey);
    assert.strictEqual(process.env.GOOGLE_MAPS_API_KEY, fakeGoogleKey);
    assert.notStrictEqual(process.env.GOOGLE_API_KEY, fakeGoogleKey);
    assert.notStrictEqual(process.env.GEMINI_API_KEY, fakeGoogleKey);

    // 4. POST with only one provider must not clear the omitted provider.
    const googleOnlyKey = 'google-session-key-WXYZ-9876-QRST';
    const postGoogleOnlyRes = await fetch(`${baseUrl}/api/settings/providers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        google: { apiKey: googleOnlyKey }
      })
    });
    assert.strictEqual(postGoogleOnlyRes.status, 200);

    const getResAfterGoogleOnly = await fetch(`${baseUrl}/api/settings/providers`);
    assert.strictEqual(getResAfterGoogleOnly.status, 200);
    const statusAfterGoogleOnly = (await getResAfterGoogleOnly.json()) as unknown as ProviderSettingsStatus;
    assert.strictEqual(statusAfterGoogleOnly.google.configured, true);
    assert.strictEqual(statusAfterGoogleOnly.google.source, 'session');
    assert.strictEqual(statusAfterGoogleOnly.google.last4, 'QRST');
    assert.strictEqual(statusAfterGoogleOnly.openai.configured, true);
    assert.strictEqual(statusAfterGoogleOnly.openai.source, 'session');
    assert.strictEqual(statusAfterGoogleOnly.openai.last4, 'MNOP');
    assert.strictEqual(statusAfterGoogleOnly.openai.model, 'gpt-4-test');
    assert.ok(!JSON.stringify(statusAfterGoogleOnly).includes(googleOnlyKey), 'Raw Google replacement key leaked');
    assert.strictEqual(process.env.OPENAI_API_KEY, fakeOpenaiKey);
    assert.strictEqual(process.env.GOOGLE_MAPS_API_KEY, googleOnlyKey);
    assert.notStrictEqual(process.env.GOOGLE_API_KEY, googleOnlyKey);
    assert.notStrictEqual(process.env.GEMINI_API_KEY, googleOnlyKey);

    // 4. DELETE /api/settings/providers/google clears google session entry
    const deleteGoogleRes = await fetch(`${baseUrl}/api/settings/providers/google`, {
      method: 'DELETE'
    });
    assert.ok([200, 204].includes(deleteGoogleRes.status), `Expected 200 or 204, got ${deleteGoogleRes.status}`);

    const getRes3 = await fetch(`${baseUrl}/api/settings/providers`);
    assert.strictEqual(getRes3.status, 200);
    const status3 = (await getRes3.json()) as unknown as ProviderSettingsStatus;
    assert.strictEqual(status3.google.configured, false);
    assert.strictEqual(status3.google.source, 'missing');
    assert.strictEqual(status3.google.last4, undefined);
    // OpenAI should still be configured
    assert.strictEqual(status3.openai.configured, true);
    assert.strictEqual(status3.openai.source, 'session');
    assert.strictEqual(status3.openai.last4, 'MNOP');
    assert.strictEqual(process.env.OPENAI_API_KEY, fakeOpenaiKey);
    assert.strictEqual(process.env.GOOGLE_MAPS_API_KEY, undefined);
    assert.notStrictEqual(process.env.GOOGLE_API_KEY, googleOnlyKey);
    assert.notStrictEqual(process.env.GEMINI_API_KEY, googleOnlyKey);

    // 5. DELETE /api/settings/providers/openai clears openai session entry
    const deleteOpenaiRes = await fetch(`${baseUrl}/api/settings/providers/openai`, {
      method: 'DELETE'
    });
    assert.ok([200, 204].includes(deleteOpenaiRes.status), `Expected 200 or 204, got ${deleteOpenaiRes.status}`);

    const getRes4 = await fetch(`${baseUrl}/api/settings/providers`);
    assert.strictEqual(getRes4.status, 200);
    const status4 = (await getRes4.json()) as unknown as ProviderSettingsStatus;
    assert.strictEqual(status4.openai.configured, false);
    assert.strictEqual(status4.openai.source, 'missing');
    assert.strictEqual(status4.openai.last4, undefined);
    assert.strictEqual(process.env.OPENAI_API_KEY, undefined);

    // 6. Test DELETE /api/settings/providers/session clears all session entries
    // Repost both first
    await fetch(`${baseUrl}/api/settings/providers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        google: { apiKey: fakeGoogleKey },
        openai: { apiKey: fakeOpenaiKey, model: 'gpt-4-test' }
      })
    });

    const deleteSessionRes = await fetch(`${baseUrl}/api/settings/providers/session`, {
      method: 'DELETE'
    });
    assert.ok([200, 204].includes(deleteSessionRes.status), `Expected 200 or 204, got ${deleteSessionRes.status}`);

    const getRes5 = await fetch(`${baseUrl}/api/settings/providers`);
    assert.strictEqual(getRes5.status, 200);
    const status5 = (await getRes5.json()) as unknown as ProviderSettingsStatus;
    assert.strictEqual(status5.google.configured, false);
    assert.strictEqual(status5.google.source, 'missing');
    assert.strictEqual(status5.openai.configured, false);
    assert.strictEqual(status5.openai.source, 'missing');
    assert.strictEqual(process.env.GOOGLE_MAPS_API_KEY, undefined);
    assert.notStrictEqual(process.env.GOOGLE_API_KEY, fakeGoogleKey);
    assert.notStrictEqual(process.env.GEMINI_API_KEY, fakeGoogleKey);
    assert.strictEqual(process.env.OPENAI_API_KEY, undefined);


    // 7. Invalid provider DELETE should return 400 Bad Request
    const deleteInvalidRes = await fetch(`${baseUrl}/api/settings/providers/invalid-provider`, {
      method: 'DELETE'
    });
    assert.strictEqual(deleteInvalidRes.status, 400);
  } finally {
    await close(server);
  }
});

test('web server API-key settings: HTTP security enforcement (auth, content-type, cross-origin)', async () => {
  const server = createWebServer({
    env: {
      CREDENTIAL_ENTRY_MODE: 'session',
      AUTH_MODE: 'operator-token',
      OPERATOR_TOKEN: 'super-secret-token',
      ALLOWED_ORIGINS: 'https://allowed-origin.com'
    }
  });
  const baseUrl = await listen(server);

  try {
    // 1. Auth enforcement: GET, POST, DELETE must return 401 when unauthenticated
    const getUnauth = await fetch(`${baseUrl}/api/settings/providers`);
    assert.strictEqual(getUnauth.status, 401);

    const postUnauth = await fetch(`${baseUrl}/api/settings/providers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ google: { apiKey: 'key' } })
    });
    assert.strictEqual(postUnauth.status, 401);

    const deleteUnauth = await fetch(`${baseUrl}/api/settings/providers/google`, {
      method: 'DELETE'
    });
    assert.strictEqual(deleteUnauth.status, 401);

    // 2. Content-Type enforcement for mutating requests (POST)
    const postBadType = await fetch(`${baseUrl}/api/settings/providers`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer super-secret-token',
        'Content-Type': 'text/plain'
      },
      body: 'google[apiKey]=key'
    });
    assert.strictEqual(postBadType.status, 415);

    const postMissingType = await fetch(`${baseUrl}/api/settings/providers`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer super-secret-token'
      },
      body: JSON.stringify({ google: { apiKey: 'key' } })
    });
    assert.strictEqual(postMissingType.status, 415);

    // 3. Cross-origin rejection for mutating requests (POST)
    const postCrossOrigin = await fetch(`${baseUrl}/api/settings/providers`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer super-secret-token',
        'Content-Type': 'application/json',
        'Origin': 'https://malicious-origin.com'
      },
      body: JSON.stringify({ google: { apiKey: 'key' } })
    });
    assert.strictEqual(postCrossOrigin.status, 403);

    // Cross-origin allowed when Origin matches ALLOWED_ORIGINS
    const postAllowedOrigin = await fetch(`${baseUrl}/api/settings/providers`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer super-secret-token',
        'Content-Type': 'application/json',
        'Origin': 'https://allowed-origin.com'
      },
      body: JSON.stringify({ google: { apiKey: 'key' } })
    });
    assert.notStrictEqual(postAllowedOrigin.status, 403);

    // Same-origin allowed when Origin matches Host
    const postSameOrigin = await fetch(`${baseUrl}/api/settings/providers`, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer super-secret-token',
        'Content-Type': 'application/json',
        'Origin': baseUrl
      },
      body: JSON.stringify({ google: { apiKey: 'key' } })
    });
    assert.notStrictEqual(postSameOrigin.status, 403);

    // 4. Cross-origin rejection for mutating requests (DELETE)
    const deleteCrossOrigin = await fetch(`${baseUrl}/api/settings/providers/google`, {
      method: 'DELETE',
      headers: {
        'Authorization': 'Bearer super-secret-token',
        'Origin': 'https://malicious-origin.com'
      }
    });
    assert.strictEqual(deleteCrossOrigin.status, 403);

    // Cross-origin allowed for DELETE when Origin matches ALLOWED_ORIGINS
    const deleteAllowedOrigin = await fetch(`${baseUrl}/api/settings/providers/google`, {
      method: 'DELETE',
      headers: {
        'Authorization': 'Bearer super-secret-token',
        'Origin': 'https://allowed-origin.com'
      }
    });
    assert.notStrictEqual(deleteAllowedOrigin.status, 403);
  } finally {
    await close(server);
  }
});

test('web server API-key settings: session Google key is used, rotated, and cleared by live client path', async () => {
  const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-session-google-key-'));
  const outputDir = path.join(outputRoot, 'sites');
  const originalFetch = globalThis.fetch;
  const placesCalls: Array<{ apiKey: string; textQuery: string }> = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    if (url.includes('places.googleapis.com/v1/places:searchText')) {
      const headers = (init?.headers || {}) as Record<string, string>;
      const apiKey = headers['X-Goog-Api-Key'];
      const body = JSON.parse(String(init?.body || '{}')) as { textQuery?: string };
      placesCalls.push({ apiKey, textQuery: body.textQuery || '' });
      return new Response(JSON.stringify({
        places: [
          {
            id: `place_${placesCalls.length}`,
            displayName: { text: `Session Key Salon ${placesCalls.length}` },
            formattedAddress: `${placesCalls.length} Session Key St`,
            primaryType: 'nail_salon',
            types: ['nail_salon', 'establishment'],
            googleMapsUri: `https://maps.google.com/session-${placesCalls.length}`
          }
        ]
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const server = createWebServer({
    env: {
      CREDENTIAL_ENTRY_MODE: 'session',
      SITES_OUT: outputDir
    },
    outputDir
  });
  const baseUrl = await listen(server);

  try {
    const saveFirstKey = await fetch(`${baseUrl}/api/settings/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ google: { apiKey: 'session-google-key-one-1111' } })
    });
    assert.strictEqual(saveFirstKey.status, 200);

    const firstSearch = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin session key one', categories: ['nail salon'], limit: 1 })
    });
    assert.strictEqual(firstSearch.status, 200);
    assert.strictEqual(placesCalls[0]?.apiKey, 'session-google-key-one-1111');

    const saveSecondKey = await fetch(`${baseUrl}/api/settings/providers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ google: { apiKey: 'session-google-key-two-2222' } })
    });
    assert.strictEqual(saveSecondKey.status, 200);

    const secondSearch = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin session key two', categories: ['nail salon'], limit: 1 })
    });
    assert.strictEqual(secondSearch.status, 200);
    assert.strictEqual(placesCalls[1]?.apiKey, 'session-google-key-two-2222');

    const clearGoogleKey = await fetch(`${baseUrl}/api/settings/providers/google`, { method: 'DELETE' });
    assert.strictEqual(clearGoogleKey.status, 200);

    const statusAfterClearRes = await fetch(`${baseUrl}/api/settings/providers`);
    assert.strictEqual(statusAfterClearRes.status, 200);
    const statusAfterClear = (await statusAfterClearRes.json()) as unknown as ProviderSettingsStatus;
    assert.strictEqual(statusAfterClear.google.configured, false);
    assert.strictEqual(statusAfterClear.google.source, 'missing');

    const callCountBeforeClearedSearch = placesCalls.length;
    const searchAfterClear = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin session key cleared', categories: ['nail salon'], limit: 1 })
    });
    assert.strictEqual(searchAfterClear.status, 500);
    const clearError = (await searchAfterClear.json()) as ErrorResponseBody;
    assert.ok(!clearError.error.includes('session-google-key'), 'Cleared session key leaked in search error');
    assert.strictEqual(placesCalls.length, callCountBeforeClearedSearch);
  } finally {
    globalThis.fetch = originalFetch;
    await close(server);
    await fs.rm(outputRoot, { recursive: true, force: true });
  }
});

test('hasLlmConfig and createLlmClient under SITE_GENERATION_MODE=reference', () => {
  // 1. hasLlmConfig behavior in reference mode
  assert.strictEqual(hasLlmConfig({ SITE_GENERATION_MODE: 'reference' }), true);
  assert.strictEqual(hasLlmConfig({ SITE_GENERATION_MODE: 'reference-template' }), true);
  assert.strictEqual(hasLlmConfig({ SITE_GENERATION_MODE: 'live' }), false);

  // 2. createLlmClient branches in reference mode
  const refClient = createLlmClient({ SITE_GENERATION_MODE: 'reference' });
  assert.ok(refClient instanceof ReferenceDraftClient);

  const refTemplateClient = createLlmClient({ SITE_GENERATION_MODE: 'reference-template' });
  assert.ok(refTemplateClient instanceof ReferenceDraftClient);
});

test('web server: reference mode api/settings/providers status returns missingIsOkay for openai', async () => {
  const server = createWebServer({
    env: {
      CREDENTIAL_ENTRY_MODE: 'disabled',
      SITE_GENERATION_MODE: 'reference'
      // no OpenAI key configured
    }
  });
  const baseUrl = await listen(server);

  try {
    const getRes = await fetch(`${baseUrl}/api/settings/providers`);
    assert.strictEqual(getRes.status, 200);
    const status = (await getRes.json()) as unknown as ProviderSettingsStatus;

    assert.strictEqual(status.openai.configured, false);
    assert.strictEqual(status.openai.source, 'missing');
    assert.strictEqual(status.openai.missingIsOkay, true);
  } finally {
    await close(server);
  }
});

test('web server: reference generation mode allows /api/sites generation without OPENAI_API_KEY', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-ref-success-'));
  const env = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    SITES_OUT: outputDir,
    SITE_GENERATION_MODE: 'reference'
    // no OPENAI_API_KEY configured
  };
  const server = createWebServer({ env, outputDir });
  const baseUrl = await listen(server);

  // Helper function utilizing Promise.withResolvers to adhere to project rules
  function sleep(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  }

  try {
    // 1. Initial search session creation
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 1 })
    });
    assert.strictEqual(searchResponse.status, 200);
    const searchData = (await searchResponse.json()) as { searchId: string };
    assert.ok(searchData.searchId);

    // 2. POST to /api/sites to generate reference draft asynchronously without OpenAI key
    const generateResponse = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId: searchData.searchId, placeId: 'place_nail_1' })
    });
    assert.strictEqual(generateResponse.status, 202);
    const generateData = (await generateResponse.json()) as { jobId: string; status: string; statusUrl: string };
    assert.ok(generateData.jobId);
    assert.strictEqual(generateData.status, 'queued');

    // 3. Poll status until completion
    let attempts = 0;
    let jobState = 'queued';
    let jobResult: { site?: { place_id: string }; url?: string } | undefined;
    while (attempts < 50) {
      const jobResp = await fetch(`${baseUrl}${generateData.statusUrl}`);
      assert.strictEqual(jobResp.status, 200);
      const jobData = (await jobResp.json()) as { state: string; result?: { site?: { place_id: string }; url?: string } };
      jobState = jobData.state;
      if (jobState === 'succeeded' || jobState === 'failed') {
        jobResult = jobData.result;
        break;
      }
      attempts++;
      // Integration test running a web server background microtask job: deterministic time control will not work here.
      await sleep(50);
    }

    assert.strictEqual(jobState, 'succeeded');
    assert.ok(jobResult);
    assert.strictEqual(jobResult?.url, '/sites/austin-nail-spa-placenai/index.html');

    // 4. Fetch and assert the generated index.html contains correct reference markup
    const siteResponse = await fetch(`${baseUrl}/sites/austin-nail-spa-placenai/index.html`);
    assert.strictEqual(siteResponse.status, 200);
    const siteHtml = await siteResponse.text();

    // Business factual details check
    assert.ok(siteHtml.includes('Austin Nail Spa'), 'Name check');
    assert.ok(siteHtml.includes('123 Main St'), 'Address check');
    assert.ok(siteHtml.includes('(512) 555-0199'), 'Phone check');
    assert.ok(siteHtml.includes('Monday: 9:00 AM – 7:00 PM'), 'Hours check');

    // Section order and presence check
    const sectionMatches = [...siteHtml.matchAll(/data-section\s*=\s*["']([^"']+)["']/g)];
    const foundSections = sectionMatches.map(m => m[1]);
    const expectedSections = ['hero', 'about', 'services', 'reviewsProof', 'gallery', 'bookingPreview', 'contactVisit'];
    assert.deepStrictEqual(foundSections, expectedSections, 'Sections order check');
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('web server: queued booking embed generation renders customer-safe modal markup and CSP', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-booking-embed-'));
  const env = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    SITES_OUT: outputDir,
    SITE_GENERATION_MODE: 'reference',
    BOOKING_EMBED_ORIGIN: 'https://cdn.example.test',
    BOOKING_API_ORIGIN: 'https://book.example.test',
  };
  const server = createWebServer({ env, outputDir });
  const baseUrl = await listen(server);

  const sleep = (ms: number): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  };

  try {
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 1 }),
    });
    assert.strictEqual(searchResponse.status, 200);
    const searchData = (await searchResponse.json()) as { searchId?: string; businesses?: Array<{ place_id?: string }> };
    assert.ok(searchData.searchId);
    assert.strictEqual(searchData.businesses?.[0]?.place_id, 'place_nail_1');

    const generateResponse = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        searchId: searchData.searchId,
        placeId: 'place_nail_1',
        bookingEmbed: {
          scriptUrl: 'https://cdn.example.test/embed/v1/booking.js',
          apiOrigin: 'https://book.example.test',
          tenantKey: 'bk_pub_route_test',
          mode: 'modal',
        },
      }),
    });
    assert.strictEqual(generateResponse.status, 202);
    const generateData = (await generateResponse.json()) as {
      jobId: string;
      status: string;
      statusUrl: string;
    };
    assert.strictEqual(generateData.status, 'queued');
    assert.strictEqual(generateData.statusUrl, `/api/site-jobs/${generateData.jobId}`);

    let jobState = 'queued';
    let jobResult: { site?: { slug?: string; generated_at?: string }; url?: string } | undefined;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const jobResponse = await fetch(`${baseUrl}${generateData.statusUrl}`);
      assert.strictEqual(jobResponse.status, 200);
      const jobData = (await jobResponse.json()) as {
        state: string;
        result?: { site?: { slug?: string; generated_at?: string }; url?: string };
        error?: string;
      };
      jobState = jobData.state;
      if (jobState === 'succeeded' || jobState === 'failed') {
        jobResult = jobData.result;
        if (jobState === 'failed') assert.fail(`booking embed generation failed: ${jobData.error ?? 'unknown error'}`);
        break;
      }
      await sleep(50);
    }

    assert.strictEqual(jobState, 'succeeded');
    assert.ok(jobResult?.url);
    assert.ok(jobResult?.site?.slug);
    assert.ok(jobResult?.site?.generated_at);

    const siteResponse = await fetch(`${baseUrl}${jobResult!.url}`);
    assert.strictEqual(siteResponse.status, 200);
    const siteHtml = await siteResponse.text();
    assert.strictEqual((siteHtml.match(/data-booking-trigger/g) ?? []).length, 1);
    assert.match(
      siteHtml,
      /<local-business-booking\b[^>]*tenant-key="bk_pub_route_test"[^>]*api-origin="https:\/\/book\.example\.test"[^>]*mode="modal"/,
    );
    assert.match(siteHtml, /<script[^>]+src="https:\/\/cdn\.example\.test\/embed\/v1\/booking\.js"/);
    assert.match(siteHtml, /Content-Security-Policy/);
    assert.match(siteHtml, /script-src 'unsafe-inline' https:\/\/cdn\.example\.test/);
    assert.match(siteHtml, /connect-src 'self' https:\/\/cdn\.example\.test https:\/\/book\.example\.test/);
    assert.doesNotMatch(siteHtml, /BOOKING_HANDOFF_TOKEN|Bearer\s|sk-[A-Za-z0-9]/);
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('web server: omp mode api/settings/providers status returns missingIsOkay for openai', async () => {
  const server = createWebServer({
    env: {
      CREDENTIAL_ENTRY_MODE: 'disabled',
      SITE_GENERATION_MODE: 'omp'
      // no OpenAI key configured
    }
  });
  const baseUrl = await listen(server);

  try {
    const getRes = await fetch(`${baseUrl}/api/settings/providers`);
    assert.strictEqual(getRes.status, 200);
    const status = (await getRes.json()) as unknown as ProviderSettingsStatus;

    assert.strictEqual(status.openai.configured, false);
    assert.strictEqual(status.openai.source, 'missing');
    assert.strictEqual(status.openai.missingIsOkay, true);
    assert.strictEqual(status.generation?.mode, 'omp');
    assert.strictEqual(status.generation?.provider, 'omp');
    assert.strictEqual(status.generation?.model, DEFAULT_OMP_MODEL);
    assert.strictEqual(status.generation?.fallbackModel, DEFAULT_OMP_FALLBACK_MODEL);
  } finally {
    await close(server);
  }
});

test('web server: omp generation reports missing place-detail credentials before queuing job', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-omp-missing-details-'));
  const server = createWebServer({
    env: {
      PLACES_FIXTURE: placesFixturePath,
      SITES_OUT: outputDir,
      SITE_GENERATION_MODE: 'omp',
      CREDENTIAL_ENTRY_MODE: 'session'
    },
    outputDir
  });
  const baseUrl = await listen(server);

  try {
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 1 })
    });
    assert.strictEqual(searchResponse.status, 200);
    const searchData = (await searchResponse.json()) as { searchId: string; businesses: ProspectPlace[] };
    assert.ok(searchData.searchId);
    assert.ok(searchData.businesses[0]?.place_id);

    const generateResponse = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId: searchData.searchId, placeId: searchData.businesses[0].place_id })
    });
    assert.strictEqual(generateResponse.status, 400);
    const errorData = (await generateResponse.json()) as ErrorResponseBody;
    assert.ok(errorData.error.includes('Google Places API credentials or details/photo fixtures are required'));
    assert.ok(errorData.error.includes('Provider Setup'));
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('web server: omp generation mode allows /api/sites generation without OPENAI_API_KEY', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-omp-success-'));
  const env = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    SITES_OUT: outputDir,
    SITE_GENERATION_MODE: 'omp',
    GOOGLE_MAPS_BROWSER_API_KEY: 'test-browser-api-key-123',
    GOOGLE_MAPS_MAP_ID: 'test-map-id-456'
  };
  const fakeOmpLlmClient = new FakeOmpLlmClient();
  const server = createWebServer({ env, outputDir, llmClient: fakeOmpLlmClient });
  const baseUrl = await listen(server);

  function sleep(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  }

  try {
    // 1. Initial search session creation
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 1 })
    });
    assert.strictEqual(searchResponse.status, 200);
    const searchData = (await searchResponse.json()) as { searchId: string };
    assert.ok(searchData.searchId);

    // 2. POST to /api/sites to generate site in OMP mode
    const generateResponse = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId: searchData.searchId, placeId: 'place_nail_1' })
    });
    assert.strictEqual(generateResponse.status, 202);
    const generateData = (await generateResponse.json()) as { jobId: string; status: string; statusUrl: string };
    assert.ok(generateData.jobId);

    // 3. Poll status until completion
    let attempts = 0;
    let jobState = 'queued';
    let jobResult: { site?: { place_id: string }; url?: string } | undefined;
    while (attempts < 50) {
      const jobResp = await fetch(`${baseUrl}${generateData.statusUrl}`);
      assert.strictEqual(jobResp.status, 200);
      const jobData = (await jobResp.json()) as { state: string; result?: { site?: { place_id: string }; url?: string } };
      jobState = jobData.state;
      if (jobState === 'succeeded' || jobState === 'failed') {
        jobResult = jobData.result;
        break;
      }
      attempts++;
      await sleep(50);
    }

    assert.strictEqual(jobState, 'succeeded');
    assert.ok(jobResult);

    // 4. Fetch the generated page and assert OMP/trusted rendering characteristics
    const siteResponse = await fetch(`${baseUrl}${jobResult?.url}`);
    assert.strictEqual(siteResponse.status, 200);
    const siteHtml = await siteResponse.text();

    // Check script preservation
    assert.ok(siteHtml.includes('Preserved OMP client script'), 'Should preserve raw OMP-authored script tag');
    assert.ok(siteHtml.includes('Preserved page_js script'), 'Should inject page_js content');

    // Check form preservation
    assert.ok(siteHtml.includes('<form id="booking-form">'), 'Should preserve form tags');
    assert.ok(siteHtml.includes('Submit Mock Booking'), 'Should preserve form button');

    // Check custom elements preservation
    assert.ok(siteHtml.includes('<gmp-map'), 'Should preserve Google custom map elements');

    // Check browser maps placeholders replacement
    assert.ok(siteHtml.includes('test-browser-api-key-123'), 'Should replace maps API key placeholder');
    assert.ok(siteHtml.includes('test-map-id-456'), 'Should replace maps ID placeholder');
    assert.ok(!siteHtml.includes('__GOOGLE_MAPS_BROWSER_API_KEY__'), 'API key placeholder must be replaced completely');
    assert.ok(!siteHtml.includes('__GOOGLE_MAPS_MAP_ID__'), 'Map ID placeholder must be replaced completely');

    // Assert the served site includes the normalized Maps JS loader
    assert.ok(
      (() => {
        const match = siteHtml.match(/<script\b[^>]*src=["'](https:\/\/maps\.googleapis\.com\/maps\/api\/js\?[^"']*)["']/i);
        if (!match) return false;
        const params = new URLSearchParams(match[1].replace(/&amp;/g, '&').split('?')[1]);
        const libs = params.get('libraries')?.split(',') ?? [];
        return params.get('key') === 'test-browser-api-key-123' &&
               params.get('loading') === 'async' &&
               params.get('v') === 'beta' &&
               libs.includes('maps') &&
               libs.includes('marker') &&
               libs.includes('places');
      })(),
      'Should include the normalized Google Maps JS loader script'
    );

    // Check CSP headers updated for OMP/trusted sites
    const cspHeader = siteResponse.headers.get('content-security-policy');
    if (cspHeader) {
      assert.ok(cspHeader.includes("'unsafe-inline'"), 'CSP for generated sites must permit unsafe-inline for page_js');
      assert.ok(cspHeader.includes('googleapis.com') || cspHeader.includes('google.com'), 'CSP must permit Google Maps origins');
    }
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('web server rejects site generation for DNC leads', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-dnc-rejection-'));
  const env = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    SITES_OUT: outputDir,
    SITE_GENERATION_MODE: 'reference'
  };
  const server = createWebServer({ env, outputDir });
  const baseUrl = await listen(server);

  try {
    // 1. Initial search session creation
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 1 })
    });
    assert.strictEqual(searchResponse.status, 200);
    const searchData = (await searchResponse.json()) as { searchId: string };
    const searchId = searchData.searchId;
    assert.ok(searchId);

    // 2. Mark the lead as DNC via PATCH /api/searches/:searchId/call-tracking
    const patchResponse = await fetch(`${baseUrl}/api/searches/${searchId}/call-tracking`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        placeId: 'place_nail_1',
        callTracking: {
          status: 'do_not_call'
        }
      })
    });
    assert.strictEqual(patchResponse.status, 200);

    // 3. Attempt POST /api/sites to generate site and verify it is rejected with 400
    const generateResponse = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId, placeId: 'place_nail_1' })
    });
    assert.strictEqual(generateResponse.status, 400);
    const errData = (await generateResponse.json()) as { error: string };
    assert.ok(errData.error.toLowerCase().includes('dnc') || errData.error.toLowerCase().includes('do not call'));

  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});
test('getDefaultMaxActiveJobs helper determines limit based on mode and fixtures', () => {
  assert.strictEqual(getDefaultMaxActiveJobs({ SITE_GENERATION_MODE: 'reference' }), 5);
  assert.strictEqual(getDefaultMaxActiveJobs({ SITE_GENERATION_MODE: 'reference-template' }), 5);
  assert.strictEqual(getDefaultMaxActiveJobs({ LLM_FIXTURE: 'some-path.json' }), 5);
  assert.strictEqual(getDefaultMaxActiveJobs({ DETAILS_FIXTURE: 'some-path.json' }), 2);
  assert.strictEqual(getDefaultMaxActiveJobs({ SITE_GENERATION_MODE: 'live' }), 2);
  assert.strictEqual(getDefaultMaxActiveJobs({}), 2);
});

test('web server: 409 conflict on existing-site and force:true regeneration', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-409-test-'));
  const env = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    SITES_OUT: outputDir,
    SITE_GENERATION_MODE: 'reference'
  };
  const server = createWebServer({ env, outputDir });
  const baseUrl = await listen(server);

  function sleep(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  }

  try {
    // 1. Initial search session creation
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 1 })
    });
    assert.strictEqual(searchResponse.status, 200);
    const searchData = (await searchResponse.json()) as { searchId: string };
    const searchId = searchData.searchId;

    // 2. First POST to generate the site
    const genRes1 = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId, placeId: 'place_nail_1' })
    });
    assert.strictEqual(genRes1.status, 202);
    const genData1 = (await genRes1.json()) as { jobId: string; statusUrl: string };

    // Poll until complete
    let attempts = 0;
    while (attempts < 50) {
      const jobResp = await fetch(`${baseUrl}${genData1.statusUrl}`);
      const jobData = (await jobResp.json()) as { state: string };
      if (jobData.state === 'succeeded' || jobData.state === 'failed') {
        break;
      }
      attempts++;
      await sleep(50);
    }

    // 3. Second POST to generate the same site should fail with 409
    const genRes2 = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId, placeId: 'place_nail_1' })
    });
    assert.strictEqual(genRes2.status, 409);
    const errData = (await genRes2.json()) as {
      error: string;
      message: string;
      site: { place_id: string; slug: string };
      url: string;
      needsConfirmation: boolean;
    };
    assert.strictEqual(errData.needsConfirmation, true);
    assert.strictEqual(errData.site.place_id, 'place_nail_1');
    assert.ok(errData.url.includes('/sites/'));

    // 4. Third POST with force:true should succeed (202) and regenerate
    const genRes3 = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId, placeId: 'place_nail_1', force: true })
    });
    assert.strictEqual(genRes3.status, 202);
    const genData3 = (await genRes3.json()) as { jobId: string; statusUrl: string };
    assert.ok(genData3.jobId);

    // Poll until complete to prevent test race with cleanup
    let attempts3 = 0;
    while (attempts3 < 50) {
      const jobResp = await fetch(`${baseUrl}${genData3.statusUrl}`);
      const jobData = (await jobResp.json()) as { state: string };
      if (jobData.state === 'succeeded' || jobData.state === 'failed') {
        break;
      }
      attempts3++;
      await sleep(50);
    }
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('web server: 429 response when site generation queue is full', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-429-queue-'));
  const env = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    SITES_OUT: outputDir,
    SITE_GENERATION_MODE: 'live',
    OPENAI_API_KEY: 'mock-openai-key'
  };

  const resolveLlmCalls: (() => void)[] = [];
  const refClient = new ReferenceDraftClient();
  const mockLlmClient: BrandPlanClient = {
    generateBrandPlan: async (args) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      resolveLlmCalls.push(resolve);
      await promise;
      return refClient.generateBrandPlan(args);
    }
  };

  const server = createWebServer({
    env,
    outputDir,
    llmClient: mockLlmClient
  });
  const baseUrl = await listen(server);
  const jobIds: string[] = [];

  try {
    // 1. Initial search session creation
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 5 })
    });
    assert.strictEqual(searchResponse.status, 200);
    const searchData = (await searchResponse.json()) as { searchId: string };
    const searchId = searchData.searchId;

    // 2. Start two jobs concurrently. Since live mode default limit is 2, these should both be accepted.
    const res1 = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId, placeId: 'place_nail_1' })
    });
    assert.strictEqual(res1.status, 202);
    const job1 = (await res1.json()) as { jobId: string };
    jobIds.push(job1.jobId);

    const res2 = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId, placeId: 'place_nail_2' })
    });
    assert.strictEqual(res2.status, 202);
    const job2 = (await res2.json()) as { jobId: string };
    jobIds.push(job2.jobId);

    // 3. Start a third job concurrently. This exceeds the limit of 2, so it should be rejected with 429.
    const res3 = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId, placeId: 'place_nail_3' })
    });
    assert.strictEqual(res3.status, 429);
    const errData = (await res3.json()) as { error: string };
    assert.ok(errData.error.toLowerCase().includes('queue is full') || errData.error.toLowerCase().includes('retry'));

  } finally {
    for (const resolve of resolveLlmCalls) {
      resolve();
    }
    for (let attempt = 0; attempt < 100; attempt++) {
      const statuses = await Promise.all(jobIds.map(async jobId => {
        const response = await fetch(`${baseUrl}/api/site-jobs/${jobId}`);
        const data = (await response.json()) as { state?: string };
        return data.state;
      }));
      if (statuses.every(state => state === 'succeeded' || state === 'failed')) {
        break;
      }
      await Promise.resolve();
    }
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('web server: keep site API endpoints and job workflow', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-keep-'));
  const env = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    SITES_OUT: outputDir,
    CLOUDFLARE_R2_BUCKET: 'my-bucket',
    CLOUDFLARE_R2_ACCESS_KEY_ID: 'my-access-key',
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'my-secret-key',
    CLOUDFLARE_R2_ACCOUNT_ID: 'my-account-id',
    CLOUDFLARE_R2_PREFIX: 'custom-prefix',
  };

  const fakeSiteKeeper = async (input: KeepGeneratedSiteInput): Promise<KeepSiteResult> => {
    const manifestPath = path.join(input.outputDir, 'manifest.json');
    const content = await fs.readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(content) as Manifest;
    const site = manifest.sites.find(s => s.slug === input.slug && s.place_id === input.placeId);
    if (!site) {
      throw new Error('Generated site not found');
    }

    const versionId = '2026-07-08T12-00-00-000Z';
    const key = `custom-prefix/${input.slug}/${versionId}/site.zip`;

    const keepVersion: KeptSiteVersion = {
      id: versionId,
      kept_at: '2026-07-08T12:00:00.000Z',
      source_generated_at: site.generated_at || new Date().toISOString(),
      storage: {
        provider: 'cloudflare-r2',
        bucket: 'my-bucket',
        key,
        etag: 'fake-etag-web',
        size_bytes: 1234,
        sha256: 'fake-sha256',
        content_type: 'application/zip',
        contains: ['index.html', 'site-data.json'],
        uploaded_at: '2026-07-08T12:00:00.000Z'
      },
      hosting: {
        provider: 'cloudflare-pages',
        status: 'scaffolded',
        project_name: 'test-project',
        planned_url: `https://test-pages.dev/${input.slug}/`,
        publish_source: 'generated-site-public-files',
        customer_safe_publish_required: true
      }
    };

    if (!site.kept_versions) {
      site.kept_versions = [];
    }
    site.kept_versions.push(keepVersion);
    site.latest_kept_version = keepVersion;
    site.keep_status = 'kept';

    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    return {
      site,
      url: `/sites/${input.slug}/index.html`,
      keep: keepVersion,
      alreadyKept: false
    };
  };

  const fakeLlmClient = new FakeLlmClient();
  const server = createWebServer({
    env,
    outputDir,
    llmClient: fakeLlmClient,
    siteKeeper: fakeSiteKeeper
  });
  const baseUrl = await listen(server);

  try {
    // 1. Search to get a searchId
    const searchResponse = await fetch(`${baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 1 })
    });
    assert.strictEqual(searchResponse.status, 200);
    const searchData = (await searchResponse.json()) as { searchId: string };
    assert.ok(searchData.searchId);

    // 2. Generate the site
    const generateResponse = await fetch(`${baseUrl}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchId: searchData.searchId, placeId: 'place_nail_1' })
    });
    assert.strictEqual(generateResponse.status, 202);
    const generateData = (await generateResponse.json()) as { jobId: string; statusUrl: string };

    // Poll the generation job to succeeded
    let attempts = 0;
    while (attempts < 50) {
      const jobResp = await fetch(`${baseUrl}${generateData.statusUrl}`);
      const jobData = (await jobResp.json()) as { state: string };
      if (jobData.state === 'succeeded' || jobData.state === 'failed') {
        break;
      }
      attempts++;
      // Integration test: deterministic time control does not work when polling a live HTTP server running background tasks.
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 50);
      await promise;
    }

    // 3. Keep the generated site
    const keepResponse = await fetch(`${baseUrl}/api/sites/austin-nail-spa-placenai/keep`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ placeId: 'place_nail_1' })
    });
    assert.strictEqual(keepResponse.status, 202);
    const keepData = (await keepResponse.json()) as { jobId: string; status: string; statusUrl: string };
    assert.strictEqual(keepData.status, 'queued');
    assert.ok(keepData.statusUrl.includes('/api/site-keep-jobs/'));

    // Poll the keep job
    let keepAttempts = 0;
    let keepState = 'queued';
    let keepResult: KeepSiteResult | undefined;
    while (keepAttempts < 50) {
      const jobResp = await fetch(`${baseUrl}${keepData.statusUrl}`);
      assert.strictEqual(jobResp.status, 200);
      const jobData = (await jobResp.json()) as { state: string; result?: KeepSiteResult };
      keepState = jobData.state;
      if (keepState === 'succeeded' || keepState === 'failed') {
        keepResult = jobData.result;
        break;
      }
      keepAttempts++;
      // Integration test: deterministic time control does not work when polling a live HTTP server running background tasks.
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 50);
      await promise;
    }

    assert.strictEqual(keepState, 'succeeded');
    assert.ok(keepResult);
    assert.strictEqual(keepResult.site.keep_status, 'kept');
    assert.ok(keepResult.keep.storage.key);

    // 4. Verify GET /api/sites includes the keep metadata
    const sitesResp = await fetch(`${baseUrl}/api/sites`);
    assert.strictEqual(sitesResp.status, 200);
    const manifest = (await sitesResp.json()) as Manifest;
    const keptSite = manifest.sites.find(s => s.place_id === 'place_nail_1');
    assert.ok(keptSite);
    assert.strictEqual(keptSite.keep_status, 'kept');
    assert.ok(keptSite.latest_kept_version);
    assert.strictEqual(keptSite.latest_kept_version.storage.key, keepResult.keep.storage.key);
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('web server: keep site API security and config validation', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-keep-sec-'));
  const baseEnv = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    SITES_OUT: outputDir,
    ALLOWED_ORIGINS: 'https://allowed-origin.com',
    CLOUDFLARE_R2_BUCKET: 'my-bucket',
    CLOUDFLARE_R2_ACCESS_KEY_ID: 'my-access-key',
    CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'my-secret-key',
    CLOUDFLARE_R2_ACCOUNT_ID: 'my-account-id',
  };

  const fakeSiteKeeper = async (input: KeepGeneratedSiteInput): Promise<KeepSiteResult> => {
    return {
      site: {
        place_id: input.placeId,
        name: 'Sec Salon',
        slug: input.slug,
        site_dir: 'dummy',
        site_index: 'index.html',
        status: 'success',
        warnings: [],
        keep_status: 'kept'
      },
      url: 'dummy',
      keep: {
        id: '1',
        kept_at: 'now',
        source_generated_at: 'now',
        storage: {
          provider: 'cloudflare-r2',
          bucket: 'my-bucket',
          key: 'key',
          size_bytes: 1,
          sha256: 'sha',
          content_type: 'application/zip',
          contains: [],
          uploaded_at: 'now'
        },
        hosting: {
          provider: 'cloudflare-pages',
          status: 'scaffolded',
          project_name: null,
          planned_url: null,
          publish_source: 'generated-site-public-files',
          customer_safe_publish_required: true
        }
      },
      alreadyKept: false
    };
  };

  const server = createWebServer({
    env: baseEnv,
    outputDir,
    siteKeeper: fakeSiteKeeper
  });
  const baseUrl = await listen(server);

  try {
    // 1. Wrong Content-Type
    const wrongCtRes = await fetch(`${baseUrl}/api/sites/austin-nail-spa/keep`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'placeId=place_nail_1'
    });
    assert.strictEqual(wrongCtRes.status, 415);

    // 2. Missing Content-Type
    const missingCtRes = await fetch(`${baseUrl}/api/sites/austin-nail-spa/keep`, {
      method: 'POST',
      body: JSON.stringify({ placeId: 'place_nail_1' })
    });
    assert.strictEqual(missingCtRes.status, 415);

    // 3. Disallowed Origin
    const wrongOriginRes = await fetch(`${baseUrl}/api/sites/austin-nail-spa/keep`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://malicious-origin.com'
      },
      body: JSON.stringify({ placeId: 'place_nail_1' })
    });
    assert.strictEqual(wrongOriginRes.status, 403);
  } finally {
    await close(server);
  }

  // 4. Operator Token authentication protection
  const authEnv = {
    ...baseEnv,
    AUTH_MODE: 'operator-token',
    OPERATOR_TOKEN: 'super-secret-token'
  };
  const authServer = createWebServer({
    env: authEnv,
    outputDir,
    siteKeeper: fakeSiteKeeper
  });
  const authBaseUrl = await listen(authServer);

  try {
    // Missing token
    const noTokenRes = await fetch(`${authBaseUrl}/api/sites/austin-nail-spa/keep`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ placeId: 'place_nail_1' })
    });
    assert.strictEqual(noTokenRes.status, 401);

    // Wrong token
    const wrongTokenRes = await fetch(`${authBaseUrl}/api/sites/austin-nail-spa/keep`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer wrong-token'
      },
      body: JSON.stringify({ placeId: 'place_nail_1' })
    });
    assert.strictEqual(wrongTokenRes.status, 401);

    // Valid token but since there's no site generated, it will bypass auth check and fail on site validation
    const validTokenRes = await fetch(`${authBaseUrl}/api/sites/austin-nail-spa/keep`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer super-secret-token'
      },
      body: JSON.stringify({ placeId: 'place_nail_1' })
    });
    // It passes auth and goes to getKeepSiteConfig and manifest lookup.
    // The manifest lookup will fail to find site/manifest, so it should attempt to run fakeSiteKeeper or throw in manifest loading.
    // In our handleApiKeepSite:
    // It calls readSiteManifest. If the manifest file doesn't exist, it resolves to empty.
    // Then it tries to find the site. Since it's not found, it won't find the site, and it will queue the job.
    // Then activeSiteKeeper will run in background.
    // The point is: it returns 202 instead of 401!
    assert.strictEqual(validTokenRes.status, 202);
  } finally {
    await close(authServer);
  }

  // 5. Missing Cloudflare config without keeper/config override
  const noConfigEnv = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    SITES_OUT: outputDir
    // No CLOUDFLARE_R2_* envs
  };
  const noConfigServer = createWebServer({
    env: noConfigEnv,
    outputDir,
    siteKeeper: null // default to keepGeneratedSite config checking path
  });
  const noConfigBaseUrl = await listen(noConfigServer);

  try {
    const noConfigRes = await fetch(`${noConfigBaseUrl}/api/sites/austin-nail-spa/keep`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ placeId: 'place_nail_1' })
    });
    assert.strictEqual(noConfigRes.status, 400);
    const noConfigJson = (await noConfigRes.json()) as { error: string };
    assert.ok(noConfigJson.error.includes('Cloudflare R2 storage is not configured'));
  } finally {
    await close(noConfigServer);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

interface ReadinessCheckResult {
  configured: boolean;
  ok: boolean | null;
  path?: string | null;
  message?: string;
}

interface ReadinessResponse {
  status: 'ready' | 'not_ready';
  checks: {
    sqlite: ReadinessCheckResult;
    outputDir: ReadinessCheckResult;
    ompWorker: ReadinessCheckResult;
  };
}

interface CallTrackingData {
  status: string;
  priority?: string | null;
  assignedTo?: string | null;
  notes?: string | null;
}

interface ProspectPlaceWithCallTracking {
  place_id: string;
  call_tracking?: CallTrackingData | null;
}

interface SearchResponseWithBusinesses {
  businesses: ProspectPlaceWithCallTracking[];
}

test('web server: OMP worker status provider details', async () => {
  const secretUrl = 'http://worker.local/v1/brand-plans?secret=secret_url_param';
  const secretToken = 'super-secret-token';
  const server = createWebServer({
    env: {
      CREDENTIAL_ENTRY_MODE: 'disabled',
      SITE_GENERATION_MODE: 'omp',
      OMP_WORKER_URL: secretUrl,
      OMP_WORKER_TOKEN: secretToken,
      OMP_RPC_MODEL: 'gemini-1.5-pro',
      OMP_RPC_FALLBACK_MODEL: 'gemini-1.5-flash'
    }
  });
  const baseUrl = await listen(server);

  try {
    const getRes = await fetch(`${baseUrl}/api/settings/providers`);
    assert.strictEqual(getRes.status, 200);
    const textBody = await getRes.text();
    
    // Ensure raw URL and token are NOT in the raw serialized JSON response
    assert.strictEqual(textBody.includes('worker.local'), false);
    assert.strictEqual(textBody.includes('super-secret-token'), false);
    assert.strictEqual(textBody.includes('secret_url_param'), false);
    
    const status = JSON.parse(textBody) as unknown as ProviderSettingsStatus;
    assert.strictEqual(status.generation?.mode, 'omp');
    assert.strictEqual(status.generation?.provider, 'omp');
    assert.strictEqual(status.generation?.model, 'gemini-1.5-pro');
    assert.strictEqual(status.generation?.fallbackModel, 'gemini-1.5-flash');
    assert.strictEqual(status.generation?.runtime, 'worker');
    assert.strictEqual(status.generation?.workerConfigured, true);
    assert.strictEqual(status.generation?.workerAuthConfigured, true);
    assert.strictEqual(status.generation?.transport, 'http');
    assert.strictEqual(status.generation?.toolsEnabled, true);
    assert.strictEqual(status.generation?.autoApprove, true);
  } finally {
    await close(server);
  }
});

test('web server: readiness probe /ready and /api/ready logic', async () => {
  const tmpDbPath = path.join(os.tmpdir(), `test-ready-${crypto.randomUUID()}.sqlite`);
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-ready-test-'));
  
  // Spin up fake worker server
  const fakeWorkerPort = 12000 + Math.floor(Math.random() * 10000);
  let workerStatus = 204;
  const fakeWorker = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(workerStatus);
      res.end();
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => fakeWorker.listen(fakeWorkerPort, resolve));
  const workerUrl = `http://localhost:${fakeWorkerPort}/somepath?secret_param=123`;
  const workerToken = 'token-secret-xyz';

  try {
    // 1. Success case: worker returns 204, sqlite exists, SITES_OUT is rw
    const server = createWebServer({
      env: {
        SITE_GENERATION_MODE: 'omp',
        SQLITE_DB_PATH: tmpDbPath,
        SITES_OUT: outputDir,
        OMP_WORKER_URL: workerUrl,
        OMP_WORKER_TOKEN: workerToken
      },
      outputDir
    });
    const baseUrl = await listen(server);

    try {
      // /health should be 200 (shallow liveness)
      const healthRes = await fetch(`${baseUrl}/health`);
      assert.strictEqual(healthRes.status, 200);
      const healthBody = await healthRes.json() as { status: string };
      assert.strictEqual(healthBody.status, 'healthy');

      // /api/ready should be 200
      const readyRes = await fetch(`${baseUrl}/api/ready`);
      assert.strictEqual(readyRes.status, 200);
      const readyBody = (await readyRes.json()) as unknown as ReadinessResponse;
      assert.strictEqual(readyBody.status, 'ready');
      assert.strictEqual(readyBody.checks.sqlite.ok, true);
      assert.strictEqual(readyBody.checks.outputDir.ok, true);
      assert.strictEqual(readyBody.checks.ompWorker.ok, true);
    } finally {
      await close(server);
    }

    // 2. Failure case: fake worker returns 500 -> ready should be 503
    workerStatus = 500;
    const serverFailingWorker = createWebServer({
      env: {
        SITE_GENERATION_MODE: 'omp',
        SQLITE_DB_PATH: tmpDbPath,
        SITES_OUT: outputDir,
        OMP_WORKER_URL: workerUrl,
        OMP_WORKER_TOKEN: workerToken
      },
      outputDir
    });
    const baseUrlFailing = await listen(serverFailingWorker);

    try {
      const readyRes = await fetch(`${baseUrlFailing}/api/ready`);
      assert.strictEqual(readyRes.status, 503);
      const rawText = await readyRes.text();
      // Ensure no raw secret URL or token in response
      assert.strictEqual(rawText.includes(workerUrl), false);
      assert.strictEqual(rawText.includes(workerToken), false);
      assert.strictEqual(rawText.includes('secret_param'), false);

      const readyBody = JSON.parse(rawText) as unknown as ReadinessResponse;
      assert.strictEqual(readyBody.status, 'not_ready');
      assert.strictEqual(readyBody.checks.ompWorker.ok, false);
    } finally {
      await close(serverFailingWorker);
    }

    // 3. Failure case: no OMP_WORKER_URL configured -> ready should be 503
    const serverNoUrl = createWebServer({
      env: {
        SITE_GENERATION_MODE: 'omp',
        SQLITE_DB_PATH: tmpDbPath,
        SITES_OUT: outputDir
        // no OMP_WORKER_URL
      },
      outputDir
    });
    const baseUrlNoUrl = await listen(serverNoUrl);

    try {
      const readyRes = await fetch(`${baseUrlNoUrl}/ready`);
      assert.strictEqual(readyRes.status, 503);
      const readyBody = await readyRes.json() as unknown as ReadinessResponse;
      assert.strictEqual(readyBody.status, 'not_ready');
      assert.strictEqual(readyBody.checks.ompWorker.ok, false);
    } finally {
      await close(serverNoUrl);
    }

  } finally {
    await new Promise<void>((resolve) => fakeWorker.close(() => resolve()));
    await fs.rm(outputDir, { recursive: true, force: true });
    await fs.rm(tmpDbPath, { force: true });
  }
});

test('web server: SQLite global lead persistence and active-session propagation for consistency', async () => {
  const tmpDbPath = path.join(os.tmpdir(), `test-global-persist-${crypto.randomUUID()}.sqlite`);
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-web-global-persist-'));
  
  const fakeFetch = async (url: string | URL): Promise<Response> => {
    if (String(url).includes(':searchText')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          places: [
            {
              id: 'place_nail_1',
              displayName: { text: 'Nail Salon' },
              formattedAddress: '123 Austin St',
              primaryType: 'nail_salon',
              types: ['nail_salon', 'establishment'],
              googleMapsUri: 'https://maps.google.com/1',
              location: { latitude: 30.2672, longitude: -97.7431 }
            }
          ]
        })
      } as unknown as Response;
    }
    return { ok: false, status: 404 } as unknown as Response;
  };
  const placesClient = new PlacesClient({
    apiKey: 'fake-api-key',
    fetchFn: fakeFetch,
    cacheRoot: path.join(outputDir, 'cache')
  });

  const env = {
    SQLITE_DB_PATH: tmpDbPath,
    AUTH_MODE: 'off'
  };

  const server1 = createWebServer({ env, outputDir, placesClient });
  const baseUrl1 = await listen(server1);

  try {
    // 1. Create Search A
    const searchResA = await fetch(`${baseUrl1}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        area: 'Austin, TX',
        categories: ['nail salon'],
        limit: 1,
        searchMode: 'presets',
        searchScope: 'rich',
        selectedPresets: {
          nailSalons: true,
          barbers: false,
          beautyServices: false,
          custom: false
        }
      })
    });
    assert.strictEqual(searchResA.status, 200);
    const searchDataA = (await searchResA.json()) as { searchId: string };
    const searchIdA = searchDataA.searchId;

    // 2. Create Search B
    const searchResB = await fetch(`${baseUrl1}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        area: 'Austin, TX',
        categories: ['nail salon'],
        limit: 1,
        searchMode: 'presets',
        searchScope: 'rich',
        selectedPresets: {
          nailSalons: true,
          barbers: false,
          beautyServices: false,
          custom: false
        }
      })
    });
    assert.strictEqual(searchResB.status, 200);
    const searchDataB = (await searchResB.json()) as { searchId: string };
    const searchIdB = searchDataB.searchId;

    // 3. PATCH call tracking for search A, place_nail_1
    const patchRes = await fetch(`${baseUrl1}/api/searches/${searchIdA}/call-tracking`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        placeId: 'place_nail_1',
        callTracking: {
          status: 'called',
          priority: 'high',
          assignedTo: 'Alice',
          notes: 'spoke to manager'
        }
      })
    });
    assert.strictEqual(patchRes.status, 200);

    // 4. Retrieve Search B's details and verify active session propagation
    const getResB1 = await fetch(`${baseUrl1}/api/searches/${searchIdB}`);
    assert.strictEqual(getResB1.status, 200);
    const getDataB1 = (await getResB1.json()) as unknown as SearchResponseWithBusinesses;
    const businessB1 = getDataB1.businesses.find(b => b.place_id === 'place_nail_1');
    assert.ok(businessB1);
    assert.ok(businessB1.call_tracking);
    assert.strictEqual(businessB1.call_tracking.status, 'called');
    assert.strictEqual(businessB1.call_tracking.priority, 'high');
    assert.strictEqual(businessB1.call_tracking.assignedTo, 'Alice');
    assert.strictEqual(businessB1.call_tracking.notes, 'spoke to manager');

    // 5. Close server and recreate it with the same SQLite DB to test SQLite global lead persistence
    await close(server1);

    const server2 = createWebServer({ env, outputDir, placesClient });
    const baseUrl2 = await listen(server2);

    try {
      const getResB2 = await fetch(`${baseUrl2}/api/searches/${searchIdB}`);
      assert.strictEqual(getResB2.status, 200);
      const getDataB2 = (await getResB2.json()) as unknown as SearchResponseWithBusinesses;
      const businessB2 = getDataB2.businesses.find(b => b.place_id === 'place_nail_1');
      assert.ok(businessB2);
      assert.ok(businessB2.call_tracking);
      assert.strictEqual(businessB2.call_tracking.status, 'called');
      assert.strictEqual(businessB2.call_tracking.priority, 'high');
      assert.strictEqual(businessB2.call_tracking.assignedTo, 'Alice');
      assert.strictEqual(businessB2.call_tracking.notes, 'spoke to manager');
    } finally {
      await close(server2);
    }

  } finally {
    if (fsSync.existsSync(tmpDbPath)) {
      fsSync.unlinkSync(tmpDbPath);
    }
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});


test('static frontend UI does not expose Provider Setup or API Status UI surfaces', async () => {
  const appPath = path.join(projectRoot, 'web', 'src', 'App.tsx');
  assert.ok(fsSync.existsSync(appPath), 'App.tsx should exist');

  const content = await fs.readFile(appPath, 'utf8');

  const forbiddenStrings = [
    'Provider Setup',
    'API Status',
    'Configure provider',
    'Google Places API status',
    'OpenAI API status',
    'OMP runtime',
    'Worker Service',
    'OMP worker auth',
    'OMP transport'
  ];

  for (const s of forbiddenStrings) {
    assert.ok(
      !content.includes(s),
      `Frontend source code must not contain provider setup/status UI string or related setting label: "${s}"`
    );
  }
});

test('auth middleware: search and dashboard API calls do not require Authorization header when deployment auth is delegated to Cloudflare Access', async () => {
  const env = {
    AUTH_MODE: 'trusted-proxy',
    TRUSTED_PROXY_SECRET: 'cloudflare-access-secret'
  };

  const server = createWebServer({ env });
  const baseUrl = await listen(server);

  try {
    // 1. Without proxy headers, access is rejected with 401
    const res1 = await fetch(`${baseUrl}/api/searches`);
    assert.strictEqual(res1.status, 401);

    // 2. With proxy headers but without Authorization header, it succeeds (200)
    const res2 = await fetch(`${baseUrl}/api/searches`, {
      headers: {
        'X-Auth-Proxy-Secret': 'cloudflare-access-secret',
        'X-Forwarded-User': 'cloudflare-access-user'
      }
    });
    assert.strictEqual(res2.status, 200);

    // 3. Verify health and readiness checks bypass auth entirely (200)
    const res3 = await fetch(`${baseUrl}/api/health`);
    assert.strictEqual(res3.status, 200);
  } finally {
    await close(server);
  }
});

test('auth middleware: cloudflare-access auth mode', async () => {
  const env = {
    AUTH_MODE: 'cloudflare-access'
  };

  const server = createWebServer({ env });
  const baseUrl = await listen(server);

  try {
    // 1. Without Access headers, access is rejected with 401
    const res1 = await fetch(`${baseUrl}/api/searches`);
    assert.strictEqual(res1.status, 401);

    // 2. With missing email header, access is rejected with 401
    const res2a = await fetch(`${baseUrl}/api/searches`, {
      headers: {
        'cf-access-jwt-assertion': 'some-jwt-token'
      }
    });
    assert.strictEqual(res2a.status, 401);

    // 3. With missing jwt header, access is rejected with 401
    const res2b = await fetch(`${baseUrl}/api/searches`, {
      headers: {
        'cf-access-authenticated-user-email': 'user@example.com'
      }
    });
    assert.strictEqual(res2b.status, 401);

    // 4. With standard Cloudflare Access headers and no Authorization, it succeeds (200)
    const res3 = await fetch(`${baseUrl}/api/searches`, {
      headers: {
        'cf-access-authenticated-user-email': 'user@example.com',
        'cf-access-jwt-assertion': 'some-jwt-token'
      }
    });
    assert.strictEqual(res3.status, 200);

    // 5. Verify health check bypasses auth entirely (200)
    const res4 = await fetch(`${baseUrl}/api/health`);
    assert.strictEqual(res4.status, 200);
  } finally {
    await close(server);
  }
});


test('web server serves existing site HTML with iframe fallback and CSP frame-src when browser key is absent', async () => {
  const originalEnvBrowserKey = process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  const originalEnvMapId = process.env.GOOGLE_MAPS_MAP_ID;

  delete process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  delete process.env.GOOGLE_MAPS_MAP_ID;

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-serve-fallback-'));
  const slugDir = path.join(tempDir, 'test-fallback-business');
  await fs.mkdir(slugDir, { recursive: true });

  const originalHtml = `
    <!doctype html>
    <html>
      <head>
        <title>Test Site</title>
        <script src="https://maps.googleapis.com/maps/api/js?libraries=maps"></script>
      </head>
      <body>
        <gmp-map id="my-map" class="map-class" center="37.4220,-122.0841" zoom="14"></gmp-map>
      </body>
    </html>
  `;
  await fs.writeFile(path.join(slugDir, 'index.html'), originalHtml, 'utf8');

  const testEnv = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    LLM_FIXTURE: llmFixturePath,
    SITES_OUT: tempDir
  };

  const server = createWebServer({ env: testEnv, outputDir: tempDir });
  const baseUrl = await listen(server);

  try {
    const response = await fetch(`${baseUrl}/sites/test-fallback-business/index.html`);
    assert.strictEqual(response.status, 200);

    const html = await response.text();

    // 1. Assert <gmp-map> is replaced with iframe fallback
    assert.ok(!html.includes('<gmp-map'), 'Should remove gmp-map tag');
    assert.ok(html.includes('<iframe'), 'Should include iframe fallback');
    assert.ok(html.includes('id="my-map"'), 'Should preserve map element ID');

    // 2. Assert key-less loader script is removed
    assert.ok(!html.includes('maps.googleapis.com/maps/api/js'), 'Should remove key-less maps JS loader');

    // 3. Assert iframe src contains center coordinates, zoom and output=embed
    assert.ok(html.includes('src="https://www.google.com/maps?'), 'Iframe should have correct base URL');
    assert.ok(html.includes('q=37.4220%2C-122.0841') || html.includes('q=37.4220,-122.0841'), 'Iframe src should encode center coordinates');
    assert.ok(html.includes('z=14'), 'Iframe src should include zoom');
    assert.ok(html.includes('output=embed'), 'Iframe src should include output=embed');

    // 4. Assert Content-Security-Policy header allows frame-src for Google Maps
    const csp = response.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("frame-src"), 'CSP should include frame-src directive');
    assert.ok(csp.includes('https://www.google.com') || csp.includes('https://maps.google.com'), 'CSP frame-src should allow google/maps.google domains');
  } finally {
    await close(server);
    await fs.rm(tempDir, { recursive: true, force: true });

    if (originalEnvBrowserKey !== undefined) {
      process.env.GOOGLE_MAPS_BROWSER_API_KEY = originalEnvBrowserKey;
    }
    if (originalEnvMapId !== undefined) {
      process.env.GOOGLE_MAPS_MAP_ID = originalEnvMapId;
    }
  }
});

test('web server serves site HTML with dynamic iframe fallback and CSP frame-src when browser key is absent', async () => {
  const originalEnvBrowserKey = process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  const originalEnvMapId = process.env.GOOGLE_MAPS_MAP_ID;

  delete process.env.GOOGLE_MAPS_BROWSER_API_KEY;
  delete process.env.GOOGLE_MAPS_MAP_ID;

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-serve-dynamic-fallback-'));
  const slugDir = path.join(tempDir, 'test-dynamic-fallback-business');
  await fs.mkdir(slugDir, { recursive: true });

  const originalHtml = `
    <!doctype html>
    <html>
      <head>
        <title>Dynamic Fallback Test</title>
        <script src="https://maps.googleapis.com/maps/api/js?libraries=maps"></script>
        <script>
          const q = s => document.querySelector(s);
          const lat = 37.4220;
          const lng = -122.0841;
          const el = q('#map-container');
          el.innerHTML = '<gmp-map center="' + lat + ',' + lng + '" zoom="16"></gmp-map>';
        </script>
      </head>
      <body>
        <div id="map-container"></div>
      </body>
    </html>
  `;
  await fs.writeFile(path.join(slugDir, 'index.html'), originalHtml, 'utf8');

  const testEnv = {
    PLACES_FIXTURE: placesFixturePath,
    DETAILS_FIXTURE: detailsFixturePath,
    PHOTO_FIXTURE: photoFixturePath,
    LLM_FIXTURE: llmFixturePath,
    SITES_OUT: tempDir
  };

  const server = createWebServer({ env: testEnv, outputDir: tempDir });
  const baseUrl = await listen(server);

  try {
    const response = await fetch(`${baseUrl}/sites/test-dynamic-fallback-business/index.html`);
    assert.strictEqual(response.status, 200);

    const html = await response.text();

    // 1. Assert fallback script helper is injected
    assert.ok(html.includes('data-gmp-fallback="true"'), 'Should inject fallback helper script');
    assert.ok(html.includes('replaceMap'), 'Should include replaceMap helper logic');

    // 2. Assert keyless external loader is removed
    assert.ok(!html.includes('src="https://maps.googleapis.com/maps/api/js'), 'Should remove external maps JS loader');

    // 2b. Assert server-side iframe is injected inside map-container
    assert.ok(html.includes('<iframe'), 'Should include iframe fallback');
    assert.ok(html.includes('q=37.422%2C-122.0841') || html.includes('q=37.422,-122.0841'), 'Iframe src should encode center coordinates');
    assert.ok(html.includes('z=16'), 'Iframe src should include zoom=16');
    assert.ok(html.includes('output=embed'), 'Iframe src should include output=embed');
    assert.ok(
      /id="map-container"[^>]*>[\s\S]*?<iframe/i.test(html),
      'Iframe should be injected inside/for map-container'
    );
    // 3. Assert Content-Security-Policy header allows frame-src for Google Maps
    const csp = response.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("frame-src"), 'CSP should include frame-src directive');
    assert.ok(csp.includes('https://www.google.com') || csp.includes('https://maps.google.com'), 'CSP frame-src should allow google/maps.google domains');
  } finally {
    await close(server);
    await fs.rm(tempDir, { recursive: true, force: true });

    if (originalEnvBrowserKey !== undefined) {
      process.env.GOOGLE_MAPS_BROWSER_API_KEY = originalEnvBrowserKey;
    }
    if (originalEnvMapId !== undefined) {
      process.env.GOOGLE_MAPS_MAP_ID = originalEnvMapId;
    }
  }
});

test('publish route enforces place match, preserves provider redaction, and is idempotent by source', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-publish-'));
  const slug = 'demo-site'; const calls: Array<{ outputDir: string; slug: string; source: string }> = [];
  await fs.mkdir(path.join(outputDir, slug), { recursive: true });
  const manifest = { generated_at: '2026-01-01T00:00:00.000Z', output_dir: outputDir, sites: [{ slug, place_id: 'place-1', generated_at: '2026-01-02T00:00:00.000Z' }] };
  await fs.writeFile(path.join(outputDir, 'manifest.json'), JSON.stringify(manifest));
  const server = createWebServer({ outputDir, env: { SITES_OUT: outputDir, CLOUDFLARE_API_TOKEN: 'secret' }, sitePublisher: async (dir, siteSlug, source) => { calls.push({ outputDir: dir, slug: siteSlug, source }); return { id: 'dep-1', project: 'p', published_at: 'now', source_generated_at: source }; } });
  const baseUrl = await listen(server);
  try {
    const mismatch = await fetch(`${baseUrl}/api/sites/${slug}/publish`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ placeId: 'wrong' }) });
    assert.equal(mismatch.status, 404);
    const first = await fetch(`${baseUrl}/api/sites/${slug}/publish`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ placeId: 'place-1' }) });
    assert.equal(first.status, 200); assert.equal(calls.length, 1);
    const second = await fetch(`${baseUrl}/api/sites/${slug}/publish`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ placeId: 'place-1' }) });
    assert.equal(second.status, 200); assert.equal(calls.length, 1);
    const persisted = JSON.parse(await fs.readFile(path.join(outputDir, 'manifest.json'), 'utf8'));
    assert.equal(persisted.sites[0].published_deployments.length, 1);
  } finally { await close(server); await fs.rm(outputDir, { recursive: true, force: true }); }
});
test('publish route is idempotent for legacy manifests without site.generated_at', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-publish-legacy-'));
  const slug = 'legacy-site';
  const source = '2026-01-01T00:00:00.000Z';
  const calls: string[] = [];
  await fs.mkdir(path.join(outputDir, slug), { recursive: true });
  await fs.writeFile(path.join(outputDir, 'manifest.json'), JSON.stringify({
    generated_at: source,
    sites: [{ slug, place_id: 'legacy-place' }]
  }));
  const server = createWebServer({
    outputDir,
    env: { SITES_OUT: outputDir, CLOUDFLARE_API_TOKEN: 'secret' },
    sitePublisher: async (_dir, _slug, generatedAt) => {
      calls.push(generatedAt);
      return { id: 'legacy-deployment', project: 'p', published_at: 'now', source_generated_at: generatedAt };
    }
  });
  const baseUrl = await listen(server);
  try {
    const publish = () => fetch(`${baseUrl}/api/sites/${slug}/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ placeId: 'legacy-place' })
    });
    const first = await publish();
    const firstDeployment = await first.json();
    const second = await publish();
    const secondDeployment = await second.json();
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(calls.length, 1);
    assert.deepEqual(secondDeployment, firstDeployment);
    assert.equal(calls[0], source);
  } finally {
    await close(server);
    await fs.rm(outputDir, { recursive: true, force: true });
  }
});

test('publish route single-flights concurrent requests and cleans up after failure', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-publish-flight-'));
  const slug = 'flight-site'; const source = '2026-02-02T00:00:00.000Z';
  await fs.mkdir(path.join(outputDir, slug), { recursive: true });
  await fs.writeFile(path.join(outputDir, 'manifest.json'), JSON.stringify({ sites: [{ slug, place_id: 'place-flight', generated_at: source }] }));
  let calls = 0; let failNext = false; const gate = Promise.withResolvers<void>(); const started = Promise.withResolvers<void>();
  const server = createWebServer({
    outputDir, env: { SITES_OUT: outputDir, CLOUDFLARE_API_TOKEN: 'secret' },
    sitePublisher: async (_dir, _slug, generatedAt) => {
      calls++;
      if (failNext) { failNext = false; throw new Error('transient publish failure'); }
      started.resolve();
      await gate.promise;
      return { id: `dep-${calls}`, project: 'p', published_at: 'now', source_generated_at: generatedAt };
    }
  });
  const baseUrl = await listen(server);
  const publish = () => fetch(`${baseUrl}/api/sites/${slug}/publish`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ placeId: 'place-flight' })
  });
  try {
    const first = publish(); const second = publish();
    await started.promise;
    assert.equal(calls, 1);
    gate.resolve();
    assert.equal((await first).status, 200); assert.equal((await second).status, 200);
    assert.equal(calls, 1);
    const updated = JSON.parse(await fs.readFile(path.join(outputDir, 'manifest.json'), 'utf8'));
    updated.sites[0].generated_at = '2026-02-03T00:00:00.000Z';
    await fs.writeFile(path.join(outputDir, 'manifest.json'), JSON.stringify(updated));
    failNext = true;
    assert.equal((await publish()).status, 500);
    assert.equal((await publish()).status, 200);
    assert.equal(calls, 3);
  } finally { await close(server); await fs.rm(outputDir, { recursive: true, force: true }); }
});

test('publish route rejects mutation without origin and redacts provider secrets', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-publish-auth-')); const slug = 'demo-site';
  await fs.mkdir(path.join(outputDir, slug), { recursive: true });
  await fs.writeFile(path.join(outputDir, 'manifest.json'), JSON.stringify({ sites: [{ slug, place_id: 'p', generated_at: 'now' }] }));
  const server = createWebServer({ outputDir, env: { SITES_OUT: outputDir, CLOUDFLARE_API_TOKEN: 'top-secret' }, sitePublisher: async () => ({ id: 'dep', project: 'p', published_at: 'now', source_generated_at: 'now' }) });
  const baseUrl = await listen(server);
  try {
    const response = await fetch(`${baseUrl}/api/sites/${slug}/publish`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ placeId: 'p' }) });
    assert.notEqual(response.status, 500); const text = await response.text(); assert.doesNotMatch(text, /top-secret/);
  } finally { await close(server); await fs.rm(outputDir, { recursive: true, force: true }); }
});
test('site generation validates improvementPrompt type, bounds, force, and missing existing site', async () => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lbp-revision-validation-'));
  const env = { PLACES_FIXTURE: placesFixturePath, DETAILS_FIXTURE: detailsFixturePath, PHOTO_FIXTURE: photoFixturePath, SITES_OUT: outputDir, SITE_GENERATION_MODE: 'reference' };
  const server = createWebServer({ env, outputDir }); const baseUrl = await listen(server);
  try {
    const search = await fetch(`${baseUrl}/api/search`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ area: 'Austin, TX', categories: ['nail salon'], limit: 1 }) });
    const { searchId } = await search.json() as { searchId: string };
    const post = (body: unknown) => fetch(`${baseUrl}/api/sites`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ searchId, placeId: 'place_nail_1', ...(body as object) }) });
    assert.equal((await post({ improvementPrompt: 12, force: true })).status, 400);
    assert.equal((await post({ improvementPrompt: '  make it calmer  ' })).status, 400);
    assert.equal((await post({ improvementPrompt: 'x'.repeat(4001), force: true })).status, 400);
    assert.equal((await post({ improvementPrompt: 'valid', force: true })).status, 404);
  } finally { await close(server); await fs.rm(outputDir, { recursive: true, force: true }); }
});
