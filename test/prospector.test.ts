import test from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { DEFAULT_CATEGORIES, normalizeSearchInput, parseCliArgs, validateCliArgs } from '../src/cli.js';
import { PLACE_DETAILS_FIELD_MASK, PlacesClient } from '../src/client.js';
import { runProspecting } from '../src/prospector.js';
import { type ProspectPlace } from '../src/prospector.js';
import { toCsv, escapeCsvField } from '../src/exporter.js';
import { type Place } from '../src/exporter.js';
import {
  normalizeAndExpandCategories,
  computeDuplicateAndChainHints,
  calculateLeadScore,
  analyzeWebsiteAndBooking
} from '../src/search-model.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = __dirname.includes('dist')
  ? path.resolve(__dirname, '..', '..')
  : path.resolve(__dirname, '..');
const fixturePath = path.join(projectRoot, 'test', 'fixtures', 'places.json');

test('CLI Argument Parsing & Validation', () => {
  const normalizedDefaults = normalizeSearchInput({ area: ' Austin, TX ' });
  assert.strictEqual(normalizedDefaults.area, 'Austin, TX');
  assert.deepStrictEqual(normalizedDefaults.categories, DEFAULT_CATEGORIES);
  assert.strictEqual(normalizedDefaults.limit, 60);

  const defaults = parseCliArgs(['-a', 'Austin, TX']);
  validateCliArgs(defaults);
  assert.strictEqual(defaults.area, 'Austin, TX');
  assert.deepStrictEqual(defaults.category, ['nail salon', 'barber shop']);
  assert.strictEqual(defaults.format, 'csv');
  assert.strictEqual(defaults.limit, 60);

  assert.throws(() => normalizeSearchInput({ area: '   ' }), { message: 'Missing required area' });
  assert.throws(() => validateCliArgs(parseCliArgs([])), { message: 'Missing required area' });
  assert.throws(() => normalizeSearchInput({ area: 'Austin, TX', categories: ['   '] }), { message: 'At least one category is required' });

  const invalidFormat = parseCliArgs(['-a', 'Austin, TX', '-f', 'xml']);
  assert.throws(() => validateCliArgs(invalidFormat), /Invalid format: must be \"csv\" or \"json\"/);

  const invalidLimit = parseCliArgs(['-a', 'Austin, TX', '-l', 'abc']);
  assert.throws(() => validateCliArgs(invalidLimit), { message: 'Invalid limit: must be an integer from 1 to 60' });
  const partialLimit = parseCliArgs(['-a', 'Austin, TX', '-l', '10abc']);
  assert.throws(() => validateCliArgs(partialLimit), { message: 'Invalid limit: must be an integer from 1 to 60' });
  const negativeLimit = parseCliArgs(['-a', 'Austin, TX', '--limit=-5']);
  assert.throws(() => validateCliArgs(negativeLimit), { message: 'Invalid limit: must be an integer from 1 to 60' });
  const overLimit = parseCliArgs(['-a', 'Austin, TX', '--limit=61']);
  assert.throws(() => validateCliArgs(overLimit), { message: 'Invalid limit: must be an integer from 1 to 60' });

  const customCategories = parseCliArgs(['-a', 'Austin, TX', '-c', ' spa ', '-c', 'salon']);
  validateCliArgs(customCategories);
  assert.deepStrictEqual(customCategories.category, ['spa', 'salon']);
});

test('Places API Client Request Construction', async () => {
  const apiKey = 'test-api-key';
  let calledUrl = '';
  let calledOptions: RequestInit & { headers?: Record<string, string>; body?: string } = {};
  const cacheRoot = path.join(os.tmpdir(), `lbp-client-test-${process.pid}-${Date.now()}`);

  const fakeFetch = async (url: string | URL, options?: RequestInit): Promise<Response> => {
    calledUrl = String(url);
    calledOptions = (options || {}) as RequestInit & { headers?: Record<string, string>; body?: string };
    return {
      ok: true,
      status: 200,
      text: async () => '[]',
      json: async () => ({ places: [], nextPageToken: null })
    } as unknown as Response;
  };

  const client = new PlacesClient({
    apiKey,
    fetchFn: fakeFetch,
    cacheRoot
  });

  await client.search({
    area: 'Austin, TX',
    category: 'nail salon',
    pageToken: 'page-token-123'
  });

  assert.strictEqual(calledUrl, 'https://places.googleapis.com/v1/places:searchText');
  assert.strictEqual(calledOptions.method, 'POST');
  assert.strictEqual(calledOptions.headers?.['X-Goog-Api-Key'], 'test-api-key');
  assert.ok(calledOptions.headers?.['X-Goog-FieldMask'].includes('places.id'));
  assert.ok(calledOptions.headers?.['X-Goog-FieldMask'].includes('nextPageToken'));

  const body = JSON.parse(calledOptions.body || '{}') as Record<string, unknown>;
  assert.strictEqual(body.textQuery, 'nail salon in Austin, TX');
  assert.strictEqual(body.pageSize, 20);
  assert.strictEqual(body.pageToken, 'page-token-123');

  let detailsUrl = '';
  let detailsOptions: RequestInit & { headers?: Record<string, string> } = {};
  const detailsClient = new PlacesClient({
    apiKey,
    fetchFn: async (url: string | URL, options?: RequestInit): Promise<Response> => {
      detailsUrl = String(url);
      detailsOptions = (options || {}) as RequestInit & { headers?: Record<string, string> };
      return { ok: true, status: 200, json: async () => ({ id: 'place_nail_1' }) } as unknown as Response;
    },
    cacheRoot
  });
  await detailsClient.details({ placeId: 'place_nail_1' });
  assert.strictEqual(detailsUrl, 'https://places.googleapis.com/v1/places/place_nail_1');
  assert.strictEqual(detailsOptions.method, 'GET');
  assert.strictEqual(detailsOptions.headers?.['X-Goog-Api-Key'], 'test-api-key');
  assert.strictEqual(detailsOptions.headers?.['X-Goog-FieldMask'], PLACE_DETAILS_FIELD_MASK);
  assert.ok(PLACE_DETAILS_FIELD_MASK.includes('reviews'));
  assert.ok(PLACE_DETAILS_FIELD_MASK.includes('photos'));

  let photoUrl = '';
  let photoOptions: RequestInit & { headers?: Record<string, string> } = {};
  const photoClient = new PlacesClient({
    apiKey,
    fetchFn: async (url: string | URL, options?: RequestInit): Promise<Response> => {
      photoUrl = String(url);
      photoOptions = (options || {}) as RequestInit & { headers?: Record<string, string> };
      return { ok: true, status: 200, json: async () => ({ photoUri: 'https://lh3.googleusercontent.com/test-photo' }) } as unknown as Response;
    },
    cacheRoot
  });
  await photoClient.photoMedia({ photoName: 'places/place_nail_1/photos/photo_1' });
  assert.ok(photoUrl.includes('/media'));
  assert.ok(photoUrl.includes('maxWidthPx=1400'));
  assert.ok(photoUrl.includes('skipHttpRedirect=true'));
  assert.ok(photoUrl.includes('key=test-api-key'));
  assert.strictEqual(photoOptions.headers?.['X-Goog-Api-Key'], undefined);
});

test('Places Client Fixture Mode Pagination', async () => {
  const client = new PlacesClient({
    fixturePath
  });

  const page1 = await client.search({
    area: 'Austin, TX',
    category: 'nail salon'
  });
  assert.strictEqual(page1.nextPageToken, 'token_nail_page_2');
  assert.ok(page1.places);
  assert.strictEqual(page1.places.length, 2);
  assert.strictEqual(page1.places[0].id, 'place_nail_1');

  const page2 = await client.search({
    area: 'Austin, TX',
    category: 'nail salon',
    pageToken: 'token_nail_page_2'
  });
  assert.strictEqual(page2.nextPageToken, null);
  assert.ok(page2.places);
  assert.strictEqual(page2.places.length, 1);
  assert.strictEqual(page2.places[0].id, 'place_nail_3');
});

test('Deduplication & Category Merging & Limit', async () => {
  const client = new PlacesClient({
    fixturePath
  });

  const places = await runProspecting({
    area: 'Austin, TX',
    categories: ['nail salon', 'barber shop'],
    limit: 60,
    client
  });

  const placeNail1 = places.find(p => p.place_id === 'place_nail_1');
  assert.ok(placeNail1);
  assert.strictEqual(placeNail1.category, 'barber shop; nail salon');
  assert.strictEqual(places.length, 5);

  const limitedPlaces = await runProspecting({
    area: 'Austin, TX',
    categories: ['nail salon'],
    limit: 1,
    client
  });
  assert.strictEqual(limitedPlaces.length, 1);
  assert.strictEqual(limitedPlaces[0].place_id, 'place_nail_1');
});

test('Missing Website Detection', async () => {
  const client = new PlacesClient({
    fixturePath
  });

  const places = await runProspecting({
    area: 'Austin, TX',
    categories: ['nail salon'],
    limit: 60,
    client
  });

  const placeNail2 = places.find(p => p.place_id === 'place_nail_2');
  assert.ok(placeNail2);
  assert.strictEqual(placeNail2.has_website, false);
  assert.strictEqual(placeNail2.website, '');

  const placeNail1 = places.find(p => p.place_id === 'place_nail_1');
  assert.ok(placeNail1);
  assert.strictEqual(placeNail1.has_website, true);
  assert.strictEqual(placeNail1.website, 'https://austinnailspa.example.com');
});

test('Coordinate Mapping in runProspecting', async () => {
  // 1. Verify it loads coordinates from the actual fixture file
  const fixtureClient = new PlacesClient({
    fixturePath
  });
  const fixturePlaces = await runProspecting({
    area: 'Austin, TX',
    categories: ['nail salon'],
    limit: 60,
    client: fixtureClient
  });
  const placeNail1 = fixturePlaces.find(p => p.place_id === 'place_nail_1');
  assert.ok(placeNail1);
  assert.strictEqual(placeNail1.latitude, 30.2672);
  assert.strictEqual(placeNail1.longitude, -97.7431);

  // 2. Verify robust handling of invalid, alternative, or missing coordinates
  const mockClient = new PlacesClient({ apiKey: 'dummy-key' });
  mockClient.search = async () => {
    return {
      places: [
        {
          id: 'place_valid_coords',
          displayName: { text: 'Valid Coordinates Business' },
          location: { latitude: 30.2672, longitude: -97.7431 },
          businessStatus: 'OPERATIONAL',
        },
        {
          id: 'place_valid_coords_alt',
          displayName: { text: 'Valid Lat/Lng Business' },
          location: { lat: 30.2682, lng: -97.7421 },
          businessStatus: 'OPERATIONAL',
        },
        {
          id: 'place_missing_coords',
          displayName: { text: 'Missing Coordinates Business' },
          location: null,
          businessStatus: 'OPERATIONAL',
        },
        {
          id: 'place_empty_location',
          displayName: { text: 'Empty Location Business' },
          location: {},
          businessStatus: 'OPERATIONAL',
        },
        {
          id: 'place_invalid_coords_type',
          displayName: { text: 'Invalid Coords Type Business' },
          location: { latitude: 'invalid_lat' as any, longitude: -97.7431 },
          businessStatus: 'OPERATIONAL',
        },
        {
          id: 'place_non_finite_coords',
          displayName: { text: 'Non-Finite Coords Business' },
          location: { latitude: NaN, longitude: Infinity },
          businessStatus: 'OPERATIONAL',
        }
      ]
    };
  };

  const prospects = await runProspecting({
    area: 'Austin, TX',
    categories: ['nail salon'],
    limit: 10,
    client: mockClient
  });

  const placeValid = prospects.find(p => p.place_id === 'place_valid_coords');
  assert.ok(placeValid);
  assert.strictEqual(placeValid.latitude, 30.2672);
  assert.strictEqual(placeValid.longitude, -97.7431);

  const placeValidAlt = prospects.find(p => p.place_id === 'place_valid_coords_alt');
  assert.ok(placeValidAlt);
  assert.strictEqual(placeValidAlt.latitude, 30.2682);
  assert.strictEqual(placeValidAlt.longitude, -97.7421);

  const placeMissing = prospects.find(p => p.place_id === 'place_missing_coords');
  assert.ok(placeMissing);
  assert.strictEqual(placeMissing.latitude, undefined);
  assert.strictEqual(placeMissing.longitude, undefined);

  const placeEmpty = prospects.find(p => p.place_id === 'place_empty_location');
  assert.ok(placeEmpty);
  assert.strictEqual(placeEmpty.latitude, undefined);
  assert.strictEqual(placeEmpty.longitude, undefined);

  const placeInvalidType = prospects.find(p => p.place_id === 'place_invalid_coords_type');
  assert.ok(placeInvalidType);
  assert.strictEqual(placeInvalidType.latitude, undefined);
  assert.strictEqual(placeInvalidType.longitude, -97.7431);

  const placeNonFinite = prospects.find(p => p.place_id === 'place_non_finite_coords');
  assert.ok(placeNonFinite);
  assert.strictEqual(placeNonFinite.latitude, undefined);
  assert.strictEqual(placeNonFinite.longitude, undefined);
});

test('CSV Escaping and Formatting', () => {
  assert.strictEqual(escapeCsvField('hello'), 'hello');
  assert.strictEqual(escapeCsvField('hello, world'), '"hello, world"');
  assert.strictEqual(escapeCsvField('hello "world"'), '"hello ""world"""');
  assert.strictEqual(escapeCsvField('line1\nline2'), '"line1\nline2"');
  assert.strictEqual(escapeCsvField(4.5), '4.5');
  assert.strictEqual(escapeCsvField(null), '');

  const samplePlaces: Place[] = [
    {
      category: 'barber shop',
      name: 'The "Gentleman\'s" Lounge, LLC',
      has_website: true,
      website: 'https://gentlemenslounge.example.com',
      phone: '(512) 555-0500',
      international_phone: '+1 512-555-0500',
      address: '101 Barber Lane, Suite A\nAustin, TX 78701',
      rating: 4.2,
      user_rating_count: 15,
      business_status: 'OPERATIONAL',
      primary_type: 'barber_shop',
      google_maps_uri: 'https://maps.google.com/?cid=5',
      place_id: 'place_barber_2',
      types: 'barber_shop, establishment',
      weekday_hours: 'Thursday: 9:00 AM – 5:00 PM'
    }
  ];

  const csv = toCsv(samplePlaces);
  const lines = csv.trim().split('\n');
  const header = lines[0];
  assert.strictEqual(header, 'category,name,has_website,website,phone,international_phone,address,rating,user_rating_count,business_status,primary_type,google_maps_uri,place_id,types,weekday_hours');

  assert.ok(csv.includes('"The ""Gentleman\'s"" Lounge, LLC"'));
  assert.ok(csv.includes('"101 Barber Lane, Suite A\nAustin, TX 78701"'));
});

test('normalizeAndExpandCategories expands presets and custom categories', () => {
  // Test preset expansions
  assert.deepStrictEqual(
    normalizeAndExpandCategories(['nail salons']),
    ['nail salon', 'manicure', 'pedicure', 'beauty salon']
  );
  assert.deepStrictEqual(
    normalizeAndExpandCategories(['barbers']),
    ['barber shop', 'barber', "men's haircut", 'hair salon']
  );
  assert.deepStrictEqual(
    normalizeAndExpandCategories(['beauty services']),
    ['beauty salon', 'spa', 'lash studio', 'brow studio']
  );

  // Test custom category splitting and trimming
  assert.deepStrictEqual(
    normalizeAndExpandCategories(undefined, 'customA , customB,customA'),
    ['customa', 'customb']
  );

  // Test combined presets and custom categories
  assert.deepStrictEqual(
    normalizeAndExpandCategories(['barbers'], 'customX, barber'),
    ['barber shop', 'barber', "men's haircut", 'hair salon', 'customx']
  );

  // Test empty/default fallback
  assert.deepStrictEqual(
    normalizeAndExpandCategories([], ' '),
    ['nail salon', 'barber shop']
  );
});

test('PlacesClient search handles cheap search scope field mask', async () => {
  const apiKey = 'test-api-key';
  let calledUrl = '';
  let calledOptions: RequestInit & { headers?: Record<string, string>; body?: string } = {};
  const cacheRoot = path.join(os.tmpdir(), `lbp-cheap-test-${process.pid}-${Date.now()}`);

  const fakeFetch = async (url: string | URL, options?: RequestInit): Promise<Response> => {
    calledUrl = String(url);
    calledOptions = (options || {}) as RequestInit & { headers?: Record<string, string>; body?: string };
    return {
      ok: true,
      status: 200,
      json: async () => ({ places: [], nextPageToken: null })
    } as unknown as Response;
  };

  const client = new PlacesClient({ apiKey, fetchFn: fakeFetch, cacheRoot });

  // Test cheap scope
  await client.search({
    area: 'Austin, TX',
    category: 'nail salon',
    searchScope: 'cheap'
  });

  assert.strictEqual(calledOptions.headers?.['X-Goog-FieldMask'], 'places.id,places.displayName,places.formattedAddress,places.primaryType,places.types,places.googleMapsUri,nextPageToken');

  // Test rich/default scope
  await client.search({
    area: 'Austin, TX',
    category: 'nail salon',
    searchScope: 'rich'
  });

  assert.ok(calledOptions.headers?.['X-Goog-FieldMask'].includes('places.location'));
  assert.ok(calledOptions.headers?.['X-Goog-FieldMask'].includes('places.websiteUri'));
});

test('computeDuplicateAndChainHints detects chains and duplicate entries', () => {
  const businesses = [
    {
      place_id: 'p1',
      name: 'Zen Spa',
      phone: '5125550100',
      website: 'https://zenspa.com',
      address: '123 Main St',
      category: 'spa'
    },
    {
      place_id: 'p2',
      name: 'Zen Spa',
      phone: '5125550200',
      website: 'https://zenspa2.com',
      address: '456 Oak St',
      category: 'spa'
    },
    {
      place_id: 'p3',
      name: 'Supercuts West',
      phone: '5125550300',
      website: 'https://supercuts.com',
      address: '789 Pine St',
      category: 'barber'
    },
    {
      place_id: 'p4',
      name: 'Independent Barber',
      phone: '5125550100',
      website: 'https://indiebarber.com',
      address: '999 Maple St',
      category: 'barber'
    },
    {
      place_id: 'p5',
      name: 'Another Barber',
      phone: '5125550500',
      website: 'https://zenspa.com',
      address: '888 Birch St',
      category: 'barber'
    }
  ] as unknown as ProspectPlace[];

  computeDuplicateAndChainHints(businesses);

  assert.strictEqual(businesses[0].chain_hint, true);
  assert.strictEqual(businesses[1].chain_hint, true);
  assert.strictEqual(businesses[2].chain_hint, true);
  assert.strictEqual(businesses[3].duplicate_hint, true);
  assert.strictEqual(businesses[4].duplicate_hint, true);
  assert.strictEqual(businesses[0].duplicate_hint, false);
});

test('calculateLeadScore computes correct scores, fit, and readiness states', () => {
  const b1 = {
    place_id: 'p1',
    name: 'Test Business',
    address: '123 Main St',
    has_website: false,
    rating: 4.5,
    user_rating_count: 20,
    phone: '5125550100',
    business_status: 'OPERATIONAL',
    photo_count: 5,
    details_loaded: true
  } as unknown as ProspectPlace;
  const generated = new Set<string>();

  calculateLeadScore(b1, generated);

  assert.strictEqual(b1.lead_score, 100);
  assert.strictEqual(b1.prospect_fit, 'Good');
  assert.strictEqual(b1.generation_readiness, 'ready');
  assert.ok(b1.lead_score_reasons?.some((r: string) => r.includes('Missing website')));
  assert.ok(b1.lead_score_reasons?.some((r: string) => r.includes('High Google rating')));

  const b2 = {
    place_id: 'p2',
    name: 'Closed Chain',
    address: '456 Oak St',
    has_website: true,
    rating: 2.5,
    user_rating_count: 5,
    phone: '',
    business_status: 'CLOSED',
    chain_hint: true,
    details_loaded: true
  } as unknown as ProspectPlace;

  calculateLeadScore(b2, generated);
  assert.strictEqual(b2.lead_score, 0);
  assert.strictEqual(b2.prospect_fit, 'Poor');
  assert.ok(b2.lead_score_penalties?.some((p: string) => p.includes('closed')));
  assert.ok(b2.lead_score_penalties?.some((p: string) => p.includes('No contact phone')));
  assert.ok(b2.lead_score_penalties?.some((p: string) => p.includes('Low rating')));
  assert.ok(b2.lead_score_penalties?.some((p: string) => p.includes('chain')));

  const b3 = {
    place_id: 'p3',
    name: 'No details business',
    details_loaded: false
  } as unknown as ProspectPlace;
  calculateLeadScore(b3, generated);
  assert.strictEqual(b3.generation_readiness, 'no_details');

  const b4 = {
    place_id: 'p4',
    name: '',
    address: 'Some address',
    details_loaded: true
  } as unknown as ProspectPlace;
  calculateLeadScore(b4, generated);
  assert.strictEqual(b4.generation_readiness, 'incomplete');
});

test('Website Analyzer and Details Field Mask for Booking Services & Reservable', () => {
  // Test Setmore => booking_service: 'Setmore', website_type: 'Booking service'
  const setmoreRes = analyzeWebsiteAndBooking('https://salon.setmore.com/booking');
  assert.strictEqual(setmoreRes.bookingService, 'Setmore');
  assert.strictEqual(setmoreRes.websiteType, 'Booking service');

  const notSetmoreRes = analyzeWebsiteAndBooking('https://notsetmore.com/?next=setmore.com');
  assert.strictEqual(notSetmoreRes.bookingService, 'None');
  assert.strictEqual(notSetmoreRes.websiteType, 'Custom website');

  const squireRes = analyzeWebsiteAndBooking('https://getsquire.com/discover/barbershop/squire-barbershop-seattle');
  assert.strictEqual(squireRes.bookingService, 'Squire');
  assert.strictEqual(squireRes.websiteType, 'Booking service');

  // Test Facebook => website_type: 'Social profile'
  const fbRes = analyzeWebsiteAndBooking('https://facebook.com/salon');
  assert.strictEqual(fbRes.bookingService, 'None');
  assert.strictEqual(fbRes.websiteType, 'Social profile');

  // Test details field mask assertion for 'reservable'
  assert.ok(PLACE_DETAILS_FIELD_MASK.includes('reservable'), 'PLACE_DETAILS_FIELD_MASK must contain reservable');
});
