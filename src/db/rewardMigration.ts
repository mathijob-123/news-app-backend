import { pool } from '../config/db.js';
import dotenv from 'dotenv';

dotenv.config();

export const REWARD_SYSTEM_MIGRATION_SQL = `
-- 1. Creator Reward Settings Table (Admin-configurable, persisted in DB)
CREATE TABLE IF NOT EXISTS public.creator_reward_settings (
  id text PRIMARY KEY DEFAULT 'default',
  points_per_video integer NOT NULL DEFAULT 100 CHECK (points_per_video > 0),
  conversion_points integer NOT NULL DEFAULT 100 CHECK (conversion_points > 0),
  conversion_amount_inr numeric(12,2) NOT NULL DEFAULT 2.00 CHECK (conversion_amount_inr > 0),
  min_redemption_points integer NOT NULL DEFAULT 100 CHECK (min_redemption_points > 0),
  updated_by text DEFAULT 'system',
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.creator_reward_settings (
  id, points_per_video, conversion_points, conversion_amount_inr, min_redemption_points, updated_by, updated_at
) VALUES (
  'default', 100, 100, 2.00, 100, 'system_default', now()
) ON CONFLICT (id) DO NOTHING;

-- 2. Update Wallets table with explicit creator points & INR reward balance columns
ALTER TABLE public.wallets
  ADD COLUMN IF NOT EXISTS available_points integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS lifetime_points integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS monthly_points integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS available_reward_inr numeric(12,2) NOT NULL DEFAULT 0.00,
  ADD COLUMN IF NOT EXISTS lifetime_reward_inr numeric(12,2) NOT NULL DEFAULT 0.00,
  ADD COLUMN IF NOT EXISTS approved_videos_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS monthly_reset_month text DEFAULT to_char(timezone('Asia/Kolkata', now()), 'YYYY-MM');

-- Preserve existing non-zero wallet balances when initializing new columns
UPDATE public.wallets
SET
  available_points = CASE WHEN available_points = 0 AND COALESCE(balance, 0) > 0 THEN ROUND(balance)::integer ELSE available_points END,
  lifetime_points = CASE WHEN lifetime_points = 0 AND COALESCE(lifetime_earnings, 0) > 0 THEN ROUND(lifetime_earnings)::integer ELSE lifetime_points END,
  monthly_points = CASE WHEN monthly_points = 0 AND COALESCE(this_month_earnings, 0) > 0 THEN ROUND(this_month_earnings)::integer ELSE monthly_points END,
  available_reward_inr = CASE WHEN available_reward_inr = 0 AND COALESCE(balance, 0) > 0 THEN ROUND((balance / 100.0) * 2.0, 2) ELSE available_reward_inr END,
  lifetime_reward_inr = CASE WHEN lifetime_reward_inr = 0 AND COALESCE(lifetime_earnings, 0) > 0 THEN ROUND((lifetime_earnings / 100.0) * 2.0, 2) ELSE lifetime_reward_inr END,
  monthly_reset_month = COALESCE(monthly_reset_month, to_char(timezone('Asia/Kolkata', now()), 'YYYY-MM'));

-- 3. Add reward tracking metadata columns on video_posts
ALTER TABLE public.video_posts
  ADD COLUMN IF NOT EXISTS points_awarded integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS reward_amount_inr numeric(12,2) NOT NULL DEFAULT 0.00,
  ADD COLUMN IF NOT EXISTS reward_conversion_points integer,
  ADD COLUMN IF NOT EXISTS reward_conversion_amount_inr numeric(12,2),
  ADD COLUMN IF NOT EXISTS reward_transaction_id text,
  ADD COLUMN IF NOT EXISTS reward_credited boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS credited_at timestamptz;

-- 4. Reward Transactions Audit Ledger (stores conversion snapshot at transaction time)
CREATE TABLE IF NOT EXISTS public.reward_transactions (
  transaction_id text PRIMARY KEY,
  creator_id text NOT NULL,
  wallet_id text NOT NULL,
  video_id text,
  points_credited integer NOT NULL,
  conversion_points integer NOT NULL DEFAULT 100,
  conversion_amount_inr numeric(12,2) NOT NULL DEFAULT 2.00,
  reward_amount_inr numeric(12,2) NOT NULL DEFAULT 0.00,
  transaction_type text NOT NULL CHECK (transaction_type IN ('video_approval', 'bounty', 'reversal', 'redemption', 'adjustment')),
  transaction_status text NOT NULL DEFAULT 'credited' CHECK (transaction_status IN ('credited', 'reversed', 'pending', 'completed', 'failed')),
  admin_desk text,
  approved_by text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Enforce single active credit per approved video at the database engine level
CREATE UNIQUE INDEX IF NOT EXISTS uq_reward_tx_active_video_approval
  ON public.reward_transactions (video_id)
  WHERE transaction_type = 'video_approval' AND transaction_status = 'credited' AND video_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_reward_tx_creator_created
  ON public.reward_transactions (creator_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_reward_tx_type_status_created
  ON public.reward_transactions (transaction_type, transaction_status, created_at DESC);

-- 5. Ensure creator wallet exists + monthly rollover in IST
CREATE OR REPLACE FUNCTION public.ensure_creator_wallet(p_creator_id text)
RETURNS public.wallets
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_wallet public.wallets;
  v_curr_month text := to_char(timezone('Asia/Kolkata', now()), 'YYYY-MM');
  v_wallet_id text := 'wal_' || p_creator_id;
BEGIN
  IF p_creator_id IS NULL OR btrim(p_creator_id) = '' THEN
    RAISE EXCEPTION 'creator_id is required';
  END IF;

  SELECT * INTO v_wallet
  FROM public.wallets
  WHERE user_id = p_creator_id
  ORDER BY updated_at DESC NULLS LAST
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.wallets (
      id, user_id, balance, lifetime_earnings, this_month_earnings,
      available_points, lifetime_points, monthly_points,
      available_reward_inr, lifetime_reward_inr, approved_videos_count,
      monthly_reset_month, next_payout_date, payout_method, qualified_views_total, updated_at
    ) VALUES (
      v_wallet_id, p_creator_id, 0, 0, 0,
      0, 0, 0,
      0.00, 0.00, 0,
      v_curr_month, 'Not Scheduled', 'UPI Direct', 0, now()
    )
    ON CONFLICT (id) DO UPDATE SET updated_at = now()
    RETURNING * INTO v_wallet;
  ELSIF COALESCE(v_wallet.monthly_reset_month, '') <> v_curr_month THEN
    UPDATE public.wallets
    SET
      monthly_points = 0,
      this_month_earnings = 0,
      monthly_reset_month = v_curr_month,
      updated_at = now()
    WHERE id = v_wallet.id
    RETURNING * INTO v_wallet;
  END IF;

  RETURN v_wallet;
END;
$$;

-- 6. Atomic Video Approval & Reward Credit Function
CREATE OR REPLACE FUNCTION public.approve_video_and_credit_reward(
  p_post_id text,
  p_admin_email text DEFAULT 'admin@spotlight360.in',
  p_admin_desk text DEFAULT 'Chennai & Tiruvallur Admin Bureau',
  p_points_override integer DEFAULT NULL,
  p_bounty_points integer DEFAULT 0,
  p_is_breaking boolean DEFAULT NULL,
  p_rpm_rate numeric DEFAULT NULL,
  p_source_citation text DEFAULT NULL,
  p_location jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post public.video_posts;
  v_settings public.creator_reward_settings;
  v_wallet public.wallets;
  v_existing_tx public.reward_transactions;
  v_points integer;
  v_reward_inr numeric(12,2);
  v_bounty integer := GREATEST(0, COALESCE(p_bounty_points, 0));
  v_bounty_inr numeric(12,2) := 0.00;
  v_total_points integer;
  v_total_inr numeric(12,2);
  v_tx_id text;
  v_new_review_status text;
  v_curr_month text := to_char(timezone('Asia/Kolkata', now()), 'YYYY-MM');
  v_inserted_tx public.reward_transactions;
BEGIN
  SELECT * INTO v_post
  FROM public.video_posts
  WHERE id = p_post_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Video post not found');
  END IF;

  SELECT * INTO v_settings
  FROM public.creator_reward_settings
  WHERE id = 'default'
  LIMIT 1;

  IF NOT FOUND THEN
    INSERT INTO public.creator_reward_settings (id, points_per_video, conversion_points, conversion_amount_inr, min_redemption_points)
    VALUES ('default', 100, 100, 2.00, 100)
    RETURNING * INTO v_settings;
  END IF;

  v_new_review_status := CASE
    WHEN v_bounty > 0 OR COALESCE(p_is_breaking, v_post.is_breaking, false) THEN 'bounty_awarded'
    ELSE 'verified_approved'
  END;

  -- Idempotency guard: prevent duplicate credit on retries or double-approve clicks
  SELECT * INTO v_existing_tx
  FROM public.reward_transactions
  WHERE video_id = p_post_id
    AND transaction_type = 'video_approval'
    AND transaction_status = 'credited'
  LIMIT 1;

  IF FOUND OR COALESCE(v_post.reward_credited, false) = true THEN
    UPDATE public.video_posts
    SET
      status = 'published',
      admin_review_status = v_new_review_status,
      is_breaking = COALESCE(p_is_breaking, is_breaking),
      rpm_rate = COALESCE(p_rpm_rate, rpm_rate),
      source_citation = COALESCE(p_source_citation, source_citation),
      location = COALESCE(p_location, location),
      admin_reviewer_desk = COALESCE(p_admin_desk, admin_reviewer_desk),
      updated_at = now()
    WHERE id = p_post_id
    RETURNING * INTO v_post;

    v_wallet := public.ensure_creator_wallet(v_post.creator_id);

    RETURN jsonb_build_object(
      'success', true,
      'already_credited', true,
      'credited_points', 0,
      'reward_amount_inr', 0,
      'message', 'Video already approved and reward previously credited. Duplicate credit prevented.',
      'post', to_jsonb(v_post),
      'wallet', to_jsonb(v_wallet),
      'transaction', CASE WHEN v_existing_tx.transaction_id IS NOT NULL THEN to_jsonb(v_existing_tx) ELSE NULL END
    );
  END IF;

  v_points := COALESCE(NULLIF(p_points_override, 0), v_settings.points_per_video);
  IF v_points <= 0 THEN
    v_points := v_settings.points_per_video;
  END IF;

  v_reward_inr := ROUND((v_points::numeric / v_settings.conversion_points::numeric) * v_settings.conversion_amount_inr, 2);
  v_bounty_inr := ROUND((v_bounty::numeric / v_settings.conversion_points::numeric) * v_settings.conversion_amount_inr, 2);
  v_total_points := v_points + v_bounty;
  v_total_inr := v_reward_inr + v_bounty_inr;

  v_wallet := public.ensure_creator_wallet(v_post.creator_id);

  v_tx_id := 'rtx_' || to_char(now(), 'YYYYMMDDHH24MISSMS') || '_' || substr(md5(random()::text || p_post_id), 1, 6);

  INSERT INTO public.reward_transactions (
    transaction_id, creator_id, wallet_id, video_id,
    points_credited, conversion_points, conversion_amount_inr, reward_amount_inr,
    transaction_type, transaction_status, admin_desk, approved_by, notes, created_at
  ) VALUES (
    v_tx_id, v_post.creator_id, v_wallet.id, p_post_id,
    v_total_points, v_settings.conversion_points, v_settings.conversion_amount_inr, v_total_inr,
    'video_approval', 'credited', COALESCE(p_admin_desk, 'Chennai & Tiruvallur Admin Bureau'), COALESCE(p_admin_email, 'admin'),
    'Approved video reward: ' || COALESCE(v_post.headline, p_post_id), now()
  )
  RETURNING * INTO v_inserted_tx;

  UPDATE public.wallets
  SET
    available_points = COALESCE(available_points, 0) + v_total_points,
    lifetime_points = COALESCE(lifetime_points, 0) + v_total_points,
    monthly_points = CASE WHEN COALESCE(monthly_reset_month, '') = v_curr_month THEN COALESCE(monthly_points, 0) + v_total_points ELSE v_total_points END,
    monthly_reset_month = v_curr_month,
    available_reward_inr = ROUND(COALESCE(available_reward_inr, 0) + v_total_inr, 2),
    lifetime_reward_inr = ROUND(COALESCE(lifetime_reward_inr, 0) + v_total_inr, 2),
    approved_videos_count = COALESCE(approved_videos_count, 0) + 1,
    balance = COALESCE(available_points, 0) + v_total_points,
    lifetime_earnings = COALESCE(lifetime_points, 0) + v_total_points,
    this_month_earnings = CASE WHEN COALESCE(monthly_reset_month, '') = v_curr_month THEN COALESCE(monthly_points, 0) + v_total_points ELSE v_total_points END,
    updated_at = now()
  WHERE id = v_wallet.id
  RETURNING * INTO v_wallet;

  UPDATE public.video_posts
  SET
    status = 'published',
    admin_review_status = v_new_review_status,
    is_breaking = COALESCE(p_is_breaking, is_breaking),
    rpm_rate = COALESCE(p_rpm_rate, rpm_rate),
    source_citation = COALESCE(p_source_citation, source_citation),
    location = COALESCE(p_location, location),
    admin_payout_amount = v_points,
    admin_bounty_awarded = v_bounty,
    price_award = v_total_points,
    points_awarded = v_total_points,
    reward_amount_inr = v_total_inr,
    reward_conversion_points = v_settings.conversion_points,
    reward_conversion_amount_inr = v_settings.conversion_amount_inr,
    reward_transaction_id = v_tx_id,
    reward_credited = true,
    credited_at = now(),
    admin_disbursed_date = COALESCE(admin_disbursed_date, now()),
    admin_reviewer_desk = COALESCE(p_admin_desk, 'Chennai & Tiruvallur Admin Bureau'),
    updated_at = now()
  WHERE id = p_post_id
  RETURNING * INTO v_post;

  RETURN jsonb_build_object(
    'success', true,
    'already_credited', false,
    'credited_points', v_total_points,
    'reward_amount_inr', v_total_inr,
    'conversion_points', v_settings.conversion_points,
    'conversion_amount_inr', v_settings.conversion_amount_inr,
    'post', to_jsonb(v_post),
    'wallet', to_jsonb(v_wallet),
    'transaction', to_jsonb(v_inserted_tx)
  );
END;
$$;

-- 7. Atomic Rejection / Disqualification / Reversal Function
CREATE OR REPLACE FUNCTION public.reject_or_reverse_video_reward(
  p_post_id text,
  p_new_review_status text DEFAULT 'rejected',
  p_new_post_status text DEFAULT 'rejected',
  p_reason text DEFAULT 'Rejected by Admin',
  p_admin_email text DEFAULT 'admin@spotlight360.in'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_post public.video_posts;
  v_orig_tx public.reward_transactions;
  v_rev_tx public.reward_transactions;
  v_wallet public.wallets;
  v_rev_id text;
  v_curr_month text := to_char(timezone('Asia/Kolkata', now()), 'YYYY-MM');
  v_orig_month text;
  v_pts integer := 0;
  v_inr numeric(12,2) := 0.00;
BEGIN
  SELECT * INTO v_post
  FROM public.video_posts
  WHERE id = p_post_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Video post not found');
  END IF;

  SELECT * INTO v_orig_tx
  FROM public.reward_transactions
  WHERE video_id = p_post_id
    AND transaction_type = 'video_approval'
    AND transaction_status = 'credited'
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    v_pts := COALESCE(v_orig_tx.points_credited, 0);
    v_inr := COALESCE(v_orig_tx.reward_amount_inr, 0.00);
    v_orig_month := to_char(timezone('Asia/Kolkata', v_orig_tx.created_at), 'YYYY-MM');

    UPDATE public.reward_transactions
    SET transaction_status = 'reversed'
    WHERE transaction_id = v_orig_tx.transaction_id;

    v_rev_id := 'rev_' || to_char(now(), 'YYYYMMDDHH24MISSMS') || '_' || substr(md5(random()::text || p_post_id), 1, 6);

    INSERT INTO public.reward_transactions (
      transaction_id, creator_id, wallet_id, video_id,
      points_credited, conversion_points, conversion_amount_inr, reward_amount_inr,
      transaction_type, transaction_status, admin_desk, approved_by, notes, created_at
    ) VALUES (
      v_rev_id, v_post.creator_id, v_orig_tx.wallet_id, p_post_id,
      -v_pts, v_orig_tx.conversion_points, v_orig_tx.conversion_amount_inr, -v_inr,
      'reversal', 'completed', COALESCE(v_orig_tx.admin_desk, 'Admin Review Desk'), COALESCE(p_admin_email, 'admin'),
      'Reward reversed: ' || COALESCE(p_reason, 'Video disqualified or rejected'), now()
    )
    RETURNING * INTO v_rev_tx;

    v_wallet := public.ensure_creator_wallet(v_post.creator_id);

    UPDATE public.wallets
    SET
      available_points = GREATEST(0, COALESCE(available_points, 0) - v_pts),
      lifetime_points = GREATEST(0, COALESCE(lifetime_points, 0) - v_pts),
      monthly_points = CASE WHEN v_orig_month = v_curr_month THEN GREATEST(0, COALESCE(monthly_points, 0) - v_pts) ELSE monthly_points END,
      available_reward_inr = GREATEST(0.00, ROUND(COALESCE(available_reward_inr, 0) - v_inr, 2)),
      lifetime_reward_inr = GREATEST(0.00, ROUND(COALESCE(lifetime_reward_inr, 0) - v_inr, 2)),
      approved_videos_count = GREATEST(0, COALESCE(approved_videos_count, 0) - 1),
      balance = GREATEST(0, COALESCE(available_points, 0) - v_pts),
      lifetime_earnings = GREATEST(0, COALESCE(lifetime_points, 0) - v_pts),
      this_month_earnings = CASE WHEN v_orig_month = v_curr_month THEN GREATEST(0, COALESCE(monthly_points, 0) - v_pts) ELSE monthly_points END,
      updated_at = now()
    WHERE id = v_wallet.id
    RETURNING * INTO v_wallet;
  ELSE
    v_wallet := public.ensure_creator_wallet(v_post.creator_id);
  END IF;

  UPDATE public.video_posts
  SET
    status = COALESCE(NULLIF(p_new_post_status, ''), 'rejected'),
    admin_review_status = COALESCE(NULLIF(p_new_review_status, ''), 'rejected'),
    rejection_reason = COALESCE(p_reason, rejection_reason),
    admin_payout_amount = 0,
    admin_bounty_awarded = 0,
    price_award = 0,
    points_awarded = 0,
    reward_amount_inr = 0.00,
    reward_credited = false,
    updated_at = now()
  WHERE id = p_post_id
  RETURNING * INTO v_post;

  RETURN jsonb_build_object(
    'success', true,
    'reversed', (v_pts > 0),
    'reversed_points', v_pts,
    'reversed_inr', v_inr,
    'post', to_jsonb(v_post),
    'wallet', to_jsonb(v_wallet),
    'reversal_transaction', CASE WHEN v_rev_tx.transaction_id IS NOT NULL THEN to_jsonb(v_rev_tx) ELSE NULL END
  );
END;
$$;

-- 8. Atomic Points Redemption Function
CREATE OR REPLACE FUNCTION public.redeem_creator_points(
  p_creator_id text,
  p_points integer,
  p_method_type text DEFAULT 'upi',
  p_upi_id text DEFAULT NULL,
  p_account_holder_name text DEFAULT NULL,
  p_account_number text DEFAULT NULL,
  p_ifsc_code text DEFAULT NULL,
  p_bank_name text DEFAULT NULL,
  p_phone text DEFAULT NULL,
  p_user_name text DEFAULT 'Creator',
  p_user_handle text DEFAULT 'creator',
  p_user_email text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_wallet public.wallets;
  v_settings public.creator_reward_settings;
  v_inr_amount numeric(12,2);
  v_redemption_id text;
  v_tx_id text;
  v_avail_pts integer;
BEGIN
  IF p_points IS NULL OR p_points <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Valid points amount (> 0) is required');
  END IF;

  SELECT * INTO v_settings FROM public.creator_reward_settings WHERE id = 'default' LIMIT 1;
  IF NOT FOUND THEN
    INSERT INTO public.creator_reward_settings (id) VALUES ('default') RETURNING * INTO v_settings;
  END IF;

  IF p_points < COALESCE(v_settings.min_redemption_points, 100) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Minimum redemption is ' || v_settings.min_redemption_points || ' points');
  END IF;

  v_wallet := public.ensure_creator_wallet(p_creator_id);
  v_avail_pts := COALESCE(v_wallet.available_points, 0);

  IF v_avail_pts < p_points THEN
    RETURN jsonb_build_object('success', false, 'error', 'Insufficient points balance. Available: ' || v_avail_pts);
  END IF;

  IF COALESCE(v_wallet.available_reward_inr, 0) > 0 AND v_avail_pts > 0 THEN
    v_inr_amount := LEAST(
      v_wallet.available_reward_inr,
      ROUND((v_wallet.available_reward_inr * (p_points::numeric / v_avail_pts::numeric)), 2)
    );
  ELSE
    v_inr_amount := ROUND((p_points::numeric / v_settings.conversion_points::numeric) * v_settings.conversion_amount_inr, 2);
  END IF;

  v_redemption_id := 'red_' || to_char(now(), 'YYYYMMDDHH24MISSMS') || '_' || substr(md5(random()::text || p_creator_id), 1, 6);
  v_tx_id := 'rtx_red_' || to_char(now(), 'YYYYMMDDHH24MISSMS') || '_' || substr(md5(random()::text || p_creator_id), 1, 5);

  INSERT INTO public.redemption_requests (
    id, user_id, user_name, user_handle, user_email, amount,
    method_type, upi_id, account_holder_name, account_number,
    ifsc_code, bank_name, phone, status, admin_notes, created_at, updated_at
  ) VALUES (
    v_redemption_id, p_creator_id, COALESCE(p_user_name, 'Creator'), COALESCE(p_user_handle, 'creator'), COALESCE(p_user_email, ''),
    p_points, COALESCE(p_method_type, 'upi'), p_upi_id, p_account_holder_name, p_account_number,
    p_ifsc_code, p_bank_name, p_phone, 'pending',
    'INR Value: ₹' || v_inr_amount::text, now(), now()
  );

  INSERT INTO public.reward_transactions (
    transaction_id, creator_id, wallet_id, video_id,
    points_credited, conversion_points, conversion_amount_inr, reward_amount_inr,
    transaction_type, transaction_status, admin_desk, approved_by, notes, created_at
  ) VALUES (
    v_tx_id, p_creator_id, v_wallet.id, NULL,
    -p_points, v_settings.conversion_points, v_settings.conversion_amount_inr, -v_inr_amount,
    'redemption', 'pending', COALESCE(p_method_type, 'upi'), p_creator_id,
    'Redemption request #' || v_redemption_id || ' (₹' || v_inr_amount::text || ')', now()
  );

  UPDATE public.wallets
  SET
    available_points = GREATEST(0, COALESCE(available_points, 0) - p_points),
    available_reward_inr = GREATEST(0.00, ROUND(COALESCE(available_reward_inr, 0) - v_inr_amount, 2)),
    balance = GREATEST(0, COALESCE(available_points, 0) - p_points),
    updated_at = now()
  WHERE id = v_wallet.id
  RETURNING * INTO v_wallet;

  RETURN jsonb_build_object(
    'success', true,
    'redemption_id', v_redemption_id,
    'transaction_id', v_tx_id,
    'points_redeemed', p_points,
    'reward_amount_inr', v_inr_amount,
    'wallet', to_jsonb(v_wallet)
  );
END;
$$;

GRANT SELECT, INSERT, UPDATE ON public.creator_reward_settings TO anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.reward_transactions TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ensure_creator_wallet(text) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.approve_video_and_credit_reward(text, text, text, integer, integer, boolean, numeric, text, jsonb) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reject_or_reverse_video_reward(text, text, text, text, text) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.redeem_creator_points(text, integer, text, text, text, text, text, text, text, text, text, text) TO anon, authenticated, service_role;
`;

export async function runRewardMigration(): Promise<boolean> {
  try {
    const client = await pool.connect();
    try {
      await client.query(REWARD_SYSTEM_MIGRATION_SQL);

      // Safe historical reconciliation: for real creators who already have 'verified_approved'/'bounty_awarded'
      // published videos from before the wallet-sync fix AND currently have 0 wallet points/earnings,
      // credit each uncredited approved video atomically (preserving the video's original month for monthly stats).
      const uncreditedRes = await client.query(`
        SELECT vp.id, vp.creator_id, vp.created_at
        FROM public.video_posts vp
        LEFT JOIN public.wallets w ON w.user_id = vp.creator_id
        WHERE vp.reward_credited = false
          AND vp.status = 'published'
          AND vp.admin_review_status IN ('verified_approved', 'bounty_awarded')
          AND vp.creator_id IS NOT NULL
          AND vp.creator_id NOT LIKE 'usr_tn_%'
          AND vp.creator_id NOT LIKE 'usr_tvl_%'
          AND COALESCE(w.available_points, 0) = 0
          AND COALESCE(w.lifetime_points, 0) = 0
          AND COALESCE(w.balance, 0) = 0
          AND COALESCE(w.lifetime_earnings, 0) = 0
          AND NOT EXISTS (
            SELECT 1 FROM public.reward_transactions rt
            WHERE rt.video_id = vp.id AND rt.transaction_type = 'video_approval' AND rt.transaction_status = 'credited'
          )
        ORDER BY vp.created_at ASC
      `);

      if (uncreditedRes.rows.length > 0) {
        console.log(`[Reward Migration] Reconciling ${uncreditedRes.rows.length} previously approved uncredited videos...`);
        for (const row of uncreditedRes.rows) {
          await client.query(`SELECT public.approve_video_and_credit_reward($1, $2, $3, NULL, 0, NULL, NULL, NULL, NULL)`, [
            row.id,
            'system_reconciliation',
            'Spotlight Historical Wallet Sync'
          ]);
        }
        // Recalculate monthly_points accurately based on each video's original creation month if older than current IST month
        await client.query(`
          UPDATE public.reward_transactions rt
          SET created_at = vp.created_at
          FROM public.video_posts vp
          WHERE rt.video_id = vp.id
            AND rt.approved_by = 'system_reconciliation'
            AND vp.created_at IS NOT NULL;

          UPDATE public.wallets w
          SET
            monthly_points = COALESCE((
              SELECT SUM(rt.points_credited)::integer
              FROM public.reward_transactions rt
              WHERE rt.creator_id = w.user_id
                AND rt.transaction_status = 'credited'
                AND rt.points_credited > 0
                AND to_char(timezone('Asia/Kolkata', rt.created_at), 'YYYY-MM') = to_char(timezone('Asia/Kolkata', now()), 'YYYY-MM')
            ), 0),
            this_month_earnings = COALESCE((
              SELECT SUM(rt.points_credited)::numeric
              FROM public.reward_transactions rt
              WHERE rt.creator_id = w.user_id
                AND rt.transaction_status = 'credited'
                AND rt.points_credited > 0
                AND to_char(timezone('Asia/Kolkata', rt.created_at), 'YYYY-MM') = to_char(timezone('Asia/Kolkata', now()), 'YYYY-MM')
            ), 0)
          WHERE EXISTS (
            SELECT 1 FROM public.reward_transactions rt2
            WHERE rt2.creator_id = w.user_id AND rt2.approved_by = 'system_reconciliation'
          );
        `);
      }

      console.log('[Reward Migration] creator_reward_settings, wallets, reward_transactions & atomic RPCs applied successfully.');
      return true;
    } finally {
      client.release();
    }
  } catch (err: any) {
    console.warn('[Reward Migration Error]:', err?.message || err);
    return false;
  }
}

if (process.argv[1]?.endsWith('rewardMigration.ts') || process.argv[1]?.endsWith('rewardMigration.js')) {
  runRewardMigration().then((ok) => {
    console.log('[Reward Migration] Finished. Success:', ok);
    process.exit(ok ? 0 : 1);
  });
}
