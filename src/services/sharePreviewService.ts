import type { Request, Response } from 'express';
import { supabaseRest } from './realEstateAdsService.js';

const DEFAULT_SHARE_IMAGE =
  'https://images.unsplash.com/photo-1585829365295-ab7cd400c167?w=1080&auto=format&fit=crop';

function escapeHtml(text?: string | null): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function resolvePublicDomain(req: Request): string {
  if (
    process.env.CUSTOM_DOMAIN &&
    process.env.CUSTOM_DOMAIN.trim() &&
    !process.env.CUSTOM_DOMAIN.includes('vercel.app')
  ) {
    return process.env.CUSTOM_DOMAIN.trim().replace(/\/+$/, '');
  }

  const rawForwarded = (req.headers['x-forwarded-host'] as string) || '';
  const hostHeader = (
    rawForwarded.split(',')[0] ||
    (req.headers.host as string) ||
    ''
  )
    .trim()
    .toLowerCase();
  const proto = ((req.headers['x-forwarded-proto'] as string) || 'https')
    .split(',')[0]
    .trim();

  if (
    hostHeader &&
    !hostHeader.includes('localhost') &&
    !hostHeader.includes('127.0.0.1') &&
    !hostHeader.includes('vercel.app')
  ) {
    const normalizedHost =
      hostHeader === 'spotlight360.in' ? 'www.spotlight360.in' : hostHeader;
    return `${proto}://${normalizedHost}`;
  }

  if (
    process.env.FRONTEND_URL &&
    process.env.FRONTEND_URL.trim() &&
    !process.env.FRONTEND_URL.includes('vercel.app')
  ) {
    return process.env.FRONTEND_URL.trim().replace(/\/+$/, '');
  }

  return 'https://www.spotlight360.in';
}

async function fetchFirstSupabaseRow(endpoint: string): Promise<any | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1800);
    const res = await supabaseRest(endpoint, { signal: controller.signal });
    clearTimeout(timeout);
    if (!res.ok) return null;
    const rows = (await res.json()) as any[];
    return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  } catch {
    return null;
  }
}

function parseFirstImage(rawImages: any, fallback = DEFAULT_SHARE_IMAGE): string {
  if (Array.isArray(rawImages) && rawImages.length > 0) {
    const valid = rawImages.find(
      (u) => typeof u === 'string' && u.trim() && !u.startsWith('blob:')
    );
    if (valid) return valid.trim();
  }
  if (typeof rawImages === 'string' && rawImages.trim()) {
    try {
      const parsed = JSON.parse(rawImages);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const valid = parsed.find(
          (u) => typeof u === 'string' && u.trim() && !u.startsWith('blob:')
        );
        if (valid) return valid.trim();
      }
    } catch {
      if (!rawImages.startsWith('blob:')) return rawImages.trim();
    }
  }
  return fallback;
}

function renderOgPreviewHtml(opts: {
  ogType: string;
  title: string;
  description: string;
  canonicalUrl: string;
  redirectTarget: string;
  imageUrl: string;
  badgeLabel: string;
  locationText?: string;
  ctaLabel: string;
}): string {
  const safeImage =
    opts.imageUrl && !opts.imageUrl.startsWith('blob:')
      ? opts.imageUrl
      : DEFAULT_SHARE_IMAGE;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>${escapeHtml(opts.title)}</title>
  <meta name="description" content="${escapeHtml(opts.description)}" />
  <link rel="icon" type="image/png" href="https://www.spotlight360.in/favicon.png" />
  <link rel="apple-touch-icon" href="https://www.spotlight360.in/apple-touch-icon.png" />

  <meta property="og:site_name" content="Spotlight 360" />
  <meta property="og:type" content="${escapeHtml(opts.ogType)}" />
  <meta property="og:title" content="${escapeHtml(opts.title)}" />
  <meta property="og:description" content="${escapeHtml(opts.description)}" />
  <meta property="og:url" content="${escapeHtml(opts.canonicalUrl)}" />
  <meta property="og:image" content="${escapeHtml(safeImage)}" />
  <meta property="og:image:secure_url" content="${escapeHtml(safeImage)}" />
  <meta property="og:image:alt" content="${escapeHtml(opts.title)}" />

  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:site" content="@Spotlight360" />
  <meta name="twitter:title" content="${escapeHtml(opts.title)}" />
  <meta name="twitter:description" content="${escapeHtml(opts.description)}" />
  <meta name="twitter:image" content="${escapeHtml(safeImage)}" />

  <link rel="canonical" href="${escapeHtml(opts.canonicalUrl)}" />

  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: #10152E;
      color: #F8FAFC;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: #FFFFFF;
      color: #10152E;
      border-radius: 20px;
      overflow: hidden;
      box-shadow: 0 20px 48px rgba(0, 0, 0, 0.45);
      text-align: center;
    }
    .cover {
      width: 100%;
      height: 240px;
      object-fit: cover;
      display: block;
      background: #E2E8F0;
    }
    .body {
      padding: 20px 18px 24px;
    }
    .badge {
      display: inline-block;
      font-size: 11px;
      font-weight: 800;
      color: #F4510B;
      background: #FFF1E8;
      padding: 4px 10px;
      border-radius: 999px;
      text-transform: uppercase;
      margin-bottom: 10px;
    }
    h1 {
      font-size: 18px;
      font-weight: 800;
      line-height: 1.35;
      margin-bottom: 8px;
    }
    p.meta {
      font-size: 13px;
      color: #475569;
      margin-bottom: 18px;
      line-height: 1.45;
    }
    .cta {
      display: block;
      width: 100%;
      padding: 13px 18px;
      border-radius: 12px;
      background: #F4510B;
      color: #FFFFFF;
      text-decoration: none;
      font-weight: 800;
      font-size: 14px;
    }
  </style>

  <script>
    (function () {
      var ua = (navigator && navigator.userAgent) || '';
      if (/bot|crawl|spider|whatsapp|facebook|meta-external|preview|slurp|telegram|twitter/i.test(ua)) return;
      try {
        window.location.replace(${JSON.stringify(opts.redirectTarget)});
      } catch (e) {
        window.location.href = ${JSON.stringify(opts.redirectTarget)};
      }
    })();
  </script>
</head>
<body>
  <div class="card">
    <img class="cover" src="${escapeHtml(safeImage)}" alt="${escapeHtml(opts.title)}" />
    <div class="body">
      <div class="badge">${escapeHtml(opts.badgeLabel)}</div>
      <h1>${escapeHtml(opts.title)}</h1>
      <p class="meta">${escapeHtml(opts.locationText ? `📍 ${opts.locationText} • ` : '')}${escapeHtml(opts.description)}</p>
      <a class="cta" href="${escapeHtml(opts.redirectTarget)}">${escapeHtml(opts.ctaLabel)}</a>
    </div>
  </div>
</body>
</html>`;
}

function sendOgHtml(res: Response, html: string) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader(
    'Cache-Control',
    'public, max-age=120, s-maxage=600, stale-while-revalidate=86400'
  );
  res.send(html);
}

export async function handleNewsSharePreview(req: Request, res: Response) {
  const newsId = String(req.params.id || '').trim();
  const row = newsId
    ? await fetchFirstSupabaseRow(
        `news_posts?select=id,headline,description,thumbnail,category,location,district,publisher_name&id=eq.${encodeURIComponent(newsId)}&status=eq.APPROVED&deleted_at=is.null&limit=1`
      )
    : null;

  const domain = resolvePublicDomain(req);
  const canonicalUrl = `${domain}/news/${encodeURIComponent(newsId)}`;
  const redirectTarget = `${domain}/?news=${encodeURIComponent(newsId)}`;

  const headline = row?.headline || 'Spotlight360 Local News';
  const snippet = String(row?.description || 'Read verified hyperlocal news on Spotlight360').slice(0, 160);
  const locationText = [row?.location, row?.district].filter(Boolean).join(', ');
  const category = row?.category || 'Local News';

  return sendOgHtml(
    res,
    renderOgPreviewHtml({
      ogType: 'article',
      title: `${headline} | Spotlight 360`,
      description: `${category}${locationText ? ` • ${locationText}` : ''} — ${snippet}`,
      canonicalUrl,
      redirectTarget,
      imageUrl: row?.thumbnail || DEFAULT_SHARE_IMAGE,
      badgeLabel: `📰 ${category}`,
      locationText,
      ctaLabel: 'Read Full Story on Spotlight 360 →'
    })
  );
}

export async function fetchSafePublicProfile(identifier: string) {
  const cleanId = identifier.trim();
  if (!cleanId) return null;

  if (cleanId.toUpperCase().startsWith('NC-')) {
    const creator = await fetchFirstSupabaseRow(
      `news_creators?select=id,user_id,creator_id,full_name,media_name,profile_photo,location,district,state,about,verification_status,account_status&creator_id=eq.${encodeURIComponent(cleanId)}&limit=1`
    );
    if (creator) {
      return {
        kind: 'creator' as const,
        id: creator.creator_id,
        displayName: creator.media_name || creator.full_name,
        fullName: creator.full_name,
        mediaName: creator.media_name || null,
        handle: creator.creator_id,
        avatar: creator.profile_photo || null,
        bio: creator.about || `Verified News Creator covering ${creator.location}`,
        location: [creator.location, creator.district].filter(Boolean).join(', '),
        verified: creator.verification_status === 'VERIFIED'
      };
    }
  }

  const user = await fetchFirstSupabaseRow(
    `users?select=id,display_name,handle,avatar,bio,home_location,trust_score,verified&or=(id.eq.${encodeURIComponent(cleanId)},handle.eq.${encodeURIComponent(cleanId)})&limit=1`
  );
  if (!user) return null;

  let locText = 'Tamil Nadu';
  try {
    const loc =
      typeof user.home_location === 'string'
        ? JSON.parse(user.home_location)
        : user.home_location || {};
    locText = loc.neighborhood || loc.placeName || loc.district || 'Tamil Nadu';
  } catch {}

  return {
    kind: 'user' as const,
    id: user.id,
    displayName: user.display_name || user.handle || 'Spotlight360 Reporter',
    handle: user.handle || user.id,
    avatar: user.avatar || null,
    bio: user.bio || `Citizen reporter on Spotlight360`,
    location: locText,
    trustScore: Number(user.trust_score || 98),
    verified: Boolean(user.verified)
  };
}

export async function handleProfileSharePreview(req: Request, res: Response) {
  const userId = String(req.params.id || '').trim();
  const profile = await fetchSafePublicProfile(userId);

  const domain = resolvePublicDomain(req);
  const canonicalUrl = `${domain}/user/${encodeURIComponent(userId)}`;
  const redirectTarget = `${domain}/?profile=${encodeURIComponent(userId)}`;

  const name = profile?.displayName || 'Spotlight360 Profile';
  const handlePart = profile?.handle ? ` (@${profile.handle})` : '';

  return sendOgHtml(
    res,
    renderOgPreviewHtml({
      ogType: 'profile',
      title: `${name}${handlePart} | Spotlight 360`,
      description: profile?.bio || 'View citizen reporter stories & listings on Spotlight 360',
      canonicalUrl,
      redirectTarget,
      imageUrl: profile?.avatar || DEFAULT_SHARE_IMAGE,
      badgeLabel: '👤 Spotlight 360 Profile',
      locationText: profile?.location,
      ctaLabel: `Open ${name}'s Profile on Spotlight 360 →`
    })
  );
}

export async function handleProductSharePreview(req: Request, res: Response) {
  const prodId = String(req.params.id || '').trim();
  const row = prodId
    ? await fetchFirstSupabaseRow(
        `marketplace_products?select=id,title,price,category,location,images&id=eq.${encodeURIComponent(prodId)}&limit=1`
      )
    : null;

  const domain = resolvePublicDomain(req);
  const canonicalUrl = `${domain}/product/${encodeURIComponent(prodId)}`;
  const redirectTarget = `${domain}/?product=${encodeURIComponent(prodId)}`;

  const title = row?.title || 'Marketplace Listing';
  const priceText = row?.price !== undefined && row?.price !== null ? `₹${Number(row.price).toLocaleString('en-IN')}` : '';
  return sendOgHtml(
    res,
    renderOgPreviewHtml({
      ogType: 'product',
      title: `${title}${priceText ? ` — ${priceText}` : ''} | Spotlight 360`,
      description: `${row?.category || 'Marketplace'} listing in ${row?.location || 'Tamil Nadu'}`,
      canonicalUrl,
      redirectTarget,
      imageUrl: parseFirstImage(row?.images),
      badgeLabel: `🛍 LocalPlus Marketplace`,
      locationText: row?.location,
      ctaLabel: 'View Listing on Spotlight 360 →'
    })
  );
}

export async function handlePropertySharePreview(req: Request, res: Response) {
  const propId = String(req.params.id || '').trim();
  const row = propId
    ? await fetchFirstSupabaseRow(
        `real_estate_properties?select=id,title,price,property_type,location,images&id=eq.${encodeURIComponent(propId)}&limit=1`
      )
    : null;

  const domain = resolvePublicDomain(req);
  const canonicalUrl = `${domain}/property/${encodeURIComponent(propId)}`;
  const redirectTarget = `${domain}/?property=${encodeURIComponent(propId)}`;

  const title = row?.title || 'Real Estate Property';
  return sendOgHtml(
    res,
    renderOgPreviewHtml({
      ogType: 'article',
      title: `${title}${row?.price ? ` — ${row.price}` : ''} | Spotlight 360 Real Estate`,
      description: `${row?.property_type || 'Property'} in ${row?.location || 'Tamil Nadu'}`,
      canonicalUrl,
      redirectTarget,
      imageUrl: parseFirstImage(row?.images),
      badgeLabel: `🏠 Real Estate`,
      locationText: row?.location,
      ctaLabel: 'View Property on Spotlight 360 →'
    })
  );
}

export async function handleJobSharePreview(req: Request, res: Response) {
  const jobId = String(req.params.id || '').trim();
  const row = jobId
    ? await fetchFirstSupabaseRow(
        `marketplace_jobs?select=id,title,company,salary,location,company_logo&id=eq.${encodeURIComponent(jobId)}&limit=1`
      )
    : null;

  const domain = resolvePublicDomain(req);
  const canonicalUrl = `${domain}/job/${encodeURIComponent(jobId)}`;
  const redirectTarget = `${domain}/?job=${encodeURIComponent(jobId)}`;

  const title = row?.title || 'Local Job Opening';
  return sendOgHtml(
    res,
    renderOgPreviewHtml({
      ogType: 'article',
      title: `${title}${row?.company ? ` at ${row.company}` : ''} | Spotlight 360 Jobs`,
      description: `${row?.salary ? `Salary: ${row.salary} • ` : ''}${row?.location || 'Tamil Nadu'}`,
      canonicalUrl,
      redirectTarget,
      imageUrl: row?.company_logo || DEFAULT_SHARE_IMAGE,
      badgeLabel: `💼 Local Jobs`,
      locationText: row?.location,
      ctaLabel: 'View Job Details on Spotlight 360 →'
    })
  );
}
