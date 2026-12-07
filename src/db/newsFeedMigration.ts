import { pool } from '../config/db.js';

export const NEWS_FEED_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS public.news_creators (
  id text PRIMARY KEY,
  user_id text,
  creator_id text NOT NULL UNIQUE,
  full_name text NOT NULL,
  media_name text,
  mobile_number text NOT NULL,
  email text NOT NULL,
  password_hash text NOT NULL,
  profile_photo text,
  location text NOT NULL,
  district text NOT NULL,
  state text NOT NULL DEFAULT 'Tamil Nadu',
  address text,
  verification_document text,
  about text,
  verification_status text NOT NULL DEFAULT 'PENDING' CHECK (verification_status IN ('PENDING', 'VERIFIED', 'REJECTED')),
  account_status text NOT NULL DEFAULT 'ACTIVE' CHECK (account_status IN ('ACTIVE', 'SUSPENDED')),
  otp_verified boolean NOT NULL DEFAULT false,
  otp_code_hash text,
  otp_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_news_creators_email
  ON public.news_creators (lower(email));

CREATE UNIQUE INDEX IF NOT EXISTS uq_news_creators_mobile
  ON public.news_creators (mobile_number);

CREATE INDEX IF NOT EXISTS idx_news_creators_status_created
  ON public.news_creators (account_status, verification_status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.news_posts (
  id text PRIMARY KEY,
  user_id text,
  creator_id text,
  publisher_type text NOT NULL DEFAULT 'USER' CHECK (publisher_type IN ('USER', 'NEWS_CREATOR', 'ADMIN')),
  publisher_name text NOT NULL,
  submitter_name text NOT NULL,
  submitter_mobile text,
  headline text NOT NULL,
  description text NOT NULL,
  thumbnail text NOT NULL,
  video_url text,
  category text NOT NULL DEFAULT 'General News',
  language text NOT NULL DEFAULT 'English' CHECK (language IN ('Tamil', 'English')),
  location text NOT NULL,
  district text NOT NULL DEFAULT 'Thiruvallur',
  state text NOT NULL DEFAULT 'Tamil Nadu',
  news_source text,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
  rejection_reason text,
  is_breaking boolean NOT NULL DEFAULT false,
  is_featured boolean NOT NULL DEFAULT false,
  views_count bigint NOT NULL DEFAULT 0,
  reading_time_minutes integer NOT NULL DEFAULT 2,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  approved_by text,
  deleted_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_news_posts_public_approved
  ON public.news_posts (approved_at DESC, created_at DESC)
  WHERE status = 'APPROVED' AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_news_posts_breaking
  ON public.news_posts (is_breaking, approved_at DESC)
  WHERE status = 'APPROVED' AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_news_posts_category
  ON public.news_posts (category, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_news_posts_location
  ON public.news_posts (location, district, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_news_posts_creator
  ON public.news_posts (creator_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_news_posts_user
  ON public.news_posts (user_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS public.news_views (
  id text PRIMARY KEY,
  news_id text NOT NULL REFERENCES public.news_posts(id) ON DELETE CASCADE,
  viewer_id text,
  viewed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_news_views_news_viewed
  ON public.news_views (news_id, viewed_at DESC);

CREATE INDEX IF NOT EXISTS idx_news_views_dedup
  ON public.news_views (news_id, viewer_id, viewed_at DESC);

CREATE TABLE IF NOT EXISTS public.news_admin_logs (
  id text PRIMARY KEY,
  admin_id text NOT NULL,
  news_id text,
  creator_id text,
  action text NOT NULL,
  remarks text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_news_admin_logs_created
  ON public.news_admin_logs (created_at DESC);

CREATE TABLE IF NOT EXISTS public.news_locations (
  id text PRIMARY KEY,
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  district text NOT NULL DEFAULT 'Tiruvallur',
  state text NOT NULL DEFAULT 'Tamil Nadu',
  is_active boolean NOT NULL DEFAULT true,
  display_order integer NOT NULL DEFAULT 100,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_news_locations_lower_name
  ON public.news_locations (lower(name));

CREATE INDEX IF NOT EXISTS idx_news_locations_active_order
  ON public.news_locations (is_active, display_order ASC, name ASC);
`;

export async function runNewsFeedMigration(): Promise<void> {
  try {
    await pool.query(NEWS_FEED_MIGRATION_SQL);
  } catch (err: any) {
    // Vercel serverless uses Supabase REST + RPC; log gracefully when direct pg pool is unreachable.
    console.warn('[NewsFeedMigration] Direct PG pool notice:', err?.message || err);
  }
}
