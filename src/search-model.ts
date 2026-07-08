import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { type ProspectPlace } from './prospector.js';

export interface SearchRequest {
  area: string;
  categories?: string[];
  customCategories?: string;
  searchMode?: string;
  searchScope?: 'cheap' | 'rich';
  radiusMeters?: number;
  locationBias?: unknown;
  locationRestriction?: unknown;
  limit?: number;
  pageTokenByQuery?: Record<string, string>;
  searchId?: string;
  minRating?: number;
  requireMissingWebsite?: boolean;
  includeClosed?: boolean;
  selectedPresets?: {
    nailSalons?: boolean;
    barbers?: boolean;
    beautyServices?: boolean;
    custom?: boolean;
  };
}

export interface QueryPlan {
  queries: string[];
  nextPageTokens: Record<string, string | null>;
  canLoadMore: boolean;
  searchMode: string;
  searchScope: 'cheap' | 'rich';
  radiusMeters?: number;
  selectedPresets?: {
    nailSalons?: boolean;
    barbers?: boolean;
    beautyServices?: boolean;
    custom?: boolean;
  };
  center?: {
    latitude: number;
    longitude: number;
  };
}

export interface Diagnostics {
  totalRoundtrips: number;
  latencyMs: number;
  cachedQueries: string[];
  uncachedQueries: string[];
  area?: string;
  categories?: string[];
  searchMode?: string;
  searchScope?: 'cheap' | 'rich';
  rawResultCount?: number;
  dedupedResultCount?: number;
  returnedResultCount?: number;
  missingWebsiteCount?: number;
  averageRating?: number | null;
  generatedCount?: number;
}

export interface SearchResponse {
  searchId: string;
  businesses: ProspectPlace[];
  queryPlan: QueryPlan;
  historyPath: string;
  diagnostics?: Diagnostics;
}

export interface EnrichRequest {
  searchId: string;
  placeIds: string[];
}

export interface EnrichResponse {
  businesses: ProspectPlace[];
  enrichedPlaceIds: string[];
}

// Preset mapping
export const PRESET_MAP: Record<string, string[]> = {
  'nail salons': ['nail salon', 'manicure', 'pedicure', 'beauty salon'],
  'barbers': ['barber shop', 'barber', "men's haircut", 'hair salon'],
  'beauty services': ['beauty salon', 'spa', 'lash studio', 'brow studio']
};

export function normalizeAndExpandCategories(
  categories?: string[],
  customCategories?: string
): string[] {
  const result = new Set<string>();

  if (categories && Array.isArray(categories)) {
    for (const cat of categories) {
      const normalizedCat = cat.trim().toLowerCase();
      if (normalizedCat in PRESET_MAP) {
        for (const item of PRESET_MAP[normalizedCat]) {
          result.add(item);
        }
      } else if (normalizedCat) {
        result.add(normalizedCat);
      }
    }
  }

  if (customCategories && typeof customCategories === 'string') {
    const customList = customCategories.split(',');
    for (const item of customList) {
      const trimmed = item.trim().toLowerCase();
      if (trimmed) {
        result.add(trimmed);
      }
    }
  }

  // Deduplicate and fallback to default if empty
  if (result.size === 0) {
    return ['nail salon', 'barber shop'];
  }

  return Array.from(result);
}

// Compute duplicate and chain hints
export function computeDuplicateAndChainHints(businesses: ProspectPlace[]): void {
  const nameCounts = new Map<string, number>();
  const phoneMap = new Map<string, string>();
  const websiteMap = new Map<string, string>();
  const addressMap = new Map<string, string>();

  // Helper to normalize strings for comparison
  const normalize = (str: string) => str.toLowerCase().replace(/[^a-z0-9]/g, '');

  for (const b of businesses) {
    const normName = normalize(b.name);
    if (normName) {
      nameCounts.set(normName, (nameCounts.get(normName) || 0) + 1);
    }
  }

  // Chain detection and duplicate detection
  const chainKeywords = new Set<string>([
    'supercuts',
    'great clips',
    'regis',
    'massage envy',
    'nails unique',
    'sola salon',
    'sola salons',
    'sephora',
    'ulta beauty'
  ]);

  for (const b of businesses) {
    const normName = normalize(b.name);
    const normPhone = b.phone ? normalize(b.phone) : '';
    const normWebsite = b.website ? normalize(b.website) : '';
    const normAddress = b.address ? normalize(b.address) : '';

    let chain = false;
    if (normName && (nameCounts.get(normName) || 0) >= 2) {
      chain = true;
    } else {
      const lowerName = b.name.toLowerCase();
      for (const keyword of chainKeywords) {
        if (lowerName.includes(keyword)) {
          chain = true;
          break;
        }
      }
    }
    b.chain_hint = chain;

    let duplicate = false;
    if (normPhone) {
      if (phoneMap.has(normPhone) && phoneMap.get(normPhone) !== b.place_id) {
        duplicate = true;
      } else {
        phoneMap.set(normPhone, b.place_id);
      }
    }
    if (normWebsite) {
      if (websiteMap.has(normWebsite) && websiteMap.get(normWebsite) !== b.place_id) {
        duplicate = true;
      } else {
        websiteMap.set(normWebsite, b.place_id);
      }
    }
    if (normAddress) {
      if (addressMap.has(normAddress) && addressMap.get(normAddress) !== b.place_id) {
        duplicate = true;
      } else {
        addressMap.set(normAddress, b.place_id);
      }
    }
    b.duplicate_hint = duplicate;
  }
}

// Calculate Lead Score & Fit
export function calculateLeadScore(
  b: ProspectPlace,
  generatedPlaceIds: Set<string>
): void {
  let score = 50; // Neutral starting point
  const reasons: string[] = [];
  const penalties: string[] = [];

  // Positive Factors
  if (!b.has_website) {
    score += 20;
    reasons.push('Missing website (high opportunity for custom landing page)');
  }
  const ratingNum = typeof b.rating === 'number' ? b.rating : parseFloat(b.rating);
  if (!isNaN(ratingNum) && ratingNum >= 4.0) {
    score += 10;
    reasons.push(`High Google rating (${ratingNum}) indicates a reputable business`);
  }
  const reviewCount = typeof b.user_rating_count === 'number' ? b.user_rating_count : parseInt(b.user_rating_count);
  if (!isNaN(reviewCount) && reviewCount >= 15) {
    score += 10;
    reasons.push(`Significant review volume (${reviewCount} reviews) shows active clientele`);
  }
  if (b.phone) {
    score += 5;
    reasons.push('Contact phone number is operational and available');
  }
  if (b.business_status === 'OPERATIONAL') {
    score += 5;
    reasons.push('Business is actively operational');
  }
  if (b.photo_count !== undefined && b.photo_count > 0) {
    score += 5;
    reasons.push(`Contains photo media (${b.photo_count} photos) to showcase in designs`);
  }

  // Negative Factors / Penalties
  if (b.business_status === 'CLOSED' || b.business_status === 'CLOSED_TEMPORARILY') {
    score -= 30;
    penalties.push('Business is permanently or temporarily closed');
  }
  if (!b.phone) {
    score -= 10;
    penalties.push('No contact phone number available');
  }
  if (!isNaN(ratingNum) && ratingNum < 3.0) {
    score -= 15;
    penalties.push(`Low rating (${ratingNum}) may pose reputation risk for generation`);
  }
  if (b.chain_hint) {
    score -= 20;
    penalties.push('Flagged as chain business (unlikely target for local website)');
  }
  if (generatedPlaceIds.has(b.place_id)) {
    score -= 40;
    penalties.push('Website has already been generated for this business');
  }

  // Bound score between 0 and 100
  score = Math.max(0, Math.min(100, score));
  b.lead_score = score;
  b.lead_score_reasons = reasons;
  b.lead_score_penalties = penalties;

  // Fit determination
  if (score >= 70) {
    b.prospect_fit = 'Good';
  } else if (score >= 40) {
    b.prospect_fit = 'Medium';
  } else {
    b.prospect_fit = 'Poor';
  }

  // Generation readiness
  // "ready" | "incomplete" | "no_details"
  if (!b.details_loaded) {
    b.generation_readiness = 'no_details';
  } else if (!b.name || !b.address) {
    b.generation_readiness = 'incomplete';
  } else {
    b.generation_readiness = 'ready';
  }
}

export function analyzeWebsiteAndBooking(websiteUrl: string): { bookingService: string; websiteType: string } {
  const rawUrl = websiteUrl.trim();
  if (!rawUrl) {
    return { bookingService: 'None', websiteType: 'None' };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl.includes('://') ? rawUrl : `https://${rawUrl}`);
  } catch {
    return { bookingService: 'None', websiteType: 'Custom website' };
  }

  const host = parsedUrl.hostname.toLowerCase().replace(/^www\./, '');
  const pathname = parsedUrl.pathname.toLowerCase();
  const bookingRules = [
    { domains: ['setmore.com'], bookingService: 'Setmore' },
    { domains: ['getsquire.com'], bookingService: 'Squire' },
    { domains: ['calendly.com'], bookingService: 'Calendly' },
    { domains: ['acuityscheduling.com'], bookingService: 'Acuity' },
    { domains: ['square.site'], bookingService: 'Square Appointments' },
    { domains: ['squareup.com'], pathPrefix: '/appointments', bookingService: 'Square Appointments' },
    { domains: ['mindbodyonline.com', 'mindbody.io'], bookingService: 'Mindbody' },
    { domains: ['fresha.com'], bookingService: 'Fresha' },
    { domains: ['vagaro.com'], bookingService: 'Vagaro' },
    { domains: ['schedulicity.com'], bookingService: 'Schedulicity' },
    { domains: ['appointy.com'], bookingService: 'Appointy' },
    { domains: ['styleseat.com'], bookingService: 'StyleSeat' },
    { domains: ['glossgenius.com'], bookingService: 'GlossGenius' },
    { domains: ['booker.com'], bookingService: 'Booker' },
    { domains: ['simplybook.me'], bookingService: 'SimplyBook' },
    { domains: ['gettimely.com'], bookingService: 'Timely' }
  ];

  for (const rule of bookingRules) {
    const matchesDomain = rule.domains.some(domain => host === domain || host.endsWith(`.${domain}`));
    const matchesPath = !rule.pathPrefix || pathname.startsWith(rule.pathPrefix);
    if (matchesDomain && matchesPath) {
      return { bookingService: rule.bookingService, websiteType: 'Booking service' };
    }
  }

  const socialDomains = [
    'facebook.com',
    'instagram.com',
    'yelp.com',
    'linktr.ee',
    'groupon.com',
    'foursquare.com',
    'yellowpages.com'
  ];
  if (socialDomains.some(domain => host === domain || host.endsWith(`.${domain}`))) {
    return { bookingService: 'None', websiteType: 'Social profile' };
  }

  const builderDomains = [
    'wixsite.com',
    'weebly.com',
    'wordpress.com',
    'site123.me',
    'godaddysites.com',
    'myshopify.com'
  ];
  if (builderDomains.some(domain => host === domain || host.endsWith(`.${domain}`))) {
    return { bookingService: 'None', websiteType: 'Site builder' };
  }

  return { bookingService: 'None', websiteType: 'Custom website' };
}

// Caching Manager
export class CacheManager {
  private cacheDir: string;

  constructor(cacheRoot = 'out/cache') {
    this.cacheDir = cacheRoot;
  }

  private getFilePath(type: 'search' | 'details' | 'photo', key: string): string {
    const hash = crypto.createHash('sha256').update(key).digest('hex');
    return path.join(this.cacheDir, type, `${hash}.json`);
  }

  public get<T>(type: 'search' | 'details' | 'photo', key: string, ttlMs: number): T | null {
    const filePath = this.getFilePath(type, key);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      const entry = JSON.parse(content) as { expiresAt: number; data: T };
      if (Date.now() > entry.expiresAt) {
        // Expired cache
        try {
          fs.unlinkSync(filePath);
        } catch {
          // Ignore delete failures
        }
        return null;
      }
      return entry.data;
    } catch {
      return null;
    }
  }

  public set<T>(type: 'search' | 'details' | 'photo', key: string, data: T, ttlMs: number): void {
    const filePath = this.getFilePath(type, key);
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const expiresAt = Date.now() + ttlMs;
    const entry = { expiresAt, data };
    fs.writeFileSync(filePath, JSON.stringify(entry, null, 2), 'utf8');
  }
}
