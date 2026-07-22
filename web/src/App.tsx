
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

export interface QueryPlan {
  queries: string[];
  nextPageTokens: Record<string, string | null>;
  canLoadMore: boolean;
  searchMode: string;
  searchScope: 'cheap' | 'rich' | string;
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

export interface GeneratedSiteKeepVersion {
  id: string;
  kept_at: string;
  source_generated_at: string;
  storage: {
    provider: 'cloudflare-r2';
    bucket: string;
    key: string;
    size_bytes: number;
    sha256: string;
    content_type: 'application/zip';
    contains: string[];
    uploaded_at: string;
    etag?: string;
  };
  hosting: {
    provider: 'cloudflare-pages';
    status: 'scaffolded';
    project_name: string | null;
    planned_url: string | null;
    publish_source: 'generated-site-public-files';
    customer_safe_publish_required: true;
  };
}

export interface PublishedDeployment {
  id: string;
  url?: string;
  project: string;
  published_at: string;
  source_generated_at: string;
}

export interface GeneratedSite {
  slug: string;
  site_dir: string;
  place_id: string;
  keep_status?: 'not_kept' | 'kept';
  latest_kept_version?: GeneratedSiteKeepVersion;
  kept_versions?: GeneratedSiteKeepVersion[];
  publish_status?: string;
  latest_published_deployment?: PublishedDeployment;
  published_deployments?: PublishedDeployment[];
}

export interface SavedSearch {
  searchId: string;
  createdAt?: string;
  area?: string;
  categories?: string[];
  searchMode?: string;
  searchScope?: string;
  limit?: number;
  businesses?: ProspectPlace[];
  queryPlan?: QueryPlan;
  diagnostics?: Diagnostics;
  selectedPresets?: {
    nailSalons?: boolean;
    barbers?: boolean;
    beautyServices?: boolean;
    custom?: boolean;
  } | null;
}

import React, { useState, useEffect } from 'react'
import {
  Search,
  Grid,
  List,
  MapPin,
  Phone,
  Globe,
  Sparkles,
  AlertTriangle,
  CheckCircle,
  ChevronDown,
  ChevronUp,
  FileText,
  Info,
  Loader2,
  X,
  Download,
  History,
  Bell,
  Map,
  Layers,
  LayoutDashboard
} from 'lucide-react'

// Import our custom UI components using relative paths
import { Button } from './components/ui/button'
import { Card, CardHeader, CardContent, CardFooter, CardTitle, CardDescription } from './components/ui/card'
import { Badge } from './components/ui/badge'
import { Input } from './components/ui/input'
import { Label } from './components/ui/label'
import { Table, TableHeader, TableBody, TableHead, TableRow, TableCell } from './components/ui/table'
import { Alert, AlertTitle, AlertDescription } from './components/ui/alert'

// Safety check for local/non-local environments
const isLocalMode = typeof window !== 'undefined' && (
  window.location.hostname === 'localhost' ||
  window.location.hostname === '127.0.0.1' ||
  window.location.hostname === '[::1]' ||
  new URLSearchParams(window.location.search).get('local') === 'true'
)

function safePublishedUrl(value: unknown): string | null {
  let candidate: unknown = value
  if (value && typeof value === 'object' && 'url' in value) {
    candidate = value.url
  }
  if (typeof candidate !== 'string') return null

  try {
    const url = new URL(candidate)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return url.toString()
  } catch {
    return null
  }
}

function mergeGeneratedSite(value: unknown, fallback: GeneratedSite): GeneratedSite | null {
  if (
    !value ||
    typeof value !== 'object' ||
    !('slug' in value) ||
    !('site_dir' in value) ||
    !('place_id' in value) ||
    typeof value.slug !== 'string' ||
    typeof value.site_dir !== 'string' ||
    typeof value.place_id !== 'string'
  ) {
    return null
  }

  return {
    ...fallback,
    slug: value.slug,
    site_dir: value.site_dir,
    place_id: value.place_id,
    keep_status: value.keep_status === 'kept' || value.keep_status === 'not_kept'
      ? value.keep_status
      : fallback.keep_status,
    publish_status: typeof value.publish_status === 'string'
      ? value.publish_status
      : undefined,
    latest_published_deployment: value.latest_published_deployment && typeof value.latest_published_deployment === 'object'
      ? value.latest_published_deployment as GeneratedSite['latest_published_deployment']
      : undefined,
    published_deployments: Array.isArray(value.published_deployments)
      ? value.published_deployments as GeneratedSite['published_deployments']
      : undefined
  }
}


const VISIBLE_COUNT_OPTIONS = [20, 50, 100, 200]


const GENERATION_STEPS = [
  'Fetching Google details',
  'Resolving reviews and photos',
  'Brand strategy',
  'Hue palette',
  'Content plan',
  'Photo direction',
  'Section plan',
  'Section drafting',
  'Page composition',
  'Quality evaluation',
  'Regeneration',
  'Saving static site'
]

const STAGE_TO_STEP_INDEX: Record<string, number> = {
  'queued': 0,
  'details': 0,
  'assets': 1,
  'strategy': 2,
  'palette': 3,
  'content': 4,
  'photo-direction': 5,
  'section-plan': 6,
  'section-drafting': 7,
  'composition': 8,
  'evaluation': 9,
  'regeneration': 10,
  'rendering': 11,
  'done': 11,
  'failed': 11
}

function numericValue(value: string | number | null | undefined, fallback = -1): number {
  return value !== '' && value !== null && value !== undefined ? Number(value) : fallback
}

export default function App() {
  // Search Form State
  const [area, setArea] = useState<string>('')
  // Custom Accessibility and Toolbar States
  const [showAdvancedFilters, setShowAdvancedFilters] = useState<boolean>(false)
  const [shouldFocusResults, setShouldFocusResults] = useState<boolean>(false)
  const [isMac, setIsMac] = useState<boolean>(false)

  const resultsHeadingRef = React.useRef<HTMLHeadingElement | null>(null)
  const topSearchInputRef = React.useRef<HTMLInputElement | null>(null)
  const modalRef = React.useRef<HTMLDivElement | null>(null)
  const modalTriggerRef = React.useRef<HTMLElement | null>(null)
  // Polished Dashboard States
  const [activeTab, setActiveTab] = useState<'dashboard' | 'find_leads' | 'saved_searches'>('dashboard')
  const [activeProspectId, setActiveProspectId] = useState<string | null>(null)

  const [presetNailSalons, setPresetNailSalons] = useState<boolean>(true)
  const [presetBarbers, setPresetBarbers] = useState<boolean>(true)
  const [presetBeautyServices, setPresetBeautyServices] = useState<boolean>(false)
  const [presetCustom, setPresetCustom] = useState<boolean>(false)
  const [customCategories, setCustomCategories] = useState<string>('')
  const [searchScope, setSearchScope] = useState<string>('city_area')
  const [radiusMiles, setRadiusMiles] = useState<number>(5)
  const [limit, setLimit] = useState<number>(20) // Default to 20

  // API State
  const [searchId, setSearchId] = useState<string | null>(null)
  const [businesses, setBusinesses] = useState<ProspectPlace[]>([])
  const [queryPlan, setQueryPlan] = useState<QueryPlan | null>(null)
  const [generatedSites, setGeneratedSites] = useState<Record<string, GeneratedSite>>({})
  const [savedSearches, setSavedSearches] = useState<SavedSearch[]>([])
  const [loadingSearches, setLoadingSearches] = useState<boolean>(false)
  const [draftReviews, setDraftReviews] = useState<Record<string, 'Needs Review' | 'Approved' | 'Rejected'>>(() => {
    try {
      const saved = localStorage.getItem('prospector_draft_reviews')
      if (saved) {
        const parsed = JSON.parse(saved)
        if (parsed && typeof parsed === 'object') {
          const validated: Record<string, 'Needs Review' | 'Approved' | 'Rejected'> = {}
          for (const k of Object.keys(parsed)) {
            const val = (parsed as Record<string, unknown>)[k]
            if (val === 'Needs Review' || val === 'Approved' || val === 'Rejected' || val === 'needs_review' || val === 'approved' || val === 'rejected') {
              validated[k] = val === 'approved' ? 'Approved' : val === 'rejected' ? 'Rejected' : 'Needs Review'
            }
          }
          return validated
        }
      }
    } catch {
      // Ignore parsing errors
    }
    return {}
  })

  useEffect(() => {
    try {
      localStorage.setItem('prospector_draft_reviews', JSON.stringify(draftReviews))
    } catch (err) {
      console.error('Failed to save draft reviews:', err)
    }
  }, [draftReviews])
  
  // Status/Loading States
  const [loadingSearch, setLoadingSearch] = useState<boolean>(false)
  const [loadingMore, setLoadingMore] = useState<boolean>(false)
  const [globalStatus, setGlobalStatus] = useState<{ text: string; type: 'info' | 'success' | 'error' } | null>(null)
  const [generatingState, setGeneratingState] = useState<Record<string, { step: number; message?: string }>>({}) // place_id -> { step: number; message?: string }
  const [cardErrors, setCardErrors] = useState<Record<string, string | null>>({}) // place_id -> error string
  const [improvementPrompts, setImprovementPrompts] = useState<Record<string, string>>({})
  const [improvingState, setImprovingState] = useState<Record<string, boolean>>({})
  const [improvementErrors, setImprovementErrors] = useState<Record<string, string | null>>({})
  const [publishingState, setPublishingState] = useState<Record<string, boolean>>({})
  const [publishErrors, setPublishErrors] = useState<Record<string, string | null>>({})
  const [publishedUrls, setPublishedUrls] = useState<Record<string, string>>({})
  const [keepingState, setKeepingState] = useState<Record<string, { message?: string }>>({}) // place_id -> { message?: string }
  const [keepErrors, setKeepErrors] = useState<Record<string, string | null>>({}) // place_id -> error string

  // Bulk Actions & Selection
  const [selectedPlaceIds, setSelectedPlaceIds] = useState<Set<string>>(new Set())
  const [bulkGenerating, setBulkGenerating] = useState<boolean>(false)
  const [enrichingState, setEnrichingState] = useState<Record<string, boolean>>({}) // place_id -> boolean

  // Display/Filter/Sort States
  const [viewMode, setViewMode] = useState<'grid' | 'table'>('grid') // 'grid' | 'table'
  const [filterCategory, setFilterCategory] = useState<string>('all')
  const [filterWebsite, setFilterWebsite] = useState<string>('all') // 'all' | 'has_website' | 'no_website'
  const [filterMinRating, setFilterMinRating] = useState<number | 'all'>('all')
  const [filterMinReviews, setFilterMinReviews] = useState<number | 'all'>('all')
  const [filterIncludeClosed, setFilterIncludeClosed] = useState<boolean>(true)
  const [filterPhone, setFilterPhone] = useState<'all' | 'has_phone' | 'no_phone'>('all')
  const [filterGenStatus, setFilterGenStatus] = useState<'all' | 'generated' | 'not_generated' | 'failed'>('all')
  const [filterWebsiteType, setFilterWebsiteType] = useState<string>('all')
  const [filterBookingApp, setFilterBookingApp] = useState<string>('all')
  const [filterReservable, setFilterReservable] = useState<'all' | 'supports_reservations'>('all')
  const [filterCallStatus, setFilterCallStatus] = useState<string>('all')
  const [sortKey, setSortKey] = useState<string>('lead_priority') // lead_priority | name_asc | name_desc | rating_desc | reviews_desc | reviews_asc | category_asc | generated_first | not_generated_first
  const [expandedDetails, setExpandedDetails] = useState<Record<string, boolean>>({}) // place_id -> boolean

  // Interactive Site Data Modal/Panel State
  const [viewingSiteDataId, setViewingSiteDataId] = useState<string | null>(null)
  const [siteDataCache, setSiteDataCache] = useState<Record<string, unknown>>({}) // place_id -> site-data JSON
  const [siteDataLoading, setSiteDataLoading] = useState<boolean>(false)
  const [visibleCount, setVisibleCount] = useState<number>(20)

  const displayArea = area.trim() ? area.trim() : 'Target Area'
  const [previewModeTab, setPreviewModeTab] = useState<'iframe' | 'summary' | 'json'>('iframe')
  const [showStatusPopover, setShowStatusPopover] = useState<boolean>(false)
  const [currentDiagnostics, setCurrentDiagnostics] = useState<Diagnostics | null>(null)
  const [siteDataLoadingStates, setSiteDataLoadingStates] = useState<Record<string, boolean>>({})
  const [siteDataErrorStates, setSiteDataErrorStates] = useState<Record<string, string | null>>({})

  useEffect(() => {
    if (typeof navigator !== 'undefined') {
      setIsMac(/Mac|iPod|iPhone|iPad/.test(navigator.userAgent || navigator.platform))
    }
  }, [])

  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault()
        topSearchInputRef.current?.focus()
        topSearchInputRef.current?.select()
      }
    }
    window.addEventListener('keydown', handleGlobalKeyDown)
    return () => {
      window.removeEventListener('keydown', handleGlobalKeyDown)
    }
  }, [])

  useEffect(() => {
    if (shouldFocusResults && resultsHeadingRef.current) {
      resultsHeadingRef.current.focus()
      setShouldFocusResults(false)
    }
  }, [shouldFocusResults])

  useEffect(() => {
    if (!viewingSiteDataId) return

    // Store trigger element
    modalTriggerRef.current = document.activeElement as HTMLElement

    // Focus close button initially
    const timer = setTimeout(() => {
      if (modalRef.current) {
        const elements = modalRef.current.querySelectorAll<HTMLElement>(
          'button, a, select, textarea, input, [tabindex]:not([tabindex="-1"])'
        )
        if (elements.length > 0) {
          elements[0].focus()
        }
      }
    }, 50)

    const handleModalKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setViewingSiteDataId(null)
      } else if (e.key === 'Tab' && modalRef.current) {
        const elements = modalRef.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
        if (elements.length > 0) {
          const first = elements[0]
          const last = elements[elements.length - 1]
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault()
            last.focus()
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault()
            first.focus()
          }
        }
      }
    }

    window.addEventListener('keydown', handleModalKeyDown)

    return () => {
      clearTimeout(timer)
      window.removeEventListener('keydown', handleModalKeyDown)
      if (modalTriggerRef.current) {
        modalTriggerRef.current.focus()
        modalTriggerRef.current = null
      }
    }
  }, [viewingSiteDataId])

  useEffect(() => {
    if (activeProspectId) {
      const activeBiz = businesses.find(b => b.place_id === activeProspectId)
      if (activeBiz) {
        const site = generatedSites[activeProspectId]
        if (site && !siteDataCache[activeProspectId]) {
          const slug = site.slug
          const placeId = activeProspectId

          setSiteDataLoadingStates(prev => ({ ...prev, [placeId]: true }))
          setSiteDataErrorStates(prev => ({ ...prev, [placeId]: null }))

          fetch(`/sites/${slug}/site-data.json`)
            .then(async res => {
              if (!res.ok) {
                throw new Error(`Failed to load site data (HTTP ${res.status})`)
              }
              return res.json()
            })
            .then(data => {
              if (data) {
                setSiteDataCache(prev => ({ ...prev, [placeId]: data }))
              }
            })
            .catch(err => {
              console.error(err)
              setSiteDataErrorStates(prev => ({ ...prev, [placeId]: err.message || 'Failed to load site data' }))
            })
            .finally(() => {
              setSiteDataLoadingStates(prev => ({ ...prev, [placeId]: false }))
            })
        }
      }
    }
  }, [activeProspectId, businesses, generatedSites, siteDataCache])

  // Load diagnostics when searchId changes
  useEffect(() => {
    if (searchId) {
      fetch(`/api/searches/${searchId}/diagnostics`)
        .then(res => {
          if (res.ok) return res.json()
        })
        .then(data => {
          if (data) {
            setCurrentDiagnostics(data)
          }
        })
        .catch(err => console.error('Failed to fetch diagnostics:', err))
    } else {
      setCurrentDiagnostics(null)
    }
  }, [searchId])

  // Fetch already generated sites and saved searches on mount
  useEffect(() => {
    fetchGeneratedSites()
    fetchSavedSearches()
  }, [])

  const fetchGeneratedSites = async () => {
    try {
      const res = await fetch('/api/sites')
      if (res.ok) {
        const data = await res.json()
        const sitesMap: Record<string, GeneratedSite> = {}
        if (data && typeof data === 'object' && 'sites' in data && Array.isArray(data.sites)) {
          data.sites.forEach(site => {
            if (site && typeof site === 'object' && 'place_id' in site && 'slug' in site && 'site_dir' in site) {
              const s = site as Record<string, unknown>
              sitesMap[String(s.place_id)] = {
                place_id: String(s.place_id),
                slug: String(s.slug),
                site_dir: String(s.site_dir),
                keep_status: s.keep_status as GeneratedSite['keep_status'],
                latest_kept_version: s.latest_kept_version as GeneratedSite['latest_kept_version'],
                kept_versions: s.kept_versions as GeneratedSite['kept_versions'],
                publish_status: typeof s.publish_status === 'string' ? s.publish_status : undefined,
                latest_published_deployment: s.latest_published_deployment as GeneratedSite['latest_published_deployment'],
                published_deployments: s.published_deployments as GeneratedSite['published_deployments']
              }
            }
          })
        }
        setGeneratedSites(sitesMap)
      }
    } catch (err) {
      console.error('Failed to load generated sites manifest:', err)
    }
  }

  const fetchSavedSearches = async () => {
    setLoadingSearches(true)
    try {
      const res = await fetch('/api/searches')
      if (res.ok) {
        const data = await res.json()
        if (Array.isArray(data)) {
          const list: SavedSearch[] = []
          for (const item of data) {
            if (item && typeof item === 'object' && 'searchId' in item) {
              list.push(item as SavedSearch)
            }
          }
          setSavedSearches(list)
        }
      }
    } catch (err) {
      console.error('Failed to load saved searches:', err)
    } finally {
      setLoadingSearches(false)
    }
  }

  const handleLoadSearch = async (sId: string) => {
    setLoadingSearch(true)
    setGlobalStatus({ text: `Loading saved search ${sId}...`, type: 'info' })
    try {
      const res = await fetch(`/api/searches/${sId}`)
      if (!res.ok) throw new Error('Failed to fetch search details')
      const data = (await res.json()) as SavedSearch
      
      setSearchId(data.searchId || sId)
      setBusinesses(Array.isArray(data.businesses) ? data.businesses : [])
      setQueryPlan(data.queryPlan || null)
      
      if (data.area) setArea(data.area)
      
      if (data.categories && Array.isArray(data.categories)) {
        setPresetNailSalons(data.categories.includes('Nail salons'))
        setPresetBarbers(data.categories.includes('Barbers'))
        setPresetBeautyServices(data.categories.includes('Beauty services'))
      }
      
      if (data.customCategories) {
        setCustomCategories(data.customCategories)
        setPresetCustom(true)
      } else {
        setCustomCategories('')
        setPresetCustom(false)
      }

      if (data.searchScope) setSearchScope(data.searchScope)
      if (data.limit) setLimit(data.limit)
      if (data.radiusMeters) setRadiusMiles(Math.round(data.radiusMeters / 1609))

      setSelectedPlaceIds(new Set<string>())
      setVisibleCount(20)

      setGlobalStatus({ text: `Loaded search for ${data.area || 'unknown location'} with ${data.businesses?.length || 0} businesses.`, type: 'success' })
    } catch (err) {
      const error = err as Error
      setGlobalStatus({ text: `Failed to load saved search: ${error.message}`, type: 'error' })
    } finally {
      setLoadingSearch(false)
    }
  }

  const handleExportCSV = () => {
    const targets = selectedPlaceIds.size > 0
      ? businesses.filter(b => selectedPlaceIds.has(b.place_id))
      : sortedBusinesses;

    if (targets.length === 0) {
      setGlobalStatus({ text: 'No businesses to export.', type: 'error' })
      return
    }

    const headers = [
      'Name',
      'Category',
      'Address',
      'Phone',
      'Website',
      'Rating',
      'Reviews Count',
      'Prospect Fit',
      'Lead Score',
      'Call Status',
      'Call Priority',
      'Call Assignee',
      'Call Notes',
      'Call Updated At',
      'Generated URL'
    ]

    const rows = targets.map(b => {
      const site = generatedSites[b.place_id]
      const genUrl = site ? `${window.location.origin}/sites/${site.slug}/index.html` : ''
      return [
        b.name || '',
        b.category || '',
        b.address || '',
        b.phone || '',
        b.website || '',
        b.rating !== undefined ? String(b.rating) : '',
        b.user_rating_count !== undefined ? String(b.user_rating_count) : '',
        b.prospect_fit || '',
        b.lead_score !== undefined ? String(b.lead_score) : '',
        b.call_tracking?.status || 'not_called',
        b.call_tracking?.priority || '',
        b.call_tracking?.assignedTo || '',
        b.call_tracking?.notes || '',
        b.call_tracking?.updatedAt || '',
        genUrl
      ].map(val => {
        const clean = val.replace(/"/g, '""')
        return clean.includes(',') || clean.includes('"') || clean.includes('\n') ? `"${clean}"` : clean
      })
    })

    const csvContent = [headers.join(','), ...rows.map(r => r.join(','))].join('\n')
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.setAttribute('href', url)
    const timestamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
    link.setAttribute('download', `local-business-prospects-${timestamp}.csv`)
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    setGlobalStatus({ text: `Successfully exported ${targets.length} prospects to CSV.`, type: 'success' })
  }

  // Get all unique queries to be searched based on active presets and custom inputs
  const getQueries = (): string[] => {
    const queries: string[] = []
    if (presetNailSalons) {
      queries.push('nail salon', 'manicure', 'pedicure', 'beauty salon')
    }
    if (presetBarbers) {
      queries.push('barber shop', 'barber', "men's haircut", 'hair salon')
    }
    if (presetBeautyServices) {
      queries.push('beauty salon', 'spa', 'lash studio', 'brow studio')
    }
    if (presetCustom && customCategories.trim()) {
      const customs = customCategories.split(',').map(s => s.trim()).filter(s => s.length > 0)
      queries.push(...customs)
    }
    return Array.from(new Set(queries))
  }

  // Handle Search Submission
  const handleSearchSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!area.trim()) {
      setGlobalStatus({ text: 'Please enter a valid area location.', type: 'error' })
      return
    }

    const activePresets: string[] = []
    if (presetNailSalons) activePresets.push('Nail salons')
    if (presetBarbers) activePresets.push('Barbers')
    if (presetBeautyServices) activePresets.push('Beauty services')

    if (activePresets.length === 0 && (!presetCustom || !customCategories.trim())) {
      setGlobalStatus({ text: 'Please select at least one preset category or specify custom categories.', type: 'error' })
      return
    }

    setLoadingSearch(true)
    setGlobalStatus({ text: 'Searching businesses in Google Places...', type: 'info' })
    setBusinesses([])
    setSearchId(null)
    setQueryPlan(null)
    setSelectedPlaceIds(new Set())
    setVisibleCount(20)

    try {
      const response = await fetch('/api/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          area: area.trim(),
          categories: activePresets,
          customCategories: presetCustom ? customCategories.trim() : '',
          searchMode: presetCustom ? 'custom' : 'presets',
          searchScope: searchScope,
          radiusMeters: radiusMiles * 1609,
          limit: Number(limit)
        })
      })

      const data = await response.json()
      if (!response.ok) {
        throw new Error(data.error || 'Failed to perform search')
      }

      setSearchId(data.searchId)
      setBusinesses(data.businesses || [])
      setQueryPlan(data.queryPlan || null)
      setActiveTab('dashboard')
      setShouldFocusResults(true)
      setGlobalStatus({
        text: `Successfully found ${data.businesses?.length || 0} businesses.`,
        type: 'success'
      })
    } catch (err) {
      const error = err as Error
      setGlobalStatus({ text: error.message || 'An error occurred during search.', type: 'error' })
    } finally {
      setLoadingSearch(false)
    }
  }

  // Handle Loading More Businesses
  const handleLoadMore = async () => {
    if (!searchId || !queryPlan || !queryPlan.canLoadMore || loadingMore) return

    setLoadingMore(true)
    setGlobalStatus({ text: 'Loading more businesses...', type: 'info' })

    try {
      const response = await fetch('/api/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          area: area.trim(),
          categories: queryPlan.queries,
          customCategories: '',
          searchMode: 'presets',
          searchScope: searchScope,
          radiusMeters: radiusMiles * 1609,
          limit: Number(limit),
          pageTokenByQuery: queryPlan.nextPageTokens,
          searchId: searchId
        })
      })

      const data = await response.json()
      if (!response.ok) {
        throw new Error(data.error || 'Failed to load more businesses')
      }

      const newBusinesses: ProspectPlace[] = data.businesses || []
      const knownIds = new Set(businesses.map(b => b.place_id))
      const uniqueNew = newBusinesses.filter(b => !knownIds.has(b.place_id))
      setBusinesses(prev => {
        const existingIds = new Set(prev.map(b => b.place_id))
        return [...prev, ...uniqueNew.filter(b => !existingIds.has(b.place_id))]
      })
      setVisibleCount(prev => prev + uniqueNew.length)
      setQueryPlan(data.queryPlan || null)
      setGlobalStatus({
        text: `Loaded ${uniqueNew.length} additional businesses.`,
        type: 'success'
      })
    } catch (err) {
      const error = err as Error
      setGlobalStatus({ text: error.message || 'Failed to load more businesses.', type: 'error' })
    } finally {
      setLoadingMore(false)
    }
  }

  // Trigger lazy enrichment for specific place IDs
  const enrichBusinesses = async (placeIds: string[]) => {
    if (!searchId || placeIds.length === 0) return

    const idsToEnrich = placeIds.filter(id => {
      const b = businesses.find(x => x.place_id === id)
      return b && !b.details_loaded && !enrichingState[id]
    })

    if (idsToEnrich.length === 0) return

    const chunkSize = 25
    const chunks: string[][] = []
    for (let i = 0; i < idsToEnrich.length; i += chunkSize) {
      chunks.push(idsToEnrich.slice(i, i + chunkSize))
    }

    setEnrichingState(prev => {
      const next = { ...prev }
      idsToEnrich.forEach(id => { next[id] = true })
      return next
    })

    let hasAnyFailure = false
    const failedIds: string[] = []

    const processChunk = async (chunk: string[]) => {
      try {
        const response = await fetch('/api/enrich', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            searchId,
            placeIds: chunk
          })
        })

        const data = await response.json()
        if (!response.ok) {
          throw new Error(data.error || 'Failed to enrich businesses')
        }

        const enrichedList: ProspectPlace[] = data.businesses || []
        const enrichedIds = new Set(enrichedList.map(x => x.place_id))
        chunk.forEach(id => {
          if (!enrichedIds.has(id)) {
            failedIds.push(id)
            setCardErrors(prev => ({ ...prev, [id]: 'Failed to enrich business details' }))
          }
        })

        setBusinesses(prev => prev.map(b => {
          const enriched = enrichedList.find(x => x.place_id === b.place_id)
          if (enriched) {
            return { ...b, ...enriched, details_loaded: true }
          }
          return b
        }))
      } catch (err) {
        const error = err as Error
        console.error('Lazy enrichment chunk failed:', error.message)
        hasAnyFailure = true
        chunk.forEach(id => {
          failedIds.push(id)
          setCardErrors(prev => ({ ...prev, [id]: error.message || 'Enrichment failed' }))
        })
      }
    }

    await Promise.all(chunks.map(chunk => processChunk(chunk)))

    setEnrichingState(prev => {
      const next = { ...prev }
      idsToEnrich.forEach(id => { delete next[id] })
      return next
    })

    if (hasAnyFailure || failedIds.length > 0) {
      setGlobalStatus({
        text: `Enrichment finished with partial failures. ${failedIds.length} leads failed to enrich.`,
        type: 'error'
      })
    }
  }

  // Generate Website for a Business - returns Promise<boolean> representing success status
  const pollSiteJob = (jobId: string, placeId: string): Promise<{ site: unknown; url: string }> => {
    return new Promise((resolve, reject) => {
      const checkJob = async () => {
        try {
          let res
          try {
            res = await fetch(`/api/site-jobs/${jobId}`)
          } catch (fetchErr) {
            const err = fetchErr as Error
            reject(new Error(`Failed to fetch job status: server may be offline or port mismatched (${err.message})`))
            return
          }

          if (!res.ok) {
            const errData = (await res.json().catch(() => ({}))) as Record<string, unknown>
            reject(new Error(typeof errData.error === 'string' ? errData.error : `HTTP error ${res.status}`))
            return
          }

          let job
          try {
            job = (await res.json()) as {
              state: string
              stage: string
              message?: string
              error?: string
              result?: { site: unknown; url: string }
            }
          } catch {
            reject(new Error('Failed to parse job status response'))
            return
          }
          const stepIndex = STAGE_TO_STEP_INDEX[job.stage] ?? 0
          setGeneratingState(prev => ({
            ...prev,
            [placeId]: { step: stepIndex, message: job.message }
          }))

          if (job.state === 'succeeded') {
            if (job.result) {
              resolve(job.result)
            } else {
              reject(new Error('Job succeeded but returned no result'))
            }
            return
          }

          if (job.state === 'failed') {
            reject(new Error(job.error || 'Failed to generate website'))
            return
          }

          setTimeout(checkJob, 1500)
        } catch (err) {
          reject(err)
        }
      }

      setTimeout(checkJob, 1500)
    })
  }

  // Generate Website for a Business - returns Promise<boolean> representing success status
  const handleGenerateSite = async (business: ProspectPlace, force = false): Promise<boolean> => {
    const placeId = business.place_id
    if (!searchId) return false

    if (business.call_tracking?.status === 'do_not_call') {
      setCardErrors(prev => ({ ...prev, [placeId]: 'Generation disabled: Do Not Call (DNC) status.' }))
      return false
    }
    setCardErrors(prev => ({ ...prev, [placeId]: null }))
    setGeneratingState(prev => ({
      ...prev,
      [placeId]: { step: 0, message: 'Queuing job...' }
    }))

    try {
      let response
      try {
        response = await fetch('/api/sites', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            searchId,
            placeId,
            ...(force ? { force: true } : {})
          })
        })
      } catch (fetchErr) {
        const err = fetchErr as Error
        throw new Error(`Failed to fetch: server may be offline or port mismatched (${err.message})`)
      }

      let data: { site?: GeneratedSite; jobId?: string; error?: string; needsConfirmation?: boolean } = {}
      try {
        data = await response.json()
      } catch {
        // ignore parsing error, will handle via response.ok check
      }

      if (response.status === 409) {
        if (data.site) {
          setGeneratedSites(prev => ({
            ...prev,
            [placeId]: data.site
          }))
        }

        const needsConfirmation = data.needsConfirmation !== false
        if (needsConfirmation) {
          const confirmRegen = window.confirm(
            `A site already exists for ${business.name || 'this business'}. Do you want to regenerate it?`
          )
          if (confirmRegen) {
            return await handleGenerateSite(business, true)
          } else {
            setGeneratingState(prev => {
              const next = { ...prev }
              delete next[placeId]
              return next
            })
            return true
          }
        } else {
          setGeneratingState(prev => {
            const next = { ...prev }
            delete next[placeId]
            return next
          })
          return true
        }
      }

      if (!response.ok) {
        throw new Error(data.error || `HTTP error ${response.status}`)
      }

      if (response.status === 200) {
        setGeneratedSites(prev => ({
          ...prev,
          [placeId]: data.site as GeneratedSite
        }))
        setGeneratingState(prev => {
          const next = { ...prev }
          delete next[placeId]
          return next
        })
        return true
      } else if (response.status === 202) {
        if (!data.jobId) {
          throw new Error('Async job queued but no jobId returned')
        }
        const result = await pollSiteJob(data.jobId, placeId)
        setGeneratedSites(prev => ({
          ...prev,
          [placeId]: result.site as GeneratedSite
        }))
        setGeneratingState(prev => {
          const next = { ...prev }
          delete next[placeId]
          return next
        })
        return true
      } else {
        throw new Error(`Unexpected response status: ${response.status}`)
      }
    } catch (err) {
      const error = err as Error
      setCardErrors(prev => ({ ...prev, [placeId]: error.message }))
      setGeneratingState(prev => {
        const next = { ...prev }
        delete next[placeId]
        return next
      })
      return false
    }
  }

  const handleImproveSite = async (business: ProspectPlace, site: GeneratedSite): Promise<boolean> => {
    const placeId = business.place_id
    const improvementPrompt = (improvementPrompts[placeId] || '').trim()
    if (!searchId || !site || !improvementPrompt) return false

    setImprovementErrors(prev => ({ ...prev, [placeId]: null }))
    setImprovingState(prev => ({ ...prev, [placeId]: true }))
    let improved = false

    try {
      const response = await fetch('/api/sites', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          searchId,
          placeId,
          force: true,
          improvementPrompt
        })
      })
      const payload: unknown = await response.json().catch(() => null)
      const responseError = payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
        ? payload.error
        : null
      const jobId = payload && typeof payload === 'object' && 'jobId' in payload && typeof payload.jobId === 'string'
        ? payload.jobId
        : null
      const returnedSite = payload && typeof payload === 'object' && 'site' in payload
        ? mergeGeneratedSite(payload.site, site)
        : null

      if (!response.ok) {
        throw new Error(responseError || `HTTP error ${response.status}`)
      }

      let updatedSite: GeneratedSite | null = null
      if (response.status === 200 && returnedSite) {
        updatedSite = returnedSite
      } else if (response.status === 202 && jobId) {
        const result = await pollSiteJob(jobId, placeId)
        updatedSite = mergeGeneratedSite(result.site, site)
      } else {
        throw new Error(
          response.status === 202
            ? 'Async improvement job queued but no jobId returned'
            : `Unexpected response status: ${response.status}`
        )
      }
      if (!updatedSite) {
        throw new Error('Improvement completed without a valid site result')
      }

      setGeneratedSites(prev => ({ ...prev, [placeId]: updatedSite }))
      setSiteDataCache(prev => {
        const next = { ...prev }
        delete next[placeId]
        return next
      })
      improved = true

      if (improved) {
        setImprovementPrompts(prev => ({ ...prev, [placeId]: '' }))
        return true
      }
      return false
    } catch (err) {
      const error = err as Error
      setImprovementErrors(prev => ({ ...prev, [placeId]: error.message }))
      return false
    } finally {
      setImprovingState(prev => ({ ...prev, [placeId]: false }))
      setGeneratingState(prev => {
        const next = { ...prev }
        delete next[placeId]
        return next
      })
    }
  }

  const handlePublishSite = async (business: ProspectPlace, site: GeneratedSite): Promise<boolean> => {
    const placeId = business.place_id
    setPublishErrors(prev => ({ ...prev, [placeId]: null }))
    setPublishingState(prev => ({ ...prev, [placeId]: true }))

    try {
      const response = await fetch(`/api/sites/${site.slug}/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ placeId: business.place_id })
      })
      const payload: unknown = await response.json().catch(() => null)
      const responseError = payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
        ? payload.error
        : null

      if (!response.ok) {
        throw new Error(responseError || `HTTP error ${response.status}`)
      }
      if (
        !payload ||
        typeof payload !== 'object' ||
        !('id' in payload) ||
        !('project' in payload) ||
        !('published_at' in payload) ||
        !('source_generated_at' in payload) ||
        typeof payload.id !== 'string' ||
        typeof payload.project !== 'string' ||
        typeof payload.published_at !== 'string' ||
        typeof payload.source_generated_at !== 'string'
      ) {
        throw new Error('Publish succeeded but returned an invalid deployment')
      }

      const deployment: PublishedDeployment = {
        id: payload.id,
        project: payload.project,
        published_at: payload.published_at,
        source_generated_at: payload.source_generated_at,
        ...('url' in payload && typeof payload.url === 'string' ? { url: payload.url } : {})
      }
      const publishedUrl = safePublishedUrl(deployment)
      if (!publishedUrl) {
        throw new Error('Publish succeeded but returned no safe public URL')
      }

      const updatedSite: GeneratedSite = {
        ...site,
        publish_status: 'published',
        latest_published_deployment: deployment,
        published_deployments: [...(site.published_deployments || []), deployment]
      }
      setGeneratedSites(prev => ({ ...prev, [placeId]: updatedSite }))
      setPublishedUrls(prev => ({ ...prev, [placeId]: publishedUrl }))
      setGlobalStatus({ text: 'Public demo published.', type: 'success' })
      return true
    } catch (err) {
      const error = err as Error
      setPublishErrors(prev => ({ ...prev, [placeId]: error.message }))
      return false
    } finally {
      setPublishingState(prev => ({ ...prev, [placeId]: false }))
    }
  }

  // Keep/Persist Website - returns Promise<{ site: GeneratedSite }> representing success job result
  const pollKeepSiteJob = (jobId: string, placeId: string): Promise<{ site: GeneratedSite }> => {
    const { promise, resolve, reject } = Promise.withResolvers<{ site: GeneratedSite }>()
    const checkJob = async () => {
      try {
        let res
        try {
          res = await fetch(`/api/site-keep-jobs/${jobId}`)
        } catch (fetchErr) {
          const err = fetchErr as Error
          reject(new Error(`Failed to fetch job status: server may be offline or port mismatched (${err.message})`))
          return
        }

        if (!res.ok) {
          const errData = (await res.json().catch(() => ({}))) as Record<string, unknown>
          reject(new Error(typeof errData.error === 'string' ? errData.error : `HTTP error ${res.status}`))
          return
        }

        let job
        try {
          job = (await res.json()) as {
            state: string
            stage: string
            message?: string
            error?: string
            result?: { site: GeneratedSite }
          }
        } catch {
          reject(new Error('Failed to parse job status response'))
          return
        }

        setKeepingState(prev => ({
          ...prev,
          [placeId]: { message: job.message }
        }))

        if (job.state === 'succeeded') {
          if (job.result && job.result.site) {
            resolve(job.result)
          } else {
            reject(new Error('Job succeeded but returned no result'))
          }
          return
        }

        if (job.state === 'failed') {
          reject(new Error(job.error || 'Failed to keep website'))
          return
        }

        setTimeout(checkJob, 1500)
      } catch (err) {
        reject(err)
      }
    }

    setTimeout(checkJob, 1500)
    return promise
  }

  // Keep Site handler - returns Promise<boolean> representing success status
  const handleKeepSite = async (business: ProspectPlace, site: GeneratedSite): Promise<boolean> => {
    const placeId = business.place_id
    if (site.keep_status === 'kept') {
      setGlobalStatus({ text: 'Site already kept.', type: 'success' })
      return true
    }

    setKeepErrors(prev => ({ ...prev, [placeId]: null }))
    setKeepingState(prev => ({ ...prev, [placeId]: { message: 'Queuing keep job...' } }))

    try {
      let response
      try {
        response = await fetch(`/api/sites/${site.slug}/keep`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ placeId: business.place_id })
        })
      } catch (fetchErr) {
        const err = fetchErr as Error
        throw new Error(`Failed to fetch: server may be offline or port mismatched (${err.message})`)
      }

      let data: { site?: GeneratedSite; jobId?: string; statusUrl?: string; alreadyKept?: boolean; error?: string } = {}
      try {
        data = await response.json()
      } catch {
        // ignore parsing error, will handle via response.ok check
      }

      if (!response.ok) {
        throw new Error(data.error || `HTTP error ${response.status}`)
      }

      if (response.status === 200) {
        if (data.site) {
          setGeneratedSites(prev => ({
            ...prev,
            [placeId]: data.site as GeneratedSite
          }))
        }
        setKeepingState(prev => {
          const next = { ...prev }
          delete next[placeId]
          return next
        })
        setGlobalStatus({
          text: data.alreadyKept ? 'Site already kept.' : 'Site kept.',
          type: 'success'
        })
        return true
      } else if (response.status === 202) {
        if (!data.jobId) {
          throw new Error('Async keep job queued but no jobId returned')
        }
        const result = await pollKeepSiteJob(data.jobId, placeId)
        setGeneratedSites(prev => ({
          ...prev,
          [placeId]: result.site
        }))
        setKeepingState(prev => {
          const next = { ...prev }
          delete next[placeId]
          return next
        })
        setGlobalStatus({ text: 'Site kept in Cloudflare R2.', type: 'success' })
        return true
      } else {
        throw new Error(`Unexpected response status: ${response.status}`)
      }
    } catch (err) {
      const error = err as Error
      setKeepErrors(prev => ({ ...prev, [placeId]: error.message }))
      setKeepingState(prev => {
        const next = { ...prev }
        delete next[placeId]
        return next
      })
      setGlobalStatus({ text: error.message, type: 'error' })
      return false
    }
  }

  // Checkbox Selection & Bulk Action Helpers
  const handleCheckboxToggle = (placeId: string) => {
    setSelectedPlaceIds(prev => {
      const next = new Set(prev)
      if (next.has(placeId)) {
        next.delete(placeId)
      } else {
        next.add(placeId)
        // Trigger lazy details loading on select
        void enrichBusinesses([placeId])
      }
      return next
    })
  }

  const selectTop10 = () => {
    const top10 = sortedBusinesses
      .filter(b => b.call_tracking?.status !== 'do_not_call')
      .slice(0, 10)
      .map(b => b.place_id)
    setSelectedPlaceIds(new Set(top10))
    // Lazy enrich selected top 10
    void enrichBusinesses(top10)
  }

  const selectNoWebsite = () => {
    const noWeb = sortedBusinesses
      .filter(b => !b.has_website && b.call_tracking?.status !== 'do_not_call')
      .map(b => b.place_id)
    setSelectedPlaceIds(new Set(noWeb))
    // Lazy enrich selected
    void enrichBusinesses(noWeb)
  }

  const selectHighQuality = () => {
    const highQuality = sortedBusinesses
      .filter(b => {
        const rating = numericValue(b.rating)
        const reviews = numericValue(b.user_rating_count)
        return rating >= 4.0 && reviews >= 50 && b.call_tracking?.status !== 'do_not_call'
      }).map(b => b.place_id)
    setSelectedPlaceIds(new Set(highQuality))
    // Lazy enrich selected
    void enrichBusinesses(highQuality)
  }

  const clearSelection = () => {
    setSelectedPlaceIds(new Set())
  }

  const handleGenerateSelected = async () => {
    if (selectedPlaceIds.size === 0) return
    setBulkGenerating(true)
    const ids = Array.from(selectedPlaceIds).filter(id => {
      const business = businesses.find(b => b.place_id === id)
      return business?.call_tracking?.status !== 'do_not_call'
    })
    if (ids.length === 0) {
      setGlobalStatus({ text: `No valid prospects selected for generation (DNC leads excluded).`, type: 'error' })
      setBulkGenerating(false)
      return
    }
    setGlobalStatus({ text: `Generating websites for ${ids.length} selected businesses (concurrency: 2)...`, type: 'info' })

    let succeeded = 0
    let failed = 0
    let currentIndex = 0

    const worker = async () => {
      while (currentIndex < ids.length) {
        const id = ids[currentIndex++]
        const business = businesses.find(b => b.place_id === id)
        if (!business) continue

        const ok = await handleGenerateSite(business)
        if (ok) succeeded++
        else failed++
      }
    }

    // Low Concurrency 2
    await Promise.all([worker(), worker()])

    setBulkGenerating(false)
    setGlobalStatus({
      text: `Bulk generation complete. Succeeded: ${succeeded}, Failed: ${failed}.`,
      type: failed > 0 ? 'error' : 'success'
    })
  }

  const handleEnrichSelected = async () => {
    if (selectedPlaceIds.size === 0) return
    const ids = Array.from(selectedPlaceIds)
    setGlobalStatus({ text: `Enriching details for ${ids.length} selected businesses...`, type: 'info' })
    await enrichBusinesses(ids)
    setGlobalStatus({ text: `Enrichment complete for selected businesses.`, type: 'success' })
  }

  const getGenerationReadiness = (business: ProspectPlace): string => {
    const placeId = business.place_id
    const cardError = cardErrors[placeId]
    const site = generatedSites[placeId]
    const isGenerated = Boolean(site)
    
    if (cardError) return 'Generation failed'
    if (isGenerated) return 'Generated'
    if (!business.details_loaded) return 'Needs details'
    
    const reviewCount = business.review_count ?? Number(business.user_rating_count || 0)
    const photoCount = business.photo_count ?? 0
    const rating = Number(business.rating || 0)
    
    if (reviewCount === 0) return 'No reviews'
    if (photoCount === 0) return 'No photos'
    if (reviewCount < 5 || rating < 3.5) return 'Weak profile'
    
    return 'Ready'
  }

  const clearFilters = () => {
    setFilterCategory('all')
    setFilterWebsite('all')
    setFilterMinRating('all')
    setFilterMinReviews('all')
    setFilterIncludeClosed(true)
    setFilterPhone('all')
    setFilterGenStatus('all')
    setFilterWebsiteType('all')
    setFilterBookingApp('all')
    setFilterReservable('all')
    setFilterCallStatus('all')
  }


  // View Generated Site-Data JSON
  const handleViewSiteData = async (business: ProspectPlace, slug: string) => {
    const placeId = business.place_id
    setViewingSiteDataId(placeId)

    if (siteDataCache[placeId]) return

    setSiteDataLoading(true)
    try {
      const response = await fetch(`/sites/${slug}/site-data.json`)
      if (!response.ok) {
        throw new Error('Site data JSON file not found or could not be retrieved.')
      }
      const data = await response.json()
      setSiteDataCache(prev => ({ ...prev, [placeId]: data }))
    } catch (err) {
      setSiteDataCache(prev => ({
        ...prev,
        [placeId]: { error: err.message || 'Could not fetch site data.' }
      }))
    } finally {
      setSiteDataLoading(false)
    }
  }

  // Handle Call Tracking Update
  const handleUpdateCallTracking = async (
    placeId: string,
    updates: {
      status?: 'not_called' | 'queued' | 'called' | 'follow_up' | 'interested' | 'not_interested' | 'do_not_call';
      priority?: 'low' | 'medium' | 'high' | null;
      assignedTo?: string | null;
      notes?: string | null;
    }
  ) => {
    if (!searchId) return

    // Find the business to perform optimistic update
    const business = businesses.find(b => b.place_id === placeId)
    if (!business) return

    const originalCallTracking = business.call_tracking
    const now = new Date().toISOString()

    const updatedCallTracking = {
      status: updates.status !== undefined ? updates.status : (originalCallTracking?.status || 'not_called'),
      priority: updates.priority !== undefined ? updates.priority : (originalCallTracking?.priority || null),
      assignedTo: updates.assignedTo !== undefined ? updates.assignedTo : (originalCallTracking?.assignedTo || null),
      notes: updates.notes !== undefined ? updates.notes : (originalCallTracking?.notes || null),
      updatedAt: now
    }
    // Optimistic Update
    setBusinesses(prev =>
      prev.map(b =>
        b.place_id === placeId
          ? { ...b, call_tracking: updatedCallTracking }
          : b
      )
    )
    setCardErrors(prev => ({ ...prev, [placeId]: null }))

    try {
      const response = await fetch(`/api/searches/${searchId}/call-tracking`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          placeId,
          callTracking: updatedCallTracking
        })
      })

      const data = await response.json()
      if (!response.ok) {
        throw new Error(data.error || 'Failed to update call tracking')
      }

      if (data.business) {
        const incomingBusiness = data.business as ProspectPlace
        const incomingUpdatedAt = incomingBusiness.call_tracking?.updatedAt || ''
        setBusinesses(prev =>
          prev.map(b => {
            if (b.place_id !== placeId) return b
            const currentUpdatedAt = b.call_tracking?.updatedAt || ''
            return !currentUpdatedAt || incomingUpdatedAt >= currentUpdatedAt ? incomingBusiness : b
          })
        )
      }
    } catch (err) {
      const error = err as Error
      setCardErrors(prev => ({ ...prev, [placeId]: `Call Tracking Failed: ${error.message}` }))
      // Rollback optimistic update
      setBusinesses(prev =>
        prev.map(b => {
          if (b.place_id !== placeId) return b
          return b.call_tracking?.updatedAt === updatedCallTracking.updatedAt
            ? { ...b, call_tracking: originalCallTracking }
            : b
        })
      )
    }
  }

  // Filtering & Sorting calculations
  const filteredBusinesses = React.useMemo(() => {
    return businesses.filter(b => {
      // Category filter
      if (filterCategory !== 'all' && !b.category.toLowerCase().includes(filterCategory)) {
        return false
      }
      // Website filter
      if (filterWebsite === 'has_website' && !b.has_website) return false
      if (filterWebsite === 'no_website' && b.has_website) return false

      // Min Rating filter
      if (filterMinRating !== 'all') {
        const r = numericValue(b.rating)
        if (r < Number(filterMinRating)) return false
      }

      // Min Reviews filter
      if (filterMinReviews !== 'all') {
        const revs = numericValue(b.user_rating_count)
        if (revs < Number(filterMinReviews)) return false
      }

      // Include Closed filter
      if (!filterIncludeClosed) {
        const status = (b.business_status || '').toUpperCase()
        if (status.includes('CLOSED')) return false
      }

      // Contact/Phone filter
      const hasPhone = Boolean(b.phone || b.international_phone || b.has_phone)
      if (filterPhone === 'has_phone' && !hasPhone) return false
      if (filterPhone === 'no_phone' && hasPhone) return false

      // Generation status filter
      const isGen = Boolean(generatedSites[b.place_id])
      const cardError = cardErrors[b.place_id]
      if (filterGenStatus === 'generated' && !isGen) return false
      if (filterGenStatus === 'not_generated' && (isGen || cardError)) return false
      if (filterGenStatus === 'failed' && !cardError) return false
      // Website Type filter
      if (filterWebsiteType !== 'all') {
        if (b.website_type !== filterWebsiteType) return false
      }

      // Booking App filter
      if (filterBookingApp !== 'all') {
        const app = b.booking_service
        if (filterBookingApp === 'Other') {
          if (!app || app === 'None' || ['Setmore', 'Calendly', 'Acuity', 'Squire'].includes(app)) {
            return false
          }
        } else {
          if (app !== filterBookingApp) {
            return false
          }
        }
      }

      // Reservations support filter
      if (filterReservable === 'supports_reservations' && !b.reservable) return false
      // Call Status filter
      if (filterCallStatus !== 'all') {
        const status = b.call_tracking?.status || 'not_called'
        if (status !== filterCallStatus) return false
      }

      return true
    })
  }, [
    businesses,
    filterCategory,
    filterWebsite,
    filterMinRating,
    filterMinReviews,
    filterIncludeClosed,
    filterPhone,
    filterGenStatus,
    filterWebsiteType,
    filterBookingApp,
    filterReservable,
    filterCallStatus,
    generatedSites,
    cardErrors
  ])

  const sortedBusinesses = React.useMemo(() => {
    return [...filteredBusinesses].sort((a, b) => {
      const generatedA = Boolean(generatedSites[a.place_id])
      const generatedB = Boolean(generatedSites[b.place_id])
      const missingWebsiteA = !a.has_website
      const missingWebsiteB = !b.has_website
      const ratingA = numericValue(a.rating)
      const ratingB = numericValue(b.rating)
      const reviewsA = numericValue(a.user_rating_count)
      const reviewsB = numericValue(b.user_rating_count)

      if (sortKey === 'lead_priority') {
        if (a.lead_score !== undefined && b.lead_score !== undefined) {
          return b.lead_score - a.lead_score
        }
        return Number(missingWebsiteB) - Number(missingWebsiteA) || reviewsB - reviewsA || ratingB - ratingA || a.name.localeCompare(b.name)
      }
      if (sortKey === 'name_asc') return a.name.localeCompare(b.name)
      if (sortKey === 'name_desc') return b.name.localeCompare(a.name)
      if (sortKey === 'rating_desc') return ratingB - ratingA
      if (sortKey === 'reviews_desc') return reviewsB - reviewsA
      if (sortKey === 'reviews_asc') return reviewsA - reviewsB
      if (sortKey === 'category_asc') return a.category.localeCompare(b.category) || a.name.localeCompare(b.name)
      if (sortKey === 'generated_first') return Number(generatedB) - Number(generatedA) || a.name.localeCompare(b.name)
      if (sortKey === 'not_generated_first') return Number(generatedA) - Number(generatedB) || a.name.localeCompare(b.name)
      return 0
    })
  }, [filteredBusinesses, sortKey, generatedSites])
  const visibleBusinesses = React.useMemo(
    () => sortedBusinesses.slice(0, visibleCount),
    [sortedBusinesses, visibleCount]
  )
  const hasMoreBusinesses = visibleCount < sortedBusinesses.length



  // Summary Bar Counts
  const totalFound = React.useMemo(() => businesses.length, [businesses])
  const withWebsite = React.useMemo(() => businesses.filter(b => b.has_website).length, [businesses])
  const withoutWebsite = React.useMemo(() => totalFound - withWebsite, [totalFound, withWebsite])
  const generatedCount = React.useMemo(() => businesses.filter(b => Boolean(generatedSites[b.place_id])).length, [businesses, generatedSites])

  const fallbackCenter = React.useMemo(() => {
    if (queryPlan) {
      const qPlanObj = queryPlan as Record<string, unknown>
      if (qPlanObj.center && typeof qPlanObj.center === 'object') {
        const c = qPlanObj.center as Record<string, unknown>
        if (typeof c.lat === 'number' && typeof c.lng === 'number') {
          return { lat: c.lat, lng: c.lng }
        }
        if (typeof c.latitude === 'number' && typeof c.longitude === 'number') {
          return { lat: c.latitude, lng: c.longitude }
        }
      }
    }
    const realCoords = businesses.filter(b => typeof b.latitude === 'number' && typeof b.longitude === 'number' && isFinite(b.latitude) && isFinite(b.longitude))
    if (realCoords.length > 0) {
      const sumLat = realCoords.reduce((sum, b) => sum + (b.latitude as number), 0)
      const sumLng = realCoords.reduce((sum, b) => sum + (b.longitude as number), 0)
      return { lat: sumLat / realCoords.length, lng: sumLng / realCoords.length }
    }
    const nameToHash = area.trim() || 'Target Area'
    let hash = 0
    for (let i = 0; i < nameToHash.length; i++) {
      hash = nameToHash.charCodeAt(i) + ((hash << 5) - hash)
    }
    const latOffset = ((Math.abs(hash) % 1000) / 1000) * 2.0 - 1.0
    const lngOffset = ((Math.abs(hash >> 3) % 1000) / 1000) * 2.0 - 1.0
    return { lat: 40.7128 + latOffset, lng: -74.0060 + lngOffset }
  }, [queryPlan, businesses, area])

  const getBusinessCoordinates = (business: ProspectPlace): { lat: number; lng: number; isApproximate?: boolean } => {
    if (typeof business.latitude === 'number' && typeof business.longitude === 'number' && isFinite(business.latitude) && isFinite(business.longitude)) {
      return { lat: business.latitude, lng: business.longitude, isApproximate: false }
    }
    let hash = 0
    const str = business.place_id || business.name || ''
    for (let i = 0; i < str.length; i++) {
      hash = str.charCodeAt(i) + ((hash << 5) - hash)
    }
    const latOffset = ((Math.abs(hash) % 1000) / 1000) * 0.02 - 0.01
    const lngOffset = ((Math.abs(hash >> 3) % 1000) / 1000) * 0.02 - 0.01
    return { lat: fallbackCenter.lat + latOffset, lng: fallbackCenter.lng + lngOffset, isApproximate: true }
  }

  const markerPositions = React.useMemo(() => {
    if (businesses.length === 0) return []
    const coords = businesses.map(b => {
      const { lat, lng, isApproximate } = getBusinessCoordinates(b)
      return { business: b, lat, lng, isApproximate }
    })
    let minLat = Math.min(...coords.map(c => c.lat))
    let maxLat = Math.max(...coords.map(c => c.lat))
    let minLng = Math.min(...coords.map(c => c.lng))
    let maxLng = Math.max(...coords.map(c => c.lng))
    if (maxLat === minLat) {
      minLat -= 0.01
      maxLat += 0.01
    }
    if (maxLng === minLng) {
      minLng -= 0.01
      maxLng += 0.01
    }
    return coords.map(c => {
      const x = 10 + ((c.lng - minLng) / (maxLng - minLng)) * 80
      const y = 90 - ((c.lat - minLat) / (maxLat - minLat)) * 80
      return {
        business: c.business,
        x,
        y,
        lat: c.lat,
        lng: c.lng,
        isApproximate: c.isApproximate
      }
    })
  }, [businesses, fallbackCenter])

  const activeProspect = React.useMemo(() => {
    if (activeProspectId) {
      const found = businesses.find(b => b.place_id === activeProspectId)
      if (found) return found
    }
    return visibleBusinesses[0] || null
  }, [activeProspectId, businesses, visibleBusinesses])

  const callQueueCount = React.useMemo(() => {
    return businesses.filter(b => b.call_tracking?.status === 'queued').length
  }, [businesses])

  const followUpCount = React.useMemo(() => {
    return businesses.filter(b => b.call_tracking?.status === 'follow_up').length
  }, [businesses])

  const highLeadScoreCount = React.useMemo(() => {
    return businesses.filter(b => (b.lead_score || 0) >= 80).length
  }, [businesses])

  const activeAdvancedFiltersCount = React.useMemo(() => {
    return [
      filterMinRating !== 'all',
      filterMinReviews !== 'all',
      !filterIncludeClosed,
      filterPhone !== 'all',
      filterGenStatus !== 'all',
      filterWebsiteType !== 'all',
      filterBookingApp !== 'all',
      filterCallStatus !== 'all',
      filterReservable !== 'all'
    ].filter(Boolean).length
  }, [
    filterMinRating,
    filterMinReviews,
    filterIncludeClosed,
    filterPhone,
    filterGenStatus,
    filterWebsiteType,
    filterBookingApp,
    filterCallStatus,
    filterReservable
  ])

  const handleResetAdvancedFilters = () => {
    setFilterMinRating('all')
    setFilterMinReviews('all')
    setFilterIncludeClosed(true)
    setFilterPhone('all')
    setFilterGenStatus('all')
    setFilterWebsiteType('all')
    setFilterBookingApp('all')
    setFilterCallStatus('all')
    setFilterReservable('all')
  }

  return (
    <div className="min-h-screen bg-slate-900 text-slate-100 flex font-sans">
      {/* Left Sidebar */}
      <aside className="w-64 shrink-0 bg-[#0c1222] border-r border-slate-800 flex flex-col justify-between p-4 hidden md:flex">
        <div className="space-y-6">
          <div className="flex items-center gap-2.5 px-2">
            <div className="h-9 w-9 rounded-lg bg-indigo-600 flex items-center justify-center text-white shadow-md">
              <Sparkles className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-white tracking-wide">Prospector AI</h2>
              <p className="text-[10px] text-slate-500 font-medium">Local Business SaaS</p>
            </div>
          </div>

          <nav className="space-y-1">
            <button
              onClick={() => setActiveTab('dashboard')}
              className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-xs font-semibold transition-all ${
                activeTab === 'dashboard'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
              }`}
            >
              <LayoutDashboard className="h-4 w-4" />
              <span>Dashboard</span>
              {businesses.length > 0 && (
                <Badge className="ml-auto bg-slate-800 text-[10px] text-slate-300 font-semibold border-none">
                  {businesses.length}
                </Badge>
              )}
            </button>

            <button
              onClick={() => setActiveTab('find_leads')}
              className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-xs font-semibold transition-all ${
                activeTab === 'find_leads'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
              }`}
            >
              <Search className="h-4 w-4" />
              <span>Find Leads</span>
            </button>

            <button
              onClick={() => setActiveTab('saved_searches')}
              className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-xs font-semibold transition-all ${
                activeTab === 'saved_searches'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
              }`}
            >
              <History className="h-4 w-4" />
              <span>Saved Searches</span>
              {savedSearches.length > 0 && (
                <Badge className="ml-auto bg-slate-800 text-[10px] text-slate-300 font-semibold border-none">
                  {savedSearches.length}
                </Badge>
              )}
            </button>

          </nav>
        </div>
      </aside>

      {/* Main Container */}
      <div className="flex-1 flex flex-col min-w-0 bg-slate-950">
        {/* Top Header */}
        <header className="h-16 shrink-0 bg-slate-900 border-b border-slate-800 flex items-center justify-between px-6 shadow-sm">
          {/* Top Search Command Input */}
          <div className="w-full max-w-md relative flex items-center bg-slate-950 border border-slate-800 rounded-lg h-10 px-3 hover:border-slate-700 transition-colors">
            <Search className="h-4 w-4 text-slate-500" />
            <input
              ref={topSearchInputRef}
              type="text"
              id="top-search-input"
              value={area}
              onChange={(e) => setArea(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  setActiveTab('find_leads');
                }
              }}
              placeholder={area.trim() ? `Search ${area.trim()}...` : 'Search area...'}
              className="flex-1 bg-transparent border-none outline-none focus:ring-0 text-slate-200 text-xs ml-2 cursor-text"
              aria-label="Search area"
            />
            <kbd className="text-[10px] bg-slate-900 border border-slate-800 text-slate-400 font-mono px-1.5 py-0.5 rounded shadow-sm shrink-0">
              {isMac ? '⌘ K' : 'Ctrl K'}
            </kbd>
          </div>

          {/* Action Icons */}
          <div className="flex items-center gap-4 relative">
            <button
              onClick={() => setShowStatusPopover(!showStatusPopover)}
              aria-label="Notification Hub"
              aria-expanded={showStatusPopover}
              aria-haspopup="true"
              className="relative h-9 w-9 bg-slate-950 border border-slate-800 rounded-lg flex items-center justify-center hover:bg-slate-900 transition-colors focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:outline-none"
            >
              <Bell className="h-4 w-4 text-slate-400" />
              {(globalStatus || Object.keys(generatingState).length > 0 || currentDiagnostics) && (
                <span className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-rose-500" />
              )}
            </button>

            {showStatusPopover && (
              <div className="absolute right-0 top-12 w-85 bg-slate-900 border border-slate-800 rounded-xl p-4 shadow-2xl z-50 space-y-4 text-left text-slate-205">
                <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                  <span className="text-xs font-bold uppercase tracking-wider text-slate-300">Notification Hub</span>
                  <button
                    onClick={() => setShowStatusPopover(false)}
                    className="text-slate-500 hover:text-white focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:outline-none rounded p-0.5"
                    aria-label="Close Notification Hub"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                {/* Global status */}
                <div className="space-y-1.5">
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">Global Status</span>
                  {globalStatus ? (
                    <div className="text-xs flex items-start gap-1.5 bg-slate-950 p-2 rounded-lg border border-slate-800">
                      {globalStatus.type === 'error' ? (
                        <AlertTriangle className="h-4 w-4 text-rose-500 shrink-0 mt-0.5" />
                      ) : globalStatus.type === 'success' ? (
                        <CheckCircle className="h-4 w-4 text-emerald-500 shrink-0 mt-0.5" />
                      ) : (
                        <Info className="h-4 w-4 text-indigo-400 shrink-0 mt-0.5" />
                      )}
                      <div>
                        <span className="font-semibold block capitalize text-[10px] text-slate-300">{globalStatus.type} update</span>
                        <p className="text-slate-400 text-[10px] leading-normal">{globalStatus.text}</p>
                      </div>
                    </div>
                  ) : (
                    <span className="text-[10px] text-slate-500 italic block">No active global status.</span>
                  )}
                </div>

                {/* Active Jobs */}
                <div className="space-y-1.5">
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">Background Jobs</span>
                  {Object.keys(generatingState).length > 0 ? (
                    <div className="space-y-1.5 max-h-[120px] overflow-y-auto">
                      {Object.entries(generatingState).map(([placeId, state]) => {
                        const biz = businesses.find(b => b.place_id === placeId)
                        return (
                          <div key={placeId} className="text-[10px] bg-slate-950 p-2 rounded-lg border border-slate-800 flex items-center justify-between">
                            <span className="font-semibold truncate max-w-[140px] text-slate-300">{biz?.name || placeId}</span>
                            <Badge className="bg-indigo-950 text-indigo-300 border-indigo-900 text-[8px] animate-pulse">
                              {state.message || 'Processing...'}
                            </Badge>
                          </div>
                        )
                      })}
                    </div>
                  ) : (
                    <span className="text-[10px] text-slate-500 italic block">No active background jobs.</span>
                  )}
                </div>

                {/* Diagnostic Summary */}
                <div className="space-y-1.5">
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">Diagnostic Summary</span>
                  {currentDiagnostics ? (
                    <div className="text-[10px] bg-slate-950 p-2.5 rounded-lg border border-slate-800 space-y-1 leading-normal font-mono">
                      <div className="flex justify-between">
                        <span className="text-slate-500">Latency:</span>
                        <span className="text-white font-semibold">{currentDiagnostics.latencyMs ?? 0}ms</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-slate-500">Roundtrips:</span>
                        <span className="text-white font-semibold">{currentDiagnostics.totalRoundtrips ?? 0}</span>
                      </div>
                    </div>
                  ) : (
                    <span className="text-[10px] text-slate-500 italic block">No search diagnostic records.</span>
                  )}
                </div>
              </div>
            )}

          </div>
        </header>

        {/* Tab-based View Port */}
        <main className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* Mobile Navigation Header */}
          <div className="flex flex-wrap gap-2 md:hidden bg-slate-900 p-2 rounded-lg border border-slate-800 mb-2">
            <Button
              onClick={() => setActiveTab('dashboard')}
              variant={activeTab === 'dashboard' ? 'default' : 'ghost'}
              size="sm"
              className="text-xs flex-1"
            >
              Dashboard
            </Button>
            <Button
              onClick={() => setActiveTab('find_leads')}
              variant={activeTab === 'find_leads' ? 'default' : 'ghost'}
              size="sm"
              className="text-xs flex-1"
            >
              Find Leads
            </Button>
            <Button
              onClick={() => setActiveTab('saved_searches')}
              variant={activeTab === 'saved_searches' ? 'default' : 'ghost'}
              size="sm"
              className="text-xs flex-1"
            >
              Searches
            </Button>
          </div>

          {globalStatus && (
            <Alert className="bg-slate-900 border border-slate-800 text-slate-200">
              <AlertTitle className="flex items-center gap-1.5 font-semibold text-xs uppercase tracking-wider text-slate-100">
                {globalStatus.type === 'error' && <AlertTriangle className="h-4 w-4 text-rose-500" />}
                {globalStatus.type === 'success' && <CheckCircle className="h-4 w-4 text-emerald-500" />}
                {globalStatus.type === 'info' && <Info className="h-4 w-4 text-indigo-400" />}
                {globalStatus.type === 'error' ? 'System Warning' : 'Operation Update'}
              </AlertTitle>
              <AlertDescription className="text-xs text-slate-400 mt-1">
                {globalStatus.text}
              </AlertDescription>
            </Alert>
          )}

          {activeTab === 'dashboard' && (
            <>
              {businesses.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-20 px-4 text-center max-w-xl mx-auto space-y-6">
                  <div className="h-16 w-16 rounded-full bg-indigo-950 flex items-center justify-center text-indigo-400 border border-indigo-900 shadow-md">
                    <LayoutDashboard className="h-8 w-8" />
                  </div>
                  <div className="space-y-2">
                    <h2 className="text-xl font-bold text-white">Welcome to the Business Prospector</h2>
                    <p className="text-sm text-slate-400 leading-relaxed">
                      Discover local businesses, analyze their websites, generate custom high-performance landing page drafts, and track your outreach campaigns all in one place.
                    </p>
                  </div>
                  <div className="p-4 bg-slate-900/50 border border-slate-800 rounded-xl w-full text-left space-y-3">
                    <h3 className="text-xs font-bold text-slate-300 uppercase tracking-wider">How to get started:</h3>
                    <ul className="text-xs text-slate-400 space-y-2 list-disc list-inside">
                      <li>Switch to the <span className="text-indigo-400 font-semibold">Find Leads</span> tab to search by city/area and category.</li>
                      <li>Run a search to fetch live business listings and technology stacks.</li>
                      <li>Review findings on this dashboard, draft websites, and track your calls.</li>
                    </ul>
                  </div>
                  <Button
                    onClick={() => setActiveTab('find_leads')}
                    className="bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm px-6 py-2 shadow-lg cursor-pointer"
                  >
                    Get Started: Find Leads
                  </Button>
                </div>
              ) : (
                <>
              {/* KPI Cards Row */}
              <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
                <Card className="bg-slate-900 border-slate-800 p-4 flex flex-col justify-between hover:border-slate-700 transition-all shadow-sm">
                  <div className="flex items-center justify-between text-slate-400">
                    <span className="text-[10px] font-bold uppercase tracking-wider">Prospects Found</span>
                    <Layers className="h-4 w-4 text-slate-500" />
                  </div>
                  <span className="text-2xl font-extrabold text-white mt-2">{totalFound}</span>
                </Card>
                <Card className="bg-slate-900 border-slate-800 p-4 flex flex-col justify-between hover:border-slate-700 transition-all shadow-sm">
                  <div className="flex items-center justify-between text-slate-400">
                    <span className="text-[10px] font-bold uppercase tracking-wider">Needs Website</span>
                    <Globe className="h-4 w-4 text-slate-500" />
                  </div>
                  <span className="text-2xl font-extrabold text-white mt-2">{withoutWebsite}</span>
                </Card>
                <Card className="bg-slate-900 border-slate-800 p-4 flex flex-col justify-between hover:border-slate-700 transition-all shadow-sm">
                  <div className="flex items-center justify-between text-slate-400">
                    <span className="text-[10px] font-bold uppercase tracking-wider">Call Queue</span>
                    <Phone className="h-4 w-4 text-slate-500" />
                  </div>
                  <span className="text-2xl font-extrabold text-white mt-2">{callQueueCount}</span>
                </Card>
                <Card className="bg-slate-900 border-slate-800 p-4 flex flex-col justify-between hover:border-slate-700 transition-all shadow-sm">
                  <div className="flex items-center justify-between text-slate-400">
                    <span className="text-[10px] font-bold uppercase tracking-wider">High Lead Score</span>
                    <Sparkles className="h-4 w-4 text-slate-500" />
                  </div>
                  <span className="text-2xl font-extrabold text-white mt-2">{highLeadScoreCount}</span>
                </Card>
                <Card className="bg-slate-900 border-slate-800 p-4 flex flex-col justify-between hover:border-slate-700 transition-all shadow-sm">
                  <div className="flex items-center justify-between text-slate-400">
                    <span className="text-[10px] font-bold uppercase tracking-wider">Follow Up</span>
                    <CheckCircle className="h-4 w-4 text-slate-500" />
                  </div>
                  <span className="text-2xl font-extrabold text-white mt-2">{followUpCount}</span>
                </Card>
              </div>

              {/* Search Diagnostics Card */}
              {currentDiagnostics && (
                <Card className="bg-slate-900 border-slate-800 p-4 shadow-sm">
                  <div className="flex items-center justify-between text-slate-400 border-b border-slate-800 pb-2 mb-3">
                    <span className="text-[10px] font-bold uppercase tracking-wider text-slate-300">Search Diagnostics</span>
                    <Badge variant="outline" className="text-[9px] bg-slate-950 border-slate-800 text-indigo-400 font-semibold font-mono">
                      ID: {searchId}
                    </Badge>
                  </div>
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-xs">
                    <div>
                      <span className="text-slate-500 block font-medium">Latency</span>
                      <span className="text-white font-semibold font-mono">{String(currentDiagnostics.latencyMs ?? 0)}ms</span>
                    </div>
                    <div>
                      <span className="text-slate-500 block font-medium">Roundtrips</span>
                      <span className="text-white font-semibold font-mono">{String(currentDiagnostics.totalRoundtrips ?? 0)}</span>
                    </div>
                    <div>
                      <span className="text-slate-500 block font-medium">Cached Queries</span>
                      <span className="text-white font-semibold font-mono">{Array.isArray(currentDiagnostics.cachedQueries) ? currentDiagnostics.cachedQueries.length : 0}</span>
                    </div>
                    <div>
                      <span className="text-slate-500 block font-medium">Uncached Queries</span>
                      <span className="text-white font-semibold font-mono">{Array.isArray(currentDiagnostics.uncachedQueries) ? currentDiagnostics.uncachedQueries.length : 0}</span>
                    </div>
                  </div>
                  {((Array.isArray(currentDiagnostics.cachedQueries) && currentDiagnostics.cachedQueries.length > 0) || (Array.isArray(currentDiagnostics.uncachedQueries) && currentDiagnostics.uncachedQueries.length > 0)) && (
                    <div className="mt-3 text-[10px] text-slate-400 space-y-1 bg-slate-950 p-2.5 rounded-lg border border-slate-800 max-h-[80px] overflow-y-auto font-mono">
                      {Array.isArray(currentDiagnostics.cachedQueries) && currentDiagnostics.cachedQueries.map((q: unknown, idx: number) => (
                        <div key={`cached-${idx}`} className="flex items-center gap-1.5 text-emerald-400">
                          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 shrink-0" />
                          <span className="text-slate-500">Cached:</span> {String(q)}
                        </div>
                      ))}
                      {Array.isArray(currentDiagnostics.uncachedQueries) && currentDiagnostics.uncachedQueries.map((q: unknown, idx: number) => (
                        <div key={`uncached-${idx}`} className="flex items-center gap-1.5 text-indigo-400">
                          <span className="h-1.5 w-1.5 rounded-full bg-indigo-500 shrink-0" />
                          <span className="text-slate-500">Uncached:</span> {String(q)}
                        </div>
                      ))}
                    </div>
                  )}
                </Card>
              )}

              {/* Content Grid */}
              <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
                {/* Left/Center Column: Prospect List */}
                <div className="xl:col-span-2 space-y-6">
                  {/* Results Heading Landmark */}
                  <h2
                    ref={resultsHeadingRef}
                    tabIndex={-1}
                    className="text-sm font-bold text-white focus:outline-none uppercase tracking-wider scroll-mt-6"
                  >
                    Prospecting Results in {displayArea}
                  </h2>
                  {/* Bulk Actions Panel */}
                  {totalFound > 0 && (
                    <Card className="bg-slate-900 border-slate-800 p-4 flex flex-col gap-4 shadow-sm">
                      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                        <div className="space-y-0.5">
                          <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Selection Actions</span>
                          <div className="text-xs font-bold text-slate-200">
                            Selected: <span className="text-white">{selectedPlaceIds.size}</span> / {businesses.length} prospects
                          </div>
                        </div>

                        <div className="flex flex-wrap gap-2">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={selectTop10}
                            className="text-[10px] h-7 bg-slate-950 border-slate-800 text-slate-300 hover:bg-slate-900"
                          >
                            Select Top 10
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={selectNoWebsite}
                            className="text-[10px] h-7 bg-slate-950 border-slate-800 text-slate-300 hover:bg-slate-900"
                          >
                            Select No Website
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={selectHighQuality}
                            className="text-[10px] h-7 bg-slate-950 border-slate-800 text-slate-300 hover:bg-slate-900"
                          >
                            {'Select 4.0+ & 50+ Reviews'}
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={handleExportCSV}
                            className="text-[10px] h-7 bg-indigo-600 hover:bg-indigo-700 text-white border-none flex items-center gap-1.5 cursor-pointer shadow-sm transition-all"
                          >
                            <Download className="h-3.5 w-3.5" />
                            <span>{selectedPlaceIds.size > 0 ? 'Export Selected CSV' : 'Export Filtered CSV'}</span>
                          </Button>
                          {selectedPlaceIds.size > 0 && (
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={clearSelection}
                              className="text-[10px] h-7 text-slate-400 hover:text-slate-200 hover:bg-transparent"
                            >
                              Clear Selection
                            </Button>
                          )}
                        </div>
                      </div>

                      {selectedPlaceIds.size > 0 && (
                        <div className="flex flex-wrap gap-3 pt-3 border-t border-slate-800 items-center justify-between">
                          <div className="flex gap-2">
                            <Button
                              onClick={handleGenerateSelected}
                              disabled={bulkGenerating}
                              className="bg-indigo-600 hover:bg-indigo-700 text-white text-xs h-8 flex items-center justify-center gap-1.5 shadow-sm px-4"
                            >
                              {bulkGenerating ? (
                                <>
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Generating...
                                </>
                              ) : (
                                <>
                                  <Sparkles className="h-3.5 w-3.5" /> Generate Selected
                                </>
                              )}
                            </Button>
                            <Button
                              onClick={handleEnrichSelected}
                              disabled={bulkGenerating}
                              variant="outline"
                              className="text-xs h-8 border-slate-800 text-slate-300 hover:bg-slate-900 px-4"
                            >
                              Enrich Selected
                            </Button>
                          </div>
                          {bulkGenerating && (
                            <span className="text-[10px] text-indigo-400 font-semibold animate-pulse">
                              Processing selections sequentially (concurrency: 2)...
                            </span>
                          )}
                        </div>
                      )}
                    </Card>
                  )}

                  {/* Results Toolbar */}
                  <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-col gap-4 shadow-sm">
                    <div className="flex flex-wrap gap-3 items-center justify-between">
                      {/* Filter Chips Group */}
                      <div className="flex flex-wrap gap-2 items-center">
                        <span className="text-xs font-semibold text-slate-500 mr-1">Filter:</span>
                        
                        {/* Category Filters */}
                        <div className="flex bg-slate-950 p-0.5 rounded-lg border border-slate-800 text-xs">
                          <button
                            type="button"
                            onClick={() => setFilterCategory('all')}
                            className={`px-2.5 py-1 rounded-md font-medium transition-colors ${filterCategory === 'all' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-slate-200'}`}
                          >
                            All Types
                          </button>
                          {Array.from(new Set(businesses.map(b => b.category.toLowerCase()))).map(cat => (
                            <button
                              key={cat}
                              type="button"
                              onClick={() => setFilterCategory(cat)}
                              className={`px-2.5 py-1 rounded-md font-medium transition-colors capitalize ${filterCategory === cat ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-slate-200'}`}
                            >
                              {cat}
                            </button>
                          ))}
                        </div>

                        {/* Website Filters */}
                        <div className="flex bg-slate-950 p-0.5 rounded-lg border border-slate-800 text-xs">
                          <button
                            type="button"
                            onClick={() => setFilterWebsite('all')}
                            className={`px-2.5 py-1 rounded-md font-medium transition-colors ${filterWebsite === 'all' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-slate-200'}`}
                          >
                            All Leads
                          </button>
                          <button
                            type="button"
                            onClick={() => setFilterWebsite('has_website')}
                            className={`px-2.5 py-1 rounded-md font-medium transition-colors ${filterWebsite === 'has_website' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-slate-200'}`}
                          >
                            Has Site
                          </button>
                          <button
                            type="button"
                            onClick={() => setFilterWebsite('no_website')}
                            className={`px-2.5 py-1 rounded-md font-medium transition-colors ${filterWebsite === 'no_website' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-slate-200'}`}
                          >
                            No Site
                          </button>
                        </div>
                      </div>

                      {/* Sorting Selection & View Switch */}
                      <div className="flex items-center gap-2">
                        <label htmlFor="sort-select" className="text-xs text-slate-400 font-medium shrink-0">Sort:</label>
                        <select
                          id="sort-select"
                          value={sortKey}
                          onChange={(e) => setSortKey(e.target.value)}
                          className="text-xs bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-1 focus:ring-indigo-500 text-slate-300"
                        >
                          <option value="lead_priority">Lead Priority</option>
                          <option value="name_asc">Name A-Z</option>
                          <option value="name_desc">Name Z-A</option>
                          <option value="rating_desc">Rating: High-Low</option>
                          <option value="reviews_desc">Reviews: High-Low</option>
                          <option value="reviews_asc">Reviews: Low-High</option>
                          <option value="category_asc">Category A-Z</option>
                          <option value="generated_first">Drafted First</option>
                          <option value="not_generated_first">Undrafted First</option>
                        </select>

                        <div className="flex bg-slate-950 p-0.5 rounded-lg border border-slate-800 text-slate-400 shrink-0">
                          <button
                            type="button"
                            onClick={() => setViewMode('grid')}
                            aria-label="Grid view"
                            className={`p-1.5 rounded-md transition-colors ${viewMode === 'grid' ? 'bg-slate-900 text-white' : 'hover:text-slate-200'}`}
                          >
                            <Grid className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setViewMode('table')}
                            aria-label="Table view"
                            className={`p-1.5 rounded-md transition-colors ${viewMode === 'table' ? 'bg-slate-900 text-white' : 'hover:text-slate-200'}`}
                          >
                            <List className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Disclosure Control */}
                    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800/60 pt-3">
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setShowAdvancedFilters(!showAdvancedFilters)}
                          className="text-xs bg-slate-950 border-slate-800 text-slate-300 hover:bg-slate-900 flex items-center gap-1.5 focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:outline-none"
                          aria-expanded={showAdvancedFilters}
                          aria-controls="advanced-filters-panel"
                        >
                          <span>Advanced Filters</span>
                          {activeAdvancedFiltersCount > 0 && (
                            <span className="bg-indigo-600 text-white rounded-full text-[10px] px-1.5 py-0.2 font-bold ml-1">
                              {activeAdvancedFiltersCount}
                            </span>
                          )}
                          {showAdvancedFilters ? <ChevronUp className="h-3.5 w-3.5 ml-1" /> : <ChevronDown className="h-3.5 w-3.5 ml-1" />}
                        </Button>
                        {activeAdvancedFiltersCount > 0 && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={handleResetAdvancedFilters}
                            className="text-xs text-rose-400 hover:text-rose-300 hover:bg-transparent"
                          >
                            Reset Filters
                          </Button>
                        )}
                      </div>
                    </div>

                    {showAdvancedFilters && (
                      <div
                        id="advanced-filters-panel"
                        className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4 pt-3 border-t border-slate-800 text-xs"
                      >
                        <div className="space-y-1">
                          <label htmlFor="filter-min-rating" className="text-[10px] font-semibold text-slate-500 block">Min Rating</label>
                          <select
                            id="filter-min-rating"
                            value={filterMinRating}
                            onChange={(e) => setFilterMinRating(e.target.value === 'all' ? 'all' : Number(e.target.value))}
                            className="w-full text-xs bg-slate-950 border border-slate-800 rounded-lg px-2 py-1.5 text-slate-300 font-medium focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:outline-none"
                          >
                            <option value="all">Any Rating</option>
                            <option value="3">3.0+ Stars</option>
                            <option value="4">4.0+ Stars</option>
                            <option value="4.5">4.5+ Stars</option>
                          </select>
                        </div>

                        <div className="space-y-1">
                          <label htmlFor="filter-min-reviews" className="text-[10px] font-semibold text-slate-500 block">Min Reviews</label>
                          <select
                            id="filter-min-reviews"
                            value={filterMinReviews}
                            onChange={(e) => setFilterMinReviews(e.target.value === 'all' ? 'all' : Number(e.target.value))}
                            className="w-full text-xs bg-slate-950 border border-slate-800 rounded-lg px-2 py-1.5 text-slate-300 font-medium focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:outline-none"
                          >
                            <option value="all">Any Count</option>
                            <option value="10">10+ reviews</option>
                            <option value="50">50+ reviews</option>
                            <option value="100">100+ reviews</option>
                          </select>
                        </div>

                        <div className="space-y-1">
                          <label htmlFor="filter-open-status" className="text-[10px] font-semibold text-slate-500 block">Open Status</label>
                          <select
                            id="filter-open-status"
                            value={filterIncludeClosed ? 'include' : 'open_only'}
                            onChange={(e) => setFilterIncludeClosed(e.target.value === 'include')}
                            className="w-full text-xs bg-slate-950 border border-slate-800 rounded-lg px-2 py-1.5 text-slate-300 font-medium focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:outline-none"
                          >
                            <option value="include">Include Closed</option>
                            <option value="open_only">Open Only</option>
                          </select>
                        </div>

                        <div className="space-y-1">
                          <label htmlFor="filter-phone" className="text-[10px] font-semibold text-slate-500 block">Contact</label>
                          <select
                            id="filter-phone"
                            value={filterPhone}
                            onChange={(e) => setFilterPhone(e.target.value as 'all' | 'has_phone' | 'no_phone')}
                            className="w-full text-xs bg-slate-950 border border-slate-800 rounded-lg px-2 py-1.5 text-slate-300 font-medium focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:outline-none"
                          >
                            <option value="all">All Contacts</option>
                            <option value="has_phone">Has Phone</option>
                            <option value="no_phone">No Phone</option>
                          </select>
                        </div>

                        <div className="space-y-1">
                          <label htmlFor="filter-gen-status" className="text-[10px] font-semibold text-slate-500 block">Generation</label>
                          <select
                            id="filter-gen-status"
                            value={filterGenStatus}
                            onChange={(e) => setFilterGenStatus(e.target.value as 'all' | 'generated' | 'not_generated' | 'failed')}
                            className="w-full text-xs bg-slate-950 border border-slate-800 rounded-lg px-2 py-1.5 text-slate-300 font-medium focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:outline-none"
                          >
                            <option value="all">All Status</option>
                            <option value="generated">Drafted</option>
                            <option value="not_generated">Pending</option>
                            <option value="failed">Failed</option>
                          </select>
                        </div>

                        <div className="space-y-1">
                          <label htmlFor="filter-website-type" className="text-[10px] font-semibold text-slate-500 block">Website Stack</label>
                          <select
                            id="filter-website-type"
                            value={filterWebsiteType}
                            onChange={(e) => setFilterWebsiteType(e.target.value)}
                            className="w-full text-xs bg-slate-950 border border-slate-800 rounded-lg px-2 py-1.5 text-slate-300 font-medium focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:outline-none"
                          >
                            <option value="all">All Website Types</option>
                            <option value="None">No Website</option>
                            <option value="Custom website">Custom Website</option>
                            <option value="Social profile">Social Profile</option>
                            <option value="Site builder">Site Builder</option>
                            <option value="Booking service">Booking Service</option>
                            <option value="Wordpress">WordPress</option>
                            <option value="Squarespace">Squarespace</option>
                            <option value="Wix">Wix</option>
                            <option value="Shopify">Shopify</option>
                            <option value="Custom">Custom Stack</option>
                          </select>
                        </div>

                        <div className="space-y-1">
                          <label htmlFor="filter-booking-app" className="text-[10px] font-semibold text-slate-500 block">Booking App</label>
                          <select
                            id="filter-booking-app"
                            value={filterBookingApp}
                            onChange={(e) => setFilterBookingApp(e.target.value)}
                            className="w-full text-xs bg-slate-950 border border-slate-800 rounded-lg px-2 py-1.5 text-slate-300 font-medium focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:outline-none"
                          >
                            <option value="all">All Booking Apps</option>
                            <option value="Setmore">Setmore</option>
                            <option value="Calendly">Calendly</option>
                            <option value="Acuity">Acuity</option>
                            <option value="Squire">Squire</option>
                            <option value="Other">Other</option>
                          </select>
                        </div>

                        <div className="space-y-1">
                          <label htmlFor="filter-call-status" className="text-[10px] font-semibold text-slate-500 block">Call Tracking</label>
                          <select
                            id="filter-call-status"
                            value={filterCallStatus}
                            onChange={(e) => setFilterCallStatus(e.target.value)}
                            className="w-full text-xs bg-slate-950 border border-slate-800 rounded-lg px-2 py-1.5 text-slate-300 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                          >
                            <option value="all">All Call Statuses</option>
                            <option value="not_called">Not Called</option>
                            <option value="queued">Queued</option>
                            <option value="called">Called</option>
                            <option value="follow_up">Follow Up</option>
                            <option value="interested">Interested</option>
                            <option value="not_interested">Not Interested</option>
                            <option value="do_not_call">Do Not Call</option>
                          </select>
                        </div>

                        <div className="space-y-1">
                          <label htmlFor="filter-reservable" className="text-[10px] font-semibold text-slate-500 block">Reservations</label>
                          <select
                            id="filter-reservable"
                            value={filterReservable}
                            onChange={(e) => setFilterReservable(e.target.value as 'all' | 'supports_reservations')}
                            className="w-full text-xs bg-slate-950 border border-slate-800 rounded-lg px-2 py-1.5 text-slate-300 font-medium focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:outline-none"
                          >
                            <option value="all">Any Reservation Status</option>
                            <option value="supports_reservations">Supports Reservations</option>
                          </select>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Prospects Results Area */}
                  <div className="space-y-4">
                    {totalFound === 0 ? (
                      <Card className="border-dashed border-2 border-slate-800 py-16 text-center bg-slate-900 text-slate-400">
                        <CardContent className="flex flex-col items-center justify-center">
                          <div className="h-12 w-12 rounded-full bg-slate-950 flex items-center justify-center text-slate-500 mb-4 border border-slate-800">
                            <Search className="h-6 w-6" />
                          </div>
                          <h3 className="text-md font-bold text-slate-200">No Prospects Discovered</h3>
                          <p className="text-xs text-slate-400 mt-1 max-w-sm">
                            Go to the "Find Leads" tab in the sidebar to search for local businesses using Google Places.
                          </p>
                        </CardContent>
                      </Card>
                    ) : sortedBusinesses.length === 0 ? (
                      <Card className="border-dashed border-2 border-slate-800 py-12 text-center bg-slate-900 text-slate-400">
                        <CardContent className="flex flex-col items-center justify-center">
                          <div className="h-10 w-10 rounded-full bg-slate-950 flex items-center justify-center text-slate-500 mb-3 border border-slate-800">
                            <Info className="h-5 w-5" />
                          </div>
                          <h3 className="text-sm font-bold text-slate-200">{businesses.length} businesses found, 0 match current filters</h3>
                          <p className="text-xs text-slate-400 mt-1 mb-4">
                            Try resetting some filter pills or checkboxes.
                          </p>
                          <Button onClick={clearFilters} variant="outline" size="sm" className="border-slate-800 text-slate-300">
                            Clear filters
                          </Button>
                        </CardContent>
                      </Card>
                    ) : viewMode === 'grid' ? (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        {visibleBusinesses.map(business => {
                          const placeId = business.place_id
                          const isGenerating = Boolean(generatingState[placeId])
                          const currentGenState = generatingState[placeId]
                          const cardError = cardErrors[placeId]
                          const site = generatedSites[placeId]
                          const isGenerated = Boolean(site)
                          const isKeeping = Boolean(keepingState[placeId])
                          const keepLabel = isKeeping
                            ? 'Keeping...'
                            : site?.keep_status === 'kept'
                              ? 'Kept'
                              : (site?.kept_versions?.length || 0) > 0
                                ? 'Keep New Draft'
                                : 'Keep Site'
                          const isExpanded = Boolean(expandedDetails[placeId])
                          const isEnriching = Boolean(enrichingState[placeId])
                          const isActive = activeProspect?.place_id === placeId
                          const readiness = getGenerationReadiness(business)

                          return (
                            <Card
                              key={placeId}
                              className={`bg-slate-900 border-slate-800 shadow-sm flex flex-col justify-between hover:border-slate-700 transition-all ${
                                selectedPlaceIds.has(placeId) ? 'ring-1 ring-indigo-500' : ''
                              } ${isActive ? 'border-indigo-600 bg-slate-900/90 shadow-md ring-1 ring-indigo-600/50' : ''}`}
                            >
                              <CardHeader className="pb-3 p-4">
                                <div className="flex items-start justify-between gap-2">
                                  <div className="flex items-start gap-2.5 flex-1 min-w-0" onClick={(e) => e.stopPropagation()}>
                                    <input
                                      type="checkbox"
                                      checked={selectedPlaceIds.has(placeId)}
                                      onChange={() => handleCheckboxToggle(placeId)}
                                      aria-label={`Select ${business.name}`}
                                      className="rounded border-slate-700 bg-slate-950 text-indigo-600 focus:ring-indigo-600 h-4 w-4 shrink-0 mt-1 cursor-pointer"
                                    />
                                    
                                    <div className="space-y-1 min-w-0 flex-1">
                                      <div className="flex flex-wrap gap-1.5 items-center">
                                        <Badge variant="secondary" className="capitalize text-[9px] py-0 px-1.5 bg-slate-950 border-slate-800 text-slate-400">
                                          {business.category}
                                        </Badge>
                                        {business.lead_score !== undefined && (
                                          <Badge className="text-[9px] py-0 px-1.5 bg-indigo-950 text-indigo-300 border-indigo-900 font-semibold">
                                            Score: {business.lead_score}
                                          </Badge>
                                        )}
                                        {!business.has_website ? (
                                          <Badge className="text-[9px] py-0 px-1.5 bg-rose-950 text-rose-300 border-rose-900 font-semibold">
                                            Needs Website
                                          </Badge>
                                        ) : (
                                          <Badge className="text-[9px] py-0 px-1.5 bg-emerald-950 text-emerald-300 border-emerald-900 font-semibold">
                                            Has Website
                                          </Badge>
                                        )}
                                        {business.call_tracking?.status && business.call_tracking.status !== 'not_called' && (
                                          <Badge className="text-[9px] py-0 px-1.5 bg-amber-950 text-amber-300 border-amber-900 font-semibold uppercase">
                                            {business.call_tracking.status}
                                          </Badge>
                                        )}
                                      </div>
                                      <CardTitle className="text-sm font-bold text-white mt-1">
                                        <button
                                          type="button"
                                          onClick={() => setActiveProspectId(placeId)}
                                          aria-label={`Activate ${business.name}`}
                                          aria-pressed={isActive}
                                          className={`text-left font-bold text-sm focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:outline-none rounded w-full block truncate transition-colors ${
                                            isActive ? 'text-indigo-400' : 'text-white hover:text-indigo-400'
                                          }`}
                                        >
                                          {business.name}
                                        </button>
                                      </CardTitle>
                                    </div>
                                  </div>

                                  {business.rating ? (
                                    <div className="text-right shrink-0">
                                      <div className="text-xs font-bold text-amber-400 flex items-center gap-0.5 justify-end">
                                        ⭐ {Number(business.rating).toFixed(1)}
                                      </div>
                                      <span className="text-[9px] text-slate-500">({business.user_rating_count} reviews)</span>
                                    </div>
                                  ) : (
                                    <span className="text-[9px] text-slate-500 italic shrink-0">No rating</span>
                                  )}
                                </div>
                              </CardHeader>

                              <CardContent className="text-[11px] space-y-3 pb-4 px-4 flex-1 text-slate-400">
                                {isEnriching && (
                                  <div className="flex items-center gap-1.5 p-2 bg-slate-950 border border-slate-800 rounded text-[9px] text-slate-500">
                                    <Loader2 className="h-3 w-3 animate-spin text-slate-600" />
                                    <span>Enriching Google details...</span>
                                  </div>
                                )}

                                <div className="space-y-1 text-slate-400">
                                  <div className="flex items-start gap-1.5">
                                    <MapPin className="h-3.5 w-3.5 shrink-0 text-slate-600 mt-0.5" />
                                    <span className="line-clamp-1">{business.address || <span className="text-slate-600 italic">No address</span>}</span>
                                  </div>
                                  <div className="flex items-center gap-1.5">
                                    <Phone className="h-3.5 w-3.5 shrink-0 text-slate-600" />
                                    <span>{business.phone || <span className="text-slate-600 italic">No phone</span>}</span>
                                  </div>
                                </div>



                                {/* Tech attributes collapsible */}
                                <div className="border-t border-slate-800/60 pt-2" onClick={(e) => e.stopPropagation()}>
                                  <button
                                    type="button"
                                    onClick={() => setExpandedDetails(prev => ({ ...prev, [placeId]: !isExpanded }))}
                                    className="text-[10px] font-bold text-slate-500 hover:text-slate-300 flex items-center gap-1 cursor-pointer"
                                  >
                                    <span>Technical Attributes</span>
                                    {isExpanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                                  </button>
                                  {isExpanded && (
                                    <div className="mt-1.5 p-2 bg-slate-950 border border-slate-800 rounded text-[9px] text-slate-500 font-mono space-y-1 leading-relaxed">
                                      <div>ID: {placeId}</div>
                                      {business.primary_type && <div>Type: {business.primary_type}</div>}
                                      {business.business_status && <div>Status: {business.business_status}</div>}
                                    </div>
                                  )}
                                </div>

                                {isGenerating && (
                                  <div className="bg-slate-950 border border-slate-800 rounded p-2 text-[9px] text-slate-400 space-y-1">
                                    <div className="flex items-center gap-1 font-bold text-white">
                                      <Loader2 className="h-3 w-3 animate-spin text-indigo-400" />
                                      <span>GENERATING SITE DRAFT...</span>
                                    </div>
                                    {currentGenState?.message && <div className="italic text-slate-500">{currentGenState.message}</div>}
                                  </div>
                                )}
                                {keepingState[placeId] && (
                                  <div className="bg-slate-950 border border-slate-800 rounded p-2 text-[9px] text-slate-400 space-y-1">
                                    <div className="flex items-center gap-1 font-bold text-white">
                                      <Loader2 className="h-3 w-3 animate-spin text-emerald-400" />
                                      <span>KEEPING SITE...</span>
                                    </div>
                                    {keepingState[placeId]?.message && <div className="italic text-slate-500">{keepingState[placeId].message}</div>}
                                  </div>
                                )}
                                {cardError && (
                                  <div className="bg-slate-950 border border-rose-950/40 rounded p-2 text-[9px] text-rose-300 space-y-1">
                                    <div className="font-bold">Generation Error:</div>
                                    <div className="font-mono text-slate-400 break-words">{cardError}</div>
                                  </div>
                                )}
                                {keepErrors[placeId] && (
                                  <div className="bg-slate-950 border border-rose-950/40 rounded p-2 text-[9px] text-rose-300 space-y-1">
                                    <div className="font-bold">Keep Error:</div>
                                    <div className="font-mono text-slate-400 break-words">{keepErrors[placeId]}</div>
                                  </div>
                                )}
                              </CardContent>

                              <CardFooter className="bg-slate-900/50 border-t border-slate-800/60 p-3 px-4 rounded-b-xl flex items-center justify-between gap-2" onClick={(e) => e.stopPropagation()}>
                                {isGenerated ? (
                                  <div className="flex items-center gap-2 w-full">
                                    <Badge className="bg-emerald-950 text-emerald-300 border-emerald-900 text-[9px] font-bold py-0.5 px-1.5 uppercase shrink-0">
                                      Draft Ready
                                    </Badge>
                                    <div className="flex gap-1.5 ml-auto">
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={() => setActiveProspectId(placeId)}
                                        className={`h-7 text-[10px] border-slate-800 bg-transparent hover:bg-slate-900 ${isActive ? 'text-indigo-400 font-bold ring-1 ring-indigo-500' : 'text-slate-300'}`}
                                      >
                                        View Details
                                      </Button>
                                      <Button
                                        asChild
                                        size="sm"
                                        className="h-7 text-[10px] bg-slate-950 border-slate-800 text-white hover:bg-slate-900"
                                      >
                                        <a href={`/sites/${site.slug}/index.html`} target="_blank" rel="noopener noreferrer">
                                          Preview
                                        </a>
                                      </Button>
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={() => handleViewSiteData(business, site.slug)}
                                        className="h-7 text-[10px] border-slate-800 bg-transparent text-slate-300 hover:bg-slate-900"
                                      >
                                        JSON Data
                                      </Button>
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={() => handleKeepSite(business, site)}
                                        disabled={isKeeping || site.keep_status === 'kept'}
                                        className="h-7 text-[10px] border-slate-800 bg-transparent text-slate-300 hover:bg-slate-900 flex items-center gap-1"
                                      >
                                        {isKeeping && <Loader2 className="h-3 w-3 animate-spin text-indigo-400" />}
                                        {keepLabel}
                                      </Button>
                                    </div>
                                  </div>
                                ) : (
                                  <div className="w-full flex items-center justify-between">
                                    <span className="text-[9px] text-slate-500 italic" aria-label={`Generation readiness for ${business.name}: ${readiness}`}>{readiness}</span>
                                    <div className="flex gap-1.5 ml-auto">
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={() => setActiveProspectId(placeId)}
                                        className={`h-7 text-[10px] border-slate-800 bg-transparent hover:bg-slate-900 ${isActive ? 'text-indigo-400 font-bold ring-1 ring-indigo-500' : 'text-slate-300'}`}
                                      >
                                        View Details
                                      </Button>
                                      <Button
                                        onClick={() => handleGenerateSite(business)}
                                        disabled={isGenerating || !searchId || business.call_tracking?.status === 'do_not_call'}
                                        title={business.call_tracking?.status === 'do_not_call' ? 'Disabled: Do Not Call (DNC) status' : undefined}
                                        className="h-7 text-[10px] bg-indigo-600 text-white hover:bg-indigo-700 flex items-center gap-1 shrink-0"
                                      >
                                        <Sparkles className="h-3 w-3" /> Draft Website
                                      </Button>
                                    </div>
                                  </div>
                                )}
                              </CardFooter>
                            </Card>
                          )
                        })}
                      </div>
                    ) : (
                      <Card className="bg-slate-900 border border-slate-800 shadow-sm overflow-x-auto rounded-xl">
                        <Table>
                          <TableHeader className="bg-slate-950 border-b border-slate-800">
                            <TableRow className="hover:bg-transparent border-slate-800">
                              <TableHead className="w-12 py-3 px-4">
                                <input
                                  type="checkbox"
                                  aria-label="Select all prospects"
                                  checked={visibleBusinesses.length > 0 && visibleBusinesses.every(b => selectedPlaceIds.has(b.place_id))}
                                  onChange={(e) => {
                                    if (e.target.checked) {
                                      const allIds = visibleBusinesses.map(b => b.place_id)
                                      setSelectedPlaceIds(new Set(allIds))
                                      void enrichBusinesses(allIds)
                                    } else {
                                      setSelectedPlaceIds(new Set())
                                    }
                                  }}
                                  className="rounded border-slate-700 bg-slate-950 text-indigo-400 focus:ring-indigo-600 h-4 w-4 cursor-pointer mt-1"
                                />
                              </TableHead>
                              <TableHead className="font-bold text-slate-400 text-xs">Name</TableHead>
                              <TableHead className="font-bold text-slate-400 text-xs">Category</TableHead>
                              <TableHead className="font-bold text-slate-400 text-xs">Contact Info</TableHead>
                              <TableHead className="font-bold text-slate-400 text-xs">Lead Score</TableHead>
                              <TableHead className="font-bold text-slate-400 text-xs">Call Status</TableHead>
                              <TableHead className="font-bold text-slate-400 text-xs text-right">Actions</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {visibleBusinesses.map(business => {
                              const placeId = business.place_id
                              const isGenerating = Boolean(generatingState[placeId])
                              const site = generatedSites[placeId]
                              const isGenerated = Boolean(site)
                              const isActive = activeProspect?.place_id === placeId
                              const isKeeping = Boolean(keepingState[placeId])
                              const keepLabel = isKeeping
                                ? 'Keeping...'
                                : site?.keep_status === 'kept'
                                  ? 'Kept'
                                  : (site?.kept_versions?.length || 0) > 0
                                    ? 'Keep New Draft'
                                    : 'Keep Site'

                              return (
                                <TableRow
                                  key={placeId}
                                  className={`hover:bg-slate-900/60 border-slate-800 ${
                                    selectedPlaceIds.has(placeId) ? 'bg-slate-900/40' : ''
                                  } ${isActive ? 'bg-indigo-950/20 border-indigo-900 hover:bg-indigo-950/30' : ''}`}
                                >
                                  <TableCell className="py-3 px-4 align-middle" onClick={(e) => e.stopPropagation()}>
                                    <input
                                      type="checkbox"
                                      aria-label={`Select ${business.name}`}
                                      checked={selectedPlaceIds.has(placeId)}
                                      onChange={() => handleCheckboxToggle(placeId)}
                                      className="rounded border-slate-700 bg-slate-950 text-indigo-400 focus:ring-indigo-600 h-4 w-4 cursor-pointer"
                                    />
                                  </TableCell>
                                  <TableCell className="align-middle py-3">
                                    <button
                                      type="button"
                                      onClick={() => setActiveProspectId(placeId)}
                                      aria-label={`Activate ${business.name}`}
                                      aria-pressed={isActive}
                                      className={`font-bold text-left focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:outline-none rounded block transition-colors ${
                                        isActive ? 'text-indigo-400' : 'text-white hover:text-indigo-400'
                                      }`}
                                    >
                                      {business.name}
                                    </button>
                                    <span className="text-[10px] text-slate-500 capitalize block mt-0.5">{business.primary_type || business.category}</span>
                                  </TableCell>
                                  <TableCell className="align-middle py-3">
                                    <Badge variant="outline" className="capitalize text-[9px] bg-slate-950 border-slate-800 text-slate-400">
                                      {business.category}
                                    </Badge>
                                  </TableCell>
                                  <TableCell className="align-middle py-3 text-xs space-y-0.5 text-slate-400 max-w-xs">
                                    <div className="line-clamp-1">{business.address || <span className="text-slate-600 italic">No address</span>}</div>
                                    <div className="text-[10px] text-slate-500">{business.phone || <span className="text-slate-600 italic">No phone</span>}</div>
                                  </TableCell>
                                  <TableCell className="align-middle py-3">
                                    {business.lead_score !== undefined ? (
                                      <Badge className="text-[10px] py-0.5 px-2 bg-indigo-950 text-indigo-300 border-indigo-900 font-bold">
                                        {business.lead_score}
                                      </Badge>
                                    ) : (
                                      <span className="text-slate-500 text-xs">-</span>
                                    )}
                                  </TableCell>
                                  <TableCell className="align-middle py-3" onClick={(e) => e.stopPropagation()}>
                                    <select
                                      aria-label={`Call status for ${business.name}`}
                                      value={business.call_tracking?.status || 'not_called'}
                                      onChange={(e) => handleUpdateCallTracking(placeId, { status: e.target.value as NonNullable<ProspectPlace['call_tracking']>['status'] })}
                                      className="text-xs bg-slate-950 border border-slate-800 rounded px-1.5 py-0.5 focus:outline-none focus:ring-1 focus:ring-indigo-500 text-slate-300"
                                    >
                                      <option value="not_called">Not Called</option>
                                      <option value="queued">Queued</option>
                                      <option value="called">Called</option>
                                      <option value="follow_up">Follow Up</option>
                                      <option value="interested">Interested</option>
                                      <option value="not_interested">Not Interested</option>
                                      <option value="do_not_call">Do Not Call</option>
                                    </select>
                                  </TableCell>
                                  <TableCell className="align-middle py-3 text-right" onClick={(e) => e.stopPropagation()}>
                                    {isGenerated ? (
                                      <div className="flex items-center justify-end gap-1.5">
                                        <Button
                                          asChild
                                          size="sm"
                                          className="h-7 text-[10px] bg-slate-950 border-slate-800 text-white hover:bg-slate-900"
                                        >
                                          <a href={`/sites/${site.slug}/index.html`} target="_blank" rel="noopener noreferrer">
                                            Preview
                                          </a>
                                        </Button>
                                        <Button
                                          variant="outline"
                                          size="sm"
                                          onClick={() => handleViewSiteData(business, site.slug)}
                                          className="h-7 text-[10px] border-slate-800 bg-transparent text-slate-300 hover:bg-slate-900"
                                        >
                                          JSON
                                        </Button>
                                        <Button
                                          variant="outline"
                                          size="sm"
                                          onClick={() => handleKeepSite(business, site)}
                                          disabled={isKeeping || site.keep_status === 'kept'}
                                          className="h-7 text-[10px] border-slate-800 bg-transparent text-slate-300 hover:bg-slate-900 flex items-center gap-1"
                                        >
                                          {isKeeping && <Loader2 className="h-3 w-3 animate-spin text-indigo-400" />}
                                          {keepLabel}
                                        </Button>
                                      </div>
                                    ) : (
                                      <Button
                                        onClick={() => handleGenerateSite(business)}
                                        disabled={isGenerating || !searchId || business.call_tracking?.status === 'do_not_call'}
                                        title={business.call_tracking?.status === 'do_not_call' ? 'Disabled: Do Not Call (DNC) status' : undefined}
                                        size="sm"
                                        className="h-7 text-[10px] bg-indigo-600 text-white hover:bg-indigo-700"
                                      >
                                        Draft Site
                                      </Button>
                                    )}
                                  </TableCell>
                                </TableRow>
                              )
                            })}
                          </TableBody>
                        </Table>
                      </Card>
                    )}
                  </div>

                  {/* Local and Google Pagination Controls */}
                  <div className="flex flex-col items-center gap-4 mt-6">
                    {/* Visible Count Selector */}
                    <div className="flex items-center gap-2 text-xs text-slate-400">
                      <label htmlFor="visible-count-select">Show:</label>
                      <select
                        id="visible-count-select"
                        value={visibleCount}
                        onChange={(e) => setVisibleCount(Number(e.target.value))}
                        className="bg-slate-950 border border-slate-800 rounded-lg px-2 py-1 text-slate-200 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                      >
                        {VISIBLE_COUNT_OPTIONS.map(opt => (
                          <option key={opt} value={opt}>{opt} items</option>
                        ))}
                      </select>
                      <span className="text-slate-500">
                        (showing {Math.min(visibleCount, sortedBusinesses.length)} of {sortedBusinesses.length} local leads)
                      </span>
                    </div>

                    <div className="flex flex-wrap gap-3 justify-center">
                      {/* Show More Local Results button */}
                      {visibleCount < sortedBusinesses.length && (
                        <Button
                          onClick={() => setVisibleCount(prev => Math.min(prev + 20, sortedBusinesses.length))}
                          variant="outline"
                          className="text-xs border-slate-800 hover:bg-slate-800 text-slate-300"
                        >
                          Show More Local Results
                        </Button>
                      )}

                      {/* Load More from Google button */}
                      {!(visibleCount < sortedBusinesses.length) && queryPlan && queryPlan.canLoadMore && (
                        <Button
                          onClick={handleLoadMore}
                          disabled={loadingMore}
                          variant="outline"
                          className="text-xs border-slate-800 hover:bg-slate-800 text-slate-300"
                        >
                          {loadingMore ? (
                            <>
                              <Loader2 className="h-4 w-4 animate-spin mr-2" />
                              Querying more...
                            </>
                          ) : (
                            'Load More from Google'
                          )}
                        </Button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Right Column: Map-Style Panel & Generated Site Preview Panel */}
                <div className="space-y-6">
                  {/* Map Panel */}
                  <Card className="bg-slate-900 border-slate-800 p-4 shadow-sm space-y-4">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Neighborhood Maps ({displayArea})</span>
                      <Map className="h-4 w-4 text-slate-500" />
                    </div>

                    {/* The Interactive SVG Map */}
                    <div className="relative w-full h-[260px] bg-slate-950 border border-slate-800 rounded-xl overflow-hidden shadow-inner flex items-center justify-center">
                      {/* Mock Neighborhood Streets Pattern */}
                      <svg className="absolute inset-0 w-full h-full text-slate-800 opacity-40" xmlns="http://www.w3.org/2000/svg">
                        <defs>
                          <pattern id="street-grid" width="40" height="40" patternUnits="userSpaceOnUse">
                            <path d="M 40 0 L 0 0 0 40" fill="none" stroke="currentColor" strokeWidth="0.8" />
                          </pattern>
                        </defs>
                        <rect width="100%" height="100%" fill="url(#street-grid)" />
                        {/* Curved River represent Colorado River */}
                        <path d="M 0 150 Q 120 180 250 120 T 400 160" fill="none" stroke="#2563eb" strokeWidth="4" className="opacity-30" />
                      </svg>

                      {/* Neighborhood Text Labels */}
                      <span className="absolute top-[20px] left-[30px] text-[9px] font-bold text-slate-600 uppercase tracking-wider pointer-events-none select-none">{displayArea} West</span>
                      <span className="absolute top-[80px] left-[130px] text-[9px] font-bold text-slate-600 uppercase tracking-wider pointer-events-none select-none">{displayArea} Center</span>
                      <span className="absolute top-[160px] left-[170px] text-[9px] font-bold text-slate-600 uppercase tracking-wider pointer-events-none select-none">{displayArea} East</span>
                      <span className="absolute bottom-[40px] left-[90px] text-[9px] font-bold text-slate-600 uppercase tracking-wider pointer-events-none select-none">{displayArea} South</span>
                      <span className="absolute top-[30px] right-[40px] text-[9px] font-bold text-slate-600 uppercase tracking-wider pointer-events-none select-none">{displayArea} North</span>

                      {/* Markers */}
                      {markerPositions.map((pos, idx) => {
                        const biz = pos.business
                        const placeId = biz.place_id
                        const isActive = activeProspect?.place_id === placeId
                        
                        // Pick color based on business state
                        let markerColor = 'bg-rose-500' // needs website / default
                        if (biz.has_website) {
                          markerColor = 'bg-emerald-500'
                        }
                        if (biz.call_tracking?.status === 'queued') {
                          markerColor = 'bg-indigo-500'
                        } else if (biz.call_tracking?.status === 'do_not_call') {
                          markerColor = 'bg-red-700'
                        } else if (biz.call_tracking?.status === 'follow_up') {
                          markerColor = 'bg-amber-500'
                        }

                        const pinTitle = pos.isApproximate ? `${biz.name} (Approximate location)` : biz.name

                        return (
                          <button
                            key={placeId || idx}
                            type="button"
                            onClick={() => setActiveProspectId(placeId)}
                            style={{ left: `${pos.x}%`, top: `${pos.y}%` }}
                            className={`absolute transform -translate-x-1/2 -translate-y-1/2 group transition-all z-10`}
                            title={pinTitle}
                          >
                            {isActive && (
                              <span className="absolute inset-0 rounded-full bg-indigo-500 animate-ping opacity-60 scale-150" />
                            )}
                            <span className={`block h-3.5 w-3.5 rounded-full border-2 border-slate-900 shadow-md ${markerColor} transition-transform ${
                              isActive ? 'scale-125 ring-2 ring-indigo-400 font-bold shadow-md shadow-indigo-600/20' : 'hover:scale-110'
                            }`} />
                            
                            {/* Muted Tooltip on Hover */}
                            <div className="absolute left-1/2 bottom-full mb-1.5 transform -translate-x-1/2 hidden group-hover:block bg-slate-900 border border-slate-800 text-white text-[9px] py-1 px-2 rounded shadow-xl whitespace-nowrap z-30 font-semibold">
                              {biz.name} {pos.isApproximate ? '(Approximate location)' : ''} (Score: {biz.lead_score ?? 'N/A'})
                            </div>
                          </button>
                        )
                      })}

                      {businesses.length === 0 && (
                        <span className="text-[10px] text-slate-500 italic z-10">No active markers. Search to load pins.</span>
                      )}
                    </div>

                    {/* Map Legend */}
                    <div className="flex flex-wrap items-center justify-between gap-y-1.5 gap-x-2 pt-2 border-t border-slate-800 text-[9px] text-slate-400 font-semibold">
                      <div className="flex items-center gap-1">
                        <span className="h-2 w-2 rounded-full bg-emerald-500" />
                        <span>Has Website</span>
                      </div>
                      <div className="flex items-center gap-1">
                        <span className="h-2 w-2 rounded-full bg-rose-500" />
                        <span>Needs Website</span>
                      </div>
                      <div className="flex items-center gap-1">
                        <span className="h-2 w-2 rounded-full bg-indigo-500" />
                        <span>Queued Call</span>
                      </div>
                      <div className="flex items-center gap-1">
                        <span className="h-2 w-2 rounded-full bg-amber-500" />
                        <span>Follow Up</span>
                      </div>
                      <div className="flex items-center gap-1">
                        <span className="h-2 w-2 rounded-full bg-red-700" />
                        <span>DNC</span>
                      </div>
                    </div>
                  </Card>

                  {/* Generated Site Preview Panel */}
                  <Card className="bg-slate-900 border-slate-800 p-4 shadow-sm space-y-4">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Generated Site Preview</span>
                      <Globe className="h-4 w-4 text-slate-500" />
                    </div>

                    <div className="flex items-center gap-1.5 px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-lg text-[9px] text-slate-400 font-medium leading-relaxed">
                      <Info className="h-3 w-3 text-indigo-400 shrink-0" />
                      <span>Fast draft • real Google photos/details • verify before outreach</span>
                    </div>
                    {activeProspect ? (() => {
                      const site = generatedSites[activeProspect.place_id]
                      const rawData = siteDataCache[activeProspect.place_id]
                      const brandData = (rawData && typeof rawData === 'object' && 'brand' in rawData ? rawData.brand : rawData) as Record<string, unknown> | null | undefined
                      const isGenerating = Boolean(generatingState[activeProspect.place_id])
                      const isImproving = Boolean(improvingState[activeProspect.place_id])
                      const improvementPrompt = improvementPrompts[activeProspect.place_id] || ''
                      const improvementError = improvementErrors[activeProspect.place_id]
                      const isPublishing = Boolean(publishingState[activeProspect.place_id])
                      const publishError = publishErrors[activeProspect.place_id]
                      const publishedUrl = site?.publish_status === 'published'
                        ? (
                            publishedUrls[activeProspect.place_id]
                            || safePublishedUrl(site.latest_published_deployment)
                          )
                        : null
                      const isQueued = activeProspect.call_tracking?.status === 'queued'
                      const isKeeping = Boolean(keepingState[activeProspect.place_id])
                      const keepLabel = isKeeping
                        ? 'Keeping...'
                        : site?.keep_status === 'kept'
                          ? 'Kept'
                          : (site?.kept_versions?.length || 0) > 0
                            ? 'Keep New Draft'
                            : 'Keep Site'
                      const isKeepDisabled = isKeeping || isGenerating || isImproving || isPublishing || site?.keep_status === 'kept'
                      const keepError = keepErrors[activeProspect.place_id]
                      return (
                        <div className="space-y-4">
                          {/* Lead summary details */}
                          <div className="p-3 bg-slate-950 border border-slate-800 rounded-xl space-y-1">
                            <div className="flex items-center justify-between">
                              <h4 className="text-xs font-extrabold text-white truncate max-w-[150px]">{activeProspect.name}</h4>
                              <Badge className="text-[9px] py-0 px-1 bg-indigo-950 text-indigo-300 border-indigo-900 font-bold uppercase shrink-0">
                                Score: {activeProspect.lead_score ?? 'N/A'}
                              </Badge>
                            </div>
                            <p className="text-[10px] text-slate-500 line-clamp-1">{activeProspect.address}</p>
                          </div>

                          {/* Call Tracking Editing Panel */}
                          <div className="p-3 bg-slate-950 border border-slate-800 rounded-xl space-y-3" onClick={(e) => e.stopPropagation()}>
                            <div className="flex items-center justify-between">
                              <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Call Notes &amp; Status</span>
                              {cardErrors[activeProspect.place_id] && (
                                <span className="text-[9px] text-rose-300">Update Failed</span>
                              )}
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              <label htmlFor={`preview-call-status-${activeProspect.place_id}`} className="space-y-1 text-[9px] uppercase tracking-wide text-slate-500 block">
                                <span>Status</span>
                                <select
                                  id={`preview-call-status-${activeProspect.place_id}`}
                                  value={activeProspect.call_tracking?.status || 'not_called'}
                                  onChange={(e) => handleUpdateCallTracking(activeProspect.place_id, { status: e.target.value as NonNullable<ProspectPlace['call_tracking']>['status'] })}
                                  className="w-full text-xs bg-slate-900 border border-slate-800 rounded px-2 py-1 text-slate-300 focus:outline-none"
                                >
                                  <option value="not_called">Not Called</option>
                                  <option value="queued">Queued</option>
                                  <option value="called">Called</option>
                                  <option value="follow_up">Follow Up</option>
                                  <option value="interested">Interested</option>
                                  <option value="not_interested">Not Interested</option>
                                  <option value="do_not_call">Do Not Call</option>
                                </select>
                              </label>
                              <label htmlFor={`preview-call-priority-${activeProspect.place_id}`} className="space-y-1 text-[9px] uppercase tracking-wide text-slate-500 block">
                                <span>Priority</span>
                                <select
                                  id={`preview-call-priority-${activeProspect.place_id}`}
                                  value={activeProspect.call_tracking?.priority || ''}
                                  onChange={(e) => handleUpdateCallTracking(activeProspect.place_id, { priority: (e.target.value || null) as NonNullable<ProspectPlace['call_tracking']>['priority'] })}
                                  className="w-full text-xs bg-slate-900 border border-slate-800 rounded px-2 py-1 text-slate-300 focus:outline-none"
                                >
                                  <option value="">No priority</option>
                                  <option value="high">High</option>
                                  <option value="medium">Medium</option>
                                  <option value="low">Low</option>
                                </select>
                              </label>
                            </div>
                            <div className="grid grid-cols-1 gap-2">
                              <label htmlFor={`preview-call-assignee-${activeProspect.place_id}`} className="space-y-1 text-[9px] uppercase tracking-wide text-slate-500 block">
                                <span>Assigned To</span>
                                <input
                                  id={`preview-call-assignee-${activeProspect.place_id}`}
                                  key={`right-assignee-${activeProspect.place_id}`}
                                  defaultValue={activeProspect.call_tracking?.assignedTo || ''}
                                  onBlur={(e) => handleUpdateCallTracking(activeProspect.place_id, { assignedTo: e.target.value.trim() || null })}
                                  className="w-full text-xs bg-slate-900 border border-slate-800 rounded px-2 py-1 text-slate-300 focus:outline-none"
                                  placeholder="Owner"
                                />
                              </label>
                              <label htmlFor={`preview-call-notes-${activeProspect.place_id}`} className="space-y-1 text-[9px] uppercase tracking-wide text-slate-500 block">
                                <span>Call Notes</span>
                                <textarea
                                  id={`preview-call-notes-${activeProspect.place_id}`}
                                  key={`right-notes-${activeProspect.place_id}`}
                                  defaultValue={activeProspect.call_tracking?.notes || ''}
                                  onBlur={(e) => handleUpdateCallTracking(activeProspect.place_id, { notes: e.target.value.trim() || null })}
                                  className="w-full text-xs bg-slate-900 border border-slate-800 rounded px-2 py-1 text-slate-300 h-16 focus:outline-none resize-none"
                                  placeholder="Add notes here..."
                                />
                              </label>
                            </div>
                          </div>

                          {/* Action Buttons Panel */}
                          <div className="grid grid-cols-2 gap-2">
                            {/* Call Queue Toggle action */}
                            <Button
                              onClick={() => handleUpdateCallTracking(activeProspect.place_id, { status: isQueued ? 'not_called' : 'queued' })}
                              className={`h-8 text-[11px] font-bold flex items-center justify-center gap-1.5 border ${
                                isQueued
                                  ? 'bg-amber-600 hover:bg-amber-700 text-white border-amber-600'
                                  : 'bg-slate-950 hover:bg-slate-900 text-slate-200 border-slate-800'
                                }`}
                            >
                              <Phone className="h-3.5 w-3.5" />
                              <span>{isQueued ? 'Remove Call Queue' : 'Add to Call Queue'}</span>
                            </Button>

                            {/* Site Generation triggering button */}
                            <Button
                              onClick={() => handleGenerateSite(activeProspect)}
                              disabled={isGenerating || isImproving || isPublishing || isKeeping || !searchId || activeProspect.call_tracking?.status === 'do_not_call'}
                              title={activeProspect.call_tracking?.status === 'do_not_call' ? 'Disabled: Do Not Call (DNC) status' : undefined}
                              className="h-8 text-[11px] font-bold bg-indigo-600 text-white hover:bg-indigo-700 flex items-center justify-center gap-1.5"
                            >
                              {isGenerating ? (
                                <>
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Drafting...
                                </>
                              ) : (
                                <>
                                  <Sparkles className="h-3.5 w-3.5" /> Generate Site
                                </>
                              )}
                            </Button>
                          </div>

                          {/* Draft Review Panel */}
                          {site && (
                            <div className="p-3 bg-slate-950 border border-slate-800 rounded-xl space-y-3" onClick={(e) => e.stopPropagation()}>
                              <div className="flex items-center justify-between">
                                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Draft Review Status</span>
                                <Badge className={`text-[9px] font-bold py-0.5 px-1.5 uppercase ${
                                  (draftReviews[activeProspect.place_id] || 'Needs Review') === 'Approved'
                                    ? 'bg-emerald-950 text-emerald-300 border border-emerald-900'
                                    : (draftReviews[activeProspect.place_id] || 'Needs Review') === 'Rejected'
                                    ? 'bg-rose-950 text-rose-300 border border-rose-900'
                                    : 'bg-amber-950 text-amber-300 border border-amber-900'
                                }`}>
                                  {draftReviews[activeProspect.place_id] || 'Needs Review'}
                                </Badge>
                              </div>
                              <div className="flex gap-2">
                                <Button
                                  size="sm"
                                  onClick={() => setDraftReviews(prev => ({ ...prev, [activeProspect.place_id]: 'Approved' }))}
                                  className={`h-7 text-[10px] flex-1 font-semibold ${(draftReviews[activeProspect.place_id] || 'Needs Review') === 'Approved' ? 'bg-emerald-600 text-white hover:bg-emerald-700' : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'}`}
                                >
                                  Approved
                                </Button>
                                <Button
                                  size="sm"
                                  onClick={() => setDraftReviews(prev => ({ ...prev, [activeProspect.place_id]: 'Rejected' }))}
                                  className={`h-7 text-[10px] flex-1 font-semibold ${(draftReviews[activeProspect.place_id] || 'Needs Review') === 'Rejected' ? 'bg-rose-600 text-white hover:bg-rose-700' : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'}`}
                                >
                                  Rejected
                                </Button>
                                <Button
                                  size="sm"
                                  onClick={() => setDraftReviews(prev => ({ ...prev, [activeProspect.place_id]: 'Needs Review' }))}
                                  className={`h-7 text-[10px] flex-1 font-semibold ${(draftReviews[activeProspect.place_id] || 'Needs Review') === 'Needs Review' ? 'bg-amber-600 text-white hover:bg-amber-700' : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'}`}
                                >
                                  Needs Review
                                </Button>
                              </div>
                            </div>
                          )}

                          {/* Operator-directed revision panel */}
                          {site && (
                            <div className="p-3 bg-slate-950 border border-slate-800 rounded-xl space-y-3" onClick={(e) => e.stopPropagation()}>
                              <div className="space-y-1.5">
                                <Label
                                  htmlFor={`improvement-request-${activeProspect.place_id}`}
                                  className="text-[10px] font-bold text-slate-300"
                                >
                                  Specific improvement request
                                </Label>
                                <textarea
                                  id={`improvement-request-${activeProspect.place_id}`}
                                  value={improvementPrompt}
                                  onChange={(event) => setImprovementPrompts(prev => ({
                                    ...prev,
                                    [activeProspect.place_id]: event.target.value
                                  }))}
                                  maxLength={4000}
                                  disabled={isGenerating || isImproving || isPublishing || isKeeping}
                                  aria-describedby={`improvement-help-${activeProspect.place_id}`}
                                  className="w-full min-h-20 resize-y rounded-md border border-slate-800 bg-slate-900 px-3 py-2 text-xs text-slate-200 placeholder:text-slate-500 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-indigo-400 disabled:cursor-not-allowed disabled:opacity-50"
                                  placeholder="Example: Make the services section more prominent and use a calmer tone."
                                />
                                <div id={`improvement-help-${activeProspect.place_id}`} className="flex justify-between gap-3 text-[9px] text-slate-500">
                                  <span>Describe one or more changes. Unrelated strengths will be preserved.</span>
                                  <span className="shrink-0">{improvementPrompt.length}/4000</span>
                                </div>
                              </div>
                              <Button
                                onClick={() => handleImproveSite(activeProspect, site)}
                                disabled={isGenerating || isImproving || isPublishing || isKeeping || !searchId || !improvementPrompt.trim() || activeProspect.call_tracking?.status === 'do_not_call'}
                                className="w-full h-8 text-[11px] font-bold bg-indigo-600 text-white hover:bg-indigo-700"
                              >
                                {isImproving ? 'Improving...' : 'Improve Site'}
                              </Button>
                              {improvementError && (
                                <div role="alert" className="text-[10px] text-rose-400 bg-rose-950/20 border border-rose-900/30 rounded p-2 break-words">
                                  {improvementError}
                                </div>
                              )}
                            </div>
                          )}

                          {/* Public demo publishing panel */}
                          {site && (
                            <div className="p-3 bg-slate-950 border border-slate-800 rounded-xl space-y-3" onClick={(e) => e.stopPropagation()}>
                              <div className="space-y-1">
                                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Public Demo Publishing</span>
                                <p className="text-[9px] leading-relaxed text-slate-500">
                                  Publish this draft as a shareable Cloudflare Pages demo. This does not keep the draft in R2.
                                </p>
                              </div>
                              <Button
                                onClick={() => handlePublishSite(activeProspect, site)}
                                disabled={isGenerating || isImproving || isPublishing || isKeeping}
                                className="w-full h-8 text-[11px] font-bold border border-indigo-800 bg-slate-900 text-indigo-300 hover:bg-slate-800 hover:text-indigo-200"
                              >
                                {isPublishing ? 'Publishing...' : 'Publish Demo'}
                              </Button>
                              {publishError && (
                                <div role="alert" className="text-[10px] text-rose-400 bg-rose-950/20 border border-rose-900/30 rounded p-2 break-words">
                                  {publishError}
                                </div>
                              )}
                              {publishedUrl && (
                                <div className="text-[10px] space-y-1 text-slate-400 border-t border-slate-800/60 pt-2.5">
                                  <span className="text-slate-500 block">Published demo URL</span>
                                  <a
                                    href={publishedUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-indigo-400 hover:text-indigo-300 break-all underline"
                                  >
                                    {publishedUrl}
                                  </a>
                                </div>
                              )}
                            </div>
                          )}

                          {/* Keep Site Panel */}
                          {site && (
                            <div className="p-3 bg-slate-950 border border-slate-800 rounded-xl space-y-3" onClick={(e) => e.stopPropagation()}>
                              <div className="flex items-center justify-between">
                                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">Cloudflare R2 Persistence</span>
                                {site.keep_status === 'kept' && (
                                  <Badge className="bg-emerald-950 text-emerald-300 border-emerald-900 text-[9px] font-bold py-0.5 px-1.5 uppercase shrink-0">
                                    Kept
                                  </Badge>
                                )}
                              </div>
                              <p className="text-[9px] leading-relaxed text-slate-500">
                                Keep stores this draft privately in R2. It does not publish a shareable demo.
                              </p>

                              <Button
                                onClick={() => handleKeepSite(activeProspect, site)}
                                disabled={isKeepDisabled}
                                className="w-full h-8 text-[11px] font-bold bg-emerald-600 hover:bg-emerald-700 text-white flex items-center justify-center gap-1.5"
                              >
                                {isKeeping ? (
                                  <>
                                    <Loader2 className="h-3.5 w-3.5 animate-spin text-white" /> Keeping...
                                  </>
                                ) : (
                                  <>
                                    <Download className="h-3.5 w-3.5" /> {keepLabel}
                                  </>
                                )}
                              </Button>

                              {keepError && (
                                <div className="text-[10px] text-rose-400 bg-rose-950/20 border border-rose-900/30 rounded p-2 font-mono break-words">
                                  {keepError}
                                </div>
                              )}

                              {site.latest_kept_version && (
                                <div className="text-[10px] space-y-1.5 text-slate-400 border-t border-slate-800/60 pt-2.5">
                                  <div className="flex justify-between gap-1.5">
                                    <span className="text-slate-500">R2 key:</span>
                                    <span className="font-mono text-slate-300 break-all select-all">{site.latest_kept_version.storage.key}</span>
                                  </div>
                                  <div className="flex justify-between gap-1.5">
                                    <span className="text-slate-500">Kept:</span>
                                    <span className="text-slate-300">{new Date(site.latest_kept_version.kept_at).toLocaleString()}</span>
                                  </div>
                                  <div className="flex justify-between gap-1.5">
                                    <span className="text-slate-500">Pages scaffold:</span>
                                    <span className="text-slate-300">{site.latest_kept_version.hosting.status}</span>
                                  </div>
                                  {site.latest_kept_version.hosting.planned_url && (
                                    <div className="flex flex-col gap-0.5 border-t border-slate-800/60 pt-1.5 mt-1.5">
                                      <span className="text-slate-500">Planned customer URL:</span>
                                      <a 
                                        href={site.latest_kept_version.hosting.planned_url} 
                                        target="_blank" 
                                        rel="noopener noreferrer"
                                        className="text-indigo-400 hover:text-indigo-300 break-all underline"
                                      >
                                        {site.latest_kept_version.hosting.planned_url}
                                      </a>
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          )}

                          {/* Interactive Website Preview IFrame Frame Mockup */}
                          <div className="border border-slate-800 rounded-xl bg-slate-950 overflow-hidden shadow-md">
                            {/* Mock Browser Header */}
                            <div className="bg-slate-900 border-b border-slate-800 px-3 py-2 flex items-center justify-between gap-1.5 text-[9px] text-slate-500">
                              <div className="flex gap-1 shrink-0">
                                <span className="h-2 w-2 rounded-full bg-slate-800" />
                                <span className="h-2 w-2 rounded-full bg-slate-800" />
                                <span className="h-2 w-2 rounded-full bg-slate-800" />
                              </div>
                              <div className="bg-slate-950 border border-slate-800 rounded py-0.5 px-2 text-center text-slate-400 font-mono truncate max-w-[130px] mx-auto text-[8px]">
                                {site ? (
                                  <a
                                    href={`/sites/${site.slug}/index.html`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="hover:underline hover:text-indigo-400"
                                  >
                                    {`.../sites/${site.slug}`}
                                  </a>
                                ) : (
                                  `.../empty-preview`
                                )}
                              </div>
                              <div className="flex gap-1 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => setPreviewModeTab('iframe')}
                                  className={`px-1 py-0.5 rounded text-[8px] font-bold ${
                                    previewModeTab === 'iframe' ? 'bg-indigo-600 text-white' : 'bg-slate-950 text-slate-400 hover:bg-slate-800'
                                  }`}
                                >
                                  Iframe
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setPreviewModeTab('summary')}
                                  className={`px-1 py-0.5 rounded text-[8px] font-bold ${
                                    previewModeTab === 'summary' ? 'bg-indigo-600 text-white' : 'bg-slate-950 text-slate-400 hover:bg-slate-800'
                                  }`}
                                >
                                  Summary
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setPreviewModeTab('json')}
                                  className={`px-1 py-0.5 rounded text-[8px] font-bold ${
                                    previewModeTab === 'json' ? 'bg-indigo-600 text-white' : 'bg-slate-950 text-slate-400 hover:bg-slate-800'
                                  }`}
                                >
                                  JSON
                                </button>
                              </div>
                            </div>

                            {/* Browser Contents View */}
                            {site ? (
                              previewModeTab === 'iframe' ? (
                                <div className="relative w-full h-[220px] bg-white">
                                  {siteDataLoadingStates[activeProspect.place_id] ? (
                                    <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950 text-slate-400 gap-2">
                                      <Loader2 className="h-6 w-6 animate-spin text-indigo-400" />
                                      <span className="text-[9px] font-medium">Loading live preview...</span>
                                    </div>
                                  ) : siteDataErrorStates[activeProspect.place_id] ? (
                                    <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950 text-rose-400 p-4 text-center gap-1.5">
                                      <AlertTriangle className="h-6 w-6 text-rose-500" />
                                      <span className="text-[9px] font-bold">Failed to load preview</span>
                                      <p className="text-[8px] text-slate-500">{siteDataErrorStates[activeProspect.place_id]}</p>
                                    </div>
                                  ) : (
                                    <iframe
                                      src={`/sites/${site.slug}/index.html`}
                                      className="w-full h-full border-0"
                                      title={`${activeProspect.name} Preview`}
                                    />
                                  )}
                                </div>
                              ) : previewModeTab === 'summary' ? (
                                <div className="p-4 min-h-[170px] flex flex-col justify-between bg-white text-slate-900 text-left font-sans">
                                  {brandData ? (
                                    <div className="space-y-3">
                                      {/* Site header preview */}
                                      <div className="flex justify-between items-center border-b border-slate-100 pb-1.5">
                                        <span className="text-[10px] font-extrabold text-slate-800 tracking-tight flex items-center gap-1">
                                          👑 {activeProspect.name}
                                        </span>
                                        <span className="text-[8px] text-slate-400 uppercase tracking-widest font-semibold">Menu</span>
                                      </div>

                                      {/* Site Hero Preview */}
                                      <div className="space-y-1 pt-1">
                                        {Boolean(brandData.hero) && typeof brandData.hero === 'object' && Boolean((brandData.hero as Record<string, unknown>).eyebrow) && (
                                          <span className="text-[7px] text-indigo-400 font-bold uppercase tracking-widest block">
                                            {String((brandData.hero as Record<string, unknown>).eyebrow)}
                                          </span>
                                        )}
                                        <h5 className="text-[11px] font-extrabold text-slate-900 leading-tight">
                                          {brandData.hero && typeof brandData.hero === 'object' && (brandData.hero as Record<string, unknown>).headline
                                            ? String((brandData.hero as Record<string, unknown>).headline)
                                            : 'Polished to perfection, every visit.'}
                                        </h5>
                                        <p className="text-[8px] text-slate-500 leading-normal line-clamp-2">
                                          {brandData.hero && typeof brandData.hero === 'object' && (brandData.hero as Record<string, unknown>).subheadline
                                            ? String((brandData.hero as Record<string, unknown>).subheadline)
                                            : 'Clean, boutique spa salon environment.'}
                                        </p>
                                      </div>

                                      {/* Color Palette Display */}
                                      {Boolean(brandData.palette) && typeof brandData.palette === 'object' && (
                                        <div className="border-t border-slate-100 pt-2 space-y-1">
                                          <span className="text-[8px] font-bold text-slate-400 uppercase tracking-wider block">Palette Colors</span>
                                          <div className="flex gap-2">
                                            {Object.entries(brandData.palette as Record<string, string>).map(([name, hex]) => (
                                              <div key={name} className="flex items-center gap-1 text-[7px] font-mono text-slate-500">
                                                <span className="h-2 w-2 rounded-full border border-slate-200" style={{ backgroundColor: hex }} />
                                                <span className="capitalize">{name}</span>
                                              </div>
                                            ))}
                                          </div>
                                        </div>
                                      )}

                                      {/* CTA Action button */}
                                      <div className="pt-1.5 flex justify-between items-center">
                                        <Button size="sm" className="h-5 text-[8px] bg-slate-900 hover:bg-slate-800 text-white font-medium rounded px-2 pointer-events-none">
                                          {brandData.hero && typeof brandData.hero === 'object' && (brandData.hero as Record<string, unknown>).primaryCta
                                            ? String((brandData.hero as Record<string, unknown>).primaryCta)
                                            : 'Book Now'}
                                        </Button>
                                        {Boolean(brandData.voice) && (
                                          <span className="text-[7px] text-slate-400 italic">Tone: {String(brandData.voice)}</span>
                                        )}
                                      </div>
                                    </div>
                                  ) : (
                                    <div className="text-slate-500 text-center py-6 text-xs">No brand data found.</div>
                                  )}
                                </div>
                              ) : (
                                <div className="w-full h-[220px] overflow-auto bg-slate-950 p-3 rounded-b-xl border-t border-slate-800 text-[9px] font-mono text-slate-300 text-left">
                                  <pre className="whitespace-pre-wrap">{JSON.stringify(rawData || brandData || {}, null, 2)}</pre>
                                </div>
                              )
                            ) : (
                              <div className="p-4 min-h-[170px] flex flex-col items-center justify-center py-6 text-center text-slate-400 space-y-2 bg-white">
                                <Globe className="h-6 w-6 text-slate-300" />
                                <p className="text-[9px] leading-relaxed max-w-[170px] font-medium text-slate-550">
                                  No custom website drafted yet. Click <strong>Generate Site</strong> to draft brand plans and website layouts automatically.
                                </p>
                              </div>
                            )}
                          </div>
                        </div>
                      )
                    })() : (
                      <div className="text-slate-500 italic text-xs py-8 text-center bg-slate-950 border border-slate-800 rounded-xl">
                        No active business selected. Click a prospect row to activate preview.
                      </div>
                    )}
                  </Card>
                </div>
              </div>
                </>
              )}
            </>
          )}

          {activeTab === 'find_leads' && (
            <div className="max-w-2xl mx-auto">
              <Card className="bg-slate-900 border-slate-800 shadow-sm">
                <CardHeader className="pb-4 border-b border-slate-800">
                  <CardTitle className="text-lg font-bold flex items-center gap-2 text-white">
                    <Search className="h-5 w-5 text-indigo-500" /> Find Businesses / Prospects
                  </CardTitle>
                  <CardDescription className="text-xs text-slate-400">Specify search area, target category presets, and scan limits</CardDescription>
                </CardHeader>
                <CardContent className="p-6">
                  {/* Search Form */}
                  <form id="search-form" onSubmit={handleSearchSubmit} className="space-y-6 text-slate-300">
                    <div className="space-y-1.5">
                      <Label htmlFor="area-input" className="text-slate-400 text-xs font-semibold">Area / Target Location</Label>
                      <Input
                        id="area-input"
                        name="area"
                        type="text"
                        required
                        placeholder="e.g. Chicago, IL"
                        value={area}
                        onChange={(e) => setArea(e.target.value)}
                        className="bg-slate-950 border-slate-800 text-slate-100 placeholder-slate-655 text-xs h-9 focus:border-indigo-500"
                      />
                    </div>

                    {/* Location Scope & Radius */}
                    <div className="grid grid-cols-2 gap-4">
                      <div className="space-y-1.5">
                        <Label htmlFor="scope-select" className="text-slate-400 text-xs font-semibold">Search Detail Level</Label>
                        <select
                          id="scope-select"
                          value={searchScope}
                          onChange={(e) => setSearchScope(e.target.value)}
                          className="w-full text-xs bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-slate-300 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                        >
                          <option value="cheap">Fast / cheaper</option>
                          <option value="rich">Rich details</option>
                        </select>
                      </div>

                      <div className="space-y-1.5">
                        <Label htmlFor="radius-select" className="text-slate-400 text-xs font-semibold">Radius Bias</Label>
                        <select
                          id="radius-select"
                          value={radiusMiles}
                          onChange={(e) => setRadiusMiles(Number(e.target.value))}
                          className="w-full text-xs bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-slate-300 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                        >
                          <option value="1">1 mile</option>
                          <option value="3">3 miles</option>
                          <option value="5">5 miles</option>
                          <option value="10">10 miles</option>
                        </select>
                      </div>
                    </div>

                    {/* Preset and Custom Categories checkboxes */}
                    <div className="space-y-3 pt-2">
                      <Label className="text-slate-400 text-xs font-semibold">Lead Categories &amp; Presets</Label>
                      <div className="grid grid-cols-2 gap-3 bg-slate-950 p-4 border border-slate-800 rounded-xl">
                        <label className="flex items-center gap-2 text-xs font-medium text-slate-300 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={presetNailSalons}
                            onChange={() => setPresetNailSalons(!presetNailSalons)}
                            className="rounded border-slate-700 bg-slate-950 text-indigo-600 focus:ring-indigo-600 h-4 w-4"
                          />
                          <span>Nail Salons</span>
                        </label>
                        <label className="flex items-center gap-2 text-xs font-medium text-slate-300 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={presetBarbers}
                            onChange={() => setPresetBarbers(!presetBarbers)}
                            className="rounded border-slate-700 bg-slate-950 text-indigo-600 focus:ring-indigo-600 h-4 w-4"
                          />
                          <span>Barbers</span>
                        </label>
                        <label className="flex items-center gap-2 text-xs font-medium text-slate-300 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={presetBeautyServices}
                            onChange={() => setPresetBeautyServices(!presetBeautyServices)}
                            className="rounded border-slate-700 bg-slate-950 text-indigo-600 focus:ring-indigo-600 h-4 w-4"
                          />
                          <span>Beauty Services</span>
                        </label>
                        <label className="flex items-center gap-2 text-xs font-semibold text-slate-200 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={presetCustom}
                            onChange={() => setPresetCustom(!presetCustom)}
                            className="rounded border-slate-700 bg-slate-950 text-indigo-600 focus:ring-indigo-600 h-4 w-4"
                          />
                          <span>Custom Categories</span>
                        </label>
                      </div>
                    </div>

                    {/* Custom Categories input */}
                    {presetCustom && (
                      <div className="space-y-1.5 pt-1 animate-fadeIn">
                        <Label htmlFor="custom-categories-input" className="text-slate-400 text-xs font-semibold">Custom Queries (comma-separated)</Label>
                        <Input
                          id="custom-categories-input"
                          type="text"
                          placeholder="e.g. spa, massage, hair removal"
                          value={customCategories}
                          onChange={(e) => setCustomCategories(e.target.value)}
                          className="bg-slate-950 border-slate-800 text-slate-100 placeholder-slate-655 text-xs h-9 focus:border-indigo-500"
                        />
                      </div>
                    )}

                    {/* Queries List visualization */}
                    <div className="space-y-2 p-3.5 bg-slate-950 border border-slate-800 rounded-xl">
                      <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">Queries to Search:</span>
                      <div className="flex flex-wrap gap-1.5 mt-1 max-h-[80px] overflow-y-auto">
                        {getQueries().length > 0 ? (
                          getQueries().map((q, idx) => (
                            <Badge key={idx} variant="outline" className="text-[9px] py-0.5 px-2 bg-slate-900 text-slate-300 border-slate-800 capitalize font-medium">
                              {q}
                            </Badge>
                          ))
                        ) : (
                          <span className="text-[10px] text-slate-500 italic">No queries selected</span>
                        )}
                      </div>
                    </div>

                    {/* Advanced Limit Selector */}
                    <div className="space-y-1.5">
                      <Label htmlFor="limit-select" className="text-slate-400 text-xs font-semibold">Lead Limit per Query</Label>
                      <select
                        id="limit-select"
                        value={limit}
                        onChange={(e) => setLimit(Number(e.target.value))}
                        className="w-full text-xs bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-slate-300 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                      >
                        <option value="20">20 leads (Recommended)</option>
                        <option value="40">40 leads</option>
                        <option value="60">60 leads</option>
                      </select>
                    </div>

                    <Button
                      type="submit"
                      disabled={loadingSearch}
                      className="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-semibold py-2.5 flex items-center justify-center gap-2 shadow"
                    >
                      {loadingSearch ? (
                        <>
                          <Loader2 className="h-4 w-4 animate-spin" /> Querying Google Places...
                        </>
                      ) : (
                        'Scan Local Area'
                      )}
                    </Button>
                  </form>
                </CardContent>
              </Card>
            </div>
          )}

          {activeTab === 'saved_searches' && (
            <div className="max-w-2xl mx-auto space-y-4">
              <Card className="bg-slate-900 border-slate-800 shadow-sm">
                <CardHeader className="pb-4 border-b border-slate-800">
                  <CardTitle className="text-lg font-bold flex items-center gap-2 text-white">
                    <History className="h-5 w-5 text-indigo-500" /> Saved Searches &amp; History
                  </CardTitle>
                  <CardDescription className="text-xs text-slate-400">Resume a previously saved search session or inspect historical prospects</CardDescription>
                </CardHeader>
                <CardContent className="p-6">
                  {loadingSearches ? (
                    <div className="flex flex-col items-center justify-center py-10 gap-3 text-slate-500">
                      <Loader2 className="h-8 w-8 animate-spin text-slate-600" />
                      <span className="text-xs">Loading search logs...</span>
                    </div>
                  ) : savedSearches.length === 0 ? (
                    <div className="text-xs text-slate-500 italic text-center py-10 bg-slate-950 border border-slate-800 rounded-xl">
                      No saved searches found.
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4 max-h-[450px] overflow-y-auto pr-1">
                      {savedSearches.map((s) => (
                        <button
                          key={s.searchId}
                          type="button"
                          onClick={() => {
                            setActiveTab('dashboard')
                            handleLoadSearch(s.searchId)
                          }}
                          disabled={loadingSearch}
                          className={`text-left p-4 rounded-xl border text-xs transition-all hover:bg-slate-800 flex flex-col gap-2 ${
                            searchId === s.searchId ? 'border-indigo-600 bg-slate-800/60 shadow-md' : 'border-slate-800 bg-slate-950'
                          }`}
                        >
                          <div className="font-bold text-white truncate flex justify-between items-center w-full">
                            <span className="truncate flex-1 mr-2">{s.area || 'Unknown Area'}</span>
                            {s.createdAt && (
                              <span className="text-[9px] font-normal text-slate-500 shrink-0">
                                {new Date(s.createdAt).toLocaleDateString()}
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] text-slate-400 leading-relaxed font-semibold">
                            Categories: <span className="text-slate-300 font-medium capitalize">{s.categories?.join(', ') || 'None'}</span>
                          </div>
                          <div className="text-[10px] text-slate-500 font-medium border-t border-slate-800 pt-2 flex items-center justify-between mt-1">
                            <span>Search mode: {s.searchMode || 'N/A'}</span>
                            <Badge className="bg-slate-900 border-slate-800 text-slate-400 font-bold hover:bg-slate-900">{s.businesses?.length || 0} leads</Badge>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>
          )}

        </main>

        {/* Footer */}
        <footer className="bg-slate-900 border-t border-slate-800/60 py-4 text-center text-[10px] text-slate-500 shrink-0">
          <p>© 2026 Prospector AI. Built with React, Tailwind CSS, &amp; Mastra Site Draft tools.</p>
        </footer>
      </div>

      {/* Interactive Site Data Detail Drawer / Panel */}
      {viewingSiteDataId && (() => {
        const business = businesses.find(b => b.place_id === viewingSiteDataId)
        const site = generatedSites[viewingSiteDataId]
        const rawData = siteDataCache[viewingSiteDataId]
        const data = rawData?.brand || rawData

        return (
          <div
            ref={modalRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="modal-title"
            className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm z-50 flex items-center justify-center p-4"
          >
            <Card className="bg-slate-900 border border-slate-800 shadow-xl max-w-2xl w-full max-h-[85vh] flex flex-col overflow-hidden text-slate-300">
              <CardHeader className="border-b border-slate-800 flex flex-row items-center justify-between pb-4">
                <div>
                  <CardTitle id="modal-title" className="text-sm font-bold flex items-center gap-2 text-white">
                    <FileText className="h-4 w-4 text-indigo-400" />
                    <span>Brand Plan &amp; Site Copy Details</span>
                  </CardTitle>
                  <CardDescription className="text-xs text-slate-400">
                    {business ? business.name : ''} &bull; Mastra brand plan copy data
                  </CardDescription>
                </div>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8 text-slate-400 hover:text-slate-200 hover:bg-slate-800 cursor-pointer"
                  onClick={() => setViewingSiteDataId(null)}
                  aria-label="Close brand plan details dialog"
                >
                  <X className="h-4 w-4" />
                </Button>
              </CardHeader>

              <div className="p-6 overflow-y-auto space-y-5 text-xs flex-1 text-slate-300">
                {siteDataLoading ? (
                  <div className="flex flex-col items-center justify-center py-16 gap-3">
                    <Loader2 className="h-8 w-8 animate-spin text-indigo-400" />
                    <span className="text-xs text-slate-500 font-medium">Reading generated JSON file from disk...</span>
                  </div>
                ) : data?.error ? (
                  <Alert className="border-slate-800 bg-slate-950 text-slate-300">
                    <AlertTitle>Failed to read site data</AlertTitle>
                    <AlertDescription>{data.error}</AlertDescription>
                  </Alert>
                ) : data ? (
                  <>
                    {/* Brand details section */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div className="p-3 bg-slate-950 border border-slate-800 rounded-lg">
                        <span className="font-bold text-[9px] text-slate-500 uppercase tracking-wider block">Voice / Tone</span>
                        <p className="font-semibold text-slate-200 mt-1">{data.voice || 'N/A'}</p>
                      </div>
                      <div className="p-3 bg-slate-950 border border-slate-800 rounded-lg">
                        <span className="font-bold text-[9px] text-slate-500 uppercase tracking-wider block">Colors Palette</span>
                        {data.palette ? (
                          <div className="flex flex-wrap gap-2 mt-1.5">
                            {Object.entries(data.palette as Record<string, string>).map(([name, hex]) => (
                              <div key={name} className="flex items-center gap-1.5 bg-slate-900 border border-slate-800 rounded px-1.5 py-0.5 text-[9px] font-mono text-slate-300">
                                <span className="h-2 w-2 rounded-full border border-slate-700 shrink-0" style={{ backgroundColor: hex }} />
                                <span>{name}: {hex}</span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <span className="text-[10px] text-slate-500 italic">None</span>
                        )}
                      </div>
                    </div>

                    {/* Hero section brand copywriting */}
                    {data.hero && (
                      <div className="space-y-2">
                        <h4 className="font-extrabold text-[10px] text-slate-400 uppercase tracking-wider">Hero Section copy</h4>
                        <div className="border border-slate-800 rounded-lg p-4 space-y-2 bg-slate-950 text-slate-300">
                          <span className="text-[9px] uppercase font-bold text-indigo-400 tracking-wider block">{data.hero.eyebrow}</span>
                          <h3 className="font-bold text-sm text-white leading-snug">{data.hero.headline}</h3>
                          <p className="text-xs text-slate-400 mt-1 leading-relaxed">{data.hero.subheadline}</p>
                          <Badge variant="outline" className="text-[9px] bg-slate-900 border-slate-800 text-slate-300 mt-1.5">
                            CTA: {data.hero.primaryCta}
                          </Badge>
                        </div>
                      </div>
                    )}

                    {/* Services section brand copywriting */}
                    {data.services && Array.isArray(data.services) && (
                      <div className="space-y-1.5">
                        <h4 className="font-extrabold text-[10px] text-slate-400 uppercase tracking-wider">Identified Services</h4>
                        <div className="flex flex-wrap gap-1.5">
                          {data.services.map((svc, i) => (
                            <Badge key={i} variant="outline" className="text-[10px] bg-slate-950 text-slate-300 border-slate-800 py-1 px-2.5">
                              {svc}
                            </Badge>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* About section brand copywriting */}
                    {data.about && (
                      <div className="space-y-2">
                        <h4 className="font-extrabold text-[10px] text-slate-400 uppercase tracking-wider">About Us Story</h4>
                        <div className="border border-slate-800 rounded-lg p-4 bg-slate-950 text-slate-300">
                          <span className="font-bold text-slate-200 block mb-1">{data.about.heading}</span>
                          <p className="text-xs text-slate-400 leading-relaxed font-normal">{data.about.body}</p>
                        </div>
                      </div>
                    )}

                    {/* Photo allocation plan */}
                    {data.photoPlan && Array.isArray(data.photoPlan) && data.photoPlan.length > 0 && (
                      <div className="space-y-2">
                        <h4 className="font-extrabold text-[10px] text-slate-400 uppercase tracking-wider">Google Places Photo Allocation</h4>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                          {data.photoPlan.map((item, i) => (
                            <div key={i} className="border border-slate-800 rounded-lg p-3 bg-slate-950 space-y-1 flex flex-col justify-between">
                              <div>
                                <div className="flex items-center justify-between gap-2">
                                  <Badge className="text-[9px] py-0 bg-slate-900 border-slate-800 text-slate-300 capitalize font-mono">
                                    {item.placement}
                                  </Badge>
                                  <span className="text-[9px] text-slate-500 font-mono">ID: {item.photoId}</span>
                                </div>
                                <span className="text-xs font-semibold text-white block mt-1.5 line-clamp-1">{item.caption}</span>
                              </div>
                              <span className="text-[10px] text-slate-500 mt-2 block italic line-clamp-1">Alt: {item.alt}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Booking system config */}
                    {data.booking && (
                      <div className="space-y-2 border-t border-slate-800 pt-3">
                        <h4 className="font-extrabold text-[10px] text-slate-400 uppercase tracking-wider">Booking Action Configuration</h4>
                        <div className="border border-slate-800 rounded-lg p-4 bg-slate-950 text-[11px] flex flex-col md:flex-row md:items-center justify-between gap-3">
                          <div>
                            <span className="font-bold text-slate-200 block">{data.booking.heading}</span>
                            <p className="text-slate-400 mt-0.5 leading-relaxed">{data.booking.body}</p>
                          </div>
                          <Badge variant="outline" className="self-start md:self-center bg-slate-900 border-amber-900 text-amber-300 py-1 font-semibold shrink-0">
                            {data.booking.disabledCta}
                          </Badge>
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="text-slate-500 text-center py-10 italic">No data loaded.</div>
                )}
              </div>

              <CardFooter className="border-t border-slate-800 bg-slate-950 p-4 flex justify-between items-center">
                {isLocalMode ? <span className="text-[9px] font-mono text-slate-500">Path: {site?.site_dir}/site-data.json</span> : <span />}
                <Button
                  onClick={() => setViewingSiteDataId(null)}
                  className="bg-indigo-600 hover:bg-indigo-700 text-white text-xs h-8 px-4"
                >
                  Close Panel
                </Button>
              </CardFooter>
            </Card>
          </div>
        )
      })()}
    </div>
  )
}

