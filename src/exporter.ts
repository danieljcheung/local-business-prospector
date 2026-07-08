export interface Place {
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
}

export function escapeCsvField(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  const str = String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function toCsv(places: Place[]): string {
  const headers = [
    'category',
    'name',
    'has_website',
    'website',
    'phone',
    'international_phone',
    'address',
    'rating',
    'user_rating_count',
    'business_status',
    'primary_type',
    'google_maps_uri',
    'place_id',
    'types',
    'weekday_hours'
  ];

  const rows = places.map(place => {
    return [
      place.category,
      place.name,
      place.has_website,
      place.website,
      place.phone,
      place.international_phone,
      place.address,
      place.rating,
      place.user_rating_count,
      place.business_status,
      place.primary_type,
      place.google_maps_uri,
      place.place_id,
      place.types,
      place.weekday_hours
    ].map(escapeCsvField);
  });

  return [headers.join(','), ...rows.map(row => row.join(','))].join('\n') + '\n';
}

export function toJson(places: Place[]): string {
  return JSON.stringify(places, null, 2) + '\n';
}
