import assert from 'node:assert/strict';
import test from 'node:test';
import type { PlacesClient } from '../src/client.js';
import type { DataStore } from '../src/data-store.js';
import { handoffProspect } from '../src/onboarding-handoff.js';
import type { ProspectPlace } from '../src/prospector.js';

const place = {
  place_id: 'p1',
  name: 'Canonical',
  primary_type: 'beauty_salon',
  category: 'salon',
} as unknown as ProspectPlace;
function deps(
  fetchFn: typeof fetch,
  searchBusinesses = [place],
  details: Record<string, unknown> = {
    displayName: { text: 'Reloaded' },
    websiteUri: 'https://canonical.example',
    nationalPhoneNumber: '+1555',
    formattedAddress: '1 Main',
    primaryType: 'barber_shop',
    secret: 'no',
  },
) {
  return {
    dataStore: {
      getSearch: () => ({ businesses: searchBusinesses }),
    } as unknown as DataStore,
    placesClient: { details: async () => details } as unknown as PlacesClient,
    config: {
      bookingApiUrl: 'https://booking.test/',
      bookingHandoffToken: 'secret-token',
    },
    fetchFn,
  };
}

test('handoff reloads canonical details and sends the exact allowlist', async () => {
  let request: RequestInit | undefined;
  const result = await handoffProspect(
    { searchId: 's1', placeId: 'p1' },
    deps(async (_url, init) => {
      request = init;
      return new Response(JSON.stringify({ engagementId: 'e1' }), { status: 201 });
    }),
  );
  assert.equal(result.status, 201);
  assert.deepEqual(JSON.parse(String(request?.body)), {
    placeId: 'p1',
    name: 'Reloaded',
    website: 'https://canonical.example',
    phone: '+1555',
    address: '1 Main',
    category: 'barber_shop',
  });
  assert.equal((request?.headers as Record<string, string>).authorization, 'Bearer secret-token');
  assert.equal(String(request?.body).includes('secret'), false);
});

test('omits absent optional fields rather than sending invalid empty strings', async () => {
  let request: RequestInit | undefined;
  const result = await handoffProspect(
    { searchId: 's1', placeId: 'p1' },
    deps(
      async (_url, init) => {
        request = init;
        return new Response(JSON.stringify({ engagementId: 'e1' }), { status: 201 });
      },
      [place],
      { displayName: { text: 'Reloaded' }, primaryType: 'barber_shop' },
    ),
  );
  assert.equal(result.status, 201);
  assert.deepEqual(JSON.parse(String(request?.body)), {
    placeId: 'p1',
    name: 'Reloaded',
    category: 'barber_shop',
  });
});

test('rejects foreign places, incomplete canonical data, and missing configuration', async () => {
  const fetchFn = async () => new Response('{}');
  assert.equal(
    (await handoffProspect({ searchId: 's1', placeId: 'p2' }, deps(fetchFn))).status,
    404,
  );
  const incomplete = { ...place, name: '', primary_type: '' } as unknown as ProspectPlace;
  assert.equal((await handoffProspect(
    { searchId: 's1', placeId: 'p1' },
    deps(fetchFn, [incomplete], {}),
  )).status, 422);
  assert.equal((await handoffProspect(
    { searchId: 's1', placeId: 'p1' },
    { ...deps(fetchFn), config: {} },
  )).status, 503);
});

test('propagates idempotent conflict and redacts provider failures', async () => {
  assert.equal((await handoffProspect(
    { searchId: 's1', placeId: 'p1' },
    deps(async () => new Response('{}', { status: 409 })),
  )).status, 409);
  assert.deepEqual((await handoffProspect(
    { searchId: 's1', placeId: 'p1' },
    deps(async () => { throw new Error('secret-token'); }),
  )).body, { error: 'Booking onboarding provider unavailable' });
});
