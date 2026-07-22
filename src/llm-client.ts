
export interface BrandPalette {
  background: string;
  surface: string;
  primary: string;
  accent: string;
  text: string;
  muted: string;
}

export interface BrandHero {
  eyebrow: string;
  headline: string;
  subheadline: string;
  primaryCta: string;
}

export interface BrandAbout {
  heading: string;
  body: string;
}

export interface BrandPhoto {
  photoId: string;
  placement: 'hero' | 'gallery' | 'detail' | 'atmosphere';
  alt: string;
  caption: string;
}

export interface BrandBooking {
  heading: string;
  body: string;
  disabledCta: string;
}

export interface BrandPlan {
  voice?: string;
  palette?: BrandPalette;
  hero?: BrandHero;
  services?: string[];
  about?: BrandAbout;
  reviewsIntro?: string;
  photosIntro?: string;
  photoPlan?: BrandPhoto[];
  booking?: BrandBooking;
  html?: string;
  css?: string;
  page_html: string;
  page_css: string;
  page_js?: string;
  trustedOmpOutput?: boolean;
  design_rationale: string;
}

export const BRAND_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['page_html', 'page_css', 'design_rationale'],
  properties: {
    voice: { type: 'string' },
    palette: {
      type: 'object',
      additionalProperties: false,
      required: ['background', 'surface', 'primary', 'accent', 'text', 'muted'],
      properties: {
        background: { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' },
        surface: { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' },
        primary: { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' },
        accent: { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' },
        text: { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' },
        muted: { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' }
      }
    },
    hero: {
      type: 'object',
      additionalProperties: false,
      required: ['eyebrow', 'headline', 'subheadline', 'primaryCta'],
      properties: {
        eyebrow: { type: 'string' },
        headline: { type: 'string' },
        subheadline: { type: 'string' },
        primaryCta: { type: 'string' }
      }
    },
    services: {
      type: 'array',
      minItems: 3,
      maxItems: 6,
      items: { type: 'string' }
    },
    about: {
      type: 'object',
      additionalProperties: false,
      required: ['heading', 'body'],
      properties: {
        heading: { type: 'string' },
        body: { type: 'string' }
      }
    },
    reviewsIntro: { type: 'string' },
    photosIntro: { type: 'string' },
    photoPlan: {
      type: 'array',
      minItems: 0,
      maxItems: 10,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['photoId', 'placement', 'alt', 'caption'],
        properties: {
          photoId: { type: 'string' },
          placement: { type: 'string', enum: ['hero', 'gallery', 'detail', 'atmosphere'] },
          alt: { type: 'string' },
          caption: { type: 'string' }
        }
      }
    },
    booking: {
      type: 'object',
      additionalProperties: false,
      required: ['heading', 'body', 'disabledCta'],
      properties: {
        heading: { type: 'string' },
        body: { type: 'string' },
        disabledCta: { type: 'string' }
      }
    },
    html: { type: 'string' },
    css: { type: 'string' },
    page_html: { type: 'string' },
    page_css: { type: 'string' },
    page_js: { type: 'string' },
    trustedOmpOutput: { type: 'boolean' },
    design_rationale: { type: 'string' }
  }
} as const;


export interface BrandInputPhotoCandidate {
  photoId: string;
  src: string;
  widthPx: number | null;
  heightPx: number | null;
  authorAttributions: unknown[];
  googleMapsUri: string;
}

export interface BrandInput {
  placeId: string;
  name: string;
  category: string;
  address: string;
  phone: string;
  internationalPhone: string;
  website: string;
  rating: number | string;
  userRatingCount: number | string;
  businessStatus: string;
  primaryType: string;
  types: string[];
  googleMapsUri: string;
  weekdayHours: string | string[];
  reviews: unknown[];
  photoCandidates: BrandInputPhotoCandidate[];
  websiteContent?: string;
  referenceStyleGuide?: string;
  revisionRequest?: string;
  currentDraft?: BrandPlan;
}

export interface BrandInputBusiness {
  place_id?: string;
  id?: string;
  name?: string;
  displayName?: string | { text?: string };
  category?: string;
  primaryType?: string;
  address?: string;
  formattedAddress?: string;
  phone?: string;
  nationalPhoneNumber?: string;
  international_phone?: string;
  internationalPhoneNumber?: string;
  website?: string;
  websiteUri?: string;
  rating?: number | string;
  user_rating_count?: number | string;
  userRatingCount?: number | string;
  business_status?: string;
  businessStatus?: string;
  primary_type?: string;
  types?: string[] | string;
  google_maps_uri?: string;
  googleMapsUri?: string;
  weekday_hours?: string;
  regularOpeningHours?: { weekdayDescriptions?: string[] };
  reviews?: unknown[];
  photoCandidates?: Array<{
    photoId?: string;
    src?: string;
    widthPx?: number | null;
    heightPx?: number | null;
    authorAttributions?: unknown[];
    googleMapsUri?: string;
  }>;
  revisionRequest?: string;
  currentDraft?: BrandPlan;
  websiteContent?: string;
  referenceStyleGuide?: string;
}

export function buildBrandInput(business: BrandInputBusiness): BrandInput {
  const photoCandidates = Array.isArray(business?.photoCandidates)
    ? business.photoCandidates.map((candidate, index) => ({
        photoId: `photo_${index + 1}`,
        src: candidate.src || '',
        widthPx: candidate.widthPx ?? null,
        heightPx: candidate.heightPx ?? null,
        authorAttributions: Array.isArray(candidate.authorAttributions) ? candidate.authorAttributions : [],
        googleMapsUri: candidate.googleMapsUri || ''
      }))
    : [];

  const rawDisplayName = typeof business?.displayName === 'object' && business?.displayName && 'text' in business.displayName
    ? business.displayName.text
    : (typeof business?.displayName === 'string' ? business.displayName : (business?.name || ''));
  const displayName = rawDisplayName || '';

  const typesArray = Array.isArray(business?.types)
    ? business.types
    : (typeof business?.types === 'string' && business.types ? business.types.split(', ') : []);

  return {
    placeId: business?.place_id || business?.id || '',
    name: displayName,
    category: business?.category || business?.primaryType || '',
    address: business?.address || business?.formattedAddress || '',
    phone: business?.phone || business?.nationalPhoneNumber || '',
    internationalPhone: business?.international_phone || business?.internationalPhoneNumber || '',
    website: business?.website || business?.websiteUri || '',
    rating: business?.rating ?? '',
    userRatingCount: business?.user_rating_count ?? business?.userRatingCount ?? '',
    businessStatus: business?.business_status || business?.businessStatus || '',
    primaryType: business?.primary_type || business?.primaryType || '',
    types: typesArray,
    googleMapsUri: business?.google_maps_uri || business?.googleMapsUri || '',
    weekdayHours: business?.weekday_hours || business?.regularOpeningHours?.weekdayDescriptions || '',
    reviews: Array.isArray(business?.reviews) ? business.reviews : [],
    photoCandidates,
    revisionRequest: typeof business?.revisionRequest === 'string' ? business.revisionRequest.trim().slice(0, 4000) : undefined,
    currentDraft: business?.currentDraft,
    websiteContent: business?.websiteContent || '',
    referenceStyleGuide: business?.referenceStyleGuide || ''
  };
}

