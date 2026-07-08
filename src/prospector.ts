import { PlacesClient } from './client.js';
import { computeDuplicateAndChainHints, calculateLeadScore, analyzeWebsiteAndBooking } from './search-model.js';

export interface ProspectingOptions {
  area: string;
  categories: string[];
  limit: number;
  client: PlacesClient;
  searchScope?: 'cheap' | 'rich';
  radiusMeters?: number;
  locationBias?: unknown;
  locationRestriction?: unknown;
  pageTokenByQuery?: Record<string, string>;
  outNextPageTokens?: Record<string, string | null>;
  generatedPlaceIds?: Set<string>;
}

export interface ProspectPlace {
  category: string;
  name: string;
  has_website: boolean;
  website: string;
  phone: string;
  international_phone: string;
  address: string;
  rating: number | string;
  user_rating_count: number | string;
  business_status: string;
  primary_type: string;
  google_maps_uri: string;
  place_id: string;
  types: string;
  weekday_hours: string;

  // Extended fields
  matched_queries?: string;
  details_loaded?: boolean;
  lead_score?: number;
  lead_score_reasons?: string[];
  lead_score_penalties?: string[];
  prospect_fit?: string;
  generation_readiness?: string;
  duplicate_hint?: boolean;
  chain_hint?: boolean;
  has_phone?: boolean;
  has_photos?: boolean;
  review_count?: number;
  photo_count?: number;
  search_tokens?: string[];
  booking_service?: string;
  website_type?: string;
  reservable?: boolean;
  latitude?: number;
  longitude?: number;
  call_tracking?: {
    status: 'not_called' | 'queued' | 'called' | 'follow_up' | 'interested' | 'not_interested' | 'do_not_call';
    priority?: 'low' | 'medium' | 'high' | null;
    assignedTo?: string | null;
    notes?: string | null;
    updatedAt: string;
  };
}

interface PlaceMapItem {
  place: {
    id?: string;
    displayName?: { text?: string };
    websiteUri?: string;
    nationalPhoneNumber?: string;
    internationalPhoneNumber?: string;
    formattedAddress?: string;
    rating?: number;
    userRatingCount?: number;
    businessStatus?: string;
    primaryType?: string;
    googleMapsUri?: string;
    types?: string[];
    regularOpeningHours?: { weekdayDescriptions?: string[] };
    photos?: unknown[];
    reservable?: boolean;
    location?: { latitude?: number; longitude?: number } | { lat?: number; lng?: number } | null;
  };
  categories: Set<string>;
  tokens: Set<string>;
}

export async function runProspecting(options: ProspectingOptions): Promise<ProspectPlace[]> {
  const {
    area,
    categories,
    limit,
    client,
    searchScope,
    radiusMeters,
    locationBias,
    locationRestriction,
    pageTokenByQuery,
    outNextPageTokens,
    generatedPlaceIds
  } = options;

  const placeMap = new Map<string, PlaceMapItem>();

  if (pageTokenByQuery) {
    // Web pagination mode: retrieve one page per category
    for (const category of categories) {
      const pageToken = pageTokenByQuery[category] || null;
      const response = await client.search({
        area,
        category,
        pageToken,
        searchScope,
        radiusMeters,
        locationBias,
        locationRestriction
      });
      if (outNextPageTokens) {
        outNextPageTokens[category] = response.nextPageToken || null;
      }
      const places = response.places || [];
      for (const place of places) {
        const id = place.id;
        if (!id) continue;
        const existing = placeMap.get(id);
        const tokenVal = pageToken || '';
        if (!existing) {
          placeMap.set(id, {
            place,
            categories: new Set([category]),
            tokens: new Set([tokenVal])
          });
        } else {
          existing.categories.add(category);
          existing.tokens.add(tokenVal);
        }
      }
    }
  } else {
    // CLI mode / full loop mode
    for (const category of categories) {
      let pageToken: string | null = null;
      let remaining = limit;

      while (remaining > 0) {
        const response = await client.search({
          area,
          category,
          pageToken,
          searchScope,
          radiusMeters,
          locationBias,
          locationRestriction
        });
        let places = response.places || [];
        if (places.length === 0) {
          break;
        }

        if (places.length > remaining) {
          places = places.slice(0, remaining);
        }

        for (const place of places) {
          const id = place.id;
          if (!id) continue;

          const existing = placeMap.get(id);
          const tokenVal = pageToken || '';
          if (!existing) {
            placeMap.set(id, {
              place,
              categories: new Set([category]),
              tokens: new Set([tokenVal])
            });
          } else {
            existing.categories.add(category);
            existing.tokens.add(tokenVal);
          }
        }

        remaining -= places.length;
        pageToken = response.nextPageToken || null;
        if (outNextPageTokens) {
          outNextPageTokens[category] = pageToken;
        }
        if (!pageToken) {
          break;
        }
      }
    }
  }

  const normalizedPlaces: ProspectPlace[] = [];
  for (const [id, item] of placeMap.entries()) {
    const { place, categories: itemCategories, tokens: itemTokens } = item;

    const reviewCount = place.userRatingCount !== undefined && place.userRatingCount !== null ? Number(place.userRatingCount) : 0;
    const photoCount = Array.isArray(place.photos) ? place.photos.length : 0;
    const { bookingService, websiteType } = analyzeWebsiteAndBooking(place.websiteUri || '');

    const normalizedPlace: ProspectPlace = {
      category: Array.from(itemCategories).sort().join('; '),
      name: place.displayName?.text || '',
      has_website: Boolean(place.websiteUri),
      website: place.websiteUri || '',
      phone: place.nationalPhoneNumber || '',
      international_phone: place.internationalPhoneNumber || '',
      address: place.formattedAddress || '',
      rating: place.rating !== undefined && place.rating !== null ? place.rating : '',
      user_rating_count: place.userRatingCount !== undefined && place.userRatingCount !== null ? place.userRatingCount : '',
      business_status: place.businessStatus || '',
      primary_type: place.primaryType || '',
      google_maps_uri: place.googleMapsUri || '',
      place_id: id,
      types: Array.isArray(place.types) ? place.types.join(', ') : '',
      weekday_hours: Array.isArray(place.regularOpeningHours?.weekdayDescriptions)
        ? place.regularOpeningHours.weekdayDescriptions.join('|')
        : '',
      
      // Extended fields
      matched_queries: Array.from(itemCategories).sort().join('; '),
      details_loaded: searchScope === 'rich',
      has_phone: Boolean(place.nationalPhoneNumber),
      has_photos: photoCount > 0,
      review_count: reviewCount,
      photo_count: photoCount,
      search_tokens: Array.from(itemTokens).filter(Boolean),
      booking_service: bookingService,
      website_type: websiteType,
      reservable: place.reservable !== undefined ? Boolean(place.reservable) : undefined
    };

    let latitude: number | undefined;
    let longitude: number | undefined;

    if (place.location && typeof place.location === 'object') {
      const loc = place.location as Record<string, unknown>;
      const rawLat = loc.latitude !== undefined ? loc.latitude : loc.lat;
      const rawLng = loc.longitude !== undefined ? loc.longitude : loc.lng;

      if (typeof rawLat === 'number' && Number.isFinite(rawLat)) {
        latitude = rawLat;
      }
      if (typeof rawLng === 'number' && Number.isFinite(rawLng)) {
        longitude = rawLng;
      }
    }

    if (latitude !== undefined) {
      normalizedPlace.latitude = latitude;
    }
    if (longitude !== undefined) {
      normalizedPlace.longitude = longitude;
    }

    normalizedPlaces.push(normalizedPlace);
  }

  // Compute duplicate and chain hints, then compute lead scores
  computeDuplicateAndChainHints(normalizedPlaces);
  const genIds = generatedPlaceIds || new Set<string>();
  for (const b of normalizedPlaces) {
    calculateLeadScore(b, genIds);
  }

  return normalizedPlaces;
}
