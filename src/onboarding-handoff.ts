import type { PlacesClient } from './client.js';
import type { DataStore } from './data-store.js';
import type { ProspectPlace } from './prospector.js';

export interface BookingHandoffConfig {
  bookingApiUrl?: string;
  bookingHandoffToken?: string;
}
export interface ProspectHandoffInput {
  searchId: string;
  placeId: string;
}
export interface ProspectHandoffResult {
  status: number;
  body: unknown;
}

function allowlisted(
  place: ProspectPlace,
  details: Record<string, unknown>,
): Record<string, string> {
  const displayName = details.displayName as { text?: string } | string | undefined;
  const name = typeof displayName === 'string' ? displayName : displayName?.text;
  const fields = {
    placeId: place.place_id,
    name: name || place.name || '',
    website: typeof details.websiteUri === 'string' ? details.websiteUri : '',
    phone: typeof details.nationalPhoneNumber === 'string' ? details.nationalPhoneNumber : '',
    address: typeof details.formattedAddress === 'string' ? details.formattedAddress : '',
    category: typeof details.primaryType === 'string'
      ? details.primaryType
      : (place.primary_type || ''),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value.trim() !== ''));
}

export async function handoffProspect(
  input: ProspectHandoffInput,
  deps: {
    dataStore: DataStore;
    placesClient: PlacesClient;
    config: BookingHandoffConfig;
    fetchFn?: typeof fetch;
  },
): Promise<ProspectHandoffResult> {
  const { searchId, placeId } = input;
  if (!/^[A-Za-z0-9_-]+$/.test(searchId) || !placeId.trim()) {
    return { status: 400, body: { error: 'Invalid searchId or placeId' } };
  }
  const base = deps.config.bookingApiUrl?.trim().replace(/\/$/, '');
  const token = deps.config.bookingHandoffToken || '';
  if (!base || !token) {
    return { status: 503, body: { error: 'Booking onboarding is not configured' } };
  }
  const search = deps.dataStore.getSearch(searchId);
  const place = (search?.businesses as ProspectPlace[] | undefined)
    ?.find((candidate) => candidate.place_id === placeId);
  if (!place) return { status: 404, body: { error: 'Place not found in search' } };

  let details: Record<string, unknown>;
  try {
    details = await deps.placesClient.details({ placeId }) as Record<string, unknown>;
  } catch {
    return { status: 502, body: { error: 'Booking onboarding provider unavailable' } };
  }
  const payload = allowlisted(place, details || {});
  if (!payload.name || !payload.category) {
    return { status: 422, body: { error: 'Canonical business name and category are required' } };
  }
  const response = await (deps.fetchFn || fetch)(
    `${base}/v1/internal/onboarding/from-prospect`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    },
  ).catch(() => null);
  if (!response) {
    return { status: 502, body: { error: 'Booking onboarding provider unavailable' } };
  }
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // A successful booking handoff must still return its versioned JSON response.
  }
  if (response.ok || response.status === 409) return { status: response.status, body };
  if (response.status === 400 || response.status === 422) {
    return { status: 422, body: { error: 'Prospect data was not accepted' } };
  }
  return { status: 502, body: { error: 'Booking onboarding provider unavailable' } };
}
