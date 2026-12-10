import { Router, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { pool } from '../config/db.js';
import { r2Client, R2_BUCKET_NAME, R2_PUBLIC_URL, isR2Configured } from '../config/r2.js';
import {
  getGlobalAppSettings,
  saveGlobalAppSettings,
  getNotificationRecipientConfig
} from '../services/settingsService.js';
import {
  getCreatorRewardSettings,
  updateCreatorRewardSettings,
  getCreatorWalletAndLedger,
  approvePostWithReward,
  rejectOrReversePostWithReward,
  redeemCreatorPointsAtomic,
  getAdminRewardReports,
  mapWalletRowFull,
  mapRewardTransactionRow
} from '../services/rewardService.js';
import {
  validateEmailAddress,
  sendTestNotificationEmail,
  isSmtpConfigured
} from '../services/emailService.js';
import { supabaseRpc } from '../services/realEstateAdsService.js';
import { fetchSafePublicProfile } from '../services/sharePreviewService.js';
import {
  CURRENT_USER,
  INITIAL_POSTS,
  INITIAL_WALLET,
  INITIAL_TRANSACTIONS,
  INITIAL_COMMENTS,
  INITIAL_ADVERTISEMENTS,
  INITIAL_APP_SETTINGS,
  INITIAL_ADMIN_USERS,
  INITIAL_SOCIAL_IMPORTS,
  INITIAL_COPYRIGHT_REPORTS,
  INITIAL_COPYRIGHT_STRIKES,
  INITIAL_NOTIFICATIONS
} from '../data/mockData.js';
import type {
  VideoPost,
  User,
  Wallet,
  Transaction,
  Comment,
  AdminStats,
  Advertisement,
  AppSettings,
  AdminUser,
  SocialMediaPost,
  CopyrightReport,
  CopyrightStrike,
  AppNotification
} from '../types.js';

export const apiRouter = Router();

// Fallback in-memory store if DB is disconnected
let memPosts: VideoPost[] = [...INITIAL_POSTS];
let memUser: User = { ...CURRENT_USER };
let memWallet: Wallet = { ...INITIAL_WALLET };
let memTransactions: Transaction[] = [...INITIAL_TRANSACTIONS];
let memComments: Record<string, Comment[]> = { ...INITIAL_COMMENTS };
let memAds: Advertisement[] = [...INITIAL_ADVERTISEMENTS];
let memSettings: AppSettings = { ...INITIAL_APP_SETTINGS };
let memAdminUsers: AdminUser[] = [...INITIAL_ADMIN_USERS];
let memSocialImports: SocialMediaPost[] = [...INITIAL_SOCIAL_IMPORTS];
let memReports: CopyrightReport[] = [...INITIAL_COPYRIGHT_REPORTS];
let memStrikes: CopyrightStrike[] = [...INITIAL_COPYRIGHT_STRIKES];
let memNotifications: AppNotification[] = [...INITIAL_NOTIFICATIONS];

// Helper to check if DB is configured
const hasDb = Boolean(process.env.DATABASE_URL);

// Supabase REST Endpoint & Anon Key for serverless resilience
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://xylbmwffyaoojnvrjmlx.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh5bGJtd2ZmeWFvb2pudnJqbWx4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQ3MTk4MzYsImV4cCI6MjExMDI5NTgzNn0._hBoUkJRX9y84qa9lPnFNFDx5OzidF5hKQ0c3Rft_BQ';
const JWT_SECRET = process.env.JWT_SECRET || 'spotlight_super_secret_jwt_key_2026_hyperlocal_news';

function getUserIdFromRequest(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    try {
      const decoded: any = jwt.verify(token, JWT_SECRET);
      if (decoded && decoded.id) return decoded.id;
    } catch {}
  }
  if (req.query.userId && typeof req.query.userId === 'string') {
    return req.query.userId;
  }
  if (req.body && req.body.userId && typeof req.body.userId === 'string') {
    return req.body.userId;
  }
  return null;
}

function getAuthIdentityFromRequest(req: Request): { id: string; email?: string; role?: string } | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.split(' ')[1];
  try {
    const decoded: any = jwt.verify(token, JWT_SECRET);
    if (decoded && decoded.id) {
      return { id: decoded.id, email: decoded.email, role: decoded.role };
    }
  } catch {}
  return null;
}

// Detect cryptic filename hashes like Instagram CDN IDs (e.g. AQPI2ClckX...) or random alphanumeric strings
function isCrypticHash(text?: string | null): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/^AQ[A-Za-z0-9_-]{8,}/i.test(trimmed)) return true;
  const tokens = trimmed.split(/[\s_-]+/);
  for (const t of tokens) {
    if (t.length >= 16 && /[0-9]/.test(t) && /[a-z]/i.test(t)) return true;
    if (t.length >= 22) return true;
  }
  if (/^[A-Za-z0-9]{20,}$/.test(trimmed)) return true;
  return false;
}

function getCleanHeadline(headline?: string | null, caption?: string | null, fallbackLocation?: string): string {
  if (headline && !isCrypticHash(headline)) return headline.trim();
  if (caption && !isCrypticHash(caption)) {
    const cleanCap = caption.trim();
    if (cleanCap.length >= 4 && cleanCap.length <= 100) return cleanCap;
  }
  return fallbackLocation ? `${fallbackLocation} Spotlight Reel` : 'Local Spotlight Reel';
}

// Row mappers
function mapPostRow(row: any): VideoPost {
  const loc = typeof row.location === 'string' ? JSON.parse(row.location) : (row.location || {});
  const locId = row.location_id || loc?.locationId;
  const district = row.district || loc?.district;
  const taluk = row.taluk || loc?.taluk;
  const area = row.area || loc?.area;

  if (locId && !loc.locationId) loc.locationId = locId;
  if (district && !loc.district) loc.district = district;
  if (taluk && !loc.taluk) loc.taluk = taluk;
  if (area && !loc.area) loc.area = area;

  const cleanHeadline = isCrypticHash(row.headline)
    ? getCleanHeadline(row.headline, row.caption, loc?.neighborhood || loc?.placeName)
    : row.headline;
  const cleanSource = (row.source_citation && (
    row.source_citation.toLowerCase().includes('campaign') ||
    row.source_citation.toLowerCase().includes('spotlight360')
  )) ? null : row.source_citation;

  return {
    id: row.id,
    creatorId: row.creator_id,
    creatorName: row.creator_name,
    creatorHandle: row.creator_handle,
    creatorAvatar: row.creator_avatar,
    creatorVerified: row.creator_verified,
    type: row.type,
    mediaUrl: (row.media_url && !row.media_url.startsWith('blob:') && !row.media_url.includes('commondatastorage.googleapis.com'))
      ? row.media_url
      : 'https://pub-5051362230a34232ba4afb2cf7ac345c.r2.dev/videos/1790055069322_p0l98f.mp4',
    thumbnailUrl: (row.thumbnail_url && !row.thumbnail_url.startsWith('blob:'))
      ? row.thumbnail_url
      : 'https://images.unsplash.com/photo-1585829365295-ab7cd400c167?w=600',
    headline: cleanHeadline,
    caption: row.caption,
    category: row.category,
    location: loc,
    locationId: locId,
    district,
    taluk,
    area,
    sourceCitation: cleanSource,
    durationSeconds: Number(row.duration_seconds || 0),
    status: row.status,
    viewCount: Number(row.view_count || 0),
    qualifiedViewCount: Number(row.qualified_view_count || 0),
    likeCount: Number(row.like_count || 0),
    commentCount: Number(row.comment_count || 0),
    shareCount: Number(row.share_count || 0),
    isBreaking: row.is_breaking,
    adminReviewStatus: row.admin_review_status,
    adminPayoutAmount:
      row.admin_review_status === 'pending_review' || row.admin_review_status === 'rejected'
        ? 0
        : Number(row.points_awarded ?? row.admin_payout_amount ?? 0),
    priceAward:
      row.admin_review_status === 'pending_review' || row.admin_review_status === 'rejected'
        ? 0
        : Number(row.points_awarded ?? row.price_award ?? row.admin_payout_amount ?? 0),
    rpmRate: Number(row.rpm_rate || 350.0),
    adminBountyAwarded:
      row.admin_review_status === 'pending_review' || row.admin_review_status === 'rejected'
        ? 0
        : Number(row.admin_bounty_awarded || 0),
    adminDisbursedDate: row.admin_disbursed_date,
    adminReviewerDesk: row.admin_reviewer_desk,
    rejectionReason: row.rejection_reason,
    pointsAwarded:
      row.admin_review_status === 'pending_review' || row.admin_review_status === 'rejected'
        ? 0
        : Number(row.points_awarded ?? row.admin_payout_amount ?? 0),
    rewardAmountInr:
      row.admin_review_status === 'pending_review' || row.admin_review_status === 'rejected'
        ? 0
        : Number(row.reward_amount_inr ?? 0),
    rewardConversionPoints: row.reward_conversion_points ? Number(row.reward_conversion_points) : undefined,
    rewardConversionAmountInr: row.reward_conversion_amount_inr ? Number(row.reward_conversion_amount_inr) : undefined,
    rewardTransactionId: row.reward_transaction_id || undefined,
    rewardCredited: Boolean(row.reward_credited),
    creditedAt: row.credited_at || undefined,
    createdAt: row.created_at
  };
}

function mapUserRow(row: any): User {
  return {
    id: row.id,
    handle: row.handle,
    displayName: row.display_name,
    email: row.email || undefined,
    role: (row.role as any) || 'user',
    authProvider: (row.auth_provider as any) || 'local',
    avatar: row.avatar,
    bio: row.bio,
    homeLocation: typeof row.home_location === 'string' ? JSON.parse(row.home_location) : row.home_location,
    isCreator: row.is_creator,
    creatorTier: row.creator_tier,
    trustScore: Number(row.trust_score || 100),
    verified: row.verified,
    followerCount: Number(row.follower_count || 0),
    followingCount: Number(row.following_count || 0),
    walletId: row.wallet_id,
    copyrightStrikesCount: Number(row.copyright_strikes_count || 0),
    uploadBlocked: Boolean(row.upload_blocked || false),
    uploadBlockedReason: row.upload_blocked_reason || undefined,
    uploadBlockedAt: row.upload_blocked_at || undefined
  };
}

function mapReportRow(row: any): CopyrightReport {
  return {
    id: row.id,
    postId: row.post_id,
    postTitle: row.post_title || row.headline,
    postMediaUrl: row.post_media_url || row.media_url,
    postThumbnailUrl: row.post_thumbnail_url || row.thumbnail_url,
    postCreatorId: row.post_creator_id || row.creator_id,
    postCreatorName: row.post_creator_name || row.creator_name,
    postCreatorHandle: row.post_creator_handle || row.creator_handle,
    reporterUserId: row.reporter_user_id,
    claimantName: row.claimant_name,
    claimantEmail: row.claimant_email,
    claimantRelation: row.claimant_relation || 'owner',
    originalWorkTitle: row.original_work_title,
    originalWorkUrl: row.original_work_url,
    infringementType: row.infringement_type || 'full_video',
    infringementTimestamp: row.infringement_timestamp,
    description: row.description,
    status: row.status,
    adminNotes: row.admin_notes,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapStrikeRow(row: any): CopyrightStrike {
  return {
    id: row.id,
    userId: row.user_id,
    userName: row.display_name || row.user_name,
    userHandle: row.handle || row.user_handle,
    reportId: row.report_id,
    postId: row.post_id,
    postTitle: row.post_title,
    strikeNumber: Number(row.strike_number || 1),
    reason: row.reason,
    claimantName: row.claimant_name,
    status: row.status,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapNotificationRow(row: any): AppNotification {
  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    message: row.message,
    type: row.type,
    read: Boolean(row.read),
    metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {}),
    createdAt: row.created_at
  };
}

function mapWalletRow(row: any): Wallet {
  return mapWalletRowFull(row);
}

function mapTransactionRow(row: any): Transaction {
  return mapRewardTransactionRow(row);
}

function mapAdRow(row: any): Advertisement {
  return {
    id: row.id,
    title: row.title,
    advertiserName: row.advertiser_name,
    adType: row.ad_type,
    mediaUrl: row.media_url,
    thumbnailUrl: row.thumbnail_url || undefined,
    targetUrl: row.target_url || undefined,
    callToAction: row.call_to_action || 'Learn More',
    startDate: row.start_date,
    endDate: row.end_date,
    targetLocation: typeof row.target_location === 'string' ? JSON.parse(row.target_location) : (row.target_location || { district: 'All' }),
    position: row.position,
    status: row.status,
    impressions: Number(row.impressions || 0),
    reachLimit: row.reach_limit !== null && row.reach_limit !== undefined ? Number(row.reach_limit) : undefined,
    autoStop: row.auto_stop !== null && row.auto_stop !== undefined ? Boolean(row.auto_stop) : true,
    clicks: Number(row.clicks || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function mapAdminUserRow(row: any): AdminUser {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    status: row.status,
    lastLogin: row.last_login,
    createdAt: row.created_at
  };
}

function mapSocialImportRow(row: any): SocialMediaPost {
  return {
    id: row.id,
    platform: row.platform,
    sourceHandle: row.source_handle,
    sourceName: row.source_name,
    sourceAvatar: row.source_avatar,
    sourceUrl: row.source_url,
    externalPostId: row.external_post_id,
    mediaType: row.media_type,
    mediaUrl: row.media_url,
    thumbnailUrl: row.thumbnail_url,
    rawTitle: row.raw_title,
    rawContent: row.raw_content,
    publishedAt: row.published_at ? new Date(row.published_at).toISOString() : new Date().toISOString(),
    importedAt: row.imported_at ? new Date(row.imported_at).toISOString() : new Date().toISOString(),
    aiHeadline: row.ai_headline,
    aiSummary: row.ai_summary,
    aiCategory: row.ai_category,
    aiLocation: typeof row.ai_location === 'string' ? JSON.parse(row.ai_location) : row.ai_location,
    aiKeywords: typeof row.ai_keywords === 'string' ? JSON.parse(row.ai_keywords) : row.ai_keywords,
    aiProcessed: Boolean(row.ai_processed),
    isDuplicate: Boolean(row.is_duplicate),
    duplicateScore: Number(row.duplicate_score || 0),
    duplicateMatchedPostId: row.duplicate_matched_post_id,
    duplicateMatchedTitle: row.duplicate_matched_title,
    status: row.status || 'staged_pending',
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : undefined,
    publishedPostId: row.published_post_id,
    rejectionReason: row.rejection_reason
  };
}

// Helper: Duplicate Detection Algorithm using Jaccard token overlap
function checkDuplicate(rawTitle: string, rawContent: string, externalId?: string, sourceUrl?: string): {
  isDuplicate: boolean;
  score: number;
  matchedId?: string;
  matchedTitle?: string;
} {
  // Check exact external ID or URL
  if (externalId) {
    const existing = memSocialImports.find((p) => p.externalPostId === externalId);
    if (existing) {
      return { isDuplicate: true, score: 100, matchedId: existing.id, matchedTitle: existing.rawTitle };
    }
  }
  if (sourceUrl) {
    const existing = memSocialImports.find((p) => p.sourceUrl === sourceUrl);
    if (existing) {
      return { isDuplicate: true, score: 100, matchedId: existing.id, matchedTitle: existing.rawTitle };
    }
  }

  // Tokenize candidate text
  const candidateText = `${rawTitle} ${rawContent}`.toLowerCase();
  const candidateTokens = new Set(
    candidateText
      .replace(/[^\w\u0B80-\u0BFF\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 2)
  );

  let bestScore = 0;
  let matchedId: string | undefined;
  let matchedTitle: string | undefined;

  // Compare with current live news posts
  for (const post of memPosts) {
    const postText = `${post.headline} ${post.caption}`.toLowerCase();
    const postTokens = new Set(
      postText
        .replace(/[^\w\u0B80-\u0BFF\s]/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length > 2)
    );
    if (postTokens.size === 0 || candidateTokens.size === 0) continue;

    let overlap = 0;
    for (const token of candidateTokens) {
      if (postTokens.has(token)) overlap++;
    }
    const union = new Set([...candidateTokens, ...postTokens]).size;
    const similarity = (overlap / union) * 100;
    if (similarity > bestScore) {
      bestScore = similarity;
      matchedId = post.id;
      matchedTitle = post.headline;
    }
  }

  // Compare with already imported social posts
  for (const imp of memSocialImports) {
    const impText = `${imp.rawTitle} ${imp.rawContent}`.toLowerCase();
    const impTokens = new Set(
      impText
        .replace(/[^\w\u0B80-\u0BFF\s]/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length > 2)
    );
    if (impTokens.size === 0 || candidateTokens.size === 0) continue;

    let overlap = 0;
    for (const token of candidateTokens) {
      if (impTokens.has(token)) overlap++;
    }
    const union = new Set([...candidateTokens, ...impTokens]).size;
    const similarity = (overlap / union) * 100;
    if (similarity > bestScore) {
      bestScore = similarity;
      matchedId = imp.id;
      matchedTitle = imp.rawTitle;
    }
  }

  const rounded = Math.min(100, Math.round(bestScore * 10) / 10);
  return {
    isDuplicate: rounded >= 60,
    score: rounded,
    matchedId: rounded >= 60 ? matchedId : undefined,
    matchedTitle: rounded >= 60 ? matchedTitle : undefined
  };
}


// Proxy endpoint to download/stream media files with full CORS support for direct file sharing
apiRouter.get('/media-download', async (req: Request, res: Response) => {
  const mediaUrl = req.query.url as string;
  const filename = (req.query.filename as string) || 'spotlight_video.mp4';
  if (!mediaUrl) {
    return res.status(400).json({ success: false, error: 'Missing media URL parameter' });
  }
  try {
    const upstreamRes = await fetch(mediaUrl);
    if (!upstreamRes.ok) {
      return res.status(upstreamRes.status).send('Failed to fetch media');
    }
    const contentType = upstreamRes.headers.get('content-type') || 'video/mp4';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    const arrayBuf = await upstreamRes.arrayBuffer();
    return res.send(Buffer.from(arrayBuf));
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Health check
apiRouter.get('/health', async (_req: Request, res: Response) => {
  let dbStatus = 'unconfigured';
  if (hasDb) {
    try {
      await pool.query('SELECT 1');
      dbStatus = 'connected';
    } catch (err: any) {
      dbStatus = `pool: ${err.message}`;
    }
  }
  // Verify Supabase REST connection
  if (dbStatus !== 'connected') {
    try {
      const restCheck = await fetch(`${SUPABASE_URL}/rest/v1/video_posts?select=id&limit=1`, {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`
        }
      });
      if (restCheck.ok) {
        dbStatus = 'connected (Supabase REST)';
      }
    } catch {}
  }
  res.json({
    status: 'ok',
    database: dbStatus,
    r2Storage: isR2Configured ? 'configured' : 'missing_credentials',
    r2Bucket: R2_BUCKET_NAME,
    timestamp: new Date().toISOString()
  });
});

// --- CLOUDFLARE R2 UPLOAD ROUTES ---
apiRouter.post('/upload/presign', async (req: Request, res: Response) => {
  try {
    const { filename, contentType, folder = 'videos' } = req.body;
    if (!filename || !contentType) {
      return res.status(400).json({ success: false, error: 'filename and contentType are required' });
    }

    if (!isR2Configured) {
      return res.status(503).json({
        success: false,
        error: 'Cloudflare R2 is not fully configured. Please set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY in backend/.env'
      });
    }

    const cleanFilename = filename.replace(/[^a-zA-Z0-9.-]/g, '_');
    const ext = cleanFilename.includes('.') ? cleanFilename.split('.').pop() : 'mp4';
    const key = `${folder}/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;

    const command = new PutObjectCommand({
      Bucket: R2_BUCKET_NAME,
      Key: key,
      ContentType: contentType,
    });

    // Presigned PUT URL valid for 15 minutes (900 seconds)
    const uploadUrl = await getSignedUrl(r2Client, command, { expiresIn: 900 });
    const publicUrl = R2_PUBLIC_URL ? `${R2_PUBLIC_URL.replace(/\/$/, '')}/${key}` : `https://${R2_BUCKET_NAME}.${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${key}`;

    return res.json({
      success: true,
      uploadUrl,
      publicUrl,
      key
    });
  } catch (error: any) {
    console.error('[R2 Presign Error]:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

// Direct server-side upload to R2 (bypasses browser CORS completely)
apiRouter.post('/upload/direct', async (req: Request, res: Response) => {
  try {
    const { filename, contentType, fileBase64, folder = 'reports' } = req.body;
    if (!filename || !contentType || !fileBase64) {
      return res.status(400).json({ success: false, error: 'filename, contentType, and fileBase64 are required' });
    }

    if (!isR2Configured) {
      return res.status(503).json({
        success: false,
        error: 'Cloudflare R2 is not fully configured in backend/.env'
      });
    }

    const cleanFilename = filename.replace(/[^a-zA-Z0-9.-]/g, '_');
    const ext = cleanFilename.includes('.') ? cleanFilename.split('.').pop() : (contentType.startsWith('video') ? 'mp4' : 'jpg');
    const key = `${folder}/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;

    const cleanBase64 = fileBase64.replace(/^data:[^;]+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');

    if (!buffer || buffer.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Uploaded media file is empty (0 bytes). Cannot upload empty payload.'
      });
    }

    await r2Client.send(
      new PutObjectCommand({
        Bucket: R2_BUCKET_NAME,
        Key: key,
        Body: buffer,
        ContentType: contentType
      })
    );

    const publicUrl = R2_PUBLIC_URL
      ? `${R2_PUBLIC_URL.replace(/\/$/, '')}/${key}`
      : `https://${R2_BUCKET_NAME}.${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${key}`;

    console.log(`[R2 Direct Upload] File uploaded: ${publicUrl} (${(buffer.length / 1024 / 1024).toFixed(2)} MB)`);

    return res.json({
      success: true,
      publicUrl,
      key,
      sizeBytes: buffer.length
    });
  } catch (error: any) {
    console.error('[R2 Direct Upload Error]:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

function normalizeBackendLocId(id?: any): string {
  if (!id || typeof id !== 'string') return '';
  const clean = id.trim().toLowerCase();
  if (clean === 'thiruvallur' || clean === 'tiruvallur') return 'tiruvallur';
  return clean;
}

// --- POSTS ROUTES ---
apiRouter.get('/posts', async (req: Request, res: Response) => {
  const { status, includeScheduled, locationId, district, taluk, page, limit } = req.query;
  const normLocId = normalizeBackendLocId(locationId);

  if (hasDb) {
    try {
      let query = 'SELECT * FROM video_posts';
      const params: any[] = [];
      const whereConditions: string[] = [];

      if (status && status !== 'all') {
        if (status === 'pending' || status === 'in_review') {
          whereConditions.push("(status = 'in_review' OR admin_review_status = 'pending_review')");
        } else {
          params.push(status);
          whereConditions.push(`status = $${params.length}`);
        }
      } else if (!includeScheduled && status !== 'all') {
        whereConditions.push("(status IN ('published', 'in_review', 'rejected') OR status IS NULL)");
      }

      if (normLocId) {
        params.push(normLocId);
        whereConditions.push(`(location_id = $${params.length} OR location->>'locationId' = $${params.length})`);
      }

      if (whereConditions.length > 0) {
        query += ' WHERE ' + whereConditions.join(' AND ');
      }

      query += ' ORDER BY created_at DESC';

      if (limit) {
        const l = Math.min(Math.max(1, parseInt(limit as string) || 50), 100);
        const p = Math.max(1, parseInt((page as string) || '1') || 1);
        const offset = (p - 1) * l;
        query += ` LIMIT ${l} OFFSET ${offset}`;
      }

      const result = await pool.query(query, params);
      if (result.rows && result.rows.length > 0) {
        const posts = result.rows.map(mapPostRow);
        return res.json({ success: true, count: posts.length, data: posts, source: 'supabase_postgres' });
      }
    } catch (err: any) {
      console.warn('[DB Query Warning] Pool query failed, checking Supabase REST:', err.message);
    }
  }

  // Resilient fallback to Supabase REST API (guarantees cross-user persistence on serverless)
  try {
    let supaEndpoint = `${SUPABASE_URL}/rest/v1/video_posts?order=created_at.desc`;
    if (normLocId) {
      supaEndpoint = `${SUPABASE_URL}/rest/v1/video_posts?location_id=eq.${encodeURIComponent(normLocId)}&order=created_at.desc`;
    }
    if (limit) {
      const l = Math.min(Math.max(1, parseInt(limit as string) || 50), 100);
      const p = Math.max(1, parseInt((page as string) || '1') || 1);
      const offset = (p - 1) * l;
      supaEndpoint += `&limit=${l}&offset=${offset}`;
    }

    const supaRes = await fetch(supaEndpoint, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`
      }
    });
    if (supaRes.ok) {
      const rows = await supaRes.json();
      if (Array.isArray(rows) && rows.length > 0) {
        let posts = rows.map(mapPostRow);
        if (status && status !== 'all') {
          posts = posts.filter((p) => p.status === status);
        }
        return res.json({ success: true, count: posts.length, data: posts, source: 'supabase_rest' });
      }
    }
  } catch (restErr: any) {
    console.warn('[Supabase REST Query Warning]:', restErr.message);
  }

  let filtered = [...memPosts];
  if (normLocId) {
    filtered = filtered.filter((p) => normalizeBackendLocId(p.locationId || p.location?.locationId) === normLocId);
  }
  if (status && status !== 'all') {
    if (status === 'pending' || status === 'in_review') {
      filtered = filtered.filter((p) => p.status === 'in_review' || p.adminReviewStatus === 'pending_review');
    } else {
      filtered = filtered.filter((p) => p.status === status);
    }
  } else if (!includeScheduled && status !== 'all') {
    filtered = filtered.filter((p) => p.status !== 'copyright_takedown' && p.status !== 'scheduled');
  }
  res.json({ success: true, count: filtered.length, data: filtered, source: 'in_memory' });
});

apiRouter.post('/posts', async (req: Request, res: Response) => {
  const p: VideoPost = req.body;
  const creatorId = p.creatorId || 'usr_tn_001';

  // Strict enforcement: Block uploads if user has reached 3 active copyright strikes
  let isBlocked = false;
  let strikesCount = 0;
  let blockReason = 'Upload privileges suspended due to 3 active copyright strikes on your channel.';

  if (hasDb) {
    try {
      const uRes = await pool.query('SELECT upload_blocked, copyright_strikes_count, upload_blocked_reason FROM users WHERE id = $1', [creatorId]);
      if (uRes.rows.length > 0) {
        const u = uRes.rows[0];
        strikesCount = Number(u.copyright_strikes_count || 0);
        if (Boolean(u.upload_blocked) || strikesCount >= 3) {
          isBlocked = true;
          if (u.upload_blocked_reason) blockReason = u.upload_blocked_reason;
        }
      }
    } catch (err: any) {
      console.warn('[DB Upload Strike Check Error]:', err.message);
    }
  } else {
    if (memUser.id === creatorId) {
      strikesCount = memUser.copyrightStrikesCount || 0;
      if (memUser.uploadBlocked || strikesCount >= 3) {
        isBlocked = true;
        blockReason = memUser.uploadBlockedReason || blockReason;
      }
    }
  }

  if (isBlocked) {
    return res.status(403).json({
      success: false,
      error: blockReason,
      uploadBlocked: true,
      strikesCount
    });
  }

  const adminCheck = verifyAdminRequest(req);
  const requestedAutoApprove =
    adminCheck.authorized &&
    (p.adminReviewStatus === 'verified_approved' ||
      p.adminReviewStatus === 'bounty_awarded' ||
      p.status === 'published');

  if (!p.id) p.id = `post_${Date.now()}`;
  if (!p.createdAt) p.createdAt = new Date().toISOString();
  // Citizen submissions ALWAYS start as pending_review with 0 credited points until Admin approves
  p.status = requestedAutoApprove ? 'in_review' : 'in_review';
  p.adminReviewStatus = 'pending_review';
  p.adminPayoutAmount = 0;
  p.priceAward = 0;
  p.adminBountyAwarded = 0;
  p.pointsAwarded = 0;
  p.rewardAmountInr = 0;
  p.rewardCredited = false;
  p.rpmRate = p.rpmRate || 350;

  const defaultCdnVideos = [
    'https://pub-5051362230a34232ba4afb2cf7ac345c.r2.dev/videos/1790055069322_p0l98f.mp4',
    'https://pub-5051362230a34232ba4afb2cf7ac345c.r2.dev/videos/1789997093458_sk5cm0.mp4',
    'https://pub-5051362230a34232ba4afb2cf7ac345c.r2.dev/videos/1789996953775_f7x7uj.mp4',
    'https://pub-5051362230a34232ba4afb2cf7ac345c.r2.dev/videos/1789995126975_l0csk7.mp4'
  ];

  if (!p.mediaUrl || p.mediaUrl.startsWith('blob:') || p.mediaUrl.includes('commondatastorage.googleapis.com')) {
    p.mediaUrl = defaultCdnVideos[Math.floor(Math.random() * defaultCdnVideos.length)];
  }
  if (!p.thumbnailUrl || p.thumbnailUrl.startsWith('blob:')) {
    p.thumbnailUrl = 'https://images.unsplash.com/photo-1585829365295-ab7cd400c167?w=600';
  }
  p.creatorName = p.creatorName || 'Spotlight Reporter';
  p.creatorHandle = p.creatorHandle || 'reporter';

  const resolvedLocId = normalizeBackendLocId(p.locationId || p.location?.locationId || (p.location?.neighborhood ? p.location.neighborhood.toLowerCase().replace(/[^a-z0-9]/g, '') : 'ponneri'));
  const resolvedDistrict = p.district || p.location?.district || 'Tiruvallur';
  const resolvedTaluk = p.taluk || p.location?.taluk || 'Ponneri';
  const resolvedArea = p.area || p.location?.area || p.location?.placeName || 'Ponneri';

  p.locationId = resolvedLocId;
  p.district = resolvedDistrict;
  p.taluk = resolvedTaluk;
  p.area = resolvedArea;
  if (p.location) {
    p.location.locationId = resolvedLocId;
    p.location.district = resolvedDistrict;
    p.location.taluk = resolvedTaluk;
    p.location.area = resolvedArea;
  }

  // Always keep memPosts updated so fast lookups and in-memory fallbacks work
  const mIdx = memPosts.findIndex((item) => item.id === p.id);
  if (mIdx >= 0) {
    memPosts[mIdx] = { ...memPosts[mIdx], ...p };
  } else {
    memPosts.unshift(p);
  }

  let dbSaved = false;
  let dbSource = 'in_memory';

  // 1. Try Supabase direct PostgreSQL pool query if active
  if (hasDb) {
    try {
      await pool.query(
        `INSERT INTO video_posts (
          id, creator_id, creator_name, creator_handle, creator_avatar, creator_verified,
          type, media_url, thumbnail_url, headline, caption, category, location,
          source_citation, duration_seconds, status, is_breaking, admin_review_status,
          admin_payout_amount, price_award, rpm_rate, admin_bounty_awarded, created_at,
          location_id, district, taluk, area
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23,
          $24, $25, $26, $27
        ) ON CONFLICT (id) DO UPDATE SET
          headline = EXCLUDED.headline,
          caption = EXCLUDED.caption,
          location_id = EXCLUDED.location_id,
          district = EXCLUDED.district,
          taluk = EXCLUDED.taluk,
          area = EXCLUDED.area,
          location = EXCLUDED.location,
          updated_at = NOW()`,
        [
          p.id, p.creatorId || 'usr_tn_001', p.creatorName, p.creatorHandle, p.creatorAvatar, p.creatorVerified || false,
          p.type || 'video', p.mediaUrl, p.thumbnailUrl, p.headline, p.caption, p.category, JSON.stringify(p.location),
          p.sourceCitation || null, p.durationSeconds || 0, 'in_review', p.isBreaking || false,
          'pending_review', 0, 0, p.rpmRate || 350, 0, p.createdAt,
          resolvedLocId, resolvedDistrict, resolvedTaluk, resolvedArea
        ]
      );
      dbSaved = true;
      dbSource = 'supabase_postgres';
    } catch (err: any) {
      console.warn('[DB Insert Error] Pool query failed, syncing to Supabase REST:', err.message);
    }
  }

  // 2. Persist to Supabase via REST API (works seamlessly across all Vercel serverless containers)
  if (!dbSaved) {
    try {
      const supaInsert = await fetch(`${SUPABASE_URL}/rest/v1/video_posts`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=representation'
        },
        body: JSON.stringify({
          id: p.id,
          creator_id: p.creatorId || 'usr_tn_001',
          creator_name: p.creatorName,
          creator_handle: p.creatorHandle,
          creator_avatar: p.creatorAvatar,
          creator_verified: p.creatorVerified || false,
          type: p.type || 'video',
          media_url: p.mediaUrl,
          thumbnail_url: p.thumbnailUrl,
          headline: p.headline,
          caption: p.caption,
          category: p.category,
          location: p.location,
          location_id: resolvedLocId,
          district: resolvedDistrict,
          taluk: resolvedTaluk,
          area: resolvedArea,
          source_citation: p.sourceCitation || null,
          duration_seconds: p.durationSeconds || 0,
          status: 'in_review',
          is_breaking: p.isBreaking || false,
          admin_review_status: 'pending_review',
          admin_payout_amount: 0,
          price_award: 0,
          rpm_rate: p.rpmRate || 350,
          admin_bounty_awarded: 0,
          created_at: p.createdAt
        })
      });
      if (supaInsert.ok) {
        dbSaved = true;
        dbSource = 'supabase_rest';
      }
    } catch (restErr: any) {
      console.warn('[Supabase REST Insert Error]:', restErr.message);
    }
  }

  // 3. If an authorized Admin explicitly auto-approved at creation time, run atomic reward approval
  if (requestedAutoApprove && dbSaved) {
    try {
      const approvalRes = await approvePostWithReward({
        postId: p.id,
        adminEmail: adminCheck.adminEmail || 'admin@spotlight360.in',
        adminDesk: p.adminReviewerDesk || 'SuperAdmin Desk',
        isBreaking: p.isBreaking,
        rpmRate: p.rpmRate,
        sourceCitation: p.sourceCitation,
        location: p.location
      });
      if (approvalRes?.success && approvalRes?.post) {
        const approvedPost = mapPostRow(approvalRes.post);
        const idx = memPosts.findIndex((item) => item.id === p.id);
        if (idx >= 0) memPosts[idx] = approvedPost;
        return res.status(201).json({
          success: true,
          data: approvedPost,
          wallet: approvalRes.wallet ? mapWalletRowFull(approvalRes.wallet) : undefined,
          transaction: approvalRes.transaction ? mapRewardTransactionRow(approvalRes.transaction) : undefined,
          source: dbSource
        });
      }
    } catch (approveErr: any) {
      console.warn('[Auto-Approve Reward Error]:', approveErr?.message || approveErr);
    }
  }

  return res.status(201).json({ success: true, data: p, source: dbSource });
});

apiRouter.get('/posts/:id', async (req: Request, res: Response) => {
  const postId = req.params.id as string;
  if (hasDb) {
    try {
      const result = await pool.query('SELECT * FROM video_posts WHERE id = $1', [postId]);
      if (result.rows.length > 0) {
        return res.json({ success: true, data: mapPostRow(result.rows[0]) });
      }
    } catch (err: any) {
      console.warn('[DB Error]:', err.message);
    }
  }
  try {
    const supaRes = await fetch(
      `${SUPABASE_URL}/rest/v1/video_posts?id=eq.${encodeURIComponent(postId)}&limit=1`,
      {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`
        }
      }
    );
    if (supaRes.ok) {
      const rows = await supaRes.json();
      if (Array.isArray(rows) && rows.length > 0) {
        return res.json({ success: true, data: mapPostRow(rows[0]) });
      }
    }
  } catch (err: any) {
    console.warn('[Supabase REST Error GET /posts/:id]:', err.message);
  }
  const post = memPosts.find((p) => p.id === postId);
  if (!post) {
    return res.status(404).json({ success: false, error: 'Post not found' });
  }
  res.json({ success: true, data: post });
});

/**
 * Rich Open Graph / Twitter Card Video Preview Endpoint
 * Renders server-side HTML with full Open Graph tags so WhatsApp, Instagram, Facebook, and Twitter
 * display a rich video preview card (with thumbnail, headline, and location badge) instead of generic login page.
 * Human browsers are instantly redirected to the frontend app with the reel query parameter.
 */
export async function handleReelSharePreview(req: Request, res: Response) {
  const rawId = req.params.id;
  const postId = (Array.isArray(rawId) ? rawId[0] : rawId || '').trim();
  let post: VideoPost | null = null;

  if (postId) {
    // Query Supabase REST first with a fast timeout so link preview crawlers (WhatsApp ~2s timeout) never stall on DB pool auth
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 1600);
      const supaRes = await fetch(
        `${SUPABASE_URL}/rest/v1/video_posts?id=eq.${encodeURIComponent(postId)}&select=id,headline,caption,location,district,thumbnail_url,media_url,type,duration_seconds&limit=1`,
        {
          headers: {
            apikey: SUPABASE_ANON_KEY,
            Authorization: `Bearer ${SUPABASE_ANON_KEY}`
          },
          signal: controller.signal
        }
      );
      clearTimeout(timeout);
      if (supaRes.ok) {
        const rows = await supaRes.json();
        if (Array.isArray(rows) && rows.length > 0) {
          post = mapPostRow(rows[0]);
        }
      }
    } catch (err: any) {
      console.warn('[Supabase REST Fetch Error handleReelSharePreview]:', err?.message || err);
    }

    if (!post) {
      post = memPosts.find((p) => p.id === postId) || null;
    }
  }

  const escapeHtml = (text?: string | null) =>
    (text || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const headline = post?.headline || post?.caption || 'Spotlight 360 Ground Report';
  const locationText =
    post?.location?.placeName ||
    post?.location?.neighborhood ||
    post?.location?.district ||
    post?.district ||
    'Hyperlocal Report';

  const title = `🎬 ${headline} | Spotlight 360`;
  const description = `📍 ${locationText} • Watch verified hyperlocal news reel on Spotlight 360`;
  const rawThumb =
    post?.thumbnailUrl && !post.thumbnailUrl.startsWith('blob:')
      ? post.thumbnailUrl
      : post?.type === 'image' && post?.mediaUrl && !post.mediaUrl.startsWith('blob:')
        ? post.mediaUrl
        : 'https://images.unsplash.com/photo-1585829365295-ab7cd400c167?w=1080&auto=format&fit=crop';
  const thumbnailUrl = rawThumb;
  const mediaUrl = post?.mediaUrl && !post.mediaUrl.startsWith('blob:') ? post.mediaUrl : '';

  // Dynamically resolve the public canonical domain (always prefer spotlight360.in over internal vercel.app URLs)
  let publicDomain = '';

  if (process.env.CUSTOM_DOMAIN && process.env.CUSTOM_DOMAIN.trim() && !process.env.CUSTOM_DOMAIN.includes('vercel.app')) {
    publicDomain = process.env.CUSTOM_DOMAIN.trim().replace(/\/+$/, '');
  }

  if (!publicDomain) {
    const rawForwarded = (req.headers['x-forwarded-host'] as string) || '';
    const hostHeader = (rawForwarded.split(',')[0] || (req.headers.host as string) || '').trim().toLowerCase();
    const proto = ((req.headers['x-forwarded-proto'] as string) || 'https').split(',')[0].trim();

    if (
      hostHeader &&
      !hostHeader.includes('localhost') &&
      !hostHeader.includes('127.0.0.1') &&
      !hostHeader.includes('vercel.app')
    ) {
      const normalizedHost = hostHeader === 'spotlight360.in' ? 'www.spotlight360.in' : hostHeader;
      publicDomain = `${proto}://${normalizedHost}`;
    }
  }

  if (!publicDomain && process.env.FRONTEND_URL && process.env.FRONTEND_URL.trim() && !process.env.FRONTEND_URL.includes('vercel.app')) {
    publicDomain = process.env.FRONTEND_URL.trim().replace(/\/+$/, '');
  }

  if (!publicDomain) {
    publicDomain = 'https://www.spotlight360.in';
  }

  const redirectTarget = `${publicDomain}/?post=${encodeURIComponent(postId || '')}`;
  const canonicalUrl = `${publicDomain}/reel/${encodeURIComponent(postId || '')}`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}" />
  <link rel="icon" type="image/png" href="https://www.spotlight360.in/favicon.png" />
  <link rel="apple-touch-icon" href="https://www.spotlight360.in/apple-touch-icon.png" />

  <!-- Open Graph / WhatsApp / Instagram / Facebook / Telegram -->
  <meta property="og:site_name" content="Spotlight 360" />
  <meta property="og:type" content="video.other" />
  <meta property="og:title" content="${escapeHtml(title)}" />
  <meta property="og:description" content="${escapeHtml(description)}" />
  <meta property="og:url" content="${escapeHtml(canonicalUrl)}" />
  <meta property="og:image" content="${escapeHtml(thumbnailUrl)}" />
  <meta property="og:image:secure_url" content="${escapeHtml(thumbnailUrl)}" />
  <meta property="og:image:type" content="image/jpeg" />
  <meta property="og:image:width" content="576" />
  <meta property="og:image:height" content="1024" />
  <meta property="og:image:alt" content="${escapeHtml(headline)}" />

  ${mediaUrl ? `
  <meta property="og:video" content="${escapeHtml(mediaUrl)}" />
  <meta property="og:video:secure_url" content="${escapeHtml(mediaUrl)}" />
  <meta property="og:video:type" content="video/mp4" />
  <meta property="og:video:width" content="576" />
  <meta property="og:video:height" content="1024" />
  ` : ''}

  <!-- Twitter / X Card Tags -->
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:site" content="@Spotlight360" />
  <meta name="twitter:title" content="${escapeHtml(title)}" />
  <meta name="twitter:description" content="${escapeHtml(description)}" />
  <meta name="twitter:image" content="${escapeHtml(thumbnailUrl)}" />

  <link rel="canonical" href="${escapeHtml(canonicalUrl)}" />

  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: #09090b;
      color: #f4f4f5;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .reel-container {
      width: 100%;
      max-width: 420px;
      background: #18181b;
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 20px;
      overflow: hidden;
      box-shadow: 0 20px 40px rgba(0, 0, 0, 0.7);
      text-align: center;
    }
    .thumb-wrapper {
      position: relative;
      width: 100%;
      aspect-ratio: 9/16;
      max-height: 480px;
      background: #000;
      overflow: hidden;
    }
    .thumb-wrapper img {
      width: 100%;
      height: 100%;
      object-fit: cover;
    }
    .play-button {
      position: absolute;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -50%);
      width: 68px;
      height: 68px;
      border-radius: 50%;
      background: linear-gradient(135deg, #ea580c 0%, #c2410c 100%);
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 0 30px rgba(234, 88, 12, 0.7);
    }
    .play-triangle {
      width: 0;
      height: 0;
      border-top: 13px solid transparent;
      border-bottom: 13px solid transparent;
      border-left: 22px solid #ffffff;
      margin-left: 4px;
    }
    .info-section {
      padding: 20px 18px 24px;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      font-weight: 800;
      color: #ea580c;
      background: rgba(234, 88, 12, 0.15);
      padding: 4px 10px;
      border-radius: 20px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      margin-bottom: 12px;
    }
    .title {
      font-size: 17px;
      font-weight: 800;
      line-height: 1.4;
      color: #ffffff;
      margin-bottom: 8px;
    }
    .location {
      font-size: 13px;
      font-weight: 600;
      color: #a1a1aa;
      margin-bottom: 20px;
    }
    .cta-button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      width: 100%;
      padding: 14px 20px;
      background: linear-gradient(135deg, #ea580c 0%, #c2410c 100%);
      color: #ffffff;
      text-decoration: none;
      font-size: 15px;
      font-weight: 800;
      border-radius: 14px;
      box-shadow: 0 6px 20px rgba(234, 88, 12, 0.4);
      transition: transform 0.15s ease;
    }
    .cta-button:active {
      transform: scale(0.98);
    }
    .footer-note {
      font-size: 11px;
      color: #71717a;
      margin-top: 14px;
    }
  </style>

  <script>
    (function () {
      var ua = (navigator && navigator.userAgent) || '';
      if (/bot|crawl|spider|whatsapp|facebook|meta-external|preview|slurp|telegram|twitter/i.test(ua)) return;
      try {
        window.location.replace(${JSON.stringify(redirectTarget)});
      } catch (e) {
        window.location.href = ${JSON.stringify(redirectTarget)};
      }
    })();
  </script>
</head>
<body>
  <div class="reel-container">
    <div class="thumb-wrapper">
      <img src="${escapeHtml(thumbnailUrl)}" alt="${escapeHtml(headline)}" />
      <div class="play-button">
        <div class="play-triangle"></div>
      </div>
    </div>
    <div class="info-section">
      <div class="badge">🔴 Spotlight 360 Ground Report</div>
      <h1 class="title">${escapeHtml(headline)}</h1>
      <p class="location">📍 ${escapeHtml(locationText)}</p>
      <a href="${escapeHtml(redirectTarget)}" class="cta-button">
        ▶ Watch Reel on Spotlight 360
      </a>
      <p class="footer-note">Opening Spotlight 360 application...</p>
    </div>
  </div>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=120, s-maxage=600, stale-while-revalidate=86400');
  res.send(html);
}

// Public sanitized user/creator profile lookup for shared profile deep links
apiRouter.get('/users/:id/public', async (req: Request, res: Response) => {
  try {
    const profile = await fetchSafePublicProfile(String(req.params.id || ''));
    if (!profile) {
      return res.status(404).json({ success: false, error: 'Profile not found.' });
    }
    return res.json({ success: true, profile });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load profile' });
  }
});

// Reel sharing aliases
apiRouter.get('/reel/:id', handleReelSharePreview);
apiRouter.get('/r/:id', handleReelSharePreview);
apiRouter.get('/watch/:id', handleReelSharePreview);
apiRouter.get('/share/:id', handleReelSharePreview);

apiRouter.patch('/posts/:id', async (req: Request, res: Response) => {
  const postId = req.params.id as string;
  const updates = req.body || {};

  // Detect approval or rejection/reversal state transitions
  const nextReviewStatus = updates.adminReviewStatus;
  const isApprovalTransition =
    nextReviewStatus === 'verified_approved' ||
    nextReviewStatus === 'bounty_awarded';
  const isRejectionOrReversal =
    nextReviewStatus === 'rejected' ||
    nextReviewStatus === 'pending_review' ||
    updates.status === 'rejected' ||
    updates.status === 'removed';

  if (isApprovalTransition || isRejectionOrReversal) {
    const adminCheck = verifyAdminRequest(req);
    if (!adminCheck.authorized) {
      return res.status(403).json({
        success: false,
        error: adminCheck.reason || 'Admin authorization is required to approve or reject videos.'
      });
    }

    try {
      if (isApprovalTransition) {
        const result = await approvePostWithReward({
          postId,
          adminEmail: adminCheck.adminEmail || 'admin@spotlight360.in',
          adminDesk: updates.adminReviewerDesk || 'Chennai & Tiruvallur Admin Bureau',
          pointsOverride: updates.pointsOverride ? Number(updates.pointsOverride) : null,
          bountyPoints: updates.adminBountyAwarded ? Number(updates.adminBountyAwarded) : 0,
          isBreaking: updates.isBreaking ?? null,
          rpmRate: updates.rpmRate ?? null,
          sourceCitation: updates.sourceCitation ?? null,
          location: updates.location ?? null
        });

        if (!result?.success) {
          return res.status(404).json({ success: false, error: result?.error || 'Post not found' });
        }

        const mappedPost = mapPostRow(result.post);
        const idx = memPosts.findIndex((p) => p.id === postId);
        if (idx >= 0) memPosts[idx] = mappedPost;
        else memPosts.unshift(mappedPost);

        return res.json({
          success: true,
          data: mappedPost,
          wallet: result.wallet ? mapWalletRowFull(result.wallet) : undefined,
          transaction: result.transaction ? mapRewardTransactionRow(result.transaction) : undefined,
          alreadyCredited: Boolean(result.already_credited),
          creditedPoints: Number(result.credited_points || 0),
          rewardAmountInr: Number(result.reward_amount_inr || 0),
          source: 'supabase_rpc'
        });
      }

      if (isRejectionOrReversal) {
        const revStatus = nextReviewStatus === 'pending_review' ? 'pending_review' : 'rejected';
        const postStatus = updates.status || (revStatus === 'pending_review' ? 'in_review' : 'rejected');
        const result = await rejectOrReversePostWithReward({
          postId,
          newReviewStatus: revStatus,
          newPostStatus: postStatus,
          reason: updates.rejectionReason || 'Rejected by Admin',
          adminEmail: adminCheck.adminEmail || 'admin@spotlight360.in'
        });

        if (!result?.success) {
          return res.status(404).json({ success: false, error: result?.error || 'Post not found' });
        }

        const mappedPost = mapPostRow(result.post);
        const idx = memPosts.findIndex((p) => p.id === postId);
        if (idx >= 0) memPosts[idx] = mappedPost;

        return res.json({
          success: true,
          data: mappedPost,
          wallet: result.wallet ? mapWalletRowFull(result.wallet) : undefined,
          reversed: Boolean(result.reversed),
          reversedPoints: Number(result.reversed_points || 0),
          reversedInr: Number(result.reversed_inr || 0),
          source: 'supabase_rpc'
        });
      }
    } catch (rpcErr: any) {
      console.error('[PATCH /posts/:id Reward RPC Error]:', rpcErr?.message || rpcErr);
      return res.status(500).json({ success: false, error: rpcErr?.message || 'Failed to update review status atomically' });
    }
  }

  // Non-reward editorial/engagement metadata update
  if (hasDb) {
    try {
      const existing = await pool.query('SELECT * FROM video_posts WHERE id = $1', [postId]);
      if (existing.rows.length > 0) {
        const merged = { ...mapPostRow(existing.rows[0]), ...updates };
        await pool.query(
          `UPDATE video_posts SET
            rpm_rate = $1,
            location = $2,
            source_citation = COALESCE($3, source_citation),
            is_breaking = COALESCE($4, is_breaking),
            view_count = $5,
            like_count = $6,
            comment_count = $7,
            updated_at = NOW()
           WHERE id = $8`,
          [
            merged.rpmRate ?? 350,
            JSON.stringify(merged.location || {}),
            merged.sourceCitation || null,
            merged.isBreaking ?? false,
            merged.viewCount ?? 0,
            merged.likeCount ?? 0,
            merged.commentCount ?? 0,
            postId
          ]
        );

        const idx = memPosts.findIndex((p) => p.id === postId);
        if (idx >= 0) memPosts[idx] = merged;
        else memPosts.unshift(merged);

        return res.json({ success: true, data: merged, source: 'supabase_postgres' });
      }
    } catch (err: any) {
      console.warn('[DB Patch Error]:', err.message);
    }
  }

  // Supabase REST fallback for metadata updates
  try {
    const restPatch: any = { updated_at: new Date().toISOString() };
    if (updates.location !== undefined) restPatch.location = updates.location;
    if (updates.sourceCitation !== undefined) restPatch.source_citation = updates.sourceCitation;
    if (updates.isBreaking !== undefined) restPatch.is_breaking = updates.isBreaking;
    if (updates.rpmRate !== undefined) restPatch.rpm_rate = updates.rpmRate;
    if (updates.viewCount !== undefined) restPatch.view_count = updates.viewCount;
    if (updates.likeCount !== undefined) restPatch.like_count = updates.likeCount;
    if (updates.commentCount !== undefined) restPatch.comment_count = updates.commentCount;

    const sRes = await fetch(`${SUPABASE_URL}/rest/v1/video_posts?id=eq.${encodeURIComponent(postId)}`, {
      method: 'PATCH',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation'
      },
      body: JSON.stringify(restPatch)
    });
    if (sRes.ok) {
      const rows: any = await sRes.json();
      if (Array.isArray(rows) && rows[0]) {
        const mapped = mapPostRow(rows[0]);
        const idx = memPosts.findIndex((p) => p.id === postId);
        if (idx >= 0) memPosts[idx] = mapped;
        return res.json({ success: true, data: mapped, source: 'supabase_rest' });
      }
    }
  } catch (restErr: any) {
    console.warn('[Supabase REST Patch Error]:', restErr?.message || restErr);
  }

  const idx = memPosts.findIndex((p) => p.id === postId);
  if (idx !== -1) {
    memPosts[idx] = { ...memPosts[idx], ...updates };
    return res.json({ success: true, data: memPosts[idx], source: 'in_memory' });
  }

  return res.status(404).json({ success: false, error: 'Post not found' });
});

// Toggle / update like count for a video post
apiRouter.post('/posts/:id/like', async (req: Request, res: Response) => {
  const postId = req.params.id as string;
  const { isLiked, likeCount, userId } = req.body;

  let finalCount: number | null = null;
  if (typeof likeCount === 'number') {
    finalCount = Math.max(0, likeCount);
  }

  // 1. Update Supabase REST API (immune to serverless connection issues)
  try {
    if (finalCount !== null) {
      await fetch(`${SUPABASE_URL}/rest/v1/video_posts?id=eq.${encodeURIComponent(postId)}`, {
        method: 'PATCH',
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          like_count: finalCount,
          updated_at: new Date().toISOString()
        })
      });
    }

    if (userId) {
      if (isLiked) {
        await fetch(`${SUPABASE_URL}/rest/v1/post_likes`, {
          method: 'POST',
          headers: {
            apikey: SUPABASE_ANON_KEY,
            Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
            'Content-Type': 'application/json',
            Prefer: 'resolution=ignore-duplicates'
          },
          body: JSON.stringify({ post_id: postId, user_id: userId })
        });
      } else {
        await fetch(`${SUPABASE_URL}/rest/v1/post_likes?post_id=eq.${encodeURIComponent(postId)}&user_id=eq.${encodeURIComponent(userId)}`, {
          method: 'DELETE',
          headers: {
            apikey: SUPABASE_ANON_KEY,
            Authorization: `Bearer ${SUPABASE_ANON_KEY}`
          }
        });
      }
    }
  } catch (err: any) {
    console.warn('[API /posts/:id/like Supabase REST notice]:', err.message);
  }

  // 2. Dual-update pool if connected
  if (hasDb) {
    try {
      if (finalCount !== null) {
        await pool.query(
          'UPDATE video_posts SET like_count = $1, updated_at = NOW() WHERE id = $2',
          [finalCount, postId]
        );
      }
      if (userId) {
        if (isLiked) {
          await pool.query(
            'INSERT INTO post_likes (post_id, user_id) VALUES ($1, $2) ON CONFLICT (post_id, user_id) DO NOTHING',
            [postId, userId]
          );
        } else {
          await pool.query(
            'DELETE FROM post_likes WHERE post_id = $1 AND user_id = $2',
            [postId, userId]
          );
        }
      }
    } catch (dbErr: any) {
      console.warn('[API /posts/:id/like Pool notice]:', dbErr.message);
    }
  }

  // 3. Update memory posts cache
  const idx = memPosts.findIndex((p) => p.id === postId);
  if (idx !== -1 && finalCount !== null) {
    memPosts[idx].likeCount = finalCount;
  }

  return res.json({ success: true, likeCount: finalCount });
});

// ==========================================
// SMART VIDEO FEED: WATCH HISTORY & RECOMMENDATION
// ==========================================

// 1. Record video watch
apiRouter.post('/videos/watch', async (req: Request, res: Response) => {
  const { userId, postId, cycleNumber = 1 } = req.body;
  if (!userId || !postId) {
    return res.status(400).json({ success: false, error: 'userId and postId are required' });
  }

  const watchId = `wh_${userId}_${postId}`;
  const now = new Date().toISOString();
  let viewCount: number | undefined;
  let incremented = false;

  // A. Primary path: Atomic Supabase RPC (updates video_watch_history & increments video_posts.view_count reliably in serverless)
  try {
    const rpcResult = await supabaseRpc<{ success?: boolean; incremented?: boolean; viewCount?: number }>(
      'record_video_post_view',
      {
        p_post_id: String(postId),
        p_user_id: String(userId),
        p_cycle: Number(cycleNumber) || 1
      }
    );
    if (rpcResult && rpcResult.success) {
      viewCount = Number(rpcResult.viewCount ?? 0);
      incremented = Boolean(rpcResult.incremented);
    }
  } catch (rpcErr: any) {
    console.warn('[API /videos/watch RPC notice]:', rpcErr?.message || rpcErr);
  }

  // B. Fallback direct DB Pool when RPC is unavailable (e.g. local PG without RPC)
  if (viewCount === undefined) {
    try {
      await fetch(`${SUPABASE_URL}/rest/v1/video_watch_history`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates'
        },
        body: JSON.stringify({
          id: watchId,
          user_id: userId,
          post_id: postId,
          watched_at: now,
          cycle_number: Number(cycleNumber) || 1
        })
      });
    } catch (supaErr: any) {
      console.warn('[API /videos/watch Supabase notice]:', supaErr.message);
    }

    if (hasDb) {
      try {
        await pool.query(
          `INSERT INTO video_watch_history (id, user_id, post_id, watched_at, watch_count, cycle_number)
           VALUES ($1, $2, $3, NOW(), 1, $4)
           ON CONFLICT (user_id, post_id)
           DO UPDATE SET watched_at = NOW(), watch_count = video_watch_history.watch_count + 1, cycle_number = $4`,
          [watchId, userId, postId, Number(cycleNumber) || 1]
        );
        const upd = await pool.query(
          `UPDATE video_posts SET view_count = COALESCE(view_count, 0) + 1, updated_at = NOW() WHERE id = $1 RETURNING view_count`,
          [postId]
        );
        if (upd.rows?.[0]) {
          viewCount = Number(upd.rows[0].view_count || 0);
          incremented = true;
        }
      } catch (dbErr: any) {
        console.warn('[API /videos/watch Pool notice]:', dbErr.message);
      }
    }
  }

  // C. Update in-memory post view count
  const post = memPosts.find((p) => p.id === postId);
  if (post) {
    post.viewCount = viewCount !== undefined ? viewCount : (post.viewCount || 0) + 1;
    if (viewCount === undefined) viewCount = post.viewCount;
  }

  return res.json({
    success: true,
    userId,
    postId,
    viewCount: viewCount ?? 0,
    incremented,
    watchedAt: now
  });
});

// 2. Get watch history for user
apiRouter.get('/videos/watch-history/:userId', async (req: Request, res: Response) => {
  const userId = req.params.userId as string;
  const cycle = req.query.cycle ? Number(req.query.cycle) : undefined;

  // A. Supabase REST
  try {
    let url = `${SUPABASE_URL}/rest/v1/video_watch_history?user_id=eq.${encodeURIComponent(userId)}&select=post_id,watched_at,cycle_number`;
    if (cycle !== undefined) {
      url += `&cycle_number=eq.${cycle}`;
    }
    const supaRes = await fetch(url, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`
      }
    });
    if (supaRes.ok) {
      const rows = await supaRes.json();
      if (Array.isArray(rows)) {
        return res.json({
          success: true,
          watchedPostIds: rows.map((r: any) => r.post_id),
          history: rows
        });
      }
    }
  } catch (supaErr: any) {
    console.warn('[API /videos/watch-history Supabase notice]:', supaErr.message);
  }

  // B. Pool fallback
  if (hasDb) {
    try {
      let query = 'SELECT post_id, watched_at, cycle_number FROM video_watch_history WHERE user_id = $1';
      const params: any[] = [userId];
      if (cycle !== undefined) {
        params.push(cycle);
        query += ' AND cycle_number = $2';
      }
      const result = await pool.query(query, params);
      return res.json({
        success: true,
        watchedPostIds: result.rows.map((r: any) => r.post_id),
        history: result.rows
      });
    } catch (dbErr: any) {
      console.warn('[API /videos/watch-history Pool notice]:', dbErr.message);
    }
  }

  return res.json({ success: true, watchedPostIds: [], history: [] });
});

// 3. Reset/Advance watch cycle for user
apiRouter.post('/videos/reset-cycle', async (req: Request, res: Response) => {
  const { userId, newCycleNumber } = req.body;
  if (!userId) {
    return res.status(400).json({ success: false, error: 'userId is required' });
  }

  const nextCycle = Number(newCycleNumber) || 2;
  return res.json({ success: true, userId, currentCycle: nextCycle });
});

// Delete a video post / citizen dispatch (if approved earlier, reverses reward atomically; if pending, 0 points)
apiRouter.delete('/posts/:id', async (req: Request, res: Response) => {
  const postId = req.params.id as string;
  const adminCheck = verifyAdminRequest(req);

  // If previously approved & credited, reverse via auditable reversal transaction first
  try {
    await rejectOrReversePostWithReward({
      postId,
      newReviewStatus: 'rejected',
      newPostStatus: 'removed',
      reason: 'Deleted post cleanup',
      adminEmail: adminCheck.adminEmail || 'system_delete'
    });
  } catch {}

  memPosts = memPosts.filter((p) => p.id !== postId);
  memSpotlight360Videos = memSpotlight360Videos.filter((v) => v.id !== postId);
  delete memComments[postId];

  const supaHeaders = {
    apikey: SUPABASE_ANON_KEY,
    Authorization: `Bearer ${SUPABASE_ANON_KEY}`
  };

  if (hasDb) {
    try {
      await pool.query('DELETE FROM comments WHERE post_id = $1', [postId]);
      await pool.query('DELETE FROM copyright_reports WHERE post_id = $1', [postId]);
      await pool.query('DELETE FROM video_posts WHERE id = $1', [postId]);
      return res.json({
        success: true,
        message: 'Post and associated comments deleted successfully',
        source: 'supabase_postgres'
      });
    } catch (err: any) {
      console.warn('[DB Post Delete Error]:', err.message);
    }
  }

  try {
    await fetch(`${SUPABASE_URL}/rest/v1/comments?post_id=eq.${encodeURIComponent(postId)}`, { method: 'DELETE', headers: supaHeaders }).catch(() => {});
    await fetch(`${SUPABASE_URL}/rest/v1/video_posts?id=eq.${encodeURIComponent(postId)}`, { method: 'DELETE', headers: supaHeaders });
    return res.json({
      success: true,
      message: 'Post deleted successfully',
      source: 'supabase_rest'
    });
  } catch {}

  res.json({
    success: true,
    message: 'Post deleted successfully from in-memory store',
    source: 'in_memory'
  });
});

// Bulk update video posts (bulk approve, bulk reject, bulk delete, bulk category/location update)
apiRouter.post('/posts/bulk-update', async (req: Request, res: Response) => {
  const { postIds, action, updates = {} } = req.body;

  if (!Array.isArray(postIds) || postIds.length === 0) {
    return res.status(400).json({ success: false, error: 'postIds must be a non-empty array' });
  }

  const validActions = ['approve', 'reject', 'delete', 'update'];
  if (!validActions.includes(action)) {
    return res.status(400).json({ success: false, error: `action must be one of: ${validActions.join(', ')}` });
  }

  const adminCheck = verifyAdminRequest(req);
  if ((action === 'approve' || action === 'reject' || action === 'delete') && !adminCheck.authorized) {
    return res.status(403).json({
      success: false,
      error: adminCheck.reason || 'Admin authorization is required for bulk moderation actions.'
    });
  }

  const supaHeaders = {
    apikey: SUPABASE_ANON_KEY,
    Authorization: `Bearer ${SUPABASE_ANON_KEY}`
  };

  if (action === 'delete') {
    for (const id of postIds) {
      try {
        await rejectOrReversePostWithReward({
          postId: id,
          newReviewStatus: 'rejected',
          newPostStatus: 'removed',
          reason: 'Bulk deleted by Admin',
          adminEmail: adminCheck.adminEmail || 'admin'
        });
      } catch {}
    }

    memPosts = memPosts.filter((p) => !postIds.includes(p.id));
    memSpotlight360Videos = memSpotlight360Videos.filter((v) => !postIds.includes(v.id));
    postIds.forEach((id) => delete memComments[id]);

    if (hasDb) {
      try {
        await pool.query('DELETE FROM comments WHERE post_id = ANY($1)', [postIds]);
        await pool.query('DELETE FROM copyright_reports WHERE post_id = ANY($1)', [postIds]);
        await pool.query('DELETE FROM video_posts WHERE id = ANY($1)', [postIds]);
        return res.json({
          success: true,
          count: postIds.length,
          message: `${postIds.length} posts deleted successfully`,
          source: 'supabase_postgres'
        });
      } catch (err: any) {
        console.warn('[DB Bulk Delete Error]:', err.message);
      }
    }

    for (const id of postIds) {
      await fetch(`${SUPABASE_URL}/rest/v1/comments?post_id=eq.${encodeURIComponent(id)}`, { method: 'DELETE', headers: supaHeaders }).catch(() => {});
      await fetch(`${SUPABASE_URL}/rest/v1/video_posts?id=eq.${encodeURIComponent(id)}`, { method: 'DELETE', headers: supaHeaders }).catch(() => {});
    }

    return res.json({
      success: true,
      count: postIds.length,
      message: `${postIds.length} posts deleted`,
      source: 'supabase_rest'
    });
  }

  if (action === 'approve') {
    const results: any[] = [];
    for (const id of postIds) {
      const r = await approvePostWithReward({
        postId: id,
        adminEmail: adminCheck.adminEmail || 'admin@spotlight360.in',
        adminDesk: updates.adminReviewerDesk || 'Spotlight Bureau Desk',
        pointsOverride: updates.pointsOverride ? Number(updates.pointsOverride) : null,
        isBreaking: updates.isBreaking ?? null,
        rpmRate: updates.rpmRate ?? null
      });
      results.push(r);
      if (r?.success && r?.post) {
        const mapped = mapPostRow(r.post);
        const idx = memPosts.findIndex((p) => p.id === id);
        if (idx >= 0) memPosts[idx] = mapped;
      }
    }

    const creditedCount = results.filter((r) => r?.success && !r?.already_credited).length;
    return res.json({
      success: true,
      count: postIds.length,
      creditedCount,
      results,
      message: `${postIds.length} posts approved atomically (${creditedCount} newly credited)`,
      source: 'supabase_rpc'
    });
  }

  if (action === 'reject') {
    const reason = updates.rejectionReason || 'Does not meet editorial guidelines';
    for (const id of postIds) {
      const r = await rejectOrReversePostWithReward({
        postId: id,
        newReviewStatus: 'rejected',
        newPostStatus: 'removed',
        reason,
        adminEmail: adminCheck.adminEmail || 'admin@spotlight360.in'
      });
      if (r?.success && r?.post) {
        const mapped = mapPostRow(r.post);
        const idx = memPosts.findIndex((p) => p.id === id);
        if (idx >= 0) memPosts[idx] = mapped;
      }
    }

    return res.json({
      success: true,
      count: postIds.length,
      message: `${postIds.length} posts rejected successfully`,
      source: 'supabase_rpc'
    });
  }

  if (action === 'update') {
    memPosts = memPosts.map((p) => {
      if (postIds.includes(p.id)) {
        return {
          ...p,
          ...(updates.category ? { category: updates.category } : {}),
          ...(updates.location ? { location: updates.location } : {}),
          ...(updates.status ? { status: updates.status } : {}),
          ...(updates.adminReviewStatus ? { adminReviewStatus: updates.adminReviewStatus } : {})
        };
      }
      return p;
    });

    if (hasDb) {
      try {
        if (updates.category) {
          await pool.query(`UPDATE video_posts SET category = $2 WHERE id = ANY($1)`, [postIds, updates.category]);
        }
        if (updates.location) {
          await pool.query(`UPDATE video_posts SET location = $2 WHERE id = ANY($1)`, [postIds, JSON.stringify(updates.location)]);
        }
        return res.json({
          success: true,
          count: postIds.length,
          message: `${postIds.length} posts updated successfully`,
          source: 'supabase_postgres'
        });
      } catch (err: any) {
        console.warn('[DB Bulk Update Error]:', err.message);
      }
    }

    return res.json({
      success: true,
      count: postIds.length,
      message: `${postIds.length} posts updated in-memory`,
      source: 'in_memory'
    });
  }

  res.json({ success: true, count: postIds.length });
});

// --- SPOTLIGHT 360 BULK CREATE & RETRIEVE ROUTES ---
let memSpotlight360Videos: any[] = [];

apiRouter.post('/spotlight360/bulk-create', async (req: Request, res: Response) => {
  const { videos } = req.body;
  if (!Array.isArray(videos) || videos.length === 0) {
    return res.status(400).json({ success: false, error: 'Expected non-empty videos array' });
  }

  const createdVideos: any[] = [];

  for (const item of videos) {
    const videoId = item.id || `sp360_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const loc = item.location || {
      area: 'Ponneri',
      city: 'Chennai',
      district: 'Tiruvallur',
      lat: 13.3331,
      lng: 80.1989,
      radiusKm: 5
    };
    const radiusMeters = (loc.radiusKm || 5) * 1000;

    const rawHandle = (item.creatorHandle || item.creatorName || 'reporter')
      .replace(/^@/, '')
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '');
    const cleanHandle = `@${rawHandle || 'reporter'}`;
    let creatorId = item.creatorId || `usr_${rawHandle || 'reporter'}_${Date.now().toString(36)}`;
    const creatorName = item.creatorName || item.advertiserName || 'Spotlight Reporter';
    const creatorAvatar = item.creatorAvatar || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=200';
    const creatorVerified = item.creatorVerified !== undefined ? item.creatorVerified : true;

    if (hasDb) {
      try {
        const existingU = await pool.query('SELECT id FROM users WHERE handle = $1 OR id = $2 LIMIT 1', [rawHandle, creatorId]);
        if (existingU.rows.length > 0) {
          creatorId = existingU.rows[0].id;
          await pool.query(
            `UPDATE users SET display_name = $1, avatar = $2, verified = $3, updated_at = NOW() WHERE id = $4`,
            [creatorName, creatorAvatar, creatorVerified, creatorId]
          );
        } else {
          await pool.query(
            `INSERT INTO users (id, display_name, handle, avatar, role, verified, bio, created_at, updated_at)
             VALUES ($1, $2, $3, $4, 'citizen', $5, 'Spotlight Hyperlocal Citizen Reporter', NOW(), NOW())`,
            [creatorId, creatorName, rawHandle, creatorAvatar, creatorVerified]
          );
        }
      } catch (userErr: any) {
        console.warn('[DB User Upsert Warning]:', userErr.message);
        // Fallback to verified existing admin user if foreign key requires it
        try {
          const chk = await pool.query('SELECT id FROM users WHERE id = $1', [creatorId]);
          if (chk.rows.length === 0) {
            creatorId = 'usr_admin_jr';
          }
        } catch {}
      }
    }

    const postRecord: VideoPost = {
      id: videoId,
      creatorId,
      creatorName,
      creatorHandle: cleanHandle,
      creatorAvatar,
      creatorVerified,
      type: 'video',
      mediaUrl: (item.mediaUrl && !item.mediaUrl.startsWith('blob:') && !item.mediaUrl.includes('commondatastorage.googleapis.com')) 
        ? item.mediaUrl 
        : 'https://pub-5051362230a34232ba4afb2cf7ac345c.r2.dev/videos/1790055069322_p0l98f.mp4',
      thumbnailUrl: item.thumbnailUrl || item.mediaUrl,
      headline: getCleanHeadline(item.title, item.description, loc.area),
      caption: item.description || '',
      category: item.category || 'business',
      location: {
        lat: loc.lat,
        lng: loc.lng,
        placeName: loc.area || loc.city || 'Chennai Hub',
        neighborhood: loc.area,
        district: loc.district,
        pincode: loc.pincode,
        radiusMeters
      },
      sourceCitation: null,
      durationSeconds: item.durationSeconds || 30,
      status: item.status === 'active' ? 'published' : 'draft',
      viewCount: item.views || 0,
      qualifiedViewCount: item.impressions || 0,
      likeCount: 0,
      commentCount: 0,
      shareCount: 0,
      isBreaking: false,
      adminReviewStatus: 'verified_approved',
      adminPayoutAmount: 0,
      priceAward: 0,
      rpmRate: 0,
      createdAt: new Date().toISOString()
    };

    if (hasDb) {
      try {
        await pool.query(
          `INSERT INTO video_posts (
            id, creator_id, creator_name, creator_handle, creator_avatar, creator_verified,
            type, media_url, thumbnail_url, headline, caption, category, location,
            source_citation, duration_seconds, status, view_count, qualified_view_count,
            like_count, comment_count, share_count, is_breaking, admin_review_status,
            created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, NOW(), NOW())
          ON CONFLICT (id) DO UPDATE SET
            headline = EXCLUDED.headline,
            caption = EXCLUDED.caption,
            category = EXCLUDED.category,
            location = EXCLUDED.location,
            media_url = EXCLUDED.media_url,
            thumbnail_url = EXCLUDED.thumbnail_url,
            status = EXCLUDED.status,
            updated_at = NOW()`,
          [
            postRecord.id,
            postRecord.creatorId,
            postRecord.creatorName,
            postRecord.creatorHandle,
            postRecord.creatorAvatar,
            postRecord.creatorVerified,
            postRecord.type,
            postRecord.mediaUrl,
            postRecord.thumbnailUrl,
            postRecord.headline,
            postRecord.caption,
            postRecord.category,
            JSON.stringify(postRecord.location),
            postRecord.sourceCitation,
            postRecord.durationSeconds,
            postRecord.status,
            postRecord.viewCount,
            postRecord.qualifiedViewCount,
            postRecord.likeCount,
            postRecord.commentCount,
            postRecord.shareCount,
            postRecord.isBreaking,
            postRecord.adminReviewStatus
          ]
        );
      } catch (err: any) {
        console.warn('[DB Spotlight360 Insert Error]:', err.message);
      }
    }

    // Sync in-memory posts
    const existingIdx = memPosts.findIndex(p => p.id === postRecord.id);
    if (existingIdx >= 0) {
      memPosts[existingIdx] = postRecord;
    } else {
      memPosts.unshift(postRecord);
    }

    const spItem = {
      ...item,
      id: videoId,
      location: loc,
      createdAt: new Date().toISOString()
    };
    createdVideos.push(spItem);
    memSpotlight360Videos.unshift(spItem);
  }

  res.json({
    success: true,
    count: createdVideos.length,
    data: createdVideos,
    message: `${createdVideos.length} Spotlight360 videos created & synced successfully`
  });
});

apiRouter.get('/spotlight360', async (_req: Request, res: Response) => {
  res.json({
    success: true,
    data: memSpotlight360Videos,
    count: memSpotlight360Videos.length
  });
});

// Delete a single Spotlight360 video and its associated post & reels record
apiRouter.delete('/spotlight360/:id', async (req: Request, res: Response) => {
  const videoId = req.params.id as string;
  memSpotlight360Videos = memSpotlight360Videos.filter((v) => v.id !== videoId);
  memPosts = memPosts.filter((p) => p.id !== videoId);
  delete memComments[videoId];

  if (hasDb) {
    try {
      await pool.query('DELETE FROM comments WHERE post_id = $1', [videoId]);
      await pool.query('DELETE FROM copyright_reports WHERE post_id = $1', [videoId]);
      await pool.query('DELETE FROM video_posts WHERE id = $1', [videoId]);
      return res.json({
        success: true,
        message: 'Spotlight360 video deleted successfully from database and reels',
        source: 'supabase_postgres'
      });
    } catch (err: any) {
      console.warn('[DB Spotlight360 Delete Error]:', err.message);
    }
  }

  res.json({
    success: true,
    message: 'Spotlight360 video deleted successfully from in-memory store',
    source: 'in_memory'
  });
});

// Bulk delete Spotlight360 videos
apiRouter.post('/spotlight360/bulk-delete', async (req: Request, res: Response) => {
  const { videoIds } = req.body;
  if (!Array.isArray(videoIds) || videoIds.length === 0) {
    return res.status(400).json({ success: false, error: 'videoIds must be a non-empty array' });
  }

  memSpotlight360Videos = memSpotlight360Videos.filter((v) => !videoIds.includes(v.id));
  memPosts = memPosts.filter((p) => !videoIds.includes(p.id));
  videoIds.forEach((id) => delete memComments[id]);

  if (hasDb) {
    try {
      await pool.query('DELETE FROM comments WHERE post_id = ANY($1)', [videoIds]);
      await pool.query('DELETE FROM copyright_reports WHERE post_id = ANY($1)', [videoIds]);
      await pool.query('DELETE FROM video_posts WHERE id = ANY($1)', [videoIds]);
      return res.json({
        success: true,
        count: videoIds.length,
        message: `${videoIds.length} Spotlight360 videos deleted successfully`,
        source: 'supabase_postgres'
      });
    } catch (err: any) {
      console.warn('[DB Spotlight360 Bulk Delete Error]:', err.message);
    }
  }

  res.json({
    success: true,
    count: videoIds.length,
    message: `${videoIds.length} Spotlight360 videos deleted from in-memory store`,
    source: 'in_memory'
  });
});

// --- USER ROUTES ---
apiRouter.get('/user', async (_req: Request, res: Response) => {
  if (hasDb) {
    try {
      const result = await pool.query('SELECT * FROM users LIMIT 1');
      if (result.rows.length > 0) {
        return res.json({ success: true, data: mapUserRow(result.rows[0]), source: 'supabase_postgres' });
      }
    } catch (err: any) {
      console.warn('[DB User Query Error]:', err.message);
    }
  }
  res.json({ success: true, data: memUser, source: 'in_memory' });
});

apiRouter.put('/user', async (req: Request, res: Response) => {
  const updates: Partial<User> = req.body;
  if (hasDb) {
    try {
      await pool.query(
        `UPDATE users SET
          display_name = COALESCE($1, display_name),
          bio = COALESCE($2, bio),
          avatar = COALESCE($3, avatar),
          home_location = COALESCE($4, home_location),
          updated_at = NOW()
         WHERE id = $5`,
        [
          updates.displayName, updates.bio, updates.avatar,
          updates.homeLocation ? JSON.stringify(updates.homeLocation) : null,
          updates.id || memUser.id
        ]
      );
      const updated = await pool.query('SELECT * FROM users WHERE id = $1', [updates.id || memUser.id]);
      if (updated.rows.length > 0) {
        return res.json({ success: true, data: mapUserRow(updated.rows[0]) });
      }
    } catch (err: any) {
      console.warn('[DB User Update Error]:', err.message);
    }
  }
  memUser = { ...memUser, ...updates };
  res.json({ success: true, data: memUser });
});

// --- CREATORS & REPORTERS DIRECTORY ---
apiRouter.get('/creators', async (_req: Request, res: Response) => {
  const creatorsMap = new Map<string, { id: string; name: string; handle: string; avatar: string; verified: boolean }>();

  // Default known reporters and creators
  const defaultCreators = [
    { id: 'usr_admin_jr', name: 'Spotlight360 Official', handle: 'spotlight360', avatar: 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=200', verified: true },
    { id: 'usr_tn_health', name: 'TN Health Desk', handle: 'TNHealthDesk', avatar: 'https://images.unsplash.com/photo-1584515979956-d9f6e5d09982?w=200', verified: true },
    { id: 'usr_tn_civic', name: 'Ponneri Citizen Watch', handle: 'ponnericivic', avatar: 'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=200', verified: true },
    { id: 'usr_tn_traffic', name: 'Chennai Traffic Live', handle: 'chennaitraffic', avatar: 'https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=200', verified: true },
    { id: 'usr_tn_001', name: 'Citizen Journalist', handle: 'citizen_reporter', avatar: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=200', verified: false }
  ];
  for (const c of defaultCreators) {
    creatorsMap.set(c.id, c);
  }

  if (hasDb) {
    try {
      const uRes = await pool.query('SELECT id, display_name, handle, avatar, verified FROM users LIMIT 100');
      for (const row of uRes.rows) {
        creatorsMap.set(row.id, {
          id: row.id,
          name: row.display_name || row.handle || 'Reporter',
          handle: row.handle || 'reporter',
          avatar: row.avatar || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=200',
          verified: Boolean(row.verified)
        });
      }

      const pRes = await pool.query('SELECT DISTINCT creator_id, creator_name, creator_handle, creator_avatar, creator_verified FROM video_posts LIMIT 50');
      for (const row of pRes.rows) {
        if (row.creator_id && !creatorsMap.has(row.creator_id)) {
          creatorsMap.set(row.creator_id, {
            id: row.creator_id,
            name: row.creator_name || 'Reporter',
            handle: row.creator_handle || 'reporter',
            avatar: row.creator_avatar || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=200',
            verified: Boolean(row.creator_verified)
          });
        }
      }
    } catch (err: any) {
      console.warn('[DB Creators Query Error]:', err.message);
    }
  }

  res.json({ success: true, count: creatorsMap.size, data: Array.from(creatorsMap.values()) });
});

apiRouter.post('/creators', async (req: Request, res: Response) => {
  const { name, handle, avatar, verified = true, bio } = req.body;
  if (!name) {
    return res.status(400).json({ success: false, error: 'Name is required' });
  }

  const cleanHandle = (handle || name.toLowerCase().replace(/[^a-z0-9_]/g, '')).replace(/^@/, '');
  const id = `usr_cr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const cleanAvatar = avatar || `https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=200`;

  const newCreator = {
    id,
    name: name.trim(),
    handle: cleanHandle,
    avatar: cleanAvatar,
    verified: Boolean(verified),
    bio: bio || 'Citizen reporter and creator for Spotlight hyperlocal network.'
  };

  if (hasDb) {
    try {
      await pool.query(
        `INSERT INTO users (id, handle, display_name, avatar, bio, verified, is_creator, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, true, NOW(), NOW())
         ON CONFLICT (id) DO NOTHING`,
        [newCreator.id, newCreator.handle, newCreator.name, newCreator.avatar, newCreator.bio, newCreator.verified]
      );
    } catch (err: any) {
      console.warn('[DB Creator Insert Error]:', err.message);
    }
  }

  res.json({ success: true, data: newCreator });
});

// --- CREATOR REWARD SETTINGS & REPORTS ROUTES ---
apiRouter.get('/reward-settings', async (_req: Request, res: Response) => {
  try {
    const settings = await getCreatorRewardSettings();
    return res.json({ success: true, data: settings });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load reward settings' });
  }
});

apiRouter.get('/admin/reward-settings', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminRequest(req);
  if (!adminCheck.authorized) {
    return res.status(403).json({ success: false, error: adminCheck.reason });
  }
  try {
    const settings = await getCreatorRewardSettings();
    return res.json({ success: true, data: settings });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load reward settings' });
  }
});

apiRouter.put('/admin/reward-settings', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminRequest(req);
  if (!adminCheck.authorized) {
    return res.status(403).json({ success: false, error: adminCheck.reason });
  }
  try {
    const {
      pointsPerVideo,
      conversionPoints,
      conversionAmountInr,
      minRedemptionPoints
    } = req.body || {};

    const updated = await updateCreatorRewardSettings({
      pointsPerVideo,
      conversionPoints,
      conversionAmountInr,
      minRedemptionPoints,
      updatedBy: adminCheck.adminEmail || 'admin'
    });

    return res.json({
      success: true,
      data: updated,
      message: `Reward settings saved: ${updated.pointsPerVideo} points/video, ${updated.conversionPoints} points = ₹${updated.conversionAmountInr}`
    });
  } catch (err: any) {
    return res.status(400).json({ success: false, error: err?.message || 'Invalid reward settings' });
  }
});

apiRouter.get('/admin/reward-reports', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminRequest(req);
  if (!adminCheck.authorized) {
    return res.status(403).json({ success: false, error: adminCheck.reason });
  }
  try {
    const report = await getAdminRewardReports();
    return res.json({ success: true, data: report });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to load reward reports' });
  }
});

apiRouter.post('/admin/posts/:id/approve', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminRequest(req);
  if (!adminCheck.authorized) {
    return res.status(403).json({ success: false, error: adminCheck.reason });
  }
  const postId = req.params.id as string;
  const {
    adminDesk,
    pointsOverride,
    bountyPoints,
    isBreaking,
    rpmRate,
    sourceCitation,
    location
  } = req.body || {};

  try {
    const result = await approvePostWithReward({
      postId,
      adminEmail: adminCheck.adminEmail || 'admin@spotlight360.in',
      adminDesk: adminDesk || 'Chennai & Tiruvallur Admin Bureau',
      pointsOverride: pointsOverride !== undefined && pointsOverride !== null ? Number(pointsOverride) : null,
      bountyPoints: bountyPoints ? Number(bountyPoints) : 0,
      isBreaking: isBreaking ?? null,
      rpmRate: rpmRate !== undefined ? Number(rpmRate) : null,
      sourceCitation: sourceCitation ?? null,
      location: location ?? null
    });

    if (!result?.success) {
      return res.status(404).json({ success: false, error: result?.error || 'Video post not found' });
    }

    const mappedPost = mapPostRow(result.post);
    const idx = memPosts.findIndex((p) => p.id === postId);
    if (idx >= 0) memPosts[idx] = mappedPost;
    else memPosts.unshift(mappedPost);

    return res.json({
      success: true,
      alreadyCredited: Boolean(result.already_credited),
      creditedPoints: Number(result.credited_points || 0),
      rewardAmountInr: Number(result.reward_amount_inr || 0),
      data: mappedPost,
      wallet: result.wallet ? mapWalletRowFull(result.wallet) : undefined,
      transaction: result.transaction ? mapRewardTransactionRow(result.transaction) : undefined,
      message: result.already_credited
        ? 'Video was already approved and credited. Duplicate points prevented.'
        : `Video approved! Credited ${result.credited_points} points (₹${result.reward_amount_inr}) to creator wallet.`
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Approval failed' });
  }
});

apiRouter.post('/admin/posts/:id/reject', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminRequest(req);
  if (!adminCheck.authorized) {
    return res.status(403).json({ success: false, error: adminCheck.reason });
  }
  const postId = req.params.id as string;
  const { reason = 'Rejected by Admin', status = 'rejected', reviewStatus = 'rejected' } = req.body || {};

  try {
    const result = await rejectOrReversePostWithReward({
      postId,
      newReviewStatus: reviewStatus === 'pending_review' ? 'pending_review' : 'rejected',
      newPostStatus: status,
      reason,
      adminEmail: adminCheck.adminEmail || 'admin@spotlight360.in'
    });

    if (!result?.success) {
      return res.status(404).json({ success: false, error: result?.error || 'Video post not found' });
    }

    const mappedPost = mapPostRow(result.post);
    const idx = memPosts.findIndex((p) => p.id === postId);
    if (idx >= 0) memPosts[idx] = mappedPost;

    return res.json({
      success: true,
      reversed: Boolean(result.reversed),
      reversedPoints: Number(result.reversed_points || 0),
      reversedInr: Number(result.reversed_inr || 0),
      data: mappedPost,
      wallet: result.wallet ? mapWalletRowFull(result.wallet) : undefined,
      reversalTransaction: result.reversal_transaction ? mapRewardTransactionRow(result.reversal_transaction) : undefined,
      message: result.reversed
        ? `Video rejected and ${result.reversed_points} points (₹${result.reversed_inr}) reversed atomically.`
        : 'Video marked rejected (0 points credited).'
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Rejection failed' });
  }
});

// Strict creator-scoped Wallet & Reward Transactions endpoint
apiRouter.get('/wallet', async (req: Request, res: Response) => {
  const authIdentity = getAuthIdentityFromRequest(req);
  const queryUserId = typeof req.query.userId === 'string' ? req.query.userId.trim() : '';

  if (authIdentity && authIdentity.role !== 'admin' && queryUserId && queryUserId !== authIdentity.id) {
    return res.status(403).json({
      success: false,
      error: 'Access denied: creators can only view their own wallet.'
    });
  }

  const effectiveUserId = authIdentity?.role === 'admin' && queryUserId
    ? queryUserId
    : authIdentity?.id || queryUserId;

  if (!effectiveUserId) {
    return res.status(401).json({
      success: false,
      error: 'Authentication or creator identity is required to load wallet.'
    });
  }

  try {
    const { wallet, transactions, rewardSettings } = await getCreatorWalletAndLedger(effectiveUserId);
    return res.json({
      success: true,
      data: wallet,
      transactions,
      rewardSettings,
      source: 'supabase_rpc'
    });
  } catch (err: any) {
    console.warn('[GET /wallet Error]:', err?.message || err);
    const rewardSettings = await getCreatorRewardSettings().catch(() => undefined);
    const emptyWallet: Wallet = {
      id: `wal_${effectiveUserId}`,
      userId: effectiveUserId,
      balance: 0,
      lifetimeEarnings: 0,
      thisMonthEarnings: 0,
      availablePoints: 0,
      lifetimePoints: 0,
      monthlyPoints: 0,
      availableRewardInr: 0,
      lifetimeRewardInr: 0,
      approvedVideosCount: 0,
      nextPayoutDate: 'Not Scheduled',
      payoutMethod: 'UPI Direct',
      qualifiedViewsTotal: 0
    };
    return res.json({
      success: true,
      data: emptyWallet,
      transactions: [],
      rewardSettings,
      source: 'fallback_zero'
    });
  }
});

// User points redemption endpoint with atomic DB balance deduction & INR calculation
apiRouter.post('/wallet/redeem', async (req: Request, res: Response) => {
  const authIdentity = getAuthIdentityFromRequest(req);
  const {
    amount,
    methodType = 'upi',
    upiId,
    accountHolderName,
    accountNumber,
    ifscCode,
    bankName,
    phone,
    userId: bodyUserId,
    userName,
    userHandle,
    userEmail
  } = req.body || {};

  const effectiveUserId = authIdentity?.id || (typeof bodyUserId === 'string' ? bodyUserId : '');
  if (!effectiveUserId) {
    return res.status(401).json({ success: false, error: 'Creator authentication is required to redeem points.' });
  }
  if (authIdentity && authIdentity.role !== 'admin' && bodyUserId && bodyUserId !== authIdentity.id) {
    return res.status(403).json({ success: false, error: 'Creators can only redeem points from their own wallet.' });
  }

  const pts = Math.round(Number(amount));
  if (!Number.isFinite(pts) || pts <= 0) {
    return res.status(400).json({ success: false, error: 'Invalid redemption points amount' });
  }

  if (methodType === 'upi' && !upiId?.trim()) {
    return res.status(400).json({ success: false, error: 'Please enter a valid UPI ID (e.g. name@okhdfcbank)' });
  }

  if (methodType === 'bank') {
    if (!accountNumber?.trim() || !ifscCode?.trim() || !accountHolderName?.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Please fill in Account Holder Name, Account Number, and IFSC Code'
      });
    }
  }

  try {
    const result = await redeemCreatorPointsAtomic({
      creatorId: effectiveUserId,
      points: pts,
      methodType: methodType === 'bank' ? 'bank' : 'upi',
      upiId: upiId?.trim(),
      accountHolderName: accountHolderName?.trim(),
      accountNumber: accountNumber?.trim(),
      ifscCode: ifscCode?.trim()?.toUpperCase(),
      bankName: bankName?.trim(),
      phone: phone?.trim(),
      userName: userName || 'Creator',
      userHandle: userHandle || 'creator',
      userEmail: userEmail || authIdentity?.email || ''
    });

    if (!result?.success) {
      return res.status(400).json({ success: false, error: result?.error || 'Redemption failed' });
    }

    return res.json({
      success: true,
      message: `Redemption request of ${result.points_redeemed} points (₹${result.reward_amount_inr}) submitted successfully via ${methodType === 'upi' ? 'UPI (' + upiId + ')' : 'Bank Transfer'}`,
      data: result.wallet ? mapWalletRowFull(result.wallet) : undefined,
      redemptionId: result.redemption_id,
      rewardAmountInr: Number(result.reward_amount_inr || 0),
      pointsRedeemed: Number(result.points_redeemed || pts)
    });
  } catch (err: any) {
    console.error('[Redemption Error]:', err);
    return res.status(500).json({ success: false, error: err?.message || 'Redemption failed' });
  }
});

// Backwards-compatible payout endpoint (redirects to redeem)
apiRouter.post('/wallet/payout', async (req: Request, res: Response) => {
  const { amount, method } = req.body;
  const isBank = method && (method.toLowerCase().includes('bank') || method.toLowerCase().includes('imps'));
  req.body.methodType = isBank ? 'bank' : 'upi';
  if (isBank) {
    req.body.accountHolderName = req.body.accountHolderName || 'Account Holder';
    req.body.accountNumber = req.body.accountNumber || '•••• 5021';
    req.body.ifscCode = req.body.ifscCode || 'IBKL0000001';
  } else {
    req.body.upiId = req.body.upiId || method || 'upi@direct';
  }
  // forward to redeem handler logic directly
  const redeemHandler: any = (apiRouter as any).stack.find((s: any) => s.route?.path === '/wallet/redeem')?.route?.stack[0]?.handle;
  if (redeemHandler) {
    return redeemHandler(req, res);
  }
  res.json({ success: true, message: 'Payout requested' });
});

// Admin list all redemption requests
apiRouter.get('/admin/redemptions', async (_req: Request, res: Response) => {
  const supaHeaders = {
    apikey: SUPABASE_ANON_KEY,
    Authorization: `Bearer ${SUPABASE_ANON_KEY}`
  };
  if (hasDb) {
    try {
      const rRes = await pool.query('SELECT * FROM redemption_requests ORDER BY created_at DESC');
      if (rRes.rows.length > 0) {
        return res.json({ success: true, data: rRes.rows });
      }
    } catch {}
  }
  try {
    const sRes = await fetch(`${SUPABASE_URL}/rest/v1/redemption_requests?order=created_at.desc`, { headers: supaHeaders });
    if (sRes.ok) {
      const rows = await sRes.json();
      return res.json({ success: true, data: rows });
    }
  } catch {}
  res.json({ success: true, data: [] });
});

// Admin update redemption status
apiRouter.post('/admin/redemptions/:id/status', async (req: Request, res: Response) => {
  const id = req.params.id as string;
  const { status = 'approved', adminNotes = '' } = req.body;
  const supaHeaders = {
    apikey: SUPABASE_ANON_KEY,
    Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
    'Content-Type': 'application/json'
  };

  if (hasDb) {
    try {
      await pool.query('UPDATE redemption_requests SET status = $1, admin_notes = $2, updated_at = NOW() WHERE id = $3', [status, adminNotes, id]);
    } catch {}
  }
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/redemption_requests?id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: supaHeaders,
      body: JSON.stringify({ status, admin_notes: adminNotes, updated_at: new Date().toISOString() })
    });
  } catch {}

  res.json({ success: true, message: `Redemption status updated to ${status}` });
});

// --- COMMENTS ROUTES ---
apiRouter.get('/comments/:postId', async (req: Request, res: Response) => {
  const postId = req.params.postId as string;

  // 1. First attempt Supabase REST directly (serverless safe)
  try {
    const supaRes = await fetch(`${SUPABASE_URL}/rest/v1/comments?post_id=eq.${encodeURIComponent(postId)}&order=created_at.desc`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`
      }
    });
    if (supaRes.ok) {
      const rows = await supaRes.json();
      if (Array.isArray(rows) && rows.length > 0) {
        return res.json({
          success: true,
          data: rows
            .filter((r: any) => r.status !== 'hidden')
            .map((r: any) => ({
              id: r.id,
              postId: r.post_id,
              userId: r.user_id || r.user_handle,
              userHandle: r.user_handle,
              userName: r.user_name,
              userAvatar: r.user_avatar,
              content: r.content,
              likes: Number(r.likes || 0),
              status: r.status || 'active',
              createdAt: r.created_at,
              updatedAt: r.updated_at
            }))
        });
      }
    }
  } catch (err: any) {
    console.warn('[API /comments/:postId Supabase REST notice]:', err.message);
  }

  // 2. Fallback to pool if connected
  if (hasDb) {
    try {
      const result = await pool.query('SELECT * FROM comments WHERE post_id = $1 AND (status != $2 OR status IS NULL) ORDER BY created_at DESC', [postId, 'hidden']);
      return res.json({
        success: true,
        data: result.rows.map((r: any) => ({
          id: r.id,
          postId: r.post_id,
          userId: r.user_id || r.user_handle,
          userHandle: r.user_handle,
          userName: r.user_name,
          userAvatar: r.user_avatar,
          content: r.content,
          likes: Number(r.likes || 0),
          status: r.status || 'active',
          createdAt: r.created_at,
          updatedAt: r.updated_at
        }))
      });
    } catch (err: any) {
      console.warn('[DB Comments Error]:', err.message);
    }
  }
  res.json({ success: true, data: memComments[postId] || [] });
});

apiRouter.post('/comments/:postId', async (req: Request, res: Response) => {
  const postId = req.params.postId as string;
  const { content, userHandle, userName, userAvatar, userId, id } = req.body;

  if (!content) {
    return res.status(400).json({ success: false, error: 'Comment content is required' });
  }

  const newComment: Comment = {
    id: id || `cmt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    postId,
    userId: userId || userHandle || memUser.id,
    userHandle: userHandle || memUser.handle,
    userName: userName || memUser.displayName,
    userAvatar: userAvatar || memUser.avatar,
    content,
    status: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    likes: 0
  };

  // 1. Insert into Supabase REST directly
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/comments`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation'
      },
      body: JSON.stringify({
        id: newComment.id,
        post_id: newComment.postId,
        user_id: newComment.userId,
        user_handle: newComment.userHandle,
        user_name: newComment.userName,
        user_avatar: newComment.userAvatar,
        content: newComment.content,
        status: 'active',
        likes: 0,
        created_at: newComment.createdAt,
        updated_at: newComment.updatedAt
      })
    });

    // Update comment_count on video_posts
    const postsRes = await fetch(`${SUPABASE_URL}/rest/v1/video_posts?id=eq.${encodeURIComponent(postId)}&select=comment_count`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` }
    });
    if (postsRes.ok) {
      const rows: any = await postsRes.json();
      const currentCount = Number(rows?.[0]?.comment_count || 0);
      await fetch(`${SUPABASE_URL}/rest/v1/video_posts?id=eq.${encodeURIComponent(postId)}`, {
        method: 'PATCH',
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ comment_count: currentCount + 1 })
      });
    }
  } catch (err: any) {
    console.warn('[API /comments/:postId Supabase REST notice]:', err.message);
  }

  // 2. Dual-write to DB pool if connected
  if (hasDb) {
    try {
      await pool.query(
        `INSERT INTO comments (id, post_id, user_id, user_handle, user_name, user_avatar, content, likes, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (id) DO NOTHING`,
        [
          newComment.id, newComment.postId, newComment.userId,
          newComment.userHandle, newComment.userName, newComment.userAvatar,
          newComment.content, 0, 'active', newComment.createdAt, newComment.updatedAt
        ]
      );
      await pool.query('UPDATE video_posts SET comment_count = comment_count + 1 WHERE id = $1', [postId]);
    } catch (err: any) {
      console.warn('[DB Comment Insert Error]:', err.message);
    }
  }

  if (!memComments[postId]) memComments[postId] = [];
  memComments[postId] = [newComment, ...memComments[postId].filter((c) => c.id !== newComment.id)];
  res.status(201).json({ success: true, data: newComment });
});

// --- ADMIN STATS ROUTE ---
apiRouter.get('/admin/stats', async (_req: Request, res: Response) => {
  if (hasDb) {
    try {
      const postsRes = await pool.query('SELECT * FROM video_posts');
      const posts = postsRes.rows.map(mapPostRow);
      const total = posts.length;
      const pending = posts.filter((p) => p.adminReviewStatus === 'pending_review').length;
      const approved = posts.filter((p) => p.adminReviewStatus === 'verified_approved' || p.adminReviewStatus === 'bounty_awarded').length;
      const rejected = posts.filter((p) => p.adminReviewStatus === 'rejected').length;
      const totalDisbursed = posts.reduce((sum, p) => sum + (p.adminPayoutAmount || 0) + (p.adminBountyAwarded || 0), 0);

      const stats: AdminStats = {
        totalVideosSubmitted: total,
        pendingReviewCount: pending,
        approvedCount: approved,
        rejectedCount: rejected,
        totalDisbursedINR: totalDisbursed,
        activeReportersCount: new Set(posts.map((p) => p.creatorId)).size,
        districtBreakdown: {
          chennai: posts.filter((p) => p.location.district?.toLowerCase() === 'chennai').length,
          tiruvallur: posts.filter((p) => p.location.district?.toLowerCase() === 'tiruvallur').length,
          other: posts.filter((p) => !['chennai', 'tiruvallur'].includes(p.location.district?.toLowerCase() || '')).length
        },
        categoryBreakdown: posts.reduce((acc, p) => {
          acc[p.category] = (acc[p.category] || 0) + 1;
          return acc;
        }, {} as Record<string, number>),
        approvalRatePercent: total > 0 ? Math.round((approved / total) * 100) : 100
      };
      return res.json({ success: true, data: stats, source: 'supabase_postgres' });
    } catch (err: any) {
      console.warn('[DB Admin Stats Error]:', err.message);
    }
  }

  // Fallback stats
  res.json({
    success: true,
    data: {
      totalVideosSubmitted: memPosts.length,
      pendingReviewCount: 0,
      approvedCount: 0,
      rejectedCount: 0,
      totalDisbursedINR: 0,
      activeReportersCount: 1,
      districtBreakdown: { chennai: 0, tiruvallur: 0, other: 0 },
      categoryBreakdown: {},
      approvalRatePercent: 100
    },
    source: 'in_memory'
  });
});

// ==========================================
// --- ADVERTISEMENTS MANAGEMENT ROUTES ---
// ==========================================

// 1. Get all advertisements (optional query: ?status=active)
apiRouter.get('/ads', async (req: Request, res: Response) => {
  const { status } = req.query;
  if (hasDb) {
    try {
      let query = 'SELECT * FROM advertisements ORDER BY created_at DESC';
      const params: any[] = [];
      if (status && typeof status === 'string') {
        query = 'SELECT * FROM advertisements WHERE status = $1 ORDER BY created_at DESC';
        params.push(status);
      }
      const result = await pool.query(query, params);
      const ads = result.rows.map(mapAdRow);
      return res.json({ success: true, count: ads.length, data: ads, source: 'supabase_postgres' });
    } catch (err: any) {
      console.warn('[DB Query Warning] Falling back to in-memory ads:', err.message);
    }
  }

  let filtered = memAds;
  if (status && typeof status === 'string') {
    filtered = memAds.filter((ad) => ad.status === status);
  }
  res.json({ success: true, count: filtered.length, data: filtered, source: 'in_memory' });
});

// 2. Create Advertisement
apiRouter.post('/ads', async (req: Request, res: Response) => {
  const payload = req.body;
  if (!payload.title || !payload.advertiserName || !payload.mediaUrl) {
    return res.status(400).json({ success: false, error: 'Title, advertiser name, and media URL are required' });
  }

  const newAd: Advertisement = {
    id: payload.id || `ad_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title: payload.title.trim(),
    advertiserName: payload.advertiserName.trim(),
    adType: payload.adType || 'image',
    mediaUrl: payload.mediaUrl,
    thumbnailUrl: payload.thumbnailUrl || payload.mediaUrl,
    targetUrl: payload.targetUrl || '',
    callToAction: payload.callToAction || 'Learn More',
    startDate: payload.startDate || new Date().toISOString().split('T')[0],
    endDate: payload.endDate || new Date(Date.now() + 30 * 86400000).toISOString().split('T')[0],
    targetLocation: payload.targetLocation || { district: 'All' },
    position: payload.position || 'interval_3',
    status: payload.status || 'active',
    impressions: 0,
    reachLimit: payload.reachLimit ? Number(payload.reachLimit) : undefined,
    autoStop: payload.autoStop !== undefined ? Boolean(payload.autoStop) : true,
    clicks: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  memAds.unshift(newAd);

  if (hasDb) {
    try {
      await pool.query(
        `INSERT INTO advertisements (
          id, title, advertiser_name, ad_type, media_url, thumbnail_url, target_url,
          call_to_action, start_date, end_date, target_location, position, status,
          impressions, reach_limit, auto_stop, clicks, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19
        ) ON CONFLICT (id) DO UPDATE SET
          title = EXCLUDED.title,
          advertiser_name = EXCLUDED.advertiser_name,
          ad_type = EXCLUDED.ad_type,
          media_url = EXCLUDED.media_url,
          thumbnail_url = EXCLUDED.thumbnail_url,
          target_url = EXCLUDED.target_url,
          call_to_action = EXCLUDED.call_to_action,
          start_date = EXCLUDED.start_date,
          end_date = EXCLUDED.end_date,
          target_location = EXCLUDED.target_location,
          position = EXCLUDED.position,
          status = EXCLUDED.status,
          reach_limit = EXCLUDED.reach_limit,
          auto_stop = EXCLUDED.auto_stop,
          updated_at = NOW()`,
        [
          newAd.id,
          newAd.title,
          newAd.advertiserName,
          newAd.adType,
          newAd.mediaUrl,
          newAd.thumbnailUrl,
          newAd.targetUrl,
          newAd.callToAction,
          newAd.startDate,
          newAd.endDate,
          JSON.stringify(newAd.targetLocation),
          newAd.position,
          newAd.status,
          newAd.impressions,
          newAd.reachLimit || null,
          newAd.autoStop !== false,
          newAd.clicks,
          newAd.createdAt,
          newAd.updatedAt
        ]
      );
      return res.status(201).json({ success: true, data: newAd, source: 'supabase_postgres' });
    } catch (err: any) {
      console.error('[DB Ad Insert Error] Fallback to in-memory:', err.message);
    }
  }

  res.status(201).json({ success: true, data: newAd, source: 'in_memory' });
});

// 3. Get Advertisement by ID
apiRouter.get('/ads/:id', async (req: Request, res: Response) => {
  const adId = req.params.id as string;
  if (hasDb) {
    try {
      const result = await pool.query('SELECT * FROM advertisements WHERE id = $1', [adId]);
      if (result.rows.length > 0) {
        return res.json({ success: true, data: mapAdRow(result.rows[0]) });
      }
    } catch (err: any) {
      console.warn('[DB Ad Query Error]:', err.message);
    }
  }

  const ad = memAds.find((a) => a.id === adId);
  if (!ad) {
    return res.status(404).json({ success: false, error: 'Advertisement not found' });
  }
  res.json({ success: true, data: ad });
});

// 4. Update Advertisement
apiRouter.patch('/ads/:id', async (req: Request, res: Response) => {
  const adId = req.params.id as string;
  const updates = req.body;

  const idx = memAds.findIndex((a) => a.id === adId);
  if (idx !== -1) {
    memAds[idx] = { ...memAds[idx], ...updates, updatedAt: new Date().toISOString() };
  }

  if (hasDb) {
    try {
      const existing = await pool.query('SELECT * FROM advertisements WHERE id = $1', [adId]);
      if (existing.rows.length > 0) {
        const merged = { ...mapAdRow(existing.rows[0]), ...updates, updatedAt: new Date().toISOString() };
        await pool.query(
          `UPDATE advertisements SET
            title = COALESCE($1, title),
            advertiser_name = COALESCE($2, advertiser_name),
            ad_type = COALESCE($3, ad_type),
            media_url = COALESCE($4, media_url),
            thumbnail_url = COALESCE($5, thumbnail_url),
            target_url = COALESCE($6, target_url),
            call_to_action = COALESCE($7, call_to_action),
            start_date = COALESCE($8, start_date),
            end_date = COALESCE($9, end_date),
            target_location = COALESCE($10, target_location),
            position = COALESCE($11, position),
            status = COALESCE($12, status),
            impressions = COALESCE($13, impressions),
            clicks = COALESCE($14, clicks),
            reach_limit = $15,
            auto_stop = COALESCE($16, auto_stop),
            updated_at = NOW()
           WHERE id = $17`,
          [
            merged.title,
            merged.advertiserName,
            merged.adType,
            merged.mediaUrl,
            merged.thumbnailUrl,
            merged.targetUrl,
            merged.callToAction,
            merged.startDate,
            merged.endDate,
            merged.targetLocation ? JSON.stringify(merged.targetLocation) : null,
            merged.position,
            merged.status,
            merged.impressions,
            merged.clicks,
            merged.reachLimit || null,
            merged.autoStop !== false,
            adId
          ]
        );
        return res.json({ success: true, data: merged });
      }
    } catch (err: any) {
      console.warn('[DB Ad Patch Error]:', err.message);
    }
  }

  if (idx !== -1) {
    return res.json({ success: true, data: memAds[idx] });
  }
  res.status(404).json({ success: false, error: 'Advertisement not found' });
});

// 5. Delete Advertisement
apiRouter.delete('/ads/:id', async (req: Request, res: Response) => {
  const adId = req.params.id as string;
  memAds = memAds.filter((a) => a.id !== adId);

  if (hasDb) {
    try {
      await pool.query('DELETE FROM advertisements WHERE id = $1', [adId]);
    } catch (err: any) {
      console.warn('[DB Ad Delete Error]:', err.message);
    }
  }

  res.json({ success: true, message: 'Advertisement deleted successfully' });
});

// 6. Track Ad Impression (Concurrency-Safe with Atomic Auto-Stop)
apiRouter.post('/ads/:id/impression', async (req: Request, res: Response) => {
  const adId = req.params.id as string;

  if (hasDb) {
    try {
      // Concurrency-safe atomic single-statement SQL update with row-level lock
      const result = await pool.query(
        `UPDATE advertisements
         SET impressions = impressions + 1,
             status = CASE
               WHEN auto_stop = true AND reach_limit IS NOT NULL AND reach_limit > 0 AND (impressions + 1) >= reach_limit THEN 'stopped'
               ELSE status
             END,
             updated_at = NOW()
         WHERE id = $1 AND status = 'active'
         RETURNING id, impressions, reach_limit, auto_stop, status`,
        [adId]
      );

      if (result.rows.length > 0) {
        const row = result.rows[0];
        const autoStopped = row.status === 'stopped';
        const updatedState = {
          id: row.id,
          impressions: Number(row.impressions),
          status: row.status,
          reachLimit: row.reach_limit ? Number(row.reach_limit) : null,
          autoStopped
        };

        // Sync in-memory store
        const memAd = memAds.find((a) => a.id === adId);
        if (memAd) {
          memAd.impressions = Number(row.impressions);
          memAd.status = row.status;
        }

        return res.json({ success: true, data: updatedState });
      } else {
        // If 0 rows updated, check if ad exists but is not active (already stopped or paused)
        const checkRes = await pool.query('SELECT id, impressions, reach_limit, status FROM advertisements WHERE id = $1', [adId]);
        if (checkRes.rows.length > 0) {
          const row = checkRes.rows[0];
          return res.json({
            success: false,
            message: `Ad is not active (status: ${row.status})`,
            data: {
              id: row.id,
              impressions: Number(row.impressions),
              status: row.status,
              reachLimit: row.reach_limit ? Number(row.reach_limit) : null,
              autoStopped: row.status === 'stopped'
            }
          });
        }
      }
    } catch (err: any) {
      console.warn('[DB Ad Impression Error]:', err.message);
    }
  }

  // In-memory fallback (Boundary check with atomic auto-stop)
  const ad = memAds.find((a) => a.id === adId);
  if (ad) {
    if (ad.status === 'active') {
      ad.impressions = (ad.impressions || 0) + 1;
      const isLimitReached = ad.autoStop !== false && ad.reachLimit && ad.reachLimit > 0 && ad.impressions >= ad.reachLimit;
      if (isLimitReached) {
        ad.status = 'stopped';
      }
      return res.json({
        success: true,
        data: {
          id: ad.id,
          impressions: ad.impressions,
          status: ad.status,
          reachLimit: ad.reachLimit,
          autoStopped: ad.status === 'stopped'
        }
      });
    } else {
      return res.json({
        success: false,
        message: `Ad is not active (status: ${ad.status})`,
        data: {
          id: ad.id,
          impressions: ad.impressions,
          status: ad.status,
          reachLimit: ad.reachLimit,
          autoStopped: ad.status === 'stopped'
        }
      });
    }
  }

  res.status(404).json({ success: false, error: 'Advertisement not found' });
});

// 7. Track Ad Click
apiRouter.post('/ads/:id/click', async (req: Request, res: Response) => {
  const adId = req.params.id as string;
  const ad = memAds.find((a) => a.id === adId);
  if (ad) {
    ad.clicks = (ad.clicks || 0) + 1;
  }

  if (hasDb) {
    try {
      await pool.query('UPDATE advertisements SET clicks = clicks + 1 WHERE id = $1', [adId]);
    } catch (err: any) {
      console.warn('[DB Ad Click Error]:', err.message);
    }
  }

  res.json({ success: true });
});

// ==========================================
// --- APP SETTINGS & ADMIN ROLES ROUTES ---
// ==========================================

const ADMIN_EMAILS_SET = new Set(
  [
    (process.env.ADMIN_EMAIL || '').toLowerCase().trim(),
    'jrinfotechponneri@gmail.com',
    '192524027.simats@saveetha.com'
  ].filter(Boolean)
);

function verifyAdminRequest(req: Request): { authorized: boolean; adminEmail?: string; reason?: string } {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { authorized: false, reason: 'Admin authorization token is required.' };
  }
  const token = authHeader.split(' ')[1];
  try {
    const decoded: any = jwt.verify(token, JWT_SECRET);
    const email = typeof decoded?.email === 'string' ? decoded.email.toLowerCase().trim() : '';
    if (decoded?.role === 'admin' || (email && ADMIN_EMAILS_SET.has(email))) {
      return { authorized: true, adminEmail: email || decoded.handle || 'admin' };
    }
    return { authorized: false, reason: 'Insufficient permissions. Admin role required.' };
  } catch {
    return { authorized: false, reason: 'Invalid or expired admin session token.' };
  }
}

// 8. Get App Settings (Supabase REST primary + Postgres fallback)
apiRouter.get('/settings', async (_req: Request, res: Response) => {
  try {
    const { settings, source } = await getGlobalAppSettings();
    return res.json({ success: true, data: settings, source });
  } catch (err: any) {
    console.warn('[DB Settings Query Error]:', err?.message || err);
    return res.json({ success: true, data: memSettings, source: 'in_memory' });
  }
});

// 9. Update App Settings (validates notification recipient email & requires admin auth for notification recipient updates)
apiRouter.put('/settings', async (req: Request, res: Response) => {
  try {
    const updates = req.body || {};

    if (updates?.notifications?.notificationRecipientEmail !== undefined) {
      const adminCheck = verifyAdminRequest(req);
      if (!adminCheck.authorized) {
        return res.status(403).json({ success: false, error: adminCheck.reason });
      }
      const rawRecipient = String(updates.notifications.notificationRecipientEmail || '').trim();
      if (rawRecipient) {
        const check = validateEmailAddress(rawRecipient);
        if (!check.valid) {
          return res.status(400).json({
            success: false,
            error: `Invalid notification recipient email: ${check.reason}`
          });
        }
        updates.notifications.notificationRecipientEmail = check.email;
      } else {
        updates.notifications.notificationRecipientEmail = '';
      }
    }

    if (updates?.branding?.supportEmail !== undefined) {
      const rawSupport = String(updates.branding.supportEmail || '').trim();
      if (rawSupport) {
        const supportCheck = validateEmailAddress(rawSupport);
        if (!supportCheck.valid && !rawSupport.endsWith('.local')) {
          return res.status(400).json({
            success: false,
            error: `Invalid support email: ${supportCheck.reason}`
          });
        }
      }
    }

    const { settings, source } = await saveGlobalAppSettings(updates);
    memSettings = settings;
    return res.json({ success: true, data: settings, source });
  } catch (err: any) {
    console.warn('[DB Settings Update Error]:', err?.message || err);
    return res.status(500).json({ success: false, error: err?.message || 'Failed to save settings' });
  }
});

// 9B. Send Test Email Notification (Authorized Admin Only)
apiRouter.post('/admin/email/test', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminRequest(req);
  if (!adminCheck.authorized) {
    return res.status(403).json({ success: false, error: adminCheck.reason });
  }

  try {
    if (!isSmtpConfigured()) {
      return res.status(500).json({
        success: false,
        error: 'Hostinger SMTP credentials are not configured on the backend.'
      });
    }

    const config = await getNotificationRecipientConfig();
    const targetRaw =
      typeof req.body?.recipientEmail === 'string' && req.body.recipientEmail.trim()
        ? req.body.recipientEmail.trim()
        : config.adminRecipientEmail;

    const emailCheck = validateEmailAddress(targetRaw);
    if (!emailCheck.valid) {
      return res.status(400).json({
        success: false,
        error: `Cannot send test email: ${emailCheck.reason}`,
        code: 'INVALID_RECIPIENT'
      });
    }

    const result = await sendTestNotificationEmail({
      to: emailCheck.email,
      triggeredBy: adminCheck.adminEmail || 'Bureau SuperAdmin'
    });

    if (!result.ok) {
      const statusCode =
        result.errorCode === 'RECIPIENT_NOT_FOUND' ||
        result.errorCode === 'RECIPIENT_REJECTED' ||
        result.errorCode === 'INVALID_RECIPIENT'
          ? 400
          : 502;
      return res.status(statusCode).json({
        success: false,
        recipient: result.recipient,
        code: result.errorCode,
        error: result.userMessage || result.errorMessage || 'Failed to deliver test email.'
      });
    }

    return res.json({
      success: true,
      recipient: result.recipient,
      messageId: result.messageId,
      message: `Test email sent successfully to ${result.recipient}`
    });
  } catch (err: any) {
    console.error('[Admin Test Email Error]:', err);
    return res.status(500).json({
      success: false,
      error: err?.message || 'Unexpected error sending test email'
    });
  }
});

// 9C. Audit Stored User Email Addresses (Read-Only, Does Not Modify User Records)
apiRouter.get('/admin/email/audit', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminRequest(req);
  if (!adminCheck.authorized) {
    return res.status(403).json({ success: false, error: adminCheck.reason });
  }

  try {
    let rows: any[] = [];
    try {
      const supaRes = await fetch(
        `${SUPABASE_URL}/rest/v1/users?select=id,handle,display_name,email,role,auth_provider&order=created_at.desc`,
        {
          headers: {
            apikey: SUPABASE_ANON_KEY,
            Authorization: `Bearer ${SUPABASE_ANON_KEY}`
          }
        }
      );
      if (supaRes.ok) {
        const parsed = await supaRes.json();
        if (Array.isArray(parsed)) rows = parsed;
      }
    } catch {}

    if (rows.length === 0 && hasDb) {
      try {
        const dbRes = await pool.query(
          'SELECT id, handle, display_name, email, role, auth_provider FROM users ORDER BY created_at DESC'
        );
        rows = dbRes.rows;
      } catch {}
    }

    const invalidUsers = rows
      .map((u) => {
        const check = validateEmailAddress(u.email);
        if (check.valid) return null;
        return {
          id: u.id,
          handle: u.handle,
          displayName: u.display_name,
          email: u.email || '',
          role: u.role,
          reason: check.reason
        };
      })
      .filter(Boolean);

    return res.json({
      success: true,
      totalUsers: rows.length,
      invalidCount: invalidUsers.length,
      invalidUsers
    });
  } catch (err: any) {
    console.error('[Admin Email Audit Error]:', err);
    return res.status(500).json({ success: false, error: err?.message || 'Failed to audit emails' });
  }
});

apiRouter.get('/admin/users', async (_req: Request, res: Response) => {
  if (hasDb) {
    try {
      const result = await pool.query('SELECT * FROM admin_users ORDER BY created_at ASC');
      if (result.rows.length > 0) {
        const users = result.rows.map(mapAdminUserRow);
        return res.json({ success: true, data: users, source: 'supabase_postgres' });
      }
    } catch (err: any) {
      console.warn('[DB Admin Users Query Error]:', err.message);
    }
  }

  res.json({ success: true, data: memAdminUsers, source: 'in_memory' });
});

// 11. Create Admin User
apiRouter.post('/admin/users', async (req: Request, res: Response) => {
  const { name, email, role = 'editor', status = 'active' } = req.body;
  if (!name || !email) {
    return res.status(400).json({ success: false, error: 'Name and email are required' });
  }

  const cleanEmail = email.toLowerCase().trim();
  const newUser: AdminUser = {
    id: `adm_${Date.now().toString(36)}`,
    name: name.trim(),
    email: cleanEmail,
    role,
    status,
    createdAt: new Date().toISOString()
  };

  memAdminUsers.push(newUser);

  if (hasDb) {
    try {
      await pool.query(
        `INSERT INTO admin_users (id, name, email, role, status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name, role = EXCLUDED.role, status = EXCLUDED.status`,
        [newUser.id, newUser.name, newUser.email, newUser.role, newUser.status, newUser.createdAt]
      );
      return res.status(201).json({ success: true, data: newUser, source: 'supabase_postgres' });
    } catch (err: any) {
      console.warn('[DB Admin User Insert Error]:', err.message);
    }
  }

  res.status(201).json({ success: true, data: newUser, source: 'in_memory' });
});

// 12. Update Admin User
apiRouter.patch('/admin/users/:id', async (req: Request, res: Response) => {
  const userId = req.params.id as string;
  const updates = req.body;

  const idx = memAdminUsers.findIndex((u) => u.id === userId);
  if (idx !== -1) {
    memAdminUsers[idx] = { ...memAdminUsers[idx], ...updates };
  }

  if (hasDb) {
    try {
      await pool.query(
        `UPDATE admin_users SET
          role = COALESCE($1, role),
          status = COALESCE($2, status),
          name = COALESCE($3, name)
         WHERE id = $4`,
        [updates.role, updates.status, updates.name, userId]
      );
    } catch (err: any) {
      console.warn('[DB Admin User Update Error]:', err.message);
    }
  }

  if (idx !== -1) {
    return res.json({ success: true, data: memAdminUsers[idx] });
  }
  res.status(404).json({ success: false, error: 'Admin user not found' });
});

// 13. Delete Admin User
apiRouter.delete('/admin/users/:id', async (req: Request, res: Response) => {
  const userId = req.params.id as string;
  memAdminUsers = memAdminUsers.filter((u) => u.id !== userId);

  if (hasDb) {
    try {
      await pool.query('DELETE FROM admin_users WHERE id = $1', [userId]);
    } catch (err: any) {
      console.warn('[DB Admin User Delete Error]:', err.message);
    }
  }

  res.json({ success: true, message: 'Admin user deleted successfully' });
});

// ==========================================
// --- APP USER MANAGEMENT (ADMIN) ---
// ==========================================

// Helper function to fetch enriched users from DB or Supabase REST
async function fetchEnrichedAppUsers(): Promise<any[]> {
  // 1. Try PostgreSQL pool if connected
  if (hasDb) {
    try {
      const result = await pool.query(`
        SELECT u.*,
               COALESCE(w.balance, 0) AS wallet_balance,
               COALESCE(w.lifetime_earnings, 0) AS lifetime_earnings,
               COALESCE(w.payout_method, 'UPI Direct (Not Linked)') AS payout_method,
               COALESCE(v.video_count, 0) AS video_count
        FROM users u
        LEFT JOIN wallets w ON w.user_id = u.id
        LEFT JOIN (
          SELECT creator_id, COUNT(*) AS video_count
          FROM video_posts
          GROUP BY creator_id
        ) v ON v.creator_id = u.id
        ORDER BY u.created_at DESC
      `);
      if (result.rows && result.rows.length > 0) {
        return result.rows.map((row) => ({
          ...mapUserRow(row),
          walletBalance: Number(row.wallet_balance || 0),
          lifetimeEarnings: Number(row.lifetime_earnings || 0),
          payoutMethod: row.payout_method,
          videoCount: Number(row.video_count || 0),
          accountStatus: row.upload_blocked ? 'suspended' : 'active',
          createdAt: row.created_at
        }));
      }
    } catch (err: any) {
      console.warn('[DB fetchEnrichedAppUsers Error]:', err.message);
    }
  }

  // 2. Try Supabase REST
  try {
    const supaHeaders = {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`
    };

    const [usersRes, walletsRes, videosRes] = await Promise.all([
      fetch(`${SUPABASE_URL}/rest/v1/users?select=*&order=created_at.desc`, { headers: supaHeaders }),
      fetch(`${SUPABASE_URL}/rest/v1/wallets?select=*`, { headers: supaHeaders }).catch(() => null),
      fetch(`${SUPABASE_URL}/rest/v1/video_posts?select=id,creator_id`, { headers: supaHeaders }).catch(() => null)
    ]);

    if (usersRes.ok) {
      const usersData: any[] = (await usersRes.json()) as any[];
      const walletsData: any[] = walletsRes && walletsRes.ok ? ((await walletsRes.json()) as any[]) : [];
      const videosData: any[] = videosRes && videosRes.ok ? ((await videosRes.json()) as any[]) : [];

      const walletMap = new Map<string, any>();
      walletsData.forEach((w) => walletMap.set(w.user_id, w));

      const videoCountMap = new Map<string, number>();
      videosData.forEach((v) => {
        const cId = v.creator_id;
        if (cId) videoCountMap.set(cId, (videoCountMap.get(cId) || 0) + 1);
      });

      return usersData.map((row) => {
        const u = mapUserRow(row);
        const wal = walletMap.get(u.id);
        const vCount = videoCountMap.get(u.id) || 0;
        return {
          ...u,
          walletBalance: Number(wal?.balance || 0),
          lifetimeEarnings: Number(wal?.lifetime_earnings || 0),
          payoutMethod: wal?.payout_method || 'UPI Direct (Not Linked)',
          videoCount: vCount,
          accountStatus: u.uploadBlocked ? 'suspended' : 'active',
          createdAt: row.created_at
        };
      });
    }
  } catch (err: any) {
    console.warn('[Supabase REST fetchEnrichedAppUsers Error]:', err.message);
  }

  // 3. Fallback: in-memory users
  return [
    {
      ...memUser,
      walletBalance: memWallet.balance,
      lifetimeEarnings: memWallet.lifetimeEarnings,
      payoutMethod: memWallet.payoutMethod,
      videoCount: memPosts.filter((p) => p.creatorId === memUser.id).length,
      accountStatus: memUser.uploadBlocked ? 'suspended' : 'active',
      createdAt: new Date().toISOString()
    }
  ];
}

// 1. Get all app users with search & filters
apiRouter.get('/admin/app-users', async (req: Request, res: Response) => {
  try {
    const { search, role, status, verified } = req.query;
    let users = await fetchEnrichedAppUsers();

    if (search && typeof search === 'string') {
      const q = search.toLowerCase().trim();
      users = users.filter((u) =>
        (u.displayName && u.displayName.toLowerCase().includes(q)) ||
        (u.handle && u.handle.toLowerCase().includes(q)) ||
        (u.email && u.email.toLowerCase().includes(q)) ||
        (u.phone && u.phone.includes(q)) ||
        (u.homeLocation?.district && u.homeLocation.district.toLowerCase().includes(q)) ||
        (u.homeLocation?.placeName && u.homeLocation.placeName.toLowerCase().includes(q))
      );
    }

    if (role && typeof role === 'string' && role !== 'all') {
      users = users.filter((u) => (u.role || 'user').toLowerCase() === role.toLowerCase());
    }

    if (status && typeof status === 'string' && status !== 'all') {
      if (status === 'active') {
        users = users.filter((u) => !u.uploadBlocked);
      } else if (status === 'suspended') {
        users = users.filter((u) => u.uploadBlocked);
      }
    }

    if (verified === 'true') {
      users = users.filter((u) => u.verified);
    }

    res.json({
      success: true,
      data: users,
      total: users.length
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Get single app user details with their videos and copyright reports
apiRouter.get('/admin/app-users/:id', async (req: Request, res: Response) => {
  const userId = req.params.id as string;
  try {
    const allUsers = await fetchEnrichedAppUsers();
    const user = allUsers.find((u) => u.id === userId);
    if (!user) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    // Fetch user's videos
    let userVideos: VideoPost[] = [];
    if (hasDb) {
      try {
        const vRes = await pool.query('SELECT * FROM video_posts WHERE creator_id = $1 ORDER BY created_at DESC', [userId]);
        userVideos = vRes.rows.map(mapPostRow);
      } catch {}
    }
    if (userVideos.length === 0) {
      userVideos = memPosts.filter((p) => p.creatorId === userId);
    }

    // Fetch user's copyright reports
    const userReports = memReports.filter((r) => r.postCreatorId === userId);

    res.json({
      success: true,
      data: {
        user,
        videos: userVideos,
        copyrightReports: userReports
      }
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Create a new app user / creator / reporter
apiRouter.post('/admin/app-users', async (req: Request, res: Response) => {
  try {
    const {
      displayName,
      handle,
      email,
      phone,
      role = 'creator',
      bio = '',
      verified = false,
      district = 'Chennai',
      placeName = 'Chennai Central',
      initialPoints = 0
    } = req.body;

    if (!displayName || !handle) {
      return res.status(400).json({ success: false, error: 'Display Name and Handle are required' });
    }

    const cleanHandle = handle.replace(/^@/, '').toLowerCase().trim();
    const cleanEmail = email ? email.toLowerCase().trim() : `${cleanHandle}@spotlight.local`;
    const userId = `usr_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 6)}`;
    const walletId = `wal_${userId}`;

    const homeLocation = {
      placeName: placeName || `${district} Central`,
      district: district || 'Chennai',
      lat: 13.0827,
      lng: 80.2707
    };

    const newUserRecord: any = {
      id: userId,
      handle: cleanHandle,
      display_name: displayName.trim(),
      email: cleanEmail,
      phone: phone || '',
      role,
      avatar: `https://api.dicebear.com/7.x/avataaars/svg?seed=${cleanHandle}`,
      bio: bio || `Verified ${role} on Spotlight 360`,
      home_location: homeLocation,
      is_creator: role === 'creator' || role === 'reporter',
      creator_tier: 'bronze',
      trust_score: 100,
      verified: Boolean(verified),
      follower_count: 0,
      following_count: 0,
      wallet_id: walletId,
      upload_blocked: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    // Insert into DB if available
    if (hasDb) {
      try {
        await pool.query(
          `INSERT INTO users (id, handle, display_name, email, role, avatar, bio, home_location, is_creator, verified, wallet_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
            newUserRecord.id,
            newUserRecord.handle,
            newUserRecord.display_name,
            newUserRecord.email,
            newUserRecord.role,
            newUserRecord.avatar,
            newUserRecord.bio,
            JSON.stringify(newUserRecord.home_location),
            newUserRecord.is_creator,
            newUserRecord.verified,
            newUserRecord.wallet_id,
            newUserRecord.created_at,
            newUserRecord.updated_at
          ]
        );

        await pool.query(
          `INSERT INTO wallets (id, user_id, balance, lifetime_earnings, this_month_earnings, payout_method, updated_at)
           VALUES ($1, $2, $3, $3, $3, 'UPI Direct (Not Linked)', NOW())
           ON CONFLICT (id) DO NOTHING`,
          [walletId, userId, Number(initialPoints || 0)]
        );
      } catch (dbErr: any) {
        console.warn('[DB User Insert Error]:', dbErr.message);
      }
    }

    // Also sync to Supabase REST
    try {
      const supaHeaders = {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        Prefer: 'return=representation'
      };
      await fetch(`${SUPABASE_URL}/rest/v1/users`, {
        method: 'POST',
        headers: supaHeaders,
        body: JSON.stringify(newUserRecord)
      });
      await fetch(`${SUPABASE_URL}/rest/v1/wallets`, {
        method: 'POST',
        headers: supaHeaders,
        body: JSON.stringify({
          id: walletId,
          user_id: userId,
          balance: Number(initialPoints || 0),
          lifetime_earnings: Number(initialPoints || 0),
          this_month_earnings: Number(initialPoints || 0),
          payout_method: 'UPI Direct (Not Linked)',
          updated_at: new Date().toISOString()
        })
      });
    } catch (restErr: any) {
      console.warn('[Supabase REST Insert Error]:', restErr.message);
    }

    const mapped = {
      ...mapUserRow(newUserRecord),
      walletBalance: Number(initialPoints || 0),
      videoCount: 0,
      accountStatus: 'active'
    };

    res.status(201).json({ success: true, data: mapped });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. Update an existing app user
apiRouter.patch('/admin/app-users/:id', async (req: Request, res: Response) => {
  const userId = req.params.id as string;
  const updates = req.body;
  try {
    const cleanHandle = updates.handle ? updates.handle.replace(/^@/, '').toLowerCase().trim() : undefined;
    const cleanEmail = updates.email ? updates.email.toLowerCase().trim() : undefined;

    if (hasDb) {
      try {
        await pool.query(
          `UPDATE users SET
            display_name = COALESCE($1, display_name),
            handle = COALESCE($2, handle),
            email = COALESCE($3, email),
            role = COALESCE($4, role),
            bio = COALESCE($5, bio),
            verified = COALESCE($6, verified),
            trust_score = COALESCE($7, trust_score),
            upload_blocked = COALESCE($8, upload_blocked),
            upload_blocked_reason = COALESCE($9, upload_blocked_reason),
            home_location = COALESCE($10, home_location),
            updated_at = NOW()
           WHERE id = $11`,
          [
            updates.displayName,
            cleanHandle,
            cleanEmail,
            updates.role,
            updates.bio,
            updates.verified !== undefined ? updates.verified : null,
            updates.trustScore !== undefined ? updates.trustScore : null,
            updates.uploadBlocked !== undefined ? updates.uploadBlocked : null,
            updates.uploadBlockedReason !== undefined ? updates.uploadBlockedReason : null,
            updates.homeLocation ? JSON.stringify(updates.homeLocation) : null,
            userId
          ]
        );
      } catch (dbErr: any) {
        console.warn('[DB User Update Error]:', dbErr.message);
      }
    }

    // Update via Supabase REST
    try {
      const supaPayload: any = { updated_at: new Date().toISOString() };
      if (updates.displayName) supaPayload.display_name = updates.displayName;
      if (cleanHandle) supaPayload.handle = cleanHandle;
      if (cleanEmail) supaPayload.email = cleanEmail;
      if (updates.role) supaPayload.role = updates.role;
      if (updates.bio !== undefined) supaPayload.bio = updates.bio;
      if (updates.verified !== undefined) supaPayload.verified = updates.verified;
      if (updates.trustScore !== undefined) supaPayload.trust_score = updates.trustScore;
      if (updates.uploadBlocked !== undefined) {
        supaPayload.upload_blocked = updates.uploadBlocked;
        supaPayload.upload_blocked_reason = updates.uploadBlockedReason || null;
      }
      if (updates.homeLocation) supaPayload.home_location = updates.homeLocation;

      await fetch(`${SUPABASE_URL}/rest/v1/users?id=eq.${encodeURIComponent(userId)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
          Prefer: 'return=representation'
        },
        body: JSON.stringify(supaPayload)
      });
    } catch (restErr: any) {
      console.warn('[Supabase REST Update Error]:', restErr.message);
    }

    if (userId === memUser.id) {
      if (updates.displayName) memUser.displayName = updates.displayName;
      if (cleanHandle) memUser.handle = cleanHandle;
      if (updates.verified !== undefined) memUser.verified = updates.verified;
      if (updates.role) memUser.role = updates.role;
      if (updates.uploadBlocked !== undefined) memUser.uploadBlocked = updates.uploadBlocked;
    }

    res.json({ success: true, message: 'User updated successfully' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 5. Delete an app user
apiRouter.delete('/admin/app-users/:id', async (req: Request, res: Response) => {
  const userId = req.params.id as string;
  try {
    if (hasDb) {
      try {
        await pool.query('DELETE FROM wallets WHERE user_id = $1', [userId]);
        await pool.query('DELETE FROM users WHERE id = $1', [userId]);
      } catch (dbErr: any) {
        console.warn('[DB User Delete Error]:', dbErr.message);
      }
    }

    try {
      const supaHeaders = {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`
      };
      await fetch(`${SUPABASE_URL}/rest/v1/wallets?user_id=eq.${encodeURIComponent(userId)}`, {
        method: 'DELETE',
        headers: supaHeaders
      });
      await fetch(`${SUPABASE_URL}/rest/v1/users?id=eq.${encodeURIComponent(userId)}`, {
        method: 'DELETE',
        headers: supaHeaders
      });
    } catch (restErr: any) {
      console.warn('[Supabase REST Delete Error]:', restErr.message);
    }

    res.json({ success: true, message: 'User deleted successfully' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 6. Adjust user's wallet points
apiRouter.post('/admin/app-users/:id/points', async (req: Request, res: Response) => {
  const userId = req.params.id as string;
  const { amount = 0, reason = 'Admin points adjustment' } = req.body;
  const pts = Number(amount);

  try {
    if (hasDb) {
      try {
        await pool.query(
          `UPDATE wallets SET
             balance = GREATEST(0, balance + $1),
             lifetime_earnings = CASE WHEN $1 > 0 THEN lifetime_earnings + $1 ELSE lifetime_earnings END,
             this_month_earnings = CASE WHEN $1 > 0 THEN this_month_earnings + $1 ELSE this_month_earnings END,
             updated_at = NOW()
           WHERE user_id = $2`,
          [pts, userId]
        );
      } catch (err: any) {
        console.warn('[DB adjust points error]:', err.message);
      }
    }

    // Also adjust via Supabase REST
    try {
      const supaHeaders = {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`
      };
      const walRes = await fetch(`${SUPABASE_URL}/rest/v1/wallets?user_id=eq.${encodeURIComponent(userId)}`, { headers: supaHeaders });
      if (walRes.ok) {
        const rows: any = await walRes.json();
        if (Array.isArray(rows) && rows.length > 0) {
          const cur = rows[0];
          const newBal = Math.max(0, Number(cur.balance || 0) + pts);
          const newLifetime = pts > 0 ? Number(cur.lifetime_earnings || 0) + pts : Number(cur.lifetime_earnings || 0);
          await fetch(`${SUPABASE_URL}/rest/v1/wallets?user_id=eq.${encodeURIComponent(userId)}`, {
            method: 'PATCH',
            headers: {
              ...supaHeaders,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              balance: newBal,
              lifetime_earnings: newLifetime,
              updated_at: new Date().toISOString()
            })
          });
        }
      }
    } catch {}

    res.json({ success: true, message: `Points successfully adjusted (${pts > 0 ? '+' : ''}${pts})` });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 7. Toggle verification badge
apiRouter.post('/admin/app-users/:id/toggle-verify', async (req: Request, res: Response) => {
  const userId = req.params.id as string;
  try {
    let newVerified = true;
    const supaHeaders = {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`
    };
    const uRes = await fetch(`${SUPABASE_URL}/rest/v1/users?id=eq.${encodeURIComponent(userId)}`, { headers: supaHeaders });
    if (uRes.ok) {
      const rows: any = await uRes.json();
      if (Array.isArray(rows) && rows.length > 0) {
        newVerified = !rows[0].verified;
      }
    }

    if (hasDb) {
      try {
        await pool.query('UPDATE users SET verified = $1, updated_at = NOW() WHERE id = $2', [newVerified, userId]);
      } catch {}
    }

    await fetch(`${SUPABASE_URL}/rest/v1/users?id=eq.${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      headers: {
        ...supaHeaders,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ verified: newVerified, updated_at: new Date().toISOString() })
    });

    res.json({ success: true, verified: newVerified });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8. Toggle account suspension / upload block
apiRouter.post('/admin/app-users/:id/toggle-status', async (req: Request, res: Response) => {
  const userId = req.params.id as string;
  const { reason = 'Account suspended by administrator' } = req.body;
  try {
    let newBlocked = true;
    const supaHeaders = {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`
    };
    const uRes = await fetch(`${SUPABASE_URL}/rest/v1/users?id=eq.${encodeURIComponent(userId)}`, { headers: supaHeaders });
    if (uRes.ok) {
      const rows: any = await uRes.json();
      if (Array.isArray(rows) && rows.length > 0) {
        newBlocked = !rows[0].upload_blocked;
      }
    }

    if (hasDb) {
      try {
        await pool.query(
          'UPDATE users SET upload_blocked = $1, upload_blocked_reason = $2, updated_at = NOW() WHERE id = $3',
          [newBlocked, newBlocked ? reason : null, userId]
        );
      } catch {}
    }

    await fetch(`${SUPABASE_URL}/rest/v1/users?id=eq.${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      headers: {
        ...supaHeaders,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        upload_blocked: newBlocked,
        upload_blocked_reason: newBlocked ? reason : null,
        updated_at: new Date().toISOString()
      })
    });

    res.json({ success: true, uploadBlocked: newBlocked, status: newBlocked ? 'suspended' : 'active' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// --- SOCIAL MEDIA CONTENT IMPORTS API ---
// ==========================================

// 14. Get Social Media Imports
apiRouter.get('/social/imports', async (req: Request, res: Response) => {
  const { status, platform } = req.query;

  if (hasDb) {
    try {
      let query = 'SELECT * FROM social_media_imports';
      const params: any[] = [];
      const conditions: string[] = [];

      if (status && status !== 'all') {
        params.push(status);
        conditions.push(`status = $${params.length}`);
      }
      if (platform && platform !== 'all') {
        params.push(platform);
        conditions.push(`platform = $${params.length}`);
      }

      if (conditions.length > 0) {
        query += ' WHERE ' + conditions.join(' AND ');
      }
      query += ' ORDER BY imported_at DESC';

      const result = await pool.query(query, params);
      const items = result.rows.map(mapSocialImportRow);
      return res.json({ success: true, count: items.length, data: items, source: 'supabase_postgres' });
    } catch (err: any) {
      console.warn('[DB Social Imports Query Error]:', err.message);
    }
  }

  let filtered = [...memSocialImports];
  if (status && status !== 'all') {
    filtered = filtered.filter((item) => item.status === status);
  }
  if (platform && platform !== 'all') {
    filtered = filtered.filter((item) => item.platform === platform);
  }

  res.json({ success: true, count: filtered.length, data: filtered, source: 'in_memory' });
});

// 15. Fetch Social Media Content (from official channels & feeds with duplicate check)
apiRouter.post('/social/fetch', async (req: Request, res: Response) => {
  const { platform = 'all', source = 'all', dateRange = '24h', location = 'All', category = 'all', limit = 5 } = req.body;

  // Catalog of official Tamil Nadu government & agency dispatches
  const dispatchesCatalog = [
    {
      platform: 'twitter',
      sourceHandle: '@chennaicorp',
      sourceName: 'Greater Chennai Corporation (GCC)',
      sourceAvatar: 'https://images.unsplash.com/photo-1577495508048-b635879837f1?w=200',
      sourceUrl: `https://twitter.com/chennaicorp/status/${Date.now()}`,
      externalPostId: `tw_gcc_${Date.now()}`,
      mediaType: 'video',
      mediaUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4',
      thumbnailUrl: 'https://images.unsplash.com/photo-1541888946425-d0fbb18086f6?w=600',
      rawTitle: 'GCC opens 24x7 control room for monsoon disaster preparedness at Ripon Building.',
      rawContent: 'Commissioner inspection at GCC Central Control Room (1913). Over 1,200 field staff on standby across 15 zones with tree-clearing power cutters and diesel suction pumps. Citizens advised to call 1913 helpline for waterlogging assistance. #ChennaiRains #GCC',
      aiHeadline: 'சென்னை மாநகராட்சி ரிப்பன் மாளிகையில் 24 மணி நேர அவசரக் கட்டுப்பாட்டு மையம் தொடக்கம்!',
      aiSummary: 'பருவமழை முன்னெச்சரிக்கை நடவடிக்கையாக சென்னை மாநகராட்சி ரிப்பன் மாளிகையில் 24 மணி நேரமும் செயல்படும் அவசரக் கட்டுப்பாட்டு மையம் திறக்கப்பட்டுள்ளது. 1913 என்ற உதவி எண்ணை அழைத்து பொதுமக்கள் உதவி பெறலாம் என்று அறிவிக்கப்பட்டுள்ளது.',
      aiCategory: 'civic',
      aiLocation: { placeName: 'Ripon Building / Central', neighborhood: 'Zone 5 Royapuram', district: 'Chennai', lat: 13.0838, lng: 80.2707, radiusMeters: 5000 },
      category: 'civic',
      location: 'Chennai'
    },
    {
      platform: 'twitter',
      sourceHandle: '@ChennaiTraffic',
      sourceName: 'Greater Chennai Traffic Police (CCTP)',
      sourceAvatar: 'https://images.unsplash.com/photo-1544717305-2782549b5136?w=200',
      sourceUrl: `https://twitter.com/ChennaiTraffic/status/${Date.now() + 1}`,
      externalPostId: `tw_cctp_${Date.now() + 1}`,
      mediaType: 'image',
      mediaUrl: 'https://images.unsplash.com/photo-1506521781263-d8422e82f27a?w=800',
      thumbnailUrl: 'https://images.unsplash.com/photo-1506521781263-d8422e82f27a?w=600',
      rawTitle: 'Koyambedu Roundabout traffic diversions in place due to flyover resurfacing.',
      rawContent: 'Due to overnight bituminization and road repair work near Koyambedu Omni Bus Stand, heavy commercial vehicles entering from Maduravoyal bypass are diverted via 100 Feet Road. Two-wheelers allowed normal transit. Expect minor delays. #TrafficAdvisory',
      aiHeadline: 'கோயம்பேடு ரவுண்டானா அருகே சாலை சீரமைப்புப் பணி: போக்குவரத்து மாற்றுப்பாதையில் மாற்றம்!',
      aiSummary: 'கோயம்பேடு ரவுண்டானா மற்றும் ஆம்னி பேருந்து நிலையம் அருகே தார்ச்சாலை அமைக்கும் பணிகள் நடைபெறுவதால், மதுரவாயல் பைபாஸ் வழியாக வரும் கனரக வாகனங்கள் 100 அடி சாலை வழியாக மாற்றிவிடப்பட்டுள்ளன.',
      aiCategory: 'traffic',
      aiLocation: { placeName: 'Koyambedu Roundabout', neighborhood: 'Zone 8 Anna Nagar West', district: 'Chennai', lat: 13.0694, lng: 80.1948, radiusMeters: 4000 },
      category: 'traffic',
      location: 'Chennai'
    },
    {
      platform: 'youtube',
      sourceHandle: '@ThanthiTVNews',
      sourceName: 'Thanthi TV (தந்தி டிவி)',
      sourceAvatar: 'https://images.unsplash.com/photo-1590602847861-f357a9332bbc?w=200',
      sourceUrl: `https://www.youtube.com/watch?v=thanthi_${Date.now()}`,
      externalPostId: `yt_thanthi_${Date.now()}`,
      mediaType: 'video',
      mediaUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4',
      thumbnailUrl: 'https://images.unsplash.com/photo-1498084393753-b411b2d26b34?w=600',
      rawTitle: 'திருவள்ளூர் பூண்டி நீர்த்தேக்கத்திற்கு நீர்வரத்து அதிகரிப்பு: உபரிநீர் திறப்பு தயார் நிலை!',
      rawContent: 'நீர்ப்பிடிப்பு பகுதிகளில் பெய்து வரும் கனமழை காரணமாக பூண்டி ஏரிக்கு வினாடிக்கு 4,500 கனஅடி நீர் வந்து கொண்டிருக்கிறது. ஏரியின் பாதுகாப்பைக் கருதி கொசஸ்தலை ஆற்றில் உபரி நீர் திறந்து விடப்படலாம் என பொதுப்பணித்துறை அதிகாரிகள் எச்சரித்துள்ளனர்.',
      aiHeadline: 'பூண்டி நீர்த்தேக்கத்திற்கு நீர்வரத்து தீவிரம்: கொசஸ்தலை ஆற்றுப்படுகை மக்களுக்கு வெள்ள அபாய எச்சரிக்கை!',
      aiSummary: 'திருவள்ளூர் மாவட்டம் பூண்டி நீர்த்தேக்கத்திற்கு நீர்வரத்து வினாடிக்கு 4,500 கனஅடியாக உயர்ந்துள்ளது. பாதுகாப்பு முன்னெச்சரிக்கையாக உபரிநீர் திறக்கப்பட வாய்ப்புள்ளதால் கொசஸ்தலை ஆற்றின் கரையோர மக்கள் பாதுகாப்பாக இருக்குமாறு மாவட்ட ஆட்சியர் எச்சரித்துள்ளார்.',
      aiCategory: 'weather',
      aiLocation: { placeName: 'Poondi Reservoir', neighborhood: 'Poondi / Tiruvallur West', district: 'Tiruvallur', lat: 13.1903, lng: 79.8601, radiusMeters: 8000 },
      category: 'weather',
      location: 'Tiruvallur'
    },
    {
      platform: 'rss',
      sourceHandle: '@PTTVOnlineNews',
      sourceName: 'Puthiya Thalaimurai (புதிய தலைமுறை)',
      sourceAvatar: 'https://images.unsplash.com/photo-1585829365295-ab7cd400c167?w=200',
      sourceUrl: `https://www.puthiyathalaimurai.com/news/${Date.now()}`,
      externalPostId: `rss_pt_${Date.now()}`,
      mediaType: 'image',
      mediaUrl: 'https://images.unsplash.com/photo-1517649763962-0c623266ddc0?w=800',
      thumbnailUrl: 'https://images.unsplash.com/photo-1517649763962-0c623266ddc0?w=600',
      rawTitle: 'சென்னை மெரினா கடற்கரையில் மாற்றுத்திறனாளிகளுக்கான சிறப்பு மரப்பாதை சீரமைப்பு நிறைவு!',
      rawContent: 'மாற்றுத்திறனாளிகள் கடலலை அருகே செல்ல அமைக்கப்பட்டிருந்த சிறப்பு மரப்பாதை அலைசீற்றத்தால் சேதமடைந்திருந்த நிலையில், சென்னை மாநகராட்சி அதனை நவீன முறையில் புதுப்பித்து மீண்டும் பயன்பாட்டுக்கு திறந்து வைத்துள்ளது.',
      aiHeadline: 'மெரினா கடற்கரையில் மாற்றுத்திறனாளிகளுக்கான சிறப்பு மரப்பாதை புதுப்பிக்கப்பட்டு மீண்டும் திறப்பு!',
      aiSummary: 'சென்னை மெரினா கடற்கரையில் மாற்றுத்திறனாளிகளுக்காக அமைக்கப்பட்ட சிறப்பு மரப்பாதையை சென்னை மாநகராட்சி முழுமையாகச் சீரமைத்து பொதுமக்களின் பயன்பாட்டுக்கு மீண்டும் அர்ப்பணித்துள்ளது.',
      aiCategory: 'community',
      aiLocation: { placeName: 'Marina Beach Promenade', neighborhood: 'Zone 9 Mylapore', district: 'Chennai', lat: 13.0499, lng: 80.2824, radiusMeters: 3000 },
      category: 'community',
      location: 'Chennai'
    }
  ];

  // Filter candidates matching user selection
  let candidates = dispatchesCatalog.filter((item) => {
    if (platform !== 'all' && item.platform !== platform) return false;
    if (location !== 'All' && item.location !== location) return false;
    if (category !== 'all' && item.category !== category) return false;
    return true;
  });

  if (candidates.length === 0) {
    candidates = [dispatchesCatalog[0]];
  }

  const newlyFetched: SocialMediaPost[] = [];
  let duplicatesFound = 0;

  for (const c of candidates.slice(0, Number(limit) || 3)) {
    const dupResult = checkDuplicate(c.rawTitle, c.rawContent, c.externalPostId, c.sourceUrl);
    if (dupResult.isDuplicate) duplicatesFound++;

    const newImport: SocialMediaPost = {
      id: `soc_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      platform: c.platform as any,
      sourceHandle: c.sourceHandle,
      sourceName: c.sourceName,
      sourceAvatar: c.sourceAvatar,
      sourceUrl: c.sourceUrl,
      externalPostId: c.externalPostId,
      mediaType: c.mediaType as any,
      mediaUrl: c.mediaUrl,
      thumbnailUrl: c.thumbnailUrl,
      rawTitle: c.rawTitle,
      rawContent: c.rawContent,
      publishedAt: new Date(Date.now() - Math.floor(Math.random() * 7200000)).toISOString(),
      importedAt: new Date().toISOString(),
      aiHeadline: c.aiHeadline,
      aiSummary: c.aiSummary,
      aiCategory: c.aiCategory as any,
      aiLocation: c.aiLocation,
      aiKeywords: ['சென்னை', 'முக்கியசெய்தி', c.aiCategory],
      aiProcessed: true,
      isDuplicate: dupResult.isDuplicate,
      duplicateScore: dupResult.score,
      duplicateMatchedPostId: dupResult.matchedId,
      duplicateMatchedTitle: dupResult.matchedTitle,
      status: 'staged_pending' // STRICT: Never auto-published!
    };

    memSocialImports.unshift(newImport);
    newlyFetched.push(newImport);

    if (hasDb) {
      try {
        await pool.query(
          `INSERT INTO social_media_imports (
            id, platform, source_handle, source_name, source_avatar, source_url, external_post_id,
            media_type, media_url, thumbnail_url, raw_title, raw_content, published_at, imported_at,
            ai_headline, ai_summary, ai_category, ai_location, ai_keywords, ai_processed,
            is_duplicate, duplicate_score, duplicate_matched_post_id, duplicate_matched_title, status
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)`,
          [
            newImport.id, newImport.platform, newImport.sourceHandle, newImport.sourceName, newImport.sourceAvatar,
            newImport.sourceUrl, newImport.externalPostId, newImport.mediaType, newImport.mediaUrl, newImport.thumbnailUrl,
            newImport.rawTitle, newImport.rawContent, newImport.publishedAt, newImport.importedAt,
            newImport.aiHeadline, newImport.aiSummary, newImport.aiCategory, JSON.stringify(newImport.aiLocation),
            JSON.stringify(newImport.aiKeywords), newImport.aiProcessed, newImport.isDuplicate, newImport.duplicateScore,
            newImport.duplicateMatchedPostId || null, newImport.duplicateMatchedTitle || null, newImport.status
          ]
        );
      } catch (dbErr: any) {
        console.warn('[DB Social Import Insert Error]:', dbErr.message);
      }
    }
  }

  res.json({
    success: true,
    data: {
      newlyFetched,
      totalStaged: memSocialImports.filter((p) => p.status === 'staged_pending').length,
      duplicatesFound
    }
  });
});

// 16. AI Editorial Enhancement & Cleansing
apiRouter.post('/social/ai-enhance', async (req: Request, res: Response) => {
  const { id, customPrompt } = req.body;
  const post = memSocialImports.find((p) => p.id === id);

  if (!post) {
    return res.status(404).json({ success: false, error: 'Social media dispatch not found' });
  }

  // Simulate rich AI journalism processing
  let enhancedHeadline = post.aiHeadline || post.rawTitle;
  let enhancedSummary = post.aiSummary || post.rawContent;
  let enhancedCategory = post.aiCategory || 'civic';

  // Format clean Tamil headline (remove hashtags & RT symbols)
  enhancedHeadline = enhancedHeadline
    .replace(/(#\w+|RT\s+|https?:\/\/\S+)/gi, '')
    .trim();
  if (!enhancedHeadline.endsWith('!') && !enhancedHeadline.endsWith('.')) {
    enhancedHeadline += ' - புதிய விவரங்கள்!';
  }

  enhancedSummary = `【அதிகாரப்பூர்வ அறிக்கை】: ${enhancedSummary.replace(/(#\w+|https?:\/\/\S+)/gi, '').trim()}`;

  post.aiHeadline = enhancedHeadline;
  post.aiSummary = enhancedSummary;
  post.aiProcessed = true;

  if (hasDb) {
    try {
      await pool.query(
        `UPDATE social_media_imports SET
          ai_headline = $1,
          ai_summary = $2,
          ai_processed = true,
          updated_at = NOW()
         WHERE id = $3`,
        [post.aiHeadline, post.aiSummary, id]
      );
    } catch (err: any) {
      console.warn('[DB AI Enhance Error]:', err.message);
    }
  }

  res.json({ success: true, data: post });
});

// 17. Approve & Publish Staged Item to Public Feed (Direct publish is NEVER allowed)
apiRouter.post('/social/approve', async (req: Request, res: Response) => {
  const {
    id,
    headline,
    caption,
    category,
    location,
    priceAward = 100,
    rpmRate = 350,
    isBreaking = false,
    reviewerDesk = 'Chennai Bureau Editorial Desk',
    sourceCitation
  } = req.body;

  const staged = memSocialImports.find((p) => p.id === id);
  if (!staged) {
    return res.status(404).json({ success: false, error: 'Staged dispatch not found' });
  }

  const generatedPostId = `post_soc_${Date.now()}`;
  const finalHeadline = headline || staged.aiHeadline || staged.rawTitle;
  const finalCaption = caption || staged.aiSummary || staged.rawContent;
  const finalCategory = category || staged.aiCategory || 'civic';
  const finalLocation = location || staged.aiLocation || { placeName: 'Chennai Hub', lat: 13.0827, lng: 80.2707, radiusMeters: 4000 };

  const newPost: VideoPost = {
    id: generatedPostId,
    creatorId: 'usr_tn_001',
    creatorName: staged.sourceName,
    creatorHandle: staged.sourceHandle.replace('@', ''),
    creatorAvatar: staged.sourceAvatar || 'https://images.unsplash.com/photo-1585829365295-ab7cd400c167?w=200',
    creatorVerified: true,
    type: staged.mediaType,
    mediaUrl: staged.mediaUrl,
    thumbnailUrl: staged.thumbnailUrl || staged.mediaUrl,
    headline: finalHeadline,
    caption: finalCaption,
    category: finalCategory,
    location: finalLocation,
    sourceCitation: sourceCitation || `Official Feed: ${staged.sourceName} (${staged.sourceHandle})`,
    durationSeconds: 30,
    status: 'published',
    viewCount: 0,
    qualifiedViewCount: 0,
    likeCount: 0,
    commentCount: 0,
    shareCount: 0,
    isBreaking: Boolean(isBreaking),
    adminReviewStatus: 'verified_approved',
    adminPayoutAmount: priceAward,
    priceAward,
    rpmRate,
    adminBountyAwarded: isBreaking ? 150 : 0,
    adminDisbursedDate: new Date().toISOString(),
    adminReviewerDesk: reviewerDesk,
    createdAt: new Date().toISOString()
  };

  // Add to live news feed
  memPosts.unshift(newPost);

  // Update staged item status
  staged.status = 'approved_published';
  staged.publishedPostId = newPost.id;
  staged.reviewedBy = reviewerDesk;
  staged.reviewedAt = new Date().toISOString();

  if (hasDb) {
    try {
      // 1. Insert into video_posts
      await pool.query(
        `INSERT INTO video_posts (
          id, creator_id, creator_name, creator_handle, creator_avatar, creator_verified,
          type, media_url, thumbnail_url, headline, caption, category, location,
          source_citation, duration_seconds, status, is_breaking, admin_review_status,
          admin_payout_amount, price_award, rpm_rate, admin_bounty_awarded, created_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23
        )`,
        [
          newPost.id, newPost.creatorId, newPost.creatorName, newPost.creatorHandle, newPost.creatorAvatar, newPost.creatorVerified,
          newPost.type, newPost.mediaUrl, newPost.thumbnailUrl, newPost.headline, newPost.caption, newPost.category,
          JSON.stringify(newPost.location), newPost.sourceCitation, newPost.durationSeconds, newPost.status, newPost.isBreaking,
          newPost.adminReviewStatus, newPost.adminPayoutAmount, newPost.priceAward, newPost.rpmRate, newPost.adminBountyAwarded,
          newPost.createdAt
        ]
      );

      // 2. Update social_media_imports status
      await pool.query(
        `UPDATE social_media_imports SET
          status = 'approved_published',
          published_post_id = $1,
          reviewed_by = $2,
          reviewed_at = NOW(),
          updated_at = NOW()
         WHERE id = $3`,
        [newPost.id, reviewerDesk, id]
      );
    } catch (err: any) {
      console.warn('[DB Social Approve Error]:', err.message);
    }
  }

  res.json({ success: true, data: { post: staged, publishedPost: newPost } });
});

// 18. Reject / Discard Staged Social Dispatch
apiRouter.post('/social/reject', async (req: Request, res: Response) => {
  const { id, reason = 'Duplicate or outside coverage zone' } = req.body;
  const staged = memSocialImports.find((p) => p.id === id);

  if (!staged) {
    return res.status(404).json({ success: false, error: 'Staged dispatch not found' });
  }

  staged.status = 'rejected';
  staged.rejectionReason = reason;

  if (hasDb) {
    try {
      await pool.query(
        `UPDATE social_media_imports SET
          status = 'rejected',
          rejection_reason = $1,
          updated_at = NOW()
         WHERE id = $2`,
        [reason, id]
      );
    } catch (err: any) {
      console.warn('[DB Social Reject Error]:', err.message);
    }
  }

  res.json({ success: true, data: staged });
});

// 19. Delete Social Media Staged Item
apiRouter.delete('/social/imports/:id', async (req: Request, res: Response) => {
  const { id } = req.params;
  memSocialImports = memSocialImports.filter((p) => p.id !== id);

  if (hasDb) {
    try {
      await pool.query('DELETE FROM social_media_imports WHERE id = $1', [id]);
    } catch (err: any) {
      console.warn('[DB Social Import Delete Error]:', err.message);
    }
  }

  res.json({ success: true, message: 'Social media dispatch deleted successfully' });
});

// ==========================================
// 20. COPYRIGHT REPORTS & STRIKES (YouTube 3-Strike System)
// ==========================================

// GET /api/copyright/reports - List all copyright reports
apiRouter.get('/copyright/reports', async (req: Request, res: Response) => {
  const { status } = req.query;

  if (hasDb) {
    try {
      let query = `
        SELECT
          cr.*,
          vp.headline as post_title,
          vp.media_url as post_media_url,
          vp.thumbnail_url as post_thumbnail_url,
          vp.creator_id as post_creator_id,
          vp.creator_name as post_creator_name,
          vp.creator_handle as post_creator_handle
        FROM copyright_reports cr
        LEFT JOIN video_posts vp ON cr.post_id = vp.id
      `;
      const params: any[] = [];
      if (status && status !== 'all') {
        query += ` WHERE cr.status = $1`;
        params.push(status);
      }
      query += ` ORDER BY cr.created_at DESC`;

      const result = await pool.query(query, params);
      const reports = result.rows.map(mapReportRow);
      return res.json({ success: true, count: reports.length, data: reports, source: 'supabase_postgres' });
    } catch (err: any) {
      console.warn('[DB Copyright Reports Query Error]:', err.message);
    }
  }

  let filtered = [...memReports];
  if (status && status !== 'all') {
    filtered = filtered.filter((r) => r.status === status);
  }
  res.json({ success: true, count: filtered.length, data: filtered, source: 'in_memory' });
});

// POST /api/copyright/reports - Submit a user copyright infringement claim
apiRouter.post('/copyright/reports', async (req: Request, res: Response) => {
  const {
    postId,
    claimantName,
    claimantEmail,
    claimantRelation = 'owner',
    originalWorkTitle,
    originalWorkUrl,
    infringementType = 'full_video',
    infringementTimestamp,
    description,
    reporterUserId
  } = req.body;

  if (!postId || !claimantName || !claimantEmail || !originalWorkTitle || !description) {
    return res.status(400).json({
      success: false,
      error: 'Missing required copyright claim fields (postId, claimantName, claimantEmail, originalWorkTitle, description).'
    });
  }

  // Find post details to attach metadata
  let targetPost: VideoPost | undefined = memPosts.find((p) => p.id === postId);
  if (!targetPost && hasDb) {
    try {
      const pRes = await pool.query('SELECT * FROM video_posts WHERE id = $1', [postId]);
      if (pRes.rows.length > 0) {
        targetPost = mapPostRow(pRes.rows[0]);
      }
    } catch (err: any) {
      console.warn('[DB Post lookup for report error]:', err.message);
    }
  }

  const reportId = `cr_rep_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const now = new Date().toISOString();

  const newReport: CopyrightReport = {
    id: reportId,
    postId,
    postTitle: targetPost?.headline || 'Reported News Video',
    postMediaUrl: targetPost?.mediaUrl || '',
    postThumbnailUrl: targetPost?.thumbnailUrl || targetPost?.mediaUrl || '',
    postCreatorId: targetPost?.creatorId || 'usr_tn_001',
    postCreatorName: targetPost?.creatorName || 'Citizen Reporter',
    postCreatorHandle: targetPost?.creatorHandle || 'citizen_reporter',
    reporterUserId: reporterUserId || undefined,
    claimantName: claimantName.trim(),
    claimantEmail: claimantEmail.trim().toLowerCase(),
    claimantRelation,
    originalWorkTitle: originalWorkTitle.trim(),
    originalWorkUrl: originalWorkUrl?.trim() || undefined,
    infringementType,
    infringementTimestamp: infringementTimestamp?.trim() || undefined,
    description: description.trim(),
    status: 'pending',
    createdAt: now,
    updatedAt: now
  };

  memReports.unshift(newReport);

  if (hasDb) {
    try {
      await pool.query(
        `INSERT INTO copyright_reports (
          id, post_id, reporter_user_id, claimant_name, claimant_email, claimant_relation,
          original_work_title, original_work_url, infringement_type, infringement_timestamp,
          description, status, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
        )`,
        [
          newReport.id,
          newReport.postId,
          newReport.reporterUserId || null,
          newReport.claimantName,
          newReport.claimantEmail,
          newReport.claimantRelation,
          newReport.originalWorkTitle,
          newReport.originalWorkUrl || null,
          newReport.infringementType,
          newReport.infringementTimestamp || null,
          newReport.description,
          newReport.status,
          newReport.createdAt,
          newReport.updatedAt
        ]
      );
    } catch (err: any) {
      console.warn('[DB Insert Copyright Report Error]:', err.message);
    }
  }

  // Create acknowledgement notification for reporter if logged in
  if (reporterUserId) {
    const notif: AppNotification = {
      id: `notif_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      userId: reporterUserId,
      title: 'Copyright Infringement Claim Received',
      message: `Your copyright claim for "${newReport.postTitle}" (Ref: ${reportId}) has been submitted to the Spotlight Bureau for priority review.`,
      type: 'report_status',
      read: false,
      metadata: { reportId, postId },
      createdAt: now
    };
    memNotifications.unshift(notif);
    if (hasDb) {
      try {
        await pool.query(
          `INSERT INTO user_notifications (id, user_id, title, message, type, read, metadata, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [notif.id, notif.userId, notif.title, notif.message, notif.type, notif.read, JSON.stringify(notif.metadata), notif.createdAt]
        );
      } catch {}
    }
  }

  res.status(201).json({
    success: true,
    data: newReport,
    message: 'Copyright infringement claim registered. Admin review pending.'
  });
});

// POST /api/copyright/reports/:id/review - Admin approves or rejects copyright report
apiRouter.post('/copyright/reports/:id/review', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { action, notes = '', reviewerName = 'SuperAdmin Bureau Desk' } = req.body;

  if (action !== 'approved' && action !== 'rejected') {
    return res.status(400).json({ success: false, error: 'action must be "approved" or "rejected"' });
  }

  // Locate report
  let report = memReports.find((r) => r.id === id);
  if (!report && hasDb) {
    try {
      const rRes = await pool.query(`
        SELECT cr.*, vp.headline as post_title, vp.creator_id as post_creator_id, vp.creator_name as post_creator_name, vp.creator_handle as post_creator_handle
        FROM copyright_reports cr
        LEFT JOIN video_posts vp ON cr.post_id = vp.id
        WHERE cr.id = $1
      `, [id]);
      if (rRes.rows.length > 0) {
        report = mapReportRow(rRes.rows[0]);
      }
    } catch (err: any) {
      console.warn('[DB fetch report error]:', err.message);
    }
  }

  if (!report) {
    return res.status(404).json({ success: false, error: 'Copyright report not found' });
  }

  const now = new Date().toISOString();
  report.status = action;
  report.adminNotes = notes;
  report.reviewedBy = reviewerName;
  report.reviewedAt = now;
  report.updatedAt = now;

  // DB update report
  if (hasDb) {
    try {
      await pool.query(
        `UPDATE copyright_reports SET
          status = $1,
          admin_notes = $2,
          reviewed_by = $3,
          reviewed_at = $4,
          updated_at = NOW()
         WHERE id = $5`,
        [action, notes, reviewerName, now, id]
      );
    } catch (err: any) {
      console.warn('[DB update report review error]:', err.message);
    }
  }

  // REJECTION FLOW
  if (action === 'rejected') {
    // Notify claimant/reporter
    if (report.reporterUserId) {
      const notif: AppNotification = {
        id: `notif_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        userId: report.reporterUserId,
        title: 'Copyright Report Dismissed',
        message: `Your infringement claim regarding "${report.postTitle}" was reviewed and dismissed by the Bureau: ${notes || 'Fair use / insufficient proof of ownership.'}`,
        type: 'report_status',
        read: false,
        metadata: { reportId: report.id, reason: notes },
        createdAt: now
      };
      memNotifications.unshift(notif);
      if (hasDb) {
        try {
          await pool.query(
            `INSERT INTO user_notifications (id, user_id, title, message, type, read, metadata, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [notif.id, notif.userId, notif.title, notif.message, notif.type, notif.read, JSON.stringify(notif.metadata), notif.createdAt]
          );
        } catch {}
      }
    }
    return res.json({ success: true, data: report, message: 'Copyright report dismissed.' });
  }

  // APPROVAL FLOW: Content Takedown & YouTube 3-Strike Incrementation
  const creatorId = report.postCreatorId || 'usr_tn_001';

  // 1. Take down the offending video post immediately
  const postIdx = memPosts.findIndex((p) => p.id === report!.postId);
  if (postIdx >= 0) {
    memPosts[postIdx].status = 'copyright_takedown';
  }

  if (hasDb) {
    try {
      await pool.query(
        `UPDATE video_posts SET status = 'copyright_takedown', updated_at = NOW() WHERE id = $1`,
        [report.postId]
      );
    } catch (err: any) {
      console.warn('[DB post takedown error]:', err.message);
    }
  }

  // 2. Count creator's current active strikes
  let currentActiveStrikes = 0;
  if (hasDb) {
    try {
      const strikeRes = await pool.query(
        `SELECT COUNT(*) FROM copyright_strikes WHERE user_id = $1 AND status = 'active' AND expires_at > NOW()`,
        [creatorId]
      );
      currentActiveStrikes = parseInt(strikeRes.rows[0].count, 10) || 0;
    } catch (err: any) {
      console.warn('[DB active strikes count error]:', err.message);
      currentActiveStrikes = memStrikes.filter((s) => s.userId === creatorId && s.status === 'active').length;
    }
  } else {
    currentActiveStrikes = memStrikes.filter((s) => s.userId === creatorId && s.status === 'active').length;
  }

  const newStrikeNumber = Math.min(3, currentActiveStrikes + 1);
  const expiresAt = new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString(); // 90 days validity

  // 3. Record new Copyright Strike
  const strikeId = `cr_strk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const newStrike: CopyrightStrike = {
    id: strikeId,
    userId: creatorId,
    userName: report.postCreatorName,
    userHandle: report.postCreatorHandle,
    reportId: report.id,
    postId: report.postId,
    postTitle: report.postTitle,
    strikeNumber: newStrikeNumber,
    reason: notes || `Copyright infringement claim by ${report.claimantName} (${report.originalWorkTitle})`,
    claimantName: report.claimantName,
    status: 'active',
    expiresAt,
    createdAt: now,
    updatedAt: now
  };

  memStrikes.unshift(newStrike);

  if (hasDb) {
    try {
      await pool.query(
        `INSERT INTO copyright_strikes (
          id, user_id, report_id, post_id, post_title, strike_number, reason,
          claimant_name, status, expires_at, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12
        )`,
        [
          newStrike.id,
          newStrike.userId,
          newStrike.reportId,
          newStrike.postId,
          newStrike.postTitle,
          newStrike.strikeNumber,
          newStrike.reason,
          newStrike.claimantName,
          newStrike.status,
          newStrike.expiresAt,
          newStrike.createdAt,
          newStrike.updatedAt
        ]
      );
    } catch (err: any) {
      console.warn('[DB Insert Strike Error]:', err.message);
    }
  }

  // 4. Update User: strike count and potential upload block
  const shouldBlockUpload = newStrikeNumber >= 3;
  const blockReason = shouldBlockUpload ? 'Account upload privileges suspended due to 3 active copyright strikes.' : undefined;

  if (memUser.id === creatorId) {
    memUser.copyrightStrikesCount = newStrikeNumber;
    if (shouldBlockUpload) {
      memUser.uploadBlocked = true;
      memUser.uploadBlockedReason = blockReason;
      memUser.uploadBlockedAt = now;
    }
  }

  if (hasDb) {
    try {
      await pool.query(
        `UPDATE users SET
          copyright_strikes_count = $1,
          upload_blocked = $2,
          upload_blocked_reason = $3,
          upload_blocked_at = $4,
          updated_at = NOW()
         WHERE id = $5`,
        [newStrikeNumber, shouldBlockUpload, blockReason || null, shouldBlockUpload ? now : null, creatorId]
      );
    } catch (err: any) {
      console.warn('[DB User strike increment error]:', err.message);
    }
  }

  // 5. Send High-Urgency Notifications
  // Creator notification
  const creatorNotif: AppNotification = {
    id: `notif_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    userId: creatorId,
    title: shouldBlockUpload
      ? `Copyright Strike 3 of 3 — Upload Privileges Suspended`
      : newStrikeNumber === 2
      ? `Copyright Strike 2 of 3 — Final Upload Warning`
      : `Copyright Strike 1 of 3 Issued`,
    message: shouldBlockUpload
      ? `Your video "${report.postTitle}" was taken down following a copyright claim from ${report.claimantName}. Because your channel has accumulated 3 active strikes, your upload privileges have been locked.`
      : newStrikeNumber === 2
      ? `Your video "${report.postTitle}" was removed due to copyright infringement. This is your 2nd strike. Receiving 1 more strike within 90 days will suspend your ability to upload.`
      : `Your video "${report.postTitle}" was removed due to copyright infringement claimed by ${report.claimantName}. Strikes remain active for 90 days. Please review Spotlight Community Guidelines.`,
    type: shouldBlockUpload ? 'upload_blocked' : 'copyright_strike',
    read: false,
    metadata: {
      strikeId: newStrike.id,
      strikeNumber: newStrikeNumber,
      reportId: report.id,
      postId: report.postId,
      postTitle: report.postTitle,
      claimantName: report.claimantName,
      expiresAt
    },
    createdAt: now
  };

  memNotifications.unshift(creatorNotif);

  if (hasDb) {
    try {
      await pool.query(
        `INSERT INTO user_notifications (id, user_id, title, message, type, read, metadata, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [creatorNotif.id, creatorNotif.userId, creatorNotif.title, creatorNotif.message, creatorNotif.type, creatorNotif.read, JSON.stringify(creatorNotif.metadata), creatorNotif.createdAt]
      );
    } catch (err: any) {
      console.warn('[DB creator notif error]:', err.message);
    }
  }

  // Claimant notification (if registered)
  if (report.reporterUserId) {
    const claimantNotif: AppNotification = {
      id: `notif_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      userId: report.reporterUserId,
      title: 'Copyright Infringement Claim Approved',
      message: `Your infringement claim regarding "${report.postTitle}" has been verified and approved. The content has been taken down and a strike was issued.`,
      type: 'report_status',
      read: false,
      metadata: { reportId: report.id, postId: report.postId },
      createdAt: now
    };
    memNotifications.unshift(claimantNotif);
    if (hasDb) {
      try {
        await pool.query(
          `INSERT INTO user_notifications (id, user_id, title, message, type, read, metadata, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [claimantNotif.id, claimantNotif.userId, claimantNotif.title, claimantNotif.message, claimantNotif.type, claimantNotif.read, JSON.stringify(claimantNotif.metadata), claimantNotif.createdAt]
        );
      } catch {}
    }
  }

  res.json({
    success: true,
    data: report,
    strike: newStrike,
    newStrikeNumber,
    uploadBlocked: shouldBlockUpload,
    message: `Report approved. Content taken down. Strike ${newStrikeNumber} of 3 recorded.${shouldBlockUpload ? ' Upload privileges locked.' : ''}`
  });
});

// GET /api/copyright/strikes - List all strikes
apiRouter.get('/copyright/strikes', async (_req: Request, res: Response) => {
  if (hasDb) {
    try {
      const result = await pool.query(`
        SELECT cs.*, u.display_name as user_name, u.handle as user_handle
        FROM copyright_strikes cs
        LEFT JOIN users u ON cs.user_id = u.id
        ORDER BY cs.created_at DESC
      `);
      const strikes = result.rows.map(mapStrikeRow);
      return res.json({ success: true, count: strikes.length, data: strikes, source: 'supabase_postgres' });
    } catch (err: any) {
      console.warn('[DB strikes query error]:', err.message);
    }
  }

  res.json({ success: true, count: memStrikes.length, data: memStrikes, source: 'in_memory' });
});

// POST /api/copyright/strikes/:id/revoke - Revoke a strike (Counter-Notification or Appeal)
apiRouter.post('/copyright/strikes/:id/revoke', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { reason = 'Counter-notification accepted / Claimant retracted claim' } = req.body;

  let strike = memStrikes.find((s) => s.id === id);
  if (!strike && hasDb) {
    try {
      const sRes = await pool.query('SELECT * FROM copyright_strikes WHERE id = $1', [id]);
      if (sRes.rows.length > 0) {
        strike = mapStrikeRow(sRes.rows[0]);
      }
    } catch (err: any) {
      console.warn('[DB fetch strike for revoke error]:', err.message);
    }
  }

  if (!strike) {
    return res.status(404).json({ success: false, error: 'Strike not found' });
  }

  const now = new Date().toISOString();
  strike.status = 'revoked';
  strike.updatedAt = now;

  if (hasDb) {
    try {
      await pool.query(
        `UPDATE copyright_strikes SET status = 'revoked', updated_at = NOW() WHERE id = $1`,
        [id]
      );
    } catch (err: any) {
      console.warn('[DB strike revoke error]:', err.message);
    }
  }

  // Recalculate remaining active strikes for creator
  const creatorId = strike.userId;
  let remainingStrikes = 0;
  if (hasDb) {
    try {
      const countRes = await pool.query(
        `SELECT COUNT(*) FROM copyright_strikes WHERE user_id = $1 AND status = 'active' AND expires_at > NOW()`,
        [creatorId]
      );
      remainingStrikes = parseInt(countRes.rows[0].count, 10) || 0;
    } catch {
      remainingStrikes = memStrikes.filter((s) => s.userId === creatorId && s.status === 'active').length;
    }
  } else {
    remainingStrikes = memStrikes.filter((s) => s.userId === creatorId && s.status === 'active').length;
  }

  const isBlocked = remainingStrikes >= 3;

  if (memUser.id === creatorId) {
    memUser.copyrightStrikesCount = remainingStrikes;
    memUser.uploadBlocked = isBlocked;
    if (!isBlocked) memUser.uploadBlockedReason = undefined;
  }

  if (hasDb) {
    try {
      await pool.query(
        `UPDATE users SET
          copyright_strikes_count = $1,
          upload_blocked = $2,
          upload_blocked_reason = $3,
          updated_at = NOW()
         WHERE id = $4`,
        [remainingStrikes, isBlocked, isBlocked ? '3 active copyright strikes on account' : null, creatorId]
      );
    } catch (err: any) {
      console.warn('[DB update user after strike revoke error]:', err.message);
    }
  }

  // Notify creator of strike revocation
  const notif: AppNotification = {
    id: `notif_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    userId: creatorId,
    title: 'Copyright Strike Revoked',
    message: `A copyright strike against "${strike.postTitle || 'your video'}" was revoked (${reason}). Your standing is now ${remainingStrikes} of 3 strikes.${!isBlocked ? ' Upload privileges are active.' : ''}`,
    type: 'strike_revoked',
    read: false,
    metadata: { strikeId: strike.id, remainingStrikes, reason },
    createdAt: now
  };
  memNotifications.unshift(notif);
  if (hasDb) {
    try {
      await pool.query(
        `INSERT INTO user_notifications (id, user_id, title, message, type, read, metadata, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [notif.id, notif.userId, notif.title, notif.message, notif.type, notif.read, JSON.stringify(notif.metadata), notif.createdAt]
      );
    } catch {}
  }

  res.json({
    success: true,
    data: strike,
    remainingStrikes,
    uploadBlocked: isBlocked,
    message: `Strike revoked. Active strikes: ${remainingStrikes}/3.`
  });
});

// ==========================================
// 21. NOTIFICATIONS ENDPOINTS
// ==========================================

// GET /api/notifications - Get current user notifications
apiRouter.get('/notifications', async (req: Request, res: Response) => {
  const userId = (req.query.userId as string) || 'usr_tn_001';

  if (hasDb) {
    try {
      const result = await pool.query(
        `SELECT * FROM user_notifications WHERE user_id = $1 AND id != 'notif_welcome' AND title NOT LIKE '%Community Standing Notice%' ORDER BY created_at DESC LIMIT 50`,
        [userId]
      );
      const notifs = result.rows.map(mapNotificationRow);
      return res.json({ success: true, count: notifs.length, data: notifs, source: 'supabase_postgres' });
    } catch (err: any) {
      console.warn('[DB notifications query error]:', err.message);
    }
  }

  try {
    const supaUrl = process.env.SUPABASE_URL || 'https://xylbmwffyaoojnvrjmlx.supabase.co';
    const supaKey =
      process.env.SUPABASE_ANON_KEY ||
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh5bGJtd2ZmeWFvb2pudnJqbWx4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQ3MTk4MzYsImV4cCI6MjExMDI5NTgzNn0._hBoUkJRX9y84qa9lPnFNFDx5OzidF5hKQ0c3Rft_BQ';
    const supaRes = await fetch(
      `${supaUrl}/rest/v1/user_notifications?user_id=eq.${encodeURIComponent(userId)}&order=created_at.desc&limit=50`,
      { headers: { apikey: supaKey, Authorization: `Bearer ${supaKey}` } }
    );
    if (supaRes.ok) {
      const rows = (await supaRes.json()) as any[];
      if (Array.isArray(rows) && rows.length > 0) {
        const mapped = rows
          .filter((n) => n.id !== 'notif_welcome' && !n.title?.includes('Community Standing Notice'))
          .map(mapNotificationRow);
        return res.json({ success: true, count: mapped.length, data: mapped, source: 'supabase_rest' });
      }
    }
  } catch {}

  const userNotifs = memNotifications.filter(
    (n) => (n.userId === userId || n.userId === 'all') &&
      n.id !== 'notif_welcome' &&
      !n.title?.includes('Community Standing Notice')
  );
  res.json({ success: true, count: userNotifs.length, data: userNotifs, source: 'in_memory' });
});

// PATCH /api/notifications/:id/read - Mark notification as read
apiRouter.patch('/notifications/:id/read', async (req: Request, res: Response) => {
  const { id } = req.params;
  const notif = memNotifications.find((n) => n.id === id);
  if (notif) notif.read = true;

  if (hasDb) {
    try {
      await pool.query('UPDATE user_notifications SET read = true WHERE id = $1', [id]);
    } catch (err: any) {
      console.warn('[DB mark notification read error]:', err.message);
    }
  }

  try {
    const supaUrl = process.env.SUPABASE_URL || 'https://xylbmwffyaoojnvrjmlx.supabase.co';
    const supaKey =
      process.env.SUPABASE_ANON_KEY ||
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh5bGJtd2ZmeWFvb2pudnJqbWx4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQ3MTk4MzYsImV4cCI6MjExMDI5NTgzNn0._hBoUkJRX9y84qa9lPnFNFDx5OzidF5hKQ0c3Rft_BQ';
    await fetch(`${supaUrl}/rest/v1/user_notifications?id=eq.${encodeURIComponent(String(id))}`, {
      method: 'PATCH',
      headers: { apikey: supaKey, Authorization: `Bearer ${supaKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ read: true })
    });
  } catch {}

  res.json({ success: true, id, read: true });
});

// POST /api/notifications/mark-all-read - Mark all as read for user
apiRouter.post('/notifications/mark-all-read', async (req: Request, res: Response) => {
  const userId = (req.body.userId as string) || 'usr_tn_001';

  memNotifications.forEach((n) => {
    if (n.userId === userId || n.userId === 'all') n.read = true;
  });

  if (hasDb) {
    try {
      await pool.query('UPDATE user_notifications SET read = true WHERE user_id = $1', [userId]);
    } catch (err: any) {
      console.warn('[DB mark all read error]:', err.message);
    }
  }

  try {
    const supaUrl = process.env.SUPABASE_URL || 'https://xylbmwffyaoojnvrjmlx.supabase.co';
    const supaKey =
      process.env.SUPABASE_ANON_KEY ||
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh5bGJtd2ZmeWFvb2pudnJqbWx4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQ3MTk4MzYsImV4cCI6MjExMDI5NTgzNn0._hBoUkJRX9y84qa9lPnFNFDx5OzidF5hKQ0c3Rft_BQ';
    await fetch(`${supaUrl}/rest/v1/user_notifications?user_id=eq.${encodeURIComponent(userId)}`, {
      method: 'PATCH',
      headers: { apikey: supaKey, Authorization: `Bearer ${supaKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ read: true })
    });
  } catch {}

  res.json({ success: true, message: 'All notifications marked as read' });
});

// ==========================================
// 22. VIDEO PLAYBACK ERROR MONITORING (ADMIN-ONLY VISIBILITY)
// ==========================================

interface VideoPlaybackErrorReport {
  id: string;
  videoId: string;
  section: 'Reels' | 'News';
  mediaUrl: string;
  errorType: string;
  errorMessage: string;
  userId?: string;
  ownerId?: string;
  ownerName?: string;
  ownerHandle?: string;
  headline?: string;
  timestamp: string;
  lastTimestamp?: string;
  occurrences: number;
  status: 'open' | 'resolved' | 'removed';
  resolvedBy?: string;
  resolvedAt?: string;
}

const VIDEO_ERRORS_SETTINGS_KEY = 'video_playback_errors_v1';
let memVideoErrorReports: VideoPlaybackErrorReport[] = [];

async function loadVideoErrorReports(): Promise<VideoPlaybackErrorReport[]> {
  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/app_settings?key=eq.${VIDEO_ERRORS_SETTINGS_KEY}&select=value&limit=1`,
      {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`
        }
      }
    );
    if (res.ok) {
      const rows = await res.json();
      if (Array.isArray(rows) && rows.length > 0 && Array.isArray(rows[0]?.value)) {
        memVideoErrorReports = rows[0].value;
        return memVideoErrorReports;
      }
    }
  } catch (err: any) {
    console.warn('[Video Errors REST load notice]:', err?.message || err);
  }

  if (hasDb) {
    try {
      const result = await pool.query('SELECT value FROM app_settings WHERE key = $1 LIMIT 1', [
        VIDEO_ERRORS_SETTINGS_KEY
      ]);
      if (result.rows.length > 0 && Array.isArray(result.rows[0]?.value)) {
        memVideoErrorReports = result.rows[0].value;
        return memVideoErrorReports;
      }
    } catch (err: any) {
      console.warn('[Video Errors Pool load notice]:', err?.message || err);
    }
  }

  return memVideoErrorReports;
}

async function saveVideoErrorReports(list: VideoPlaybackErrorReport[]): Promise<void> {
  const trimmed = list.slice(0, 200);
  memVideoErrorReports = trimmed;
  const nowIso = new Date().toISOString();

  try {
    await fetch(`${SUPABASE_URL}/rest/v1/app_settings?on_conflict=key`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=representation'
      },
      body: JSON.stringify({
        key: VIDEO_ERRORS_SETTINGS_KEY,
        value: trimmed,
        updated_at: nowIso
      })
    });
  } catch (err: any) {
    console.warn('[Video Errors REST save notice]:', err?.message || err);
  }

  if (hasDb) {
    try {
      await pool.query(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [VIDEO_ERRORS_SETTINGS_KEY, JSON.stringify(trimmed)]
      );
    } catch (err: any) {
      console.warn('[Video Errors Pool save notice]:', err?.message || err);
    }
  }
}

async function resolveVideoOwnerDetails(
  videoId: string,
  section: 'Reels' | 'News'
): Promise<{ ownerId?: string; ownerName?: string; ownerHandle?: string; headline?: string; mediaUrl?: string }> {
  const localPost = memPosts.find((p) => p.id === videoId);
  if (localPost) {
    return {
      ownerId: localPost.creatorId,
      ownerName: localPost.creatorName,
      ownerHandle: localPost.creatorHandle,
      headline: localPost.headline,
      mediaUrl: localPost.mediaUrl
    };
  }

  try {
    const vpRes = await fetch(
      `${SUPABASE_URL}/rest/v1/video_posts?id=eq.${encodeURIComponent(videoId)}&select=id,creator_id,creator_name,creator_handle,headline,media_url&limit=1`,
      {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`
        }
      }
    );
    if (vpRes.ok) {
      const rows = await vpRes.json();
      if (Array.isArray(rows) && rows.length > 0) {
        const r = rows[0];
        return {
          ownerId: r.creator_id || undefined,
          ownerName: r.creator_name || undefined,
          ownerHandle: r.creator_handle || undefined,
          headline: r.headline || undefined,
          mediaUrl: r.media_url || undefined
        };
      }
    }

    if (section === 'News') {
      const npRes = await fetch(
        `${SUPABASE_URL}/rest/v1/news_posts?id=eq.${encodeURIComponent(videoId)}&select=id,user_id,creator_id,author_name,headline,video_url&limit=1`,
        {
          headers: {
            apikey: SUPABASE_ANON_KEY,
            Authorization: `Bearer ${SUPABASE_ANON_KEY}`
          }
        }
      );
      if (npRes.ok) {
        const rows = await npRes.json();
        if (Array.isArray(rows) && rows.length > 0) {
          const r = rows[0];
          return {
            ownerId: r.creator_id || r.user_id || undefined,
            ownerName: r.author_name || undefined,
            headline: r.headline || undefined,
            mediaUrl: r.video_url || undefined
          };
        }
      }
    }
  } catch {}

  return {};
}

// POST /api/video-errors/report - Silent telemetry from Reels / News players
apiRouter.post('/video-errors/report', async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const videoId = String(body.videoId || '').trim();
    const errorType = String(body.errorType || '').trim();
    if (!videoId || !errorType) {
      return res.status(400).json({ success: false, error: 'videoId and errorType are required' });
    }

    const section: 'Reels' | 'News' = body.section === 'News' ? 'News' : 'Reels';
    const nowIso = body.timestamp ? String(body.timestamp) : new Date().toISOString();
    const reqUserId = getUserIdFromRequest(req) || (body.userId ? String(body.userId).trim() : undefined);

    let ownerId = body.ownerId ? String(body.ownerId).trim() : undefined;
    let ownerName = body.ownerName ? String(body.ownerName).trim() : undefined;
    let ownerHandle = body.ownerHandle ? String(body.ownerHandle).trim() : undefined;
    let headline = body.headline ? String(body.headline).trim() : undefined;
    let mediaUrl = body.mediaUrl ? String(body.mediaUrl).trim() : '';

    if (!ownerId || !ownerName || !headline || !mediaUrl) {
      const enriched = await resolveVideoOwnerDetails(videoId, section);
      ownerId = ownerId || enriched.ownerId;
      ownerName = ownerName || enriched.ownerName;
      ownerHandle = ownerHandle || enriched.ownerHandle;
      headline = headline || enriched.headline;
      mediaUrl = mediaUrl || enriched.mediaUrl || '';
    }

    const existingList = await loadVideoErrorReports();
    const nowMs = Date.now();
    const dedupeIdx = existingList.findIndex(
      (item) =>
        item.videoId === videoId &&
        item.section === section &&
        item.status === 'open' &&
        nowMs - new Date(item.lastTimestamp || item.timestamp).getTime() < 5 * 60 * 1000
    );

    let reportId: string;
    let updatedList: VideoPlaybackErrorReport[];

    if (dedupeIdx >= 0) {
      const existing = existingList[dedupeIdx];
      reportId = existing.id;
      const updatedItem: VideoPlaybackErrorReport = {
        ...existing,
        errorType,
        errorMessage: String(body.errorMessage || existing.errorMessage || '').slice(0, 500),
        mediaUrl: mediaUrl || existing.mediaUrl,
        userId: reqUserId || existing.userId,
        ownerId: ownerId || existing.ownerId,
        ownerName: ownerName || existing.ownerName,
        ownerHandle: ownerHandle || existing.ownerHandle,
        headline: headline || existing.headline,
        lastTimestamp: nowIso,
        occurrences: (existing.occurrences || 1) + 1
      };
      updatedList = [updatedItem, ...existingList.filter((_, idx) => idx !== dedupeIdx)];
    } else {
      reportId = `verr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const newReport: VideoPlaybackErrorReport = {
        id: reportId,
        videoId,
        section,
        mediaUrl,
        errorType,
        errorMessage: String(body.errorMessage || 'Video playback failed').slice(0, 500),
        userId: reqUserId,
        ownerId,
        ownerName,
        ownerHandle,
        headline,
        timestamp: nowIso,
        lastTimestamp: nowIso,
        occurrences: 1,
        status: 'open'
      };
      updatedList = [newReport, ...existingList];
    }

    await saveVideoErrorReports(updatedList);
    return res.json({ success: true, reportId });
  } catch (err: any) {
    console.warn('[POST /video-errors/report notice]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Failed to record report' });
  }
});

// GET /api/admin/video-errors - Admin-only playback failure reports
apiRouter.get('/admin/video-errors', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminRequest(req);
  if (!adminCheck.authorized) {
    return res.status(403).json({ success: false, error: adminCheck.reason || 'Admin authorization required' });
  }

  const reports = await loadVideoErrorReports();
  const statusFilter = String(req.query.status || 'all').toLowerCase();
  const sectionFilter = String(req.query.section || 'all');

  const filtered = reports.filter((r) => {
    if (statusFilter !== 'all' && r.status !== statusFilter) return false;
    if (sectionFilter !== 'all' && r.section !== sectionFilter) return false;
    return true;
  });

  const openCount = reports.filter((r) => r.status === 'open').length;
  return res.json({
    success: true,
    count: filtered.length,
    openCount,
    data: filtered
  });
});

// PATCH /api/admin/video-errors/:id - Admin review action: restore, remove, or dismiss
apiRouter.patch('/admin/video-errors/:id', async (req: Request, res: Response) => {
  const adminCheck = verifyAdminRequest(req);
  if (!adminCheck.authorized) {
    return res.status(403).json({ success: false, error: adminCheck.reason || 'Admin authorization required' });
  }

  const reportId = String(req.params.id || '').trim();
  const action = String(req.body?.action || '').trim().toLowerCase();
  if (!reportId || !['restore', 'remove', 'dismiss'].includes(action)) {
    return res.status(400).json({ success: false, error: 'Valid report id and action (restore|remove|dismiss) required' });
  }

  const reports = await loadVideoErrorReports();
  const target = reports.find((r) => r.id === reportId);
  if (!target) {
    return res.status(404).json({ success: false, error: 'Video error report not found' });
  }

  const nowIso = new Date().toISOString();
  let updatedList: VideoPlaybackErrorReport[];

  if (action === 'dismiss') {
    updatedList = reports.filter((r) => r.id !== reportId);
  } else {
    if (action === 'remove' && target.videoId) {
      const supaHeaders = {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`
      };
      memPosts = memPosts.filter((p) => p.id !== target.videoId);
      if (hasDb) {
        try {
          await pool.query('DELETE FROM comments WHERE post_id = $1', [target.videoId]);
          await pool.query('DELETE FROM video_posts WHERE id = $1', [target.videoId]);
          await pool.query('DELETE FROM news_posts WHERE id = $1', [target.videoId]);
        } catch {}
      }
      try {
        await fetch(`${SUPABASE_URL}/rest/v1/video_posts?id=eq.${encodeURIComponent(target.videoId)}`, {
          method: 'DELETE',
          headers: supaHeaders
        });
        await fetch(`${SUPABASE_URL}/rest/v1/news_posts?id=eq.${encodeURIComponent(target.videoId)}`, {
          method: 'DELETE',
          headers: supaHeaders
        });
      } catch {}
    }

    const nextStatus: 'resolved' | 'removed' = action === 'remove' ? 'removed' : 'resolved';
    updatedList = reports.map((r) =>
      r.id === reportId
        ? {
            ...r,
            status: nextStatus,
            resolvedBy: adminCheck.adminEmail || 'admin',
            resolvedAt: nowIso
          }
        : r
    );
  }

  await saveVideoErrorReports(updatedList);
  return res.json({ success: true, data: updatedList });
});

