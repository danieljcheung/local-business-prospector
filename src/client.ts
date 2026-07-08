import fs from 'node:fs';
import { CacheManager } from './search-model.js';

export const PLACE_DETAILS_FIELD_MASK = 'id,displayName,formattedAddress,location,googleMapsUri,businessStatus,primaryType,types,nationalPhoneNumber,internationalPhoneNumber,websiteUri,rating,userRatingCount,regularOpeningHours,photos,reviews,reservable';

export type FetchFn = (url: string | URL, options?: RequestInit) => Promise<Response>;

export interface PlacesClientOptions {
  apiKey?: string;
  fixturePath?: string;
  detailsFixturePath?: string;
  photoFixturePath?: string;
  fetchFn?: FetchFn;
  cacheRoot?: string;
}

export interface SearchOptions {
  area: string;
  category: string;
  pageToken?: string | null;
  searchScope?: 'cheap' | 'rich';
  locationBias?: unknown;
  locationRestriction?: unknown;
  radiusMeters?: number;
}

export interface SearchResultPlace {
  id?: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  location?: { latitude?: number; longitude?: number } | { lat?: number; lng?: number } | null;
  googleMapsUri?: string;
  businessStatus?: string;
  primaryType?: string;
  types?: string[];
  nationalPhoneNumber?: string;
  internationalPhoneNumber?: string;
  websiteUri?: string;
  rating?: number;
  userRatingCount?: number;
  regularOpeningHours?: { weekdayDescriptions?: string[] };
  reservable?: boolean;
}

export interface SearchResponse {
  places?: SearchResultPlace[];
  nextPageToken?: string;
}

export interface DetailsOptions {
  placeId: string;
}

export interface PhotoMediaOptions {
  photoName: string;
  maxWidthPx?: number;
}

export class PlacesClient {
  apiKey?: string;
  fixturePath?: string;
  detailsFixturePath?: string;
  photoFixturePath?: string;
  fetch: FetchFn;
  cache: CacheManager;

  constructor({ apiKey, fixturePath, detailsFixturePath, photoFixturePath, fetchFn = globalThis.fetch, cacheRoot = 'out/cache' }: PlacesClientOptions = {}) {
    this.apiKey = apiKey;
    this.fixturePath = fixturePath;
    this.detailsFixturePath = detailsFixturePath;
    this.photoFixturePath = photoFixturePath;
    this.fetch = fetchFn;
    this.cache = new CacheManager(cacheRoot);
  }
  async geocode(address: string): Promise<{ latitude: number; longitude: number } | null> {
    if (!this.apiKey) {
      return null;
    }
    const cacheKey = `geocode:${address}`;
    const cached = this.cache.get<{ latitude: number; longitude: number }>('details', cacheKey, 604800000);
    if (cached) {
      return cached;
    }

    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&key=${encodeURIComponent(this.apiKey)}`;
    try {
      const response = await this.fetch(url);
      if (!response.ok) {
        return null;
      }
      const data = await response.json() as {
        status: string;
        results?: Array<{
          geometry?: {
            location?: {
              lat: number;
              lng: number;
            }
          }
        }>
      };
      if (data.status === 'OK' && data.results && data.results[0]?.geometry?.location) {
        const loc = data.results[0].geometry.location;
        const result = { latitude: loc.lat, longitude: loc.lng };
        this.cache.set('details', cacheKey, result, 604800000);
        return result;
      }
    } catch {
      // Ignore geocoding errors
    }
    return null;
  }

  async search(options: SearchOptions): Promise<SearchResponse> {
    const { area, category, pageToken, searchScope, locationBias, locationRestriction, radiusMeters } = options;
    const textQuery = `${category} in ${area}`;

    if (this.fixturePath) {
      if (!fs.existsSync(this.fixturePath)) {
        throw new Error(`Fixture file not found: ${this.fixturePath}`);
      }
      const data = JSON.parse(fs.readFileSync(this.fixturePath, 'utf8')) as Record<string, Array<{ token?: string; places?: SearchResultPlace[]; nextPageToken?: string }>>;
      const queryData = data[textQuery];
      if (queryData) {
        if (pageToken) {
          const page = queryData.find(p => p.token === pageToken);
          return page ? { places: page.places || [], nextPageToken: page.nextPageToken } : { places: [] };
        } else {
          const firstPage = queryData[0] || { places: [] };
          return { places: firstPage.places || [], nextPageToken: firstPage.nextPageToken };
        }
      }
      if (!this.apiKey) {
        return { places: [] };
      }
    }

    const cacheKey = JSON.stringify({
      textQuery,
      pageToken,
      searchScope,
      locationBias,
      locationRestriction,
      radiusMeters
    });

    const cached = this.cache.get<SearchResponse>('search', cacheKey, 86400000);
    if (cached) {
      return cached;
    }

    if (!this.apiKey) {
      throw new Error('GOOGLE_MAPS_API_KEY is required for live Places API requests.');
    }

    const url = 'https://places.googleapis.com/v1/places:searchText';
    const fieldMask = searchScope === 'cheap'
      ? 'places.id,places.displayName,places.formattedAddress,places.primaryType,places.types,places.googleMapsUri,nextPageToken'
      : [
          'places.id',
          'places.displayName',
          'places.formattedAddress',
          'places.location',
          'places.googleMapsUri',
          'places.businessStatus',
          'places.primaryType',
          'places.types',
          'places.nationalPhoneNumber',
          'places.internationalPhoneNumber',
          'places.websiteUri',
          'places.rating',
          'places.userRatingCount',
          'places.regularOpeningHours',
          'nextPageToken'
        ].join(',');

    const headers = {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': this.apiKey,
      'X-Goog-FieldMask': fieldMask
    };

    const body: Record<string, unknown> = {
      textQuery,
      pageSize: 20
    };

    if (pageToken) {
      body.pageToken = pageToken;
    }
    if (locationBias) {
      body.locationBias = locationBias;
    }
    if (locationRestriction) {
      body.locationRestriction = locationRestriction;
    }
    if (radiusMeters !== undefined && radiusMeters !== null) {
      if (!body.locationBias && !body.locationRestriction) {
        const center = await this.geocode(area);
        if (center) {
          body.locationBias = {
            circle: {
              center,
              radius: radiusMeters
            }
          };
        }
      }
    }

    const response = await this.fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Google Places API error (status ${response.status}): ${errorText}`);
    }

    const result = (await response.json()) as SearchResponse;
    this.cache.set('search', cacheKey, result, 86400000);
    return result;
  }

  async details({ placeId }: DetailsOptions): Promise<unknown> {
    if (this.detailsFixturePath) {
      if (!fs.existsSync(this.detailsFixturePath)) {
        throw new Error(`Details fixture file not found: ${this.detailsFixturePath}`);
      }
      const data = JSON.parse(fs.readFileSync(this.detailsFixturePath, 'utf8')) as Record<string, unknown>;
      if (Object.prototype.hasOwnProperty.call(data, placeId)) {
        return data[placeId];
      }
      if (!this.apiKey) {
        throw new Error(`Place Details fixture missing place id: ${placeId}`);
      }
    }

    const cacheKey = `details:${placeId}:${PLACE_DETAILS_FIELD_MASK}`;
    const cached = this.cache.get<unknown>('details', cacheKey, 604800000);
    if (cached) {
      return cached;
    }

    if (!this.apiKey) {
      throw new Error('GOOGLE_MAPS_API_KEY is required for live Places API requests.');
    }

    const url = `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}`;
    const response = await this.fetch(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': this.apiKey,
        'X-Goog-FieldMask': PLACE_DETAILS_FIELD_MASK
      }
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Google Places Details API error (status ${response.status}): ${errorText}`);
    }

    const result = await response.json();
    this.cache.set('details', cacheKey, result, 604800000);
    return result;
  }

  async photoMedia({ photoName, maxWidthPx = 1400 }: PhotoMediaOptions): Promise<unknown> {
    if (this.photoFixturePath) {
      if (!fs.existsSync(this.photoFixturePath)) {
        throw new Error(`Photo fixture file not found: ${this.photoFixturePath}`);
      }
      const data = JSON.parse(fs.readFileSync(this.photoFixturePath, 'utf8')) as Record<string, unknown>;
      if (Object.prototype.hasOwnProperty.call(data, photoName)) {
        return data[photoName];
      }
      if (!this.apiKey) {
        throw new Error(`Photo fixture missing photo name: ${photoName}`);
      }
    }

    const cacheKey = `photo:${photoName}:${maxWidthPx}`;
    const cached = this.cache.get<unknown>('photo', cacheKey, 21600000);
    if (cached) {
      return cached;
    }

    if (!this.apiKey) {
      throw new Error('GOOGLE_MAPS_API_KEY is required for live Places API requests.');
    }

    const url = `https://places.googleapis.com/v1/${photoName}/media?maxWidthPx=${encodeURIComponent(String(maxWidthPx))}&skipHttpRedirect=true&key=${encodeURIComponent(this.apiKey)}`;
    const response = await this.fetch(url, {
      method: 'GET'
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Google Place Photo API error (status ${response.status}): ${errorText}`);
    }

    const result = await response.json();
    this.cache.set('photo', cacheKey, result, 21600000);
    return result;
  }
}
