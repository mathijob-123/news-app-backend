import { pool } from '../config/db.js';
import type { CreatorRewardSettings, Wallet, Transaction } from '../types.js';

const SUPABASE_REST_URL =
  process.env.SUPABASE_REST_URL ||
  `${(process.env.SUPABASE_URL || 'https://xylbmwffyaoojnvrjmlx.supabase.co').replace(/\/+$/, '')}/rest/v1`;
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh5bGJtd2ZmeWFvb2pudnJqbWx4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTQ3MTk4MzYsImV4cCI6MjExMDI5NTgzNn0._hBoUkJRX9y84qa9lPnFNFDx5OzidF5hKQ0c3Rft_BQ';

export const DEFAULT_REWARD_SETTINGS: CreatorRewardSettings = {
  id: 'default',
  pointsPerVideo: 100,
  conversionPoints: 100,
  conversionAmountInr: 2,
  minRedemptionPoints: 100,
  updatedBy: 'system',
  updatedAt: new Date().toISOString()
};

let memRewardSettingsCache: CreatorRewardSettings = { ...DEFAULT_REWARD_SETTINGS };

async function restRequest<T = any>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(`${SUPABASE_REST_URL}/${endpoint}`, {
    ...options,
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(options.headers || {})
    }
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Supabase REST error (${res.status}): ${text}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

export function mapRewardSettingsRow(row: any): CreatorRewardSettings {
  if (!row) return { ...memRewardSettingsCache };
  return {
    id: row.id || 'default',
    pointsPerVideo: Math.max(1, Number(row.points_per_video ?? row.pointsPerVideo ?? 100)),
    conversionPoints: Math.max(1, Number(row.conversion_points ?? row.conversionPoints ?? 100)),
    conversionAmountInr: Math.max(0.01, Number(row.conversion_amount_inr ?? row.conversionAmountInr ?? 2)),
    minRedemptionPoints: Math.max(1, Number(row.min_redemption_points ?? row.minRedemptionPoints ?? 100)),
    updatedBy: row.updated_by || row.updatedBy || 'system',
    updatedAt: row.updated_at || row.updatedAt || new Date().toISOString()
  };
}

export function mapWalletRowFull(row: any): Wallet {
  const availablePoints = Number(row.available_points ?? row.balance ?? 0);
  const lifetimePoints = Number(row.lifetime_points ?? row.lifetime_earnings ?? 0);
  const monthlyPoints = Number(row.monthly_points ?? row.this_month_earnings ?? 0);
  return {
    id: row.id,
    userId: row.user_id,
    balance: availablePoints,
    lifetimeEarnings: lifetimePoints,
    thisMonthEarnings: monthlyPoints,
    availablePoints,
    lifetimePoints,
    monthlyPoints,
    availableRewardInr: Number(row.available_reward_inr ?? 0),
    lifetimeRewardInr: Number(row.lifetime_reward_inr ?? 0),
    approvedVideosCount: Number(row.approved_videos_count ?? 0),
    nextPayoutDate: row.next_payout_date || 'Not Scheduled',
    payoutMethod: row.payout_method || 'UPI Direct',
    qualifiedViewsTotal: Number(row.qualified_views_total ?? 0)
  };
}

export function mapRewardTransactionRow(row: any): Transaction {
  const txType = row.transaction_type || row.type || 'video_approval';
  const points = Number(row.points_credited ?? row.amount ?? 0);
  const mappedType: Transaction['type'] =
    txType === 'video_approval'
      ? 'admin_payout'
      : txType === 'redemption'
        ? 'payout'
        : txType === 'reversal'
          ? 'adjustment'
          : (txType as Transaction['type']);

  return {
    id: row.transaction_id || row.id,
    walletId: row.wallet_id,
    type: mappedType,
    amount: points,
    relatedPostId: row.video_id ?? row.related_post_id ?? null,
    relatedPostTitle: row.notes || row.related_post_title || (row.video_id ? `Video ${row.video_id}` : 'Creator Reward'),
    status: (row.transaction_status || row.status || 'credited') as Transaction['status'],
    createdAt: row.created_at,
    method: `${row.conversion_points ?? 100} Pts = ₹${Number(row.conversion_amount_inr ?? 2)}`,
    adminDesk: row.admin_desk || 'Chennai Admin Treasury',
    pointsCredited: points,
    conversionPoints: Number(row.conversion_points ?? 100),
    conversionAmountInr: Number(row.conversion_amount_inr ?? 2),
    rewardAmountInr: Number(row.reward_amount_inr ?? 0),
    transactionType: txType,
    transactionStatus: row.transaction_status || 'credited',
    notes: row.notes || undefined
  };
}

export async function getCreatorRewardSettings(): Promise<CreatorRewardSettings> {
  try {
    const rows = await restRequest<any[]>('creator_reward_settings?id=eq.default&limit=1');
    if (Array.isArray(rows) && rows.length > 0) {
      memRewardSettingsCache = mapRewardSettingsRow(rows[0]);
      return memRewardSettingsCache;
    }
  } catch (err: any) {
    console.warn('[RewardSettings REST read warning]:', err?.message || err);
  }

  if (process.env.DATABASE_URL) {
    try {
      const result = await pool.query("SELECT * FROM public.creator_reward_settings WHERE id = 'default' LIMIT 1");
      if (result.rows.length > 0) {
        memRewardSettingsCache = mapRewardSettingsRow(result.rows[0]);
        return memRewardSettingsCache;
      }
    } catch {}
  }

  return { ...memRewardSettingsCache };
}

export async function updateCreatorRewardSettings(input: {
  pointsPerVideo: number;
  conversionPoints: number;
  conversionAmountInr: number;
  minRedemptionPoints?: number;
  updatedBy: string;
}): Promise<CreatorRewardSettings> {
  const pointsPerVideo = Math.round(Number(input.pointsPerVideo));
  const conversionPoints = Math.round(Number(input.conversionPoints));
  const conversionAmountInr = Number(Number(input.conversionAmountInr).toFixed(2));
  const minRedemptionPoints = Math.round(Number(input.minRedemptionPoints ?? Math.max(1, conversionPoints)));

  if (!Number.isFinite(pointsPerVideo) || pointsPerVideo < 1 || pointsPerVideo > 1000000) {
    throw new Error('Points per approved video must be an integer between 1 and 1,000,000.');
  }
  if (!Number.isFinite(conversionPoints) || conversionPoints < 1 || conversionPoints > 1000000) {
    throw new Error('Conversion points required must be an integer between 1 and 1,000,000.');
  }
  if (!Number.isFinite(conversionAmountInr) || conversionAmountInr <= 0 || conversionAmountInr > 1000000) {
    throw new Error('Reward amount in INR must be greater than 0.');
  }
  if (!Number.isFinite(minRedemptionPoints) || minRedemptionPoints < 1) {
    throw new Error('Minimum redemption points must be at least 1.');
  }

  const nowIso = new Date().toISOString();
  const payload = {
    id: 'default',
    points_per_video: pointsPerVideo,
    conversion_points: conversionPoints,
    conversion_amount_inr: conversionAmountInr,
    min_redemption_points: minRedemptionPoints,
    updated_by: input.updatedBy || 'admin',
    updated_at: nowIso
  };

  try {
    const rows = await restRequest<any[]>('creator_reward_settings?on_conflict=id', {
      method: 'POST',
      headers: {
        Prefer: 'resolution=merge-duplicates,return=representation'
      },
      body: JSON.stringify(payload)
    });
    if (Array.isArray(rows) && rows[0]) {
      memRewardSettingsCache = mapRewardSettingsRow(rows[0]);
      return memRewardSettingsCache;
    }
  } catch (err: any) {
    console.warn('[RewardSettings REST update warning]:', err?.message || err);
    if (process.env.DATABASE_URL) {
      const res = await pool.query(
        `INSERT INTO public.creator_reward_settings (
          id, points_per_video, conversion_points, conversion_amount_inr, min_redemption_points, updated_by, updated_at
        ) VALUES ('default', $1, $2, $3, $4, $5, NOW())
        ON CONFLICT (id) DO UPDATE SET
          points_per_video = EXCLUDED.points_per_video,
          conversion_points = EXCLUDED.conversion_points,
          conversion_amount_inr = EXCLUDED.conversion_amount_inr,
          min_redemption_points = EXCLUDED.min_redemption_points,
          updated_by = EXCLUDED.updated_by,
          updated_at = NOW()
        RETURNING *`,
        [pointsPerVideo, conversionPoints, conversionAmountInr, minRedemptionPoints, payload.updated_by]
      );
      if (res.rows[0]) {
        memRewardSettingsCache = mapRewardSettingsRow(res.rows[0]);
        return memRewardSettingsCache;
      }
    }
    throw err;
  }

  memRewardSettingsCache = mapRewardSettingsRow(payload);
  return memRewardSettingsCache;
}

export async function getCreatorWalletAndLedger(userId: string): Promise<{
  wallet: Wallet;
  transactions: Transaction[];
  rewardSettings: CreatorRewardSettings;
}> {
  const [rewardSettings, walletRow, txRows, approvedPosts] = await Promise.all([
    getCreatorRewardSettings(),
    restRequest<any>('rpc/ensure_creator_wallet', {
      method: 'POST',
      body: JSON.stringify({ p_creator_id: userId })
    }),
    restRequest<any[]>(
      `reward_transactions?creator_id=eq.${encodeURIComponent(userId)}&order=created_at.desc&limit=100`
    ).catch(() => []),
    restRequest<any[]>(
      `video_posts?creator_id=eq.${encodeURIComponent(userId)}&select=id,reward_credited,admin_review_status&reward_credited=eq.true`
    ).catch(() => [])
  ]);

  const wallet = mapWalletRowFull(walletRow || { id: `wal_${userId}`, user_id: userId });
  if (Array.isArray(approvedPosts) && approvedPosts.length > (wallet.approvedVideosCount ?? 0)) {
    wallet.approvedVideosCount = approvedPosts.length;
  }

  const transactions = Array.isArray(txRows) ? txRows.map(mapRewardTransactionRow) : [];
  return { wallet, transactions, rewardSettings };
}

export async function approvePostWithReward(params: {
  postId: string;
  adminEmail?: string;
  adminDesk?: string;
  pointsOverride?: number | null;
  bountyPoints?: number;
  isBreaking?: boolean | null;
  rpmRate?: number | null;
  sourceCitation?: string | null;
  location?: any | null;
}): Promise<any> {
  return restRequest<any>('rpc/approve_video_and_credit_reward', {
    method: 'POST',
    body: JSON.stringify({
      p_post_id: params.postId,
      p_admin_email: params.adminEmail || 'admin@spotlight360.in',
      p_admin_desk: params.adminDesk || 'Chennai & Tiruvallur Admin Bureau',
      p_points_override: params.pointsOverride ?? null,
      p_bounty_points: Math.max(0, Math.round(Number(params.bountyPoints || 0))),
      p_is_breaking: params.isBreaking ?? null,
      p_rpm_rate: params.rpmRate ?? null,
      p_source_citation: params.sourceCitation ?? null,
      p_location: params.location ?? null
    })
  });
}

export async function rejectOrReversePostWithReward(params: {
  postId: string;
  newReviewStatus?: 'rejected' | 'pending_review';
  newPostStatus?: string;
  reason?: string;
  adminEmail?: string;
}): Promise<any> {
  return restRequest<any>('rpc/reject_or_reverse_video_reward', {
    method: 'POST',
    body: JSON.stringify({
      p_post_id: params.postId,
      p_new_review_status: params.newReviewStatus || 'rejected',
      p_new_post_status: params.newPostStatus || 'rejected',
      p_reason: params.reason || 'Rejected by Admin',
      p_admin_email: params.adminEmail || 'admin@spotlight360.in'
    })
  });
}

export async function redeemCreatorPointsAtomic(params: {
  creatorId: string;
  points: number;
  methodType: 'upi' | 'bank';
  upiId?: string;
  accountHolderName?: string;
  accountNumber?: string;
  ifscCode?: string;
  bankName?: string;
  phone?: string;
  userName?: string;
  userHandle?: string;
  userEmail?: string;
}): Promise<any> {
  return restRequest<any>('rpc/redeem_creator_points', {
    method: 'POST',
    body: JSON.stringify({
      p_creator_id: params.creatorId,
      p_points: Math.round(params.points),
      p_method_type: params.methodType || 'upi',
      p_upi_id: params.upiId || null,
      p_account_holder_name: params.accountHolderName || null,
      p_account_number: params.accountNumber || null,
      p_ifsc_code: params.ifscCode || null,
      p_bank_name: params.bankName || null,
      p_phone: params.phone || null,
      p_user_name: params.userName || 'Creator',
      p_user_handle: params.userHandle || 'creator',
      p_user_email: params.userEmail || ''
    })
  });
}

export async function getAdminRewardReports() {
  const [settings, wallets, transactions, users, posts] = await Promise.all([
    getCreatorRewardSettings(),
    restRequest<any[]>('wallets?select=*').catch(() => []),
    restRequest<any[]>('reward_transactions?order=created_at.desc&limit=500').catch(() => []),
    restRequest<any[]>('users?select=id,handle,display_name,email').catch(() => []),
    restRequest<any[]>('video_posts?select=id,headline,creator_id,admin_review_status,reward_credited').catch(() => [])
  ]);

  const userMap = new Map<string, any>();
  for (const u of users || []) {
    userMap.set(u.id, u);
  }
  const postMap = new Map<string, any>();
  for (const p of posts || []) {
    postMap.set(p.id, p);
  }

  let totalPointsDistributed = 0;
  let totalRewardsInr = 0;
  let totalRedeemedPoints = 0;
  let totalRedeemedInr = 0;
  let approvedVideosFromTx = 0;

  const monthlyMap = new Map<string, { month: string; approvedVideos: number; pointsDistributed: number; rewardsInr: number }>();

  for (const tx of transactions || []) {
    const txType = tx.transaction_type;
    const txStatus = tx.transaction_status;
    const pts = Number(tx.points_credited || 0);
    const inr = Number(tx.reward_amount_inr || 0);

    if (txType === 'video_approval' && txStatus === 'credited') {
      approvedVideosFromTx += 1;
      totalPointsDistributed += pts;
      totalRewardsInr += inr;

      const istDate = new Date(new Date(tx.created_at).getTime() + 5.5 * 3600000);
      const monthKey = istDate.toISOString().slice(0, 7);
      const existing = monthlyMap.get(monthKey) || { month: monthKey, approvedVideos: 0, pointsDistributed: 0, rewardsInr: 0 };
      existing.approvedVideos += 1;
      existing.pointsDistributed += pts;
      existing.rewardsInr = Number((existing.rewardsInr + inr).toFixed(2));
      monthlyMap.set(monthKey, existing);
    } else if (txType === 'redemption') {
      totalRedeemedPoints += Math.abs(pts);
      totalRedeemedInr += Math.abs(inr);
    }
  }

  const creditedPostsCount = (posts || []).filter((p) => p.reward_credited === true).length;
  const totalApprovedVideos = Math.max(approvedVideosFromTx, creditedPostsCount);

  const creatorRows = (wallets || [])
    .map((w) => {
      const u = userMap.get(w.user_id);
      const availablePoints = Number(w.available_points ?? w.balance ?? 0);
      const lifetimePoints = Number(w.lifetime_points ?? w.lifetime_earnings ?? 0);
      const monthlyPoints = Number(w.monthly_points ?? w.this_month_earnings ?? 0);
      const availableRewardInr = Number(w.available_reward_inr ?? 0);
      const lifetimeRewardInr = Number(w.lifetime_reward_inr ?? 0);
      const approvedVideosCount = Number(w.approved_videos_count ?? 0);
      return {
        creatorId: w.user_id,
        creatorName: u?.display_name || w.user_id,
        creatorHandle: u?.handle || w.user_id,
        creatorEmail: u?.email || '',
        approvedVideosCount,
        availablePoints,
        lifetimePoints,
        monthlyPoints,
        availableRewardInr: Number(availableRewardInr.toFixed(2)),
        lifetimeRewardInr: Number(lifetimeRewardInr.toFixed(2))
      };
    })
    .filter((c) => c.lifetimePoints > 0 || c.availablePoints > 0 || c.approvedVideosCount > 0)
    .sort((a, b) => b.lifetimePoints - a.lifetimePoints || b.availablePoints - a.availablePoints);

  const enrichedTransactions = (transactions || []).map((tx) => {
    const u = userMap.get(tx.creator_id);
    const p = tx.video_id ? postMap.get(tx.video_id) : null;
    return {
      transactionId: tx.transaction_id,
      creatorId: tx.creator_id,
      creatorName: u?.display_name || tx.creator_id,
      creatorHandle: u?.handle || tx.creator_id,
      videoId: tx.video_id || null,
      videoTitle: p?.headline || null,
      pointsCredited: Number(tx.points_credited || 0),
      conversionPoints: Number(tx.conversion_points || 100),
      conversionAmountInr: Number(tx.conversion_amount_inr || 2),
      rewardAmountInr: Number(tx.reward_amount_inr || 0),
      transactionType: tx.transaction_type,
      transactionStatus: tx.transaction_status,
      adminDesk: tx.admin_desk || '',
      approvedBy: tx.approved_by || '',
      notes: tx.notes || '',
      createdAt: tx.created_at
    };
  });

  const monthlyDistribution = Array.from(monthlyMap.values()).sort((a, b) => b.month.localeCompare(a.month));

  return {
    settings,
    summary: {
      totalApprovedVideos,
      totalPointsDistributed,
      totalRewardsInr: Number(totalRewardsInr.toFixed(2)),
      totalRedeemedPoints,
      totalRedeemedInr: Number(totalRedeemedInr.toFixed(2)),
      totalCreatorsWithRewards: creatorRows.length
    },
    creators: creatorRows,
    monthlyDistribution,
    transactions: enrichedTransactions
  };
}
