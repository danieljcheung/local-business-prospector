import fs from 'node:fs/promises';
import path from 'node:path';
import dns from 'node:dns';
import type { LookupAddress, LookupOptions } from 'node:dns';
import type { RequestOptions } from 'node:http';
import { PlacesClient } from './client.js';
import { type BrandPlanClient, type SiteGenerationProgressCallback, type SiteGenerationProgressEvent } from './brand-client.js';
import { type ProspectPlace } from './prospector.js';
import { type BrandPlan, type BrandPhoto } from './llm-client.js';
import { hasPublicProvenance } from './brand-guidance.js';

const FALLBACK_PALETTE = {
  background: '#fffaf5',
  surface: '#ffffff',
  primary: '#2f1f1b',
  accent: '#b86b5d',
  text: '#211815',
  muted: '#6f625e'
};

const VALID_PLACEMENTS = new Set(['hero', 'gallery', 'detail', 'atmosphere']);

function parseIpv4ToLong(value: string): number | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!match) return null;
  const parts = match.slice(1).map(part => Number(part));
  if (parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return ((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3];
}

function ipv4MappedAddress(ip: string): string {
  const clean = ip.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(clean);
  if (dotted && parseIpv4ToLong(dotted[1]) !== null) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(clean);
  if (!hex) return clean;
  const high = parseInt(hex[1], 16);
  const low = parseInt(hex[2], 16);
  if (!Number.isInteger(high) || !Number.isInteger(low)) return clean;
  return `${(high >> 8) & 255}.${high & 255}.${(low >> 8) & 255}.${low & 255}`;
}

function ipv4InRange(value: number, start: string, end: string): boolean {
  const startValue = parseIpv4ToLong(start);
  const endValue = parseIpv4ToLong(end);
  return startValue !== null && endValue !== null && value >= startValue && value <= endValue;
}

export function isPrivateIp(ip: string): boolean {
  if (typeof ip !== 'string') return true;
  const normalized = ipv4MappedAddress(ip.trim());
  if (normalized === '::1' || normalized === '::' || normalized === '0.0.0.0') return true;

  const ipv4 = parseIpv4ToLong(normalized);
  if (ipv4 !== null) {
    return ipv4InRange(ipv4, '0.0.0.0', '0.255.255.255')
      || ipv4InRange(ipv4, '10.0.0.0', '10.255.255.255')
      || ipv4InRange(ipv4, '100.64.0.0', '100.127.255.255')
      || ipv4InRange(ipv4, '127.0.0.0', '127.255.255.255')
      || ipv4InRange(ipv4, '169.254.0.0', '169.254.255.255')
      || ipv4InRange(ipv4, '172.16.0.0', '172.31.255.255')
      || ipv4InRange(ipv4, '192.0.0.0', '192.0.0.255')
      || ipv4InRange(ipv4, '192.0.2.0', '192.0.2.255')
      || ipv4InRange(ipv4, '192.168.0.0', '192.168.255.255')
      || ipv4InRange(ipv4, '198.18.0.0', '198.19.255.255')
      || ipv4InRange(ipv4, '198.51.100.0', '198.51.100.255')
      || ipv4InRange(ipv4, '203.0.113.0', '203.0.113.255')
      || ipv4InRange(ipv4, '224.0.0.0', '255.255.255.255');
  }

  const cleanIp = normalized.toLowerCase();
  return cleanIp.startsWith('fc')
    || cleanIp.startsWith('fd')
    || /^fe[89ab]/i.test(cleanIp)
    || cleanIp.startsWith('ff')
    || cleanIp.startsWith('2001:db8')
    || cleanIp.startsWith('2002:');
}

export type DnsLookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;
export type DnsLookupFn = (hostname: string, options: LookupOptions, callback: DnsLookupCallback) => void;

export interface FetchWithSsrfGuardOptions {
  lookupFn?: DnsLookupFn;
  timeoutMs?: number;
}

export async function fetchWithSsrfGuard(urlStr: string, options: FetchWithSsrfGuardOptions = {}): Promise<string> {
  const { lookupFn = dns.lookup, timeoutMs = 8000 } = options;
  const parsedUrl = new URL(urlStr);
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('Only HTTP/HTTPS protocols are allowed');
  }

  // Pre-check if hostname is directly an IP address to block bypasses of socket lookup
  const net = await import('node:net');
  if (net.isIP(parsedUrl.hostname)) {
    if (isPrivateIp(parsedUrl.hostname)) {
      throw new Error(`SSRF Blocked: Access to private/local IP address ${parsedUrl.hostname} is forbidden`);
    }
  }

  // Import standard modules inside to maintain context or use imports at the top
  const http = await import('node:http');
  const https = await import('node:https');

  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const isHttps = parsedUrl.protocol === 'https:';
  const requestModule = isHttps ? https : http;
  const controller = new AbortController();


  // Custom DNS lookup that intercepts socket-level resolution to prevent DNS rebinding TOCTOU
  const customLookup: RequestOptions['lookup'] = (hostname, lookupOptions, callback) => {
    lookupFn(hostname, lookupOptions, (err, address, family) => {
      if (err) {
        callback(err, '', 0);
        return;
      }
      if (Array.isArray(address)) {
        for (const item of address) {
          if (item && item.address && isPrivateIp(item.address)) {
            callback(new Error(`SSRF Blocked: Access to private/local IP address ${item.address} is forbidden`), '', 0);
            return;
          }
        }
      } else if (address && isPrivateIp(address)) {
        callback(new Error(`SSRF Blocked: Access to private/local IP address ${address} is forbidden`), '', 0);
        return;
      }
      callback(null, address || '', family);
    });
  };

  const reqOptions: RequestOptions = {
    method: 'GET',
    hostname: parsedUrl.hostname,
    port: parsedUrl.port || (isHttps ? 443 : 80),
    path: parsedUrl.pathname + parsedUrl.search,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'text/html,text/plain,application/json'
    },
    timeout: timeoutMs,
    signal: controller.signal,
    lookup: customLookup
  };

  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  let totalBytes = 0;
  const chunks: Buffer[] = [];

  const req = requestModule.request(reqOptions, (res) => {
    if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400) {
      reject(new Error('Upstream server attempted redirect (redirects forbidden)'));
      return;
    }

    if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
      reject(new Error(`Upstream server returned status code: ${res.statusCode}`));
      return;
    }

    const contentType = res.headers['content-type'] || '';
    if (!contentType.includes('text/html') && !contentType.includes('text/plain') && !contentType.includes('application/json')) {
      reject(new Error('Unsupported content type in response'));
      return;
    }

    res.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > 262144) { // 256 KB
        res.destroy(new Error('Response body exceeds maximum allowed size of 256 KB'));
      } else {
        chunks.push(chunk);
      }
    });

    res.on('end', () => {
      clearTimeout(timeoutId);
      const body = Buffer.concat(chunks).toString('utf8');
      resolve(body);
    });

    res.on('error', (err) => {
      clearTimeout(timeoutId);
      reject(err);
    });
  });

  req.on('timeout', () => {
    controller.abort();
  });

  req.on('error', (err) => {
    clearTimeout(timeoutId);
    reject(err);
  });

  req.end();

  return promise;
}
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function escapeAttr(value: unknown): string {
  return escapeHtml(value);
}

export function slugifyBusiness({ placeId, name }: { placeId?: string; name?: string }): string {
  const nameSlug = String(name || 'business')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48) || 'business';
  const idSlug = String(placeId || 'unknown')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 8) || 'unknown';
  return `${nameSlug}-${idSlug}`;
}

export interface NormalizedReview {
  author: string;
  authorUri: string;
  rating: number | string;
  text: string;
  relativePublishTimeDescription: string;
  googleMapsUri: string;
}

export interface PhotoCandidate {
  photoId: string;
  src: string;
  widthPx: number | null;
  heightPx: number | null;
  authorAttributions: Array<{ displayName?: string; uri?: string }>;
  googleMapsUri: string;
}

export interface MergedBusiness extends Omit<ProspectPlace, 'reviews' | 'photoCandidates' | 'photoPlan'> {
  location?: unknown;
  weekday_hours: string;
  regularOpeningHours?: { weekdayDescriptions?: string[] };
  reviews: NormalizedReview[];
  photoCandidates: PhotoCandidate[];
  photoPlan: BrandPhoto[];
  websiteContent?: string;
  referenceStyleGuide?: string;
  revisionRequest?: string;
  currentDraft?: BrandPlan;
  bookingEmbed?: BookingEmbedConfig;
}
export interface BookingEmbedConfig {
  scriptUrl: string;
  tenantKey: string;
  mode: 'inline' | 'modal' | 'page';
  apiOrigin?: string;
}

export function validateBookingEmbedConfig(
  value: unknown,
  origin = process.env.BOOKING_EMBED_ORIGIN,
  apiOrigin = process.env.BOOKING_API_ORIGIN,
): BookingEmbedConfig | undefined {
  if (!value || typeof value !== 'object' || !origin) return undefined;
  const input = value as Record<string, unknown>;
  if (typeof input.scriptUrl !== 'string' || typeof input.tenantKey !== 'string' || typeof input.mode !== 'string') return undefined;
  let script: URL;
  let configured: URL;
  let api: URL;
  try {
    script = new URL(input.scriptUrl);
    configured = new URL(origin);
    const configuredApi = apiOrigin ? new URL(apiOrigin) : script;
    api = new URL(typeof input.apiOrigin === 'string' ? input.apiOrigin : configuredApi.origin);
    if (script.protocol !== 'https:' || script.origin !== configured.origin ||
        api.protocol !== 'https:' || api.origin !== configuredApi.origin) return undefined;
  } catch {
    return undefined;
  }
  if (!/^bk_pub_[A-Za-z0-9_-]+$/.test(input.tenantKey)) return undefined;
  if (!['inline', 'modal', 'page'].includes(input.mode)) return undefined;
  return {
    scriptUrl: script.href,
    tenantKey: input.tenantKey,
    mode: input.mode as BookingEmbedConfig['mode'],
    apiOrigin: api.origin,
  };
}

export function mergeBusinessDetails({
  lead,
  details,
  photoCandidates,
  photoPlan
}: {
  lead?: Partial<ProspectPlace>;
  details?: unknown;
  photoCandidates?: PhotoCandidate[];
  photoPlan?: BrandPhoto[];
}): MergedBusiness {
  const detailsObj = details as Record<string, unknown> | null | undefined;
  const displayName = (detailsObj?.displayName as { text?: string } | undefined)?.text || (detailsObj?.displayName as string | undefined) || lead?.name || '';
  const weekdayDescriptions = (detailsObj?.regularOpeningHours as { weekdayDescriptions?: string[] } | undefined)?.weekdayDescriptions;

  const weekdayHours = Array.isArray(weekdayDescriptions)
    ? weekdayDescriptions.join('|')
    : (lead?.weekday_hours ?? '');

  const typesArray = Array.isArray(detailsObj?.types)
    ? (detailsObj.types as string[])
    : (Array.isArray(lead?.types) ? lead.types : (typeof lead?.types === 'string' && lead.types ? lead.types.split(', ') : []));

  return {
    category: lead?.category || '',
    name: displayName,
    has_website: Boolean(detailsObj?.websiteUri ?? lead?.website),
    website: (detailsObj?.websiteUri as string | undefined) ?? lead?.website ?? '',
    phone: (detailsObj?.nationalPhoneNumber as string | undefined) ?? lead?.phone ?? '',
    international_phone: (detailsObj?.internationalPhoneNumber as string | undefined) ?? lead?.international_phone ?? '',
    address: (detailsObj?.formattedAddress as string | undefined) ?? lead?.address ?? '',
    rating: (detailsObj?.rating as number | string | undefined) ?? lead?.rating ?? '',
    user_rating_count: (detailsObj?.userRatingCount as number | string | undefined) ?? lead?.user_rating_count ?? '',
    business_status: (detailsObj?.businessStatus as string | undefined) ?? lead?.business_status ?? '',
    primary_type: (detailsObj?.primaryType as string | undefined) ?? lead?.primary_type ?? '',
    google_maps_uri: (detailsObj?.googleMapsUri as string | undefined) ?? lead?.google_maps_uri ?? '',
    place_id: lead?.place_id || (detailsObj?.id as string | undefined) || '',
    types: typesArray.join(', '),
    weekday_hours: weekdayHours,
    location: detailsObj?.location ?? null,
    regularOpeningHours: (detailsObj?.regularOpeningHours as { weekdayDescriptions?: string[] } | undefined) ?? undefined,
    reviews: Array.isArray(detailsObj?.reviews) ? (detailsObj.reviews as NormalizedReview[]) : [],
    photoCandidates: Array.isArray(photoCandidates) ? photoCandidates : [],
    photoPlan: Array.isArray(photoPlan) ? photoPlan : []
  };
}

function normalizeReviews(details: unknown): NormalizedReview[] {
  const detailsObj = details as Record<string, unknown> | null | undefined;
  const reviews = Array.isArray(detailsObj?.reviews) ? detailsObj.reviews : [];

  // Filter reviews to rating >= 4.0, sort by rating descending, and take the top 5
  const processed = reviews
    .map(review => {
      const r = review as Record<string, unknown> | null | undefined;
      const rating = r?.rating !== undefined && r?.rating !== null ? Number(r.rating) : 5;
      return { review, rating };
    })
    .filter(item => item.rating >= 4.0)
    .sort((a, b) => b.rating - a.rating)
    .map(item => item.review);

  return processed.slice(0, 5).map(review => {
    const r = review as Record<string, unknown> | null | undefined;
    const authorAttr = r?.authorAttribution as Record<string, unknown> | null | undefined;
    const textVal = r?.text as Record<string, unknown> | string | null | undefined;
    const reviewText = typeof textVal === 'object' && textVal && 'text' in textVal
      ? String(textVal.text)
      : (typeof textVal === 'string' ? textVal : '');

    return {
      author: String(authorAttr?.displayName || ''),
      authorUri: String(authorAttr?.uri || ''),
      rating: r?.rating !== undefined && r?.rating !== null ? Number(r.rating) : '',
      text: reviewText,
      relativePublishTimeDescription: String(r?.relativePublishTimeDescription || ''),
      googleMapsUri: String(r?.googleMapsUri || '')
    };
  });
}

async function collectPhotoCandidates({
  details,
  placesClient,
  maxPhotoCandidates,
  warnings
}: {
  details: unknown;
  placesClient: PlacesClient;
  maxPhotoCandidates: number;
  warnings: string[];
}): Promise<PhotoCandidate[]> {
  const candidates: PhotoCandidate[] = [];
  const detailsObj = details as Record<string, unknown> | null | undefined;
  const photos = Array.isArray(detailsObj?.photos) ? detailsObj.photos : [];
  const slicedPhotos = photos.slice(0, maxPhotoCandidates);

  for (const photo of slicedPhotos) {
    const p = photo as Record<string, unknown> | null | undefined;
    if (!p?.name) {
      continue;
    }

    try {
      const media = await placesClient.photoMedia({ photoName: String(p.name), maxWidthPx: 1400 }) as Record<string, unknown> | null | undefined;
      if (!media?.photoUri) {
        continue;
      }
      candidates.push({
        photoId: `photo_${candidates.length + 1}`,
        src: String(media.photoUri),
        widthPx: p.widthPx !== undefined && p.widthPx !== null ? Number(p.widthPx) : null,
        heightPx: p.heightPx !== undefined && p.heightPx !== null ? Number(p.heightPx) : null,
        authorAttributions: Array.isArray(p.authorAttributions)
          ? (p.authorAttributions as Array<{ displayName?: string; uri?: string }>)
          : [],
        googleMapsUri: String(p.googleMapsUri || '')
      });
    } catch (error) {
      const err = error as Error;
      warnings.push(`Photo skipped for ${String(p.name)}: ${err.message}`);
    }
  }

  return candidates;
}

function validatePhotoPlan({
  photoPlan,
  photoCandidates,
  maxSelectedPhotos,
  businessName,
  warnings
}: {
  photoPlan?: BrandPhoto[];
  photoCandidates: PhotoCandidate[];
  maxSelectedPhotos: number;
  businessName: string;
  warnings: string[];
}): BrandPhoto[] {
  const candidateIds = new Set(photoCandidates.map(candidate => candidate.photoId));
  const validPlan = (Array.isArray(photoPlan) ? photoPlan : [])
    .filter(item => item?.photoId && candidateIds.has(item.photoId) && VALID_PLACEMENTS.has(item.placement))
    .slice(0, maxSelectedPhotos)
    .map(item => ({
      photoId: String(item.photoId),
      placement: item.placement,
      alt: String(item.alt || businessName || 'Business photo'),
      caption: String(item.caption || '')
    }));

  if (validPlan.length === 0 && photoCandidates.length > 0) {
    warnings.push('LLM returned no valid photo selections; used first available photos.');
    return photoCandidates.slice(0, Math.min(3, maxSelectedPhotos)).map(candidate => ({
      photoId: candidate.photoId,
      placement: 'gallery' as const,
      alt: `${businessName || 'Business'} photo`,
      caption: 'Google Place photo selected for this draft site.'
    }));
  }

  return validPlan;
}

function normalizePalette(palette: unknown): typeof FALLBACK_PALETTE {
  const normalized = { ...FALLBACK_PALETTE };
  const paletteObj = palette as Record<string, unknown> | null | undefined;
  if (paletteObj) {
    for (const key of Object.keys(FALLBACK_PALETTE) as Array<keyof typeof FALLBACK_PALETTE>) {
      const value = paletteObj[key];
      if (typeof value === 'string' && /^#[0-9A-Fa-f]{6}$/.test(value)) {
        normalized[key] = value;
      }
    }
  }
  return normalized;
}

function splitHours(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(v => String(v));
  }
  if (typeof value === 'string' && value) {
    return value.split('|').filter(Boolean);
  }
  return [];
}

function renderAttributions(candidate: PhotoCandidate): string {
  const attributions = Array.isArray(candidate?.authorAttributions) ? candidate.authorAttributions : [];
  if (attributions.length === 0) {
    return '';
  }

  const links = attributions.map(attribution => {
    const label = attribution?.displayName || 'Google Place contributor';
    if (attribution?.uri) {
      return `<a href="${escapeAttr(attribution.uri)}" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
    }
    return escapeHtml(label);
  }).join(', ');

  return `<p class="photo-attribution">Photo: ${links}</p>`;
}

interface SelectedPhoto extends BrandPhoto {
  candidate: PhotoCandidate;
}

function selectedPhotos(business: MergedBusiness, brand: BrandPlan): SelectedPhoto[] {
  const candidateById = new Map((business?.photoCandidates || []).map(candidate => [candidate.photoId, candidate]));
  return (brand?.photoPlan || [])
    .filter(item => item?.photoId && candidateById.has(item.photoId) && VALID_PLACEMENTS.has(item.placement))
    .map(item => ({ ...item, candidate: candidateById.get(item.photoId)! }));
}

function renderHeroVisual(heroPhoto: SelectedPhoto | null, businessName: string): string {
  if (!heroPhoto) {
    return `<div class="hero-placeholder" aria-label="Brand visual placeholder"><span>${escapeHtml(businessName || 'Local business')}</span></div>`;
  }

  return `<figure class="hero-photo">
    <img src="${escapeAttr(heroPhoto.candidate.src)}" alt="${escapeAttr(heroPhoto.alt)}">
    <figcaption>${escapeHtml(heroPhoto.caption)}</figcaption>
    ${renderAttributions(heroPhoto.candidate)}
  </figure>`;
}

function renderPhotoFigure(photo: SelectedPhoto): string {
  const cssClass = `photo-${photo.placement}`;
  return `<figure class="photo-card ${escapeAttr(cssClass)}">
    <img src="${escapeAttr(photo.candidate.src)}" alt="${escapeAttr(photo.alt)}">
    <figcaption>${escapeHtml(photo.caption)}</figcaption>
    ${renderAttributions(photo.candidate)}
  </figure>`;
}

const BOOKING_PREVIEW_CSS = `/* Booking Preview Module CSS */
.booking-preview-module {
  --booking-ink: #211815;
  --booking-muted: #6f625e;
  --booking-line: #eaded8;
  --booking-soft: #fff7f1;
  --booking-card: #ffffff;
  --booking-accent: #b86b5d;
  --booking-accent-soft: #f1d7cd;
  --booking-shadow: 0 24px 70px rgba(24, 14, 18, 0.18);
  background: linear-gradient(135deg, #fffaf5 0%, #ffffff 100%);
  border: 1px solid var(--booking-line);
  border-radius: 28px;
  padding: clamp(28px, 5vw, 56px);
  margin: clamp(28px, 6vw, 72px) auto;
  color: var(--booking-ink);
}
.booking-widget-ready {
  position: relative;
}
.booking-preview-container {
  max-width: 1120px;
  margin: 0 auto;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(300px, 0.9fr);
  gap: clamp(24px, 5vw, 56px);
  align-items: center;
}
.booking-preview-copy {
  display: grid;
  gap: 18px;
}
.booking-preview-badge,
.booking-modal-kicker {
  display: inline-flex;
  width: fit-content;
  align-items: center;
  border-radius: 999px;
  background: var(--booking-accent-soft);
  color: var(--booking-accent);
  padding: 7px 12px;
  font-size: 0.76rem;
  font-weight: 800;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}
.booking-preview-heading {
  margin: 0;
  font-family: Georgia, serif;
  font-size: clamp(2rem, 5vw, 3.8rem);
  line-height: 0.96;
  color: var(--booking-ink);
}
.booking-preview-subheading,
.booking-muted-copy {
  margin: 0;
  color: var(--booking-muted);
  font-size: clamp(0.95rem, 2vw, 1.08rem);
  line-height: 1.55;
}
.booking-progress-rail {
  display: grid;
  gap: 10px;
  background: rgba(255, 255, 255, 0.72);
  border: 1px solid var(--booking-line);
  border-radius: 22px;
  padding: 18px;
}
.booking-progress-step {
  display: grid;
  grid-template-columns: 38px 1fr;
  align-items: center;
  gap: 12px;
  color: var(--booking-muted);
}
.booking-progress-step.is-active {
  color: var(--booking-ink);
}
.step-number {
  display: inline-grid;
  place-items: center;
  width: 38px;
  height: 38px;
  border-radius: 999px;
  background: #f7eee9;
  color: var(--booking-accent);
  font-weight: 900;
}
.booking-progress-step.is-active .step-number {
  background: var(--booking-accent);
  color: #ffffff;
}
.step-label {
  font-weight: 800;
}
.booking-preview-panel {
  background: var(--booking-card);
  border: 1px solid var(--booking-line);
  border-radius: 30px;
  padding: clamp(22px, 4vw, 34px);
  box-shadow: var(--booking-shadow);
  display: grid;
  gap: 20px;
}
.booking-services-grid,
.booking-artists-grid,
.booking-chip-list,
.booking-modal-grid,
.booking-date-grid,
.booking-time-grid,
.booking-field-grid {
  display: grid;
  gap: 12px;
}
.booking-date-grid {
  grid-template-columns: repeat(5, 1fr);
}
.booking-time-grid,
.booking-chip-list {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.booking-service-card,
.booking-artist-card,
.booking-option-card,
.booking-date-button,
.booking-time-button,
.booking-preference-chip {
  border: 1px solid var(--booking-line);
  border-radius: 18px;
  background: #ffffff;
  color: var(--booking-ink);
}
.booking-service-card,
.booking-artist-card,
.booking-option-card {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 16px;
  align-items: center;
  padding: 15px;
}
.booking-service-card.is-selected,
.booking-artist-card.is-selected,
.booking-option-card.is-selected,
.booking-date-button.is-selected,
.booking-time-button.is-selected,
.booking-preference-chip.is-selected {
  border-color: var(--booking-accent);
  background: #fff4ef;
}
.booking-service-name,
.booking-artist-role,
.booking-option-title {
  display: block;
  font-weight: 900;
}
.booking-service-desc,
.booking-artist-specialty,
.booking-option-meta {
  display: block;
  color: var(--booking-muted);
  font-size: 0.92rem;
}
.booking-select-indicator,
.booking-artist-badge,
.booking-option-price {
  color: var(--booking-accent);
  font-weight: 900;
  font-size: 0.86rem;
}
.booking-artist-avatar {
  width: 48px;
  height: 48px;
  border-radius: 999px;
  background: linear-gradient(135deg, var(--booking-accent), #d6a27e);
  color: #ffffff;
  display: inline-grid;
  place-items: center;
  font-weight: 900;
}
.booking-artist-details {
  display: grid;
  gap: 2px;
}
.booking-preference-chip {
  padding: 12px 14px;
  font-size: 0.9rem;
  font-weight: 800;
}
.booking-cta-area {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: center;
}
.booking-cta-button,
.booking-modal-button,
.booking-modal-linkbutton,
.booking-modal-close,
.booking-option-card,
.booking-date-button,
.booking-time-button {
  font: inherit;
}
.booking-cta-button,
.booking-modal-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 48px;
  padding: 0 28px;
  border: 0;
  border-radius: 999px;
  font-weight: 900;
  text-decoration: none;
  background-color: var(--booking-accent);
  color: #ffffff;
  cursor: pointer;
  transition: transform 0.2s ease, box-shadow 0.2s ease, opacity 0.2s ease;
  box-shadow: 0 4px 12px rgba(184, 107, 93, 0.2);
}
.booking-cta-button:hover,
.booking-modal-button:hover {
  transform: translateY(-1px);
  box-shadow: 0 8px 20px rgba(184, 107, 93, 0.26);
}
.booking-modal-button:disabled,
.booking-cta-button:disabled {
  opacity: 0.48;
  cursor: not-allowed;
  transform: none;
  box-shadow: none;
}
.booking-modal-linkbutton {
  background: transparent;
  border: 0;
  color: var(--booking-muted);
  cursor: pointer;
  font-weight: 800;
}
.booking-modal-shell[hidden] {
  display: none;
}
.booking-modal-shell {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgba(24, 14, 18, 0.62);
  backdrop-filter: blur(5px);
}
.booking-modal-card {
  width: min(100%, 620px);
  max-height: min(760px, 92vh);
  overflow: auto;
  background: #ffffff;
  border-radius: 26px;
  box-shadow: 0 40px 100px rgba(0, 0, 0, 0.38);
}
.booking-modal-header,
.booking-modal-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 20px 24px;
  border-bottom: 1px solid var(--booking-line);
}
.booking-modal-footer {
  border-top: 1px solid var(--booking-line);
  border-bottom: 0;
}
.booking-modal-title {
  margin: 0 0 12px;
  font-family: Georgia, serif;
  font-size: 1.45rem;
}
.booking-modal-close {
  width: 38px;
  height: 38px;
  border: 1px solid var(--booking-line);
  border-radius: 999px;
  background: #ffffff;
  color: var(--booking-ink);
  cursor: pointer;
  font-size: 1.4rem;
  line-height: 1;
}
.booking-modal-steps {
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  gap: 6px;
  padding: 16px 24px 0;
}
.booking-modal-step {
  height: 5px;
  border-radius: 999px;
  background: var(--booking-line);
}
.booking-modal-step.is-active {
  background: var(--booking-accent);
}
.booking-modal-body {
  padding: 22px 24px 8px;
  min-height: 280px;
}
.booking-date-button,
.booking-time-button {
  min-height: 48px;
  padding: 10px;
  cursor: pointer;
  font-weight: 800;
}
.booking-field {
  display: grid;
  gap: 6px;
}
.booking-field-label {
  color: var(--booking-muted);
  font-size: 0.8rem;
  font-weight: 900;
  text-transform: uppercase;
  letter-spacing: 0.08em;
}
.booking-field-control {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--booking-line);
  border-radius: 14px;
  padding: 12px 14px;
  color: var(--booking-ink);
  font: inherit;
}
.booking-summary-card,
.booking-confirm-card {
  border-radius: 18px;
  background: var(--booking-soft);
  border: 1px solid var(--booking-line);
  padding: 16px;
  display: grid;
  gap: 8px;
}
.booking-summary-row {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  color: var(--booking-muted);
}
.booking-summary-row strong {
  color: var(--booking-ink);
}
.booking-confirm-icon {
  display: inline-grid;
  place-items: center;
  width: 64px;
  height: 64px;
  border-radius: 999px;
  background: var(--booking-accent-soft);
  color: var(--booking-accent);
  font-size: 1.7rem;
  font-weight: 900;
}
.booking-sr-live {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
}
@media (max-width: 820px) {
  .booking-preview-container {
    grid-template-columns: 1fr;
  }
  .booking-date-grid,
  .booking-time-grid,
  .booking-chip-list {
    grid-template-columns: 1fr;
  }
}
`;

function renderBookingPreviewScript(phone: string): string {
  const phoneLiteral = JSON.stringify(phone || 'the salon');
  return `(function(){
  var root = document.currentScript && document.currentScript.closest('[data-lbp-trusted-widget="booking-modal-v1"]');
  if (!root) return;
  function installModal() {
    if (root.querySelector('[data-booking-modal]')) return;
    var wrapper = document.createElement('div');
    wrapper.innerHTML = '<div class="booking-modal-shell" data-booking-modal hidden aria-hidden="true"><div class="booking-modal-card" role="dialog" aria-modal="true" aria-labelledby="booking-modal-title"><div class="booking-modal-header"><h3 class="booking-modal-title" id="booking-modal-title" data-booking-title>Choose your service</h3><button type="button" class="booking-modal-close" data-booking-close aria-label="Close booking preview">×</button></div><div class="booking-modal-steps" aria-hidden="true"><span class="booking-modal-step"></span><span class="booking-modal-step"></span><span class="booking-modal-step"></span><span class="booking-modal-step"></span><span class="booking-modal-step"></span></div><div class="booking-modal-body" data-booking-body></div><div class="booking-modal-footer"><button type="button" class="booking-modal-linkbutton" data-booking-back>Back</button><button type="button" class="booking-modal-button" data-booking-next>Continue</button></div><span class="booking-sr-live" data-booking-live aria-live="polite"></span></div></div>';
    root.appendChild(wrapper.firstElementChild);
  }
  installModal();
  var modal = root.querySelector('[data-booking-modal]');
  var body = root.querySelector('[data-booking-body]');
  var title = root.querySelector('[data-booking-title]');
  var next = root.querySelector('[data-booking-next]');
  var back = root.querySelector('[data-booking-back]');
  var live = root.querySelector('[data-booking-live]');
  var phone = ${phoneLiteral};
  var step = 0;
  var state = { service: null, artist: null, date: null, time: null, name: '', contact: '', note: '' };
  var services = [
    { name: 'Classic Manicure', detail: 'Shape, cuticle care, and polish finish.', time: '30 min', price: 'CAD 25' },
    { name: 'Gel Nail Extension', detail: 'Durable extension set with a glossy finish.', time: '75 min', price: 'CAD 55' },
    { name: 'Signature Pedicure', detail: 'Soak, scrub, massage, and complete grooming.', time: '60 min', price: 'CAD 45' },
    { name: 'Custom Nail Art', detail: 'A design consultation for personalized details.', time: '45 min', price: 'By quote' }
  ];
  var artists = [
    { name: 'First available artist', detail: 'Fastest matching appointment path.', initials: 'FA' },
    { name: 'Nail Care Specialist', detail: 'Manicures, gels, and natural nail care.', initials: 'NC' },
    { name: 'Senior Technician', detail: 'Structured overlays, fills, and detailed finishing.', initials: 'ST' },
    { name: 'Aesthetic Artist', detail: 'Custom art, polish details, and visual styling.', initials: 'AA' }
  ];
  var times = ['10:00 AM','11:30 AM','1:00 PM','2:30 PM','4:00 PM','5:30 PM'];
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function(ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }
  function dayOptions() {
    var days = [];
    var now = new Date();
    for (var i = 1; i <= 10; i += 1) {
      var d = new Date(now);
      d.setDate(now.getDate() + i);
      days.push({ iso: d.toISOString(), label: d.toLocaleDateString('en-CA', { weekday: 'short', month: 'short', day: 'numeric' }) });
    }
    return days;
  }
  function card(kind, index, item, selected) {
    var meta = kind === 'artist' ? item.detail : item.detail + ' · ' + item.time + ' · ' + item.price;
    var avatar = kind === 'artist' ? '<span class="booking-artist-avatar">' + esc(item.initials) + '</span>' : '';
    return '<button type="button" class="booking-option-card' + (selected ? ' is-selected' : '') + '" data-' + kind + '-index="' + index + '">' +
      '<span>' + avatar + '<span class="booking-option-title">' + esc(item.name) + '</span><span class="booking-option-meta">' + esc(meta) + '</span></span>' +
      '<span class="booking-option-price">' + (selected ? 'Selected' : 'Select') + '</span>' +
      '</button>';
  }
  function summaryRows() {
    var service = services[state.service] || services[0];
    var artist = artists[state.artist] || artists[0];
    var date = state.date ? new Date(state.date).toLocaleDateString('en-CA', { weekday: 'short', month: 'short', day: 'numeric' }) : 'Date not selected';
    return '<div class="booking-summary-row"><span>Service</span><strong>' + esc(service.name) + '</strong></div>' +
      '<div class="booking-summary-row"><span>Artist</span><strong>' + esc(artist.name) + '</strong></div>' +
      '<div class="booking-summary-row"><span>Date</span><strong>' + esc(date) + '</strong></div>' +
      '<div class="booking-summary-row"><span>Time</span><strong>' + esc(state.time || 'Time not selected') + '</strong></div>';
  }
  function renderServices() {
    body.innerHTML = '<span class="booking-modal-kicker">Step 1 of 5</span><h4 class="booking-modal-title">Choose your service</h4><div class="booking-modal-grid">' +
      services.map(function(item, index) { return card('service', index, item, state.service === index); }).join('') + '</div>';
  }
  function renderArtists() {
    body.innerHTML = '<span class="booking-modal-kicker">Step 2 of 5</span><h4 class="booking-modal-title">Choose your artist</h4><p class="booking-muted-copy">This demo shows the experience your new site can offer. The salon confirms the final match.</p><div class="booking-modal-grid">' +
      artists.map(function(item, index) { return card('artist', index, item, state.artist === index); }).join('') + '</div>';
  }
  function renderDates() {
    body.innerHTML = '<span class="booking-modal-kicker">Step 3 of 5</span><h4 class="booking-modal-title">Pick a date</h4><div class="booking-date-grid">' +
      dayOptions().map(function(item) { return '<button type="button" class="booking-date-button' + (state.date === item.iso ? ' is-selected' : '') + '" data-date="' + esc(item.iso) + '">' + esc(item.label) + '</button>'; }).join('') + '</div>';
  }
  function renderTimes() {
    body.innerHTML = '<span class="booking-modal-kicker">Step 4 of 5</span><h4 class="booking-modal-title">Pick a time</h4><p class="booking-muted-copy">Times are a visual demo. The salon confirms availability manually.</p><div class="booking-time-grid">' +
      times.map(function(item) { return '<button type="button" class="booking-time-button' + (state.time === item ? ' is-selected' : '') + '" data-time="' + esc(item) + '">' + esc(item) + '</button>'; }).join('') + '</div>';
  }
  function renderDetails() {
    body.innerHTML = '<span class="booking-modal-kicker">Step 5 of 5</span><h4 class="booking-modal-title">Your details</h4><div class="booking-summary-card">' + summaryRows() + '</div>' +
      '<div class="booking-field-grid"><label class="booking-field"><span class="booking-field-label">Name</span><input class="booking-field-control" data-detail="name" value="' + esc(state.name) + '" placeholder="Your name"></label>' +
      '<label class="booking-field"><span class="booking-field-label">Phone or email</span><input class="booking-field-control" data-detail="contact" value="' + esc(state.contact) + '" placeholder="How should the salon reach you?"></label>' +
      '<label class="booking-field"><span class="booking-field-label">Notes</span><textarea class="booking-field-control" data-detail="note" rows="3" placeholder="Design ideas, allergies, or timing notes">' + esc(state.note) + '</textarea></label></div>';
  }
  function renderConfirm() {
    body.innerHTML = '<div class="booking-confirm-card"><span class="booking-confirm-icon">✓</span><h4 class="booking-modal-title">Booking request preview complete</h4><p class="booking-muted-copy">A live site would send this request to the salon. For this draft, call ' + esc(phone) + ' to confirm details.</p><div class="booking-summary-card">' + summaryRows() + '</div></div>';
  }
  function canContinue() {
    if (step === 0) return state.service !== null;
    if (step === 1) return state.artist !== null;
    if (step === 2) return Boolean(state.date);
    if (step === 3) return Boolean(state.time);
    return true;
  }
  function render() {
    var labels = ['Choose your service','Choose your artist','Pick a date','Pick a time','Your details','Request preview'];
    title.textContent = labels[step];
    root.querySelectorAll('.booking-modal-step').forEach(function(el, index) { el.classList.toggle('is-active', index <= Math.min(step, 4)); });
    back.hidden = step === 0 || step === 5;
    next.hidden = step === 5;
    next.textContent = step === 4 ? 'Confirm request' : 'Continue';
    if (step === 0) renderServices();
    if (step === 1) renderArtists();
    if (step === 2) renderDates();
    if (step === 3) renderTimes();
    if (step === 4) renderDetails();
    if (step === 5) renderConfirm();
    next.disabled = !canContinue();
    live.textContent = labels[step];
  }
  function open() { modal.hidden = false; modal.setAttribute('aria-hidden','false'); step = 0; render(); }
  function close() { modal.hidden = true; modal.setAttribute('aria-hidden','true'); }
  root.addEventListener('click', function(event) {
    var target = event.target;
    var openButton = target.closest('[data-booking-open]');
    if (openButton) { event.preventDefault(); open(); return; }
    if (target.closest('[data-booking-close]')) { close(); return; }
    if (target.closest('[data-booking-back]')) { if (step > 0) { step -= 1; render(); } return; }
    if (target.closest('[data-booking-next]')) { if (step === 4) { root.querySelectorAll('[data-detail]').forEach(function(input) { state[input.getAttribute('data-detail')] = input.value; }); } if (canContinue() && step < 5) { step += 1; render(); } return; }
    var service = target.closest('[data-service-index]');
    if (service) { state.service = Number(service.getAttribute('data-service-index')); render(); return; }
    var artist = target.closest('[data-artist-index]');
    if (artist) { state.artist = Number(artist.getAttribute('data-artist-index')); render(); return; }
    var date = target.closest('[data-date]');
    if (date) { state.date = date.getAttribute('data-date'); render(); return; }
    var time = target.closest('[data-time]');
    if (time) { state.time = time.getAttribute('data-time'); render(); }
  });
  modal.addEventListener('click', function(event) { if (event.target === modal) close(); });
})();`;
}
function renderLiveBookingSection(config: BookingEmbedConfig): string {
  const scriptUrl = escapeHtml(config.scriptUrl);
  const tenantKey = escapeHtml(config.tenantKey);
  const apiOrigin = escapeHtml(config.apiOrigin ?? new URL(config.scriptUrl).origin);
  const mode = escapeHtml(config.mode);
  const trigger = config.mode === 'modal'
    ? '<button type="button" class="booking-live-trigger" data-booking-trigger>Book online</button>'
    : '';
  return `<section data-section="bookingPreview" class="booking-preview-module booking-widget-live">${trigger}<local-business-booking tenant-key="${tenantKey}" api-origin="${apiOrigin}" mode="${mode}"></local-business-booking><script async src="${scriptUrl}"></script></section>`;
}

function renderBookingPreviewSection(business: MergedBusiness): string {
  const rawBusiness = business as unknown as {
    website?: string;
    phone?: string;
    nationalPhoneNumber?: string;
    internationalPhoneNumber?: string;
  };
  const phone = (rawBusiness.phone || rawBusiness.nationalPhoneNumber || rawBusiness.internationalPhoneNumber || '').trim();
  const displayPhone = phone || 'the salon';
  const ctaHint = phone
    ? `Want the full booking setup? You can still call ${escapeHtml(phone)} while reviewing this draft.`
    : 'Want the full booking setup? The salon can connect this preview to its preferred booking process.';

  return `<section data-section="bookingPreview" class="booking-preview-module booking-widget-ready" data-lbp-trusted-widget="booking-modal-v1">
  <div class="booking-preview-container">
    <div class="booking-preview-copy">
      <span class="booking-preview-badge">Interactive booking demo</span>
      <h2 class="booking-preview-heading">Book Your Experience</h2>
      <p class="booking-preview-subheading">A five-step booking flow shows how customers could choose a service, artist, date, time, and share details directly from the new site.</p>
      <div class="booking-progress-rail" aria-label="Booking flow preview steps">
        <div class="booking-progress-step is-active"><span class="step-number">1</span><span class="step-label">Service</span></div>
        <div class="booking-progress-step"><span class="step-number">2</span><span class="step-label">Artist</span></div>
        <div class="booking-progress-step"><span class="step-number">3</span><span class="step-label">Date</span></div>
        <div class="booking-progress-step"><span class="step-number">4</span><span class="step-label">Time</span></div>
        <div class="booking-progress-step"><span class="step-number">5</span><span class="step-label">Details</span></div>
      </div>
      <div class="booking-cta-area">
        <button type="button" class="booking-cta-button" data-booking-open>Book Online</button>
        <span class="booking-muted-copy">${ctaHint}</span>
      </div>
    </div>
    <div class="booking-preview-panel" aria-label="Booking preview summary">
      <div class="booking-services-grid">
        <div class="booking-service-card is-selected"><span><span class="booking-service-name">Classic Manicure</span><span class="booking-service-desc">Essential nail shaping, cuticle care, and polish.</span></span><span class="booking-select-indicator">Selected</span></div>
        <div class="booking-service-card"><span><span class="booking-service-name">Gel Nail Extension</span><span class="booking-service-desc">Durable extension set with a glossy finish.</span></span><span class="booking-select-indicator">Select</span></div>
        <div class="booking-service-card"><span><span class="booking-service-name">Signature Pedicure</span><span class="booking-service-desc">Soak, scrub, massage, and complete grooming.</span></span><span class="booking-select-indicator">Select</span></div>
      </div>
      <div class="booking-artists-grid">
        <div class="booking-artist-card is-selected"><span class="booking-artist-avatar">FA</span><span class="booking-artist-details"><span class="booking-artist-role">First available artist</span><span class="booking-artist-specialty">The salon confirms the final match.</span></span><span class="booking-artist-badge">Selected</span></div>
      </div>
      <div class="booking-chip-list">
        <span class="booking-preference-chip is-selected">Morning Preference</span>
        <span class="booking-preference-chip">Afternoon Preference</span>
        <span class="booking-preference-chip">Evening Preference</span>
        <span class="booking-preference-chip">Weekday Schedule</span>
        <span class="booking-preference-chip">Weekend Schedule</span>
      </div>
    </div>
  </div>
  <script data-lbp-trusted-booking-script="booking-modal-v1">${renderBookingPreviewScript(displayPhone)}</script>
</section>`;
}

function replaceBookingSection(html: string, newHtml: string): string {
  const openRegex = /<([a-zA-Z0-9]+)\b[^>]*data-section\s*=\s*["']bookingPreview["'][^>]*>/i;
  const match = html.match(openRegex);
  if (!match) return html;

  const startIdx = match.index ?? 0;
  const tagOpen = match[0];
  const tagName = match[1];
  const searchStart = startIdx + tagOpen.length;

  let depth = 1;
  const tagRegex = new RegExp(`<(/?)${tagName}\\b[^>]*>`, 'gi');
  tagRegex.lastIndex = searchStart;

  let tagMatch;
  let currentIdx = searchStart;
  while (depth > 0 && (tagMatch = tagRegex.exec(html)) !== null) {
    const isClose = tagMatch[1] === '/';
    if (isClose) {
      depth--;
    } else {
      depth++;
    }
    currentIdx = tagRegex.lastIndex;
  }

  if (depth === 0) {
    return html.substring(0, startIdx) + newHtml + html.substring(currentIdx);
  }

  const fallbackRegex = new RegExp(`<(${tagName})\\b[^>]*data-section\\s*=\\s*["']bookingPreview["'][^>]*>[\\s\\S]*?<\\/\\1>`, 'i');
  return html.replace(fallbackRegex, newHtml);
}

export function processPhotosAndAttributions(html: string, candidates: PhotoCandidate[]): { cleanHtml: string, attributionsHtml: string } {
  const candidateBySrc = new Map<string, PhotoCandidate>();
  for (const c of candidates) {
    if (c.src) {
      candidateBySrc.set(c.src.toLowerCase(), c);
    }
  }

  const matchedCandidates = new Set<PhotoCandidate>();

  // Regex to match <img [attrs]>
  const imgRegex = /<img\b([^>]*)>/gi;
  const cleanHtml = html.replace(imgRegex, (match, attrs) => {
    const srcRegex = /src\s*=\s*["']\s*([^"'\s]+)\s*["']/i;
    const srcMatch = srcRegex.exec(attrs);
    if (!srcMatch) {
      return match;
    }

    const srcVal = srcMatch[1];
    const candidate = candidateBySrc.get(srcVal.toLowerCase());
    if (!candidate) {
      // Strip src if it's not a known Google Place photo candidate URL
      return match.replace(srcRegex, 'src=""');
    }

    matchedCandidates.add(candidate);
    return match;
  });

  const uniqueAttributions = new Set<string>();
  for (const candidate of matchedCandidates) {
    const attrHtml = renderAttributions(candidate);
    if (attrHtml) {
      uniqueAttributions.add(attrHtml);
    }
  }

  let attributionsHtml = '';
  if (uniqueAttributions.size > 0) {
    attributionsHtml = `<div class="photo-attributions" style="margin-top: 32px; padding-top: 16px; border-top: 1px solid rgba(0,0,0,0.1); font-size: 0.8rem; opacity: 0.8;">` +
      Array.from(uniqueAttributions).join('') +
      `</div>`;
  }

  return { cleanHtml, attributionsHtml };
}

export function sanitizeHtml(html: string): string {
  // Decode common HTML entities to prevent bypasses like j&#x61;vascript:
  const decoded = html
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)))
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');

  const stripped = decoded
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (_, attrs, cssContent) => {
      return `<style${attrs}>${sanitizeCss(cssContent)}</style>`;
    })
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, '')
    .replace(/<embed\b[^>]*>[\s\S]*?<\/embed>/gi, '')
    .replace(/<form\b[^>]*>[\s\S]*?<\/form>/gi, '')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '')
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, '');

  // Allowed HTML tag whitelist for complete, model-authored static documents.
  const allowedTags: Record<string, true> = {
    html: true, head: true, body: true, title: true, meta: true, main: true, header: true, footer: true, nav: true,
    section: true, article: true, aside: true, p: true, a: true, div: true, span: true,
    h1: true, h2: true, h3: true, h4: true, h5: true, h6: true,
    ul: true, ol: true, li: true, img: true, figure: true, figcaption: true, button: true, br: true,
    strong: true, em: true, b: true, i: true, small: true,
    dl: true, dt: true, dd: true, table: true, thead: true, tbody: true, tfoot: true, tr: true, th: true, td: true,
    picture: true, time: true, address: true, blockquote: true, cite: true, q: true, hr: true,
    mark: true, sub: true, sup: true, style: true
  };
  const allowedAttrs: Record<string, true> = {
    class: true, id: true, src: true, alt: true, href: true, title: true, lang: true, name: true, content: true,
    charset: true, 'http-equiv': true, rel: true, target: true, type: true, role: true, 'aria-label': true,
    'aria-disabled': true, loading: true, decoding: true, width: true, height: true, style: true, datetime: true, cite: true
  };

  // Match tags like <tag ...> or </tag>. <!doctype html> is intentionally preserved.
  const tagRegex = /<\/?([a-zA-Z1-6]+)\b([^>]*)>/g;
  return stripped.replace(tagRegex, (match, tagName, attrs) => {
    const tagLower = tagName.toLowerCase();
    if (!allowedTags[tagLower]) {
      return ''; // Completely strip forbidden or unsupported tags.
    }

    if (match.startsWith('</')) {
      return `</${tagLower}>`;
    }

    if (tagLower === 'meta' && /http-equiv\s*=\s*["']?refresh["']?/i.test(attrs)) {
      return '';
    }

    // Match attributes name="val" or name='val' or name=val
    const attrRegex = /([a-zA-Z-]+)\s*=\s*("[^"]*"|'[^']*'|[^>\s]+)/gi;
    let cleanAttrs = '';
    let matchAttr;

    while ((matchAttr = attrRegex.exec(attrs)) !== null) {
      const attrName = matchAttr[1].toLowerCase();
      let attrVal = matchAttr[2];

      if ((attrVal.startsWith('"') && attrVal.endsWith('"')) || (attrVal.startsWith("'") && attrVal.endsWith("'"))) {
        attrVal = attrVal.slice(1, -1);
      }

      const isAllowedAttr = Boolean(allowedAttrs[attrName]) ||
                            attrName.startsWith('aria-') ||
                            attrName.startsWith('data-');
      if (!isAllowedAttr) {
        continue; // Drop dangerous attributes like onclick, onerror, and unknown protocol-bearing attrs.
      }

      if (attrName === 'style') {
        const cleanStyle = sanitizeCss(attrVal);
        const valNormalized = cleanStyle.replace(/\s+/g, '').toLowerCase();
        if (valNormalized.includes('javascript:') || valNormalized.includes('data:') || valNormalized.includes('vbscript:')) {
          continue; // Drop the style attribute if it contains unsafe protocols
        }
        attrVal = cleanStyle;
      }

      // Check for javascript/data/vbscript protocols
      const valNormalized = attrVal.replace(/\s+/g, '').toLowerCase();
      if (valNormalized.includes('javascript:') || valNormalized.includes('data:') || valNormalized.includes('vbscript:')) {
        continue; // Drop attributes containing javascript: URIs
      }

      if (tagLower === 'a' && attrName === 'target' && attrVal === '_blank' && !/\bnoopener\b/i.test(attrs)) {
        cleanAttrs += ' rel="noopener noreferrer"';
      }

      const escapedVal = attrVal.replace(/"/g, '&quot;');
      cleanAttrs += ` ${attrName}="${escapedVal}"`;
    }

    return `<${tagLower}${cleanAttrs}>`;
  });
}

function decodeCssEscapes(css: string): string {
  return css.replace(/\\([0-9a-fA-F]{1,6}\s?|.)/g, (_match, escaped: string) => {
    const hex = /^[0-9a-fA-F]/.test(escaped) ? escaped.trim() : '';
    if (!hex) return escaped;
    const codePoint = parseInt(hex, 16);
    return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : '';
  });
}

export function sanitizeCss(css: string): string {
  // Remove CSS expressions, behaviors, HTML imports, @import, and url() blocks (prevents external loads & javascript in styles)
  let clean = decodeCssEscapes(css)
    .replace(/expression\s*\([\s\S]*?\)/gi, '')
    .replace(/(^|[;{]\s*)behavior\s*:\s*[^;}]+;?/gi, '$1')
    .replace(/@import\s+[^;]+/gi, '')
    .replace(/url\s*\([\s\S]*?\)/gi, 'none');
  return clean;
}

function isCompleteHtmlDocument(html: string): boolean {
  return /<!doctype\s+html\b/i.test(html) &&
    /<html\b/i.test(html) &&
    /<head\b/i.test(html) &&
    /<\/head>/i.test(html) &&
    /<body\b/i.test(html) &&
    /<\/body>/i.test(html);
}

function injectBeforeClosingBody(html: string, content: string): string {
  if (!content) {
    return html;
  }
  return html.replace(/<\/body>/i, `${content}\n</body>`);
}

function replaceMapPlaceholders(text: string, mapsBrowserKey: string, mapsMapId: string): string {
  return text
    .split('__GOOGLE_MAPS_BROWSER_API_KEY__').join(mapsBrowserKey)
    .split('__GOOGLE_MAPS_MAP_ID__').join(mapsMapId)
    .split('GOOGLE_MAPS_BROWSER_API_KEY').join(mapsBrowserKey)
    .split('GOOGLE_MAPS_MAP_ID').join(mapsMapId);
}

export function normalizeMaps(html: string, mapsBrowserKey: string, mapsMapId: string): string {
  let processedHtml = replaceMapPlaceholders(html, mapsBrowserKey, mapsMapId);

  const gmpMapRegex = /<gmp-map\b([^>]*?)(?:>([\s\S]*?)<\/gmp-map>|\/>)/gi;
  processedHtml = processedHtml.replace(gmpMapRegex, (match, attrsStr, innerContent) => {
    const attrs = parseAttributes(attrsStr);

    if (mapsBrowserKey) {
      if (mapsMapId) {
        attrs['map-id'] = mapsMapId;
      }
      const serializedAttrs = Object.entries(attrs)
        .map(([name, value]) => `${name}="${escapeAttr(value)}"`)
        .join(' ');
      return `<gmp-map ${serializedAttrs}>${innerContent || ''}</gmp-map>`;
    }

    const center = attrs['center']?.trim() ?? '';
    const zoomAttr = attrs['zoom']?.trim() ?? '';
    const centerRegex = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;
    if (!centerRegex.test(center)) {
      return match;
    }

    const zoom = /^\d+$/.test(zoomAttr) ? zoomAttr : '14';
    const iframeSrc = `https://www.google.com/maps?q=${encodeURIComponent(center)}&z=${encodeURIComponent(zoom)}&output=embed`;
    const iframeAttrs: Record<string, string> = {
      src: iframeSrc,
      title: attrs['title'] || attrs['aria-label'] || 'Google Maps location',
      loading: 'lazy',
      referrerpolicy: 'no-referrer-when-downgrade',
      style: attrs['style'] || 'width:100%;height:100%;min-height:320px;border:0;display:block;'
    };

    for (const attr of ['id', 'class', 'width', 'height']) {
      if (attrs[attr] !== undefined) {
        iframeAttrs[attr] = attrs[attr];
      }
    }

    const serializedIframeAttrs = Object.entries(iframeAttrs)
      .map(([name, value]) => `${name}="${escapeAttr(value)}"`)
      .join(' ');
    return `<iframe ${serializedIframeAttrs}></iframe>`;
  });

  // (b) & (c) handle script loader
  const scriptRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let keptLoader = false;

  processedHtml = processedHtml.replace(scriptRegex, (match, attrsStr, innerContent) => {
    const attrs = parseAttributes(attrsStr);
    const src = attrs['src'];

    if (src && src.includes('maps.googleapis.com/maps/api/js')) {
      if (keptLoader) {
        return '';
      }

      try {
        const decodedSrc = src.replace(/&amp;/gi, '&');
        const url = new URL(decodedSrc, 'https://maps.googleapis.com');
        if (mapsBrowserKey) {
          url.searchParams.set('key', mapsBrowserKey);
        }
        const currentKey = url.searchParams.get('key')?.trim();
        if (!currentKey) {
          return '';
        }
        url.searchParams.set('loading', 'async');
        url.searchParams.set('v', 'beta');

        const existingLibs = url.searchParams.get('libraries') || '';
        const libSet = new Set(existingLibs.split(',').map(s => s.trim()).filter(Boolean));
        libSet.add('maps');
        libSet.add('marker');
        libSet.add('places');
        url.searchParams.set('libraries', Array.from(libSet).join(','));

        keptLoader = true;
        return `<script src="${escapeAttr(url.toString())}" async defer>${innerContent}</script>`;
      } catch {
        keptLoader = true;
        return match;
      }
    }

    return match;
  });

  // If no loader kept, and mapsBrowserKey exists, check if we need to inject the loader
  if (!keptLoader && mapsBrowserKey) {
    const hasGmpComponents = /<gmp-[a-zA-Z0-9\-]+/i.test(processedHtml);
    if (hasGmpComponents) {
      const url = new URL('https://maps.googleapis.com/maps/api/js');
      url.searchParams.set('key', mapsBrowserKey);
      url.searchParams.set('loading', 'async');
      url.searchParams.set('v', 'beta');
      url.searchParams.set('libraries', 'maps,marker,places');

      const newScript = `<script src="${escapeAttr(url.toString())}" async defer></script>`;
      if (/<\/head>/i.test(processedHtml)) {
        processedHtml = processedHtml.replace(/<\/head>/i, `\n${newScript}\n</head>`);
      } else {
        processedHtml = newScript + '\n' + processedHtml;
      }
    }
  }
  if (!mapsBrowserKey) {
    const inlineScriptRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let match;
    while ((match = inlineScriptRegex.exec(processedHtml)) !== null) {
      const attrsStr = match[1];
      const scriptText = match[2];
      if (attrsStr.includes('data-gmp-fallback')) {
        continue;
      }

      const cleanScript = scriptText.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');

      const latMatch = cleanScript.match(/(?:\\?['"]?lat(?:itude)?\\?['"]?)\s*[:=]\s*(-?\d+(?:\.\d+)?)/i);
      const lngMatch = cleanScript.match(/(?:\\?['"]?(?:lng|lon|long(?:itude)?)\\?['"]?)\s*[:=]\s*(-?\d+(?:\.\d+)?)/i);
      if (latMatch && lngMatch) {
        const lat = parseFloat(latMatch[1]);
        const lng = parseFloat(lngMatch[1]);

        let zoom = 16;
        const zoomMatch = cleanScript.match(/(?:\\?['"]?zoom\\?['"]?)\s*[:=]\s*(?:\\?['"]|\\?&quot;)?(\d+)/i);
        if (zoomMatch) {
          zoom = parseInt(zoomMatch[1], 10);
        }

        const targetCandidates = new Set<string>();
        const addTargetCandidate = (target: string): void => {
          const targetId = target.replace(/^[#.]/, '').trim();
          if (targetId) {
            targetCandidates.add(targetId);
          }
        };

        const literalTargetRegex = /(?:\bq|\bquerySelector)\(\s*(?:\\?['"]|\\?&quot;)([#.]?[A-Za-z][\w:-]*)(?:\\?['"]|\\?&quot;)\s*\)/gi;
        let targetMatch;
        while ((targetMatch = literalTargetRegex.exec(cleanScript)) !== null) {
          addTargetCandidate(targetMatch[1]);
        }

        const elementByIdRegex = /\bgetElementById\(\s*(?:\\?['"]|\\?&quot;)([A-Za-z][\w:-]*)(?:\\?['"]|\\?&quot;)\s*\)/gi;
        while ((targetMatch = elementByIdRegex.exec(cleanScript)) !== null) {
          addTargetCandidate(targetMatch[1]);
        }

        for (const targetId of targetCandidates) {
          const escapedTargetId = targetId.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');

          let targetElementRegex = new RegExp(
            '<([a-zA-Z0-9\\-]+)\\b([^>]*\\bid\\s*=\\s*(?:\\\\?[\'"]|\\\\?&quot;)?' + escapedTargetId + '\\b[^>]*)>([\\s\\S]*?)<\\/\\1>',
            'i'
          );
          let elemMatch = processedHtml.match(targetElementRegex);

          if (!elemMatch) {
            targetElementRegex = new RegExp(
              '<([a-zA-Z0-9\\-]+)\\b([^>]*\\bclass\\s*=\\s*(?:\\\\?[\'"]|\\\\?&quot;)?[^>]*?\\b' + escapedTargetId + '\\b[^>]*)>([\\s\\S]*?)<\\/\\1>',
              'i'
            );
            elemMatch = processedHtml.match(targetElementRegex);
          }

          if (elemMatch) {
            const [fullMatch, tagName, attrs, innerContent] = elemMatch;

            if (!innerContent.includes('<iframe') && !innerContent.includes('&lt;iframe')) {
              const iframeSrc = `https://www.google.com/maps?q=${encodeURIComponent(lat + ',' + lng)}&z=${encodeURIComponent(zoom)}&output=embed`;
              const iframeHtml = `<iframe src="${escapeAttr(iframeSrc)}" title="Google Maps location" loading="lazy" referrerpolicy="no-referrer-when-downgrade" style="width:100%;height:100%;min-height:320px;border:0;display:block;"></iframe>`;

              const newElementHtml = `<${tagName} ${attrs}>${iframeHtml}</${tagName}>`;
              processedHtml = processedHtml.replace(fullMatch, newElementHtml);
            }
            break;
          }
        }
      }
    }
  }
  if (!mapsBrowserKey && !processedHtml.includes('data-gmp-fallback="true"')) {
    let hasEvidence = false;
    const scriptTagRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
    let match;
    while ((match = scriptTagRegex.exec(processedHtml)) !== null) {
      const fullScript = match[0];
      const scriptText = match[1];
      if (
        scriptText.includes('<gmp-map') ||
        scriptText.includes('gmp-map') ||
        scriptText.includes('maps.googleapis.com/maps/api/js') ||
        scriptText.includes('maps.googleapis.com') ||
        fullScript.includes('maps.googleapis.com')
      ) {
        hasEvidence = true;
        break;
      }
    }

    if (hasEvidence) {
      const fallbackScript = `<script data-gmp-fallback="true">
(function() {
  function replaceMap(el) {
    if (el.dataset.gmpReplaced) return;
    const center = el.getAttribute('center');
    if (!center) return;
    const parts = center.split(',').map(function(s) { return s.trim(); });
    if (parts.length !== 2) return;
    const lat = parseFloat(parts[0]);
    const lng = parseFloat(parts[1]);
    if (isNaN(lat) || isNaN(lng)) return;
    let zoom = 14;
    const zoomAttr = el.getAttribute('zoom');
    if (zoomAttr) {
      const z = parseInt(zoomAttr, 10);
      if (!isNaN(z)) zoom = z;
    }
    el.dataset.gmpReplaced = 'true';
    const iframe = document.createElement('iframe');
    iframe.src = 'https://www.google.com/maps?q=' + encodeURIComponent(lat + ',' + lng) + '&z=' + zoom + '&output=embed';
    ['id', 'class', 'style', 'width', 'height', 'title', 'aria-label'].forEach(function(attr) {
      const val = el.getAttribute(attr);
      if (val !== null) iframe.setAttribute(attr, val);
    });
    if (!iframe.getAttribute('style')) {
      iframe.setAttribute('style', 'width:100%;height:100%;min-height:320px;border:0;display:block;');
    }
    iframe.setAttribute('loading', 'lazy');
    iframe.setAttribute('referrerpolicy', 'no-referrer-when-downgrade');
    if (el.parentNode) {
      el.parentNode.replaceChild(iframe, el);
    }
  }
  function scan() {
    var elements = document.querySelectorAll('gmp-map[center]');
    for (var i = 0; i < elements.length; i++) {
      replaceMap(elements[i]);
    }
  }
  scan();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scan);
  }
  if (document.body) {
    new MutationObserver(scan).observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['center']
    });
  }
})();
</script>`;
      if (/<\/body>/i.test(processedHtml)) {
        processedHtml = processedHtml.replace(/<\/body>/i, `\n${fallbackScript}\n</body>`);
      } else {
        processedHtml = processedHtml + '\n' + fallbackScript;
      }
    }
  }

  return processedHtml;
}

function bookingCsp(booking?: BookingEmbedConfig): string {
  const scriptOrigin = booking ? new URL(booking.scriptUrl).origin : '';
  const apiOrigin = booking ? new URL(booking.apiOrigin ?? scriptOrigin).origin : '';
  const connectOrigins = [...new Set([scriptOrigin, apiOrigin].filter(Boolean))];
  return `default-src 'none'; script-src 'unsafe-inline'${scriptOrigin ? ` ${scriptOrigin}` : ''}; connect-src 'self'${connectOrigins.length ? ` ${connectOrigins.join(' ')}` : ''}; style-src 'unsafe-inline'; img-src *; media-src *;`;
}

function injectBookingCsp(html: string, booking: BookingEmbedConfig): string {
  const withoutExistingCsp = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?Content-Security-Policy["']?[^>]*>/gi, '');
  return withoutExistingCsp.replace(/<\/head>/i, `<meta http-equiv="Content-Security-Policy" content="${bookingCsp(booking)}">\n</head>`);
}

function injectSafetyHeadContent(html: string, css: string, booking?: BookingEmbedConfig): string {
  const withoutExistingCsp = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?Content-Security-Policy["']?[^>]*>/gi, '');
  return withoutExistingCsp.replace(/<\/head>/i, `<meta http-equiv="Content-Security-Policy" content="${bookingCsp(booking)}">\n<style>\n${css}\n</style>\n</head>`);
}

function parseAttributes(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([a-zA-Z0-9_\-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let match;
  while ((match = attrRegex.exec(attrStr)) !== null) {
    const name = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[name] = value;
  }
  return attrs;
}

function normalizeJsEscapes(js: string): string {
  const jsKeywordsAndGlobals = /\\(const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|default|try|catch|finally|throw|new|this|typeof|instanceof|delete|void|class|extends|super|import|export|yield|await|async|debugger|with|in|window|document|console|getElementById|querySelector|querySelectorAll|addEventListener|DOMContentLoaded|localStorage|sessionStorage|fetch|onload|target|event|JSON|Math|Date|Array|Object|String|Number|Boolean|RegExp|Error|Promise|location|navigator|history)\b/g;
  return js.replace(jsKeywordsAndGlobals, '$1');
}

export function renderBusinessSite({
  business,
  brand,
  googleMapsBrowserApiKey,
  googleMapsMapId,
  bookingEmbed
}: {
  business: MergedBusiness;
  brand: BrandPlan;
  googleMapsBrowserApiKey?: string;
  googleMapsMapId?: string;
  bookingEmbed?: BookingEmbedConfig;
}): string {
  const htmlContent = brand?.page_html;
  const cssContent = brand?.page_css;

  if (typeof htmlContent !== 'string' || htmlContent.trim() === '' ||
      typeof cssContent !== 'string' || cssContent.trim() === '') {
    throw new Error('Generated site rendering requires model-authored page_html and page_css; deterministic template fallback is disabled.');
  }

  const isTrustedOmp = brand.trustedOmpOutput === true;
  const rawBusiness = business as unknown as {
    category?: string;
    primary_type?: string;
    primaryType?: string;
    types?: string | string[];
  };
  const cat = rawBusiness.category || '';
  const pType = rawBusiness.primary_type || rawBusiness.primaryType || '';
  const typesStr = Array.isArray(rawBusiness.types)
    ? rawBusiness.types.join(', ')
    : String(rawBusiness.types || '');
  const isNailSalon = (
    /nail/i.test(cat) || /beauty[ -_]?salon/i.test(cat) ||
    /nail/i.test(pType) || /beauty[ -_]?salon/i.test(pType) ||
    /nail/i.test(typesStr) || /beauty[ -_]?salon/i.test(typesStr)
  );
  const liveBookingEmbed = isNailSalon
    ? bookingEmbed ?? (validateBookingEmbedConfig(business.bookingEmbed) ? business.bookingEmbed : undefined)
    : undefined;

  if (isTrustedOmp) {
    if (!isCompleteHtmlDocument(htmlContent)) {
      throw new Error('Generated site rendering requires page_html to be a complete HTML document with doctype, html, head, and body tags.');
    }

    const mapsBrowserKey = googleMapsBrowserApiKey || process.env.GOOGLE_MAPS_BROWSER_API_KEY || '';
    const mapsMapId = googleMapsMapId || process.env.GOOGLE_MAPS_MAP_ID || '';
    
    let processedHtml = replaceMapPlaceholders(htmlContent, mapsBrowserKey, mapsMapId);

    // Fill empty/missing img src attributes with allowed photo candidates
    const candidates = business.photoCandidates || [];
    const candidateById = new Map<string, PhotoCandidate>();
    for (const c of candidates) {
      if (c.photoId) {
        candidateById.set(c.photoId.toLowerCase(), c);
      }
    }

    let seqIndex = 0;
    processedHtml = processedHtml.replace(/<img\b([^>]*)>/gi, (imgTag, attrsStr) => {
      const attrs = parseAttributes(attrsStr);
      const hasSrc = 'src' in attrs;
      const srcVal = attrs['src']?.trim() ?? '';
      const isMissingSrc = !hasSrc || srcVal === '' || srcVal === '#';

      if (isMissingSrc) {
        const photoIdAttr = attrs['data-photo-id'] || attrs['photo-id'] || attrs['id'];
        let chosenCandidate: PhotoCandidate | undefined;
        if (photoIdAttr) {
          const cleanId = photoIdAttr.trim().toLowerCase();
          chosenCandidate = candidateById.get(cleanId);
          if (!chosenCandidate && !cleanId.startsWith('photo_')) {
            chosenCandidate = candidateById.get(`photo_${cleanId}`);
          }
          if (!chosenCandidate && cleanId.startsWith('photo_')) {
            chosenCandidate = candidateById.get(cleanId.slice(6));
          }
        }

        if (!chosenCandidate && candidates.length > 0) {
          chosenCandidate = candidates[seqIndex % candidates.length];
          seqIndex++;
        }

        if (chosenCandidate) {
          const escapedSrc = escapeAttr(chosenCandidate.src);
          if (hasSrc) {
            const srcRegex = /(src\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s>]+)/i;
            if (srcRegex.test(attrsStr)) {
              return `<img ${attrsStr.replace(srcRegex, `$1"${escapedSrc}"`)}>`;
            } else {
              return `<img src="${escapedSrc}" ${attrsStr}>`;
            }
          } else {
            return `<img src="${escapedSrc}"${attrsStr.startsWith(' ') ? '' : ' '}${attrsStr}>`;
          }
        }
      }
      return imgTag;
    });

    processedHtml = normalizeMaps(processedHtml, mapsBrowserKey, mapsMapId);

    const processedCss = replaceMapPlaceholders(cssContent, mapsBrowserKey, mapsMapId);
    let processedJs = typeof brand.page_js === 'string'
      ? replaceMapPlaceholders(brand.page_js, mapsBrowserKey, mapsMapId)
      : '';

    if (processedJs) {
      processedJs = normalizeJsEscapes(processedJs);
      if (/<script\b|<\/script>/i.test(processedJs)) {
        throw new Error('page_js must be plain JavaScript and cannot contain <script> or </script> tags.');
      }
    }


    const ompNames = new Set<string>();
    const ompRegex = /__omp_[A-Za-z0-9_]+/g;
    for (const match of processedHtml.matchAll(ompRegex)) {
      ompNames.add(match[0]);
    }
    for (const match of processedCss.matchAll(ompRegex)) {
      ompNames.add(match[0]);
    }
    if (processedJs) {
      for (const match of processedJs.matchAll(ompRegex)) {
        ompNames.add(match[0]);
      }
    }

    if (ompNames.size > 0) {
      const sortedHelpers = Array.from(ompNames).sort();
      const compatScript = [
        '<script>',
        '(function() {',
        `  const helpers = ${JSON.stringify(sortedHelpers)};`,
        '  for (const name of helpers) {',
        '    if (typeof window[name] !== \'function\') {',
        '      window[name] = function() {',
        '        if (typeof console !== \'undefined\' && typeof console.warn === \'function\') {',
        '          console.warn(\'OMP helper \' + name + \' called in browser; returning inert fallback.\');',
        '        }',
        '        return false;',
        '      };',
        '    }',
        '  }',
        '})();',
        '</script>'
      ].join('\n');

      processedHtml = processedHtml.replace(/(<head\b[^>]*>)/i, `$1\n${compatScript}`);
    }
    // Inject page_css before </head> if not already present
    if (cssContent) {
      const normalizedCss = processedCss.replace(/\s+/g, '');
      const normalizedHtml = processedHtml.replace(/\s+/g, '');
      if (!normalizedHtml.includes(normalizedCss)) {
        processedHtml = processedHtml.replace(/<\/head>/i, `\n<style>\n${processedCss}\n</style>\n</head>`);
      }
    }

    // Inject page_js before </body> if provided
    if (processedJs) {
      processedHtml = processedHtml.replace(/<\/body>/i, `\n<script>\n${processedJs}\n</script>\n</body>`);
    }

    if (liveBookingEmbed) {
      processedHtml = replaceBookingSection(processedHtml, renderLiveBookingSection(liveBookingEmbed));
    }
    return liveBookingEmbed ? injectBookingCsp(processedHtml, liveBookingEmbed) : processedHtml;
  }

  const provenancePhrase = hasPublicProvenance(htmlContent);
  if (provenancePhrase) {
    throw new Error(`Generated page_html contains forbidden public provenance phrase: "${provenancePhrase}"`);
  }

  if (!isCompleteHtmlDocument(htmlContent)) {
    throw new Error('Generated site rendering requires page_html to be a complete HTML document with doctype, html, head, and body tags.');
  }

  const cleanHtml = sanitizeHtml(htmlContent);
  if (!isCompleteHtmlDocument(cleanHtml)) {
    throw new Error('Generated site rendering could not preserve a safe complete HTML document after sanitization.');
  }

  let cleanCss = sanitizeCss(cssContent);
  let processedHtml = cleanHtml;

  if (isNailSalon) {
    processedHtml = replaceBookingSection(
      processedHtml,
      liveBookingEmbed ? renderLiveBookingSection(liveBookingEmbed) : renderBookingPreviewSection(business),
    );
    if (!liveBookingEmbed) cleanCss = cleanCss + '\n' + BOOKING_PREVIEW_CSS;
  }

  const { cleanHtml: htmlWithPhotoSources, attributionsHtml } = processPhotosAndAttributions(processedHtml, business.photoCandidates || []);
  const htmlWithAttributions = injectBeforeClosingBody(htmlWithPhotoSources, attributionsHtml);
  const renderedHtml = injectSafetyHeadContent(htmlWithAttributions, cleanCss, liveBookingEmbed);
  const finalProvenancePhrase = hasPublicProvenance(renderedHtml);
  if (finalProvenancePhrase) {
    throw new Error(`Final rendered HTML contains forbidden public provenance phrase: "${finalProvenancePhrase}"`);
  }
  return renderedHtml;
}

export interface KeptSiteStorageMetadata {
  provider: 'cloudflare-r2';
  bucket: string;
  key: string;
  etag?: string;
  size_bytes: number;
  sha256: string;
  content_type: 'application/zip';
  contains: string[];
  uploaded_at: string;
}

export interface KeptSiteHostingScaffold {
  provider: 'cloudflare-pages';
  status: 'scaffolded';
  project_name: string | null;
  planned_url: string | null;
  publish_source: 'generated-site-public-files';
  customer_safe_publish_required: true;
}

export interface KeptSiteVersion {
  id: string;
  kept_at: string;
  source_generated_at: string;
  storage: KeptSiteStorageMetadata;
  hosting: KeptSiteHostingScaffold;
}

export interface PublishedDeployment {
  id: string;
  url?: string;
  project: string;
  published_at: string;
  source_generated_at: string;
}
export interface ManifestSiteEntry {
  place_id: string;
  name: string;
  slug: string;
  site_dir: string;
  site_index: string;
  status: string;
  warnings: string[];
  generated_at?: string;
  keep_status?: 'not_kept' | 'kept';
  latest_kept_version?: KeptSiteVersion;
  kept_versions?: KeptSiteVersion[];
  publish_status?: 'unpublished' | 'publishing' | 'published' | 'failed';
  latest_published_deployment?: PublishedDeployment;
  published_deployments?: PublishedDeployment[];
}

export interface Manifest {
  generated_at: string | null;
  output_dir: string;
  sites: ManifestSiteEntry[];
}

export async function readSiteManifest(manifestPath: string, outputDir: string): Promise<Manifest> {
  try {
    const content = await fs.readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(content) as Record<string, unknown>;
    return {
      generated_at: typeof manifest.generated_at === 'string' ? manifest.generated_at : null,
      output_dir: typeof manifest.output_dir === 'string' ? manifest.output_dir : outputDir,
      sites: Array.isArray(manifest.sites) ? (manifest.sites as ManifestSiteEntry[]) : []
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      return { generated_at: null, output_dir: outputDir, sites: [] };
    }
    throw error;
  }
}

export async function writeSiteManifest(manifestPath: string, manifest: Manifest): Promise<void> {
  await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
}

export interface GenerateBusinessSitesOptions {
  businesses: ProspectPlace[];
  placesClient: PlacesClient;
  llmClient: BrandPlanClient;
  outputDir: string;
  businessId?: string | null;
  maxPhotoCandidates?: number;
  maxSelectedPhotos?: number;
  styleReferenceGuide?: string;
  revisionRequest?: string;
  currentDraft?: BrandPlan;
  onProgress?: SiteGenerationProgressCallback;
  googleMapsBrowserApiKey?: string;
  googleMapsMapId?: string;
  bookingEmbed?: BookingEmbedConfig;
}


export async function generateBusinessSites({
  businesses,
  placesClient,
  llmClient,
  outputDir,
  businessId = null,
  maxPhotoCandidates = 10,
  maxSelectedPhotos = 6,
  styleReferenceGuide = '',
  revisionRequest,
  currentDraft,
  onProgress,
  googleMapsBrowserApiKey,
  googleMapsMapId,
  bookingEmbed
}: GenerateBusinessSitesOptions): Promise<Manifest> {
  const emitProgress = (event: SiteGenerationProgressEvent) => {
    onProgress?.(event);
  };

  const selectedBusinesses = businessId === null
    ? businesses
    : businesses.filter(business => business.place_id === businessId);

  if (businessId !== null && selectedBusinesses.length === 0) {
    throw new Error(`Business not found: ${businessId}`);
  }

  await fs.mkdir(outputDir, { recursive: true });
  const manifestPath = path.join(outputDir, 'manifest.json');
  const manifest = await readSiteManifest(manifestPath, outputDir);
  const previousByPlaceId = new Map<string, ManifestSiteEntry>(
    manifest.sites.map(site => [site.place_id, site])
  );
  const generatedSites: ManifestSiteEntry[] = [];

  for (const lead of selectedBusinesses) {
    const warnings: string[] = [];
    emitProgress({ stage: 'details', message: 'Fetching Google details' });
    const details = await placesClient.details({ placeId: lead.place_id });
    emitProgress({ stage: 'assets', message: 'Resolving reviews and photos' });
    const reviews = normalizeReviews(details);
    const photoCandidates = await collectPhotoCandidates({ details, placesClient, maxPhotoCandidates, warnings });

    if (reviews.length === 0 && photoCandidates.length === 0) {
      throw new Error(`Generation failed: details source is missing reviews and photos. A custom website cannot be drafted without brand assets.`);
    }

    const preBrandBusiness = mergeBusinessDetails({ lead, details, photoCandidates, photoPlan: [] });
    preBrandBusiness.reviews = reviews;
    preBrandBusiness.photoCandidates = photoCandidates;
    if (styleReferenceGuide.trim()) {
      preBrandBusiness.referenceStyleGuide = styleReferenceGuide.trim();
    }

    // Fetch and scrape business website homepage content (for design critique and fallback services)
    if (lead.website) {
      try {
        const homepageHtml = await fetchWithSsrfGuard(lead.website);
        // Extract body tag content
        const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(homepageHtml);
        const bodyHtml = bodyMatch ? bodyMatch[1] : homepageHtml;
        
        // Strip script/style tags and extract text
        const cleanText = bodyHtml
          .replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gi, '')
          .replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, '')
          .replace(/<[^>]*>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        
        preBrandBusiness.websiteContent = cleanText.slice(0, 8000); // 8k chars limit
      } catch (err) {
        warnings.push(`Website content import skipped: ${(err as Error).message}`);
      }
    }
    if (revisionRequest) {
      let draft = currentDraft;
      if (!draft) {
        const previousEntry = previousByPlaceId.get(lead.place_id);
        if (previousEntry?.site_dir) {
          const outputRoot = await fs.realpath(outputDir);
          const configuredSiteDir = previousEntry.site_dir;
          const candidateDirs = path.isAbsolute(configuredSiteDir)
            ? [path.resolve(configuredSiteDir)]
            : [path.resolve(configuredSiteDir), path.resolve(outputRoot, configuredSiteDir)];
          for (const candidateDir of new Set(candidateDirs)) {
            try {
              const realSiteDir = await fs.realpath(candidateDir);
              const realRelativePath = path.relative(outputRoot, realSiteDir);
              if (realRelativePath === '' || realRelativePath.startsWith(`..${path.sep}`) || realRelativePath === '..' || path.isAbsolute(realRelativePath)) continue;
              const previousData = JSON.parse(await fs.readFile(path.join(realSiteDir, 'site-data.json'), 'utf8')) as { brand?: BrandPlan };
              draft = previousData.brand;
              if (draft) break;
            } catch {
              // Try the next safe interpretation of a relative manifest path.
            }
          }
        }
      }
      if (draft) preBrandBusiness.currentDraft = draft;
      preBrandBusiness.revisionRequest = revisionRequest;
    }

    emitProgress({ stage: 'strategy', message: 'Starting Mastra site-design network' });
    const brandPlan = await llmClient.generateBrandPlan({ business: preBrandBusiness, onProgress });


    // Post-parse validation for strict: false mode
    if (!brandPlan?.page_html || typeof brandPlan.page_html !== 'string' || brandPlan.page_html.trim() === '' ||
        !brandPlan?.page_css || typeof brandPlan.page_css !== 'string' || brandPlan.page_css.trim() === '' ||
        !brandPlan?.design_rationale || typeof brandPlan.design_rationale !== 'string' || brandPlan.design_rationale.trim() === '') {
      throw new Error('Generation failed: LLM did not return valid page_html, page_css, or design_rationale strings.');
    }
    const photoPlan = validatePhotoPlan({
      photoPlan: brandPlan?.photoPlan,
      photoCandidates,
      maxSelectedPhotos,
      businessName: preBrandBusiness.name,
      warnings
    });
    const brand = { ...brandPlan, photoPlan };
    const business = mergeBusinessDetails({ lead, details, photoCandidates, photoPlan });
    business.reviews = reviews;
    business.photoCandidates = photoCandidates;
    business.photoPlan = photoPlan;

    emitProgress({ stage: 'rendering', message: 'Rendering and saving static site' });
    const slug = slugifyBusiness({ placeId: business.place_id, name: business.name });
    const siteDir = path.join(outputDir, slug);
    const siteIndex = path.join(siteDir, 'index.html');
    const generatedAt = new Date().toISOString();
    await fs.mkdir(siteDir, { recursive: true });

    const html = renderBusinessSite({
      business,
      brand,
      googleMapsBrowserApiKey: googleMapsBrowserApiKey || process.env.GOOGLE_MAPS_BROWSER_API_KEY,
      googleMapsMapId: googleMapsMapId || process.env.GOOGLE_MAPS_MAP_ID,
      bookingEmbed
    });
    const siteData = {
      generated_at: generatedAt,
      source: 'google_places',
      business,
      brand,
      warnings
    };

    await fs.writeFile(siteIndex, html, 'utf8');
    await fs.writeFile(path.join(siteDir, 'site-data.json'), `${JSON.stringify(siteData, null, 2)}\n`, 'utf8');

    const previousEntry = previousByPlaceId.get(business.place_id);
    const published_deployments = previousEntry?.published_deployments;
    const kept_versions = previousEntry?.kept_versions;
    const latest_kept_version = previousEntry?.latest_kept_version;
    let keep_status: 'not_kept' | 'kept' = 'not_kept';
    if (latest_kept_version && latest_kept_version.source_generated_at === generatedAt) {
      keep_status = 'kept';
    }

    const siteEntry: ManifestSiteEntry = {
      place_id: business.place_id,
      name: business.name,
      slug,
      site_dir: siteDir,
      site_index: siteIndex,
      status: 'generated',
      warnings,
      generated_at: generatedAt,
      keep_status,
      ...(latest_kept_version ? { latest_kept_version } : {}),
      publish_status: 'unpublished',
      ...(published_deployments ? { published_deployments } : {}),
      ...(kept_versions ? { kept_versions } : {})
    };
    generatedSites.push(siteEntry);
  }

  const generatedByPlaceId = new Map(generatedSites.map(site => [site.place_id, site]));
  const preservedSites = manifest.sites.filter(site => !generatedByPlaceId.has(site.place_id));
  const updatedManifest = {
    generated_at: new Date().toISOString(),
    output_dir: outputDir,
    sites: [...preservedSites, ...generatedSites]
  };
  await writeSiteManifest(manifestPath, updatedManifest);
  emitProgress({ stage: 'done', message: 'Generated static site' });
  return updatedManifest;
}
