import crypto from 'node:crypto';
import type { Request } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {
  supabaseRest,
  supabaseRpc,
  extractAuthUser,
  verifyAdminActor,
  AuthActor
} from './realEstateAdsService.js';

const JWT_SECRET =
  process.env.JWT_SECRET || 'spotlight_super_secret_jwt_key_2026_hyperlocal_news';

export const ALLOWED_NEWS_CATEGORIES = [
  'Local News',
  'Politics',
  'Education',
  'Business',
  'Sports',
  'Crime',
  'Weather',
  'Events',
  'Entertainment',
  'Government Updates',
  'General News'
] as const;

export const ALLOWED_NAV_TABS = [
  'Top',
  'Local',
  'Tamil Nadu',
  'India',
  'Business',
  'Sports',
  'Breaking News'
] as const;

export interface NewsCreatorActor {
  id: string;
  creatorId: string;
  email: string;
  role: 'news_creator';
  fullName: string;
  mediaName?: string;
}

export interface PublicNewsPostDTO {
  id: string;
  creatorId?: string | null;
  publisherType: 'USER' | 'NEWS_CREATOR' | 'ADMIN';
  publisherName: string;
  headline: string;
  description: string;
  thumbnail: string;
  videoUrl?: string | null;
  category: string;
  language: 'Tamil' | 'English';
  location: string;
  district: string;
  state: string;
  newsSource?: string | null;
  isBreaking: boolean;
  isFeatured: boolean;
  viewsCount: number;
  readingTimeMinutes: number;
  publishedAt: string;
  createdAt: string;
}

export interface PrivateNewsPostDTO extends PublicNewsPostDTO {
  userId?: string | null;
  submitterName: string;
  submitterMobile?: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  rejectionReason?: string | null;
  approvedAt?: string | null;
  approvedBy?: string | null;
  updatedAt: string;
  deletedAt?: string | null;
}

export function estimateReadingMinutes(headline: string, description: string): number {
  const words = `${headline} ${description}`
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  return Math.max(1, Math.min(15, Math.ceil(words / 140)));
}

export function normalizeCategory(input?: string): string {
  const raw = (input || '').trim();
  if (!raw) return 'General News';
  const match = ALLOWED_NEWS_CATEGORIES.find(
    (c) => c.toLowerCase() === raw.toLowerCase()
  );
  return match || 'General News';
}

export function normalizeLanguage(input?: string): 'Tamil' | 'English' {
  return String(input || '').trim().toLowerCase() === 'tamil' ? 'Tamil' : 'English';
}

export function formatPublicNewsPost(row: any): PublicNewsPostDTO {
  return {
    id: row.id,
    creatorId: row.creator_id || null,
    publisherType: (row.publisher_type || 'USER') as 'USER' | 'NEWS_CREATOR' | 'ADMIN',
    publisherName: row.publisher_name || row.submitter_name || 'Local Reporter',
    headline: row.headline,
    description: row.description,
    thumbnail: row.thumbnail,
    videoUrl: row.video_url || null,
    category: row.category || 'General News',
    language: normalizeLanguage(row.language),
    location: row.location || 'Ponneri',
    district: row.district || 'Thiruvallur',
    state: row.state || 'Tamil Nadu',
    newsSource: row.news_source || null,
    isBreaking: Boolean(row.is_breaking),
    isFeatured: Boolean(row.is_featured),
    viewsCount: Number(row.views_count || 0),
    readingTimeMinutes: Number(
      row.reading_time_minutes || estimateReadingMinutes(row.headline || '', row.description || '')
    ),
    publishedAt: row.approved_at || row.created_at,
    createdAt: row.created_at
  };
}

export function formatPrivateNewsPost(row: any): PrivateNewsPostDTO {
  return {
    ...formatPublicNewsPost(row),
    userId: row.user_id || null,
    submitterName: row.submitter_name || row.publisher_name || 'Reporter',
    submitterMobile: row.submitter_mobile || null,
    status: (row.status || 'PENDING') as 'PENDING' | 'APPROVED' | 'REJECTED',
    rejectionReason: row.rejection_reason || null,
    approvedAt: row.approved_at || null,
    approvedBy: row.approved_by || null,
    updatedAt: row.updated_at || row.created_at,
    deletedAt: row.deleted_at || null
  };
}

export function formatNewsCreatorProfile(row: any, includeContact = false) {
  const base = {
    id: row.id,
    userId: row.user_id || null,
    creatorId: row.creator_id,
    fullName: row.full_name,
    mediaName: row.media_name || null,
    profilePhoto: row.profile_photo || null,
    location: row.location,
    district: row.district,
    state: row.state || 'Tamil Nadu',
    verificationStatus: row.verification_status || 'PENDING',
    accountStatus: row.account_status || 'ACTIVE',
    otpVerified: Boolean(row.otp_verified),
    about: row.about || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };

  if (!includeContact) return base;

  return {
    ...base,
    mobileNumber: row.mobile_number,
    email: row.email,
    address: row.address || null,
    verificationDocument: row.verification_document || null
  };
}

export function extractNewsCreatorActor(req: Request): NewsCreatorActor | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  try {
    const decoded: any = jwt.verify(token, JWT_SECRET);
    if (decoded?.role !== 'news_creator' || !decoded?.creatorId || !decoded?.id) {
      return null;
    }
    return {
      id: String(decoded.id),
      creatorId: String(decoded.creatorId),
      email: String(decoded.email || '').toLowerCase(),
      role: 'news_creator',
      fullName: String(decoded.fullName || 'News Creator'),
      mediaName: decoded.mediaName || undefined
    };
  } catch {
    return null;
  }
}

export function signNewsCreatorToken(creator: {
  id: string;
  creator_id: string;
  email: string;
  full_name: string;
  media_name?: string | null;
}): string {
  return jwt.sign(
    {
      id: creator.id,
      creatorId: creator.creator_id,
      email: creator.email,
      role: 'news_creator',
      fullName: creator.full_name,
      mediaName: creator.media_name || undefined
    },
    JWT_SECRET,
    { expiresIn: '30d' }
  );
}

export function computeTrendingScore(row: any, activeLocation?: string, activeDistrict?: string): number {
  const views = Number(row.views_count || 0);
  const publishedMs = new Date(row.approved_at || row.created_at).getTime();
  const ageHours = Math.max(0.25, (Date.now() - publishedMs) / (1000 * 60 * 60));
  const recencyBoost = Math.max(0, 120 - ageHours * 1.5);
  const featuredBoost = row.is_featured ? 300 : 0;
  const breakingBoost = row.is_breaking ? 180 : 0;

  let areaBoost = 0;
  const locLower = (activeLocation || '').trim().toLowerCase();
  const distLower = (activeDistrict || '').trim().toLowerCase();
  if (locLower && String(row.location || '').toLowerCase().includes(locLower)) {
    areaBoost += 400;
  } else if (distLower && String(row.district || '').toLowerCase().includes(distLower)) {
    areaBoost += 220;
  }

  // Gravity decay weighted by views + local relevance + freshness
  const gravity = Math.pow(ageHours + 2, 0.35);
  return (views + featuredBoost + breakingBoost + recencyBoost + areaBoost) / gravity;
}

export interface NewsLocationDTO {
  id: string;
  name: string;
  slug: string;
  district: string;
  state: string;
  isActive: boolean;
  displayOrder: number;
  createdAt?: string;
}

export const DEFAULT_NEWS_LOCATIONS: NewsLocationDTO[] = [
  { id: 'loc_ponneri', name: 'Ponneri', slug: 'ponneri', district: 'Tiruvallur', state: 'Tamil Nadu', isActive: true, displayOrder: 1 },
  { id: 'loc_tiruvallur', name: 'Tiruvallur', slug: 'tiruvallur', district: 'Tiruvallur', state: 'Tamil Nadu', isActive: true, displayOrder: 2 },
  { id: 'loc_minjur', name: 'Minjur', slug: 'minjur', district: 'Tiruvallur', state: 'Tamil Nadu', isActive: true, displayOrder: 3 },
  { id: 'loc_gummidipoondi', name: 'Gummidipoondi', slug: 'gummidipoondi', district: 'Tiruvallur', state: 'Tamil Nadu', isActive: true, displayOrder: 4 },
  { id: 'loc_avadi', name: 'Avadi', slug: 'avadi', district: 'Tiruvallur', state: 'Tamil Nadu', isActive: true, displayOrder: 5 },
  { id: 'loc_redhills', name: 'Redhills', slug: 'redhills', district: 'Tiruvallur', state: 'Tamil Nadu', isActive: true, displayOrder: 6 },
  { id: 'loc_poonamallee', name: 'Poonamallee', slug: 'poonamallee', district: 'Tiruvallur', state: 'Tamil Nadu', isActive: true, displayOrder: 7 },
  { id: 'loc_chennai_central_hub', name: 'Chennai Central Hub', slug: 'chennai_central_hub', district: 'Chennai', state: 'Tamil Nadu', isActive: true, displayOrder: 8 },
  { id: 'loc_anna_nagar', name: 'Anna Nagar', slug: 'anna_nagar', district: 'Chennai', state: 'Tamil Nadu', isActive: true, displayOrder: 9 }
];

export function expandLocationTerms(input: string): string[] {
  const norm = input.trim().toLowerCase();
  if (!norm) return [];
  const terms = new Set<string>([norm]);
  if (norm === 'tiruvallur' || norm === 'thiruvallur') {
    terms.add('tiruvallur');
    terms.add('thiruvallur');
  }
  if (norm === 'poonamallee' || norm === 'poonamalle') {
    terms.add('poonamallee');
    terms.add('poonamalle');
  }
  if (norm === 'redhills' || norm === 'red hills') {
    terms.add('redhills');
    terms.add('red hills');
  }
  if (norm.includes('chennai central')) {
    terms.add('chennai central hub');
    terms.add('chennai central');
    terms.add('chennai');
  }
  return Array.from(terms);
}

export function matchesLocationAlias(queryLoc: string, rowLoc?: string, rowDist?: string): boolean {
  const qTerms = expandLocationTerms(queryLoc);
  if (qTerms.length === 0) return true;
  const rLoc = String(rowLoc || '').toLowerCase();
  const rDist = String(rowDist || '').toLowerCase();
  const rLocTerms = expandLocationTerms(rLoc);
  for (const qt of qTerms) {
    if (rLoc.includes(qt) || (rDist && rDist.includes(qt) && (qt === 'tiruvallur' || qt === 'thiruvallur' || qt === 'chennai'))) {
      return true;
    }
    if (rLocTerms.some((rt) => rt.includes(qt) || qt.includes(rt))) {
      return true;
    }
  }
  return false;
}

export function formatNewsLocation(row: any): NewsLocationDTO {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    district: row.district || 'Tiruvallur',
    state: row.state || 'Tamil Nadu',
    isActive: Boolean(row.is_active ?? true),
    displayOrder: Number(row.display_order ?? 100),
    createdAt: row.created_at
  };
}

export async function fetchNewsLocations(includeInactive = false): Promise<NewsLocationDTO[]> {
  try {
    const filter = includeInactive ? '' : '&is_active=eq.true';
    const res = await supabaseRest(
      `news_locations?select=*${filter}&order=display_order.asc,name.asc&limit=200`
    );
    if (!res.ok) {
      return includeInactive ? DEFAULT_NEWS_LOCATIONS : DEFAULT_NEWS_LOCATIONS.filter((l) => l.isActive);
    }
    const rows = (await res.json()) as any[];
    if (!rows || rows.length === 0) {
      return includeInactive ? DEFAULT_NEWS_LOCATIONS : DEFAULT_NEWS_LOCATIONS.filter((l) => l.isActive);
    }
    return rows.map(formatNewsLocation);
  } catch {
    return includeInactive ? DEFAULT_NEWS_LOCATIONS : DEFAULT_NEWS_LOCATIONS.filter((l) => l.isActive);
  }
}

export function buildAreaMatcher(location?: string, district?: string) {
  const loc = (location || '').trim().toLowerCase();
  const dist = (district || '').trim().toLowerCase();
  return (row: any): boolean => {
    if (loc && matchesLocationAlias(loc, row.location, row.district)) return true;
    if (dist && matchesLocationAlias(dist, row.district, row.location)) return true;
    return false;
  };
}

export async function logNewsAdminAction(params: {
  adminId: string;
  newsId?: string | null;
  creatorId?: string | null;
  action: string;
  remarks?: string | null;
}): Promise<void> {
  try {
    await supabaseRest('news_admin_logs', {
      method: 'POST',
      body: JSON.stringify({
        id: `nal_${crypto.randomUUID().replace(/-/g, '')}`,
        admin_id: params.adminId,
        news_id: params.newsId || null,
        creator_id: params.creatorId || null,
        action: params.action,
        remarks: params.remarks || null,
        created_at: new Date().toISOString()
      })
    });
  } catch (err) {
    console.warn('[NewsAdminLog Error]:', err);
  }
}

export async function generateUniqueCreatorId(): Promise<string> {
  for (let i = 0; i < 6; i++) {
    const suffix = crypto.randomInt(100000, 999999).toString();
    const candidate = `NC-${suffix}`;
    const res = await supabaseRest(
      `news_creators?select=creator_id&creator_id=eq.${encodeURIComponent(candidate)}&limit=1`
    );
    if (res.ok) {
      const rows = (await res.json()) as any[];
      if (!rows || rows.length === 0) return candidate;
    }
  }
  return `NC-${Date.now().toString().slice(-6)}`;
}

export async function fetchApprovedNewsRows(limit = 500): Promise<any[]> {
  const res = await supabaseRest(
    `news_posts?select=*&status=eq.APPROVED&deleted_at=is.null&order=approved_at.desc.nullslast,created_at.desc&limit=${limit}`
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Failed to fetch approved news (${res.status}): ${errText}`);
  }
  return (await res.json()) as any[];
}

export function filterAndSortNewsRows(
  rows: any[],
  opts: {
    navTab?: string;
    category?: string;
    location?: string;
    district?: string;
    search?: string;
    creatorId?: string;
    dateFrom?: string;
    dateTo?: string;
    sort?: string;
    onlyBreaking?: boolean;
  }
): any[] {
  const nav = (opts.navTab || 'Top').trim().toLowerCase();
  const cat = (opts.category || '').trim().toLowerCase();
  const loc = (opts.location || '').trim().toLowerCase();
  const dist = (opts.district || '').trim().toLowerCase();
  const q = (opts.search || '').trim().toLowerCase();
  const creatorId = (opts.creatorId || '').trim().toLowerCase();
  const fromMs = opts.dateFrom ? new Date(opts.dateFrom).getTime() : null;
  const toMs = opts.dateTo ? new Date(opts.dateTo).getTime() + 86_399_999 : null;

  let filtered = rows.filter((r) => {
    const rCat = String(r.category || '').toLowerCase();
    const rLoc = String(r.location || '').toLowerCase();
    const rDist = String(r.district || '').toLowerCase();
    const rState = String(r.state || '').toLowerCase();

    if (opts.onlyBreaking && !r.is_breaking) return false;

    if (nav === 'breaking news' || nav === 'breaking') {
      if (!r.is_breaking) return false;
    } else if (nav === 'business') {
      if (rCat !== 'business') return false;
    } else if (nav === 'sports') {
      if (rCat !== 'sports') return false;
    } else if (nav === 'tamil nadu') {
      if (!rState.includes('tamil nadu')) return false;
    } else if (nav === 'local') {
      const isArea =
        (loc && matchesLocationAlias(loc, rLoc, rDist)) ||
        (dist && matchesLocationAlias(dist, rDist, rLoc)) ||
        rCat === 'local news';
      if (!isArea) return false;
    }

    if (cat && cat !== 'all') {
      if (rCat !== cat) return false;
    }

    if (loc && nav !== 'local' && !opts.onlyBreaking) {
      // Explicit location pill/filter when selected outside 'Top'
      if (!matchesLocationAlias(loc, rLoc, rDist)) return false;
    }

    if (dist && !loc) {
      if (!rDist.includes(dist)) return false;
    }

    if (creatorId) {
      const rCreator = String(r.creator_id || '').toLowerCase();
      const rPubName = String(r.publisher_name || '').toLowerCase();
      if (!rCreator.includes(creatorId) && !rPubName.includes(creatorId)) return false;
    }

    if (fromMs && !Number.isNaN(fromMs)) {
      const ms = new Date(r.approved_at || r.created_at).getTime();
      if (ms < fromMs) return false;
    }
    if (toMs && !Number.isNaN(toMs)) {
      const ms = new Date(r.approved_at || r.created_at).getTime();
      if (ms > toMs) return false;
    }

    if (q) {
      const haystack = [
        r.headline,
        r.description,
        r.category,
        r.location,
        r.district,
        r.state,
        r.publisher_name,
        r.creator_id,
        r.news_source
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }

    return true;
  });

  const sortMode = (opts.sort || 'latest').toLowerCase();
  if (sortMode === 'most_viewed') {
    filtered = filtered.sort((a, b) => Number(b.views_count || 0) - Number(a.views_count || 0));
  } else if (sortMode === 'trending') {
    filtered = filtered.sort(
      (a, b) => computeTrendingScore(b, opts.location, opts.district) - computeTrendingScore(a, opts.location, opts.district)
    );
  } else {
    filtered = filtered.sort(
      (a, b) =>
        new Date(b.approved_at || b.created_at).getTime() -
        new Date(a.approved_at || a.created_at).getTime()
    );
  }

  return filtered;
}

export async function resolveSubmitterInfo(req: Request): Promise<{
  kind: 'CREATOR' | 'USER';
  userId: string | null;
  creatorId: string | null;
  publisherType: 'NEWS_CREATOR' | 'USER';
  publisherName: string;
  submitterName: string;
  submitterMobile: string | null;
  creatorRow?: any;
} | null> {
  // 1. Check if caller authenticated as a registered News Creator
  const creatorActor = extractNewsCreatorActor(req);
  if (creatorActor) {
    const res = await supabaseRest(
      `news_creators?select=*&id=eq.${encodeURIComponent(creatorActor.id)}&limit=1`
    );
    if (!res.ok) return null;
    const rows = (await res.json()) as any[];
    const creator = rows?.[0];
    if (!creator || creator.account_status === 'SUSPENDED') return null;

    return {
      kind: 'CREATOR',
      userId: creator.user_id || null,
      creatorId: creator.creator_id,
      publisherType: 'NEWS_CREATOR',
      publisherName: creator.media_name || creator.full_name,
      submitterName: creator.full_name,
      submitterMobile: creator.mobile_number,
      creatorRow: creator
    };
  }

  // 2. Otherwise check standard authenticated user JWT
  const userActor: AuthActor | null = extractAuthUser(req);
  if (!userActor || !userActor.id) return null;

  const userRes = await supabaseRest(
    `users?select=id,display_name,handle,phone,email,account_status&id=eq.${encodeURIComponent(userActor.id)}&limit=1`
  );
  let userRow: any = null;
  if (userRes.ok) {
    const rows = (await userRes.json()) as any[];
    userRow = rows?.[0] || null;
  }

  if (userRow && (userRow.account_status === 'suspended' || userRow.account_status === 'banned')) {
    return null;
  }

  // Check if normal user also has a linked active News Creator profile
  const linkedCreatorRes = await supabaseRest(
    `news_creators?select=*&user_id=eq.${encodeURIComponent(userActor.id)}&limit=1`
  );
  if (linkedCreatorRes.ok) {
    const linked = (await linkedCreatorRes.json()) as any[];
    if (linked?.[0]) {
      const c = linked[0];
      if (c.account_status === 'SUSPENDED') return null;
      return {
        kind: 'CREATOR',
        userId: userActor.id,
        creatorId: c.creator_id,
        publisherType: 'NEWS_CREATOR',
        publisherName: c.media_name || c.full_name,
        submitterName: c.full_name,
        submitterMobile: c.mobile_number,
        creatorRow: c
      };
    }
  }

  return {
    kind: 'USER',
    userId: userActor.id,
    creatorId: null,
    publisherType: 'USER',
    publisherName: userRow?.display_name || userActor.displayName || userRow?.handle || 'Citizen Reporter',
    submitterName: userRow?.display_name || userActor.displayName || 'Registered User',
    submitterMobile: userRow?.phone || null
  };
}

export async function recordNewsViewCount(newsId: string, viewerId?: string | null) {
  return supabaseRpc<{ success: boolean; incremented: boolean; views_count: number }>(
    'record_news_view',
    {
      p_news_id: newsId,
      p_viewer_id: viewerId || null
    }
  );
}

export { verifyAdminActor, extractAuthUser };
