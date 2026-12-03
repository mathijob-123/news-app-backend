import { Router, Request, Response } from 'express';
import {
  supabaseRest,
  supabaseRpc,
  extractAuthUser,
  verifyAdminActor,
  enforceOverduePropertyExpiries,
  isPubliclyVisibleProperty,
  formatPropertyRecord,
  writeAuditLog,
  createOwnerNotification,
  listAdPackages,
  getAdPackageById,
  createAdPackage,
  updateAdPackage,
  deleteAdPackage,
  fetchRawPropertyById,
  fetchPaymentsByAdIds,
  fetchAuditLogsForAd
} from '../services/realEstateAdsService.js';

export const realEstateAdsRouter = Router();

function paramStr(val: string | string[] | undefined): string {
  if (Array.isArray(val)) return String(val[0] || '');
  return String(val || '');
}

// ==========================================
// 1. SERVER-SIDE EXPIRY CRON ENDPOINT
// ==========================================

async function handleExpireAdsCron(_req: Request, res: Response) {
  try {
    const result = await enforceOverduePropertyExpiries(true);
    return res.json({ success: true, ...result });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Expiry sweep failed' });
  }
}

realEstateAdsRouter.get('/cron/expire-ads', handleExpireAdsCron);
realEstateAdsRouter.post('/cron/expire-ads', handleExpireAdsCron);

// ==========================================
// 2. PUBLIC PACKAGES & ACTIVE REAL ESTATE LISTINGS
// ==========================================

realEstateAdsRouter.get('/ad-packages', async (_req: Request, res: Response) => {
  try {
    const packages = await listAdPackages(false);
    return res.json({ success: true, packages });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load packages' });
  }
});

// GET public active & unexpired advertisements ONLY
realEstateAdsRouter.get('/properties', async (req: Request, res: Response) => {
  try {
    await enforceOverduePropertyExpiries();
    const { listingType, propertyType, search } = req.query;

    const supaRes = await supabaseRest(
      'real_estate_properties?approval_status=eq.ACTIVE&is_active=eq.true&payment_status=eq.PAYMENT_VERIFIED&status=eq.active&order=is_featured.desc,activated_at.desc,created_at.desc'
    );
    if (!supaRes.ok) {
      throw new Error(`Supabase fetch failed: ${supaRes.status}`);
    }
    const rows = (await supaRes.json()) as any[];
    let properties = (Array.isArray(rows) ? rows : [])
      .filter(isPubliclyVisibleProperty)
      .map((r) => formatPropertyRecord(r, false));

    // Featured placement always sorted first
    properties.sort((a, b) => {
      if (a.isFeatured && !b.isFeatured) return -1;
      if (!a.isFeatured && b.isFeatured) return 1;
      return 0;
    });

    if (listingType && listingType !== 'all' && listingType !== 'All') {
      const target = String(listingType).toLowerCase().trim();
      properties = properties.filter((p) => {
        const lt = String(p.listingType || '').toLowerCase().trim();
        if (target === 'sell' || target === 'buy') return lt === 'sell' || lt === 'buy';
        if (target === 'rent') return lt === 'rent';
        if (target === 'lease') return lt === 'lease';
        return lt === target;
      });
    }

    if (propertyType && propertyType !== 'all' && propertyType !== 'All') {
      const pt = String(propertyType).toLowerCase().trim();
      properties = properties.filter((p) => String(p.propertyType || '').toLowerCase() === pt);
    }

    if (search && typeof search === 'string' && search.trim()) {
      const q = search.toLowerCase().trim();
      properties = properties.filter(
        (p) =>
          (p.title && p.title.toLowerCase().includes(q)) ||
          (p.description && p.description.toLowerCase().includes(q)) ||
          (p.location && p.location.toLowerCase().includes(q)) ||
          (p.address && p.address.toLowerCase().includes(q))
      );
    }

    return res.json({ success: true, count: properties.length, properties });
  } catch (err: any) {
    console.error('[RealEstateAds] GET /properties error:', err?.message || err);
    return res.status(500).json({ success: false, error: err?.message || 'Failed to fetch listings', properties: [] });
  }
});

// GET single property (strictly blocks non-public/expired/pending ads unless owner or Admin)
realEstateAdsRouter.get('/properties/:id', async (req: Request, res: Response) => {
  try {
    await enforceOverduePropertyExpiries();
    const id = paramStr(req.params.id);
    const row = await fetchRawPropertyById(id);
    if (!row) {
      return res.status(404).json({ success: false, error: 'Advertisement not found' });
    }

    const actor = extractAuthUser(req);
    const adminCheck = verifyAdminActor(req);
    const isOwner = Boolean(
      actor &&
        ((row.seller_id && row.seller_id === actor.id) ||
          (actor.email && row.email && row.email.toLowerCase() === actor.email))
    );

    if (!isPubliclyVisibleProperty(row) && !adminCheck.authorized && !isOwner) {
      return res.status(404).json({
        success: false,
        error: 'Advertisement is not publicly available or has expired'
      });
    }

    return res.json({
      success: true,
      property: formatPropertyRecord(row, adminCheck.authorized || isOwner)
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load property' });
  }
});

// ==========================================
// 3. USER PROPERTY SUBMISSION & MY ADVERTISEMENTS
// ==========================================

// POST create new property advertisement -> ALWAYS PENDING_APPROVAL (not publicly visible)
realEstateAdsRouter.post('/properties', async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const actor = extractAuthUser(req);

    const title = String(body.title || '').trim();
    const price = String(body.price || '').trim();
    const location = String(body.location || '').trim();
    const address = String(body.address || '').trim();

    if (!title || !price || !location) {
      return res.status(400).json({
        success: false,
        error: 'Property title, price, and location are required'
      });
    }

    const rawListingType = String(body.listingType || 'Sell').trim();
    const ltLower = rawListingType.toLowerCase();
    const normalizedListingType =
      ltLower === 'rent'
        ? 'Rent'
        : ltLower === 'lease'
          ? 'Lease'
          : ltLower === 'buy' || ltLower === 'sell'
            ? 'Sell'
            : rawListingType;

    const propertyId =
      body.id && typeof body.id === 'string' && body.id.startsWith('prop_')
        ? body.id
        : `prop_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    const photos = Array.isArray(body.photos) ? body.photos : [];
    const videos = Array.isArray(body.videos) ? body.videos : [];
    const images = Array.isArray(body.images) && body.images.length > 0 ? body.images : photos;
    const effectiveEmail = actor?.email || (body.email ? String(body.email).trim().toLowerCase() : null);
    let effectiveOwnerId = actor?.id || (body.sellerId && body.sellerId !== 'current_user' ? String(body.sellerId) : null);

    // If JWT wasn't decoded (e.g. REST session or contact email matched a registered user), resolve seller_id by email
    if (!effectiveOwnerId && effectiveEmail) {
      try {
        const uRes = await supabaseRest(`users?email=ilike.${encodeURIComponent(effectiveEmail)}&select=id&limit=1`);
        if (uRes.ok) {
          const uRows = (await uRes.json()) as any[];
          if (Array.isArray(uRows) && uRows[0]?.id) {
            effectiveOwnerId = String(uRows[0].id);
          }
        }
      } catch {}
    }

    const ownerObj = {
      ...(typeof body.owner === 'object' && body.owner ? body.owner : {}),
      id: effectiveOwnerId || body.owner?.id || null,
      email: effectiveEmail || body.owner?.email || null,
      name: body.contactName || body.owner?.name || actor?.displayName || 'Property Owner',
      role: body.sellerType || body.owner?.role || 'Owner',
      phone: body.contactNumber || body.owner?.phone || '',
      whatsapp: body.whatsappNumber || body.owner?.whatsapp || '',
      verified: false
    };

    const specsObj = {
      ...(typeof body.specifications === 'object' && body.specifications ? body.specifications : {}),
      address: address || body.specifications?.address || location
    };

    const now = new Date().toISOString();

    // Server-enforced initial advertisement state (client cannot override pricing/duration/activation)
    const supaProperty = {
      id: propertyId,
      seller_id: effectiveOwnerId,
      title,
      price,
      numeric_price: parseFloat(String(body.numericPrice ?? (price.replace(/\D/g, '') || '0'))),
      price_unit: body.priceUnit || (normalizedListingType === 'Rent' || normalizedListingType === 'Lease' ? 'month' : 'total'),
      listing_type: normalizedListingType,
      property_category: body.propertyCategory || 'Residential',
      property_type: body.propertyType || 'Apartment',
      location,
      address: address || location,
      area_sq_ft: parseFloat(String(body.areaSqFt ?? body.superBuiltUpArea ?? 0)),
      super_built_up_area: parseFloat(String(body.superBuiltUpArea ?? body.areaSqFt ?? 0)),
      bedrooms: parseInt(String(body.bedrooms ?? 0), 10) || 0,
      bathrooms: parseInt(String(body.bathrooms ?? 0), 10) || 0,
      furnishing: body.furnishing || 'Unfurnished',
      property_age: body.propertyAge || null,
      floor: body.floor || null,
      total_floors: body.totalFloors || null,
      parking: body.parking || null,
      description: String(body.description || '').trim(),
      seller_type: body.sellerType || 'Owner',
      contact_name: body.contactName || ownerObj.name,
      contact_number: body.contactNumber || ownerObj.phone || null,
      whatsapp_number: body.whatsappNumber || ownerObj.whatsapp || null,
      email: effectiveEmail,
      photos,
      videos,
      cover_image: body.coverImage || images[0] || null,
      images,
      specifications: specsObj,
      owner: ownerObj,
      // Strict Paid Ad moderation defaults
      status: 'pending_approval',
      approval_status: 'PENDING_APPROVAL',
      payment_status: 'PAYMENT_PENDING',
      package_id: null,
      package_name: null,
      ad_price: null,
      duration_days: null,
      is_featured: false,
      is_verified: false,
      is_active: false,
      submitted_at: now,
      approved_at: null,
      activated_at: null,
      expires_at: null,
      created_at: now,
      updated_at: now
    };

    const insertRes = await supabaseRest('real_estate_properties', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(supaProperty)
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text();
      return res.status(500).json({ success: false, error: `Database insert failed: ${errText}` });
    }

    const rows = (await insertRes.json()) as any[];
    const saved = Array.isArray(rows) && rows.length > 0 ? rows[0] : supaProperty;

    await writeAuditLog({
      advertisementId: propertyId,
      actorId: effectiveOwnerId || effectiveEmail || 'anonymous_user',
      actorRole: 'user',
      action: 'AD_SUBMITTED',
      previousState: {},
      newState: {
        approval_status: 'PENDING_APPROVAL',
        payment_status: 'PAYMENT_PENDING',
        listing_type: normalizedListingType,
        title
      },
      notes: 'User submitted new Real Estate advertisement for admin review'
    });

    return res.status(201).json({
      success: true,
      message: 'Your property advertisement has been submitted successfully. Waiting for admin approval.',
      property: formatPropertyRecord(saved, true)
    });
  } catch (err: any) {
    console.error('[RealEstateAds] POST /properties error:', err?.message || err);
    return res.status(500).json({ success: false, error: err?.message || 'Submission failed' });
  }
});

// GET authenticated user's own advertisements + payments + expiry notifications
realEstateAdsRouter.get('/my-properties', async (req: Request, res: Response) => {
  try {
    const actor = extractAuthUser(req);
    const localIdsRaw = typeof req.query.ids === 'string' ? req.query.ids : '';
    const localIds = localIdsRaw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => /^prop_[a-zA-Z0-9_-]+$/.test(s))
      .slice(0, 30);

    if (!actor && localIds.length === 0) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    await enforceOverduePropertyExpiries();

    const orFilters: string[] = [];
    if (actor?.id) orFilters.push(`seller_id.eq.${actor.id}`);
    if (actor?.email) orFilters.push(`email.ilike.${actor.email}`);
    if (localIds.length > 0) {
      orFilters.push(`id.in.(${localIds.join(',')})`);
    }

    const filterQuery = `or=(${orFilters.join(',')})`;
    const supaRes = await supabaseRest(`real_estate_properties?${filterQuery}&order=submitted_at.desc,created_at.desc`);
    if (!supaRes.ok) {
      throw new Error(`Failed to fetch user properties: ${supaRes.status}`);
    }

    const rawRows = ((await supaRes.json()) as any[]) || [];
    // If unauthenticated fallback via local IDs only, only show rows that aren't claimed by a different registered user
    const rows = actor
      ? rawRows
      : rawRows.filter((r) => !r.seller_id);

    const adIds = rows.map((r) => r.id);
    const payments = await fetchPaymentsByAdIds(adIds);
    const paymentsByAd = new Map<string, any[]>();
    for (const pay of payments) {
      const list = paymentsByAd.get(pay.advertisement_id) || [];
      list.push(pay);
      paymentsByAd.set(pay.advertisement_id, list);
    }

    let notifications: any[] = [];
    if (actor?.id) {
      const notifRes = await supabaseRest(
        `user_notifications?user_id=eq.${encodeURIComponent(actor.id)}&type=eq.ad_expired&order=created_at.desc&limit=20`
      );
      if (notifRes.ok) {
        const nRows = await notifRes.json();
        if (Array.isArray(nRows)) notifications = nRows;
      }
    }

    const ads = rows.map((row) => ({
      ...formatPropertyRecord(row, Boolean(actor)),
      payments: paymentsByAd.get(row.id) || []
    }));

    return res.json({ success: true, count: ads.length, ads, notifications });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load your advertisements' });
  }
});

// Helper: verify user owns ad (or is admin)
async function authorizeOwnerOrAdmin(req: Request, adId: string) {
  const actor = extractAuthUser(req);
  if (!actor) {
    return { ok: false as const, status: 401, error: 'Authentication required' };
  }
  const row = await fetchRawPropertyById(adId);
  if (!row) {
    return { ok: false as const, status: 404, error: 'Advertisement not found' };
  }
  const adminCheck = verifyAdminActor(req);
  const isOwner =
    (row.seller_id && row.seller_id === actor.id) ||
    (actor.email && row.email && row.email.toLowerCase() === actor.email);

  if (!isOwner && !adminCheck.authorized) {
    return { ok: false as const, status: 403, error: 'You do not have permission to modify this advertisement' };
  }
  return { ok: true as const, actor, row, isAdmin: adminCheck.authorized };
}

// PATCH owner edit -> edits details and RESETS to PENDING_APPROVAL for admin reapproval
async function handleOwnerEditProperty(req: Request, res: Response, adId: string) {
  try {
    const auth = await authorizeOwnerOrAdmin(req, adId);
    if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });

    const body = req.body || {};
    const now = new Date().toISOString();

    const updates: Record<string, any> = {
      approval_status: 'PENDING_APPROVAL',
      status: 'pending_approval',
      is_active: false,
      is_verified: false,
      approved_at: null,
      last_edited_at: now,
      updated_at: now
    };

    if (body.title !== undefined) updates.title = String(body.title).trim();
    if (body.description !== undefined) updates.description = String(body.description).trim();
    if (body.propertyCategory !== undefined) updates.property_category = body.propertyCategory;
    if (body.propertyType !== undefined) updates.property_type = body.propertyType;
    if (body.listingType !== undefined) {
      const lt = String(body.listingType).trim();
      const l = lt.toLowerCase();
      updates.listing_type = l === 'rent' ? 'Rent' : l === 'lease' ? 'Lease' : (l === 'buy' || l === 'sell') ? 'Sell' : lt;
    }
    if (body.price !== undefined) {
      updates.price = String(body.price).trim();
      updates.numeric_price = parseFloat(String(body.numericPrice ?? (String(body.price).replace(/\D/g, '') || '0')));
    }
    if (body.location !== undefined) updates.location = String(body.location).trim();
    if (body.address !== undefined) updates.address = String(body.address).trim();
    if (body.areaSqFt !== undefined) {
      updates.area_sq_ft = parseFloat(String(body.areaSqFt || 0));
      updates.super_built_up_area = updates.area_sq_ft;
    }
    if (body.bedrooms !== undefined) updates.bedrooms = parseInt(String(body.bedrooms || 0), 10);
    if (body.bathrooms !== undefined) updates.bathrooms = parseInt(String(body.bathrooms || 0), 10);
    if (body.floor !== undefined) updates.floor = body.floor;
    if (body.totalFloors !== undefined) updates.total_floors = body.totalFloors;
    if (body.furnishing !== undefined) updates.furnishing = body.furnishing;
    if (body.parking !== undefined) updates.parking = body.parking;
    if (Array.isArray(body.photos)) updates.photos = body.photos;
    if (Array.isArray(body.videos)) updates.videos = body.videos;
    if (Array.isArray(body.images)) {
      updates.images = body.images;
      updates.cover_image = body.images[0] || null;
    }
    if (body.contactName !== undefined) updates.contact_name = body.contactName;
    if (body.contactNumber !== undefined) updates.contact_number = body.contactNumber;
    if (body.whatsappNumber !== undefined) updates.whatsapp_number = body.whatsappNumber;
    if (body.sellerType !== undefined) updates.seller_type = body.sellerType;

    const patchRes = await supabaseRest(`real_estate_properties?id=eq.${encodeURIComponent(adId)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(updates)
    });

    if (!patchRes.ok) {
      return res.status(500).json({ success: false, error: await patchRes.text() });
    }
    const rows = await patchRes.json();
    const updatedRow = Array.isArray(rows) ? rows[0] : { ...auth.row, ...updates };

    await writeAuditLog({
      advertisementId: adId,
      actorId: auth.actor.id || auth.actor.email,
      actorRole: 'user',
      action: 'USER_EDITED_RESUBMITTED',
      previousState: {
        approval_status: auth.row.approval_status,
        title: auth.row.title,
        price: auth.row.price
      },
      newState: {
        approval_status: 'PENDING_APPROVAL',
        title: updatedRow.title,
        price: updatedRow.price
      },
      notes: 'Owner edited advertisement; reset to PENDING_APPROVAL for admin reapproval'
    });

    return res.json({
      success: true,
      message: 'Advertisement updated and submitted for admin reapproval.',
      property: formatPropertyRecord(updatedRow, true)
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to update advertisement' });
  }
}

realEstateAdsRouter.patch('/my-properties/:id', async (req: Request, res: Response) => {
  return handleOwnerEditProperty(req, res, paramStr(req.params.id));
});

// POST user payment initiation -> records PAYMENT_INITIATED, NEVER activates ad!
realEstateAdsRouter.post('/my-properties/:id/initiate-payment', async (req: Request, res: Response) => {
  try {
    const auth = await authorizeOwnerOrAdmin(req, paramStr(req.params.id));
    if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });

    const row = auth.row;
    if (row.approval_status === 'REJECTED') {
      return res.status(400).json({ success: false, error: 'Rejected advertisements cannot accept payment' });
    }
    if (row.payment_status === 'PAYMENT_VERIFIED' && row.approval_status === 'ACTIVE') {
      return res.status(409).json({ success: false, error: 'Payment is already verified for this advertisement' });
    }
    if (row.ad_price === null || row.ad_price === undefined || !row.duration_days) {
      return res.status(400).json({
        success: false,
        error: 'Admin must assign a package or advertisement price before payment can be initiated'
      });
    }

    const { paymentMethod = 'UPI', transactionId, notes } = req.body || {};
    const now = new Date().toISOString();
    const payId = `pay_init_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const expectedAmount = parseFloat(row.ad_price || '0');

    const paymentRow = {
      id: payId,
      advertisement_id: row.id,
      user_id: auth.actor.id || row.seller_id,
      package_id: row.package_id,
      package_name: row.package_name,
      duration_days: row.duration_days,
      amount: expectedAmount,
      payment_method: String(paymentMethod || 'UPI').trim(),
      transaction_id: transactionId ? String(transactionId).trim() : null,
      payment_status: 'PAYMENT_INITIATED',
      payment_date: now,
      notes: notes ? String(notes).trim() : 'Payment initiated by owner; awaiting admin verification',
      created_at: now,
      updated_at: now
    };

    const payRes = await supabaseRest('advertisement_payments', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(paymentRow)
    });
    if (!payRes.ok) {
      return res.status(500).json({ success: false, error: await payRes.text() });
    }

    // CRITICAL: NEVER set is_active = true or approval_status = 'ACTIVE' here!
    await supabaseRest(`real_estate_properties?id=eq.${encodeURIComponent(row.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        payment_status: 'PAYMENT_INITIATED',
        updated_at: now
      })
    });

    await writeAuditLog({
      advertisementId: row.id,
      actorId: auth.actor.id || auth.actor.email,
      actorRole: 'user',
      action: 'PAYMENT_INITIATED',
      previousState: { payment_status: row.payment_status, is_active: row.is_active },
      newState: { payment_status: 'PAYMENT_INITIATED', amount: expectedAmount, payment_method: paymentRow.payment_method },
      notes: paymentRow.notes
    });

    return res.json({
      success: true,
      message: 'Payment submitted. Advertisement will become active after Admin verifies your payment.',
      payment: paymentRow
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to initiate payment' });
  }
});

// POST user requests extension or renewal of expired ad
realEstateAdsRouter.post('/my-properties/:id/request-renewal', async (req: Request, res: Response) => {
  try {
    const auth = await authorizeOwnerOrAdmin(req, paramStr(req.params.id));
    if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });

    const row = auth.row;
    const { packageId, notes } = req.body || {};
    const now = new Date().toISOString();
    const isExpiredOrInactive =
      row.approval_status === 'EXPIRED' || row.approval_status === 'DISABLED' || row.status === 'expired';

    const updates: Record<string, any> = {
      renewal_requested: true,
      renewal_package_id: packageId || row.package_id || null,
      renewal_notes: notes ? String(notes).trim() : null,
      updated_at: now
    };

    if (isExpiredOrInactive) {
      updates.approval_status = 'PENDING_APPROVAL';
      updates.status = 'pending_approval';
      updates.payment_status = 'PAYMENT_PENDING';
      updates.is_active = false;
      updates.approved_at = null;
      updates.submitted_at = now;
    }

    const patchRes = await supabaseRest(`real_estate_properties?id=eq.${encodeURIComponent(row.id)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(updates)
    });
    if (!patchRes.ok) {
      return res.status(500).json({ success: false, error: await patchRes.text() });
    }
    const rows = await patchRes.json();

    await writeAuditLog({
      advertisementId: row.id,
      actorId: auth.actor.id || auth.actor.email,
      actorRole: 'user',
      action: isExpiredOrInactive ? 'RENEWAL_SUBMITTED' : 'EXTENSION_REQUESTED',
      previousState: { approval_status: row.approval_status, expires_at: row.expires_at },
      newState: { approval_status: updates.approval_status || row.approval_status, renewal_requested: true, renewal_package_id: updates.renewal_package_id },
      notes: notes || 'Owner requested renewal/extension'
    });

    return res.json({
      success: true,
      message: isExpiredOrInactive
        ? 'Renewal request submitted successfully. Waiting for admin pricing and approval.'
        : 'Extension request submitted for admin review.',
      property: formatPropertyRecord(Array.isArray(rows) ? rows[0] : { ...row, ...updates }, true)
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Renewal request failed' });
  }
});

// Authenticated owner/admin PATCH & DELETE compatibility endpoints
realEstateAdsRouter.patch('/properties/:id', async (req: Request, res: Response) => {
  const adId = paramStr(req.params.id);
  const adminCheck = verifyAdminActor(req);
  if (adminCheck.authorized) {
    return handleAdminEditProperty(req, res, adminCheck.adminIdentifier);
  }
  const auth = await authorizeOwnerOrAdmin(req, adId);
  if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });

  const safeFields = [
    'title',
    'description',
    'propertyCategory',
    'propertyType',
    'listingType',
    'price',
    'location',
    'address',
    'areaSqFt',
    'bedrooms',
    'bathrooms',
    'floor',
    'totalFloors',
    'furnishing',
    'parking',
    'photos',
    'videos',
    'images',
    'isSaved'
  ];
  const body = req.body || {};
  const onlySaveToggle = Object.keys(body).length === 1 && body.isSaved !== undefined;
  const now = new Date().toISOString();

  if (onlySaveToggle) {
    await supabaseRest(`real_estate_properties?id=eq.${encodeURIComponent(adId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ is_saved: Boolean(body.isSaved), updated_at: now })
    });
    return res.json({ success: true, message: 'Bookmark updated' });
  }

  req.body = Object.fromEntries(safeFields.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
  return handleOwnerEditProperty(req, res, adId);
});

realEstateAdsRouter.delete('/properties/:id', async (req: Request, res: Response) => {
  const adId = paramStr(req.params.id);
  const auth = await authorizeOwnerOrAdmin(req, adId);
  if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });

  await writeAuditLog({
    advertisementId: adId,
    actorId: auth.actor.id || auth.actor.email,
    actorRole: auth.isAdmin ? 'admin' : 'user',
    action: 'AD_DELETED',
    previousState: { title: auth.row.title, approval_status: auth.row.approval_status },
    newState: {},
    notes: auth.isAdmin ? 'Deleted by admin' : 'Deleted by owner'
  });

  const delRes = await supabaseRest(`real_estate_properties?id=eq.${encodeURIComponent(adId)}`, {
    method: 'DELETE'
  });
  if (!delRes.ok) {
    return res.status(500).json({ success: false, error: await delRes.text() });
  }
  return res.json({ success: true, message: 'Property deleted successfully' });
});

// ==========================================
// 4. ADMIN DASHBOARD – REAL ESTATE ADS MANAGEMENT
// ==========================================

function ensureAdmin(req: Request, res: Response): string | null {
  const check = verifyAdminActor(req);
  if (!check.authorized) {
    res.status(check.actor ? 403 : 401).json({ success: false, error: check.reason });
    return null;
  }
  return check.adminIdentifier;
}

function getAdAdminTab(row: any): string {
  const ap = String(row.approval_status || '').toUpperCase();
  const pay = String(row.payment_status || '').toUpperCase();
  if (ap === 'EXPIRED' || String(row.status || '').toLowerCase() === 'expired') return 'expired';
  if (ap === 'REJECTED' || String(row.status || '').toLowerCase() === 'rejected') return 'rejected';
  if (ap === 'ACTIVE' && Boolean(row.is_active)) return 'active';
  if (ap === 'PAYMENT_PENDING' || (ap === 'APPROVED' && pay !== 'PAYMENT_VERIFIED')) return 'payment_pending';
  if (ap === 'APPROVED') return 'approved';
  if (ap === 'DISABLED') return 'rejected';
  return 'pending_approval';
}

realEstateAdsRouter.get('/admin/properties', async (req: Request, res: Response) => {
  const adminId = ensureAdmin(req, res);
  if (!adminId) return;

  try {
    await enforceOverduePropertyExpiries();
    const { tab, status, listingType, propertyType, search } = req.query;

    const supaRes = await supabaseRest('real_estate_properties?order=submitted_at.desc,created_at.desc');
    if (!supaRes.ok) {
      throw new Error(`Failed to fetch admin properties: ${supaRes.status}`);
    }

    const rawRows = ((await supaRes.json()) as any[]) || [];
    const payments = await fetchPaymentsByAdIds(rawRows.map((r) => r.id));
    const paymentsByAd = new Map<string, any[]>();
    for (const p of payments) {
      const list = paymentsByAd.get(p.advertisement_id) || [];
      list.push(p);
      paymentsByAd.set(p.advertisement_id, list);
    }

    const tabCounts = {
      all: rawRows.length,
      pending_approval: 0,
      approved: 0,
      payment_pending: 0,
      active: 0,
      expired: 0,
      rejected: 0
    };

    for (const row of rawRows) {
      const ap = String(row.approval_status || '').toUpperCase();
      const pay = String(row.payment_status || '').toUpperCase();
      if (ap === 'PENDING_APPROVAL' || !ap) tabCounts.pending_approval++;
      if (ap === 'APPROVED') tabCounts.approved++;
      if (ap === 'PAYMENT_PENDING' || (ap === 'APPROVED' && pay !== 'PAYMENT_VERIFIED') || pay === 'PAYMENT_INITIATED') {
        tabCounts.payment_pending++;
      }
      if (ap === 'ACTIVE' && Boolean(row.is_active)) tabCounts.active++;
      if (ap === 'EXPIRED' || String(row.status || '').toLowerCase() === 'expired') tabCounts.expired++;
      if (ap === 'REJECTED' || ap === 'DISABLED' || String(row.status || '').toLowerCase() === 'rejected') {
        tabCounts.rejected++;
      }
    }

    let filtered = rawRows;
    const activeFilterTab = String(tab || status || 'all').toLowerCase();

    if (activeFilterTab && activeFilterTab !== 'all') {
      filtered = filtered.filter((row) => {
        const ap = String(row.approval_status || '').toUpperCase();
        const pay = String(row.payment_status || '').toUpperCase();
        switch (activeFilterTab) {
          case 'pending_approval':
          case 'pending':
            return ap === 'PENDING_APPROVAL' || !ap;
          case 'approved':
            return ap === 'APPROVED';
          case 'payment_pending':
            return ap === 'PAYMENT_PENDING' || (ap === 'APPROVED' && pay !== 'PAYMENT_VERIFIED') || pay === 'PAYMENT_INITIATED';
          case 'active':
            return ap === 'ACTIVE' && Boolean(row.is_active);
          case 'expired':
            return ap === 'EXPIRED' || String(row.status || '').toLowerCase() === 'expired';
          case 'rejected':
            return ap === 'REJECTED' || ap === 'DISABLED' || String(row.status || '').toLowerCase() === 'rejected';
          default:
            return getAdAdminTab(row) === activeFilterTab;
        }
      });
    }

    if (listingType && listingType !== 'all') {
      const target = String(listingType).toLowerCase();
      filtered = filtered.filter((r) => String(r.listing_type || '').toLowerCase() === target);
    }

    if (propertyType && propertyType !== 'all') {
      const target = String(propertyType).toLowerCase();
      filtered = filtered.filter((r) => String(r.property_type || '').toLowerCase() === target);
    }

    if (search && typeof search === 'string' && search.trim()) {
      const q = search.toLowerCase().trim();
      filtered = filtered.filter(
        (r) =>
          (r.id && r.id.toLowerCase().includes(q)) ||
          (r.title && r.title.toLowerCase().includes(q)) ||
          (r.location && r.location.toLowerCase().includes(q)) ||
          (r.contact_name && r.contact_name.toLowerCase().includes(q)) ||
          (r.contact_number && r.contact_number.toLowerCase().includes(q)) ||
          (r.package_name && r.package_name.toLowerCase().includes(q))
      );
    }

    const properties = filtered.map((row) => ({
      ...formatPropertyRecord(row, true),
      payments: paymentsByAd.get(row.id) || []
    }));

    return res.json({ success: true, count: properties.length, tabCounts, properties });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Admin properties fetch failed' });
  }
});

realEstateAdsRouter.get('/admin/properties/:id/audit-logs', async (req: Request, res: Response) => {
  const adminId = ensureAdmin(req, res);
  if (!adminId) return;
  const adId = paramStr(req.params.id);

  try {
    const [logs, payments] = await Promise.all([
      fetchAuditLogsForAd(adId),
      fetchPaymentsByAdIds([adId])
    ]);
    return res.json({ success: true, logs, payments });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load audit trail' });
  }
});

async function handleAdminEditProperty(req: Request, res: Response, adminId: string) {
  try {
    const id = paramStr(req.params.id);
    const existing = await fetchRawPropertyById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Advertisement not found' });
    }

    const body = req.body || {};
    const now = new Date().toISOString();
    const updates: Record<string, any> = { updated_at: now };

    if (body.title !== undefined) updates.title = String(body.title).trim();
    if (body.description !== undefined) updates.description = String(body.description).trim();
    if (body.listingType !== undefined) updates.listing_type = body.listingType;
    if (body.propertyCategory !== undefined) updates.property_category = body.propertyCategory;
    if (body.propertyType !== undefined) updates.property_type = body.propertyType;
    if (body.price !== undefined) {
      updates.price = String(body.price).trim();
      updates.numeric_price = parseFloat(String(body.numericPrice ?? (String(body.price).replace(/\D/g, '') || '0')));
    }
    if (body.location !== undefined) updates.location = String(body.location).trim();
    if (body.address !== undefined) updates.address = String(body.address).trim();
    if (body.areaSqFt !== undefined) {
      updates.area_sq_ft = parseFloat(String(body.areaSqFt || 0));
      updates.super_built_up_area = updates.area_sq_ft;
    }
    if (body.bedrooms !== undefined) updates.bedrooms = parseInt(String(body.bedrooms || 0), 10);
    if (body.bathrooms !== undefined) updates.bathrooms = parseInt(String(body.bathrooms || 0), 10);
    if (body.floor !== undefined) updates.floor = body.floor;
    if (body.totalFloors !== undefined) updates.total_floors = body.totalFloors;
    if (body.furnishing !== undefined) updates.furnishing = body.furnishing;
    if (body.parking !== undefined) updates.parking = body.parking;
    if (body.contactName !== undefined) updates.contact_name = body.contactName;
    if (body.contactNumber !== undefined) updates.contact_number = body.contactNumber;
    if (body.whatsappNumber !== undefined) updates.whatsapp_number = body.whatsappNumber;
    if (body.email !== undefined) updates.email = body.email;
    if (body.sellerType !== undefined) updates.seller_type = body.sellerType;
    if (Array.isArray(body.photos)) updates.photos = body.photos;
    if (Array.isArray(body.videos)) updates.videos = body.videos;
    if (Array.isArray(body.images)) {
      updates.images = body.images;
      updates.cover_image = body.coverImage || body.images[0] || null;
    }
    if (body.isVerified !== undefined) updates.is_verified = Boolean(body.isVerified);
    if (body.adminNotes !== undefined) updates.admin_notes = body.adminNotes;
    if (body.rejectionReason !== undefined) updates.rejection_reason = body.rejectionReason;
    if (body.isFeatured !== undefined) updates.is_featured = Boolean(body.isFeatured);

    if (body.packageId !== undefined) {
      if (body.packageId) {
        const pkg = await getAdPackageById(String(body.packageId));
        if (!pkg) {
          return res.status(400).json({ success: false, error: 'Selected package not found' });
        }
        updates.package_id = pkg.id;
        updates.package_name = pkg.packageName;
        if (body.adPrice === undefined) updates.ad_price = pkg.price;
        if (body.durationDays === undefined) updates.duration_days = pkg.durationDays;
        if (body.isFeatured === undefined) updates.is_featured = pkg.isFeatured;
      } else {
        updates.package_id = null;
        updates.package_name = null;
      }
    }

    if (body.adPrice !== undefined) {
      const p = Number(body.adPrice);
      if (Number.isNaN(p) || p < 0) return res.status(400).json({ success: false, error: 'Invalid advertisement price' });
      updates.ad_price = p;
    }
    if (body.durationDays !== undefined) {
      const d = Number(body.durationDays);
      if (Number.isNaN(d) || d <= 0) return res.status(400).json({ success: false, error: 'Duration days must be > 0' });
      updates.duration_days = d;
    }

    // Track admin edits in admin_edited_data
    const prevSnapshot: Record<string, any> = {};
    const nextSnapshot: Record<string, any> = {};
    for (const key of Object.keys(updates)) {
      if (key !== 'updated_at') {
        prevSnapshot[key] = existing[key];
        nextSnapshot[key] = updates[key];
      }
    }

    updates.admin_edited_data = {
      ...(typeof existing.admin_edited_data === 'object' && existing.admin_edited_data ? existing.admin_edited_data : {}),
      lastEditedBy: adminId,
      lastEditedAt: now,
      changes: nextSnapshot
    };

    const patchRes = await supabaseRest(`real_estate_properties?id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(updates)
    });

    if (!patchRes.ok) {
      return res.status(500).json({ success: false, error: await patchRes.text() });
    }
    const rows = await patchRes.json();
    const updatedRow = Array.isArray(rows) ? rows[0] : { ...existing, ...updates };

    await writeAuditLog({
      advertisementId: id,
      actorId: adminId,
      actorRole: 'admin',
      action: body.adPrice !== undefined || body.durationDays !== undefined || body.packageId !== undefined
        ? 'ADMIN_EDITED_AD_AND_PRICING'
        : 'ADMIN_EDITED_AD',
      previousState: prevSnapshot,
      newState: nextSnapshot,
      notes: body.adminNotes || 'Admin edited advertisement details'
    });

    return res.json({ success: true, property: formatPropertyRecord(updatedRow, true) });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Admin update failed' });
  }
}

realEstateAdsRouter.patch('/admin/properties/:id', async (req: Request, res: Response) => {
  const adminId = ensureAdmin(req, res);
  if (!adminId) return;
  return handleAdminEditProperty(req, res, adminId);
});

// Approve advertisement & assign package/price/duration -> moves to PAYMENT_PENDING unless already verified
realEstateAdsRouter.post('/admin/properties/:id/approve', async (req: Request, res: Response) => {
  const adminId = ensureAdmin(req, res);
  if (!adminId) return;

  try {
    const existing = await fetchRawPropertyById(paramStr(req.params.id));
    if (!existing) return res.status(404).json({ success: false, error: 'Advertisement not found' });

    const { packageId, adPrice, durationDays, isFeatured, adminNotes } = req.body || {};
    let chosenPkg: any = null;
    if (packageId) {
      chosenPkg = await getAdPackageById(String(packageId));
      if (!chosenPkg) return res.status(400).json({ success: false, error: 'Selected package not found' });
    } else if (existing.package_id) {
      chosenPkg = await getAdPackageById(String(existing.package_id));
    }

    const finalPrice =
      adPrice !== undefined && adPrice !== null
        ? Number(adPrice)
        : chosenPkg
          ? chosenPkg.price
          : existing.ad_price !== null && existing.ad_price !== undefined
            ? Number(existing.ad_price)
            : null;

    const finalDuration =
      durationDays !== undefined && durationDays !== null
        ? Number(durationDays)
        : chosenPkg
          ? chosenPkg.durationDays
          : existing.duration_days !== null && existing.duration_days !== undefined
            ? Number(existing.duration_days)
            : null;

    if (finalPrice === null || Number.isNaN(finalPrice) || finalPrice < 0) {
      return res.status(400).json({ success: false, error: 'Please select an advertisement package or set a valid price' });
    }
    if (finalDuration === null || Number.isNaN(finalDuration) || finalDuration <= 0) {
      return res.status(400).json({ success: false, error: 'Please provide valid duration days (> 0)' });
    }

    const now = new Date().toISOString();
    const alreadyVerified = existing.payment_status === 'PAYMENT_VERIFIED' && !existing.renewal_requested;
    const nextApprovalStatus = alreadyVerified ? 'APPROVED' : 'PAYMENT_PENDING';

    const updates: Record<string, any> = {
      package_id: chosenPkg?.id || existing.package_id || null,
      package_name: chosenPkg?.packageName || existing.package_name || 'Custom Admin Plan',
      ad_price: finalPrice,
      duration_days: finalDuration,
      is_featured: isFeatured !== undefined ? Boolean(isFeatured) : Boolean(chosenPkg?.isFeatured ?? existing.is_featured),
      approval_status: nextApprovalStatus,
      status: alreadyVerified ? 'approved' : 'payment_pending',
      payment_status: existing.payment_status === 'PAYMENT_INITIATED' ? 'PAYMENT_INITIATED' : (alreadyVerified ? 'PAYMENT_VERIFIED' : 'PAYMENT_PENDING'),
      approved_at: now,
      is_verified: true,
      is_active: false, // Activation ONLY occurs after payment verification + explicit/atomic activation!
      rejection_reason: null,
      disabled_reason: null,
      admin_notes: adminNotes !== undefined ? adminNotes : existing.admin_notes,
      updated_at: now
    };

    const patchRes = await supabaseRest(`real_estate_properties?id=eq.${encodeURIComponent(existing.id)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(updates)
    });
    if (!patchRes.ok) return res.status(500).json({ success: false, error: await patchRes.text() });
    const rows = await patchRes.json();
    const updated = Array.isArray(rows) ? rows[0] : { ...existing, ...updates };

    await writeAuditLog({
      advertisementId: existing.id,
      actorId: adminId,
      actorRole: 'admin',
      action: 'AD_APPROVED',
      previousState: { approval_status: existing.approval_status, ad_price: existing.ad_price, duration_days: existing.duration_days },
      newState: { approval_status: nextApprovalStatus, package_name: updates.package_name, ad_price: finalPrice, duration_days: finalDuration },
      notes: adminNotes || 'Approved by Admin and priced for payment'
    });

    await createOwnerNotification({
      userId: existing.seller_id,
      title: 'Advertisement Approved – Payment Pending',
      message: `Your advertisement "${existing.title}" has been approved (${updates.package_name}, ${finalDuration} days, ₹${finalPrice}). Complete payment to activate.`,
      type: 'ad_approved',
      metadata: { advertisementId: existing.id, amount: finalPrice, durationDays: finalDuration }
    });

    return res.json({
      success: true,
      message: alreadyVerified
        ? 'Advertisement approved and ready for activation.'
        : 'Advertisement approved. Awaiting payment verification before going live.',
      property: formatPropertyRecord(updated, true)
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Approval failed' });
  }
});

// Reject advertisement
realEstateAdsRouter.post('/admin/properties/:id/reject', async (req: Request, res: Response) => {
  const adminId = ensureAdmin(req, res);
  if (!adminId) return;

  try {
    const existing = await fetchRawPropertyById(paramStr(req.params.id));
    if (!existing) return res.status(404).json({ success: false, error: 'Advertisement not found' });

    const reason = String(req.body?.reason || 'Does not meet Real Estate advertisement guidelines').trim();
    const now = new Date().toISOString();

    const patchRes = await supabaseRest(`real_estate_properties?id=eq.${encodeURIComponent(existing.id)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        approval_status: 'REJECTED',
        status: 'rejected',
        is_active: false,
        rejection_reason: reason,
        renewal_requested: false,
        updated_at: now
      })
    });
    if (!patchRes.ok) return res.status(500).json({ success: false, error: await patchRes.text() });
    const rows = await patchRes.json();

    await writeAuditLog({
      advertisementId: existing.id,
      actorId: adminId,
      actorRole: 'admin',
      action: 'AD_REJECTED',
      previousState: { approval_status: existing.approval_status, is_active: existing.is_active },
      newState: { approval_status: 'REJECTED', is_active: false, rejection_reason: reason },
      notes: reason
    });

    await createOwnerNotification({
      userId: existing.seller_id,
      title: 'Advertisement Rejected',
      message: `Your advertisement "${existing.title}" was rejected: ${reason}`,
      type: 'ad_rejected',
      metadata: { advertisementId: existing.id, reason }
    });

    return res.json({ success: true, property: formatPropertyRecord(Array.isArray(rows) ? rows[0] : existing, true) });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Rejection failed' });
  }
});

// Verify payment (offline or gateway reference) & atomically activate
realEstateAdsRouter.post('/admin/properties/:id/verify-payment', async (req: Request, res: Response) => {
  const adminId = ensureAdmin(req, res);
  if (!adminId) return;

  try {
    const existing = await fetchRawPropertyById(paramStr(req.params.id));
    if (!existing) return res.status(404).json({ success: false, error: 'Advertisement not found' });
    if (existing.approval_status === 'REJECTED') {
      return res.status(400).json({ success: false, error: 'Cannot verify payment for a rejected advertisement' });
    }

    const {
      amount,
      paymentMethod = 'UPI',
      transactionId = '',
      paymentDate,
      notes = '',
      activateNow = true
    } = req.body || {};

    const resolvedAmount = amount !== undefined && amount !== null ? Number(amount) : Number(existing.ad_price ?? 0);
    if (Number.isNaN(resolvedAmount) || resolvedAmount < 0) {
      return res.status(400).json({ success: false, error: 'Invalid payment amount' });
    }

    const rpcResult = await supabaseRpc<any>('verify_ad_payment_and_activate', {
      p_ad_id: existing.id,
      p_admin_id: adminId,
      p_amount: resolvedAmount,
      p_payment_method: String(paymentMethod || 'UPI').trim(),
      p_transaction_id: transactionId ? String(transactionId).trim() : null,
      p_payment_date: paymentDate ? new Date(paymentDate).toISOString() : new Date().toISOString(),
      p_notes: notes ? String(notes).trim() : null,
      p_activate_now: Boolean(activateNow)
    });

    if (!rpcResult?.success) {
      const statusCode =
        rpcResult?.code === 'DUPLICATE_VERIFICATION' || rpcResult?.code === 'DUPLICATE_TRANSACTION' ? 409 : 400;
      return res.status(statusCode).json({
        success: false,
        code: rpcResult?.code || 'VERIFICATION_FAILED',
        error: rpcResult?.error || 'Payment verification failed'
      });
    }

    const refreshed = await fetchRawPropertyById(existing.id);

    await createOwnerNotification({
      userId: existing.seller_id,
      title: activateNow ? 'Payment Verified & Advertisement Live!' : 'Payment Verified',
      message: activateNow
        ? `Payment of ₹${resolvedAmount} verified for "${existing.title}". Your advertisement is now LIVE until ${rpcResult.expiresAt ? new Date(rpcResult.expiresAt).toLocaleDateString('en-IN') : 'expiry'}.`
        : `Payment of ₹${resolvedAmount} verified for "${existing.title}".`,
      type: 'ad_activated',
      metadata: { advertisementId: existing.id, paymentId: rpcResult.paymentId, expiresAt: rpcResult.expiresAt }
    });

    return res.json({
      success: true,
      ...rpcResult,
      property: refreshed ? formatPropertyRecord(refreshed, true) : null
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Payment verification failed' });
  }
});

// Activate advertisement explicitly (STRICT GUARD: requires PAYMENT_VERIFIED!)
realEstateAdsRouter.post('/admin/properties/:id/activate', async (req: Request, res: Response) => {
  const adminId = ensureAdmin(req, res);
  if (!adminId) return;

  try {
    const existing = await fetchRawPropertyById(paramStr(req.params.id));
    if (!existing) return res.status(404).json({ success: false, error: 'Advertisement not found' });

    if (existing.payment_status !== 'PAYMENT_VERIFIED') {
      return res.status(400).json({
        success: false,
        error: 'Cannot activate advertisement until payment is verified by Admin'
      });
    }
    if (existing.approval_status === 'REJECTED') {
      return res.status(400).json({ success: false, error: 'Cannot activate a rejected advertisement' });
    }

    const days = Number(req.body?.durationDays || existing.duration_days || 3);
    const now = new Date();
    const expires = new Date(now.getTime() + days * 86400000);

    const updates = {
      approval_status: 'ACTIVE',
      status: 'active',
      is_active: true,
      is_verified: true,
      duration_days: days,
      approved_at: existing.approved_at || now.toISOString(),
      activated_at: now.toISOString(),
      expires_at: expires.toISOString(),
      disabled_reason: null,
      renewal_requested: false,
      updated_at: now.toISOString()
    };

    const patchRes = await supabaseRest(`real_estate_properties?id=eq.${encodeURIComponent(existing.id)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(updates)
    });
    if (!patchRes.ok) return res.status(500).json({ success: false, error: await patchRes.text() });
    const rows = await patchRes.json();

    await writeAuditLog({
      advertisementId: existing.id,
      actorId: adminId,
      actorRole: 'admin',
      action: 'AD_ACTIVATED',
      previousState: { approval_status: existing.approval_status, is_active: existing.is_active },
      newState: { approval_status: 'ACTIVE', is_active: true, expires_at: updates.expires_at },
      notes: `Activated for ${days} days`
    });

    return res.json({ success: true, property: formatPropertyRecord(Array.isArray(rows) ? rows[0] : existing, true) });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Activation failed' });
  }
});

// Disable advertisement
realEstateAdsRouter.post('/admin/properties/:id/disable', async (req: Request, res: Response) => {
  const adminId = ensureAdmin(req, res);
  if (!adminId) return;

  try {
    const existing = await fetchRawPropertyById(paramStr(req.params.id));
    if (!existing) return res.status(404).json({ success: false, error: 'Advertisement not found' });

    const reason = String(req.body?.reason || 'Disabled by Admin').trim();
    const now = new Date().toISOString();

    const patchRes = await supabaseRest(`real_estate_properties?id=eq.${encodeURIComponent(existing.id)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        approval_status: 'DISABLED',
        status: 'disabled',
        is_active: false,
        disabled_reason: reason,
        updated_at: now
      })
    });
    if (!patchRes.ok) return res.status(500).json({ success: false, error: await patchRes.text() });
    const rows = await patchRes.json();

    await writeAuditLog({
      advertisementId: existing.id,
      actorId: adminId,
      actorRole: 'admin',
      action: 'AD_DISABLED',
      previousState: { approval_status: existing.approval_status, is_active: existing.is_active },
      newState: { approval_status: 'DISABLED', is_active: false },
      notes: reason
    });

    return res.json({ success: true, property: formatPropertyRecord(Array.isArray(rows) ? rows[0] : existing, true) });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Disable failed' });
  }
});

// Extend advertisement duration
realEstateAdsRouter.post('/admin/properties/:id/extend', async (req: Request, res: Response) => {
  const adminId = ensureAdmin(req, res);
  if (!adminId) return;

  try {
    const extraDays = Number(req.body?.extraDays || 0);
    if (!extraDays || extraDays <= 0) {
      return res.status(400).json({ success: false, error: 'extraDays must be greater than 0' });
    }
    const existing = await fetchRawPropertyById(paramStr(req.params.id));
    if (!existing) return res.status(404).json({ success: false, error: 'Advertisement not found' });

    const rpcResult = await supabaseRpc<any>('extend_property_ad', {
      p_ad_id: existing.id,
      p_admin_id: adminId,
      p_extra_days: extraDays,
      p_notes: req.body?.notes ? String(req.body.notes).trim() : null
    });

    if (!rpcResult?.success) {
      return res.status(400).json({ success: false, error: rpcResult?.error || 'Extension failed' });
    }

    const refreshed = await fetchRawPropertyById(existing.id);

    await createOwnerNotification({
      userId: existing.seller_id,
      title: 'Advertisement Extended',
      message: `Your advertisement "${existing.title}" has been extended by ${extraDays} day(s). New expiry: ${rpcResult.expiresAt ? new Date(rpcResult.expiresAt).toLocaleDateString('en-IN') : ''}.`,
      type: 'ad_extended',
      metadata: { advertisementId: existing.id, extraDays, expiresAt: rpcResult.expiresAt }
    });

    return res.json({
      success: true,
      ...rpcResult,
      property: refreshed ? formatPropertyRecord(refreshed, true) : null
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Extension failed' });
  }
});

// Admin DELETE advertisement
realEstateAdsRouter.delete('/admin/properties/:id', async (req: Request, res: Response) => {
  const adminId = ensureAdmin(req, res);
  if (!adminId) return;

  try {
    const adId = paramStr(req.params.id);
    const existing = await fetchRawPropertyById(adId);
    await writeAuditLog({
      advertisementId: adId,
      actorId: adminId,
      actorRole: 'admin',
      action: 'ADMIN_DELETED_AD',
      previousState: existing ? { title: existing.title, approval_status: existing.approval_status } : {},
      newState: {},
      notes: 'Permanently deleted by Admin'
    });

    const delRes = await supabaseRest(`real_estate_properties?id=eq.${encodeURIComponent(adId)}`, {
      method: 'DELETE'
    });
    if (!delRes.ok) return res.status(500).json({ success: false, error: await delRes.text() });
    await supabaseRest(`marketplace_reports?item_id=eq.${encodeURIComponent(adId)}`, { method: 'DELETE' }).catch(() => {});

    return res.json({ success: true, message: 'Property advertisement deleted' });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Delete failed' });
  }
});

// ==========================================
// 5. ADMIN ADVERTISEMENT PACKAGE SETTINGS CRUD
// ==========================================

realEstateAdsRouter.get('/admin/ad-packages', async (req: Request, res: Response) => {
  const adminId = ensureAdmin(req, res);
  if (!adminId) return;
  try {
    const packages = await listAdPackages(true);
    return res.json({ success: true, packages });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to fetch packages' });
  }
});

realEstateAdsRouter.post('/admin/ad-packages', async (req: Request, res: Response) => {
  const adminId = ensureAdmin(req, res);
  if (!adminId) return;

  try {
    const { packageName, durationDays, price, isFeatured, description, status } = req.body || {};
    if (!packageName || !durationDays || durationDays <= 0 || price === undefined || Number(price) < 0) {
      return res.status(400).json({
        success: false,
        error: 'packageName, valid durationDays (> 0), and price (>= 0) are required'
      });
    }
    const created = await createAdPackage({
      packageName,
      durationDays: Number(durationDays),
      price: Number(price),
      isFeatured: Boolean(isFeatured),
      description,
      status
    });
    return res.status(201).json({ success: true, package: created });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to create package' });
  }
});

realEstateAdsRouter.put('/admin/ad-packages/:id', async (req: Request, res: Response) => {
  const adminId = ensureAdmin(req, res);
  if (!adminId) return;

  try {
    const { packageName, durationDays, price, isFeatured, description, status } = req.body || {};
    if (durationDays !== undefined && Number(durationDays) <= 0) {
      return res.status(400).json({ success: false, error: 'durationDays must be > 0' });
    }
    if (price !== undefined && Number(price) < 0) {
      return res.status(400).json({ success: false, error: 'price cannot be negative' });
    }
    const updated = await updateAdPackage(paramStr(req.params.id), {
      packageName,
      durationDays,
      price,
      isFeatured,
      description,
      status
    });
    if (!updated) return res.status(404).json({ success: false, error: 'Package not found' });
    return res.json({ success: true, package: updated });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to update package' });
  }
});

realEstateAdsRouter.delete('/admin/ad-packages/:id', async (req: Request, res: Response) => {
  const adminId = ensureAdmin(req, res);
  if (!adminId) return;

  try {
    const ok = await deleteAdPackage(paramStr(req.params.id));
    return res.json({ success: ok });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to delete package' });
  }
});

// ==========================================
// 6. ADMIN REAL ESTATE ADVERTISEMENT REPORTS & ANALYTICS
// ==========================================

realEstateAdsRouter.get('/admin/real-estate-reports', async (req: Request, res: Response) => {
  const adminId = ensureAdmin(req, res);
  if (!adminId) return;

  try {
    await enforceOverduePropertyExpiries();
    const { startDate, endDate, format } = req.query;

    const [adsRes, paymentsRes, packages] = await Promise.all([
      supabaseRest('real_estate_properties?order=submitted_at.desc,created_at.desc'),
      supabaseRest('advertisement_payments?order=created_at.desc'),
      listAdPackages(true)
    ]);

    const allAds = (adsRes.ok ? ((await adsRes.json()) as any[]) : []) || [];
    const allPayments = (paymentsRes.ok ? ((await paymentsRes.json()) as any[]) : []) || [];

    const startMs = startDate ? new Date(String(startDate)).getTime() : null;
    const endMs = endDate ? new Date(String(endDate) + 'T23:59:59.999Z').getTime() : null;

    const inRange = (iso?: string | null) => {
      if (!iso) return !startMs && !endMs;
      const t = new Date(iso).getTime();
      if (startMs && t < startMs) return false;
      if (endMs && t > endMs) return false;
      return true;
    };

    const ads = allAds.filter((a) => inRange(a.submitted_at || a.created_at));
    const payments = allPayments.filter((p) => inRange(p.created_at));

    let pendingApproval = 0;
    let approvedOrPaymentPending = 0;
    let activeAds = 0;
    let expiredAds = 0;
    let rejectedAds = 0;
    let sellAds = 0;
    let leaseAds = 0;
    let pendingPaymentsAmount = 0;
    let pendingPaymentsCount = 0;

    const pkgMap = new Map<
      string,
      { packageId: string; packageName: string; adsCount: number; verifiedPaymentsCount: number; totalRevenue: number }
    >();
    for (const pkg of packages) {
      pkgMap.set(pkg.id, {
        packageId: pkg.id,
        packageName: pkg.packageName,
        adsCount: 0,
        verifiedPaymentsCount: 0,
        totalRevenue: 0
      });
    }

    for (const ad of ads) {
      const ap = String(ad.approval_status || '').toUpperCase();
      const pay = String(ad.payment_status || '').toUpperCase();
      const lt = String(ad.listing_type || '').toLowerCase();

      if (ap === 'PENDING_APPROVAL' || !ap) pendingApproval++;
      if (ap === 'PAYMENT_PENDING' || ap === 'APPROVED') approvedOrPaymentPending++;
      if (ap === 'ACTIVE' && Boolean(ad.is_active)) activeAds++;
      if (ap === 'EXPIRED' || String(ad.status || '').toLowerCase() === 'expired') expiredAds++;
      if (ap === 'REJECTED' || ap === 'DISABLED' || String(ad.status || '').toLowerCase() === 'rejected') rejectedAds++;

      if (lt === 'sell' || lt === 'buy') sellAds++;
      if (lt === 'lease' || lt === 'rent') leaseAds++;

      if (pay !== 'PAYMENT_VERIFIED' && ap !== 'REJECTED' && ap !== 'DISABLED' && ad.ad_price !== null) {
        pendingPaymentsAmount += parseFloat(ad.ad_price || '0');
        pendingPaymentsCount++;
      }

      if (ad.package_id || ad.package_name) {
        const key = ad.package_id || ad.package_name;
        const entry = pkgMap.get(key) || {
          packageId: key,
          packageName: ad.package_name || key,
          adsCount: 0,
          verifiedPaymentsCount: 0,
          totalRevenue: 0
        };
        entry.adsCount++;
        pkgMap.set(key, entry);
      }
    }

    let totalPaymentsReceived = 0;
    let verifiedPaymentsCount = 0;

    for (const pay of payments) {
      if (pay.payment_status === 'PAYMENT_VERIFIED') {
        const amt = parseFloat(pay.amount || '0');
        totalPaymentsReceived += amt;
        verifiedPaymentsCount++;
        const key = pay.package_id || pay.package_name || 'custom';
        const entry = pkgMap.get(key) || {
          packageId: key,
          packageName: pay.package_name || 'Custom Plan',
          adsCount: 0,
          verifiedPaymentsCount: 0,
          totalRevenue: 0
        };
        entry.verifiedPaymentsCount++;
        entry.totalRevenue += amt;
        pkgMap.set(key, entry);
      }
    }

    const packageWiseRevenue = Array.from(pkgMap.values()).sort((a, b) => b.totalRevenue - a.totalRevenue);

    if (String(format).toLowerCase() === 'csv') {
      const escCsv = (val: any) => `"${String(val ?? '').replace(/"/g, '""')}"`;
      const header = [
        'Advertisement ID',
        'Title',
        'Listing Type',
        'Owner Name',
        'Contact Number',
        'Location',
        'Package',
        'Ad Price',
        'Duration Days',
        'Approval Status',
        'Payment Status',
        'Submitted At',
        'Activated At',
        'Expires At'
      ].join(',');
      const lines = ads.map((a) =>
        [
          a.id,
          a.title,
          a.listing_type,
          a.contact_name || a.owner?.name || '',
          a.contact_number || a.owner?.phone || '',
          a.location,
          a.package_name || '',
          a.ad_price ?? '',
          a.duration_days ?? '',
          a.approval_status,
          a.payment_status,
          a.submitted_at || a.created_at,
          a.activated_at || '',
          a.expires_at || ''
        ]
          .map(escCsv)
          .join(',')
      );
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="spotlight360_real_estate_ads_report.csv"');
      return res.send([header, ...lines].join('\n'));
    }

    return res.json({
      success: true,
      report: {
        totalSubmitted: ads.length,
        pendingApproval,
        paymentPending: approvedOrPaymentPending,
        activeAds,
        expiredAds,
        rejectedAds,
        totalPaymentsReceived,
        verifiedPaymentsCount,
        pendingPaymentsAmount,
        pendingPaymentsCount,
        sellAds,
        leaseAds,
        packageWiseRevenue,
        recentPayments: payments.slice(0, 30)
      }
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to generate reports' });
  }
});
