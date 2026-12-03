import type { Request } from 'express';
import jwt from 'jsonwebtoken';
import { sendPropertyAdExpiredEmail } from './emailService.js';

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://xylbmwffyaoojnvrjmlx.supabase.co';
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh5bGJtd2ZmeWFvb2pudnJqbWx4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQ3MTk4MzYsImV4cCI6MjExMDI5NTgzNn0._hBoUkJRX9y84qa9lPnFNFDx5OzidF5hKQ0c3Rft_BQ';

const JWT_SECRET =
  process.env.JWT_SECRET || 'spotlight_super_secret_jwt_key_2026_hyperlocal_news';

const ADMIN_EMAILS_SET = new Set(
  [
    (process.env.ADMIN_EMAIL || '').toLowerCase().trim(),
    'jrinfotechponneri@gmail.com',
    '192524027.simats@saveetha.com'
  ].filter(Boolean)
);

export type AdApprovalStatus =
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'PAYMENT_PENDING'
  | 'ACTIVE'
  | 'EXPIRED'
  | 'REJECTED'
  | 'DISABLED';

export type AdPaymentStatus =
  | 'PAYMENT_PENDING'
  | 'PAYMENT_INITIATED'
  | 'PAYMENT_SUCCESSFUL'
  | 'PAYMENT_FAILED'
  | 'PAYMENT_VERIFIED';

export interface AuthActor {
  id: string;
  email: string;
  role: string;
  displayName?: string;
  handle?: string;
}

export async function supabaseRest(endpoint: string, options: RequestInit = {}) {
  const url = `${SUPABASE_URL}/rest/v1/${endpoint}`;
  return fetch(url, {
    ...options,
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
}

export async function supabaseRpc<T = any>(fnName: string, params: Record<string, any> = {}): Promise<T | null> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fnName}`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(params)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`RPC ${fnName} failed (${res.status}): ${errText}`);
  }

  return (await res.json()) as T;
}

export function extractAuthUser(req: Request): AuthActor | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  try {
    const decoded: any = jwt.verify(token, JWT_SECRET);
    const id = String(decoded?.id || decoded?.userId || decoded?.sub || '').trim();
    const email = typeof decoded?.email === 'string' ? decoded.email.toLowerCase().trim() : '';
    const role = typeof decoded?.role === 'string' ? decoded.role.toLowerCase().trim() : 'user';
    return {
      id: id || email,
      email,
      role,
      displayName: decoded?.displayName,
      handle: decoded?.handle
    };
  } catch {
    return null;
  }
}

export function verifyAdminActor(req: Request): {
  authorized: boolean;
  actor?: AuthActor;
  adminIdentifier: string;
  reason?: string;
} {
  const actor = extractAuthUser(req);
  if (!actor) {
    return {
      authorized: false,
      adminIdentifier: '',
      reason: 'Authorization bearer token is required.'
    };
  }
  if (actor.role === 'admin' || (actor.email && ADMIN_EMAILS_SET.has(actor.email))) {
    return {
      authorized: true,
      actor,
      adminIdentifier: actor.email || actor.handle || actor.id || 'admin'
    };
  }
  return {
    authorized: false,
    actor,
    adminIdentifier: '',
    reason: 'Admin privileges required for this operation.'
  };
}

let lastExpiryCheckAt = 0;

/**
 * Server-side expiry enforcement. Invokes the atomic Postgres RPC
 * `expire_overdue_property_ads()` so expired ads immediately switch to EXPIRED,
 * drop from public Marketplace endpoints, and notify their owners without relying
 * on the Android app being open.
 */
export async function enforceOverduePropertyExpiries(force = false): Promise<{
  expiredCount: number;
  expiredAds: any[];
}> {
  const now = Date.now();
  if (!force && now - lastExpiryCheckAt < 2000) {
    return { expiredCount: 0, expiredAds: [] };
  }
  lastExpiryCheckAt = now;

  try {
    const result = await supabaseRpc<{ expiredCount?: number; expiredAds?: any[] }>(
      'expire_overdue_property_ads',
      {}
    );
    const expiredAds = Array.isArray(result?.expiredAds) ? result!.expiredAds : [];
    const expiredCount = Number(result?.expiredCount || 0);

    if (expiredCount > 0 && expiredAds.length > 0) {
      for (const item of expiredAds) {
        if (item?.email) {
          sendPropertyAdExpiredEmail({
            to: item.email,
            ownerName: item.contactName || 'Property Owner',
            propertyTitle: item.title || 'Property Advertisement',
            advertisementId: item.id,
            expiresAt: item.expiresAt
          }).catch(() => {});
        }
      }
    }

    return { expiredCount, expiredAds };
  } catch (err: any) {
    console.warn('[RealEstateAds] Expiry enforcement warning:', err?.message || err);
    return { expiredCount: 0, expiredAds: [] };
  }
}

function safeJsonParse<T>(val: any, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function sanitizeImageArray(arr: any): string[] {
  const parsed = Array.isArray(arr) ? arr : safeJsonParse<string[]>(arr, []);
  return parsed.map((img) =>
    img && typeof img === 'string' && img.startsWith('blob:')
      ? 'https://images.unsplash.com/photo-1560448204-e02f11c3d0e2?auto=format&fit=crop&w=800&q=80'
      : img
  );
}

export function computeRemainingDays(expiresAt?: string | null, approvalStatus?: string | null): number | null {
  if (!expiresAt) return null;
  if (approvalStatus === 'EXPIRED' || approvalStatus === 'REJECTED' || approvalStatus === 'DISABLED') {
    return 0;
  }
  const diffMs = new Date(expiresAt).getTime() - Date.now();
  if (Number.isNaN(diffMs) || diffMs <= 0) return 0;
  return Math.max(0, Math.ceil(diffMs / 86400000));
}

export function isPubliclyVisibleProperty(row: any): boolean {
  const approvalStatus = String(row.approval_status || '').toUpperCase();
  const paymentStatus = String(row.payment_status || '').toUpperCase();
  const isActive = Boolean(row.is_active);
  const status = String(row.status || '').toLowerCase();

  if (approvalStatus !== 'ACTIVE' || paymentStatus !== 'PAYMENT_VERIFIED' || !isActive || status !== 'active') {
    return false;
  }
  if (row.expires_at) {
    const exp = new Date(row.expires_at).getTime();
    if (!Number.isNaN(exp) && exp <= Date.now()) {
      return false;
    }
  }
  return true;
}

export function formatPropertyRecord(row: any, includePrivate = false) {
  const photos = sanitizeImageArray(row.photos);
  const images = sanitizeImageArray(row.images);
  const effectiveImages = images.length > 0 ? images : photos;
  const videos = Array.isArray(row.videos) ? row.videos : safeJsonParse<string[]>(row.videos, []);
  const specs = safeJsonParse<Record<string, any>>(row.specifications, {});
  const owner = safeJsonParse<Record<string, any>>(row.owner, {});
  const approvalStatus = (row.approval_status || (row.status === 'active' ? 'ACTIVE' : 'PENDING_APPROVAL')) as AdApprovalStatus;
  const paymentStatus = (row.payment_status || 'PAYMENT_PENDING') as AdPaymentStatus;

  const base: any = {
    id: row.id,
    propertyId: row.id,
    sellerId: row.seller_id || owner?.id || null,
    title: row.title,
    price: row.price,
    numericPrice: parseFloat(row.numeric_price || '0'),
    priceUnit: row.price_unit || 'total',
    listingType: row.listing_type,
    propertyCategory: row.property_category || 'Residential',
    propertyType: row.property_type,
    location: row.location,
    address: row.address || specs?.address || row.location,
    district: row.district || 'Chennai',
    taluk: row.taluk || '',
    area: row.area || '',
    areaSqFt: parseFloat(row.area_sq_ft || '0'),
    superBuiltUpArea: parseFloat(row.super_built_up_area || row.area_sq_ft || '0'),
    plotArea: parseFloat(row.plot_area || '0'),
    bedrooms: row.bedrooms || 0,
    bathrooms: row.bathrooms || 0,
    furnishing: row.furnishing || 'Unfurnished',
    propertyAge: row.property_age,
    floor: row.floor || specs?.floor || '',
    totalFloors: row.total_floors || '',
    parking: row.parking || specs?.parking || '',
    description: row.description || '',
    sellerType: row.seller_type || 'Owner',
    contactName: row.contact_name || owner?.name || '',
    contactNumber: row.contact_number || owner?.phone || '',
    whatsappNumber: row.whatsapp_number || owner?.whatsapp || '',
    photos,
    videos,
    coverImage:
      row.cover_image && typeof row.cover_image === 'string' && row.cover_image.startsWith('blob:')
        ? 'https://images.unsplash.com/photo-1560448204-e02f11c3d0e2?auto=format&fit=crop&w=800&q=80'
        : row.cover_image || effectiveImages[0] || null,
    images: effectiveImages,
    isVerified: Boolean(row.is_verified),
    status: row.status || 'pending_approval',
    specifications: specs,
    owner: includePrivate
      ? owner
      : {
          name: owner?.name || row.contact_name || 'Property Owner',
          role: owner?.role || row.seller_type || 'Owner',
          phone: owner?.phone || row.contact_number || '',
          whatsapp: owner?.whatsapp || row.whatsapp_number || '',
          verified: Boolean(owner?.verified ?? row.is_verified),
          avatar: owner?.avatar,
          agencyName: owner?.agencyName
        },
    isSaved: Boolean(row.is_saved),
    viewsCount: row.views_count || 0,
    savesCount: row.saves_count || 0,
    enquiriesCount: row.enquiries_count || 0,
    whatsappClicks: row.whatsapp_clicks || 0,
    contactClicks: row.contact_clicks || 0,
    reportsCount: row.reports_count || 0,
    // Paid Advertisement Metadata
    approvalStatus,
    paymentStatus,
    packageId: row.package_id || null,
    packageName: row.package_name || null,
    adPrice: row.ad_price !== null && row.ad_price !== undefined ? parseFloat(row.ad_price) : null,
    durationDays: row.duration_days !== null && row.duration_days !== undefined ? Number(row.duration_days) : null,
    isFeatured: Boolean(row.is_featured),
    submittedAt: row.submitted_at || row.created_at,
    approvedAt: row.approved_at || null,
    activatedAt: row.activated_at || null,
    expiresAt: row.expires_at || null,
    isActive: Boolean(row.is_active),
    remainingDays: computeRemainingDays(row.expires_at, approvalStatus),
    postedDate: row.created_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };

  if (includePrivate) {
    base.email = row.email || owner?.email || '';
    base.adminNotes = row.admin_notes || '';
    base.rejectionReason = row.rejection_reason || '';
    base.disabledReason = row.disabled_reason || '';
    base.adminEditedData = safeJsonParse<Record<string, any>>(row.admin_edited_data, {});
    base.renewalRequested = Boolean(row.renewal_requested);
    base.renewalPackageId = row.renewal_package_id || null;
    base.renewalNotes = row.renewal_notes || '';
    base.lastEditedAt = row.last_edited_at || null;
    base.expiryNotifiedAt = row.expiry_notified_at || null;
  }

  return base;
}

export async function writeAuditLog(entry: {
  advertisementId: string;
  actorId: string;
  actorRole: 'admin' | 'user' | 'system';
  action: string;
  previousState?: Record<string, any>;
  newState?: Record<string, any>;
  notes?: string;
}) {
  try {
    const id = `audit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    await supabaseRest('advertisement_audit_logs', {
      method: 'POST',
      body: JSON.stringify({
        id,
        advertisement_id: entry.advertisementId,
        actor_id: entry.actorId,
        actor_role: entry.actorRole,
        action: entry.action,
        previous_state: entry.previousState || {},
        new_state: entry.newState || {},
        notes: entry.notes || null,
        created_at: new Date().toISOString()
      })
    });
  } catch (err: any) {
    console.warn('[RealEstateAds] Audit log write warning:', err?.message || err);
  }
}

export async function createOwnerNotification(params: {
  userId?: string | null;
  title: string;
  message: string;
  type: string;
  metadata?: Record<string, any>;
}) {
  if (!params.userId) return;
  try {
    const id = `notif_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    await supabaseRest('user_notifications', {
      method: 'POST',
      body: JSON.stringify({
        id,
        user_id: params.userId,
        title: params.title,
        message: params.message,
        type: params.type,
        read: false,
        metadata: params.metadata || {},
        created_at: new Date().toISOString()
      })
    });
  } catch (err: any) {
    console.warn('[RealEstateAds] Owner notification warning:', err?.message || err);
  }
}

// ==========================================
// ADVERTISEMENT PACKAGES (DB-DRIVEN CRUD)
// ==========================================

export function formatPackageRow(row: any) {
  return {
    id: row.id,
    packageName: row.package_name,
    durationDays: Number(row.duration_days),
    price: parseFloat(row.price || '0'),
    isFeatured: Boolean(row.is_featured),
    description: row.description || '',
    status: (row.status || 'ACTIVE') as 'ACTIVE' | 'INACTIVE',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export async function listAdPackages(includeInactive = false) {
  const endpoint = includeInactive
    ? 'advertisement_packages?order=duration_days.asc'
    : 'advertisement_packages?status=eq.ACTIVE&order=duration_days.asc';
  const res = await supabaseRest(endpoint);
  if (!res.ok) throw new Error(`Failed to load packages: ${res.status}`);
  const rows = await res.json();
  return Array.isArray(rows) ? rows.map(formatPackageRow) : [];
}

export async function getAdPackageById(id: string) {
  const res = await supabaseRest(`advertisement_packages?id=eq.${encodeURIComponent(id)}&limit=1`);
  if (!res.ok) return null;
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0 ? formatPackageRow(rows[0]) : null;
}

export async function createAdPackage(payload: {
  packageName: string;
  durationDays: number;
  price: number;
  isFeatured?: boolean;
  description?: string;
  status?: 'ACTIVE' | 'INACTIVE';
}) {
  const id = `pkg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();
  const body = {
    id,
    package_name: String(payload.packageName).trim(),
    duration_days: Number(payload.durationDays),
    price: Number(payload.price),
    is_featured: Boolean(payload.isFeatured),
    description: payload.description ? String(payload.description).trim() : '',
    status: payload.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
    created_at: now,
    updated_at: now
  };
  const res = await supabaseRest('advertisement_packages', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    throw new Error(`Failed to create package: ${await res.text()}`);
  }
  const rows = await res.json();
  return formatPackageRow(Array.isArray(rows) ? rows[0] : body);
}

export async function updateAdPackage(
  id: string,
  payload: Partial<{
    packageName: string;
    durationDays: number;
    price: number;
    isFeatured: boolean;
    description: string;
    status: 'ACTIVE' | 'INACTIVE';
  }>
) {
  const updates: Record<string, any> = { updated_at: new Date().toISOString() };
  if (payload.packageName !== undefined) updates.package_name = String(payload.packageName).trim();
  if (payload.durationDays !== undefined) updates.duration_days = Number(payload.durationDays);
  if (payload.price !== undefined) updates.price = Number(payload.price);
  if (payload.isFeatured !== undefined) updates.is_featured = Boolean(payload.isFeatured);
  if (payload.description !== undefined) updates.description = String(payload.description).trim();
  if (payload.status !== undefined) updates.status = payload.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';

  const res = await supabaseRest(`advertisement_packages?id=eq.${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(updates)
  });
  if (!res.ok) {
    throw new Error(`Failed to update package: ${await res.text()}`);
  }
  const rows = await res.json();
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return formatPackageRow(rows[0]);
}

export async function deleteAdPackage(id: string) {
  const res = await supabaseRest(`advertisement_packages?id=eq.${encodeURIComponent(id)}`, {
    method: 'DELETE'
  });
  return res.ok;
}

// ==========================================
// USER & PUBLIC QUERIES
// ==========================================

export async function fetchRawPropertyById(id: string) {
  const res = await supabaseRest(`real_estate_properties?id=eq.${encodeURIComponent(id)}&limit=1`);
  if (!res.ok) return null;
  const rows = await res.json();
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

export async function fetchPaymentsByAdIds(adIds: string[]) {
  if (adIds.length === 0) return [];
  const inClause = adIds.map((id) => `"${id.replace(/"/g, '')}"`).join(',');
  const res = await supabaseRest(
    `advertisement_payments?advertisement_id=in.(${encodeURIComponent(inClause)})&order=created_at.desc`
  );
  if (!res.ok) return [];
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

export async function fetchAuditLogsForAd(adId: string) {
  const res = await supabaseRest(
    `advertisement_audit_logs?advertisement_id=eq.${encodeURIComponent(adId)}&order=created_at.desc&limit=50`
  );
  if (!res.ok) return [];
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}
