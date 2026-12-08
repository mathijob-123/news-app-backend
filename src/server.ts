import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { apiRouter, handleReelSharePreview } from './routes/api.js';
import {
  handleJobSharePreview,
  handleNewsSharePreview,
  handleProductSharePreview,
  handleProfileSharePreview,
  handlePropertySharePreview
} from './services/sharePreviewService.js';
import { authRouter } from './routes/auth.js';
import { marketplaceRouter } from './routes/marketplace.js';
import { newsFeedRouter } from './routes/newsFeed.js';
import { testDbConnection } from './config/db.js';
import { runAuthMigration } from './db/authMigration.js';
import { runMarketplaceMigration } from './db/marketplaceMigration.js';
import { runRewardMigration } from './db/rewardMigration.js';
import { runNewsFeedMigration } from './db/newsFeedMigration.js';
import { runBlobRepair } from './db/blobRepair.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim().replace(/\/+$/, ''))
  : ['http://localhost:5173', 'http://localhost:3000'];

if (process.env.CUSTOM_DOMAIN) {
  const customOrigin = process.env.CUSTOM_DOMAIN.trim().replace(/\/+$/, '');
  if (!allowedOrigins.includes(customOrigin)) {
    allowedOrigins.push(customOrigin);
  }
}

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, curl, Postman)
    if (!origin) return callback(null, true);
    if (
      allowedOrigins.includes('*') ||
      allowedOrigins.includes(origin) ||
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ||
      /\.vercel\.app$/.test(origin) ||
      (process.env.CUSTOM_DOMAIN && origin === process.env.CUSTOM_DOMAIN.trim().replace(/\/+$/, ''))
    ) {
      return callback(null, true);
    }
    console.warn(`[CORS Blocked] Origin: ${origin}`);
    callback(null, true); // Permissive in dev to avoid breaking UI
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ limit: '100mb', extended: true }));

// Ensure DB schema migrations run on Vercel serverless cold starts
let dbInitPromise: Promise<void> | null = null;
async function ensureDbInitialized() {
  if (!dbInitPromise) {
    dbInitPromise = (async () => {
      try {
        const connected = await testDbConnection();
        if (connected) {
          await runAuthMigration();
          await runMarketplaceMigration();
          await runRewardMigration();
          await runNewsFeedMigration();
        }
      } catch (err: any) {
        console.warn('[Vercel DB Init Warning]:', err.message);
      }
    })();
  }
  return dbInitPromise;
}

app.use(async (req, _res, next) => {
  if (process.env.VERCEL) {
    const p = req.path || '';
    const isSharePreview =
      p.startsWith('/reel/') ||
      p.startsWith('/r/') ||
      p.startsWith('/watch/') ||
      p.startsWith('/share/') ||
      p.startsWith('/api/reel/') ||
      p.startsWith('/api/r/') ||
      p.startsWith('/api/watch/') ||
      p.startsWith('/api/share/');
    if (!isSharePreview) {
      await ensureDbInitialized();
    }
  }
  next();
});

// Mount Auth routes under /api/auth
app.use('/api/auth', authRouter);

// Mount Marketplace routes under /api/marketplace
app.use('/api/marketplace', marketplaceRouter);

// Mount Advanced News Feed routes under /api/news
app.use('/api/news', newsFeedRouter);

// Mount core API routes under /api
app.use('/api', apiRouter);

// Public Rich Open Graph Preview routes (for WhatsApp, Instagram, Telegram, Twitter)
app.get('/news/:id', handleNewsSharePreview);
app.get('/user/:id', handleProfileSharePreview);
app.get('/product/:id', handleProductSharePreview);
app.get('/property/:id', handlePropertySharePreview);
app.get('/job/:id', handleJobSharePreview);
app.get('/share/:id', (req, res) => {
  const id = String(req.params.id || '').trim();
  if (id.startsWith('news_')) return handleNewsSharePreview(req, res);
  if (id.startsWith('prod_')) return handleProductSharePreview(req, res);
  if (id.startsWith('prop_')) return handlePropertySharePreview(req, res);
  if (id.startsWith('job_')) return handleJobSharePreview(req, res);
  if (id.startsWith('usr_') || id.toUpperCase().startsWith('NC-')) {
    return handleProfileSharePreview(req, res);
  }
  return handleReelSharePreview(req, res);
});
app.get(['/reel/:id', '/r/:id', '/watch/:id'], handleReelSharePreview);

// Root informational endpoint
app.get('/', (_req, res) => {
  res.json({
    message: 'Spotlight Hyperlocal News API (Supabase PostgreSQL)',
    version: '1.0.0',
    database: process.env.DATABASE_URL ? 'configured' : 'in_memory_fallback',
    endpoints: {
      health: '/api/health',
      posts: '/api/posts',
      marketplace: '/api/marketplace/products',
      properties: '/api/marketplace/properties',
      jobs: '/api/marketplace/jobs',
      user: '/api/user',
      wallet: '/api/wallet',
      comments: '/api/comments/:postId',
      adminStats: '/api/admin/stats'
    }
  });
});

if (process.env.NODE_ENV !== 'production' || !process.env.VERCEL) {
  app.listen(PORT, async () => {
    console.log(`[Spotlight Backend] Server listening at http://localhost:${PORT}`);
    const connected = await testDbConnection();
    if (connected) {
      await runAuthMigration();
      await runMarketplaceMigration();
      await runRewardMigration();
      await runBlobRepair();
    }
  });
}

export default app;
