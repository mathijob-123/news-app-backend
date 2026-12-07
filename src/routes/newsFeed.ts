import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import bcrypt from 'bcryptjs';
import { supabaseRest, extractAuthUser, verifyAdminActor } from '../services/realEstateAdsService.js';
import {
  ALLOWED_NEWS_CATEGORIES,
  buildAreaMatcher,
  computeTrendingScore,
  estimateReadingMinutes,
  extractNewsCreatorActor,
  fetchApprovedNewsRows,
  fetchNewsLocations,
  filterAndSortNewsRows,
  formatNewsCreatorProfile,
  formatNewsLocation,
  formatPrivateNewsPost,
  formatPublicNewsPost,
  generateUniqueCreatorId,
  logNewsAdminAction,
  matchesLocationAlias,
  normalizeCategory,
  normalizeLanguage,
  recordNewsViewCount,
  resolveSubmitterInfo,
  signNewsCreatorToken
} from '../services/newsFeedService.js';

export const newsFeedRouter = Router();

// =========================================================================
// 1. PUBLIC NEWS FEED ENDPOINTS (Only APPROVED, non-deleted, sanitized)
// =========================================================================

// GET /api/news/home - Structured homepage feed payload matching portal sections
newsFeedRouter.get('/home', async (req: Request, res: Response) => {
  try {
    const activeLocation = String(req.query.location || 'Ponneri').trim();
    const activeDistrict = String(req.query.district || 'Thiruvallur').trim();
    const navTab = String(req.query.navTab || 'Top').trim();
    const localChipLocation = String(req.query.localLocation || activeLocation).trim();
    const category = String(req.query.category || '').trim();
    const search = String(req.query.search || '').trim();
    const sort = String(req.query.sort || 'latest').trim();
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(30, Math.max(4, Number(req.query.limit || 10)));

    const [allApproved, activeDbLocations] = await Promise.all([
      fetchApprovedNewsRows(500),
      fetchNewsLocations(false)
    ]);

    // 1. Breaking News: strictly approved & is_breaking = true
    const breakingRows = allApproved
      .filter((r) => Boolean(r.is_breaking))
      .sort(
        (a, b) =>
          new Date(b.approved_at || b.created_at).getTime() -
          new Date(a.approved_at || a.created_at).getTime()
      );

    // 2. Trending in Your Area: dynamic score weighted by views, recency & active location
    const areaMatcher = buildAreaMatcher(activeLocation, activeDistrict);
    const localApproved = allApproved.filter(areaMatcher);
    const trendingSource = localApproved.length >= 2 ? localApproved : allApproved;
    const trendingRows = [...trendingSource]
      .sort(
        (a, b) =>
          computeTrendingScore(b, activeLocation, activeDistrict) -
          computeTrendingScore(a, activeLocation, activeDistrict)
      )
      .slice(0, 6);

    // 3. Filtered Latest News list based on active navTab / category / search / sort
    const navLower = navTab.toLowerCase();
    const filteredLatest = filterAndSortNewsRows(allApproved, {
      navTab,
      category,
      location: navLower === 'local' ? activeLocation : undefined,
      district: navLower === 'local' ? activeDistrict : undefined,
      search,
      sort
    });

    const start = (page - 1) * limit;
    const pagedLatest = filteredLatest.slice(start, start + limit);

    // 4. More Local Updates (filtered by selected local pill using alias-aware matcher)
    const localUpdates = allApproved
      .filter((r) => {
        if (!localChipLocation) return true;
        return matchesLocationAlias(localChipLocation, r.location, r.district);
      })
      .slice(0, 6);

    // Build distinct location quick-pills from DB-configured hubs (+ active user location)
    const seenLocKeys = new Set<string>();
    const localLocations: string[] = [];

    const addUniqueLocationLabel = (label: string) => {
      const clean = label.trim();
      if (!clean) return;
      const canonical = clean.toLowerCase() === 'thiruvallur' ? 'tiruvallur' : clean.toLowerCase();
      if (!seenLocKeys.has(canonical)) {
        seenLocKeys.add(canonical);
        localLocations.push(clean);
      }
    };

    if (activeLocation) {
      // Prefer canonical DB casing if activeLocation matches a configured location
      const matchedDb = activeDbLocations.find((l) =>
        matchesLocationAlias(activeLocation, l.name)
      );
      addUniqueLocationLabel(matchedDb ? matchedDb.name : activeLocation);
    }

    for (const locObj of activeDbLocations) {
      addUniqueLocationLabel(locObj.name);
    }

    return res.json({
      success: true,
      breakingNews: breakingRows.slice(0, 5).map(formatPublicNewsPost),
      trendingNews: trendingRows.map(formatPublicNewsPost),
      latestNews: pagedLatest.map(formatPublicNewsPost),
      localUpdates: localUpdates.map(formatPublicNewsPost),
      localLocations,
      locationItems: activeDbLocations,
      categories: ALLOWED_NEWS_CATEGORIES,
      pagination: {
        page,
        limit,
        total: filteredLatest.length,
        hasMore: start + pagedLatest.length < filteredLatest.length
      }
    });
  } catch (err: any) {
    console.error('[GET /api/news/home Error]:', err);
    return res.status(500).json({ success: false, error: err.message || 'Failed to load news home' });
  }
});

// GET /api/news - Paginated search & filter endpoint for See All & search views
newsFeedRouter.get('/', async (req: Request, res: Response) => {
  try {
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(50, Math.max(1, Number(req.query.limit || 20)));
    const navTab = req.query.navTab ? String(req.query.navTab) : undefined;
    const category = req.query.category ? String(req.query.category) : undefined;
    const location = req.query.location ? String(req.query.location) : undefined;
    const district = req.query.district ? String(req.query.district) : undefined;
    const search = req.query.search ? String(req.query.search) : undefined;
    const creatorId = req.query.creatorId ? String(req.query.creatorId) : undefined;
    const dateFrom = req.query.dateFrom ? String(req.query.dateFrom) : undefined;
    const dateTo = req.query.dateTo ? String(req.query.dateTo) : undefined;
    const sort = req.query.sort ? String(req.query.sort) : 'latest';
    const onlyBreaking = String(req.query.onlyBreaking || '') === 'true';

    const rows = await fetchApprovedNewsRows(600);
    const filtered = filterAndSortNewsRows(rows, {
      navTab,
      category,
      location,
      district,
      search,
      creatorId,
      dateFrom,
      dateTo,
      sort,
      onlyBreaking
    });

    const start = (page - 1) * limit;
    const slice = filtered.slice(start, start + limit);

    return res.json({
      success: true,
      items: slice.map(formatPublicNewsPost),
      pagination: {
        page,
        limit,
        total: filtered.length,
        hasMore: start + slice.length < filtered.length
      }
    });
  } catch (err: any) {
    console.error('[GET /api/news Error]:', err);
    return res.status(500).json({ success: false, error: err.message || 'Failed to fetch news' });
  }
});

// =========================================================================
// 2. NEWS CREATOR REGISTRATION, AUTH, OTP & PROFILE MANAGEMENT
// =========================================================================

// POST /api/news/creators/register
newsFeedRouter.post('/creators/register', async (req: Request, res: Response) => {
  try {
    const {
      fullName,
      mediaName,
      mobileNumber,
      email,
      password,
      profilePhoto,
      location,
      district,
      state,
      address,
      verificationDocument,
      about,
      userId
    } = req.body || {};

    const cleanName = String(fullName || '').trim();
    const cleanMobile = String(mobileNumber || '').replace(/\s+/g, '').trim();
    const cleanEmail = String(email || '').toLowerCase().trim();
    const cleanPassword = String(password || '');
    const cleanLocation = String(location || '').trim();
    const cleanDistrict = String(district || '').trim();

    if (!cleanName || cleanName.length < 2) {
      return res.status(400).json({ success: false, error: 'Full Name is required.' });
    }
    if (!/^[+\d][\d-]{7,15}$/.test(cleanMobile)) {
      return res.status(400).json({ success: false, error: 'Valid Mobile Number is required.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ success: false, error: 'Valid Email Address is required.' });
    }
    if (cleanPassword.length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters.' });
    }
    if (!cleanLocation || !cleanDistrict) {
      return res.status(400).json({ success: false, error: 'Location and District are required.' });
    }

    // Check uniqueness on email or mobile
    const dupCheck = await supabaseRest(
      `news_creators?select=id,email,mobile_number&or=(email.ilike.${encodeURIComponent(cleanEmail)},mobile_number.eq.${encodeURIComponent(cleanMobile)})&limit=1`
    );
    if (dupCheck.ok) {
      const existing = (await dupCheck.json()) as any[];
      if (existing && existing.length > 0) {
        return res.status(409).json({
          success: false,
          error: 'A News Creator account already exists with this email or mobile number.'
        });
      }
    }

    const optionalUserActor = extractAuthUser(req);
    const creatorUuid = `nc_${crypto.randomUUID().replace(/-/g, '')}`;
    const creatorCode = await generateUniqueCreatorId();
    const passwordHash = await bcrypt.hash(cleanPassword, 10);
    const nowIso = new Date().toISOString();

    const insertPayload = {
      id: creatorUuid,
      user_id: userId || optionalUserActor?.id || null,
      creator_id: creatorCode,
      full_name: cleanName,
      media_name: mediaName ? String(mediaName).trim() : null,
      mobile_number: cleanMobile,
      email: cleanEmail,
      password_hash: passwordHash,
      profile_photo: profilePhoto ? String(profilePhoto).trim() : null,
      location: cleanLocation,
      district: cleanDistrict,
      state: String(state || 'Tamil Nadu').trim() || 'Tamil Nadu',
      address: address ? String(address).trim() : null,
      verification_document: verificationDocument ? String(verificationDocument).trim() : null,
      about: about ? String(about).trim() : null,
      verification_status: 'PENDING',
      account_status: 'ACTIVE',
      otp_verified: false,
      created_at: nowIso,
      updated_at: nowIso
    };

    const insertRes = await supabaseRest('news_creators', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(insertPayload)
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text().catch(() => '');
      return res.status(500).json({ success: false, error: `Registration failed: ${errText}` });
    }

    const createdRows = (await insertRes.json()) as any[];
    const creator = createdRows[0] || insertPayload;
    const token = signNewsCreatorToken(creator);

    return res.status(201).json({
      success: true,
      token,
      creator: formatNewsCreatorProfile(creator, true)
    });
  } catch (err: any) {
    console.error('[POST /api/news/creators/register Error]:', err);
    return res.status(500).json({ success: false, error: err.message || 'Registration failed' });
  }
});

// POST /api/news/creators/login
newsFeedRouter.post('/creators/login', async (req: Request, res: Response) => {
  try {
    const identifier = String(req.body?.identifier || '').trim();
    const password = String(req.body?.password || '');

    if (!identifier || !password) {
      return res.status(400).json({ success: false, error: 'Email/Mobile/Creator ID and password are required.' });
    }

    const lowerId = identifier.toLowerCase();
    const lookupRes = await supabaseRest(
      `news_creators?select=*&or=(email.ilike.${encodeURIComponent(lowerId)},mobile_number.eq.${encodeURIComponent(identifier)},creator_id.ilike.${encodeURIComponent(identifier)})&limit=1`
    );

    if (!lookupRes.ok) {
      return res.status(500).json({ success: false, error: 'Unable to look up creator account.' });
    }

    const rows = (await lookupRes.json()) as any[];
    const creator = rows?.[0];
    if (!creator) {
      return res.status(401).json({ success: false, error: 'Invalid credentials.' });
    }

    const passwordOk = await bcrypt.compare(password, creator.password_hash);
    if (!passwordOk) {
      return res.status(401).json({ success: false, error: 'Invalid credentials.' });
    }

    if (creator.account_status === 'SUSPENDED') {
      return res.status(403).json({
        success: false,
        error: 'This News Creator account has been suspended by Admin.'
      });
    }

    const token = signNewsCreatorToken(creator);
    return res.json({
      success: true,
      token,
      creator: formatNewsCreatorProfile(creator, true)
    });
  } catch (err: any) {
    console.error('[POST /api/news/creators/login Error]:', err);
    return res.status(500).json({ success: false, error: err.message || 'Login failed' });
  }
});

// POST /api/news/creators/send-otp (Supports OTP verification when SMS/OTP provider is triggered)
newsFeedRouter.post('/creators/send-otp', async (req: Request, res: Response) => {
  try {
    const actor = extractNewsCreatorActor(req);
    if (!actor) {
      return res.status(401).json({ success: false, error: 'News Creator authentication required.' });
    }

    const otp = crypto.randomInt(100000, 999999).toString();
    const otpHash = await bcrypt.hash(otp, 8);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    const patchRes = await supabaseRest(`news_creators?id=eq.${encodeURIComponent(actor.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        otp_code_hash: otpHash,
        otp_expires_at: expiresAt,
        updated_at: new Date().toISOString()
      })
    });

    if (!patchRes.ok) {
      return res.status(500).json({ success: false, error: 'Failed to initialize mobile OTP.' });
    }

    const smsConfigured = Boolean(process.env.SMS_API_KEY && process.env.SMS_SENDER_ID);
    return res.json({
      success: true,
      smsProviderConfigured: smsConfigured,
      message: smsConfigured
        ? 'Verification OTP sent to your registered mobile number.'
        : 'SMS gateway is not configured on this server; OTP verification recorded for testing/demo fallback only.',
      devOtp: smsConfigured ? undefined : otp
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to send OTP' });
  }
});

// POST /api/news/creators/verify-otp
newsFeedRouter.post('/creators/verify-otp', async (req: Request, res: Response) => {
  try {
    const actor = extractNewsCreatorActor(req);
    if (!actor) {
      return res.status(401).json({ success: false, error: 'News Creator authentication required.' });
    }
    const cleanOtp = String(req.body?.otp || '').trim();
    if (!cleanOtp) {
      return res.status(400).json({ success: false, error: 'OTP code is required.' });
    }

    const lookupRes = await supabaseRest(
      `news_creators?select=*&id=eq.${encodeURIComponent(actor.id)}&limit=1`
    );
    const rows = lookupRes.ok ? ((await lookupRes.json()) as any[]) : [];
    const creator = rows?.[0];
    if (!creator || !creator.otp_code_hash || !creator.otp_expires_at) {
      return res.status(400).json({ success: false, error: 'No pending OTP request found.' });
    }
    if (new Date(creator.otp_expires_at).getTime() < Date.now()) {
      return res.status(400).json({ success: false, error: 'OTP has expired. Please request a new code.' });
    }
    const matches = await bcrypt.compare(cleanOtp, creator.otp_code_hash);
    if (!matches) {
      return res.status(400).json({ success: false, error: 'Invalid OTP code.' });
    }

    const updateRes = await supabaseRest(`news_creators?id=eq.${encodeURIComponent(actor.id)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        otp_verified: true,
        otp_code_hash: null,
        otp_expires_at: null,
        updated_at: new Date().toISOString()
      })
    });

    const updatedRows = updateRes.ok ? ((await updateRes.json()) as any[]) : [];
    return res.json({
      success: true,
      creator: formatNewsCreatorProfile(updatedRows[0] || { ...creator, otp_verified: true }, true)
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'OTP verification failed' });
  }
});

// GET /api/news/creators/me
newsFeedRouter.get('/creators/me', async (req: Request, res: Response) => {
  try {
    const actor = extractNewsCreatorActor(req);
    if (!actor) {
      return res.status(401).json({ success: false, error: 'News Creator authentication required.' });
    }
    const lookupRes = await supabaseRest(
      `news_creators?select=*&id=eq.${encodeURIComponent(actor.id)}&limit=1`
    );
    const rows = lookupRes.ok ? ((await lookupRes.json()) as any[]) : [];
    const creator = rows?.[0];
    if (!creator) {
      return res.status(404).json({ success: false, error: 'Creator profile not found.' });
    }
    return res.json({
      success: true,
      creator: formatNewsCreatorProfile(creator, true)
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to load creator profile' });
  }
});

// PATCH /api/news/creators/me
newsFeedRouter.patch('/creators/me', async (req: Request, res: Response) => {
  try {
    const actor = extractNewsCreatorActor(req);
    if (!actor) {
      return res.status(401).json({ success: false, error: 'News Creator authentication required.' });
    }

    const allowed: Record<string, any> = { updated_at: new Date().toISOString() };
    if (req.body?.fullName) allowed.full_name = String(req.body.fullName).trim();
    if (req.body?.mediaName !== undefined) allowed.media_name = req.body.mediaName ? String(req.body.mediaName).trim() : null;
    if (req.body?.location) allowed.location = String(req.body.location).trim();
    if (req.body?.district) allowed.district = String(req.body.district).trim();
    if (req.body?.state) allowed.state = String(req.body.state).trim();
    if (req.body?.address !== undefined) allowed.address = req.body.address ? String(req.body.address).trim() : null;
    if (req.body?.profilePhoto !== undefined) allowed.profile_photo = req.body.profilePhoto ? String(req.body.profilePhoto).trim() : null;
    if (req.body?.verificationDocument !== undefined) allowed.verification_document = req.body.verificationDocument ? String(req.body.verificationDocument).trim() : null;
    if (req.body?.about !== undefined) allowed.about = req.body.about ? String(req.body.about).trim() : null;

    const patchRes = await supabaseRest(`news_creators?id=eq.${encodeURIComponent(actor.id)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(allowed)
    });

    if (!patchRes.ok) {
      return res.status(500).json({ success: false, error: 'Failed to update profile.' });
    }
    const rows = (await patchRes.json()) as any[];
    if (!rows[0]) {
      return res.status(404).json({ success: false, error: 'Creator profile not found.' });
    }

    return res.json({
      success: true,
      creator: formatNewsCreatorProfile(rows[0], true)
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Profile update failed' });
  }
});

// =========================================================================
// 3. USER & NEWS CREATOR SUBMISSION + DASHBOARD ROUTES
// =========================================================================

// POST /api/news/submit - Always creates status='PENDING' for Admin review
newsFeedRouter.post('/submit', async (req: Request, res: Response) => {
  try {
    const submitter = await resolveSubmitterInfo(req);
    if (!submitter) {
      return res.status(401).json({
        success: false,
        error: 'Active user or News Creator account authentication is required to submit news.'
      });
    }

    const {
      headline,
      description,
      thumbnail,
      videoUrl,
      category,
      location,
      district,
      state,
      language,
      newsSource
    } = req.body || {};

    const cleanHeadline = String(headline || '').trim();
    const cleanDescription = String(description || '').trim();
    const cleanThumbnail = String(thumbnail || '').trim();
    const cleanLocation = String(location || '').trim();
    const cleanDistrict = String(district || '').trim();

    if (cleanHeadline.length < 5) {
      return res.status(400).json({ success: false, error: 'News headline must be at least 5 characters.' });
    }
    if (cleanDescription.length < 15) {
      return res.status(400).json({ success: false, error: 'News description must be at least 15 characters.' });
    }
    if (!cleanThumbnail) {
      return res.status(400).json({ success: false, error: 'News thumbnail / image is required.' });
    }
    if (!cleanLocation || !cleanDistrict) {
      return res.status(400).json({ success: false, error: 'Location and District are required.' });
    }

    // Duplicate prevention: reject identical headline by same submitter within 2 minutes
    const twoMinutesAgoIso = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const ownerFilter = submitter.creatorId
      ? `creator_id=eq.${encodeURIComponent(submitter.creatorId)}`
      : `user_id=eq.${encodeURIComponent(submitter.userId || '')}`;
    const dupRes = await supabaseRest(
      `news_posts?select=id,headline&${ownerFilter}&deleted_at=is.null&created_at=gte.${encodeURIComponent(twoMinutesAgoIso)}&limit=10`
    );
    if (dupRes.ok) {
      const recent = (await dupRes.json()) as any[];
      const normalizedNew = cleanHeadline.toLowerCase();
      if (recent.some((r) => String(r.headline || '').trim().toLowerCase() === normalizedNew)) {
        return res.status(409).json({
          success: false,
          error: 'Duplicate news submission detected. Please wait before submitting the same headline again.'
        });
      }
    }

    const nowIso = new Date().toISOString();
    const newId = `news_${crypto.randomUUID().replace(/-/g, '')}`;
    const payload = {
      id: newId,
      user_id: submitter.userId,
      creator_id: submitter.creatorId,
      publisher_type: submitter.publisherType,
      publisher_name: submitter.publisherName,
      submitter_name: submitter.submitterName,
      submitter_mobile: submitter.submitterMobile,
      headline: cleanHeadline,
      description: cleanDescription,
      thumbnail: cleanThumbnail,
      video_url: videoUrl ? String(videoUrl).trim() : null,
      category: normalizeCategory(category),
      language: normalizeLanguage(language),
      location: cleanLocation,
      district: cleanDistrict,
      state: String(state || 'Tamil Nadu').trim() || 'Tamil Nadu',
      news_source: newsSource ? String(newsSource).trim() : null,
      status: 'PENDING',
      rejection_reason: null,
      is_breaking: false,
      is_featured: false,
      views_count: 0,
      reading_time_minutes: estimateReadingMinutes(cleanHeadline, cleanDescription),
      created_at: nowIso,
      updated_at: nowIso
    };

    const insertRes = await supabaseRest('news_posts', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(payload)
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text().catch(() => '');
      return res.status(500).json({ success: false, error: `Failed to submit news: ${errText}` });
    }

    const createdRows = (await insertRes.json()) as any[];
    return res.status(201).json({
      success: true,
      message: 'News submitted successfully and queued for Admin approval.',
      post: formatPrivateNewsPost(createdRows[0] || payload)
    });
  } catch (err: any) {
    console.error('[POST /api/news/submit Error]:', err);
    return res.status(500).json({ success: false, error: err.message || 'Submission failed' });
  }
});

// GET /api/news/my-news - Creator or normal user views own submissions & stats
newsFeedRouter.get('/my-news', async (req: Request, res: Response) => {
  try {
    const creatorActor = extractNewsCreatorActor(req);
    const userActor = creatorActor ? null : extractAuthUser(req);

    if (!creatorActor && !userActor?.id) {
      return res.status(401).json({ success: false, error: 'Authentication required.' });
    }

    const ownerFilter = creatorActor
      ? `creator_id=eq.${encodeURIComponent(creatorActor.creatorId)}`
      : `user_id=eq.${encodeURIComponent(userActor!.id)}`;

    const resPosts = await supabaseRest(
      `news_posts?select=*&${ownerFilter}&deleted_at=is.null&order=created_at.desc&limit=200`
    );
    if (!resPosts.ok) {
      return res.status(500).json({ success: false, error: 'Failed to fetch submitted news.' });
    }

    const rows = (await resPosts.json()) as any[];
    const items = rows.map(formatPrivateNewsPost);
    const stats = {
      totalSubmitted: items.length,
      approvedCount: items.filter((i) => i.status === 'APPROVED').length,
      pendingCount: items.filter((i) => i.status === 'PENDING').length,
      rejectedCount: items.filter((i) => i.status === 'REJECTED').length,
      totalViews: items.reduce((acc, i) => acc + Number(i.viewsCount || 0), 0)
    };

    return res.json({ success: true, items, stats });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to fetch user news' });
  }
});

// PATCH /api/news/my-news/:id - Owner edits own PENDING or REJECTED post (resets to PENDING)
newsFeedRouter.patch('/my-news/:id', async (req: Request, res: Response) => {
  try {
    const creatorActor = extractNewsCreatorActor(req);
    const userActor = creatorActor ? null : extractAuthUser(req);
    if (!creatorActor && !userActor?.id) {
      return res.status(401).json({ success: false, error: 'Authentication required.' });
    }

    const newsId = String(req.params.id);
    const checkRes = await supabaseRest(
      `news_posts?select=*&id=eq.${encodeURIComponent(newsId)}&deleted_at=is.null&limit=1`
    );
    const rows = checkRes.ok ? ((await checkRes.json()) as any[]) : [];
    const existing = rows?.[0];
    if (!existing) {
      return res.status(404).json({ success: false, error: 'News item not found.' });
    }

    const isOwner = creatorActor
      ? existing.creator_id === creatorActor.creatorId
      : existing.user_id === userActor!.id;
    if (!isOwner) {
      return res.status(403).json({ success: false, error: 'You do not have permission to edit this news item.' });
    }

    if (existing.status === 'APPROVED') {
      return res.status(400).json({
        success: false,
        error: 'Published news cannot be edited directly. Contact Admin for updates.'
      });
    }

    const nextHeadline = req.body?.headline ? String(req.body.headline).trim() : existing.headline;
    const nextDescription = req.body?.description ? String(req.body.description).trim() : existing.description;

    const updates: Record<string, any> = {
      headline: nextHeadline,
      description: nextDescription,
      thumbnail: req.body?.thumbnail ? String(req.body.thumbnail).trim() : existing.thumbnail,
      video_url: req.body?.videoUrl !== undefined ? (req.body.videoUrl ? String(req.body.videoUrl).trim() : null) : existing.video_url,
      category: req.body?.category ? normalizeCategory(req.body.category) : existing.category,
      language: req.body?.language ? normalizeLanguage(req.body.language) : existing.language,
      location: req.body?.location ? String(req.body.location).trim() : existing.location,
      district: req.body?.district ? String(req.body.district).trim() : existing.district,
      state: req.body?.state ? String(req.body.state).trim() : existing.state,
      news_source: req.body?.newsSource !== undefined ? (req.body.newsSource ? String(req.body.newsSource).trim() : null) : existing.news_source,
      reading_time_minutes: estimateReadingMinutes(nextHeadline, nextDescription),
      status: 'PENDING',
      rejection_reason: null,
      updated_at: new Date().toISOString()
    };

    const patchRes = await supabaseRest(`news_posts?id=eq.${encodeURIComponent(newsId)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(updates)
    });
    const updatedRows = patchRes.ok ? ((await patchRes.json()) as any[]) : [];

    return res.json({
      success: true,
      post: formatPrivateNewsPost(updatedRows[0] || { ...existing, ...updates })
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to update news item' });
  }
});

// DELETE /api/news/my-news/:id - Owner soft-deletes own PENDING news
newsFeedRouter.delete('/my-news/:id', async (req: Request, res: Response) => {
  try {
    const creatorActor = extractNewsCreatorActor(req);
    const userActor = creatorActor ? null : extractAuthUser(req);
    if (!creatorActor && !userActor?.id) {
      return res.status(401).json({ success: false, error: 'Authentication required.' });
    }

    const newsId = String(req.params.id);
    const checkRes = await supabaseRest(
      `news_posts?select=*&id=eq.${encodeURIComponent(newsId)}&deleted_at=is.null&limit=1`
    );
    const rows = checkRes.ok ? ((await checkRes.json()) as any[]) : [];
    const existing = rows?.[0];
    if (!existing) {
      return res.status(404).json({ success: false, error: 'News item not found.' });
    }

    const isOwner = creatorActor
      ? existing.creator_id === creatorActor.creatorId
      : existing.user_id === userActor!.id;
    if (!isOwner) {
      return res.status(403).json({ success: false, error: 'Forbidden.' });
    }
    if (existing.status !== 'PENDING') {
      return res.status(400).json({
        success: false,
        error: 'Only pending news submissions can be deleted by the creator.'
      });
    }

    const nowIso = new Date().toISOString();
    await supabaseRest(`news_posts?id=eq.${encodeURIComponent(newsId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ deleted_at: nowIso, updated_at: nowIso })
    });

    return res.json({ success: true, deletedId: newsId });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to delete news item' });
  }
});

// =========================================================================
// 4. ADMIN NEWS MANAGEMENT ENDPOINTS (Strict Admin RBAC)
// =========================================================================

// GET /api/news/admin/posts
newsFeedRouter.get('/admin/posts', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminActor(req);
  if (!adminCheck.authorized) {
    return res.status(adminCheck.actor ? 403 : 401).json({ success: false, error: adminCheck.reason });
  }

  try {
    const tab = String(req.query.tab || 'pending').toLowerCase();
    const search = String(req.query.search || '').trim().toLowerCase();
    const category = String(req.query.category || '').trim().toLowerCase();

    const [postsRes, creatorsRes] = await Promise.all([
      supabaseRest('news_posts?select=*&deleted_at=is.null&order=created_at.desc&limit=500'),
      supabaseRest('news_creators?select=id,verification_status,account_status&limit=500')
    ]);

    const allPosts = postsRes.ok ? ((await postsRes.json()) as any[]) : [];
    const allCreators = creatorsRes.ok ? ((await creatorsRes.json()) as any[]) : [];

    const counts = {
      pending: allPosts.filter((p) => p.status === 'PENDING').length,
      approved: allPosts.filter((p) => p.status === 'APPROVED').length,
      rejected: allPosts.filter((p) => p.status === 'REJECTED').length,
      breaking: allPosts.filter((p) => p.status === 'APPROVED' && p.is_breaking).length,
      trending: allPosts.filter((p) => p.status === 'APPROVED').length,
      all: allPosts.length,
      creatorsPending: allCreators.filter((c) => c.verification_status === 'PENDING').length,
      creatorsTotal: allCreators.length
    };

    let filtered = allPosts.filter((p) => {
      if (tab === 'pending' && p.status !== 'PENDING') return false;
      if (tab === 'approved' && p.status !== 'APPROVED') return false;
      if (tab === 'rejected' && p.status !== 'REJECTED') return false;
      if (tab === 'breaking' && !(p.status === 'APPROVED' && p.is_breaking)) return false;
      if (tab === 'trending' && p.status !== 'APPROVED') return false;

      if (category && category !== 'all' && String(p.category || '').toLowerCase() !== category) {
        return false;
      }
      if (search) {
        const hay = [
          p.headline,
          p.description,
          p.location,
          p.district,
          p.submitter_name,
          p.publisher_name,
          p.submitter_mobile,
          p.creator_id
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    if (tab === 'trending') {
      filtered = [...filtered].sort(
        (a, b) => computeTrendingScore(b) - computeTrendingScore(a)
      );
    }

    return res.json({
      success: true,
      items: filtered.map(formatPrivateNewsPost),
      counts
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to load admin news' });
  }
});

// POST /api/news/admin/posts - Admin Create & Publish News directly as APPROVED
newsFeedRouter.post('/admin/posts', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminActor(req);
  if (!adminCheck.authorized) {
    return res.status(adminCheck.actor ? 403 : 401).json({ success: false, error: adminCheck.reason });
  }

  try {
    const {
      headline,
      description,
      thumbnail,
      videoUrl,
      category,
      location,
      district,
      state,
      language,
      newsSource,
      isBreaking,
      isFeatured
    } = req.body || {};

    const cleanHeadline = String(headline || '').trim();
    const cleanDescription = String(description || '').trim();
    const cleanThumbnail = String(thumbnail || '').trim();
    const cleanLocation = String(location || '').trim();
    const cleanDistrict = String(district || '').trim();

    if (cleanHeadline.length < 5 || cleanDescription.length < 10 || !cleanThumbnail || !cleanLocation) {
      return res.status(400).json({
        success: false,
        error: 'Headline, Description, Thumbnail, and Location are required.'
      });
    }

    const nowIso = new Date().toISOString();
    const newsId = `news_${crypto.randomUUID().replace(/-/g, '')}`;
    const payload = {
      id: newsId,
      user_id: adminCheck.actor?.id || null,
      creator_id: null,
      publisher_type: 'ADMIN',
      publisher_name: 'Spotlight360 Admin',
      submitter_name: 'Spotlight360 Admin',
      submitter_mobile: null,
      headline: cleanHeadline,
      description: cleanDescription,
      thumbnail: cleanThumbnail,
      video_url: videoUrl ? String(videoUrl).trim() : null,
      category: normalizeCategory(category),
      language: normalizeLanguage(language),
      location: cleanLocation,
      district: cleanDistrict || 'Thiruvallur',
      state: String(state || 'Tamil Nadu').trim() || 'Tamil Nadu',
      news_source: newsSource ? String(newsSource).trim() : 'Spotlight360 Editorial Desk',
      status: 'APPROVED',
      rejection_reason: null,
      is_breaking: Boolean(isBreaking),
      is_featured: Boolean(isFeatured),
      views_count: 0,
      reading_time_minutes: estimateReadingMinutes(cleanHeadline, cleanDescription),
      created_at: nowIso,
      updated_at: nowIso,
      approved_at: nowIso,
      approved_by: adminCheck.adminIdentifier
    };

    const insertRes = await supabaseRest('news_posts', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(payload)
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text().catch(() => '');
      return res.status(500).json({ success: false, error: `Failed to publish admin news: ${errText}` });
    }

    const rows = (await insertRes.json()) as any[];
    await logNewsAdminAction({
      adminId: adminCheck.adminIdentifier,
      newsId,
      action: 'ADMIN_CREATE_NEWS',
      remarks: `Published "${cleanHeadline}" (${payload.is_breaking ? 'Breaking' : 'Standard'})`
    });

    return res.status(201).json({
      success: true,
      post: formatPrivateNewsPost(rows[0] || payload)
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to create news' });
  }
});

// PATCH /api/news/admin/posts/:id - Admin edits content or toggles Breaking / Featured
newsFeedRouter.patch('/admin/posts/:id', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminActor(req);
  if (!adminCheck.authorized) {
    return res.status(adminCheck.actor ? 403 : 401).json({ success: false, error: adminCheck.reason });
  }

  try {
    const newsId = String(req.params.id);
    const checkRes = await supabaseRest(
      `news_posts?select=*&id=eq.${encodeURIComponent(newsId)}&deleted_at=is.null&limit=1`
    );
    const rows = checkRes.ok ? ((await checkRes.json()) as any[]) : [];
    const existing = rows?.[0];
    if (!existing) {
      return res.status(404).json({ success: false, error: 'News item not found.' });
    }

    const updates: Record<string, any> = { updated_at: new Date().toISOString() };
    const nextHeadline = req.body?.headline !== undefined ? String(req.body.headline).trim() : existing.headline;
    const nextDesc = req.body?.description !== undefined ? String(req.body.description).trim() : existing.description;

    if (req.body?.headline !== undefined) updates.headline = nextHeadline;
    if (req.body?.description !== undefined) updates.description = nextDesc;
    if (req.body?.thumbnail !== undefined) updates.thumbnail = String(req.body.thumbnail).trim();
    if (req.body?.videoUrl !== undefined) updates.video_url = req.body.videoUrl ? String(req.body.videoUrl).trim() : null;
    if (req.body?.category !== undefined) updates.category = normalizeCategory(req.body.category);
    if (req.body?.language !== undefined) updates.language = normalizeLanguage(req.body.language);
    if (req.body?.location !== undefined) updates.location = String(req.body.location).trim();
    if (req.body?.district !== undefined) updates.district = String(req.body.district).trim();
    if (req.body?.state !== undefined) updates.state = String(req.body.state).trim();
    if (req.body?.newsSource !== undefined) updates.news_source = req.body.newsSource ? String(req.body.newsSource).trim() : null;
    if (req.body?.isBreaking !== undefined) {
      updates.is_breaking = Boolean(req.body.isBreaking) && (req.body?.status === 'APPROVED' || existing.status === 'APPROVED');
    }
    if (req.body?.isFeatured !== undefined) {
      updates.is_featured = Boolean(req.body.isFeatured);
    }
    updates.reading_time_minutes = estimateReadingMinutes(nextHeadline, nextDesc);

    const patchRes = await supabaseRest(`news_posts?id=eq.${encodeURIComponent(newsId)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(updates)
    });

    if (!patchRes.ok) {
      return res.status(500).json({ success: false, error: 'Failed to update news item.' });
    }
    const updatedRows = (await patchRes.json()) as any[];
    await logNewsAdminAction({
      adminId: adminCheck.adminIdentifier,
      newsId,
      action: req.body?.isBreaking !== undefined ? 'TOGGLE_BREAKING_NEWS' : 'ADMIN_EDIT_NEWS',
      remarks: `Updated fields: ${Object.keys(updates).join(', ')}`
    });

    return res.json({
      success: true,
      post: formatPrivateNewsPost(updatedRows[0] || { ...existing, ...updates })
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Update failed' });
  }
});

// POST /api/news/admin/posts/:id/approve
newsFeedRouter.post('/admin/posts/:id/approve', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminActor(req);
  if (!adminCheck.authorized) {
    return res.status(adminCheck.actor ? 403 : 401).json({ success: false, error: adminCheck.reason });
  }

  try {
    const newsId = String(req.params.id);
    const nowIso = new Date().toISOString();
    const updates: Record<string, any> = {
      status: 'APPROVED',
      rejection_reason: null,
      approved_at: nowIso,
      approved_by: adminCheck.adminIdentifier,
      updated_at: nowIso
    };
    if (req.body?.isBreaking !== undefined) updates.is_breaking = Boolean(req.body.isBreaking);
    if (req.body?.isFeatured !== undefined) updates.is_featured = Boolean(req.body.isFeatured);

    const patchRes = await supabaseRest(`news_posts?id=eq.${encodeURIComponent(newsId)}&deleted_at=is.null`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(updates)
    });
    const rows = patchRes.ok ? ((await patchRes.json()) as any[]) : [];
    if (!rows[0]) {
      return res.status(404).json({ success: false, error: 'News post not found.' });
    }

    await logNewsAdminAction({
      adminId: adminCheck.adminIdentifier,
      newsId,
      creatorId: rows[0].creator_id || null,
      action: 'APPROVE_NEWS',
      remarks: updates.is_breaking ? 'Approved and marked as Breaking News' : 'Approved news submission'
    });

    return res.json({ success: true, post: formatPrivateNewsPost(rows[0]) });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Approval failed' });
  }
});

// POST /api/news/admin/posts/:id/reject
newsFeedRouter.post('/admin/posts/:id/reject', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminActor(req);
  if (!adminCheck.authorized) {
    return res.status(adminCheck.actor ? 403 : 401).json({ success: false, error: adminCheck.reason });
  }

  try {
    const newsId = String(req.params.id);
    const reason = String(req.body?.reason || '').trim() || 'Does not meet Spotlight360 editorial guidelines.';
    const nowIso = new Date().toISOString();

    const patchRes = await supabaseRest(`news_posts?id=eq.${encodeURIComponent(newsId)}&deleted_at=is.null`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        status: 'REJECTED',
        rejection_reason: reason,
        is_breaking: false,
        is_featured: false,
        updated_at: nowIso
      })
    });
    const rows = patchRes.ok ? ((await patchRes.json()) as any[]) : [];
    if (!rows[0]) {
      return res.status(404).json({ success: false, error: 'News post not found.' });
    }

    await logNewsAdminAction({
      adminId: adminCheck.adminIdentifier,
      newsId,
      creatorId: rows[0].creator_id || null,
      action: 'REJECT_NEWS',
      remarks: reason
    });

    return res.json({ success: true, post: formatPrivateNewsPost(rows[0]) });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Rejection failed' });
  }
});

// DELETE /api/news/admin/posts/:id - Soft delete with audit trail
newsFeedRouter.delete('/admin/posts/:id', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminActor(req);
  if (!adminCheck.authorized) {
    return res.status(adminCheck.actor ? 403 : 401).json({ success: false, error: adminCheck.reason });
  }

  try {
    const newsId = String(req.params.id);
    const nowIso = new Date().toISOString();
    const patchRes = await supabaseRest(`news_posts?id=eq.${encodeURIComponent(newsId)}&deleted_at=is.null`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        deleted_at: nowIso,
        is_breaking: false,
        is_featured: false,
        updated_at: nowIso
      })
    });
    const rows = patchRes.ok ? ((await patchRes.json()) as any[]) : [];
    if (!rows[0]) {
      return res.status(404).json({ success: false, error: 'News post not found.' });
    }

    await logNewsAdminAction({
      adminId: adminCheck.adminIdentifier,
      newsId,
      creatorId: rows[0].creator_id || null,
      action: 'SOFT_DELETE_NEWS',
      remarks: req.body?.remarks ? String(req.body.remarks) : 'Soft deleted by Admin'
    });

    return res.json({ success: true, deletedId: newsId });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Delete failed' });
  }
});

// GET /api/news/admin/creators
newsFeedRouter.get('/admin/creators', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminActor(req);
  if (!adminCheck.authorized) {
    return res.status(adminCheck.actor ? 403 : 401).json({ success: false, error: adminCheck.reason });
  }

  try {
    const [creatorsRes, postsRes] = await Promise.all([
      supabaseRest('news_creators?select=*&order=created_at.desc&limit=500'),
      supabaseRest('news_posts?select=id,creator_id,status&creator_id=not.is.null&deleted_at=is.null&limit=1000')
    ]);

    const creators = creatorsRes.ok ? ((await creatorsRes.json()) as any[]) : [];
    const posts = postsRes.ok ? ((await postsRes.json()) as any[]) : [];

    const enriched = creators.map((c) => {
      const ownPosts = posts.filter((p) => p.creator_id === c.creator_id);
      return {
        ...formatNewsCreatorProfile(c, true),
        totalPosts: ownPosts.length,
        approvedPosts: ownPosts.filter((p) => p.status === 'APPROVED').length,
        pendingPosts: ownPosts.filter((p) => p.status === 'PENDING').length
      };
    });

    return res.json({ success: true, creators: enriched });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to load news creators' });
  }
});

// PATCH /api/news/admin/creators/:id/status
newsFeedRouter.patch('/admin/creators/:id/status', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminActor(req);
  if (!adminCheck.authorized) {
    return res.status(adminCheck.actor ? 403 : 401).json({ success: false, error: adminCheck.reason });
  }

  try {
    const creatorRowId = String(req.params.id);
    const updates: Record<string, any> = { updated_at: new Date().toISOString() };
    if (req.body?.verificationStatus) {
      updates.verification_status = String(req.body.verificationStatus).toUpperCase();
    }
    if (req.body?.accountStatus) {
      updates.account_status = String(req.body.accountStatus).toUpperCase();
    }

    const patchRes = await supabaseRest(`news_creators?id=eq.${encodeURIComponent(creatorRowId)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(updates)
    });
    const rows = patchRes.ok ? ((await patchRes.json()) as any[]) : [];
    if (!rows[0]) {
      return res.status(404).json({ success: false, error: 'News Creator not found.' });
    }

    await logNewsAdminAction({
      adminId: adminCheck.adminIdentifier,
      creatorId: rows[0].creator_id,
      action: 'UPDATE_CREATOR_STATUS',
      remarks: `Verification=${rows[0].verification_status}, Account=${rows[0].account_status}`
    });

    return res.json({
      success: true,
      creator: formatNewsCreatorProfile(rows[0], true)
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Creator update failed' });
  }
});

// GET /api/news/admin/logs
newsFeedRouter.get('/admin/logs', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminActor(req);
  if (!adminCheck.authorized) {
    return res.status(adminCheck.actor ? 403 : 401).json({ success: false, error: adminCheck.reason });
  }

  try {
    const logsRes = await supabaseRest('news_admin_logs?select=*&order=created_at.desc&limit=100');
    const logs = logsRes.ok ? ((await logsRes.json()) as any[]) : [];
    return res.json({ success: true, logs });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to fetch logs' });
  }
});

// GET /api/news/locations - Public list of active news portal hubs
newsFeedRouter.get('/locations', async (_req: Request, res: Response) => {
  try {
    const locations = await fetchNewsLocations(false);
    return res.json({ success: true, locations });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to load locations' });
  }
});

// GET /api/news/admin/locations - List all locations for Admin management
newsFeedRouter.get('/admin/locations', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminActor(req);
  if (!adminCheck.authorized) {
    return res.status(adminCheck.actor ? 403 : 401).json({ success: false, error: adminCheck.reason });
  }

  try {
    const locations = await fetchNewsLocations(true);
    return res.json({ success: true, locations });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to load admin locations' });
  }
});

// POST /api/news/admin/locations - Add a new local news hub/location
newsFeedRouter.post('/admin/locations', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminActor(req);
  if (!adminCheck.authorized) {
    return res.status(adminCheck.actor ? 403 : 401).json({ success: false, error: adminCheck.reason });
  }

  try {
    const cleanName = String(req.body?.name || '').trim();
    const cleanDistrict = String(req.body?.district || 'Tiruvallur').trim() || 'Tiruvallur';
    const cleanState = String(req.body?.state || 'Tamil Nadu').trim() || 'Tamil Nadu';
    const displayOrder = Number(req.body?.displayOrder ?? 100);
    const isActive = req.body?.isActive !== undefined ? Boolean(req.body.isActive) : true;

    if (cleanName.length < 2) {
      return res.status(400).json({ success: false, error: 'Location name must be at least 2 characters.' });
    }

    const dupRes = await supabaseRest(
      `news_locations?select=id,name&name=ilike.${encodeURIComponent(cleanName)}&limit=1`
    );
    if (dupRes.ok) {
      const existing = (await dupRes.json()) as any[];
      if (existing && existing.length > 0) {
        return res.status(409).json({
          success: false,
          error: `Location "${existing[0].name}" already exists.`
        });
      }
    }

    const slug = `${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')}_${Date.now().toString().slice(-4)}`;
    const nowIso = new Date().toISOString();
    const locId = `loc_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;

    const payload = {
      id: locId,
      name: cleanName,
      slug,
      district: cleanDistrict,
      state: cleanState,
      is_active: isActive,
      display_order: Number.isFinite(displayOrder) ? displayOrder : 100,
      created_by: adminCheck.adminIdentifier,
      created_at: nowIso,
      updated_at: nowIso
    };

    const insertRes = await supabaseRest('news_locations', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(payload)
    });

    if (!insertRes.ok) {
      const errText = await insertRes.text().catch(() => '');
      return res.status(500).json({ success: false, error: `Failed to add location: ${errText}` });
    }

    const rows = (await insertRes.json()) as any[];
    await logNewsAdminAction({
      adminId: adminCheck.adminIdentifier,
      action: 'ADMIN_CREATE_LOCATION',
      remarks: `Added News Location "${cleanName}" (${cleanDistrict}, ${cleanState})`
    });

    return res.status(201).json({
      success: true,
      location: formatNewsLocation(rows[0] || payload)
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to create location' });
  }
});

// PATCH /api/news/admin/locations/:id - Update location details / toggle active
newsFeedRouter.patch('/admin/locations/:id', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminActor(req);
  if (!adminCheck.authorized) {
    return res.status(adminCheck.actor ? 403 : 401).json({ success: false, error: adminCheck.reason });
  }

  try {
    const locId = String(req.params.id);
    const updates: Record<string, any> = { updated_at: new Date().toISOString() };
    if (req.body?.name !== undefined) updates.name = String(req.body.name).trim();
    if (req.body?.district !== undefined) updates.district = String(req.body.district).trim();
    if (req.body?.state !== undefined) updates.state = String(req.body.state).trim();
    if (req.body?.displayOrder !== undefined) updates.display_order = Number(req.body.displayOrder);
    if (req.body?.isActive !== undefined) updates.is_active = Boolean(req.body.isActive);

    const patchRes = await supabaseRest(`news_locations?id=eq.${encodeURIComponent(locId)}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(updates)
    });

    if (!patchRes.ok) {
      const errText = await patchRes.text().catch(() => '');
      return res.status(500).json({ success: false, error: `Failed to update location: ${errText}` });
    }
    const rows = (await patchRes.json()) as any[];
    if (!rows[0]) {
      return res.status(404).json({ success: false, error: 'Location not found.' });
    }

    await logNewsAdminAction({
      adminId: adminCheck.adminIdentifier,
      action: 'ADMIN_UPDATE_LOCATION',
      remarks: `Updated Location "${rows[0].name}" (active=${rows[0].is_active})`
    });

    return res.json({ success: true, location: formatNewsLocation(rows[0]) });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to update location' });
  }
});

// DELETE /api/news/admin/locations/:id - Remove location
newsFeedRouter.delete('/admin/locations/:id', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminActor(req);
  if (!adminCheck.authorized) {
    return res.status(adminCheck.actor ? 403 : 401).json({ success: false, error: adminCheck.reason });
  }

  try {
    const locId = String(req.params.id);
    const delRes = await supabaseRest(`news_locations?id=eq.${encodeURIComponent(locId)}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=representation' }
    });
    const rows = delRes.ok ? ((await delRes.json()) as any[]) : [];
    if (!rows[0]) {
      return res.status(404).json({ success: false, error: 'Location not found.' });
    }

    await logNewsAdminAction({
      adminId: adminCheck.adminIdentifier,
      action: 'ADMIN_DELETE_LOCATION',
      remarks: `Deleted Location "${rows[0].name}"`
    });

    return res.json({ success: true, deletedId: locId });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to delete location' });
  }
});

// =========================================================================
// 5. SINGLE ARTICLE VIEW & VIEW TRACKING (Kept after named routes!)
// =========================================================================

// POST /api/news/:id/view
newsFeedRouter.post('/:id/view', async (req: Request, res: Response) => {
  try {
    const newsId = String(req.params.id);
    const viewerId = req.body?.viewerId ? String(req.body.viewerId).trim() : null;
    const result = await recordNewsViewCount(newsId, viewerId);
    return res.json(result || { success: true, incremented: false, views_count: 0 });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to record view' });
  }
});

// GET /api/news/:id
newsFeedRouter.get('/:id', async (req: Request, res: Response) => {
  try {
    const newsId = String(req.params.id);
    const rowRes = await supabaseRest(
      `news_posts?select=*&id=eq.${encodeURIComponent(newsId)}&deleted_at=is.null&limit=1`
    );
    const rows = rowRes.ok ? ((await rowRes.json()) as any[]) : [];
    const post = rows?.[0];
    if (!post) {
      return res.status(404).json({ success: false, error: 'News article not found.' });
    }

    if (post.status !== 'APPROVED') {
      // Allow ONLY Admin or Owner to preview unapproved items
      const adminCheck = verifyAdminActor(req);
      const creatorActor = extractNewsCreatorActor(req);
      const userActor = extractAuthUser(req);
      const isOwner =
        (creatorActor && post.creator_id === creatorActor.creatorId) ||
        (userActor && post.user_id === userActor.id);

      if (!adminCheck.authorized && !isOwner) {
        return res.status(404).json({ success: false, error: 'News article not found.' });
      }
      return res.json({
        success: true,
        post: adminCheck.authorized ? formatPrivateNewsPost(post) : formatPublicNewsPost(post)
      });
    }

    return res.json({
      success: true,
      post: formatPublicNewsPost(post)
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message || 'Failed to fetch news item' });
  }
});
