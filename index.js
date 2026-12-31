require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const axios = require('axios');
const crypto = require('crypto');
const { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const fagaS3Client = new S3Client({
  region: process.env.AWS_DEFAULT_REGION || 'eu-north-1',
  forcePathStyle: String(process.env.AWS_USE_PATH_STYLE_ENDPOINT || 'false').toLowerCase() === 'true'
});

const FAGA_CV_MAX_BYTES = 5 * 1024 * 1024;
const FAGA_CV_PREFIX = 'private/job-cvs/';

function fagaCvStorageReady() {
  return Boolean(
    process.env.AWS_BUCKET &&
    process.env.AWS_DEFAULT_REGION &&
    process.env.AWS_ACCESS_KEY_ID &&
    process.env.AWS_SECRET_ACCESS_KEY
  );
}

function fagaCvKeyForUser(key, userId) {
  return typeof key === 'string' &&
    key.startsWith(`${FAGA_CV_PREFIX}${userId}/`) &&
    key.endsWith('.pdf') &&
    !key.includes('..');
}
const { fagaSafeHexCompare, verifyFagaPaystackSignature } = require('./paystack-signatures');
const {
  createProviderPayoutRouter,
  processProviderTransferWebhook
} = require('./provider-payouts');

const http = require('http');
const { Server } = require('socket.io');
const app = express();
app.set('trust proxy', 1);

const PORT = process.env.PORT || 3000;
const NODE_ENV = process.env.NODE_ENV || 'development';
const JWT_SECRET = process.env.JWT_SECRET;
const { rateLimit } = require('express-rate-limit');

// Never start with a known or empty signing secret. Configure a unique
// secret in Railway Variables and in a local, uncommitted .env file.
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error('JWT_SECRET is required and must be at least 32 characters. Configure it in the deployment environment.');
}

// ==========================================
// CORS AND BASIC SECURITY HEADERS
// ==========================================

const defaultDevelopmentOrigins = [
  'http://localhost:5501',
  'http://127.0.0.1:5501',
  'http://localhost:5500',
  'http://127.0.0.1:5500'
];
const configuredOrigins = (process.env.FRONTEND_URL || '')
  .split(',')
  .map(value => value.trim())
  .filter(Boolean)
  .map(value => {
    try { return new URL(value).origin; }
    catch { return null; }
  })
  .filter(Boolean);
const allowedOrigins = new Set(
  configuredOrigins.length
    ? configuredOrigins
    : (NODE_ENV === 'production' ? [] : defaultDevelopmentOrigins)
);

if (NODE_ENV === 'production' && allowedOrigins.size === 0) {
  throw new Error('FRONTEND_URL must contain the exact HTTPS origin(s) allowed to access the FAGA API. Multiple origins may be comma-separated.');
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  res.setHeader('Vary', 'Origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(self)');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, Idempotency-Key');

  // If a browser connects, check the whitelist. If a mobile app connects (no origin), let it in!
  if (!origin) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});



// Keep request bodies bounded and preserve the exact raw
// Paystack webhook payload for signature verification.
app.use(express.json({
  limit: '1mb',
  verify: (req, res, buffer) => {
    if (req.originalUrl.split('?')[0] === '/api/webhooks/paystack') {
      req.rawBody = Buffer.from(buffer);
    }
  }
}));


// ==========================================
// AUTHENTICATION RATE LIMITING
// ==========================================

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many login attempts. Please try again in 15 minutes.'
  }
});

const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many registration attempts. Please try again later.'
  }
});

const forgotPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many password recovery requests. Please try again later.'
  }
});

const resetPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many password reset attempts. Please try again later.'
  }
});

// ==========================================
// HEALTH CHECK
// ==========================================

// Railway / browser health check
app.get('/', (req, res) => {
  res.json({
    success: true,
    service: 'FAGA Backend Engine',
    status: 'online'
  });
});

app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    return res.json({ success: true, status: 'online', database: 'connected' });
  } catch (error) {
    console.error('FAGA readiness check failed:', error.message);
    return res.status(503).json({ success: false, status: 'degraded', database: 'unavailable' });
  }
});

// ==========================================
// FAGA POSTGRESQL DATABASE CONNECTION
// ==========================================

// Local development should use DATABASE_PUBLIC_URL.
// Railway production can continue using DATABASE_URL.
const databaseUrl =
  process.env.DATABASE_PUBLIC_URL ||
  process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error(
    'FAGA database configuration missing. Set DATABASE_PUBLIC_URL locally or DATABASE_URL on Railway.'
  );
}

// Railway private hostname cannot be reached from a local Windows PC.
if (
  !process.env.RAILWAY_ENVIRONMENT &&
  databaseUrl.includes('railway.internal')
) {
  throw new Error(
    'Local FAGA development is using Railway private database host "postgres.railway.internal". ' +
    'Set DATABASE_PUBLIC_URL to the Railway public PostgreSQL connection string.'
  );
}

const isLocalDatabase =
  databaseUrl.includes('localhost') ||
  databaseUrl.includes('127.0.0.1');

const pool = new Pool({
  connectionString: databaseUrl,

  // Local PostgreSQL normally does not require SSL.
  // Railway public PostgreSQL requires SSL.
  ssl: isLocalDatabase
    ? false
    : {
        rejectUnauthorized: false
      },

  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

// Test the database connection when the application starts.
pool.on('error', (error) => {
  console.error('FAGA PostgreSQL pool error:', error.message);
});

// ==========================================
// FAGA RIDE SCHEMA UPGRADE
// ==========================================
// The rides table already exists.
// Add the fields required by the live Ride API
// without deleting existing ride data.

const fagaRideSchema = `

ALTER TABLE rides
  ADD COLUMN IF NOT EXISTS tracking_token VARCHAR(64),
  ADD COLUMN IF NOT EXISTS distance_km NUMERIC(10, 2),
  ADD COLUMN IF NOT EXISTS duration_minutes INT,
  ADD COLUMN IF NOT EXISTS driver_eta_minutes INT,
  ADD COLUMN IF NOT EXISTS estimated_arrival_at TIMESTAMP,
  ADD COLUMN IF NOT EXISTS route_geometry JSONB,
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMP,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP,
  ADD COLUMN IF NOT EXISTS payment_method VARCHAR(30) NOT NULL DEFAULT 'CASH',
  ADD COLUMN IF NOT EXISTS payment_status VARCHAR(30) NOT NULL DEFAULT 'UNPAID',
  ADD COLUMN IF NOT EXISTS commission_amount NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS driver_net_amount NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS payment_reference VARCHAR(255),
  ADD COLUMN IF NOT EXISTS customer_cash_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS driver_cash_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS payment_completed_at TIMESTAMP;


  CREATE UNIQUE INDEX IF NOT EXISTS rides_tracking_token_unique_idx
    ON rides(tracking_token)
    WHERE tracking_token IS NOT NULL;

  CREATE INDEX IF NOT EXISTS rides_customer_idx
    ON rides(customer_id);

  CREATE INDEX IF NOT EXISTS rides_driver_idx
    ON rides(driver_id);

  CREATE INDEX IF NOT EXISTS rides_status_idx
    ON rides(status);

  CREATE INDEX IF NOT EXISTS ride_locations_ride_idx
    ON ride_locations(ride_id, created_at DESC);

    ALTER TABLE users
  ADD COLUMN IF NOT EXISTS rider_available BOOLEAN DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS users_rider_available_idx
  ON users(rider_available);
`;

const initDatabase = async () => {
  const schemaQuery = `

    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      email VARCHAR(255) UNIQUE NOT NULL,
      password VARCHAR(255) NOT NULL,
      role VARCHAR(50) DEFAULT 'customer',
      is_active BOOLEAN DEFAULT true,
      phone VARCHAR(50),
      must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
      rider_available BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS phone VARCHAR(50);

    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;

    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;

    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id BIGSERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash CHAR(64) NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx
      ON password_reset_tokens(user_id);

    CREATE INDEX IF NOT EXISTS password_reset_tokens_expiry_idx
      ON password_reset_tokens(expires_at)
      WHERE used_at IS NULL;

    CREATE TABLE IF NOT EXISTS admin_accounts (
      id SERIAL PRIMARY KEY,
      user_id INT UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      admin_role VARCHAR(50) NOT NULL,
      created_by INT REFERENCES users(id) ON DELETE SET NULL,
      is_active BOOLEAN DEFAULT true,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS addresses (
      id SERIAL PRIMARY KEY,
      user_id INT REFERENCES users(id) ON DELETE CASCADE,
      address_line VARCHAR(255) NOT NULL,
      city VARCHAR(100) NOT NULL,
      is_default BOOLEAN DEFAULT false,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS deliveries (
      id SERIAL PRIMARY KEY,
      customer_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      rider_id INT REFERENCES users(id) ON DELETE SET NULL,
      status VARCHAR(50) NOT NULL DEFAULT 'PENDING',
      pickup_address TEXT NOT NULL,
      pickup_latitude NUMERIC(10, 8),
      pickup_longitude NUMERIC(11, 8),
      dropoff_address TEXT NOT NULL,
      dropoff_latitude NUMERIC(10, 8),
      dropoff_longitude NUMERIC(11, 8),
      package_description TEXT,
      package_type VARCHAR(100),
      package_weight NUMERIC(10, 2),
      recipient_name VARCHAR(255),
      recipient_phone VARCHAR(50),
      distance_km NUMERIC(10, 2),
      delivery_fee NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
      requested_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      accepted_at TIMESTAMP,
      picked_up_at TIMESTAMP,
      delivered_at TIMESTAMP,
      cancelled_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );


    ALTER TABLE deliveries
      ADD COLUMN IF NOT EXISTS pickup_latitude NUMERIC(10, 8),
      ADD COLUMN IF NOT EXISTS pickup_longitude NUMERIC(11, 8),
      ADD COLUMN IF NOT EXISTS dropoff_latitude NUMERIC(10, 8),
      ADD COLUMN IF NOT EXISTS dropoff_longitude NUMERIC(11, 8),
      ADD COLUMN IF NOT EXISTS package_description TEXT,
      ADD COLUMN IF NOT EXISTS package_type VARCHAR(100),
      ADD COLUMN IF NOT EXISTS package_weight NUMERIC(10, 2),
      ADD COLUMN IF NOT EXISTS recipient_name VARCHAR(255),
      ADD COLUMN IF NOT EXISTS recipient_phone VARCHAR(50),
      ADD COLUMN IF NOT EXISTS distance_km NUMERIC(10, 2),
      ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC(12, 2)
        NOT NULL DEFAULT 0.00,
      ADD COLUMN IF NOT EXISTS requested_at TIMESTAMP
        DEFAULT CURRENT_TIMESTAMP,
      ADD COLUMN IF NOT EXISTS accepted_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS picked_up_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP
        DEFAULT CURRENT_TIMESTAMP;

    CREATE TABLE IF NOT EXISTS delivery_matches (
      id SERIAL PRIMARY KEY,
      delivery_id INT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
      rider_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status VARCHAR(50) NOT NULL DEFAULT 'OFFERED',
      offered_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      responded_at TIMESTAMP,
      UNIQUE(delivery_id, rider_id)
    );


    CREATE TABLE IF NOT EXISTS telemetries (
      id SERIAL PRIMARY KEY,
      delivery_id INT REFERENCES deliveries(id) ON DELETE CASCADE,
      latitude NUMERIC(10, 8) NOT NULL,
      longitude NUMERIC(11, 8) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS rider_applications (
      id SERIAL PRIMARY KEY,
      user_id INT UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      status VARCHAR(50) DEFAULT 'pending',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS wallets (
      id SERIAL PRIMARY KEY,
      user_id INT UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      balance NUMERIC(12, 2) DEFAULT 0.00,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id SERIAL PRIMARY KEY,
      wallet_id INT REFERENCES wallets(id) ON DELETE CASCADE,
      amount NUMERIC(12, 2) NOT NULL,
      type VARCHAR(50) NOT NULL,
      status VARCHAR(50) DEFAULT 'COMPLETED',
      description TEXT,
      payment_provider VARCHAR(50),
      payment_reference VARCHAR(255),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    -- =====================================================
    -- PAYSTACK PAYMENT SCHEMA
    -- =====================================================

    CREATE UNIQUE INDEX IF NOT EXISTS
      transactions_paystack_reference_unique_idx
    ON transactions(payment_reference)
    WHERE LOWER(payment_provider) = 'paystack'
      AND payment_reference IS NOT NULL;

    CREATE TABLE IF NOT EXISTS paystack_webhook_events (
      id BIGSERIAL PRIMARY KEY,
      event_key VARCHAR(255) NOT NULL UNIQUE,
      event_type VARCHAR(100) NOT NULL,
      payment_reference VARCHAR(255),
      processing_status VARCHAR(30) NOT NULL DEFAULT 'PROCESSING',
      processed_at TIMESTAMP,
      last_error TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    -- =====================================================
    -- END PAYSTACK PAYMENT SCHEMA
    -- =====================================================

    CREATE TABLE IF NOT EXISTS seller_applications (
      id SERIAL PRIMARY KEY,
      user_id INT UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      store_name VARCHAR(255) NOT NULL,
      business_address TEXT NOT NULL,
      status VARCHAR(50) DEFAULT 'pending',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS seller_profiles (
      id SERIAL PRIMARY KEY,
      user_id INT UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      store_name VARCHAR(255) NOT NULL,
      store_type VARCHAR(50) NOT NULL DEFAULT 'MARKETPLACE',
      business_address TEXT NOT NULL,
      is_open BOOLEAN DEFAULT TRUE,
      latitude NUMERIC(10, 8),
      longitude NUMERIC(11, 8),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS marketplace_products (
      id SERIAL PRIMARY KEY,
      store_id INT NOT NULL REFERENCES seller_profiles(id) ON DELETE CASCADE,
      name VARCHAR(255) NOT NULL,
      description TEXT,
      price NUMERIC(12, 2) NOT NULL CHECK (price >= 0),
      inventory_count INT NOT NULL DEFAULT 0 CHECK (inventory_count >= 0),
      category VARCHAR(100),
      is_available BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS marketplace_orders (
      id SERIAL PRIMARY KEY,
      customer_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      store_id INT NOT NULL REFERENCES seller_profiles(id) ON DELETE CASCADE,
      total_amount NUMERIC(12, 2) NOT NULL CHECK (total_amount >= 0),
      status VARCHAR(50) NOT NULL DEFAULT 'PENDING',
      payment_method VARCHAR(30) NOT NULL DEFAULT 'CARD',
      payment_status VARCHAR(30) NOT NULL DEFAULT 'UNPAID',
      delivery_id INT REFERENCES deliveries(id) ON DELETE SET NULL,
      delivery_address TEXT NOT NULL,
      delivery_latitude NUMERIC(10, 8),
      delivery_longitude NUMERIC(11, 8),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    ALTER TABLE marketplace_orders
      ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC(12,2) NOT NULL DEFAULT 0.00,
      ADD COLUMN IF NOT EXISTS distance_km NUMERIC(10,2);

    ALTER TABLE marketplace_orders
      ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(128),
      ADD COLUMN IF NOT EXISTS request_fingerprint VARCHAR(64);

    CREATE UNIQUE INDEX IF NOT EXISTS
      marketplace_orders_customer_idempotency_key_unique_idx
    ON marketplace_orders(customer_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS marketplace_order_escrows (
      id BIGSERIAL PRIMARY KEY,
      order_id INT NOT NULL UNIQUE
        REFERENCES marketplace_orders(id) ON DELETE CASCADE,
      seller_user_id INT NOT NULL
        REFERENCES users(id) ON DELETE RESTRICT,
      product_subtotal NUMERIC(12,2) NOT NULL CHECK (product_subtotal >= 0),
      commission_amount NUMERIC(12,2) NOT NULL CHECK (commission_amount >= 0),
      seller_net_amount NUMERIC(12,2) NOT NULL CHECK (seller_net_amount >= 0),
      delivery_fee NUMERIC(12,2) NOT NULL DEFAULT 0.00 CHECK (delivery_fee >= 0),
      status VARCHAR(20) NOT NULL DEFAULT 'HELD'
        CHECK (status IN ('HELD', 'RELEASED')),
      release_transaction_id INT UNIQUE
        REFERENCES transactions(id) ON DELETE SET NULL,
      held_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      released_at TIMESTAMP,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (seller_net_amount + commission_amount = product_subtotal),
      CHECK (
        (status = 'HELD' AND released_at IS NULL)
        OR
        (status = 'RELEASED' AND released_at IS NOT NULL)
      )
    );
    CREATE TABLE IF NOT EXISTS order_items (
      id SERIAL PRIMARY KEY,
      order_id INT NOT NULL REFERENCES marketplace_orders(id) ON DELETE CASCADE,
      product_id INT NOT NULL REFERENCES marketplace_products(id) ON DELETE RESTRICT,
      quantity INT NOT NULL CHECK (quantity > 0),
      unit_price NUMERIC(12, 2) NOT NULL CHECK (unit_price >= 0)
    );

    CREATE TABLE IF NOT EXISTS marketplace_stock_reservations (
      id BIGSERIAL PRIMARY KEY,
      order_id INT NOT NULL
        REFERENCES marketplace_orders(id) ON DELETE CASCADE,
      product_id INT NOT NULL
        REFERENCES marketplace_products(id) ON DELETE RESTRICT,
      quantity INT NOT NULL CHECK (quantity > 0),
      status VARCHAR(20) NOT NULL DEFAULT 'RESERVED'
        CHECK (status IN ('RESERVED', 'COMMITTED', 'RELEASED')),
      expires_at TIMESTAMP NOT NULL,
      committed_at TIMESTAMP,
      released_at TIMESTAMP,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (order_id, product_id),
      CHECK (
        (status = 'RESERVED' AND committed_at IS NULL AND released_at IS NULL)
        OR
        (status = 'COMMITTED' AND committed_at IS NOT NULL AND released_at IS NULL)
        OR
        (status = 'RELEASED' AND released_at IS NOT NULL)
      )
    );

    CREATE INDEX IF NOT EXISTS idx_marketplace_stock_reservations_expiry
      ON marketplace_stock_reservations (expires_at)
      WHERE status = 'RESERVED';
    CREATE TABLE IF NOT EXISTS artisan_profiles (
      id SERIAL PRIMARY KEY,
      user_id INT UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      service_type VARCHAR(100) NOT NULL,
      hourly_rate NUMERIC(12, 2) NOT NULL CHECK (hourly_rate >= 0),
      bio TEXT,
      is_available BOOLEAN DEFAULT TRUE,
      latitude NUMERIC(10, 8),
      longitude NUMERIC(11, 8),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS artisan_bookings (
      id SERIAL PRIMARY KEY,
      customer_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      artisan_id INT NOT NULL REFERENCES artisan_profiles(id) ON DELETE CASCADE,
      booking_date DATE NOT NULL,
      time_slot VARCHAR(50) NOT NULL,
      status VARCHAR(50) NOT NULL DEFAULT 'REQUESTED',
      agreed_cost NUMERIC(12, 2) NOT NULL CHECK (agreed_cost >= 0),
      payment_status VARCHAR(30) NOT NULL DEFAULT 'UNPAID',
      problem_description TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS artisan_booking_escrows (
      id BIGSERIAL PRIMARY KEY,
      booking_id INT NOT NULL UNIQUE
        REFERENCES artisan_bookings(id) ON DELETE RESTRICT,
      customer_id INT NOT NULL
        REFERENCES users(id) ON DELETE RESTRICT,
      artisan_profile_id INT NOT NULL
        REFERENCES artisan_profiles(id) ON DELETE RESTRICT,
      artisan_user_id INT NOT NULL
        REFERENCES users(id) ON DELETE RESTRICT,
      payment_transaction_id INT NOT NULL UNIQUE
        REFERENCES transactions(id) ON DELETE RESTRICT,
      payment_reference VARCHAR(255) NOT NULL UNIQUE,
      gross_amount NUMERIC(12, 2) NOT NULL CHECK (gross_amount > 0),
      commission_rate NUMERIC(9, 8) NOT NULL
        CHECK (commission_rate >= 0 AND commission_rate < 1),
      commission_amount NUMERIC(12, 2) NOT NULL
        CHECK (commission_amount >= 0),
      artisan_net_amount NUMERIC(12, 2) NOT NULL
        CHECK (artisan_net_amount >= 0),
      status VARCHAR(20) NOT NULL DEFAULT 'HELD'
        CHECK (status IN ('HELD', 'DISPUTED', 'RELEASED')),
      dispute_reason TEXT,
      disputed_at TIMESTAMP,
      customer_confirmed_at TIMESTAMP,
      release_transaction_id INT UNIQUE
        REFERENCES transactions(id) ON DELETE RESTRICT,
      commission_transaction_id INT UNIQUE
        REFERENCES transactions(id) ON DELETE RESTRICT,
      held_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      released_at TIMESTAMP,
      created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (
        commission_amount + artisan_net_amount = gross_amount
      ),
      CHECK (
        (
          status = 'RELEASED'
          AND customer_confirmed_at IS NOT NULL
          AND release_transaction_id IS NOT NULL
          AND commission_transaction_id IS NOT NULL
          AND released_at IS NOT NULL
        )
        OR
        (
          status IN ('HELD', 'DISPUTED')
          AND release_transaction_id IS NULL
          AND commission_transaction_id IS NULL
          AND released_at IS NULL
        )
      ),
      CHECK (
        (status = 'DISPUTED' AND disputed_at IS NOT NULL)
        OR
        (status <> 'DISPUTED' AND disputed_at IS NULL)
      )
    );

    CREATE INDEX IF NOT EXISTS artisan_booking_escrows_customer_status_idx
      ON artisan_booking_escrows(customer_id, status);

    CREATE INDEX IF NOT EXISTS artisan_booking_escrows_artisan_status_idx
      ON artisan_booking_escrows(artisan_user_id, status);

    CREATE TABLE IF NOT EXISTS jobs (
      id SERIAL PRIMARY KEY,
      title VARCHAR(255) NOT NULL,
      description TEXT NOT NULL,
      status VARCHAR(50) DEFAULT 'open',
      provider_id INT REFERENCES users(id) ON DELETE SET NULL,
      category VARCHAR(150),
      location VARCHAR(255),
      employment_type VARCHAR(100),
      salary_min NUMERIC(12, 2),
      salary_max NUMERIC(12, 2),
      application_deadline TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS job_provider_applications (
      id SERIAL PRIMARY KEY,
      user_id INT UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      business_name VARCHAR(255) NOT NULL,
      business_description TEXT,
      business_address TEXT NOT NULL,
      phone VARCHAR(50),
      status VARCHAR(50) NOT NULL DEFAULT 'pending',
      reviewed_by INT REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at TIMESTAMP,
      rejection_reason TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS job_provider_profiles (
      id SERIAL PRIMARY KEY,
      user_id INT UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      business_name VARCHAR(255) NOT NULL,
      business_description TEXT,
      business_address TEXT,
      phone VARCHAR(50),
      website VARCHAR(255),
      logo_url TEXT,
      is_verified BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS job_applicant_profiles (
      id SERIAL PRIMARY KEY,
      user_id INT UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      headline VARCHAR(255),
      bio TEXT,
      skills TEXT,
      experience TEXT,
      education TEXT,
      cv_url TEXT,
      phone VARCHAR(50),
      location VARCHAR(255),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    ALTER TABLE job_applicant_profiles ADD COLUMN IF NOT EXISTS date_of_birth DATE;
    ALTER TABLE job_applicant_profiles ADD COLUMN IF NOT EXISTS gender VARCHAR(30);
    ALTER TABLE job_applicant_profiles ADD COLUMN IF NOT EXISTS state VARCHAR(100);
    ALTER TABLE job_applicant_profiles ADD COLUMN IF NOT EXISTS city VARCHAR(100);
    ALTER TABLE job_applicant_profiles ADD COLUMN IF NOT EXISTS address TEXT;
    ALTER TABLE job_applicant_profiles ADD COLUMN IF NOT EXISTS certifications TEXT;


    CREATE TABLE IF NOT EXISTS job_applications (
      id SERIAL PRIMARY KEY,
      job_id INT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      applicant_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      cover_letter TEXT,
      proposed_salary NUMERIC(12, 2),
      status VARCHAR(50) NOT NULL DEFAULT 'pending',
      reviewed_at TIMESTAMP,
      accepted_at TIMESTAMP,
      rejected_at TIMESTAMP,
      withdrawn_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
UNIQUE(job_id, applicant_id)
);

CREATE TABLE IF NOT EXISTS job_applicant_access_payments (
  id BIGSERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan VARCHAR(20) NOT NULL CHECK (plan IN ('quarterly', 'annual')),
  amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
  currency VARCHAR(3) NOT NULL DEFAULT 'NGN',
  reference VARCHAR(120) NOT NULL UNIQUE,
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID', 'FAILED')),
  starts_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS job_applicant_access_user_status_idx
  ON job_applicant_access_payments(user_id, status, expires_at DESC);
CREATE TABLE IF NOT EXISTS rides (
id SERIAL PRIMARY KEY,
customer_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
driver_id INT REFERENCES users(id) ON DELETE SET NULL,
pickup_address TEXT NOT NULL,
pickup_latitude NUMERIC(10, 8),
pickup_longitude NUMERIC(11, 8),
destination_address TEXT NOT NULL,
destination_latitude NUMERIC(10, 8),
destination_longitude NUMERIC(11, 8),
ride_type VARCHAR(50) NOT NULL DEFAULT 'economy',
passengers INT NOT NULL DEFAULT 1,
fare NUMERIC(12, 2) NOT NULL DEFAULT 0.00,
status VARCHAR(50) NOT NULL DEFAULT 'REQUESTED',
tracking_token VARCHAR(64),
distance_km NUMERIC(10, 2),
duration_minutes INT,
driver_eta_minutes INT,
estimated_arrival_at TIMESTAMP,
route_geometry JSONB,
completed_at TIMESTAMP,
cancelled_at TIMESTAMP,
payment_method VARCHAR(30) NOT NULL DEFAULT 'CASH',
payment_status VARCHAR(30) NOT NULL DEFAULT 'UNPAID',
commission_amount NUMERIC(12,2),
driver_net_amount NUMERIC(12,2),
payment_reference VARCHAR(255),
customer_cash_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
driver_cash_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
payment_completed_at TIMESTAMP,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS ride_locations (
id SERIAL PRIMARY KEY,
ride_id INT NOT NULL REFERENCES rides(id) ON DELETE CASCADE,
latitude NUMERIC(10, 8) NOT NULL,
longitude NUMERIC(11, 8) NOT NULL,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
-- CORE INDEX STABILIZATION
-- Keep only indexes whose tables are created before this point.
ALTER TABLE seller_profiles
  ADD COLUMN IF NOT EXISTS is_open BOOLEAN DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS latitude NUMERIC(10, 8),
  ADD COLUMN IF NOT EXISTS longitude NUMERIC(11, 8),
  ADD COLUMN IF NOT EXISTS store_type VARCHAR(50) NOT NULL DEFAULT 'MARKETPLACE';
CREATE INDEX IF NOT EXISTS idx_seller_profiles_type
  ON seller_profiles(store_type);


    /* ========================================================= */
    /* FAGA JOB PROVIDER / APPLICANT SYSTEM                      */
    /* ========================================================= */

    ALTER TABLE jobs
      ADD COLUMN IF NOT EXISTS provider_id INT
      REFERENCES users(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS category VARCHAR(150),
      ADD COLUMN IF NOT EXISTS location VARCHAR(255),
      ADD COLUMN IF NOT EXISTS employment_type VARCHAR(100),
      ADD COLUMN IF NOT EXISTS salary_min NUMERIC(12, 2),
      ADD COLUMN IF NOT EXISTS salary_max NUMERIC(12, 2),
      ADD COLUMN IF NOT EXISTS application_deadline TIMESTAMP,
      ADD COLUMN IF NOT EXISTS reviewed_by INT REFERENCES users(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP,
      ADD COLUMN IF NOT EXISTS rejection_reason TEXT,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;

    CREATE INDEX IF NOT EXISTS jobs_provider_idx
      ON jobs(provider_id);

    CREATE INDEX IF NOT EXISTS jobs_status_idx
      ON jobs(status);

    CREATE INDEX IF NOT EXISTS jobs_category_idx
      ON jobs(category);


    /* --------------------------------------------------------- */
    /* JOB PROVIDER APPLICATIONS                                 */
    /* --------------------------------------------------------- */




    CREATE INDEX IF NOT EXISTS job_provider_applications_status_idx
      ON job_provider_applications(status);


    /*---------------------------------------------------------*/
    /* JOB PROVIDER PROFILES                                    */
    /* ---------------------------------------------------------*/




    /*---------------------------------------------------------*/
    /* JOB APPLICANT PROFILES                                    */
    /* ---------------------------------------------------------*/



    /*---------------------------------------------------------*/
    /* JOB APPLICATION                                          */
    /* ---------------------------------------------------------*/


    CREATE INDEX IF NOT EXISTS job_applications_job_idx
      ON job_applications(job_id);

    CREATE INDEX IF NOT EXISTS job_applications_applicant_idx
      ON job_applications(applicant_id);

    CREATE INDEX IF NOT EXISTS job_applications_status_idx
      ON job_applications(status);

    `;

  try {
    await pool.query(schemaQuery);
    await pool.query(fagaRideSchema);

    console.log(
      'FAGA Production Database tables initialized successfully.'
    );
  } catch (err) {
    console.error(
      'Critical failure configuring database layout on boot:',
      err.message
    );

    throw err;
  }
};
// ==========================================
// INITIAL SUPER ADMIN BOOTSTRAP
// ==========================================


const bootstrapSuperAdmin = async () => {
  const email = String(
    process.env.FAGA_SUPER_ADMIN_EMAIL || ''
  ).trim().toLowerCase();

  const password =
    process.env.FAGA_SUPER_ADMIN_PASSWORD || '';

  const enabled =
    process.env.FAGA_SUPER_ADMIN_BOOTSTRAP === 'true';

  // Normal production startup must not create or promote admins.
  if (!enabled) {
    console.log(
      'Super Admin bootstrap disabled; existing roles unchanged.'
    );
    return;
  }

  if (!email || !password) {
    throw new Error(
      'Super Admin bootstrap requires FAGA_SUPER_ADMIN_EMAIL and FAGA_SUPER_ADMIN_PASSWORD.'
    );
  }

  if (password.length < 16) {
    throw new Error(
      'Super Admin bootstrap password must be at least 16 characters.'
    );
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Lock an existing account so bootstrap cannot silently
    // promote or reactivate an ordinary/inactive user.
    const existing = await client.query(
      `SELECT id, role, is_active
       FROM users
       WHERE LOWER(email) = $1
       FOR UPDATE`,
      [email]
    );

    if (existing.rows.length > 0) {
      const user = existing.rows[0];

      if (
        user.role !== 'super_admin' ||
        user.is_active !== true
      ) {
        throw new Error(
          'Bootstrap refused: the configured email already belongs to a non-super-admin or inactive account. No account was changed.'
        );
      }

      // Verify the admin record without reactivating or modifying it.
      const adminRecord = await client.query(
        `SELECT user_id
         FROM admin_accounts
         WHERE user_id = $1
           AND admin_role = 'super_admin'
           AND is_active = true`,
        [user.id]
      );

      if (adminRecord.rows.length === 0) {
        throw new Error(
          'Bootstrap refused: the existing super-admin account has no active matching admin record. Review and repair it manually.'
        );
      }

      await client.query('COMMIT');

      console.log(
        'Existing active Super Admin verified; no changes made.'
      );

      return;
    }

    // Create an account only if the email does not already exist.
    // Never use bootstrap to promote an existing ordinary account.
    const hashedPassword = await bcrypt.hash(password, 12);

    const result = await client.query(
      `INSERT INTO users (
         name,
         email,
         password,
         role,
         is_active
       )
       VALUES (
         'FAGA Super Administrator',
         $1,
         $2,
         'super_admin',
         true
       )
       RETURNING id`,
      [email, hashedPassword]
    );

    const userId = result.rows[0].id;

    await client.query(
      `INSERT INTO admin_accounts (
         user_id,
         admin_role,
         created_by,
         is_active
       )
       VALUES ($1, 'super_admin', NULL, true)`,
      [userId]
    );

    await client.query('COMMIT');

    console.log(
      'Initial Super Admin account created successfully.'
    );
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});

    console.error(
      'Super Admin bootstrap failed:',
      error.message
    );

    throw error;
  } finally {
    client.release();
  }
};


// ==========================================
// DATABASE STARTUP SEQUENCE
// ==========================================

const startDatabase = async () => {
  try {
    await initDatabase();
    await bootstrapSuperAdmin();

    console.log(
      'FAGA database startup sequence completed successfully.'
    );
  } catch (error) {
    console.error(
      'FAGA startup initialization failed:',
      error.message
    );

    process.exit(1);
  }
};

// ==========================================
// SUPER ADMIN AUTHORIZATION GUARD
// ==========================================

function authorizeSuperAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({
      success: false,
      message: 'Authentication required.'
    });
  }

  const role = String(req.user.role || '').toLowerCase();

  const validSuperAdmin =
    role === 'super_admin' &&
    req.user.admin_account_active === true &&
    String(req.user.admin_account_role || '').toLowerCase() === 'super_admin';

  if (!validSuperAdmin) {
    return res.status(403).json({
      success: false,
      message: 'Only an active Super Administrator can perform this action.'
    });
  }

  return next();
}

// ==========================================
// AUTHENTICATION GUARD
// ==========================================

const authenticateToken = async (
  req,
  res,
  next
) => {

  // Paystack webhook uses signature verification instead of user JWT authentication.
  if (
    req.method === 'POST' &&
    req.originalUrl.split('?')[0] === '/api/webhooks/paystack'
  ) {
    return next();
  }
  // Public job-board GET requests do not require authentication.
  // These routes are still protected for POST/PATCH operations.
  if (
    req.method === 'GET' &&
    (
      req.path === '/jobs' ||
      /^\/jobs\/\d+$/.test(req.path)
    )
  ) {
    return next();
  }

  const authHeader =
    req.headers['authorization'];

  // Expected format:
  // Authorization: Bearer YOUR_TOKEN
  const token =
    authHeader &&
    authHeader.startsWith('Bearer ')
      ? authHeader.split(' ')[1]
      : null;

  if (!token) {
    return res.status(401).json({
      message:
        'Unauthorized access: Session token missing.'
    });
  }

  try {
    const decoded =
      jwt.verify(token, JWT_SECRET);

    const userResult =
      await pool.query(
        `
        SELECT
          u.id,
          u.name,
          u.email,
          u.phone,
          u.role,
          u.is_active,
          u.must_change_password,
          u.token_version,
          aa.id AS admin_account_id,
          aa.admin_role AS admin_account_role,
          aa.is_active AS admin_account_active
        FROM users u
        LEFT JOIN admin_accounts aa
          ON aa.user_id = u.id
        WHERE u.id = $1
        LIMIT 1
        `,
        [decoded.id]
      );

    if (
      !userResult.rows.length
    ) {
      return res.status(401).json({
        message:
          'Unauthorized access: User account not found.'
      });
    }

    const user =
      userResult.rows[0];

    if (Number(decoded.tokenVersion ?? 0) !== Number(user.token_version ?? 0)) {
      return res.status(401).json({
        success: false,
        code: 'SESSION_REVOKED',
        message: 'Your session is no longer valid. Please log in again.'
      });
    }

    if (!user.is_active) {
      return res.status(403).json({
        message:
          'This user account is currently inactive.'
      });
    }

    const authenticatedRole =
      String(user.role || '').toLowerCase();

    if (['admin', 'super_admin'].includes(authenticatedRole)) {
      const adminRecordValid =
        user.admin_account_id &&
        user.admin_account_active === true &&
        String(user.admin_account_role || '').toLowerCase() === authenticatedRole;

      if (!adminRecordValid) {
        console.warn(
          `[SECURITY-ALERT] Administrator access denied for user ${user.id}: invalid or inactive admin account.`
        );

        return res.status(403).json({
          message: 'Administrator account is inactive or not authorized.'
        });
      }
    }

    // Restrict temporary-password sessions to the password-change endpoint.
    const passwordChangePath =
      req.method === 'POST' &&
      req.originalUrl.split('?')[0] === '/api/auth/change-password';

    if (user.must_change_password === true && !passwordChangePath) {
      return res.status(403).json({
        success: false,
        code: 'PASSWORD_CHANGE_REQUIRED',
        message: 'You must change your temporary password before accessing this resource.'
      });
    }

    if (decoded.pwdChangeOnly === true && user.must_change_password !== true) {
      return res.status(401).json({
        success: false,
        code: 'TEMPORARY_SESSION_EXPIRED',
        message: 'Your temporary session has expired. Please log in again.'
      });
    }

    req.user = user;

    next();

  } catch (error) {
    // Only JWT validation failures are authentication failures. A database
    // outage must not invalidate a customer's session or be reported as 401.
    if (
      error instanceof jwt.JsonWebTokenError ||
      error instanceof jwt.TokenExpiredError ||
      error instanceof jwt.NotBeforeError
    ) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized access: Invalid or expired session.'
      });
    }

    console.error('[AUTH-SERVICE-ERROR]', error.message);
    return res.status(503).json({
      success: false,
      code: 'AUTH_SERVICE_UNAVAILABLE',
      message: 'Authentication is temporarily unavailable. Please try again.'
    });
  }
};

// ==========================================
// AUTH ROUTES
// ==========================================

// LOGIN
app.post('/api/login', loginLimiter, async (req, res) => {

  const {
    email,
    password
  } = req.body;

  if (
    typeof email !== 'string' || !email.trim() ||
    typeof password !== 'string' || !password ||
    email.length > 254 || Buffer.byteLength(password, 'utf8') > 72
  ) {
    return res.status(422).json({
      message: 'A valid email and password are required.'
    });
  }

  try {

    const result =
      await pool.query(
        `
        SELECT
          id,
          name,
          email,
          password,
          role,
          is_active,
          must_change_password,
          token_version
        FROM users
        WHERE LOWER(email) = LOWER($1)
        LIMIT 1
        `,
        [email.trim()]
      );

    if (!result.rows.length) {
      return res.status(401).json({
        message:
          'Invalid authentication credentials.'
      });
    }

    const user =
      result.rows[0];

    if (!user.is_active) {
      return res.status(403).json({
        message:
          'Your account is currently inactive.'
      });
    }

    const passwordMatches =
      await bcrypt.compare(
        password,
        user.password
      );

    if (!passwordMatches) {
      return res.status(401).json({
        message:
          'Invalid authentication credentials.'
      });
    }

    const token =
      jwt.sign(
        {
          id: user.id,
          email: user.email,
          role: user.role,
          tokenVersion: Number(user.token_version || 0),
          pwdChangeOnly: user.must_change_password === true
        },
        JWT_SECRET,
        {
          expiresIn: '7d'
        }
      );

    return res.json({
      success: true,
      mustChangePassword: user.must_change_password === true,
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role
      }
    });

  } catch (error) {

    console.error(
      'Login error:',
      error
    );

    return res.status(500).json({
      message:
        'Unable to process login right now.'
    });
  }
});

// ==========================================
// REGISTER
// ==========================================

app.post('/api/register', registerLimiter, async (req, res) => {
  const { name, email, password, phone = '' } = req.body || {};

  if (
    typeof name !== 'string' || !name.trim() ||
    typeof email !== 'string' || !email.trim() ||
    typeof password !== 'string' || !password
  ) {
    return res.status(422).json({
      success: false,
      message: 'Name, email and password are required.'
    });
  }

  if (password.length < 12 || Buffer.byteLength(password, 'utf8') > 72) {
    return res.status(422).json({
      success: false,
      message: 'Password must be at least 12 characters and no more than 72 UTF-8 bytes.'
    });
  }

  if (
    name.trim().length > 255 ||
    email.trim().length > 254 ||
    typeof phone !== 'string' ||
    phone.trim().length > 50
  ) {
    return res.status(422).json({
      success: false,
      message: 'One or more registration fields are invalid or exceed the allowed length.'
    });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const normalizedPhone = phone.trim() || null;
  let hashedPassword;
  let client;
  let transactionStarted = false;

  try {
    hashedPassword = await bcrypt.hash(password, 12);
    client = await pool.connect();
    await client.query('BEGIN');
    transactionStarted = true;

    const existing = await client.query(
      `SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1 FOR UPDATE`,
      [normalizedEmail]
    );

    if (existing.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(409).json({
        success: false,
        message: 'An account with this email already exists.'
      });
    }

    // Public self-registration always creates a customer account.
    const result = await client.query(
      `INSERT INTO users (name, email, phone, password, role, is_active)
       VALUES ($1, $2, $3, $4, 'customer', true)
       RETURNING id, name, email, phone, role, is_active, created_at, token_version`,
      [name.trim(), normalizedEmail, normalizedPhone, hashedPassword]
    );

    const user = result.rows[0];

    // User and wallet are committed together; never leave a registered
    // customer without the wallet required by the customer experience.
    await client.query(
      `INSERT INTO wallets (user_id, balance)
       VALUES ($1, 0.00)
       ON CONFLICT (user_id) DO NOTHING`,
      [user.id]
    );

    await client.query('COMMIT');
    transactionStarted = false;

    const token = jwt.sign(
      {
        id: user.id,
        email: user.email,
        role: user.role,
        tokenVersion: Number(user.token_version || 0)
      },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    return res.status(201).json({
      success: true,
      message: 'Registration successful.',
      token,
      user
    });
  } catch (error) {
    if (client && transactionStarted) {
      await client.query('ROLLBACK').catch(() => {});
    }

    if (error.code === '23505') {
      return res.status(409).json({
        success: false,
        message: 'An account with this email already exists.'
      });
    }

    console.error('[REGISTRATION-ERROR]', error.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to complete registration right now.'
    });
  } finally {
    if (client) client.release();
  }
});
// Public ride tracking uses an unguessable, per-ride capability token.
// It returns only the minimum trip data needed by the public tracking page.
app.get('/api/public/rides/:trackingToken', async (req, res) => {
  const trackingToken = String(req.params.trackingToken || '').toLowerCase();
  if (!/^[a-f0-9]{48}$/i.test(trackingToken)) {
    return res.status(404).json({ success: false, message: 'Tracking link is invalid or expired.' });
  }

  try {
    const result = await pool.query(`
      SELECT r.id, r.status, r.pickup_address, r.pickup_latitude, r.pickup_longitude,
             r.destination_address, r.destination_latitude, r.destination_longitude,
             r.ride_type, r.passengers, r.fare, r.driver_eta_minutes,
             r.created_at, r.updated_at, u.name AS driver_name
      FROM rides r
      LEFT JOIN users u ON u.id = r.driver_id
      WHERE r.tracking_token = $1
      LIMIT 1
    `, [trackingToken]);

    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: 'Tracking link is invalid or expired.' });
    }

    const row = result.rows[0];
    const terminalStatuses = new Set(['COMPLETED', 'CANCELLED', 'CANCELED']);
    let location = null;
    if (!terminalStatuses.has(String(row.status || '').toUpperCase())) {
      const locationResult = await pool.query(`
        SELECT latitude, longitude, created_at
        FROM ride_locations
        WHERE ride_id = $1
        ORDER BY created_at DESC
        LIMIT 1
      `, [row.id]);
      if (locationResult.rows.length) {
        const latest = locationResult.rows[0];
        location = {
          latitude: Number(latest.latitude),
          longitude: Number(latest.longitude),
          createdAt: latest.created_at
        };
      }
    }

    const driverFirstName = row.driver_name ? String(row.driver_name).trim().split(/\s+/)[0] : null;
    return res.json({
      success: true,
      ride: {
        id: row.id,
        status: row.status,
        pickupAddress: row.pickup_address,
        pickupLatitude: row.pickup_latitude == null ? null : Number(row.pickup_latitude),
        pickupLongitude: row.pickup_longitude == null ? null : Number(row.pickup_longitude),
        destinationAddress: row.destination_address,
        destinationLatitude: row.destination_latitude == null ? null : Number(row.destination_latitude),
        destinationLongitude: row.destination_longitude == null ? null : Number(row.destination_longitude),
        rideType: row.ride_type,
        passengers: row.passengers,
        fare: Number(row.fare),
        driverEtaMinutes: row.driver_eta_minutes,
        createdAt: row.created_at,
        updatedAt: row.updated_at
      },
      driver: driverFirstName ? { firstName: driverFirstName } : null,
      location
    });
  } catch (error) {
    console.error('Public ride tracking error:', error.message);
    return res.status(500).json({ success: false, message: 'Unable to load ride tracking right now.' });
  }
});


// ==========================================
// PASSWORD RECOVERY
// ==========================================

// Request a password reset email.
app.post(
  '/api/auth/forgot-password',
  forgotPasswordLimiter,
  async (req, res) => {
    const email =
      typeof req.body?.email === 'string'
        ? req.body.email.trim().toLowerCase()
        : '';

    if (
      !email ||
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      return res.status(422).json({
        success: false,
        message: 'Enter a valid email address.'
      });
    }

    const resendApiKey = process.env.RESEND_API_KEY;
    const emailFrom = process.env.FAGA_EMAIL_FROM;
    const resetBaseUrl =
      process.env.FAGA_APP_RESET_URL ||
      'faga://reset-password';

    // Check global configuration before looking up the account.
    // This avoids different responses for existing and unknown accounts
    // when the email provider has not been configured.
    if (!resendApiKey || !emailFrom) {
      console.error(
        'Password recovery email is not configured. Required environment variables are missing.'
      );

      return res.status(503).json({
        success: false,
        message: 'Password recovery is temporarily unavailable. Please try again later.'
      });
    }

    try {
      const userResult = await pool.query(
        `
        SELECT id, email, name
        FROM users
        WHERE LOWER(email) = LOWER($1)
          AND is_active = true
        LIMIT 1
        `,
        [email]
      );

      // Do not disclose whether an account exists.
      if (!userResult.rows.length) {
        return res.json({
          success: true,
          message: 'If an account exists for that email, a password reset link will be sent.'
        });
      }

      const user = userResult.rows[0];

      // Opaque random token. Only its SHA-256 hash is stored.
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto
        .createHash('sha256')
        .update(rawToken, 'utf8')
        .digest('hex');

      // Serialize reset-link issuance per account. Invalidating old links and
      // inserting the new one must commit as a single database transaction.
      const resetClient = await pool.connect();
      let resetTransactionStarted = false;
      try {
        await resetClient.query('BEGIN');
        resetTransactionStarted = true;

        const lockedUser = await resetClient.query(
          `SELECT id FROM users WHERE id = $1 AND is_active = true FOR UPDATE`,
          [user.id]
        );
        if (!lockedUser.rows.length) {
          await resetClient.query('ROLLBACK');
          resetTransactionStarted = false;
          return res.json({
            success: true,
            message: 'If an account exists for that email, a password reset link will be sent.'
          });
        }

        await resetClient.query(
          `UPDATE password_reset_tokens
           SET used_at = CURRENT_TIMESTAMP
           WHERE user_id = $1 AND used_at IS NULL`,
          [user.id]
        );

        await resetClient.query(
          `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
           VALUES ($1, $2, CURRENT_TIMESTAMP + INTERVAL '30 minutes')`,
          [user.id, tokenHash]
        );

        await resetClient.query('COMMIT');
        resetTransactionStarted = false;
      } catch (error) {
        if (resetTransactionStarted) {
          await resetClient.query('ROLLBACK').catch(() => {});
        }
        throw error;
      } finally {
        resetClient.release();
      }

      const separator = resetBaseUrl.includes('?') ? '&' : '?';
      const resetUrl =
        `${resetBaseUrl}${separator}token=${encodeURIComponent(rawToken)}`;

      const emailPayload = {
        from: emailFrom,
        to: [user.email],
        subject: 'Reset your FAGA password',
        html: `
          <div style="font-family:Arial,sans-serif;line-height:1.6;color:#172033">
            <h2>Reset your FAGA password</h2>
            <p>Hello ${String(user.name || 'Customer').replace(/[<>&"']/g, '')},</p>
            <p>We received a request to reset your FAGA account password.</p>
            <p>
              <a href="${resetUrl}"
                 style="display:inline-block;padding:12px 20px;background:#f47b20;color:#ffffff;text-decoration:none;border-radius:6px">
                Reset password
              </a>
            </p>
            <p>This link expires in 30 minutes and can only be used once.</p>
            <p>If you did not request this, you can ignore this email.</p>
            <p>FAGA Support</p>
          </div>
        `
      };

      let emailResponse;

      try {
        emailResponse = await fetch(
          'https://api.resend.com/emails',
          {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${resendApiKey}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(emailPayload),
            signal: AbortSignal.timeout(15000)
          }
        );
      } catch (deliveryError) {
        console.error(
          'Resend password recovery network delivery failed:',
          deliveryError.message
        );

        try {
          await pool.query(
            `
            UPDATE password_reset_tokens
            SET used_at = CURRENT_TIMESTAMP
            WHERE token_hash = $1
              AND used_at IS NULL
            `,
            [tokenHash]
          );
        } catch (cleanupError) {
          console.error(
            'Password recovery token cleanup failed after email delivery error:',
            cleanupError.message
          );
        }

        return res.json({
          success: true,
          message: 'If an account exists for that email, a password reset link will be sent.'
        });
      }

      if (!emailResponse.ok) {
        const providerMessage =
          await emailResponse.text().catch(() => '');

        // Do not log the reset URL or raw token.
        console.error(
          'Resend password recovery delivery failed:',
          emailResponse.status,
          providerMessage.slice(0, 500)
        );

        await pool.query(
          `
          UPDATE password_reset_tokens
          SET used_at = CURRENT_TIMESTAMP
          WHERE token_hash = $1
            AND used_at IS NULL
          `,
          [tokenHash]
        );

        // Keep the public response identical for known and unknown accounts.
        // Delivery failures are recorded server-side; never expose account existence.
        return res.json({
          success: true,
          message: 'If an account exists for that email, a password reset link will be sent.'
        });
      }

      return res.json({
        success: true,
        message: 'If an account exists for that email, a password reset link will be sent.'
      });

    } catch (error) {
      console.error(
        'Forgot password request failed:',
        error.message
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to process your password recovery request right now.'
      });
    }
  }
);


// Complete a password reset using the emailed token.
app.post(
  '/api/auth/reset-password',
  resetPasswordLimiter,
  async (req, res) => {
    const token =
      typeof req.body?.token === 'string'
        ? req.body.token.trim()
        : '';

    const newPassword =
      typeof req.body?.newPassword === 'string'
        ? req.body.newPassword
        : '';

    if (!/^[a-f0-9]{64}$/i.test(token)) {
      return res.status(422).json({
        success: false,
        message: 'The password reset link is invalid or has expired.'
      });
    }

    if (
      newPassword.length < 12 ||
      Buffer.byteLength(newPassword, 'utf8') > 72
    ) {
      return res.status(422).json({
        success: false,
        message: 'Your new password must be at least 12 characters and no more than 72 UTF-8 bytes.'
      });
    }

    const tokenHash = crypto
      .createHash('sha256')
      .update(token, 'utf8')
      .digest('hex');

    let client;
    let transactionStarted = false;

    try {
      client = await pool.connect();

      await client.query('BEGIN');
      transactionStarted = true;

      const tokenResult = await client.query(
        `
        SELECT
          id,
          user_id,
          expires_at,
          used_at
        FROM password_reset_tokens
        WHERE token_hash = $1
        `,
        [tokenHash]
      );

      if (!tokenResult.rows.length) {
        await client.query('ROLLBACK');
        transactionStarted = false;

        return res.status(400).json({
          success: false,
          message: 'The password reset link is invalid or has expired.'
        });
      }

      const resetRecord = tokenResult.rows[0];

      if (
        resetRecord.used_at ||
        new Date(resetRecord.expires_at).getTime() <= Date.now()
      ) {
        await client.query('ROLLBACK');
        transactionStarted = false;

        return res.status(400).json({
          success: false,
          message: 'The password reset link is invalid or has expired.'
        });
      }

      const userResult = await client.query(
        `
        SELECT id, password
        FROM users
        WHERE id = $1
          AND is_active = true
        FOR UPDATE
        `,
        [resetRecord.user_id]
      );

      if (!userResult.rows.length) {
        await client.query('ROLLBACK');
        transactionStarted = false;

        return res.status(400).json({
          success: false,
          message: 'The password reset link is invalid or has expired.'
        });
      }

      const user = userResult.rows[0];

      // Re-lock and revalidate the reset token only after acquiring the user
      // lock. This serializes concurrent reset links for the same account.
      const lockedTokenResult = await client.query(
        `SELECT id, expires_at, used_at
         FROM password_reset_tokens
         WHERE id = $1 AND user_id = $2
         FOR UPDATE`,
        [resetRecord.id, user.id]
      );
      const lockedToken = lockedTokenResult.rows[0];

      if (
        !lockedToken ||
        lockedToken.used_at ||
        new Date(lockedToken.expires_at).getTime() <= Date.now()
      ) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(400).json({
          success: false,
          message: 'The password reset link is invalid or has expired.'
        });
      }

      const samePassword = await bcrypt.compare(
        newPassword,
        user.password
      );

      if (samePassword) {
        await client.query('ROLLBACK');
        transactionStarted = false;

        return res.status(422).json({
          success: false,
          message: 'Your new password must be different from your current password.'
        });
      }

      const hashedPassword = await bcrypt.hash(
        newPassword,
        12
      );

      const updateResult = await client.query(
        `
        UPDATE users
        SET
          password = $1,
          must_change_password = false,
          token_version = COALESCE(token_version, 0) + 1,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
          AND is_active = true
        `,
        [hashedPassword, user.id]
      );

      if (updateResult.rowCount !== 1) {
        throw new Error('Password reset update did not affect exactly one user.');
      }

      // Consume all outstanding reset links for this account.
      await client.query(
        `
        UPDATE password_reset_tokens
        SET used_at = CURRENT_TIMESTAMP
        WHERE user_id = $1
          AND used_at IS NULL
        `,
        [user.id]
      );

      await client.query('COMMIT');
      transactionStarted = false;

      return res.json({
        success: true,
        message: 'Your password has been reset successfully. Please log in with your new password.'
      });

    } catch (error) {
      if (client && transactionStarted) {
        await client.query('ROLLBACK').catch(() => {});
      }

      console.error(
        'Password reset failed:',
        error.message
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to reset your password right now. Please try again.'
      });

    } finally {
      if (client) {
        client.release();
      }
    }
  }
);
// ==========================================
// AUTHENTICATED API AREA
// ==========================================

app.use(
  '/api',
  authenticateToken
);

// ==========================================
app.post('/api/auth/change-password', async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};

  if (
    typeof currentPassword !== 'string' ||
    !currentPassword ||
    typeof newPassword !== 'string' ||
    !newPassword
  ) {
    return res.status(422).json({
      success: false,
      message: 'Current password and new password are required.'
    });
  }

  if (
    newPassword.length < 12 ||
    Buffer.byteLength(newPassword, 'utf8') > 72
  ) {
    return res.status(422).json({
      success: false,
      message: 'New password must be at least 12 characters and no more than 72 UTF-8 bytes.'
    });
  }

  let client;
  let transactionStarted = false;

  try {
    client = await pool.connect();

    await client.query('BEGIN');
    transactionStarted = true;

    const result = await client.query(
      `
      SELECT password, must_change_password
      FROM users
      WHERE id = $1
        AND is_active = true
      FOR UPDATE
      `,
      [req.user.id]
    );

    if (!result.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;

      return res.status(401).json({
        success: false,
        message: 'User account is unavailable. Please log in again.'
      });
    }

    const user = result.rows[0];


    const currentPasswordMatches = await bcrypt.compare(
      currentPassword,
      user.password
    );

    if (!currentPasswordMatches) {
      await client.query('ROLLBACK');
      transactionStarted = false;

      return res.status(401).json({
        success: false,
        message: 'Current password is incorrect.'
      });
    }

    const newPasswordMatches = await bcrypt.compare(
      newPassword,
      user.password
    );

    if (newPasswordMatches) {
      await client.query('ROLLBACK');
      transactionStarted = false;

      return res.status(422).json({
        success: false,
        message: 'Your new password must be different from your temporary password.'
      });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);

    const updateResult = await client.query(
      `
      UPDATE users
      SET
        password = $1,
        must_change_password = false,
        token_version = COALESCE(token_version, 0) + 1,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $2
        AND is_active = true
      `,
      [hashedPassword, req.user.id]
    );

    if (updateResult.rowCount !== 1) {
      throw new Error('Password update could not be completed safely.');
    }

    await client.query('COMMIT');
    transactionStarted = false;

    return res.json({
      success: true,
      message: 'Password changed successfully. Please log in again with your new password.'
    });

  } catch (error) {
    if (client && transactionStarted) {
      await client.query('ROLLBACK').catch(() => {});
    }

    console.error(
      'Password change error:',
      error.message
    );

    return res.status(500).json({
      success: false,
      message: 'Unable to change password right now. Please try again.'
    });

  } finally {
    if (client) {
      client.release();
    }
  }
});

// CURRENT USER
// ==========================================

app.get('/api/me', async (req, res) => {

  try {

    const result =
      await pool.query(
        `
        SELECT
          id,
          name,
          email,
          phone,
          role,
          is_active,
          created_at,
          updated_at,
          COALESCE(rider_available, FALSE) AS "riderAvailable"
        FROM users
        WHERE id = $1
        LIMIT 1
        `,
        [req.user.id]
      );




    if (!result.rows.length) {
      return res.status(404).json({
        message:
          'User account not found.'
      });
    }

    return res.json({
      success: true,
      user: result.rows[0]
    });

  } catch (error) {

    console.error(
      'Current user error:',
      error
    );

    return res.status(500).json({
      message:
        'Unable to load your account.'
    });
  }
});
// ==========================================

// UPDATE CURRENT CUSTOMER PROFILE
app.put('/api/me', async (req, res) => {
  const body = req.body || {};
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const phone = typeof body.phone === 'string' ? body.phone.trim() : '';

  if (Object.prototype.hasOwnProperty.call(body, 'email')) {
    return res.status(409).json({
      success: false,
      code: 'EMAIL_VERIFICATION_REQUIRED',
      message: 'Email changes require a separate verification process.'
    });
  }

  if (!name || name.length > 255 || phone.length > 50) {
    return res.status(422).json({
      success: false,
      message: 'Enter a valid name and phone number.'
    });
  }

  try {
    const result = await pool.query(
      `
      UPDATE users
      SET
        name = $1,
        phone = $2,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $3
        AND is_active = true
      RETURNING id, name, email, phone, role, is_active, created_at, updated_at
      `,
      [name, phone || null, req.user.id]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        success: false,
        message: 'User account not found.'
      });
    }

    return res.json({
      success: true,
      message: 'Profile updated successfully.',
      user: result.rows[0]
    });
  } catch (error) {
    console.error('Profile update error:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to update your profile right now.'
    });
  }
});

// ==========================================
// FAGA CUSTOMER SAVED ADDRESS API
// ==========================================

// GET CUSTOMER ADDRESSES
app.get('/api/addresses', async (req, res) => {
  try {
    const result = await pool.query(
      `
      SELECT
        id,
        address_line AS "addressLine",
        city,
        is_default AS "isDefault"
      FROM addresses
      WHERE user_id = $1
      ORDER BY is_default DESC, created_at DESC, id DESC
      `,
      [req.user.id]
    );

    return res.json({
      success: true,
      addresses: result.rows
    });
  } catch (error) {
    console.error('Saved address listing error:', error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to load your saved addresses.'
    });
  }
});


// CREATE CUSTOMER ADDRESS
app.post('/api/addresses', async (req, res) => {
  const body = req.body || {};

  const addressLine =
    typeof body.addressLine === 'string'
      ? body.addressLine.trim()
      : '';

  const city =
    typeof body.city === 'string'
      ? body.city.trim()
      : '';

  const requestedDefault = body.isDefault === true;

  if (
    !addressLine ||
    addressLine.length > 255 ||
    !city ||
    city.length > 100
  ) {
    return res.status(422).json({
      success: false,
      message: 'Enter a valid address and city.'
    });
  }

  let client;
  let transactionStarted = false;

  try {
    client = await pool.connect();

    await client.query('BEGIN');
    transactionStarted = true;

    const userResult = await client.query(
      `
      SELECT id
      FROM users
      WHERE id = $1
        AND is_active = true
      FOR UPDATE
      `,
      [req.user.id]
    );

    if (!userResult.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;

      return res.status(401).json({
        success: false,
        message: 'Your account is unavailable.'
      });
    }

    const countResult = await client.query(
      `
      SELECT COUNT(*)::INTEGER AS total
      FROM addresses
      WHERE user_id = $1
      `,
      [req.user.id]
    );

    const makeDefault =
      requestedDefault ||
      Number(countResult.rows[0].total) === 0;

    if (makeDefault) {
      await client.query(
        `
        UPDATE addresses
        SET is_default = false
        WHERE user_id = $1
        `,
        [req.user.id]
      );
    }

    const result = await client.query(
      `
      INSERT INTO addresses (
        user_id,
        address_line,
        city,
        is_default
      )
      VALUES ($1, $2, $3, $4)
      RETURNING
        id,
        address_line AS "addressLine",
        city,
        is_default AS "isDefault"
      `,
      [
        req.user.id,
        addressLine,
        city,
        makeDefault
      ]
    );

    await client.query('COMMIT');
    transactionStarted = false;

    return res.status(201).json({
      success: true,
      message: 'Address saved successfully.',
      address: result.rows[0]
    });

  } catch (error) {
    if (client && transactionStarted) {
      await client.query('ROLLBACK').catch(() => {});
    }

    console.error('Saved address creation error:', error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to save your address.'
    });

  } finally {
    if (client) {
      client.release();
    }
  }
});


// UPDATE CUSTOMER ADDRESS
app.put('/api/addresses/:id', async (req, res) => {
  const addressId = Number(req.params.id);
  const body = req.body || {};

  const addressLine =
    typeof body.addressLine === 'string'
      ? body.addressLine.trim()
      : '';

  const city =
    typeof body.city === 'string'
      ? body.city.trim()
      : '';

  if (
    !Number.isSafeInteger(addressId) ||
    addressId <= 0 ||
    !addressLine ||
    addressLine.length > 255 ||
    !city ||
    city.length > 100
  ) {
    return res.status(422).json({
      success: false,
      message: 'Enter a valid address, city and address ID.'
    });
  }

  let client;
  let transactionStarted = false;

  try {
    client = await pool.connect();

    await client.query('BEGIN');
    transactionStarted = true;

    const userResult = await client.query(
      `
      SELECT id
      FROM users
      WHERE id = $1
        AND is_active = true
      FOR UPDATE
      `,
      [req.user.id]
    );

    if (!userResult.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;

      return res.status(401).json({
        success: false,
        message: 'Your account is unavailable.'
      });
    }

    const existing = await client.query(
      `
      SELECT id, is_default
      FROM addresses
      WHERE id = $1
        AND user_id = $2
      FOR UPDATE
      `,
      [addressId, req.user.id]
    );

    if (!existing.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;

      return res.status(404).json({
        success: false,
        message: 'Saved address not found.'
      });
    }

    const makeDefault =
      body.isDefault === true ||
      existing.rows[0].is_default === true;

    if (body.isDefault === true) {
      await client.query(
        `
        UPDATE addresses
        SET is_default = false
        WHERE user_id = $1
          AND id <> $2
        `,
        [req.user.id, addressId]
      );
    }

    const result = await client.query(
      `
      UPDATE addresses
      SET
        address_line = $1,
        city = $2,
        is_default = $3
      WHERE id = $4
        AND user_id = $5
      RETURNING
        id,
        address_line AS "addressLine",
        city,
        is_default AS "isDefault"
      `,
      [
        addressLine,
        city,
        makeDefault,
        addressId,
        req.user.id
      ]
    );

    await client.query('COMMIT');
    transactionStarted = false;

    return res.json({
      success: true,
      message: 'Address updated successfully.',
      address: result.rows[0]
    });

  } catch (error) {
    if (client && transactionStarted) {
      await client.query('ROLLBACK').catch(() => {});
    }

    console.error('Saved address update error:', error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to update your address.'
    });

  } finally {
    if (client) {
      client.release();
    }
  }
});


// SET DEFAULT CUSTOMER ADDRESS
app.patch('/api/addresses/:id/default', async (req, res) => {
  const addressId = Number(req.params.id);

  if (
    !Number.isSafeInteger(addressId) ||
    addressId <= 0
  ) {
    return res.status(422).json({
      success: false,
      message: 'Invalid address ID.'
    });
  }

  let client;
  let transactionStarted = false;

  try {
    client = await pool.connect();

    await client.query('BEGIN');
    transactionStarted = true;

    const userResult = await client.query(
      `
      SELECT id
      FROM users
      WHERE id = $1
        AND is_active = true
      FOR UPDATE
      `,
      [req.user.id]
    );

    if (!userResult.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;

      return res.status(401).json({
        success: false,
        message: 'Your account is unavailable.'
      });
    }

    const addressResult = await client.query(
      `
      SELECT id
      FROM addresses
      WHERE id = $1
        AND user_id = $2
      FOR UPDATE
      `,
      [addressId, req.user.id]
    );

    if (!addressResult.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;

      return res.status(404).json({
        success: false,
        message: 'Saved address not found.'
      });
    }

    await client.query(
      `
      UPDATE addresses
      SET is_default = false
      WHERE user_id = $1
      `,
      [req.user.id]
    );

    const result = await client.query(
      `
      UPDATE addresses
      SET is_default = true
      WHERE id = $1
        AND user_id = $2
      RETURNING
        id,
        address_line AS "addressLine",
        city,
        is_default AS "isDefault"
      `,
      [addressId, req.user.id]
    );

    await client.query('COMMIT');
    transactionStarted = false;

    return res.json({
      success: true,
      message: 'Default address updated.',
      address: result.rows[0]
    });

  } catch (error) {
    if (client && transactionStarted) {
      await client.query('ROLLBACK').catch(() => {});
    }

    console.error('Default address update error:', error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to set your default address.'
    });

  } finally {
    if (client) {
      client.release();
    }
  }
});


// DELETE CUSTOMER ADDRESS
app.delete('/api/addresses/:id', async (req, res) => {
  const addressId = Number(req.params.id);

  if (
    !Number.isSafeInteger(addressId) ||
    addressId <= 0
  ) {
    return res.status(422).json({
      success: false,
      message: 'Invalid address ID.'
    });
  }

  let client;
  let transactionStarted = false;

  try {
    client = await pool.connect();

    await client.query('BEGIN');
    transactionStarted = true;

    const userResult = await client.query(
      `
      SELECT id
      FROM users
      WHERE id = $1
        AND is_active = true
      FOR UPDATE
      `,
      [req.user.id]
    );

    if (!userResult.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;

      return res.status(401).json({
        success: false,
        message: 'Your account is unavailable.'
      });
    }

    const existing = await client.query(
      `
      SELECT id, is_default
      FROM addresses
      WHERE id = $1
        AND user_id = $2
      FOR UPDATE
      `,
      [addressId, req.user.id]
    );

    if (!existing.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;

      return res.status(404).json({
        success: false,
        message: 'Saved address not found.'
      });
    }

    const wasDefault =
      existing.rows[0].is_default === true;

    await client.query(
      `
      DELETE FROM addresses
      WHERE id = $1
        AND user_id = $2
      `,
      [addressId, req.user.id]
    );

    let promotedAddress = null;

    if (wasDefault) {
      const nextAddress = await client.query(
        `
        SELECT id
        FROM addresses
        WHERE user_id = $1
        ORDER BY created_at ASC, id ASC
        LIMIT 1
        FOR UPDATE
        `,
        [req.user.id]
      );

      if (nextAddress.rows.length) {
        const promoted = await client.query(
          `
          UPDATE addresses
          SET is_default = true
          WHERE id = $1
            AND user_id = $2
          RETURNING
            id,
            address_line AS "addressLine",
            city,
            is_default AS "isDefault"
          `,
          [
            nextAddress.rows[0].id,
            req.user.id
          ]
        );

        promotedAddress = promoted.rows[0];
      }
    }

    await client.query('COMMIT');
    transactionStarted = false;

    return res.json({
      success: true,
      message: 'Address deleted successfully.',
      promotedAddress
    });

  } catch (error) {
    if (client && transactionStarted) {
      await client.query('ROLLBACK').catch(() => {});
    }

    console.error('Saved address deletion error:', error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to delete your address.'
    });

  } finally {
    if (client) {
      client.release();
    }
  }
});

// FAGA SERVICE / ROUTING CONFIGURATION
// ==========================================

const FAGA_ROUTING_URL =
  process.env.FAGA_ROUTING_URL ||
  'https://router.project-osrm.org';

const FAGA_GEOCODING_URL =
  process.env.FAGA_GEOCODING_URL ||
  'https://nominatim.openstreetmap.org/search';

const FAGA_SERVICE_COUNTRY =
  process.env.FAGA_SERVICE_COUNTRY ||
  'Nigeria';

const FAGA_SERVICE_STATE =
  process.env.FAGA_SERVICE_STATE ||
  'Lagos';

const FAGA_GEOCODING_COUNTRY_CODES =
  process.env.FAGA_GEOCODING_COUNTRY_CODES ||
  'ng';

const FAGA_GEOCODING_USER_AGENT =
  process.env.FAGA_GEOCODING_USER_AGENT ||
  'FAGA Logistics Platform';

// ==========================================
// ADDRESS HELPERS
// ==========================================

function normalizeAddressForFaga(
  address
) {
  return String(
    address || ''
  )
    .trim()
    .replace(/\s+/g, ' ');
}

function isNigeriaAddress(
  address
) {
  return /nigeria/i.test(
    String(address || '')
  );
}

function isLagosAddress(
  address
) {
  return /lagos/i.test(
    String(address || '')
  );
}

// ==========================================
// FAGA LAGOS ADDRESS BUILDER
// ==========================================
//
// FAGA currently operates in Lagos State.
//
// Examples:
//
// Yaba
//      -> Yaba, Lagos, Nigeria
//
// Awoyaya
//      -> Awoyaya, Lagos, Nigeria
//
// Ikeja
//      -> Ikeja, Lagos, Nigeria
//
// Ajah, Lagos
//      -> Ajah, Lagos, Nigeria
//
// Lekki, Nigeria
//      -> Lekki, Nigeria
//
// Full addresses containing Lagos/Nigeria
// are preserved.
//

function buildFagaGeocodingQuery(
  address
) {

  const cleanAddress =
    normalizeAddressForFaga(
      address
    );

  if (!cleanAddress) {
    return '';
  }

  if (
    isNigeriaAddress(
      cleanAddress
    )
  ) {
    return cleanAddress;
  }

  if (
    isLagosAddress(
      cleanAddress
    )
  ) {
    return `${cleanAddress}, Nigeria`;
  }

  return `${cleanAddress}, Lagos, Nigeria`;
}

// ==========================================
// LAGOS LOCATION VALIDATOR
// ==========================================

function resultBelongsToLagos(
  result
) {

  if (!result) {
    return false;
  }

  const address =
    result.address || {};

  const combined = [
    result.display_name,
    address.state,
    address.state_district,
    address.county,
    address.city,
    address.town,
    address.municipality,
    address.village,
    address.suburb
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  return (
    combined.includes('lagos') ||
    combined.includes('lagos state')
  );
}

// ==========================================
// FAGA GEOCODING SCORE
// ==========================================
//
// Nominatim can return several possible matches.
// Lagos results must receive priority because
// FAGA currently operates in Lagos State.
//

function scoreFagaGeocodingResult(
  result,
  requestedAddress
) {

  const address =
    result?.address || {};

  const displayName =
    String(
      result?.display_name || ''
    ).toLowerCase();

  const requested =
    String(
      requestedAddress || ''
    ).toLowerCase();

  let score = 0;

  // Strong preference for Lagos.
  if (
    resultBelongsToLagos(
      result
    )
  ) {
    score += 100;
  }

  // Strong preference for Nigeria.
  if (
    displayName.includes(
      'nigeria'
    )
  ) {
    score += 30;
  }

  // Exact-ish textual match.
  if (
    requested &&
    displayName.includes(
      requested
    )
  ) {
    score += 20;
  }

  // Prefer city/town/locality results.
  if (
    address.city ||
    address.town ||
    address.municipality
  ) {
    score += 10;
  }

  // Prefer results with a real road.
  if (
    address.road
  ) {
    score += 5;
  }

  return score;
}

// ==========================================
// FAGA ADDRESS GEOCODING
// ==========================================

async function geocodeFagaAddress(
  address
) {

  const cleanAddress =
    normalizeAddressForFaga(
      address
    );

  if (!cleanAddress) {
    throw new Error(
      'Address is required for geocoding.'
    );
  }

  /*
   * FAGA CURRENT SERVICE AREA
   *
   * FAGA currently operates in
   * Lagos State.
   */

  const serviceCountry =
    FAGA_SERVICE_COUNTRY;

  const serviceState =
    FAGA_SERVICE_STATE;

  /*
   * Convert simple Nigerian addresses
   * into Lagos-specific search queries.
   */

  const geocodingQuery =
    buildFagaGeocodingQuery(
      cleanAddress
    );

  console.log(
    'FAGA geocoding query:',
    geocodingQuery
  );

  try {

    const response =
      await axios.get(
        FAGA_GEOCODING_URL,
        {
          params: {
            q:
              geocodingQuery,

            format:
              'json',

            limit:
              10,

            addressdetails:
              1,

            countrycodes:
              FAGA_GEOCODING_COUNTRY_CODES
          },

          headers: {
            'User-Agent':
              FAGA_GEOCODING_USER_AGENT,

            Accept:
              'application/json'
          },

          timeout:
            10000
        }
      );

    const results =
      Array.isArray(
        response.data
      )
        ? response.data
        : [];

    if (
      !results.length
    ) {
      throw new Error(
        `Unable to locate "${cleanAddress}". Please enter a more specific Lagos address.`
      );
    }

    /*
     * Score all returned results.
     */

    const scoredResults =
      results
        .map(
          result => ({
            result,

            score:
              scoreFagaGeocodingResult(
                result,
                cleanAddress
              )
          })
        )
        .sort(
          (a, b) =>
            b.score - a.score
        );

    /*
     * Select the highest-quality result
     * that belongs to Lagos.
     */

    const selected =
      scoredResults.find(
        item =>
          resultBelongsToLagos(
            item.result
          )
      ) ||
      scoredResults[0];

    if (
      !selected ||
      !selected.result
    ) {
      throw new Error(
        `Unable to locate "${cleanAddress}".`
      );
    }

    const result =
      selected.result;

    /*
     * Final Lagos validation.
     */

    if (
      !resultBelongsToLagos(
        result
      )
    ) {

      throw new Error(
        `FAGA currently operates in ${serviceState} State, ${serviceCountry}. Please enter a Lagos address.`
      );
    }

    const latitude =
      Number(
        result.lat
      );

    const longitude =
      Number(
        result.lon
      );

    if (
      !Number.isFinite(
        latitude
      ) ||
      !Number.isFinite(
        longitude
      )
    ) {
      throw new Error(
        'The geocoding service returned invalid coordinates.'
      );
    }

    const displayName =
      result.display_name ||
      cleanAddress;

    console.log(
      'FAGA geocoding selected:',
      displayName
    );

    console.log(
      'FAGA coordinates:',
      latitude,
      longitude
    );

    return {
      latitude,
      longitude,
      displayName
    };

  } catch (error) {

    /*
     * Preserve our intentional service-area
     * errors instead of replacing them with
     * a generic Axios error.
     */

    if (
      error.message &&
      (
        error.message.includes(
          'FAGA currently operates'
        ) ||
        error.message.includes(
          'Unable to locate'
        )
      )
    ) {
      throw error;
    }

    console.error(
      'FAGA geocoding error:',
      error.response?.data ||
      error.message ||
      error
    );

    throw new Error(
      `Unable to locate "${cleanAddress}" right now. Please check the address and try again.`
    );
  }
}

// ==========================================
// FAGA PUBLIC GEOCODING API
// ==========================================
//
// IMPORTANT:
//
// This MUST be outside
// geocodeFagaAddress().
//
// Previously this route was accidentally
// nested inside the function, which caused:
//
// GET /api/geocode -> 404
//
// The route is intentionally registered
// here at application level.
//

app.get(
  '/api/geocode',
  async (req, res) => {

    const address =
      normalizeAddressForFaga(
        req.query.address
      );

    if (!address) {
      return res.status(422).json({
        success: false,
        message:
          'Address is required.'
      });
    }

    try {

      console.log(
        'FAGA /api/geocode request:',
        address
      );

      const location =
        await geocodeFagaAddress(
          address
        );

      console.log(
        'FAGA /api/geocode result:',
        location
      );

      return res.json({
        success: true,

        location: {
          latitude:
            Number(
              location.latitude
            ),

          longitude:
            Number(
              location.longitude
            ),

          displayName:
            location.displayName ||
            address
        }
      });

    } catch (error) {

      console.error(
        'FAGA /api/geocode error:',
        error
      );

      return res.status(422).json({
        success: false,

        message:
          error.message ||
          'Unable to locate this address.'
      });
    }
  }
);

// ==========================================
// FAGA COORDINATE RESOLUTION
// ==========================================
//
// If valid coordinates are supplied by
// the frontend, use them.
//
// Otherwise geocode the address on the
// backend.
//

async function resolveFagaCoordinates({
  address,
  latitude,
  longitude
}) {


  const hasLatitude =
    latitude !== null &&
    latitude !== undefined &&
    String(latitude).trim() !== '';

  const hasLongitude =
    longitude !== null &&
    longitude !== undefined &&
    String(longitude).trim() !== '';

  const numericLatitude = Number(latitude);
  const numericLongitude = Number(longitude);

  const validCoordinates =
    hasLatitude &&
    hasLongitude &&
    Number.isFinite(numericLatitude) &&
    Number.isFinite(numericLongitude) &&
    numericLatitude >= -90 &&
    numericLatitude <= 90 &&
    numericLongitude >= -180 &&
    numericLongitude <= 180;

  if (validCoordinates) {
    return {
      latitude: numericLatitude,
      longitude: numericLongitude,
      displayName: address
    };
  }

  return geocodeFagaAddress(address);

}

// ==========================================
// FAGA ROAD ROUTING
// ==========================================
//
// Uses the real road network.
//
// Input:
// latitude/longitude
//
// Output:
// distanceKm
// durationMinutes
// geometry
//

async function getFagaRoadRoute(
  pickupLatitude,
  pickupLongitude,
  destinationLatitude,
  destinationLongitude
) {

  const startLatitude =
    Number(
      pickupLatitude
    );

  const startLongitude =
    Number(
      pickupLongitude
    );

  const endLatitude =
    Number(
      destinationLatitude
    );

  const endLongitude =
    Number(
      destinationLongitude
    );

  if (
    !Number.isFinite(
      startLatitude
    ) ||
    !Number.isFinite(
      startLongitude
    ) ||
    !Number.isFinite(
      endLatitude
    ) ||
    !Number.isFinite(
      endLongitude
    )
  ) {

    throw new Error(
      'Invalid coordinates supplied for route calculation.'
    );
  }

  const coordinates =
    `${startLongitude},${startLatitude};` +
    `${endLongitude},${endLatitude}`;

  const url =
    `${FAGA_ROUTING_URL}/route/v1/driving/${coordinates}`;

  try {

    const response =
      await axios.get(
        url,
        {
          params: {
            overview:
              'full',

            geometries:
              'geojson',

            alternatives:
              false,

            steps:
              false
          },

          timeout:
            15000,

          headers: {
            Accept:
              'application/json',

            'User-Agent':
              'FAGA-Ride-Engine/1.0'
          }
        }
      );

    const data =
      response.data;

    if (
      !data ||
      data.code !== 'Ok' ||
      !Array.isArray(
        data.routes
      ) ||
      !data.routes.length
    ) {

      throw new Error(
        data?.message ||
        'No driving route was found.'
      );
    }

    const route =
      data.routes[0];

    const rawDistance =
      Number(
        route.distance
      );

    const rawDuration =
      Number(
        route.duration
      );

    if (
      !Number.isFinite(
        rawDistance
      ) ||
      !Number.isFinite(
        rawDuration
      )
    ) {

      throw new Error(
        'Invalid route information returned.'
      );
    }

    const distanceKm =
      Number(
        (
          rawDistance / 1000
        ).toFixed(2)
      );

    const durationMinutes =
      Math.max(
        1,
        Math.ceil(
          rawDuration / 60
        )
      );

    return {
      distanceKm,

      durationMinutes,

      geometry:
        route.geometry?.coordinates ||
        []
    };

  } catch (error) {

    console.error(
      'FAGA routing error:',
      error.response?.data ||
      error.message ||
      error
    );

    throw new Error(
      'Unable to calculate the road route right now. Please try again.'
    );
  }
}

// ==========================================
// FAGA RIDE ROUTE BUILDER
// ==========================================

async function buildFagaRoute({
  pickupAddress,
  destinationAddress,

  pickupLatitude,
  pickupLongitude,

  destinationLatitude,
  destinationLongitude
}) {

  const pickup =
    await resolveFagaCoordinates({
      address:
        pickupAddress,

      latitude:
        pickupLatitude,

      longitude:
        pickupLongitude
    });

  const destination =
    await resolveFagaCoordinates({
      address:
        destinationAddress,

      latitude:
        destinationLatitude,

      longitude:
        destinationLongitude
    });

  const route =
    await getFagaRoadRoute(
      pickup.latitude,
      pickup.longitude,

      destination.latitude,
      destination.longitude
    );

  const estimatedArrivalAt =
    new Date(
      Date.now() +
      route.durationMinutes *
      60 *
      1000
    );

  return {
    pickup,

    destination,

    distanceKm:
      route.distanceKm,

    durationMinutes:
      route.durationMinutes,

    estimatedArrivalAt,

    routeGeometry:
      route.geometry
  };
}
// ==========================================
// REAL RIDE ESTIMATE
// ==========================================
//
// POST /api/rides/estimate
//
// Calculates:
// - real road distance
// - real route duration
// - estimated arrival time
// - estimated fare
//
// No ride is created here.
// ==========================================

app.post(
  '/api/rides/estimate',
  async (req, res) => {

    const {
      pickupAddress,
      destinationAddress,

      pickupLatitude = null,
      pickupLongitude = null,

      destinationLatitude = null,
      destinationLongitude = null,

      rideType = 'economy',
      passengers = 1
    } = req.body;

    // ------------------------------------------
    // REQUIRED ADDRESSES
    // ------------------------------------------

    if (
      !pickupAddress ||
      !destinationAddress
    ) {

      return res.status(422).json({
        success: false,

        message:
          'Pickup and destination are required.'
      });
    }

    // ------------------------------------------
    // FAGA RIDE TYPES
    // ------------------------------------------

    const allowedRideTypes = {
      economy: 1800,
      comfort: 2500,
      xl: 3500
    };

    const normalizedRideType =
      String(
        rideType
      )
        .trim()
        .toLowerCase();

    const passengerCount =
      Number(
        passengers
      );

    // ------------------------------------------
    // VALIDATE RIDE TYPE
    // ------------------------------------------

    if (
      !Object.prototype.hasOwnProperty.call(
        allowedRideTypes,
        normalizedRideType
      )
    ) {

      return res.status(422).json({
        success: false,

        message:
          'Invalid ride type.'
      });
    }

    // ------------------------------------------
    // VALIDATE PASSENGERS
    // ------------------------------------------

    if (
      !Number.isInteger(
        passengerCount
      ) ||
      passengerCount < 1 ||
      passengerCount > 6
    ) {

      return res.status(422).json({
        success: false,

        message:
          'Passengers must be between 1 and 6.'
      });
    }

    try {

      // ----------------------------------------
      // BUILD REAL ROAD ROUTE
      // ----------------------------------------

      const route =
        await buildFagaRoute({
          pickupAddress,
          destinationAddress,

          pickupLatitude,
          pickupLongitude,

          destinationLatitude,
          destinationLongitude
        });

      // ----------------------------------------
      // FARE CALCULATION
      // ----------------------------------------
      //
      // Base fare:
      //
      // economy = Ã¢â€šÂ¦1,800
      // comfort = Ã¢â€šÂ¦2,500
      // xl      = Ã¢â€šÂ¦3,500
      //
      // Additional passengers:
      // Ã¢â€šÂ¦150 each.
      //
      // Actual ride fare is calculated again
      // during booking on the backend.
      //

            const baseFare =
        allowedRideTypes[normalizedRideType];

      const passengerSurcharge =
        Math.max(0, passengerCount - 1) * 150;

      const distanceCharge =
        Number(route.distanceKm) * 250;

      const rawFare =
        baseFare +
        distanceCharge +
        passengerSurcharge;

      const fare =
        Math.max(0, Math.round(rawFare / 50) * 50);

      // ----------------------------------------
      // RETURN ESTIMATE
      // ----------------------------------------

      return res.json({
        success: true,

        estimate: {

          pickup:
            route.pickup,

          destination:
            route.destination,

          distanceKm:
            route.distanceKm,

          durationMinutes:
            route.durationMinutes,

          estimatedArrivalAt:
            route.estimatedArrivalAt,

          fare,

          rideType:
            normalizedRideType,

          passengers:
            passengerCount,

          routeGeometry:
            route.routeGeometry
        }
      });

    } catch (error) {

      console.error(
        'FAGA ride estimate error:',
        error
      );

      return res.status(422).json({
        success: false,

        message:
          error.message ||
          'Unable to calculate ride estimate.'
      });
    }
  }
);

// ==========================================
// RIDE ROUTE CALCULATOR
// ==========================================
//
// IMPORTANT:
// There is intentionally only ONE
// calculateRideRoute() function in this
// version of index.js.
//
// The previous backend had two functions
// with the same name:
//
// 1. positional arguments
// 2. object arguments
//
// That created confusing function
// resolution and maintenance problems.
//
// This version uses the object format
// everywhere.
//

async function calculateRideRoute({
  pickupLatitude,
  pickupLongitude,
  destinationLatitude,
  destinationLongitude
}) {

  // ------------------------------------------
  // VALIDATE COORDINATES
  // ------------------------------------------

  if (
    pickupLatitude === null ||
    pickupLatitude === undefined ||
    pickupLongitude === null ||
    pickupLongitude === undefined ||
    destinationLatitude === null ||
    destinationLatitude === undefined ||
    destinationLongitude === null ||
    destinationLongitude === undefined
  ) {

    return null;
  }

  const startLatitude =
    Number(
      pickupLatitude
    );

  const startLongitude =
    Number(
      pickupLongitude
    );

  const endLatitude =
    Number(
      destinationLatitude
    );

  const endLongitude =
    Number(
      destinationLongitude
    );

  if (
    !Number.isFinite(
      startLatitude
    ) ||
    !Number.isFinite(
      startLongitude
    ) ||
    !Number.isFinite(
      endLatitude
    ) ||
    !Number.isFinite(
      endLongitude
    )
  ) {

    return null;
  }

  // ------------------------------------------
  // OSRM ROUTE
  // ------------------------------------------

  const coordinates =
    `${startLongitude},${startLatitude};` +
    `${endLongitude},${endLatitude}`;

  const url =
    `${FAGA_ROUTING_URL}/route/v1/driving/${coordinates}`;

  try {

    const response =
      await axios.get(
        url,
        {
          params: {
            overview:
              'false',

            alternatives:
              false,

            steps:
              false
          },

          timeout:
            15000,

          headers: {
            Accept:
              'application/json',

            'User-Agent':
              'FAGA-Ride-Engine/1.0'
          }
        }
      );

    if (
      !response.data ||
      response.data.code !== 'Ok' ||
      !Array.isArray(
        response.data.routes
      ) ||
      !response.data.routes.length
    ) {

      return null;
    }

    const route =
      response.data.routes[0];

    const distanceKm =
      Number(
        route.distance
      ) / 1000;

    const durationMinutes =
      Math.max(
        1,
        Math.ceil(
          Number(
            route.duration
          ) / 60
        )
      );

    if (
      !Number.isFinite(
        distanceKm
      ) ||
      !Number.isFinite(
        durationMinutes
      )
    ) {

      return null;
    }

    return {

      distanceKm:
        Number(
          distanceKm.toFixed(2)
        ),

      durationMinutes,

      driverEtaMinutes:
        null
    };

  } catch (error) {

    console.error(
      'FAGA calculateRideRoute error:',
      error.response?.data ||
      error.message ||
      error
    );

    return null;
  }
}

// ==========================================
// LIVE RIDE BOOKING
// ==========================================
//
// POST /api/rides
//
// Creates an actual ride request.
//
// Initial status:
//
// SEARCHING
//
// This means the customer has requested
// a ride and the platform can begin looking
// for an available driver.
//

app.post(
  '/api/rides',
  async (req, res) => {

    const {
      pickupAddress,
      destinationAddress,

      rideType = 'economy',
      passengers = 1,
      paymentMethod = 'CARD',

      pickupLatitude = null,
      pickupLongitude = null,

      destinationLatitude = null,
      destinationLongitude = null
    } = req.body;

    // ------------------------------------------
    // RIDE TYPES
    // ------------------------------------------

    const allowedRideTypes = {
      economy: 1800,
      comfort: 2500,
      xl: 3500
    };

    const normalizedRideType =
      String(
        rideType
      )
        .trim()
        .toLowerCase();

    const passengerCount =
      Number(
        passengers
      );

    const normalizedPaymentMethod = String(paymentMethod || 'CARD').trim().toUpperCase();
    const allowedPaymentMethods = ['CARD', 'BANK_TRANSFER', 'WALLET', 'CASH'];
    if (!allowedPaymentMethods.includes(normalizedPaymentMethod)) {
      return res.status(422).json({ success: false, message: 'Choose card, bank transfer, FAGA Wallet, or cash.' });
    }

    // ------------------------------------------
    // VALIDATE ADDRESSES
    // ------------------------------------------

    if (
      !pickupAddress ||
      !destinationAddress
    ) {

      return res.status(422).json({
        success: false,

        message:
          'Pickup and destination are required.'
      });
    }

    // ------------------------------------------
    // VALIDATE RIDE TYPE
    // ------------------------------------------

    if (
      !Object.prototype.hasOwnProperty.call(
        allowedRideTypes,
        normalizedRideType
      )
    ) {

      return res.status(422).json({
        success: false,

        message:
          'Invalid ride type.'
      });
    }

    // ------------------------------------------
    // VALIDATE PASSENGERS
    // ------------------------------------------

    if (
      !Number.isInteger(
        passengerCount
      ) ||
      passengerCount < 1 ||
      passengerCount > 6
    ) {

      return res.status(422).json({
        success: false,

        message:
          'Passengers must be between 1 and 6.'
      });
    }

    try {

      // ----------------------------------------
      // RESOLVE PICKUP
      // ----------------------------------------

      const pickup =
        await resolveFagaCoordinates({
          address:
            pickupAddress,

          latitude:
            pickupLatitude,

          longitude:
            pickupLongitude
        });

      // ----------------------------------------
      // RESOLVE DESTINATION
      // ----------------------------------------

      const destination =
        await resolveFagaCoordinates({
          address:
            destinationAddress,

          latitude:
            destinationLatitude,

          longitude:
            destinationLongitude
        });

      // ----------------------------------------
      // REAL ROAD ROUTE
      // ----------------------------------------

      const route =
        await calculateRideRoute({
          pickupLatitude:
            pickup.latitude,

          pickupLongitude:
            pickup.longitude,

          destinationLatitude:
            destination.latitude,

          destinationLongitude:
            destination.longitude
        });

      /*
       * The ride cannot safely be created
       * without a valid road route.
       */

      if (!route) {

        return res.status(422).json({
          success: false,

          message:
            'Unable to calculate the road route for this ride. Please check the pickup and destination addresses and try again.'
        });
      }

      // ----------------------------------------
      // FARE
      // ----------------------------------------

      const baseFare =
        allowedRideTypes[
          normalizedRideType
        ];

      const passengerSurcharge =
        Math.max(
          0,
          passengerCount - 1
        ) * 150;

      /*
       * Distance charge:
       *
       * Ã¢â€šÂ¦250 per kilometre.
       */

      const distanceCharge =
        Number(
          route.distanceKm
        ) * 250;

      /*
       * Calculate total.
       */

      const rawFare =
        baseFare +
        distanceCharge +
        passengerSurcharge;

      /*
       * Round to nearest Ã¢â€šÂ¦50.
       */

      const fare =
        Math.max(
          0,
          Math.round(
            rawFare / 50
          ) * 50
        );

      // ----------------------------------------
      // ETA
      // ----------------------------------------

      const estimatedArrivalAt =
        new Date(
          Date.now() +
          route.durationMinutes *
          60 *
          1000
        );

      // ----------------------------------------
      // CREATE RIDE
      // ----------------------------------------

      const trackingToken = crypto.randomBytes(24).toString('hex');

      const rideResult =
        await pool.query(
          `
          INSERT INTO rides (
            customer_id,

            pickup_address,
            pickup_latitude,
            pickup_longitude,

            destination_address,
            destination_latitude,
            destination_longitude,

            ride_type,
            passengers,

            fare,
            status,
            payment_method,
            payment_status,

            distance_km,
            duration_minutes,
            driver_eta_minutes,
            estimated_arrival_at,
            route_geometry,
            tracking_token,

            created_at,
            updated_at
          )
          VALUES (
            $1,

            $2,
            $3,
            $4,

            $5,
            $6,
            $7,

            $8,
            $9,

            $10,
            'SEARCHING',
            $11,
            'UNPAID',

            $12,
            $13,
            $14,
            $15,
            $16,
            $17,

            CURRENT_TIMESTAMP,
            CURRENT_TIMESTAMP
          )
          RETURNING *
          `,
          [
            req.user.id,

            pickupAddress,
            pickup.latitude,
            pickup.longitude,

            destinationAddress,
            destination.latitude,
            destination.longitude,

            normalizedRideType,
            passengerCount,

            fare,
            normalizedPaymentMethod,

            route.distanceKm,
            route.durationMinutes,
            route.driverEtaMinutes,
            estimatedArrivalAt,

            JSON.stringify(
              route
                ? route
                : {}
            ),
            trackingToken
          ]
        );

      const ride =
        rideResult.rows[0];

      // ----------------------------------------
      // RESPONSE
      // ----------------------------------------

      return res.status(201).json({
        success: true,

        message:
          'Ride request created successfully.',

        ride: {

          id:
            ride.id,

          customerId:
            ride.customer_id,

          pickupAddress:
            ride.pickup_address,

          pickupLatitude:
            Number(
              ride.pickup_latitude
            ),

          pickupLongitude:
            Number(
              ride.pickup_longitude
            ),

          destinationAddress:
            ride.destination_address,

          destinationLatitude:
            Number(
              ride.destination_latitude
            ),

          destinationLongitude:
            Number(
              ride.destination_longitude
            ),

          rideType:
            ride.ride_type,

          passengers:
            ride.passengers,

          fare:
            Number(
              ride.fare
            ),

          paymentMethod: ride.payment_method,
          paymentStatus: ride.payment_status,
          commissionAmount: ride.commission_amount == null ? null : Number(ride.commission_amount),
          driverNetAmount: ride.driver_net_amount == null ? null : Number(ride.driver_net_amount),
          customerCashConfirmed: Boolean(ride.customer_cash_confirmed),
          driverCashConfirmed: Boolean(ride.driver_cash_confirmed),

          status:
            ride.status,

          distanceKm:
            Number(
              ride.distance_km
            ),

          durationMinutes:
            ride.duration_minutes,

          driverEtaMinutes:
            ride.driver_eta_minutes,

          estimatedArrivalAt:
            ride.estimated_arrival_at,

          routeGeometry:
            ride.route_geometry,

          trackingToken:
            ride.tracking_token,

          createdAt:
            ride.created_at,

          updatedAt:
            ride.updated_at
        }
      });

    } catch (error) {

      console.error(
        'FAGA ride creation error:',
        error
      );

      return res.status(500).json({
        success: false,

        message:
          error.message ||
          'Unable to create the ride request right now.'
      });
    }
  }
);

// ==========================================
// GET CUSTOMER RIDES
// ==========================================
//
// Returns the authenticated customer's
// recent rides.
//

app.get(
  '/api/rides',
  async (req, res) => {

    try {

      const result =
        await pool.query(
          `
          SELECT
            id,

            customer_id,
            driver_id,

            pickup_address,
            pickup_latitude,
            pickup_longitude,

            destination_address,
            destination_latitude,
            destination_longitude,

            ride_type,
            passengers,

            fare,
            status,

            distance_km,
            duration_minutes,
            driver_eta_minutes,
            estimated_arrival_at,
            route_geometry,
            tracking_token,

            created_at,
            updated_at

          FROM rides

          WHERE customer_id = $1

          ORDER BY
            created_at DESC

          LIMIT 50
          `,
          [req.user.id]
        );

      return res.json({
        success: true,

        rides:
          result.rows
      });

    } catch (error) {

      console.error(
        'FAGA customer rides error:',
        error
      );

      return res.status(500).json({
        success: false,

        message:
          'Unable to load rides right now.'
      });
    }
  }
);

// ==========================================
// GET SINGLE RIDE
// ==========================================
//
// Customer can only access their own ride.
// Drivers can access rides assigned to them.
//

app.get(
  '/api/rides/:rideId',
  async (req, res) => {

    const rideId =
      Number(
        req.params.rideId
      );

    if (
      !Number.isInteger(
        rideId
      ) ||
      rideId <= 0
    ) {

      return res.status(422).json({
        success: false,

        message:
          'Invalid ride ID.'
      });
    }

    try {

      const result =
        await pool.query(
          `
          SELECT
            r.*,

            driver.name AS driver_name,
            driver.email AS driver_email

          FROM rides r

          LEFT JOIN users driver
            ON driver.id = r.driver_id

          WHERE
            r.id = $1
            AND (
              r.customer_id = $2
              OR r.driver_id = $2
              OR $3 IN (
                'admin',
                'super_admin'
              )
            )

          LIMIT 1
          `,
          [
            rideId,
            req.user.id,
            req.user.role
          ]
        );

      if (
        !result.rows.length
      ) {

        return res.status(404).json({
          success: false,

          message:
            'Ride not found.'
        });
      }

      return res.json({
        success: true,

        ride:
          result.rows[0]
      });

    } catch (error) {

      console.error(
        'FAGA single ride error:',
        error
      );

      return res.status(500).json({
        success: false,

        message:
          'Unable to load this ride.'
      });
    }
  }
);
// ==========================================
// UPDATE RIDE STATUS
// ==========================================
//
// Used by the driver/admin operational flow.
//
// Supported lifecycle:
//
// SEARCHING
// DRIVER_ASSIGNED
// DRIVER_ARRIVING
// DRIVER_ARRIVED
// IN_PROGRESS
// COMPLETED
// CANCELLED
//
// ==========================================

const allowedRideStatuses = [
  'SEARCHING',
  'DRIVER_ASSIGNED',
  'DRIVER_ARRIVING',
  'DRIVER_ARRIVED',
  'IN_PROGRESS',
  'COMPLETED',
  'CANCELLED'
];

app.patch(
  '/api/rides/:rideId/status',
  async (req, res) => {

    const rideId =
      Number(
        req.params.rideId
      );

    const requestedStatus =
      String(
        req.body.status || ''
      )
        .trim()
        .toUpperCase();

    if (
      !Number.isInteger(
        rideId
      ) ||
      rideId <= 0
    ) {

      return res.status(422).json({
        success: false,

        message:
          'Invalid ride ID.'
      });
    }

    if (
      !allowedRideStatuses.includes(
        requestedStatus
      )
    ) {

      return res.status(422).json({
        success: false,

        message:
          'Invalid ride status.'
      });
    }

    try {

      const rideResult =
        await pool.query(
          `
          SELECT
            id,
            customer_id,
            driver_id,
            status
          FROM rides
          WHERE id = $1
          LIMIT 1
          `,
          [rideId]
        );

      if (
        !rideResult.rows.length
      ) {

        return res.status(404).json({
          success: false,

          message:
            'Ride not found.'
        });
      }

      const ride =
        rideResult.rows[0];

      /*
       * Customers are only allowed to cancel
       * their own active ride.
       */

      if (
        req.user.role === 'customer' &&
        ride.customer_id === req.user.id
      ) {

        if (
          requestedStatus !== 'CANCELLED'
        ) {

          return res.status(403).json({
            success: false,

            message:
              'Customers can only cancel their ride from this endpoint.'
          });
        }

      } else if (
        req.user.role !== 'admin' &&
        req.user.role !== 'super_admin' &&
        ride.driver_id !== req.user.id
      ) {

        return res.status(403).json({
          success: false,

          message:
            'You are not authorized to update this ride.'
        });
      }

      /*
       * Prevent changing a completed ride
       * or cancelled ride back into an active
       * state.
       */

      if (
        ride.status === 'COMPLETED' ||
        ride.status === 'CANCELLED'
      ) {

        return res.status(409).json({
          success: false,

          message:
            `This ride is already ${ride.status.toLowerCase()}.`
        });
      }

      const updated =
        await pool.query(
          `
          UPDATE rides

          SET
            status = $1,
            updated_at = CURRENT_TIMESTAMP,

            cancelled_at =
              CASE
                WHEN $1 = 'CANCELLED'
                THEN CURRENT_TIMESTAMP
                ELSE cancelled_at
              END,

            completed_at =
              CASE
                WHEN $1::varchar = 'COMPLETED'::varchar
                THEN CURRENT_TIMESTAMP
                ELSE completed_at
              END

          WHERE id = $2

          RETURNING *
          `,
          [
            requestedStatus,
            rideId
          ]
        );

      return res.json({
        success: true,

        message:
          `Ride status updated to ${requestedStatus}.`,

        ride:
          updated.rows[0]
      });

    } catch (error) {

      console.error(
        'FAGA ride status update error:',
        error
      );

      /*
       * If completed_at/cancelled_at columns
       * do not exist in an older database,
       * return a clear database message.
       */

      return res.status(500).json({
        success: false,

        message:
          error.message ||
          'Unable to update ride status.'
      });
    }
  }
);

// ==========================================
// ASSIGN DRIVER TO RIDE
// ==========================================
//
// Admin/operations can assign a driver.
//
// This changes:
//
// SEARCHING
//      Ã¢â€ â€œ
// DRIVER_ASSIGNED
//
// ==========================================

app.patch(
  '/api/rides/:rideId/assign',
  async (req, res) => {

    const rideId =
      Number(
        req.params.rideId
      );

    const driverId =
      Number(
        req.body.driverId
      );

    if (
      !Number.isInteger(
        rideId
      ) ||
      rideId <= 0
    ) {

      return res.status(422).json({
        success: false,

        message:
          'Invalid ride ID.'
      });
    }

    if (
      !Number.isInteger(
        driverId
      ) ||
      driverId <= 0
    ) {

      return res.status(422).json({
        success: false,

        message:
          'Valid driver ID is required.'
      });
    }

    /*
     * Only operations/admin accounts should
     * assign drivers.
     */

    if (
      req.user.role !== 'admin' &&
      req.user.role !== 'super_admin'
    ) {

      return res.status(403).json({
        success: false,

        message:
          'Only authorized operations staff can assign drivers.'
      });
    }

    try {

      const driverResult =
        await pool.query(
          `
          SELECT
            id,
            name,
            email,
            role,
            is_active
          FROM users
          WHERE id = $1
          LIMIT 1
          `,
          [driverId]
        );

      if (
        !driverResult.rows.length
      ) {

        return res.status(404).json({
          success: false,

          message:
            'Driver account not found.'
        });
      }

      const driver =
        driverResult.rows[0];

      if (
        !driver.is_active
      ) {

        return res.status(409).json({
          success: false,

          message:
            'This driver account is inactive.'
        });
      }

      /*
       * The account must be a rider/driver.
       */

      if (
        driver.role !== 'rider' &&
        driver.role !== 'driver'
      ) {

        return res.status(422).json({
          success: false,

          message:
            'Selected user is not a driver.'
        });
      }

      const result =
        await pool.query(
          `
          UPDATE rides

          SET
            driver_id = $1,
            status = 'DRIVER_ASSIGNED',
            updated_at = CURRENT_TIMESTAMP

          WHERE id = $2

          RETURNING *
          `,
          [
            driverId,
            rideId
          ]
        );

      if (
        !result.rows.length
      ) {

        return res.status(404).json({
          success: false,

          message:
            'Ride not found.'
        });
      }

      return res.json({
        success: true,

        message:
          'Driver assigned successfully.',

        ride:
          result.rows[0],

        driver: {
          id:
            driver.id,

          name:
            driver.name,

          email:
            driver.email
        }
      });

    } catch (error) {

      console.error(
        'FAGA driver assignment error:',
        error
      );

      return res.status(500).json({
        success: false,

        message:
          'Unable to assign driver right now.'
      });
    }
  }
);

// ==========================================
// GET DRIVER'S ACTIVE RIDES
// ==========================================

app.get(
  '/api/driver/rides',
  async (req, res) => {

    if (
      req.user.role !== 'rider' &&
      req.user.role !== 'driver' &&
      req.user.role !== 'admin' &&
      req.user.role !== 'super_admin'
    ) {

      return res.status(403).json({
        success: false,

        message:
          'Driver access required.'
      });
    }

    try {

      const result =
        await pool.query(
          `
          SELECT
            r.*,

            customer.name AS customer_name,
            customer.email AS customer_email

          FROM rides r

          INNER JOIN users customer
            ON customer.id = r.customer_id

          WHERE
            r.driver_id = $1

          ORDER BY
            r.created_at DESC

          LIMIT 50
          `,
          [req.user.id]
        );

      return res.json({
        success: true,

        rides:
          result.rows
      });

    } catch (error) {

      console.error(
        'FAGA driver rides error:',
        error
      );

      return res.status(500).json({
        success: false,

        message:
          'Unable to load driver rides.'
      });
    }
  }
);

// GPS writes are handled by the stricter rider-only endpoint below.
// Do not register a second POST /api/rides/:rideId/location handler.

// ==========================================
// GET LATEST RIDE LOCATION
// ==========================================
//
// Used by the customer tracking page.
//

app.get(
  '/api/rides/:rideId/location',
  async (req, res) => {

    const rideId =
      Number(
        req.params.rideId
      );

    if (
      !Number.isInteger(
        rideId
      ) ||
      rideId <= 0
    ) {

      return res.status(422).json({
        success: false,

        message:
          'Invalid ride ID.'
      });
    }

    try {

      /*
       * First verify that the authenticated
       * user is allowed to see this ride.
       */

      const rideResult =
        await pool.query(
          `
          SELECT
            id,
            customer_id,
            driver_id,
            status
          FROM rides
          WHERE id = $1
          LIMIT 1
          `,
          [rideId]
        );

      if (
        !rideResult.rows.length
      ) {

        return res.status(404).json({
          success: false,

          message:
            'Ride not found.'
        });
      }

      const ride =
        rideResult.rows[0];

      const authorized =
        ride.customer_id === req.user.id ||
        ride.driver_id === req.user.id ||
        req.user.role === 'admin' ||
        req.user.role === 'super_admin';

      if (!authorized) {

        return res.status(403).json({
          success: false,

          message:
            'You are not authorized to view this ride.'
        });
      }

      /*
       * Get the most recent GPS point.
       */

      const result =
        await pool.query(
          `
          SELECT
            id,
            ride_id,
            latitude,
            longitude,
            created_at

          FROM ride_locations

          WHERE ride_id = $1

          ORDER BY
            created_at DESC

          LIMIT 1
          `,
          [rideId]
        );

      if (
        !result.rows.length
      ) {

        return res.json({
          success: true,

          location:
            null
        });
      }

      return res.json({
        success: true,

        location:
          result.rows[0]
      });

    } catch (error) {

      console.error(
        'FAGA latest ride location error:',
        error
      );

      return res.status(500).json({
        success: false,

        message:
          'Unable to load ride location.'
      });
    }
  }
);

// ==========================================
// GET RIDE LOCATION HISTORY
// ==========================================
//
// Used by tracking/operations pages when
// a complete GPS trail is required.
//

app.get(
  '/api/rides/:rideId/locations',
  async (req, res) => {

    const rideId =
      Number(
        req.params.rideId
      );

    if (
      !Number.isInteger(
        rideId
      ) ||
      rideId <= 0
    ) {

      return res.status(422).json({
        success: false,

        message:
          'Invalid ride ID.'
      });
    }

    try {

      const rideResult =
        await pool.query(
          `
          SELECT
            id,
            customer_id,
            driver_id,
            status
          FROM rides
          WHERE id = $1
          LIMIT 1
          `,
          [rideId]
        );

      if (
        !rideResult.rows.length
      ) {

        return res.status(404).json({
          success: false,

          message:
            'Ride not found.'
        });
      }

      const ride =
        rideResult.rows[0];

      const authorized =
        ride.customer_id === req.user.id ||
        ride.driver_id === req.user.id ||
        req.user.role === 'admin' ||
        req.user.role === 'super_admin';

      if (!authorized) {

        return res.status(403).json({
          success: false,

          message:
            'You are not authorized to view this ride.'
        });
      }

      const result =
        await pool.query(
          `
          SELECT
            id,
            ride_id,
            latitude,
            longitude,
            created_at

          FROM ride_locations

          WHERE ride_id = $1

          ORDER BY
            created_at ASC

          LIMIT 1000
          `,
          [rideId]
        );

      return res.json({
        success: true,

        locations:
          result.rows
      });

    } catch (error) {

      console.error(
        'FAGA ride location history error:',
        error
      );

      return res.status(500).json({
        success: false,

        message:
          'Unable to load ride location history.'
      });
    }
  }
);

// ==========================================
// GET RIDE TRACKING INFORMATION
// ==========================================
//
// This gives ride-tracking.html one
// convenient endpoint containing:
//
// - ride
// - latest GPS location
// - driver
//
// ==========================================

app.get(
  '/api/rides/:rideId/tracking',
  async (req, res) => {

    const rideId =
      Number(
        req.params.rideId
      );

    if (
      !Number.isInteger(
        rideId
      ) ||
      rideId <= 0
    ) {

      return res.status(422).json({
        success: false,

        message:
          'Invalid ride ID.'
      });
    }

    try {

      const rideResult =
        await pool.query(
          `
          SELECT
            r.*,

            driver.name AS driver_name,
            driver.email AS driver_email

          FROM rides r

          LEFT JOIN users driver
            ON driver.id = r.driver_id

          WHERE r.id = $1

          LIMIT 1
          `,
          [rideId]
        );

      if (
        !rideResult.rows.length
      ) {

        return res.status(404).json({
          success: false,

          message:
            'Ride not found.'
        });
      }

      const ride =
        rideResult.rows[0];

      const authorized =
        ride.customer_id === req.user.id ||
        ride.driver_id === req.user.id ||
        req.user.role === 'admin' ||
        req.user.role === 'super_admin';

      if (!authorized) {

        return res.status(403).json({
          success: false,

          message:
            'You are not authorized to track this ride.'
        });
      }

      const locationResult =
        await pool.query(
          `
          SELECT
            id,
            ride_id,
            latitude,
            longitude,
            created_at

          FROM ride_locations

          WHERE ride_id = $1

          ORDER BY
            created_at DESC

          LIMIT 1
          `,
          [rideId]
        );

      const latestLocation =
        locationResult.rows.length
          ? locationResult.rows[0]
          : null;

      return res.json({
        success: true,

        ride,

        driver: ride.driver_id
          ? {
              id:
                ride.driver_id,

              name:
                ride.driver_name,

              email:
                ride.driver_email
            }
          : null,

        location:
          latestLocation
      });

    } catch (error) {

      console.error(
        'FAGA ride tracking error:',
        error
      );

      return res.status(500).json({
        success: false,

        message:
          'Unable to load ride tracking information.'
      });
    }
  }
);

// =========================================================
// FAGA LIVE DRIVER GPS Ã¢â‚¬â€ RIDE LOCATION
// =========================================================
//
// This endpoint receives the driver's REAL GPS coordinates
// from the rider's device.
//
// Security:
// - Driver must be authenticated.
// - Driver must have the "rider" role.
// - Driver must actually be assigned to this ride.
// - Coordinates must be valid.
// - Very inaccurate GPS readings are rejected.
// - Impossible GPS jumps are rejected.
// - Completed/cancelled rides cannot receive GPS.
//
// =========================================================

app.post(
  '/api/rides/:id/location',
  authorizeRoles('rider'),
  async (req, res) => {

    const rideId =
      Number.parseInt(req.params.id, 10);

    const rawLatitude = req.body?.latitude;
    const rawLongitude = req.body?.longitude;
    const rawAccuracy = req.body?.accuracy;

    if (
      rawLatitude === null ||
      rawLatitude === undefined ||
      String(rawLatitude).trim() === "" ||
      rawLongitude === null ||
      rawLongitude === undefined ||
      String(rawLongitude).trim() === ""
    ) {
      return res.status(422).json({
        success: false,
        message: "Latitude and longitude are required."
      });
    }

    const latitude = Number(rawLatitude);
    const longitude = Number(rawLongitude);
    const accuracy =
      rawAccuracy === undefined || rawAccuracy === null
        ? 0
        : Number(rawAccuracy);

    if (!Number.isFinite(accuracy) || accuracy < 0) {
      return res.status(422).json({
        success: false,
        message: "GPS accuracy must be a valid non-negative number."
      });
    }

    // -----------------------------------------------------
    // Validate ride ID
    // -----------------------------------------------------

    if (!Number.isInteger(rideId)) {

      return res.status(422).json({
        success: false,
        message: 'Invalid ride ID.'
      });

    }


    // -----------------------------------------------------
    // Validate GPS coordinates
    // -----------------------------------------------------

    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude)
    ) {

      return res.status(422).json({
        success: false,
        message:
          'Valid GPS coordinates are required.'
      });

    }


    // -----------------------------------------------------
    // Validate coordinate ranges
    // -----------------------------------------------------

    if (
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180
    ) {

      return res.status(422).json({
        success: false,
        message:
          'GPS coordinates are outside valid bounds.'
      });

    }


    // -----------------------------------------------------
    // Reject very poor GPS accuracy
    // -----------------------------------------------------
    //
    // accuracy is normally supplied by:
    //
    // navigator.geolocation.watchPosition()
    //
    // A value of 50 means approximately 50 metres.
    //
    // -----------------------------------------------------

    if (
      Number.isFinite(accuracy) &&
      accuracy > 200
    ) {

      return res.status(422).json({
        success: false,
        message:
          'GPS accuracy is too low. Please move to an area with a stronger GPS signal.'
      });

    }


    try {

      // ===================================================
      // VERIFY DRIVER OWNERSHIP OF THIS RIDE
      // ===================================================

      const rideResult =
        await pool.query(
          `
          SELECT
            id,
            driver_id AS "driverId",
            status
          FROM rides
          WHERE id = $1
            AND driver_id = $2
          `,
          [
            rideId,
            req.user.id
          ]
        );


      if (rideResult.rows.length === 0) {

        return res.status(403).json({
          success: false,
          message:
            'You are not assigned to this ride.'
        });

      }


      const ride =
        rideResult.rows[0];


      // ===================================================
      // DO NOT ACCEPT GPS AFTER RIDE COMPLETION
      // ===================================================

      const rideStatus =
        String(
          ride.status || ''
        ).toUpperCase();


      if (
        ![
          'DRIVER_ASSIGNED',
          'DRIVER_ARRIVING',
          'DRIVER_ARRIVED',
          'IN_PROGRESS'
        ].includes(rideStatus)
      ) {

        return res.status(409).json({
          success: false,
          message:
            'GPS tracking is not active for this ride status.'
        });

      }


      // ===================================================
      // GET PREVIOUS GPS LOCATION
      // ===================================================

      const previousResult =
        await pool.query(
          `
          SELECT
            latitude,
            longitude,
            created_at AS "createdAt"
          FROM ride_locations
          WHERE ride_id = $1
          ORDER BY created_at DESC
          LIMIT 1
          `,
          [rideId]
        );


      // ===================================================
      // BASIC GPS ANOMALY PROTECTION
      // ===================================================
      //
      // We reject an impossible jump such as a driver
      // appearing several kilometres away within seconds.
      //
      // This does NOT claim to make GPS spoofing impossible.
      // It prevents obvious invalid location submissions.
      //
      // ===================================================

      if (
        previousResult.rows.length > 0
      ) {

        const previous =
          previousResult.rows[0];


        const previousLatitude =
          Number(previous.latitude);

        const previousLongitude =
          Number(previous.longitude);


        const previousTime =
          new Date(
            previous.createdAt
          ).getTime();


        const currentTime =
          Date.now();


        const elapsedHours =
          Math.max(
            (
              currentTime -
              previousTime
            ) / 3600000,
            0.001
          );


        // -----------------------------------------------
        // Haversine distance calculation
        // -----------------------------------------------

        const toRadians =
          value =>
            value * Math.PI / 180;


        const earthRadiusKm =
          6371;


        const dLatitude =
          toRadians(
            latitude -
            previousLatitude
          );


        const dLongitude =
          toRadians(
            longitude -
            previousLongitude
          );


        const a =
          Math.sin(
            dLatitude / 2
          ) ** 2
          +
          Math.cos(
            toRadians(
              previousLatitude
            )
          )
          *
          Math.cos(
            toRadians(
              latitude
            )
          )
          *
          Math.sin(
            dLongitude / 2
          ) ** 2;


        const distanceKm =
          2 *
          earthRadiusKm *
          Math.atan2(
            Math.sqrt(a),
            Math.sqrt(1 - a)
          );


        const speedKmh =
          distanceKm /
          elapsedHours;


        // -----------------------------------------------
        // FAGA maximum reasonable driving speed
        // -----------------------------------------------

        if (
          speedKmh > 180
        ) {

          console.warn(
            'FAGA rejected impossible driver GPS jump:',
            {
              rideId,
              driverId:
                req.user.id,
              speedKmh,
              latitude,
              longitude
            }
          );


          return res.status(422).json({
            success: false,
            message:
              'GPS movement appears invalid. Please retry.'
          });

        }

      }


      // ===================================================
      // SAVE REAL GPS LOCATION
      // ===================================================

      const result =
        await pool.query(
          `
          INSERT INTO ride_locations (
            ride_id,
            latitude,
            longitude
          )
          VALUES ($1, $2, $3)
          RETURNING
            latitude,
            longitude,
            created_at AS "createdAt"
          `,
          [
            rideId,
            latitude,
            longitude
          ]
        );


      // ===================================================
      // RESPONSE
      // ===================================================

      return res.json({
        success: true,
        message:
          'Driver GPS location updated.',
        driverLocation:
          result.rows[0]
      });

    } catch (error) {

      console.error(
        'FAGA driver GPS update error:',
        error
      );


      return res.status(500).json({
        success: false,
        message:
          'Unable to update driver GPS location.'
      });

    }

  }
);

// =========================================================
// FAGA RIDER DISPATCH ENGINE
// =========================================================

// all the Part 2B code
// GET /api/rider/rides
// POST /api/rider/rides/:id/accept
// PATCH /api/rider/rides/:id/status
// PATCH /api/rider/availability

// =========================================================
// FAGA RIDER RIDE DISPATCH ENGINE
// =========================================================
//
// Production rider APIs:
//
// GET   /api/rider/rides
// POST  /api/rider/rides/:id/accept
// PATCH /api/rider/rides/:id/status
// PATCH /api/rider/availability
//
// Security:
// - Rider authentication required.
// - Rider role required.
// - Ride assignment is performed transactionally.
// - A ride cannot be accepted by two riders.
// - Rider can only update rides assigned to them.
// - Invalid status transitions are rejected.
// =========================================================


// ---------------------------------------------------------
// RIDER: GET AVAILABLE + ASSIGNED RIDES
// ---------------------------------------------------------

app.get(
  '/api/rider/rides',
  authorizeRoles('rider'),
  async (req, res) => {

    try {

      const result = await pool.query(
        `
        SELECT
          id,

          customer_id AS "customerId",

          driver_id AS "driverId",

          status,

          pickup_address AS "pickupAddress",
          pickup_latitude AS "pickupLatitude",
          pickup_longitude AS "pickupLongitude",

          destination_address AS "destinationAddress",
          destination_latitude AS "destinationLatitude",
          destination_longitude AS "destinationLongitude",

          ride_type AS "rideType",

          passengers,

          fare,

          distance_km AS "distanceKm",

          duration_minutes AS "durationMinutes",

          driver_eta_minutes AS "driverEtaMinutes",

          created_at AS "createdAt",
          updated_at AS "updatedAt"

        FROM rides

        WHERE
          (
            status IN ('SEARCHING', 'REQUESTED')
            AND driver_id IS NULL
          )

          OR

          (
            driver_id = $1
            AND status NOT IN ('COMPLETED', 'CANCELLED')
          )

        ORDER BY
          CASE
            WHEN driver_id = $1 THEN 0
            ELSE 1
          END,

          created_at ASC

        LIMIT 100
        `,
        [req.user.id]
      );

      return res.json({
        success: true,
        rides: result.rows
      });

    } catch (error) {

      console.error(
        'FAGA rider ride loading error:',
        error
      );

      return res.status(500).json({
        success: false,
        message:
          'Unable to load rider rides.'
      });
    }
  }
);


// ---------------------------------------------------------
// RIDER: ACCEPT RIDE
// ---------------------------------------------------------

app.post(
  '/api/rider/rides/:id/accept',
  authorizeRoles('rider'),
  async (req, res) => {

    const rideId =
      Number.parseInt(req.params.id, 10);

    if (!Number.isInteger(rideId)) {

      return res.status(422).json({
        success: false,
        message:
          'Invalid ride ID.'
      });
    }

    const client =
      await pool.connect();

    try {

      await client.query('BEGIN');


      // ---------------------------------------------------
      // Make sure this rider is available.
      // ---------------------------------------------------

      const riderResult =
        await client.query(
          `
          SELECT
            id,
            role,
            COALESCE(
              rider_available,
              FALSE
            ) AS "riderAvailable"

          FROM users

          WHERE id = $1

          FOR UPDATE
          `,
          [req.user.id]
        );

      if (
        riderResult.rows.length === 0
      ) {

        await client.query('ROLLBACK');

        return res.status(404).json({
          success: false,
          message:
            'Rider account not found.'
        });
      }


      const rider =
        riderResult.rows[0];


      if (
        rider.riderAvailable !== true
      ) {

        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          message:
            'You must be online before accepting a ride.'
        });
      }
      // Enforce one active job per rider across FAGA.
      const activeRide = await client.query(
        `
        SELECT id
        FROM rides
        WHERE driver_id = $1
          AND status IN (
            'DRIVER_ASSIGNED',
            'DRIVER_ARRIVING',
            'DRIVER_ARRIVED',
            'IN_PROGRESS'
          )
        LIMIT 1
        `,
        [req.user.id]
      );

      if (activeRide.rows.length > 0) {
        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          message: 'You already have an active ride.'
        });
      }

      const activeDelivery = await client.query(
        `
        SELECT id
        FROM deliveries
        WHERE rider_id = $1
          AND status IN (
            'ASSIGNED',
            'PICKED_UP',
            'IN_TRANSIT'
          )
        LIMIT 1
        `,
        [req.user.id]
      );

      if (activeDelivery.rows.length > 0) {
        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          message: 'You already have an active delivery.'
        });
      }


      // ---------------------------------------------------
      // Lock the ride.
      //
      // This prevents two riders from accepting
      // the same ride simultaneously.
      // ---------------------------------------------------

      const rideResult =
        await client.query(
          `
          SELECT
            id,
            customer_id AS "customerId",
            driver_id AS "driverId",
            status,

            pickup_address AS "pickupAddress",
            pickup_latitude AS "pickupLatitude",
            pickup_longitude AS "pickupLongitude",

            destination_address AS "destinationAddress",
            destination_latitude AS "destinationLatitude",
            destination_longitude AS "destinationLongitude",

            ride_type AS "rideType",
            passengers,
            fare,

            distance_km AS "distanceKm",
            duration_minutes AS "durationMinutes",

            created_at AS "createdAt",
            updated_at AS "updatedAt"

          FROM rides

          WHERE id = $1

          FOR UPDATE
          `,
          [rideId]
        );


      if (
        rideResult.rows.length === 0
      ) {

        await client.query('ROLLBACK');

        return res.status(404).json({
          success: false,
          message:
            'Ride not found.'
        });
      }


      const ride =
        rideResult.rows[0];


      // ---------------------------------------------------
      // The ride must still be available.
      // ---------------------------------------------------

      const rideStatus =
        String(
          ride.status || ''
        ).toUpperCase();


      if (
        ride.driverId !== null ||
        !['SEARCHING', 'REQUESTED']
          .includes(rideStatus)
      ) {

        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          message:
            'This ride is no longer available.'
        });
      }


      // ---------------------------------------------------
      // Assign rider.
      // ---------------------------------------------------

      const updateResult =
        await client.query(
          `
          UPDATE rides

          SET
            driver_id = $1,
            status = 'DRIVER_ASSIGNED',
            updated_at = CURRENT_TIMESTAMP

          WHERE id = $2
            AND driver_id IS NULL
            AND status IN (
              'SEARCHING',
              'REQUESTED'
            )

          RETURNING
            id,

            customer_id AS "customerId",
            driver_id AS "driverId",

            status,

            pickup_address AS "pickupAddress",
            pickup_latitude AS "pickupLatitude",
            pickup_longitude AS "pickupLongitude",

            destination_address AS "destinationAddress",
            destination_latitude AS "destinationLatitude",
            destination_longitude AS "destinationLongitude",

            ride_type AS "rideType",
            passengers,
            fare,

            distance_km AS "distanceKm",
            duration_minutes AS "durationMinutes",
            driver_eta_minutes AS "driverEtaMinutes",

            created_at AS "createdAt",
            updated_at AS "updatedAt"
          `,
          [
            req.user.id,
            rideId
          ]
        );


      if (
        updateResult.rows.length === 0
      ) {

        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          message:
            'This ride was accepted by another rider.'
        });
      }


      await client.query('COMMIT');


      return res.json({
        success: true,
        message:
          'Ride accepted successfully.',
        ride:
          updateResult.rows[0]
      });

    } catch (error) {

      try {
        await client.query('ROLLBACK');
      } catch (_) {}

      console.error(
        'FAGA rider ride acceptance error:',
        error
      );

      return res.status(500).json({
        success: false,
        message:
          'Unable to accept this ride.'
      });

    } finally {

      client.release();
    }
  }
);


// ---------------------------------------------------------
// RIDER: UPDATE RIDE STATUS
// ---------------------------------------------------------

app.patch(
  '/api/rider/rides/:id/status',
  authorizeRoles('rider'),
  async (req, res) => {

    const rideId =
      Number.parseInt(req.params.id, 10);

    const requestedStatus =
      String(
        req.body.status || ''
      )
        .trim()
        .toUpperCase();


    if (!Number.isInteger(rideId)) {

      return res.status(422).json({
        success: false,
        message:
          'Invalid ride ID.'
      });
    }


    const allowedTransitions = {

      DRIVER_ASSIGNED:
        ['DRIVER_ARRIVING'],

      DRIVER_ARRIVING:
        ['DRIVER_ARRIVED'],

      DRIVER_ARRIVED:
        ['IN_PROGRESS'],

      IN_PROGRESS:
        ['COMPLETED']

    };


    try {

      const currentResult =
        await pool.query(
          `
          SELECT
            id,
            driver_id AS "driverId",
            status

          FROM rides

          WHERE id = $1
            AND driver_id = $2
          `,
          [
            rideId,
            req.user.id
          ]
        );


      if (
        currentResult.rows.length === 0
      ) {

        return res.status(404).json({
          success: false,
          message:
            'Ride not found or you are not assigned to it.'
        });
      }


      const currentRide =
        currentResult.rows[0];


      const currentStatus =
        String(
          currentRide.status || ''
        ).toUpperCase();


      if (
        !allowedTransitions[currentStatus]
      ) {

        return res.status(409).json({
          success: false,
          message:
            `Ride cannot move from ${currentStatus}.`
        });
      }


      if (
        !allowedTransitions[
          currentStatus
        ].includes(requestedStatus)
      ) {

        return res.status(409).json({
          success: false,
          message:
            `Invalid ride status transition: ${currentStatus} Ã¢â€ â€™ ${requestedStatus}.`
        });
      }


      const result =
        await pool.query(
          `
          UPDATE rides

          SET
            status = $1,

            completed_at =
  CASE
    WHEN $5 = TRUE
    THEN CURRENT_TIMESTAMP
    ELSE completed_at
  END,

            updated_at =
              CURRENT_TIMESTAMP

          WHERE id = $2
            AND driver_id = $3
            AND status = $4

          RETURNING
            id,

            customer_id AS "customerId",
            driver_id AS "driverId",

            status,

            pickup_address AS "pickupAddress",
            pickup_latitude AS "pickupLatitude",
            pickup_longitude AS "pickupLongitude",

            destination_address AS "destinationAddress",
            destination_latitude AS "destinationLatitude",
            destination_longitude AS "destinationLongitude",

            ride_type AS "rideType",
            passengers,
            fare,

            distance_km AS "distanceKm",
            duration_minutes AS "durationMinutes",
            driver_eta_minutes AS "driverEtaMinutes",

            created_at AS "createdAt",
            updated_at AS "updatedAt"
          `,
          [
              requestedStatus,
              rideId,
              req.user.id,
              currentStatus,
              requestedStatus === 'COMPLETED'
            ]
        );


      if (
        result.rows.length === 0
      ) {

        return res.status(409).json({
          success: false,
          message:
            'Ride status changed before your update could be saved.'
        });
      }


      return res.json({
        success: true,
        message:
          `Ride status updated to ${requestedStatus}.`,
        ride:
          result.rows[0]
      });

    } catch (error) {

      console.error(
        'FAGA rider ride status error:',
        error
      );

      return res.status(500).json({
        success: false,
        message:
          'Unable to update ride status.'
      });
    }
  }
);


// ---------------------------------------------------------
// RIDER: SET ONLINE / OFFLINE
// ---------------------------------------------------------

app.patch(
  '/api/rider/availability',
  authorizeRoles('rider'),
  async (req, res) => {

    const available = req.body.available;

    if (typeof available !== 'boolean') {
      return res.status(422).json({
        success: false,
        message: 'Availability must be true or false.'
      });
    }

    let client;

    try {
      client = await pool.connect();

      await client.query('BEGIN');

      // Lock the rider account to serialize availability
      // changes with ride and delivery acceptance.
      const riderResult = await client.query(
        `
        SELECT id
        FROM users
        WHERE id = $1
          AND role = 'rider'
        FOR UPDATE
        `,
        [req.user.id]
      );

      if (riderResult.rows.length === 0) {
        await client.query('ROLLBACK');

        return res.status(404).json({
          success: false,
          message: 'Rider account not found.'
        });
      }

      if (!available) {
        const activeRide = await client.query(
          `
          SELECT id
          FROM rides
          WHERE driver_id = $1
            AND status IN (
              'DRIVER_ASSIGNED',
              'DRIVER_ARRIVING',
              'DRIVER_ARRIVED',
              'IN_PROGRESS'
            )
          LIMIT 1
          `,
          [req.user.id]
        );

        if (activeRide.rows.length > 0) {
          await client.query('ROLLBACK');

          return res.status(409).json({
            success: false,
            message: 'You cannot go offline while a ride is active.'
          });
        }

        const activeDelivery = await client.query(
          `
          SELECT id
          FROM deliveries
          WHERE rider_id = $1
            AND status IN (
              'ASSIGNED',
              'PICKED_UP',
              'IN_TRANSIT'
            )
          LIMIT 1
          `,
          [req.user.id]
        );

        if (activeDelivery.rows.length > 0) {
          await client.query('ROLLBACK');

          return res.status(409).json({
            success: false,
            message: 'You cannot go offline while a delivery is active.'
          });
        }
      }

      const result = await client.query(
        `
        UPDATE users
        SET
          rider_available = $1,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
          AND role = 'rider'
        RETURNING
          id,
          name,
          email,
          role,
          rider_available AS "riderAvailable"
        `,
        [
          available,
          req.user.id
        ]
      );

      if (result.rows.length === 0) {
        await client.query('ROLLBACK');

        return res.status(404).json({
          success: false,
          message: 'Rider account not found.'
        });
      }

      await client.query('COMMIT');

      return res.json({
        success: true,
        message: available
          ? 'You are now online.'
          : 'You are now offline.',
        rider: result.rows[0]
      });

    } catch (error) {
      if (client) {
        try {
          await client.query('ROLLBACK');
        } catch (_) {}
      }

      console.error(
        'FAGA rider availability error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to update rider availability.'
      });

    } finally {
      if (client) {
        client.release();
      }
    }
  }
);
// ==================================================
// LIVE RIDER TELEMETRY
// ==================================================


app.post(
  '/api/telemetry/update',
  authorizeRoles('rider', 'admin'),
  async (req, res) => {
    const { ride_id, latitude, longitude } = req.body || {};

    const rideId = Number(ride_id);
    const lat = Number(latitude);
    const lng = Number(longitude);

    if (
      !Number.isSafeInteger(rideId) ||
      rideId <= 0 ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lng)
    ) {
      return res.status(422).json({
        error: 'Valid ride ID, latitude and longitude are required.'
      });
    }

    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return res.status(422).json({
        error: 'Invalid geographic coordinates.'
      });
    }

    try {
      // Confirm the delivery exists and is assigned to this rider.
      // Admins retain the existing role permission.
      if (req.user.role === 'rider') {
        const deliveryResult = await pool.query(
          `
          SELECT id, rider_id, status
          FROM deliveries
          WHERE id = $1
          LIMIT 1
          `,
          [rideId]
        );

        if (!deliveryResult.rows.length) {
          return res.status(404).json({
            error: 'Delivery not found.'
          });
        }

        const delivery = deliveryResult.rows[0];

        if (Number(delivery.rider_id) !== Number(req.user.id)) {
          return res.status(403).json({
            error: 'You are not authorized to update this delivery location.'
          });
        }

        const allowedStatuses = new Set([
          'ASSIGNED',
          'PICKED_UP',
          'IN_TRANSIT'
        ]);

        if (!allowedStatuses.has(String(delivery.status || '').toUpperCase())) {
          return res.status(409).json({
            error: 'Location updates are not allowed for this delivery status.'
          });
        }
      } else {
        // Even admins may only write telemetry for an existing delivery.
        const deliveryResult = await pool.query(
          'SELECT id FROM deliveries WHERE id = $1 LIMIT 1',
          [rideId]
        );

        if (!deliveryResult.rows.length) {
          return res.status(404).json({
            error: 'Delivery not found.'
          });
        }
      }

      const result = await pool.query(
        `
        INSERT INTO telemetries (
          delivery_id,
          latitude,
          longitude
        )
        VALUES ($1, $2, $3)
        RETURNING
          id,
          delivery_id AS "deliveryId",
          latitude,
          longitude,
          created_at AS "createdAt"
        `,
        [rideId, lat, lng]
      );

      return res.json({
        success: true,
        message: 'Coordinates buffered successfully.',
        data: result.rows[0]
      });
    } catch (error) {
      console.error(
        'FAGA telemetry update error:',
        error.message
      );

      return res.status(400).json({
        error: 'Failed to stream location metrics to data buffers.'
      });
    }
  }
);



// ==================================================
// RIDER: SUBMIT APPLICATION
// Authenticated users may apply once. Admin approval activates rider access.
app.post(
  '/api/rider-applications',
  authenticateToken,
  async (req, res) => {
    const userId = Number(req.user?.id);

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(401).json({
        success: false,
        error: 'Authentication required.'
      });
    }

    try {
      const userResult = await pool.query(
        'SELECT id, role FROM users WHERE id = $1',
        [userId]
      );

      if (userResult.rows.length === 0) {
        return res.status(401).json({
          success: false,
          error: 'User account not found.'
        });
      }

      if (userResult.rows[0].role === 'rider') {
        return res.status(409).json({
          success: false,
          error: 'Your account already has rider access.'
        });
      }

      const result = await pool.query(
        `
        INSERT INTO rider_applications (user_id, status)
        VALUES ($1, 'pending')
        ON CONFLICT (user_id)
        DO UPDATE SET
          status = CASE
            WHEN rider_applications.status = 'approved'
              THEN 'approved'
            ELSE 'pending'
          END
        RETURNING id, status, created_at
        `,
        [userId]
      );

      return res.status(201).json({
        success: true,
        message: 'Rider application submitted for admin review.',
        application: result.rows[0]
      });
    } catch (error) {
      console.error('Rider application submission error:', error);
      return res.status(500).json({
        success: false,
        error: 'Unable to submit rider application at this time.'
      });
    }
  }
);

// ADMIN: LIST RIDER APPLICATIONS
// ==================================================
app.get(
  '/api/admin/rider-applications',
  authorizeRoles('admin', 'super_admin'),
  async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT
          ra.id,
          ra.user_id,
          ra.status,
          ra.created_at,
          u.name,
          u.email,
          u.phone
        FROM rider_applications ra
        JOIN users u ON u.id = ra.user_id
        ORDER BY
          CASE WHEN ra.status = 'pending' THEN 0 ELSE 1 END,
          ra.created_at DESC
      `);

      return res.json({
        success: true,
        applications: result.rows
      });
    } catch (error) {
      console.error('Rider application listing error:', error);
      return res.status(500).json({
        success: false,
        error: 'Unable to load rider applications.'
      });
    }
  }
);

// ==================================================
// ADMIN: APPROVE RIDER APPLICATION
// ==================================================

app.post(
  '/api/admin/rider-applications/:id/approve',

  authorizeRoles('admin', 'super_admin'),

  async (req, res) => {

    const applicationId =
      Number.parseInt(
        req.params.id,
        10
      );

    if (
      !Number.isInteger(
        applicationId
      )
    ) {

      return res.status(422).json({
        error:
          'Invalid rider application ID.'
      });
    }

    const client =
      await pool.connect();

    try {

      await client.query(
        'BEGIN'
      );

      const applicationResult =
        await client.query(
          `
          UPDATE rider_applications

          SET
            status = 'approved'

          WHERE id = $1

          RETURNING
            user_id
          `,
          [applicationId]
        );

      if (
        applicationResult.rows.length === 0
      ) {

        await client.query(
          'ROLLBACK'
        );

        return res.status(404).json({
          error:
            'Rider application entry not found.'
        });
      }

      const userId =
        applicationResult.rows[0].user_id;

      await client.query(
        `
        UPDATE users

        SET
          role = 'rider',
          is_active = true,
          updated_at = CURRENT_TIMESTAMP

        WHERE id = $1
        `,
        [userId]
      );

      await client.query(
        'COMMIT'
      );

      return res.json({

        success: true,

        message:
          'Rider application approved and rider access activated.'

      });

    } catch (error) {

      await client.query(
        'ROLLBACK'
      );

      console.error(
        'Rider approval error:',
        error
      );

      return res.status(400).json({
        error:
          error.message
      });

    } finally {

      client.release();

    }
  }
);


// ==================================================
// FINANCIAL / WALLET
// ==================================================

// ------------------------------------------
// GET WALLET + TRANSACTIONS
// ------------------------------------------


// =========================================================
// RIDE PAYMENT: WALLET, PAYSTACK CARD/BANK TRANSFER, CASH
// =========================================================
const FAGA_RIDE_COMMISSION_RATE = 0.10;

// Artisan commission is configurable; default remains 10%.
const FAGA_ARTISAN_COMMISSION_RATE = (() => {
  const configured = process.env.FAGA_ARTISAN_COMMISSION_RATE;
  const rate = configured === undefined || configured.trim() === ''
    ? 0.10
    : Number(configured);

  if (!Number.isFinite(rate) || rate < 0 || rate >= 1) {
    throw new Error(
      'FAGA_ARTISAN_COMMISSION_RATE must be a number greater than or equal to 0 and less than 1.'
    );
  }

  if (Math.abs(rate * 100000000 - Math.round(rate * 100000000)) > 0.00001) {
    throw new Error(
      'FAGA_ARTISAN_COMMISSION_RATE supports up to 8 decimal places.'
    );
  }

  return rate;
})();

function artisanBookingPaymentAmounts(grossValue, commissionRate = FAGA_ARTISAN_COMMISSION_RATE) {
  const grossCents = Math.round(Number(grossValue) * 100);

  if (!Number.isSafeInteger(grossCents) || grossCents <= 0) {
    throw new Error('Artisan booking gross amount is invalid.');
  }

  if (!Number.isFinite(commissionRate) || commissionRate < 0 || commissionRate >= 1) {
    throw new Error('Artisan commission rate is invalid.');
  }

  const commissionCents = Math.round(
    grossCents * commissionRate
  );
  const artisanNetCents = grossCents - commissionCents;

  return {
    gross: grossCents / 100,
    commission: commissionCents / 100,
    artisanNet: artisanNetCents / 100,
    commissionRate
  };
}

function ridePaymentAmounts(fareValue) {
  const fare = Math.round(Number(fareValue) * 100) / 100;
  const commission = Math.round(fare * FAGA_RIDE_COMMISSION_RATE * 100) / 100;
  return { fare, commission, driverNet: Math.round((fare - commission) * 100) / 100 };
}

async function ensureFagaWallet(client, userId) {
  const result = await client.query(
    `INSERT INTO wallets (user_id, balance) VALUES ($1, 0.00)
     ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
     RETURNING id, balance`, [userId]
  );
  return result.rows[0];
}

// Wallet payment: debit customer and credit driver/commission in one DB transaction.
app.post('/api/rides/:id/payment/wallet', async (req, res) => {
  const rideId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(rideId)) return res.status(422).json({ success: false, message: 'Invalid ride ID.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const locked = await client.query('SELECT * FROM rides WHERE id = $1 FOR UPDATE', [rideId]);
    const ride = locked.rows[0];
    if (!ride) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Ride not found.' }); }
    if (Number(ride.customer_id) !== Number(req.user.id)) { await client.query('ROLLBACK'); return res.status(403).json({ success: false, message: 'Only the customer who booked this ride can pay.' }); }
    if (ride.status !== 'COMPLETED') { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'Payment is available after the ride is completed.' }); }
    if (ride.payment_method !== 'WALLET') { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'This ride was not booked with FAGA Wallet.' }); }
    if (!ride.driver_id) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'A driver must be assigned before settling this ride.' }); }
    if (ride.payment_status === 'PAID') { await client.query('COMMIT'); return res.json({ success: true, message: 'Ride already paid.', paymentStatus: 'PAID' }); }
    const amounts = ridePaymentAmounts(ride.fare);
    const customerWallet = await ensureFagaWallet(client, req.user.id);
    const customerBalance = await client.query('SELECT balance FROM wallets WHERE id = $1 FOR UPDATE', [customerWallet.id]);
    if (Number(customerBalance.rows[0].balance) < amounts.fare) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'Insufficient FAGA Wallet balance. Please fund your wallet or use another payment method.' }); }
    const driverWallet = await ensureFagaWallet(client, ride.driver_id);
    await client.query('UPDATE wallets SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [amounts.fare, customerWallet.id]);
    await client.query('UPDATE wallets SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [amounts.driverNet, driverWallet.id]);
    await client.query(`INSERT INTO transactions (wallet_id, amount, type, status, description)
      VALUES ($1, $2, 'RIDE_PAYMENT', 'COMPLETED', $3)`, [customerWallet.id, -amounts.fare, `Payment for FAGA ride #${rideId}`]);
    await client.query(`INSERT INTO transactions (wallet_id, amount, type, status, description)
      VALUES ($1, $2, 'RIDE_EARNING', 'COMPLETED', $3)`, [driverWallet.id, amounts.driverNet, `Net earnings for FAGA ride #${rideId}`]);
    await client.query(`INSERT INTO transactions (wallet_id, amount, type, status, description)
      VALUES (NULL, $1, 'RIDE_COMMISSION', 'COMPLETED', $2)`, [amounts.commission, `10% commission for FAGA ride #${rideId}`]);
    await client.query(`UPDATE rides SET payment_status = 'PAID', commission_amount = $1,
      driver_net_amount = $2, payment_completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $3`, [amounts.commission, amounts.driverNet, rideId]);
    await client.query('COMMIT');
    return res.json({ success: true, message: 'Ride paid successfully from FAGA Wallet.', paymentStatus: 'PAID', fare: amounts.fare, commission: amounts.commission, driverNet: amounts.driverNet });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('FAGA ride wallet payment error:', error.message);
    return res.status(500).json({ success: false, message: 'Unable to process wallet payment.' });
  } finally { client.release(); }
});

// Initialize Paystack for a completed ride. The server controls amount and metadata.
app.post('/api/rides/:id/payment/initialize', async (req, res) => {
  const rideId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(rideId)) return res.status(422).json({ success: false, message: 'Invalid ride ID.' });
  if (!process.env.PAYSTACK_SECRET_KEY) return res.status(503).json({ success: false, message: 'Online payments are not configured.' });
  try {
    const rideResult = await pool.query('SELECT * FROM rides WHERE id = $1 AND customer_id = $2', [rideId, req.user.id]);
    const ride = rideResult.rows[0];
    if (!ride) return res.status(404).json({ success: false, message: 'Ride not found.' });
    if (ride.status !== 'COMPLETED') return res.status(409).json({ success: false, message: 'You can pay after the ride is completed.' });
    if (!ride.driver_id) return res.status(409).json({ success: false, message: 'This ride has no assigned driver to receive settlement.' });
    if (!['CARD', 'BANK_TRANSFER'].includes(ride.payment_method)) return res.status(409).json({ success: false, message: 'This ride is not configured for online payment.' });
    if (ride.payment_status === 'PAID') return res.json({ success: true, alreadyPaid: true, paymentStatus: 'PAID' });
    if (ride.payment_reference) return res.status(409).json({ success: false, message: 'A payment attempt already exists for this ride. Return to the existing checkout or contact FAGA support before trying again.' });
    const userResult = await pool.query('SELECT email FROM users WHERE id = $1', [req.user.id]);
    if (!userResult.rows[0]?.email) return res.status(400).json({ success: false, message: 'A valid account email is required for payment.' });
    const client = await pool.connect();
    let transactionId;
    let reference;
    try {
      await client.query('BEGIN');
      const wallet = await ensureFagaWallet(client, req.user.id);
      reference = `FAGA-RIDE-${rideId}-${req.user.id}-${Date.now()}-${crypto.randomUUID()}`;
      const tx = await client.query(`INSERT INTO transactions (wallet_id, amount, type, status, description, payment_provider, payment_reference)
        VALUES ($1, $2, 'RIDE_PAYMENT', 'PENDING', $3, 'paystack', $4) RETURNING id`, [wallet.id, -Number(ride.fare), `Payment for FAGA ride #${rideId}`, reference]);
      transactionId = tx.rows[0].id;
      const reserved = await client.query(`UPDATE rides SET payment_reference = $1 WHERE id = $2 AND payment_status <> 'PAID' AND payment_reference IS NULL RETURNING id`, [reference, rideId]);
      if (!reserved.rows.length) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'A payment attempt already exists for this ride.' }); }
      await client.query('COMMIT');

    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    try {
      const response = await axios.post('https://api.paystack.co/transaction/initialize', {
        email: userResult.rows[0].email,
        amount: Math.round(Number(ride.fare) * 100),
        reference,
        channels: ride.payment_method === 'BANK_TRANSFER' ? ['bank_transfer'] : ['card', 'bank_transfer'],
        callback_url: (() => { const callback = new URL(process.env.PAYSTACK_RIDE_CALLBACK_URL || process.env.PAYSTACK_CALLBACK_URL || 'https://faga-frontend-portal.vercel.app/Public-website/ride-tracking.html'); callback.searchParams.set('rideId', String(rideId)); return callback.toString(); })(),
        metadata: { paymentType: 'ride', rideId, userId: req.user.id, transactionId }
      }, { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' } });
      if (!response.data?.status || !response.data?.data?.authorization_url) throw new Error('Paystack did not return a checkout URL.');
      return res.json({ success: true, reference, authorizationUrl: response.data.data.authorization_url, accessCode: response.data.data.access_code });
    } catch (error) {
      await pool.query("UPDATE transactions SET status = 'FAILED' WHERE id = $1 AND status = 'PENDING'", [transactionId]);
      await pool.query("UPDATE rides SET payment_reference = NULL WHERE id = $1 AND payment_status <> 'PAID' AND payment_reference = $2", [rideId, reference]);
      console.error('FAGA ride payment initialization error:', error.response?.data || error.message);
      return res.status(502).json({ success: false, message: 'Unable to initialize online ride payment.' });
    }
  } catch (error) {
    console.error('FAGA ride payment initialization error:', error.message);
    return res.status(500).json({ success: false, message: 'Unable to initialize online ride payment.' });
  }
});

// Verify Paystack server-to-server and settle once. Client return URL alone is never trusted.
app.post('/api/rides/:id/payment/verify', async (req, res) => {
  const rideId = Number.parseInt(req.params.id, 10);
  const reference = String(req.body.reference || '').trim();
  if (!Number.isInteger(rideId) || !reference) return res.status(422).json({ success: false, message: 'Ride ID and payment reference are required.' });
  if (!process.env.PAYSTACK_SECRET_KEY) return res.status(503).json({ success: false, message: 'Online payments are not configured.' });
  const client = await pool.connect();
  try {
    const provider = await axios.get(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` } });
    const payment = provider.data?.data;
    await client.query('BEGIN');
    const rideResult = await client.query('SELECT * FROM rides WHERE id = $1 FOR UPDATE', [rideId]);
    const ride = rideResult.rows[0];
    if (!ride || Number(ride.customer_id) !== Number(req.user.id)) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Ride not found.' }); }
    const txResult = await client.query(`SELECT t.*, w.user_id FROM transactions t JOIN wallets w ON w.id = t.wallet_id
      WHERE t.payment_provider = 'paystack' AND t.payment_reference = $1 AND t.type = 'RIDE_PAYMENT' FOR UPDATE`, [reference]);
    const tx = txResult.rows[0];
    if (!tx || Number(tx.user_id) !== Number(req.user.id) || !String(tx.description || '').includes(`#${rideId}`)) { await client.query('ROLLBACK'); return res.status(403).json({ success: false, message: 'Payment reference does not belong to this ride.' }); }
    if (ride.payment_status === 'PAID') { await client.query('COMMIT'); return res.json({ success: true, paymentStatus: 'PAID', message: 'Ride is already settled. No additional driver credit was made.' }); }
    if (tx.status !== 'PENDING' || !payment || payment.status !== 'success' || payment.currency !== 'NGN' || Number(payment.amount) !== Math.round(Number(ride.fare) * 100) || String(payment.reference) !== reference) {
      await client.query('ROLLBACK'); return res.status(400).json({ success: false, message: 'Payment is not successful or does not match the ride fare.' });
    }
    if (ride.status !== 'COMPLETED' || !['CARD', 'BANK_TRANSFER'].includes(ride.payment_method) || !ride.driver_id) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'This ride cannot be settled through online payment until it is completed and has an assigned driver.' }); }
    const amounts = ridePaymentAmounts(ride.fare);
    const driverWallet = await ensureFagaWallet(client, ride.driver_id);
    await client.query('UPDATE wallets SET balance = balance + $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [amounts.driverNet, driverWallet.id]);
    await client.query(`INSERT INTO transactions (wallet_id, amount, type, status, description, payment_provider, payment_reference)
      VALUES ($1, $2, 'RIDE_EARNING', 'COMPLETED', $3, 'paystack', $4)`, [driverWallet.id, amounts.driverNet, `Net earnings for FAGA ride #${rideId}`, `${reference}-driver`]);
    await client.query(`INSERT INTO transactions (wallet_id, amount, type, status, description, payment_provider, payment_reference)
      VALUES (NULL, $1, 'RIDE_COMMISSION', 'COMPLETED', $2, 'paystack', $3)`, [amounts.commission, `10% commission for FAGA ride #${rideId}`, `${reference}-commission`]);
    await client.query("UPDATE transactions SET status = 'COMPLETED' WHERE id = $1", [tx.id]);
    await client.query(`UPDATE rides SET payment_status = 'PAID', payment_reference = $1, commission_amount = $2,
      driver_net_amount = $3, payment_completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $4`, [reference, amounts.commission, amounts.driverNet, rideId]);
    await client.query('COMMIT');
    return res.json({ success: true, paymentStatus: 'PAID', reference, fare: amounts.fare, commission: amounts.commission, driverNet: amounts.driverNet, message: 'Ride payment verified successfully.' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('FAGA ride payment verification error:', error.response?.data || error.message);
    return res.status(502).json({ success: false, message: 'Unable to verify ride payment with Paystack.' });
  } finally { client.release(); }
});

// Cash must be confirmed independently by the customer and assigned driver.
app.post('/api/rides/:id/payment/cash-confirmation', async (req, res) => {
  const rideId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(rideId)) return res.status(422).json({ success: false, message: 'Invalid ride ID.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('SELECT * FROM rides WHERE id = $1 FOR UPDATE', [rideId]);
    const ride = result.rows[0];
    if (!ride) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Ride not found.' }); }
    if (ride.payment_method !== 'CASH') { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'This ride is not a cash payment.' }); }
    if (!ride.driver_id) { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'A driver must be assigned before confirming cash.' }); }
    if (ride.status !== 'COMPLETED') { await client.query('ROLLBACK'); return res.status(409).json({ success: false, message: 'Cash can be confirmed after the ride is completed.' }); }
    let column;
    if (Number(ride.customer_id) === Number(req.user.id)) column = 'customer_cash_confirmed';
    else if (Number(ride.driver_id) === Number(req.user.id) && ['rider', 'driver'].includes(String(req.user.role).toLowerCase())) column = 'driver_cash_confirmed';
    else { await client.query('ROLLBACK'); return res.status(403).json({ success: false, message: 'Only this ride customer or assigned driver can confirm cash.' }); }
    if (ride.payment_status === 'PAID') { await client.query('COMMIT'); return res.json({ success: true, paymentStatus: 'PAID', message: 'Cash payment is already confirmed.' }); }
    await client.query(`UPDATE rides SET ${column} = TRUE, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [rideId]);
    const refreshed = await client.query('SELECT * FROM rides WHERE id = $1', [rideId]);
    const updated = refreshed.rows[0];
    let paymentStatus = 'AWAITING_CONFIRMATION';
    if (updated.customer_cash_confirmed && updated.driver_cash_confirmed) {
      const amounts = ridePaymentAmounts(updated.fare);
      const driverWallet = await ensureFagaWallet(client, updated.driver_id);
      // Cash was handed directly to the driver, so deduct FAGA's 10% commission
      // from the driver's FAGA wallet balance (a negative balance records commission owed).
      await client.query('UPDATE wallets SET balance = balance - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [amounts.commission, driverWallet.id]);
      await client.query(`INSERT INTO transactions (wallet_id, amount, type, status, description)
        VALUES ($1, $2, 'RIDE_COMMISSION', 'COMPLETED', $3)`, [driverWallet.id, -amounts.commission, `10% cash ride commission deducted for FAGA ride #${rideId}`]);
      await client.query(`INSERT INTO transactions (wallet_id, amount, type, status, description)
        VALUES (NULL, $1, 'RIDE_COMMISSION_REVENUE', 'COMPLETED', $2)`, [amounts.commission, `FAGA commission revenue for cash ride #${rideId}; driver net after commission: NGN ${amounts.driverNet.toFixed(2)}`]);
      await client.query(`UPDATE rides SET payment_status = 'PAID', commission_amount = $1, driver_net_amount = $2,
        payment_completed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $3`, [amounts.commission, amounts.driverNet, rideId]);
      paymentStatus = 'PAID';
    }
    await client.query('COMMIT');
    return res.json({ success: true, paymentStatus, customerCashConfirmed: Boolean(updated.customer_cash_confirmed || column === 'customer_cash_confirmed'), driverCashConfirmed: Boolean(updated.driver_cash_confirmed || column === 'driver_cash_confirmed'), message: paymentStatus === 'PAID' ? 'Both parties confirmed cash payment.' : 'Your confirmation is saved. Waiting for the other party to confirm.' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('FAGA cash confirmation error:', error.message);
    return res.status(500).json({ success: false, message: 'Unable to save cash confirmation.' });
  } finally { client.release(); }
});

app.get(
  '/api/finance/wallet',
  async (req, res) => {

    try {

      const walletResult =
        await pool.query(
          `
          INSERT INTO wallets (
            user_id,
            balance
          )
          VALUES ($1, 0.00)
          ON CONFLICT (user_id)
          DO UPDATE SET user_id = EXCLUDED.user_id
          RETURNING id, balance
          `,
          [req.user.id]
        );


      const wallet =
        walletResult.rows[0];


      const transactionsResult =
        await pool.query(
          `
          SELECT

            id,

            amount,

            type,

            status,

            description,

            payment_provider
              AS "paymentProvider",

            payment_reference
              AS "paymentReference",

            created_at
              AS "createdAt"

          FROM transactions

          WHERE wallet_id = $1

          ORDER BY
            created_at DESC

          LIMIT 20
          `,
          [wallet.id]
        );


      return res.json({

        success: true,

        balance:
          Number(wallet.balance),

        transactions:
          transactionsResult.rows

      });

    } catch (error) {

      console.error(
        'Wallet retrieval error:',
        error
      );

      return res.status(500).json({
        error:
          'Unable to retrieve wallet information.'
      });
    }
  }
);


// ------------------------------------------
// INITIALIZE PAYSTACK DEPOSIT
// ------------------------------------------

app.post(
  '/api/finance/deposit',
  async (req, res) => {

    const amountInput = req.body?.amount;
    const amountText = String(amountInput ?? '').trim();
    const amount = Number(amountText);

    if (
      !/^\d+(?:\.\d{1,2})?$/.test(amountText) ||
      !Number.isFinite(amount) ||
      amount < 100 ||
      amount > 9999999999.99 ||
      !Number.isSafeInteger(Math.round(amount * 100))
    ) {
      return res.status(400).json({
        error: 'Enter a valid wallet funding amount of at least NGN 100, with no more than two decimal places.'
      });
    }


    if (
      !process.env.PAYSTACK_SECRET_KEY
    ) {

      return res.status(500).json({
        error:
          'Payment provider is not configured.'
      });
    }


    const client =
      await pool.connect();


    try {

      const userResult =
        await client.query(
          `
          SELECT
            id,
            name,
            email

          FROM users

          WHERE id = $1
          `,
          [req.user.id]
        );


      if (
        userResult.rows.length === 0
      ) {

        return res.status(404).json({
          error:
            'Customer account not found.'
        });
      }


      const user =
        userResult.rows[0];


      const walletResult =
        await client.query(
          `
          INSERT INTO wallets (
            user_id,
            balance
          )
          VALUES ($1, 0.00)
          ON CONFLICT (user_id)
          DO UPDATE SET user_id = EXCLUDED.user_id
          RETURNING id
          `,
          [req.user.id]
        );


      const walletId =
        walletResult.rows[0].id;


      const amountInKobo =
        Math.round(
          amount * 100
        );


      const reference =
        `FAGA-WALLET-${req.user.id}-${Date.now()}-${crypto.randomUUID()}`;


      const transactionResult =
        await client.query(
          `
          INSERT INTO transactions (

            wallet_id,

            amount,

            type,

            status,

            description,

            payment_provider,

            payment_reference

          )

          VALUES (
            $1,
            $2,
            'DEPOSIT',
            'PENDING',
            $3,
            'paystack',
            $4
          )

          RETURNING

            id,

            amount,

            type,

            status,

            description,

            payment_provider
              AS "paymentProvider",

            payment_reference
              AS "paymentReference",

            created_at
              AS "createdAt"
          `,
          [
            walletId,

            amount,

            'FAGA Wallet Funding via Paystack',

            reference
          ]
        );


      try {

        const paystackResponse =
          await axios.post(
            'https://api.paystack.co/transaction/initialize',

            {
              email:
                user.email,

              amount:
                amountInKobo,

              reference,

              callback_url:
                process.env.PAYSTACK_WALLET_CALLBACK_URL,

              metadata: {

                userId:
                  req.user.id,

                walletId,

                transactionId:
                  transactionResult.rows[0].id,

                amount

              }
            },

            {
              headers: {

                Authorization:
                  `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,

                'Content-Type':
                  'application/json'

              },

              timeout:
                15000
            }
          );


        if (
          !paystackResponse.data ||
          !paystackResponse.data.status ||
          !paystackResponse.data.data ||
          String(paystackResponse.data.data.reference || '') !== reference ||
          !paystackResponse.data.data.authorization_url ||
          !paystackResponse.data.data.access_code
        ) {
          throw new Error(
            paystackResponse.data?.message ||
            'Paystack returned an invalid or mismatched payment session.'
          );
        }


        return res.status(201).json({

          success: true,

          message:
            'Payment initialized successfully.',

          authorizationUrl:
            paystackResponse.data.data.authorization_url,

          accessCode:
            paystackResponse.data.data.access_code,

          reference:
            paystackResponse.data.data.reference,

          transaction:
            transactionResult.rows[0]

        });

      } catch (paystackError) {

        // Keep the transaction PENDING when Paystack initialization
        // cannot be confirmed. A timeout or network error does not
        // prove that Paystack failed to create the checkout session.
        // The payment reference remains available for reconciliation.


        console.error(
          'Paystack initialization error:',
          paystackError.response?.data ||
          paystackError.message
        );


        return res.status(502).json({
          error:
            paystackError.response?.data?.message ||
            'Unable to initialize Paystack payment.'
        });
      }

    } catch (error) {

      console.error(
        'Wallet funding initialization error:',
        error
      );

      return res.status(500).json({
        error:
          'Unable to initialize wallet funding.'
      });

    } finally {

      client.release();

    }
  }
);


// ------------------------------------------
// ------------------------------------------
// PAYSTACK WALLET MOBILE RETURN
// This route only redirects to the app.
// Wallet settlement remains in the authenticated verification endpoint.
// ------------------------------------------

app.get('/payments/wallet/callback', (req, res) => {
  const reference = String(req.query.reference || req.query.trxref || '').trim();
  const mobileReturnUrl = new URL('faga://wallet/payment-return');

  if (/^[A-Za-z0-9_-]{1,128}$/.test(reference)) {
    mobileReturnUrl.searchParams.set('reference', reference);
  }

  if (typeof req.query.status === 'string') {
    mobileReturnUrl.searchParams.set('status', req.query.status.slice(0, 40));
  }

  return res.redirect(302, mobileReturnUrl.toString());
});

// ------------------------------------------
// // VERIFY PAYSTACK DEPOSIT
// ------------------------------------------

app.get(
  '/api/finance/deposit/verify/:reference',

  async (req, res) => {

    const {
      reference
    } = req.params;


    if (!reference) {

      return res.status(400).json({
        error:
          'Payment reference is required.'
      });
    }


    if (
      !process.env.PAYSTACK_SECRET_KEY
    ) {

      return res.status(500).json({
        error:
          'Payment provider is not configured.'
      });
    }


    try {

      const paystackResponse =
        await axios.get(
          `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,

          {
            headers: {

              Authorization:
                `Bearer ${process.env.PAYSTACK_SECRET_KEY}`

            },

            timeout:
              15000
          }
        );


      const payment =
        paystackResponse.data?.data;


      if (!payment) {

        return res.status(502).json({
          error:
            'Invalid response from payment provider.'
        });
      }


      const transactionResult =
        await pool.query(
          `
          SELECT

            t.id,

            t.wallet_id
              AS "walletId",

            t.amount,

            t.status,

            t.payment_reference
              AS "paymentReference",

            w.user_id
              AS "userId"

          FROM transactions t

          INNER JOIN wallets w
            ON w.id = t.wallet_id

          WHERE
            t.payment_provider = 'paystack'

            AND t.type = 'DEPOSIT'

            AND t.payment_reference = $1
          `,
          [reference]
        );


      if (
        transactionResult.rows.length === 0
      ) {

        return res.status(404).json({
          error:
            'FAGA payment transaction not found.'
        });
      }


      const transaction =
        transactionResult.rows[0];


      if (
        Number(transaction.userId) !==
        Number(req.user.id)
      ) {

        return res.status(403).json({
          error:
            'You are not authorized to verify this payment.'
        });
      }


      if (
        String(payment.reference || '') !== String(reference)
      ) {
        return res.status(400).json({
          error: 'Paystack payment reference does not match the FAGA transaction.'
        });
      }

      const expectedAmountInKobo =
        Math.round(
          Number(transaction.amount) *
          100
        );


      if (
        payment.currency !== 'NGN' ||
        Number(payment.amount) !==
          expectedAmountInKobo
      ) {

        return res.status(400).json({
          error:
            'Payment amount or currency does not match the FAGA transaction.'
        });
      }


      if (
        payment.status !== 'success'
      ) {

        const terminalFailureStatuses = [
          'failed',
          'abandoned'
        ];

        if (
          terminalFailureStatuses.includes(
            String(payment.status || '').toLowerCase()
          )
        ) {

          await pool.query(
            `
            UPDATE transactions

            SET
              status = 'FAILED'

            WHERE
              id = $1

              AND status = 'PENDING'
            `,
            [transaction.id]
          );

          return res.status(400).json({

            success: false,

            error:
              'Payment was not successful.',

            paymentStatus:
              payment.status,

            status:
              'FAILED'

          });
        }

        // Preserve PENDING for ongoing or unfamiliar statuses.
        // An inconclusive verification must never close a payment.

        return res.status(202).json({

          success: false,

          message:
            'Payment verification is still pending. Please try again shortly.',

          paymentStatus:
            payment.status || 'unknown',

          status:
            'PENDING',

          reference

        });
      }


      const settlement =
        await fagaSettlePaystackPayment(payment);

      if (
        settlement !== 'WALLET_DEPOSIT' &&
        settlement !== 'ALREADY_SETTLED'
      ) {
        throw new Error(
          `Unexpected wallet deposit settlement result: ${settlement}`
        );
      }

      return res.json({
        success: true,
        message: settlement === 'WALLET_DEPOSIT'
          ? 'Payment verified and wallet funded successfully.'
          : 'Payment was already verified and wallet credited.',
        reference,
        status: 'COMPLETED',
        alreadySettled: settlement === 'ALREADY_SETTLED',
        transaction: {
          id: transaction.id,
          amount: Number(transaction.amount),
          type: 'DEPOSIT',
          status: 'COMPLETED',
          paymentReference: reference
        }
      });

    } catch (error) {

      console.error(
        'Paystack verification error:',
        error.response?.data ||
        error.message
      );

      return res.status(502).json({
        error:
          error.response?.data?.message ||
          'Unable to verify payment with Paystack.'
      });
    }
  }
);


// ==================================================
// SELLER APPLICATION MANAGEMENT
// ==================================================

// ------------------------------------------
// SUBMIT SELLER APPLICATION
// ------------------------------------------

app.post(
  '/api/seller-applications',
  async (req, res) => {

    const {
      storeName,
      businessAddress
    } = req.body;


    if (
      !storeName ||
      !businessAddress
    ) {

      return res.status(400).json({
        error:
          'Store name and business address are required parameters.'
      });
    }


    try {

      const result =
        await pool.query(
          `
          INSERT INTO seller_applications (
            user_id,
            store_name,
            business_address
          )

          VALUES (
            $1,
            $2,
            $3
          )

          RETURNING

            id,

            user_id
              AS "userId",

            store_name
              AS "storeName",

            status,

            created_at
              AS "createdAt"
          `,
          [
            req.user.id,
            storeName,
            businessAddress
          ]
        );


      return res.status(201).json(
        result.rows[0]
      );

    } catch (error) {

      console.error(
        'Seller application error:',
        error
      );

      return res.status(400).json({
        error:
          'You have already submitted an active seller application.'
      });
    }
  }
);


// ------------------------------------------
// GET MY SELLER APPLICATION
// ------------------------------------------

app.get(
  '/api/seller-applications/me',
  async (req, res) => {

    try {

      const result =
        await pool.query(
          `
          SELECT

            id,

            store_name
              AS "storeName",

            business_address
              AS "businessAddress",

            status,

            created_at
              AS "createdAt"

          FROM seller_applications

          WHERE user_id = $1

          ORDER BY
            created_at DESC

          LIMIT 1
          `,
          [req.user.id]
        );


      if (
        result.rows.length === 0
      ) {

        return res.status(404).json({
          message:
            'No seller application profiles found.'
        });
      }


      return res.json(
        result.rows[0]
      );

    } catch (error) {

      return res.status(500).json({
        error:
          error.message
      });
    }
  }
);


// ------------------------------------------
// ADMIN: LIST SELLER APPLICATIONS
// ------------------------------------------

app.get(
  '/api/admin/seller-applications',

  authorizeRoles('admin', 'super_admin'),

  async (req, res) => {

    try {

      const result =
        await pool.query(
          `
          SELECT

            id,

            user_id
              AS "userId",

            store_name
              AS "storeName",

            business_address
              AS "businessAddress",

            status,

            created_at
              AS "createdAt"

          FROM seller_applications

          ORDER BY
            created_at DESC
          `
        );


      return res.json(
        result.rows
      );

    } catch (error) {

      return res.status(500).json({
        error:
          error.message
      });
    }
  }
);


// ------------------------------------------
// ADMIN: APPROVE SELLER
// ------------------------------------------

app.post(
  '/api/admin/seller-applications/:id/approve',

  authorizeRoles('admin', 'super_admin'),

  async (req, res) => {

    const applicationId =
      Number.parseInt(
        req.params.id,
        10
      );


    const client =
      await pool.connect();


    try {

      await client.query(
        'BEGIN'
      );


      const appUpdate =
        await client.query(
          `
          UPDATE seller_applications

          SET
            status = 'approved'

          WHERE id = $1

          RETURNING

            user_id,
            store_name,
            business_address
          `,
          [applicationId]
        );


      if (
        appUpdate.rows.length === 0
      ) {

        await client.query(
          'ROLLBACK'
        );

        return res.status(404).json({
          error:
            'Seller application entry not found.'
        });
      }


      const application =
        appUpdate.rows[0];


      await client.query(
        `
        UPDATE users

        SET

          role = 'seller',

          updated_at =
            CURRENT_TIMESTAMP

        WHERE id = $1
        `,
        [
          application.user_id
        ]
      );


      await client.query(
        `
        INSERT INTO seller_profiles (
          user_id,
          store_name,
          business_address
        )

        VALUES (
          $1,
          $2,
          $3
        )

        ON CONFLICT (
          user_id
        )

        DO NOTHING
        `,
        [
          application.user_id,
          application.store_name,
          application.business_address
        ]
      );


      await client.query(
        'COMMIT'
      );


      return res.json({

        success: true,

        message:
          'Seller application approved. User profile role successfully elevated to seller.'

      });

    } catch (error) {

      await client.query(
        'ROLLBACK'
      );

      console.error(
        'Seller approval error:',
        error
      );

      return res.status(500).json({
        error:
          error.message
      });

    } finally {

      client.release();

    }
  }
);


// ==================================================
// JOB BOARD
// ==================================================

// ------------------------------------------
// PUBLIC JOB LIST
// ------------------------------------------

app.get(
  '/api/jobs',
  async (req, res) => {

    try {

      const result =
        await pool.query(
          `
          SELECT
            id,
            title,
            description,
            status,
            category,
            location,
            employment_type AS "employmentType",
            salary_min AS "salaryMin",
            salary_max AS "salaryMax",
            application_deadline AS "applicationDeadline",
            created_at AS "createdAt"
          FROM jobs
          WHERE status = 'open'
            AND (application_deadline IS NULL OR application_deadline >= CURRENT_TIMESTAMP)
          ORDER BY created_at DESC
          `
        );


      return res.json(
        result.rows
      );

    } catch (error) {

      console.error('Public job query failed:', error.message);
      return res.status(500).json({ success: false, message: 'Unable to load job information right now.' });
    }
  }
);


// ------------------------------------------
// PUBLIC SINGLE JOB
// ------------------------------------------

app.get(
  '/api/jobs/:id',
  async (req, res) => {

    if (!/^[1-9]\d*$/.test(String(req.params.id || ''))) {
      return res.status(422).json({ error: 'Invalid job ID.' });
    }
    const jobId = Number(req.params.id);

    if (!Number.isSafeInteger(jobId) || jobId <= 0) {

      return res.status(422).json({
        error:
          'Invalid job ID.'
      });
    }


    try {

      const result =
        await pool.query(
          `
          SELECT
            id,
            title,
            description,
            status,
            category,
            location,
            employment_type AS "employmentType",
            salary_min AS "salaryMin",
            salary_max AS "salaryMax",
            application_deadline AS "applicationDeadline",
            created_at AS "createdAt"
          FROM jobs
          WHERE id = $1
            AND status = 'open'
            AND (application_deadline IS NULL OR application_deadline >= CURRENT_TIMESTAMP)
          `,
          [jobId]
        );


      if (
        result.rows.length === 0
      ) {

        return res.status(404).json({
          message:
            'Requested job posting profile not found.'
        });
      }


      return res.json(
        result.rows[0]
      );

    } catch (error) {

      console.error('Public job query failed:', error.message);
      return res.status(500).json({ success: false, message: 'Unable to load job information right now.' });
    }
  }
);


// ------------------------------------------
// ADMIN: CREATE JOB
// ------------------------------------------

app.post(
  '/api/jobs',
  authorizeRoles('admin'),
  async (req, res) => {

    const {
      title,
      description
    } = req.body;


    if (
      !title ||
      !description
    ) {

      return res.status(400).json({
        error:
          'Job title and description are required.'
      });
    }


    try {

      const result =
        await pool.query(
          `
          INSERT INTO jobs (
            title,
            description
          )

          VALUES (
            $1,
            $2
          )

          RETURNING

            id,
            title,
            description,
            status,

            created_at
              AS "createdAt"
          `,
          [
            title,
            description
          ]
        );


      return res.status(201).json(
        result.rows[0]
      );

    } catch (error) {

      return res.status(500).json({
        error:
          error.message
      });
    }
  }
);


// ------------------------------------------
// ADMIN: CLOSE JOB
// ------------------------------------------

app.patch(
  '/api/jobs/:id/close',
  authorizeRoles('admin'),
  async (req, res) => {

    const jobId =
      Number.parseInt(
        req.params.id,
        10
      );


    if (
      !Number.isInteger(jobId)
    ) {

      return res.status(422).json({
        error:
          'Invalid job ID.'
      });
    }


    try {

      const result =
        await pool.query(
          `
          UPDATE jobs

          SET
            status = 'closed'

          WHERE id = $1

          RETURNING
            id,
            title,
            status
          `,
          [jobId]
        );


      if (
        result.rows.length === 0
      ) {

        return res.status(404).json({
          error:
            'Target job item reference not found.'
        });
      }


      return res.json({

        success: true,

        message:
          'Job entry marked closed successfully.',

        job:
          result.rows[0]

      });

    } catch (error) {

      return res.status(500).json({
        error:
          error.message
      });
    }
  }
);

// =========================================================
// FAGA JOB PROVIDER API
// =========================================================

// ---------------------------------------------------------
// JOB PROVIDER: APPLY
// ---------------------------------------------------------

app.post(
  '/api/job-provider/applications',
  async (req, res) => {

    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required.'
      });
    }

    const {
      businessName,
      businessDescription = '',
      businessAddress,
      phone = ''
    } = req.body;

    if (
      typeof businessName !== 'string' ||
      !businessName.trim()
    ) {
      return res.status(422).json({
        success: false,
        message: 'Business name is required.'
      });
    }

    if (
      typeof businessAddress !== 'string' ||
      !businessAddress.trim()
    ) {
      return res.status(422).json({
        success: false,
        message: 'Business address is required.'
      });
    }

    try {

      const existing = await pool.query(
        `
        SELECT
          id,
          status
        FROM job_provider_applications
        WHERE user_id = $1
        LIMIT 1
        `,
        [req.user.id]
      );

      if (existing.rows.length) {

        return res.status(409).json({
          success: false,
          message: 'You already have a job provider application.',
          application: existing.rows[0]
        });

      }

      const result = await pool.query(
        `
        INSERT INTO job_provider_applications (
          user_id,
          business_name,
          business_description,
          business_address,
          phone
        )
        VALUES ($1, $2, $3, $4, $5)
        RETURNING
          id,
          user_id AS "userId",
          business_name AS "businessName",
          business_description AS "businessDescription",
          business_address AS "businessAddress",
          phone,
          status,
          created_at AS "createdAt"
        `,
        [
          req.user.id,
          businessName.trim(),
          businessDescription.trim(),
          businessAddress.trim(),
          phone.trim()
        ]
      );

      return res.status(201).json({
        success: true,
        message: 'Job provider application submitted successfully.',
        application: result.rows[0]
      });

    } catch (error) {

      console.error(
        'Job provider application error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to submit job provider application.'
      });
    }
  }
);


// ---------------------------------------------------------
// JOB PROVIDER: MY APPLICATION
// ---------------------------------------------------------

app.get(
  '/api/job-provider/applications/me',
  async (req, res) => {

    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required.'
      });
    }

    try {

      const result = await pool.query(
        `
        SELECT
          id,
          user_id AS "userId",
          business_name AS "businessName",
          business_description AS "businessDescription",
          business_address AS "businessAddress",
          phone,
          status,
          rejection_reason AS "rejectionReason",
          reviewed_at AS "reviewedAt",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM job_provider_applications
        WHERE user_id = $1
        LIMIT 1
        `,
        [req.user.id]
      );

      if (!result.rows.length) {
        return res.status(404).json({
          success: false,
          message: 'No job provider application found.'
        });
      }

      return res.json({
        success: true,
        application: result.rows[0]
      });

    } catch (error) {

      console.error(
        'Get job provider application error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to retrieve job provider application.'
      });
    }
  }
);


// ---------------------------------------------------------
// ADMIN: LIST JOB PROVIDER APPLICATIONS
// ---------------------------------------------------------

app.get(
  '/api/admin/job-provider/applications',
  authorizeRoles('admin', 'super_admin'),
  async (req, res) => {

    try {

      const result = await pool.query(
        `
        SELECT
          a.id,
          a.user_id AS "userId",
          u.name,
          u.email,
          a.business_name AS "businessName",
          a.business_description AS "businessDescription",
          a.business_address AS "businessAddress",
          a.phone,
          a.status,
          a.rejection_reason AS "rejectionReason",
          a.created_at AS "createdAt"
        FROM job_provider_applications a
        INNER JOIN users u
          ON u.id = a.user_id
        ORDER BY a.created_at DESC
        `
      );

      return res.json({
        success: true,
        applications: result.rows
      });

    } catch (error) {

      console.error(
        'Admin job provider applications error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to retrieve job provider applications.'
      });
    }
  }
);


// ---------------------------------------------------------
// ADMIN: APPROVE JOB PROVIDER
// ---------------------------------------------------------

app.post(
  '/api/admin/job-provider/applications/:id/approve',
  authorizeRoles('admin', 'super_admin'),
  async (req, res) => {

    const applicationId = Number.parseInt(
      req.params.id,
      10
    );

    if (!Number.isInteger(applicationId)) {
      return res.status(422).json({
        success: false,
        message: 'Invalid application ID.'
      });
    }

    const client = await pool.connect();

    try {

      await client.query('BEGIN');

      const application = await client.query(
        `
        SELECT
          id,
          user_id,
          business_name,
          business_description,
          business_address,
          phone,
          status
        FROM job_provider_applications
        WHERE id = $1
        FOR UPDATE
        `,
        [applicationId]
      );

      if (!application.rows.length) {

        await client.query('ROLLBACK');

        return res.status(404).json({
          success: false,
          message: 'Job provider application not found.'
        });
      }

      const provider = application.rows[0];

      if (provider.status === 'approved') {

        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          message: 'Job provider application is already approved.'
        });
      }

      await client.query(
        `
        UPDATE job_provider_applications
        SET
          status = 'approved',
          reviewed_by = $1,
          reviewed_at = CURRENT_TIMESTAMP,
          rejection_reason = NULL,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
        `,
        [
          req.user.id,
          applicationId
        ]
      );

      await client.query(
        `
        UPDATE users
        SET
          role = 'job_provider',
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        `,
        [provider.user_id]
      );

      await client.query(
        `
        INSERT INTO job_provider_profiles (
          user_id,
          business_name,
          business_description,
          business_address,
          phone,
          is_verified
        )
        VALUES ($1, $2, $3, $4, $5, TRUE)
        ON CONFLICT (user_id)
        DO UPDATE SET
          business_name = EXCLUDED.business_name,
          business_description = EXCLUDED.business_description,
          business_address = EXCLUDED.business_address,
          phone = EXCLUDED.phone,
          is_verified = TRUE,
          updated_at = CURRENT_TIMESTAMP
        `,
        [
          provider.user_id,
          provider.business_name,
          provider.business_description,
          provider.business_address,
          provider.phone
        ]
      );

      await client.query('COMMIT');

      return res.json({
        success: true,
        message: 'Job provider approved successfully.'
      });

    } catch (error) {

      await client.query('ROLLBACK');

      console.error(
        'Approve job provider error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to approve job provider.'
      });

    } finally {

      client.release();

    }
  }
);


// ---------------------------------------------------------
// ADMIN: REJECT JOB PROVIDER
// ---------------------------------------------------------

app.post(
  '/api/admin/job-provider/applications/:id/reject',
  authorizeRoles('admin', 'super_admin'),
  async (req, res) => {

    const applicationId = Number.parseInt(
      req.params.id,
      10
    );

    const rejectionReason =
      typeof req.body.rejectionReason === 'string'
        ? req.body.rejectionReason.trim()
        : '';

    if (!Number.isInteger(applicationId)) {
      return res.status(422).json({
        success: false,
        message: 'Invalid application ID.'
      });
    }

    try {

      const result = await pool.query(
        `
        UPDATE job_provider_applications
        SET
          status = 'rejected',
          reviewed_by = $1,
          reviewed_at = CURRENT_TIMESTAMP,
          rejection_reason = $2,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $3
        RETURNING
          id,
          status,
          rejection_reason AS "rejectionReason"
        `,
        [
          req.user.id,
          rejectionReason || null,
          applicationId
        ]
      );

      if (!result.rows.length) {
        return res.status(404).json({
          success: false,
          message: 'Job provider application not found.'
        });
      }

      return res.json({
        success: true,
        message: 'Job provider application rejected.',
        application: result.rows[0]
      });

    } catch (error) {

      console.error(
        'Reject job provider error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to reject job provider application.'
      });
    }
  }
);

// =========================================================
// JOB PROVIDER JOB MANAGEMENT
// =========================================================

// ---------------------------------------------------------
// ADMIN: REVIEW VACANCIES SUBMITTED BY COMPANIES
// ---------------------------------------------------------

app.get(
  '/api/admin/jobs/pending',
  authorizeRoles('admin', 'super_admin'),
  async (req, res) => {
    try {
      const result = await pool.query(`
        SELECT
          j.id, j.provider_id AS "providerId", j.title, j.description,
          j.category, j.location, j.employment_type AS "employmentType",
          j.salary_min AS "salaryMin", j.salary_max AS "salaryMax",
          j.application_deadline AS "applicationDeadline", j.status,
          j.created_at AS "createdAt", u.name AS "companyContactName",
          u.email AS "companyContactEmail",
          p.business_name AS "companyName", p.business_address AS "companyAddress",
          p.phone AS "companyPhone"
        FROM jobs j
        LEFT JOIN users u ON u.id = j.provider_id
        LEFT JOIN job_provider_profiles p ON p.user_id = j.provider_id
        WHERE j.status = 'pending_review'
        ORDER BY j.created_at ASC
      `);
      return res.json({ success: true, jobs: result.rows });
    } catch (error) {
      console.error('Admin pending vacancies query failed:', error);
      return res.status(500).json({ success: false, message: 'Unable to load vacancies for review.' });
    }
  }
);

app.post(
  '/api/admin/jobs/:id/approve',
  authorizeRoles('admin', 'super_admin'),
  async (req, res) => {
    const jobId = Number(req.params.id);
    if (!Number.isSafeInteger(jobId) || jobId <= 0) {
      return res.status(422).json({ success: false, message: 'Invalid vacancy ID.' });
    }
    try {
      const result = await pool.query(`
        UPDATE jobs
        SET status = 'open', reviewed_by = $1, reviewed_at = CURRENT_TIMESTAMP,
            rejection_reason = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE id = $2 AND status = 'pending_review'
        RETURNING id, title, status, reviewed_at AS "reviewedAt"
      `, [req.user.id, jobId]);
      if (!result.rows.length) {
        const exists = await pool.query('SELECT id, status FROM jobs WHERE id = $1', [jobId]);
        if (!exists.rows.length) return res.status(404).json({ success: false, message: 'Vacancy not found.' });
        return res.status(409).json({ success: false, message: `Vacancy cannot be approved from status: ${exists.rows[0].status}.` });
      }
      return res.json({ success: true, message: 'Vacancy approved and published.', job: result.rows[0] });
    } catch (error) {
      console.error('Admin vacancy approval failed:', error);
      return res.status(500).json({ success: false, message: 'Unable to approve vacancy.' });
    }
  }
);

app.post(
  '/api/admin/jobs/:id/reject',
  authorizeRoles('admin', 'super_admin'),
  async (req, res) => {
    const jobId = Number(req.params.id);
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim().slice(0, 2000) : '';
    if (!Number.isSafeInteger(jobId) || jobId <= 0) {
      return res.status(422).json({ success: false, message: 'Invalid vacancy ID.' });
    }
    if (!reason) return res.status(422).json({ success: false, message: 'A rejection reason is required.' });
    try {
      const result = await pool.query(`
        UPDATE jobs
        SET status = 'rejected', reviewed_by = $1, reviewed_at = CURRENT_TIMESTAMP,
            rejection_reason = $2, updated_at = CURRENT_TIMESTAMP
        WHERE id = $3 AND status = 'pending_review'
        RETURNING id, title, status, rejection_reason AS "rejectionReason"
      `, [req.user.id, reason, jobId]);
      if (!result.rows.length) {
        const exists = await pool.query('SELECT id, status FROM jobs WHERE id = $1', [jobId]);
        if (!exists.rows.length) return res.status(404).json({ success: false, message: 'Vacancy not found.' });
        return res.status(409).json({ success: false, message: `Vacancy cannot be rejected from status: ${exists.rows[0].status}.` });
      }
      return res.json({ success: true, message: 'Vacancy rejected with feedback recorded.', job: result.rows[0] });
    } catch (error) {
      console.error('Admin vacancy rejection failed:', error);
      return res.status(500).json({ success: false, message: 'Unable to reject vacancy.' });
    }
  }
);

// ---------------------------------------------------------
// PROVIDER: CREATE JOB
// ---------------------------------------------------------

app.post(
  '/api/job-provider/jobs',
  authorizeRoles('job_provider'),
  async (req, res) => {

    const {
      title,
      description,
      category = '',
      location = '',
      employmentType = '',
      salaryMin = null,
      salaryMax = null,
      applicationDeadline = null
    } = req.body;

    if (
      typeof title !== 'string' ||
      !title.trim()
    ) {
      return res.status(422).json({
        success: false,
        message: 'Job title is required.'
      });
    }

    if (
      typeof description !== 'string' ||
      !description.trim()
    ) {
      return res.status(422).json({
        success: false,
        message: 'Job description is required.'
      });
    }

    try {

      const result = await pool.query(
        `
        INSERT INTO jobs (
          provider_id,
          title,
          description,
          category,
          location,
          employment_type,
          salary_min,
          salary_max,
          application_deadline,
          status
        )
        VALUES (
          $1,
          $2,
          $3,
          $4,
          $5,
          $6,
          $7,
          $8,
          $9,
          'pending_review'
        )
        RETURNING
          id,
          provider_id AS "providerId",
          title,
          description,
          category,
          location,
          employment_type AS "employmentType",
          salary_min AS "salaryMin",
          salary_max AS "salaryMax",
          application_deadline AS "applicationDeadline",
          status,
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        `,
        [
          req.user.id,
          title.trim(),
          description.trim(),
          String(category || '').trim(),
          String(location || '').trim(),
          String(employmentType || '').trim(),
          salaryMin,
          salaryMax,
          applicationDeadline || null
        ]
      );

      return res.status(201).json({
        success: true,
        message: 'Vacancy submitted for admin review. It will appear publicly after approval.',
        job: result.rows[0]
      });

    } catch (error) {

      console.error(
        'Job provider create job error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to create job.'
      });
    }
  }
);


// ---------------------------------------------------------
// PROVIDER: GET MY JOBS
// ---------------------------------------------------------

app.get(
  '/api/job-provider/jobs',
  authorizeRoles('job_provider'),
  async (req, res) => {

    try {

      const result = await pool.query(
        `
        SELECT
          j.id,
          j.provider_id AS "providerId",
          j.title,
          j.description,
          j.category,
          j.location,
          j.employment_type AS "employmentType",
          j.salary_min AS "salaryMin",
          j.salary_max AS "salaryMax",
          j.application_deadline AS "applicationDeadline",
          j.status,
          j.rejection_reason AS "rejectionReason",
          j.created_at AS "createdAt",
          j.updated_at AS "updatedAt",

          COUNT(
            ja.id
          )::INTEGER AS "applicationCount"

        FROM jobs j

        LEFT JOIN job_applications ja
          ON ja.job_id = j.id

        WHERE j.provider_id = $1

        GROUP BY j.id

        ORDER BY j.created_at DESC
        `,
        [req.user.id]
      );

      return res.json({
        success: true,
        jobs: result.rows
      });

    } catch (error) {

      console.error(
        'Get provider jobs error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to retrieve your jobs.'
      });
    }
  }
);


// ---------------------------------------------------------
// PROVIDER: UPDATE JOB
// ---------------------------------------------------------

app.patch(
  '/api/job-provider/jobs/:id',
  authorizeRoles('job_provider'),
  async (req, res) => {

    const jobId = Number.parseInt(
      req.params.id,
      10
    );

    if (!Number.isInteger(jobId)) {
      return res.status(422).json({
        success: false,
        message: 'Invalid job ID.'
      });
    }

    const {
      title,
      description,
      category,
      location,
      employmentType,
      salaryMin,
      salaryMax,
      applicationDeadline
    } = req.body;

    try {

      const result = await pool.query(
        `
        UPDATE jobs
        SET
          title = COALESCE($1, title),
          description = COALESCE($2, description),
          category = COALESCE($3, category),
          location = COALESCE($4, location),
          employment_type = COALESCE($5, employment_type),
          salary_min = COALESCE($6, salary_min),
          salary_max = COALESCE($7, salary_max),
          application_deadline = COALESCE(
            $8,
            application_deadline
          ),
          updated_at = CURRENT_TIMESTAMP
        WHERE
          id = $9
          AND provider_id = $10
        RETURNING
          id,
          provider_id AS "providerId",
          title,
          description,
          category,
          location,
          employment_type AS "employmentType",
          salary_min AS "salaryMin",
          salary_max AS "salaryMax",
          application_deadline AS "applicationDeadline",
          status,
          updated_at AS "updatedAt"
        `,
        [
          title ?? null,
          description ?? null,
          category ?? null,
          location ?? null,
          employmentType ?? null,
          salaryMin ?? null,
          salaryMax ?? null,
          applicationDeadline ?? null,
          jobId,
          req.user.id
        ]
      );

      if (!result.rows.length) {
        return res.status(404).json({
          success: false,
          message: 'Job not found or you do not own this job.'
        });
      }

      return res.json({
        success: true,
        message: 'Job updated successfully.',
        job: result.rows[0]
      });

    } catch (error) {

      console.error(
        'Update provider job error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to update job.'
      });
    }
  }
);


// ---------------------------------------------------------
// PROVIDER: CLOSE OWN JOB
// ---------------------------------------------------------

app.patch(
  '/api/job-provider/jobs/:id/close',
  authorizeRoles('job_provider'),
  async (req, res) => {

    const jobId = Number.parseInt(
      req.params.id,
      10
    );

    if (!Number.isInteger(jobId)) {
      return res.status(422).json({
        success: false,
        message: 'Invalid job ID.'
      });
    }

    try {

      const result = await pool.query(
        `
        UPDATE jobs
        SET
          status = 'closed',
          updated_at = CURRENT_TIMESTAMP
        WHERE
          id = $1
          AND provider_id = $2
        RETURNING
          id,
          title,
          status,
          updated_at AS "updatedAt"
        `,
        [
          jobId,
          req.user.id
        ]
      );

      if (!result.rows.length) {
        return res.status(404).json({
          success: false,
          message: 'Job not found or you do not own this job.'
        });
      }

      return res.json({
        success: true,
        message: 'Job closed successfully.',
        job: result.rows[0]
      });

    } catch (error) {

      console.error(
        'Close provider job error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to close job.'
      });
    }
  }
);

// =========================================================
// FAGA JOB APPLICANT API
// =========================================================

// ---------------------------------------------------------
// APPLICANT: CREATE / UPDATE PROFILE
// ---------------------------------------------------------

app.put(
  '/api/job-applicant/profile',
  async (req, res) => {

    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required.'
      });
    }

    const {
      headline = '',
      bio = '',
      skills = '',
      experience = '',
      education = '',
      phone = '',
      location = '',
      dateOfBirth = null,
      gender = '',
      state = '',
      city = '',
      address = '',
      certifications = ''
    } = req.body;
    const cvUrl = '';
    const profileTextFields = [
      [headline, 255, 'Headline'], [bio, 10000, 'Bio'], [skills, 5000, 'Skills'],
      [experience, 10000, 'Experience'], [education, 10000, 'Education'],
      [phone, 50, 'Phone'], [location, 255, 'Location'], [gender, 30, 'Gender'],
      [state, 100, 'State'], [city, 100, 'City'], [address, 2000, 'Address'],
      [certifications, 5000, 'Certifications']
    ];
    for (const [value, maxLength, label] of profileTextFields) {
      if (typeof value !== 'string' || value.length > maxLength) {
        return res.status(422).json({ success: false, message: `${label} must be text no longer than ${maxLength} characters.` });
      }
    }
    if (dateOfBirth !== null && dateOfBirth !== '' && (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateOfBirth)) || Number.isNaN(Date.parse(`${dateOfBirth}T00:00:00Z`)) || new Date(`${dateOfBirth}T00:00:00Z`) > new Date())) {
      return res.status(422).json({ success: false, message: 'Date of birth must be a valid date that is not in the future.' });
    }

    try {

      const result = await pool.query(
        `
        INSERT INTO job_applicant_profiles (
          user_id,
          headline,
          bio,
          skills,
          experience,
          education,
          cv_url,
          phone,
          location,
          date_of_birth,
          gender,
          state,
          city,
          address,
          certifications
        )
        VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15
        )

        ON CONFLICT (user_id)

        DO UPDATE SET
          headline = EXCLUDED.headline,
          bio = EXCLUDED.bio,
          skills = EXCLUDED.skills,
          experience = EXCLUDED.experience,
          education = EXCLUDED.education,
          cv_url = CASE WHEN EXCLUDED.cv_url = '' THEN job_applicant_profiles.cv_url ELSE EXCLUDED.cv_url END,
          phone = EXCLUDED.phone,
          location = EXCLUDED.location,
          date_of_birth = EXCLUDED.date_of_birth,
          gender = EXCLUDED.gender,
          state = EXCLUDED.state,
          city = EXCLUDED.city,
          address = EXCLUDED.address,
          certifications = EXCLUDED.certifications,
          updated_at = CURRENT_TIMESTAMP

        RETURNING
          id,
          user_id AS "userId",
          headline,
          bio,
          skills,
          experience,
          education,
          cv_url AS "cvUrl",
          phone,
          location,
          date_of_birth AS "dateOfBirth",
          gender,
          state,
          city,
          address,
          certifications,
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        `,
        [
          req.user.id,
          headline,
          bio,
          skills,
          experience,
          education,
          cvUrl,
          phone,
          location,
          dateOfBirth || null,
          gender,
          state,
          city,
          address,
          certifications
        ]
      );

      return res.json({
        success: true,
        profile: result.rows[0]
      });

    } catch (error) {

      console.error(
        'Applicant profile error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to save applicant profile.'
      });
    }
  }
);


// ---------------------------------------------------------
// APPLICANT: GET PROFILE
// ---------------------------------------------------------

app.get(
  '/api/job-applicant/profile',
  async (req, res) => {

    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required.'
      });
    }

    try {

      const result = await pool.query(
        `
        SELECT
          id,
          user_id AS "userId",
          headline,
          bio,
          skills,
          experience,
          education,
          cv_url AS "cvUrl",
          phone,
          location,
          date_of_birth AS "dateOfBirth",
          gender,
          state,
          city,
          address,
          certifications,
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM job_applicant_profiles
        WHERE user_id = $1
        LIMIT 1
        `,
        [req.user.id]
      );

      if (!result.rows.length) {
        return res.status(404).json({
          success: false,
          message: 'Applicant profile not found.'
        });
      }

      return res.json({
        success: true,
        profile: result.rows[0]
      });

    } catch (error) {

      console.error(
        'Get applicant profile error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to retrieve applicant profile.'
      });
    }
  }
);


// ---------------------------------------------------------

// FAGA_PRIVATE_CV_S3_INTEGRATION
// =========================================================
// PRIVATE APPLICANT CV STORAGE
// =========================================================

// Applicant: request a short-lived PDF upload URL.
app.post('/api/job-applicant/cv/upload-url', async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: 'Authentication required.' });
  }

  if (!fagaCvStorageReady()) {
    return res.status(503).json({ success: false, message: 'CV storage is not configured.' });
  }

  const { fileName, contentType, fileSize } = req.body || {};

  if (
    typeof fileName !== 'string' ||
    fileName.length > 255 ||
    !/\.pdf$/i.test(fileName.trim()) ||
    contentType !== 'application/pdf' ||
    !Number.isInteger(fileSize) ||
    fileSize < 1 ||
    fileSize > FAGA_CV_MAX_BYTES
  ) {
    return res.status(422).json({
      success: false,
      message: 'Please select a PDF file no larger than 5 MB.'
    });
  }

  try {
    const profile = await pool.query(
      'SELECT id FROM job_applicant_profiles WHERE user_id = $1 LIMIT 1',
      [req.user.id]
    );

    if (!profile.rows.length) {
      return res.status(409).json({
        success: false,
        message: 'Please save your applicant profile before uploading a CV.'
      });
    }

    const objectKey = `${FAGA_CV_PREFIX}${req.user.id}/${crypto.randomUUID()}.pdf`;

    const command = new PutObjectCommand({
      Bucket: process.env.AWS_BUCKET,
      Key: objectKey,
      ContentType: 'application/pdf',
      ServerSideEncryption: 'AES256'
    });

    const uploadUrl = await getSignedUrl(fagaS3Client, command, {
      expiresIn: 300
    });

    return res.json({
      success: true,
      uploadUrl,
      objectKey,
      expiresIn: 300,
      maxFileSize: FAGA_CV_MAX_BYTES,
      headers: { 'Content-Type': 'application/pdf', 'x-amz-server-side-encryption': 'AES256' }
    });
  } catch (error) {
    console.error('Applicant CV upload URL error:', error.name, error.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to prepare CV upload.'
    });
  }
});

// Applicant: verify uploaded PDF and save its private object key.
app.post('/api/job-applicant/cv/confirm', async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: 'Authentication required.' });
  }

  if (!fagaCvStorageReady()) {
    return res.status(503).json({ success: false, message: 'CV storage is not configured.' });
  }

  const { objectKey } = req.body || {};

  if (!fagaCvKeyForUser(objectKey, req.user.id)) {
    return res.status(422).json({ success: false, message: 'Invalid CV upload reference.' });
  }

  try {
    const head = await fagaS3Client.send(new HeadObjectCommand({
      Bucket: process.env.AWS_BUCKET,
      Key: objectKey
    }));

    if (
      head.ContentType !== 'application/pdf' ||
      !Number.isInteger(head.ContentLength) ||
      head.ContentLength < 1 ||
      head.ContentLength > FAGA_CV_MAX_BYTES
    ) {
      return res.status(422).json({
        success: false,
        message: 'The uploaded file is not an accepted PDF or exceeds 5 MB.'
      });
    }

    const firstBytes = await fagaS3Client.send(new GetObjectCommand({
      Bucket: process.env.AWS_BUCKET,
      Key: objectKey,
      Range: 'bytes=0-4'
    }));

    const pdfHeader = Buffer.from(
      await firstBytes.Body.transformToByteArray()
    ).toString('ascii');

    if (!pdfHeader.startsWith('%PDF-')) {
      return res.status(422).json({
        success: false,
        message: 'The uploaded file does not contain a valid PDF header.'
      });
    }

    const updated = await pool.query(
      `WITH previous AS (
         SELECT cv_url FROM job_applicant_profiles WHERE user_id = $1
       ),
       updated AS (
         UPDATE job_applicant_profiles
         SET cv_url = $2, updated_at = CURRENT_TIMESTAMP
         WHERE user_id = $1
         RETURNING cv_url
       )
       SELECT previous.cv_url AS "previousCvKey", updated.cv_url
       FROM previous CROSS JOIN updated`,
      [req.user.id, objectKey]
    );

    if (!updated.rows.length) {
      return res.status(404).json({
        success: false,
        message: 'Applicant profile not found. Save your profile first.'
      });
    }

    const previousKey = updated.rows[0].previousCvKey;

    if (
      previousKey &&
      previousKey !== objectKey &&
      fagaCvKeyForUser(previousKey, req.user.id)
    ) {
      try {
        await fagaS3Client.send(new DeleteObjectCommand({
          Bucket: process.env.AWS_BUCKET,
          Key: previousKey
        }));
      } catch (cleanupError) {
        console.error('Previous CV cleanup failed:', cleanupError.name, cleanupError.message);
      }
    }

    return res.json({
      success: true,
      message: 'CV uploaded successfully.',
      hasCv: true
    });
  } catch (error) {
    console.error('Applicant CV confirmation error:', error.name, error.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to verify and save the uploaded CV.'
    });
  }
});

// Applicant: generate a private, temporary CV download URL.
app.get('/api/job-applicant/cv/download-url', async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: 'Authentication required.' });
  }

  if (!fagaCvStorageReady()) {
    return res.status(503).json({ success: false, message: 'CV storage is not configured.' });
  }

  try {
    const result = await pool.query(
      'SELECT cv_url FROM job_applicant_profiles WHERE user_id = $1 LIMIT 1',
      [req.user.id]
    );

    const key = result.rows[0]?.cv_url;

    if (!fagaCvKeyForUser(key, req.user.id)) {
      return res.status(404).json({ success: false, message: 'No uploaded CV was found.' });
    }

    const downloadUrl = await getSignedUrl(
      fagaS3Client,
      new GetObjectCommand({
        Bucket: process.env.AWS_BUCKET,
        Key: key,
        ResponseContentType: 'application/pdf',
        ResponseContentDisposition: 'attachment; filename="FAGA-CV.pdf"'
      }),
      { expiresIn: 60 }
    );

    return res.json({ success: true, downloadUrl, expiresIn: 60 });
  } catch (error) {
    console.error('Applicant CV download URL error:', error.name, error.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to prepare CV download.'
    });
  }
});

// Applicant: remove their CV.
app.delete('/api/job-applicant/cv', async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: 'Authentication required.' });
  }

  if (!fagaCvStorageReady()) {
    return res.status(503).json({ success: false, message: 'CV storage is not configured.' });
  }

  try {
    const result = await pool.query(
      `WITH previous AS (
         SELECT cv_url FROM job_applicant_profiles WHERE user_id = $1
       ),
       updated AS (
         UPDATE job_applicant_profiles
         SET cv_url = '', updated_at = CURRENT_TIMESTAMP
         WHERE user_id = $1
         RETURNING user_id
       )
       SELECT previous.cv_url AS "previousCvKey"
       FROM previous CROSS JOIN updated`,
      [req.user.id]
    );

    if (!result.rows.length) {
      return res.status(404).json({ success: false, message: 'Applicant profile not found.' });
    }

    const previousKey = result.rows[0].previousCvKey;

    if (fagaCvKeyForUser(previousKey, req.user.id)) {
      try {
        await fagaS3Client.send(new DeleteObjectCommand({
          Bucket: process.env.AWS_BUCKET,
          Key: previousKey
        }));
      } catch (cleanupError) {
        console.error('CV deletion cleanup failed:', cleanupError.name, cleanupError.message);
        return res.status(502).json({
          success: false,
          message: 'CV reference was removed, but storage cleanup needs attention.'
        });
      }
    }

    return res.json({ success: true, message: 'CV removed successfully.' });
  } catch (error) {
    console.error('Applicant CV removal error:', error.name, error.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to remove CV.'
    });
  }
});

// Employer: download a CV only for an application belonging to their job.
app.get(
  '/api/job-provider/applications/:id/cv',
  authorizeRoles('job_provider'),
  async (req, res) => {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    if (!fagaCvStorageReady()) {
      return res.status(503).json({ success: false, message: 'CV storage is not configured.' });
    }

    const applicationId = Number.parseInt(req.params.id, 10);

    if (!Number.isSafeInteger(applicationId) || applicationId < 1) {
      return res.status(422).json({ success: false, message: 'Invalid application ID.' });
    }

    try {
      const result = await pool.query(
        `SELECT ja.applicant_id, p.cv_url
         FROM job_applications ja
         INNER JOIN jobs j ON j.id = ja.job_id
         LEFT JOIN job_applicant_profiles p ON p.user_id = ja.applicant_id
         WHERE ja.id = $1 AND j.provider_id = $2
         LIMIT 1`,
        [applicationId, req.user.id]
      );

      if (!result.rows.length) {
        return res.status(404).json({
          success: false,
          message: 'Application not found or you do not own its job.'
        });
      }

      const row = result.rows[0];

      if (!fagaCvKeyForUser(row.cv_url, row.applicant_id)) {
        return res.status(404).json({ success: false, message: 'Applicant has not uploaded a CV.' });
      }

      const downloadUrl = await getSignedUrl(
        fagaS3Client,
        new GetObjectCommand({
          Bucket: process.env.AWS_BUCKET,
          Key: row.cv_url,
          ResponseContentType: 'application/pdf',
          ResponseContentDisposition: 'attachment; filename="Applicant-CV.pdf"'
        }),
        { expiresIn: 60 }
      );

      return res.json({ success: true, downloadUrl, expiresIn: 60 });
    } catch (error) {
      console.error('Employer CV download URL error:', error.name, error.message);
      return res.status(500).json({
        success: false,
        message: 'Unable to prepare applicant CV download.'
      });
    }
  }
);

// JOB APPLICANT ACCESS: STATUS + PAYSTACK CHECKOUT + VERIFY
// ---------------------------------------------------------
const JOB_ACCESS_PLANS = Object.freeze({
  quarterly: { amount: 300, months: 3 },
  annual: { amount: 500, months: 12 }
});

app.get('/api/job-applicant/access/status', async (req, res) => {
  if (!req.user) return res.status(401).json({ success: false, message: 'Authentication required.' });
  try {
    const result = await pool.query(
      `SELECT plan, status, starts_at AS "startsAt", expires_at AS "expiresAt"
       FROM job_applicant_access_payments
       WHERE user_id = $1 AND status = 'PAID'
       ORDER BY expires_at DESC NULLS LAST LIMIT 1`, [req.user.id]
    );
    const access = result.rows[0] || null;
    const active = Boolean(access && access.expiresAt && new Date(access.expiresAt) > new Date());
    return res.json({ success: true, active, access: active ? access : null });
  } catch (error) {
    console.error('Job access status failed:', error.message);
    return res.status(500).json({ success: false, message: 'Unable to retrieve job application access.' });
  }
});

app.post('/api/job-applicant/access/payment/initialize', async (req, res) => {
  if (!req.user) return res.status(401).json({ success: false, message: 'Authentication required.' });
  if (!process.env.PAYSTACK_SECRET_KEY) return res.status(503).json({ success: false, message: 'Online payments are not configured.' });
  const callbackUrl = process.env.PAYSTACK_JOB_ACCESS_CALLBACK_URL;
  if (!callbackUrl) return res.status(503).json({ success: false, message: 'Job access payment callback URL is not configured.' });
  try {
    const callback = new URL(callbackUrl);
    if (callback.protocol !== 'https:' || callback.username || callback.password) throw new Error('invalid callback');
  } catch {
    return res.status(503).json({ success: false, message: 'Job access callback URL must be a valid HTTPS URL.' });
  }
  const plan = String(req.body?.plan || '');
  const config = JOB_ACCESS_PLANS[plan];
  if (!config) return res.status(422).json({ success: false, message: 'Choose a valid job access plan.' });
  let client;
  try {
    const userResult = await pool.query('SELECT email FROM users WHERE id = $1 AND is_active = TRUE LIMIT 1', [req.user.id]);
    const email = String(userResult.rows[0]?.email || '').trim();
    if (!email) return res.status(400).json({ success: false, message: 'A valid account email is required for payment.' });
    const active = await pool.query(
      `SELECT expires_at AS "expiresAt" FROM job_applicant_access_payments
       WHERE user_id = $1 AND status = 'PAID' AND expires_at > CURRENT_TIMESTAMP
       ORDER BY expires_at DESC LIMIT 1`, [req.user.id]
    );
    if (active.rows.length) return res.json({ success: true, alreadyPaid: true, expiresAt: active.rows[0].expiresAt });
    const reference = `FAGA-JOBACCESS-${req.user.id}-${Date.now()}-${require('crypto').randomBytes(4).toString('hex')}`;
    client = await pool.connect();
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO job_applicant_access_payments(user_id, plan, amount, currency, reference, status)
       VALUES ($1, $2, $3, 'NGN', $4, 'PENDING')`, [req.user.id, plan, config.amount, reference]
    );
    await client.query('COMMIT');
    const callback = new URL(callbackUrl);
    callback.searchParams.set('reference', reference);
    const requestedJobId = Number.parseInt(req.body?.jobId, 10);
    if (Number.isSafeInteger(requestedJobId) && requestedJobId > 0) callback.searchParams.set('job', String(requestedJobId));
    const response = await axios.post('https://api.paystack.co/transaction/initialize', {
      email,
      amount: Math.round(config.amount * 100),
      currency: 'NGN',
      reference,
      callback_url: callback.toString(),
      metadata: { userId: Number(req.user.id), purpose: 'job_application_access', plan }
    }, { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' }, timeout: 15000 });
    if (!response.data?.status || !response.data?.data?.authorization_url) throw new Error('Payment provider did not return a checkout URL.');
    return res.json({ success: true, reference, authorizationUrl: response.data.data.authorization_url, accessCode: response.data.data.access_code });
  } catch (error) {
    if (client) { try { await client.query('ROLLBACK'); } catch {} }
    console.error('Job access payment initialization failed:', error.response?.data || error.message);
    return res.status(502).json({ success: false, message: 'Unable to initialize payment. Please try again.' });
  } finally { if (client) client.release(); }
});

app.post('/api/job-applicant/access/payment/verify', async (req, res) => {
  if (!req.user) return res.status(401).json({ success: false, message: 'Authentication required.' });
  if (!process.env.PAYSTACK_SECRET_KEY) return res.status(503).json({ success: false, message: 'Online payments are not configured.' });
  const reference = String(req.body?.reference || '').trim();
  if (!reference || reference.length > 120) return res.status(422).json({ success: false, message: 'A valid payment reference is required.' });
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const paymentResult = await client.query(
      `SELECT * FROM job_applicant_access_payments WHERE reference = $1 AND user_id = $2 FOR UPDATE`, [reference, req.user.id]
    );
    const payment = paymentResult.rows[0];
    if (!payment) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Payment reference not found for this account.' }); }
    if (payment.status === 'PAID' && payment.expires_at && new Date(payment.expires_at) > new Date()) {
      await client.query('COMMIT');
      return res.json({ success: true, verified: true, active: true, expiresAt: payment.expires_at });
    }
    const provider = await axios.get(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` }, timeout: 15000
    });
    const tx = provider.data?.data;
    const expectedKobo = Math.round(Number(payment.amount) * 100);
    if (!provider.data?.status || tx?.status !== 'success' || tx?.reference !== reference || Number(tx?.amount) !== expectedKobo || tx?.currency !== 'NGN' || String(tx?.customer?.email || '').toLowerCase() !== String(req.user.email || '').toLowerCase()) {
      await client.query(`UPDATE job_applicant_access_payments SET status = 'FAILED', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'PENDING'`, [payment.id]);
      await client.query('COMMIT');
      return res.status(402).json({ success: false, verified: false, message: 'Payment could not be verified. No access was granted.' });
    }
    const previous = await client.query(
      `SELECT MAX(expires_at) AS "expiresAt" FROM job_applicant_access_payments
       WHERE user_id = $1 AND status = 'PAID' AND expires_at > CURRENT_TIMESTAMP`, [req.user.id]
    );
    const startsAt = previous.rows[0]?.expiresAt || new Date();
    const start = new Date(startsAt);
    const expires = new Date(start);
    const originalDay = expires.getUTCDate();
    expires.setUTCDate(1);
    expires.setUTCMonth(expires.getUTCMonth() + JOB_ACCESS_PLANS[payment.plan].months);
    const lastDay = new Date(Date.UTC(expires.getUTCFullYear(), expires.getUTCMonth() + 1, 0)).getUTCDate();
    expires.setUTCDate(Math.min(originalDay, lastDay));
    await client.query(
      `UPDATE job_applicant_access_payments SET status = 'PAID', starts_at = $2, expires_at = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [payment.id, start.toISOString(), expires.toISOString()]
    );
    await client.query('COMMIT');
    return res.json({ success: true, verified: true, active: true, plan: payment.plan, expiresAt: expires.toISOString() });
  } catch (error) {
    if (client) { try { await client.query('ROLLBACK'); } catch {} }
    console.error('Job access payment verification failed:', error.response?.data || error.message);
    return res.status(502).json({ success: false, message: 'Unable to verify payment with the provider. Retry verification shortly.' });
  } finally { if (client) client.release(); }
});

// ---------------------------------------------------------
// APPLICANT: APPLY FOR JOB
// ---------------------------------------------------------

app.post(
  '/api/jobs/:id/applications',
  async (req, res) => {

    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required.'
      });
    }

    const jobId = Number.parseInt(
      req.params.id,
      10
    );

    if (!Number.isInteger(jobId)) {
      return res.status(422).json({
        success: false,
        message: 'Invalid job ID.'
      });
    }

    const {
      coverLetter = '',
      proposedSalary = null
    } = req.body;
    if (typeof coverLetter !== 'string' || coverLetter.length > 10000) {
      return res.status(422).json({ success: false, message: 'Cover letter must be text no longer than 10,000 characters.' });
    }
    if (proposedSalary !== null && proposedSalary !== '' && (!Number.isFinite(Number(proposedSalary)) || Number(proposedSalary) <= 0)) {
      return res.status(422).json({ success: false, message: 'Proposed salary must be a positive number.' });
    }

    try {

      const jobResult = await pool.query(
        `
        SELECT
          id,
          provider_id,
          title,
          status,
          application_deadline
        FROM jobs
        WHERE id = $1
        LIMIT 1
        `,
        [jobId]
      );

      if (!jobResult.rows.length) {
        return res.status(404).json({
          success: false,
          message: 'Job not found.'
        });
      }

      const job = jobResult.rows[0];

      if (job.status !== 'open') {
        return res.status(409).json({
          success: false,
          message: 'This job is no longer accepting applications.'
        });
      }

      if (
        job.application_deadline &&
        new Date(job.application_deadline) < new Date()
      ) {
        return res.status(409).json({
          success: false,
          message: 'The application deadline has passed.'
        });
      }

      const accessResult = await pool.query(
        `SELECT id FROM job_applicant_access_payments
         WHERE user_id = $1 AND status = 'PAID' AND expires_at > CURRENT_TIMESTAMP
         ORDER BY expires_at DESC LIMIT 1`,
        [req.user.id]
      );
      if (!accessResult.rows.length) {
        return res.status(402).json({
          success: false,
          code: 'JOB_APPLICATION_ACCESS_REQUIRED',
          message: 'Active job application access is required before applying.'
        });
      }

      if (
        job.provider_id &&
        Number(job.provider_id) === Number(req.user.id)
      ) {
        return res.status(403).json({
          success: false,
          message: 'You cannot apply to your own job.'
        });
      }

      const existing = await pool.query(
        `
        SELECT
          id,
          status
        FROM job_applications
        WHERE
          job_id = $1
          AND applicant_id = $2
        LIMIT 1
        `,
        [
          jobId,
          req.user.id
        ]
      );

      if (existing.rows.length) {
        return res.status(409).json({
          success: false,
          message: 'You have already applied for this job.',
          application: existing.rows[0]
        });
      }

      const result = await pool.query(
        `
        INSERT INTO job_applications (
          job_id,
          applicant_id,
          cover_letter,
          proposed_salary
        )
        VALUES (
          $1,
          $2,
          $3,
          $4
        )
        RETURNING
          id,
          job_id AS "jobId",
          applicant_id AS "applicantId",
          cover_letter AS "coverLetter",
          proposed_salary AS "proposedSalary",
          status,
          created_at AS "createdAt"
        `,
        [
          jobId,
          req.user.id,
          coverLetter,
          proposedSalary
        ]
      );

      return res.status(201).json({
        success: true,
        message: 'Job application submitted successfully.',
        application: result.rows[0]
      });

    } catch (error) {

      console.error(
        'Job application error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to submit job application.'
      });
    }
  }
);


// ---------------------------------------------------------
// APPLICANT: MY APPLICATIONS
// ---------------------------------------------------------

app.get(
  '/api/job-applications/me',
  async (req, res) => {

    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required.'
      });
    }

    try {

      const result = await pool.query(
        `
        SELECT
          ja.id,
          ja.job_id AS "jobId",
          ja.applicant_id AS "applicantId",

          j.title AS "jobTitle",
          j.description AS "jobDescription",
          j.location AS "jobLocation",
          j.category AS "jobCategory",

          ja.cover_letter AS "coverLetter",
          ja.proposed_salary AS "proposedSalary",
          ja.status,

          ja.reviewed_at AS "reviewedAt",
          ja.accepted_at AS "acceptedAt",
          ja.rejected_at AS "rejectedAt",
          ja.withdrawn_at AS "withdrawnAt",

          ja.created_at AS "createdAt",
          ja.updated_at AS "updatedAt"

        FROM job_applications ja

        INNER JOIN jobs j
          ON j.id = ja.job_id

        WHERE ja.applicant_id = $1

        ORDER BY ja.created_at DESC
        `,
        [req.user.id]
      );

      return res.json({
        success: true,
        applications: result.rows
      });

    } catch (error) {

      console.error(
        'Get applicant applications error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to retrieve applications.'
      });
    }
  }
);


// ---------------------------------------------------------
// APPLICANT: WITHDRAW APPLICATION
// ---------------------------------------------------------

app.patch(
  '/api/job-applications/:id/withdraw',
  async (req, res) => {

    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required.'
      });
    }

    const applicationId = Number.parseInt(
      req.params.id,
      10
    );

    if (!Number.isInteger(applicationId)) {
      return res.status(422).json({
        success: false,
        message: 'Invalid application ID.'
      });
    }

    try {

      const result = await pool.query(
        `
        UPDATE job_applications
        SET
          status = 'withdrawn',
          withdrawn_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
        WHERE
          id = $1
          AND applicant_id = $2
          AND status IN ('pending', 'shortlisted')
        RETURNING
          id,
          status,
          withdrawn_at AS "withdrawnAt"
        `,
        [
          applicationId,
          req.user.id
        ]
      );

      if (!result.rows.length) {
        return res.status(404).json({
          success: false,
          message:
            'Application not found or cannot be withdrawn.'
        });
      }

      return res.json({
        success: true,
        message: 'Job application withdrawn.',
        application: result.rows[0]
      });

    } catch (error) {

      console.error(
        'Withdraw application error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to withdraw application.'
      });
    }
  }
);

// =========================================================
// JOB PROVIDER APPLICATION MANAGEMENT
// =========================================================

// ---------------------------------------------------------
// PROVIDER: VIEW APPLICANTS FOR A JOB
// ---------------------------------------------------------

app.get(
  '/api/job-provider/jobs/:id/applications',
  authorizeRoles('job_provider'),
  async (req, res) => {

    const jobId = Number.parseInt(
      req.params.id,
      10
    );

    if (!Number.isInteger(jobId)) {
      return res.status(422).json({
        success: false,
        message: 'Invalid job ID.'
      });
    }

    try {

      const ownership = await pool.query(
        `
        SELECT id
        FROM jobs
        WHERE
          id = $1
          AND provider_id = $2
        LIMIT 1
        `,
        [
          jobId,
          req.user.id
        ]
      );

      if (!ownership.rows.length) {
        return res.status(404).json({
          success: false,
          message: 'Job not found or you do not own this job.'
        });
      }

      const result = await pool.query(
        `
        SELECT
          ja.id,
          ja.job_id AS "jobId",

          ja.applicant_id AS "applicantId",

          u.name AS "applicantName",
          u.email AS "applicantEmail",
          u.phone AS "applicantPhone",

          p.headline,
          p.bio,
          p.skills,
          p.experience,
          p.education,
          (COALESCE(p.cv_url, '') <> '') AS "hasCv",
          p.location,

          ja.cover_letter AS "coverLetter",
          ja.proposed_salary AS "proposedSalary",
          ja.status,

          ja.created_at AS "createdAt",
          ja.reviewed_at AS "reviewedAt",
          ja.accepted_at AS "acceptedAt",
          ja.rejected_at AS "rejectedAt"

        FROM job_applications ja

        INNER JOIN users u
          ON u.id = ja.applicant_id

        LEFT JOIN job_applicant_profiles p
          ON p.user_id = ja.applicant_id

        WHERE ja.job_id = $1

        ORDER BY ja.created_at DESC
        `,
        [jobId]
      );

      return res.json({
        success: true,
        applications: result.rows
      });

    } catch (error) {

      console.error(
        'Provider applications error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to retrieve job applications.'
      });
    }
  }
);


// ---------------------------------------------------------
// PROVIDER: ACCEPT APPLICATION
// ---------------------------------------------------------

app.patch(
  '/api/job-provider/applications/:id/accept',
  authorizeRoles('job_provider'),
  async (req, res) => {

    const applicationId = Number.parseInt(
      req.params.id,
      10
    );

    if (!Number.isInteger(applicationId)) {
      return res.status(422).json({
        success: false,
        message: 'Invalid application ID.'
      });
    }

    const client = await pool.connect();

    try {

      await client.query('BEGIN');

      const applicationResult = await client.query(
        `
        SELECT
          ja.id,
          ja.job_id,
          ja.applicant_id,
          ja.status,
          j.provider_id,
          j.status AS job_status
        FROM job_applications ja

        INNER JOIN jobs j
          ON j.id = ja.job_id

        WHERE ja.id = $1
        FOR UPDATE
        `,
        [applicationId]
      );

      if (!applicationResult.rows.length) {

        await client.query('ROLLBACK');

        return res.status(404).json({
          success: false,
          message: 'Job application not found.'
        });
      }

      const application =
        applicationResult.rows[0];

      if (
        Number(application.provider_id) !==
        Number(req.user.id)
      ) {

        await client.query('ROLLBACK');

        return res.status(403).json({
          success: false,
          message: 'You do not own this job.'
        });
      }

      if (application.job_status !== 'open') {

        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          message: 'This job is no longer open.'
        });
      }

      if (
        !['pending', 'shortlisted']
          .includes(application.status)
      ) {

        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          message:
            'This application cannot be accepted in its current state.'
        });
      }

      await client.query(
        `
        UPDATE job_applications
        SET
          status = 'accepted',
          accepted_at = CURRENT_TIMESTAMP,
          reviewed_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        `,
        [applicationId]
      );

      // Automatically reject the remaining applicants
      // for this job.
      await client.query(
        `
        UPDATE job_applications
        SET
          status = 'rejected',
          rejected_at = CURRENT_TIMESTAMP,
          reviewed_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
        WHERE
          job_id = $1
          AND id <> $2
          AND status IN ('pending', 'shortlisted')
        `,
        [
          application.job_id,
          applicationId
        ]
      );

      // Close the job after selecting a worker.
      await client.query(
        `
        UPDATE jobs
        SET
          status = 'closed',
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
        `,
        [application.job_id]
      );

      await client.query('COMMIT');

      return res.json({
        success: true,
        message: 'Applicant accepted successfully.',
        applicationId
      });

    } catch (error) {

      await client.query('ROLLBACK');

      console.error(
        'Accept job application error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to accept application.'
      });

    } finally {

      client.release();

    }
  }
);


// ---------------------------------------------------------
// PROVIDER: REJECT APPLICATION
// ---------------------------------------------------------

app.patch(
  '/api/job-provider/applications/:id/reject',
  authorizeRoles('job_provider'),
  async (req, res) => {

    const applicationId = Number.parseInt(
      req.params.id,
      10
    );

    if (!Number.isInteger(applicationId)) {
      return res.status(422).json({
        success: false,
        message: 'Invalid application ID.'
      });
    }

    try {

      const result = await pool.query(
        `
        UPDATE job_applications ja

        SET
          status = 'rejected',
          rejected_at = CURRENT_TIMESTAMP,
          reviewed_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP

        FROM jobs j

        WHERE
          ja.id = $1
          AND j.id = ja.job_id
          AND j.provider_id = $2
          AND ja.status IN ('pending', 'shortlisted')

        RETURNING
          ja.id,
          ja.status,
          ja.rejected_at AS "rejectedAt"
        `,
        [
          applicationId,
          req.user.id
        ]
      );

      if (!result.rows.length) {
        return res.status(404).json({
          success: false,
          message:
            'Application not found, not owned by you, or already processed.'
        });
      }

      return res.json({
        success: true,
        message: 'Application rejected.',
        application: result.rows[0]
      });

    } catch (error) {

      console.error(
        'Reject job application error:',
        error
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to reject application.'
      });
    }
  }
);



// ==================================================
// DELIVERY LIFECYCLE
// ==================================================

function calculateFagaDeliveryPricing(pickup, destination) {
  const toRadians = value => value * Math.PI / 180;
  const earthRadiusKm = 6371;

  const latitudeDifference = toRadians(
    destination.latitude - pickup.latitude
  );

  const longitudeDifference = toRadians(
    destination.longitude - pickup.longitude
  );

  const a =
    Math.sin(latitudeDifference / 2) ** 2 +
    Math.cos(toRadians(pickup.latitude)) *
    Math.cos(toRadians(destination.latitude)) *
    Math.sin(longitudeDifference / 2) ** 2;

  const distanceKm =
    earthRadiusKm *
    2 *
    Math.atan2(
      Math.sqrt(a),
      Math.sqrt(1 - a)
    );

  const baseFare = 1500;
  const perKm = 250;

  const calculatedFee = baseFare + (distanceKm * perKm);
  const deliveryFee = Math.round(calculatedFee / 50) * 50;

  return { distanceKm, deliveryFee };
}
app.post(
  '/api/deliveries',
  authorizeRoles('customer'),
  async (req, res) => {

    const {
      pickup,
      destination,
      package: packageInfo,
      recipient
    } = req.body;

    if (
      !pickup ||
      !pickup.address ||
      typeof pickup.latitude !== 'number' ||
      typeof pickup.longitude !== 'number'
    ) {
      return res.status(400).json({
        error: 'Valid pickup address and coordinates are required.'
      });
    }

    if (
      !destination ||
      !destination.address ||
      typeof destination.latitude !== 'number' ||
      typeof destination.longitude !== 'number'
    ) {
      return res.status(400).json({
        error: 'Valid destination address and coordinates are required.'
      });
    }

    if (
      !recipient ||
      !recipient.name ||
      !recipient.phone
    ) {
      return res.status(400).json({
        error: 'Recipient name and phone number are required.'
      });
    }

    const packageDescription =
      packageInfo?.description || 'General package';

    const packageType =
      packageInfo?.type || 'general';

    const rawPackageWeight = packageInfo?.weight;

    const packageWeight =
      rawPackageWeight === undefined ||
      rawPackageWeight === null ||
      (
        typeof rawPackageWeight === 'string' &&
        rawPackageWeight.trim() === ''
      )
        ? 1
        : Number(rawPackageWeight);

    if (
      !Number.isFinite(packageWeight) ||
      packageWeight <= 0
    ) {
      return res.status(400).json({
        error: 'Package weight must be greater than zero.'
      });
    }

    if (
      pickup.latitude < -90 ||
      pickup.latitude > 90 ||
      pickup.longitude < -180 ||
      pickup.longitude > 180 ||
      destination.latitude < -90 ||
      destination.latitude > 90 ||
      destination.longitude < -180 ||
      destination.longitude > 180
    ) {
      return res.status(400).json({
        error: 'Invalid geographic coordinates.'
      });
    }

    if (!process.env.PAYSTACK_SECRET_KEY) {
      return res.status(503).json({
        error: 'Payment provider is not configured.'
      });
    }

    const { distanceKm, deliveryFee } =
      calculateFagaDeliveryPricing(pickup, destination);

    const amountInKobo = Math.round(deliveryFee * 100);

    if (
      !Number.isSafeInteger(amountInKobo) ||
      amountInKobo <= 0
    ) {
      return res.status(400).json({
        error: 'Calculated delivery fee is invalid.'
      });
    }

    // Require a stable client-generated key for every delivery submission.
    const idempotencyKey = String(
      req.get('Idempotency-Key') || ''
    ).trim();

    if (
      !/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)
    ) {
      return res.status(400).json({
        success: false,
        error: 'A valid Idempotency-Key header is required. Use the same key when retrying this delivery submission.'
      });
    }

    // Fingerprint the normalized delivery request. Reusing a key with
    // different delivery details must never reuse the original payment.
    const requestFingerprint = crypto
      .createHash('sha256')
      .update(JSON.stringify({
        pickup: {
          address: String(pickup.address).trim(),
          latitude: pickup.latitude,
          longitude: pickup.longitude
        },
        destination: {
          address: String(destination.address).trim(),
          latitude: destination.latitude,
          longitude: destination.longitude
        },
        package: {
          description: String(packageDescription),
          type: String(packageType),
          weight: packageWeight
        },
        recipient: {
          name: String(recipient.name).trim(),
          phone: String(recipient.phone).trim()
        },
        distanceKm: Number(distanceKm.toFixed(2)),
        deliveryFee
      }))
      .digest('hex');

    const client = await pool.connect();

    let clientReleased = false;
    let dbTransactionOpen = false;

    let user;
    let delivery;
    let transaction;
    let reference;

    try {
      await client.query('BEGIN');
      dbTransactionOpen = true;

      // Serialize submissions using the same customer/idempotency key.
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`${req.user.id}:${idempotencyKey}`]
      );

      // Recover an earlier delivery before creating another payment.
      const existingDeliveryResult = await client.query(
        `
        SELECT
          d.id,
          d.customer_id AS "customerId",
          d.status,
          d.pickup_address AS "pickupAddress",
          d.pickup_latitude AS "pickupLatitude",
          d.pickup_longitude AS "pickupLongitude",
          d.dropoff_address AS "dropoffAddress",
          d.dropoff_latitude AS "dropoffLatitude",
          d.dropoff_longitude AS "dropoffLongitude",
          d.package_description AS "packageDescription",
          d.package_type AS "packageType",
          d.package_weight AS "packageWeight",
          d.recipient_name AS "recipientName",
          d.recipient_phone AS "recipientPhone",
          d.distance_km AS "distanceKm",
          d.delivery_fee AS "deliveryFee",
          d.payment_status AS "paymentStatus",
          d.payment_reference AS "paymentReference",
          d.payment_completed_at AS "paymentCompletedAt",
          d.requested_at AS "requestedAt",
          d.request_fingerprint AS "requestFingerprint",
          d.payment_initialization_status AS "paymentInitializationStatus",
          d.payment_authorization_url AS "paymentAuthorizationUrl",
          d.payment_access_code AS "paymentAccessCode"
        FROM deliveries d
        WHERE d.customer_id = $1
          AND d.idempotency_key = $2
        LIMIT 1
        FOR UPDATE
        `,
        [req.user.id, idempotencyKey]
      );

      const existingDelivery = existingDeliveryResult.rows[0];

      if (existingDelivery) {
        if (
          !existingDelivery.requestFingerprint ||
          existingDelivery.requestFingerprint !== requestFingerprint
        ) {
          await client.query('ROLLBACK');
          dbTransactionOpen = false;

          return res.status(409).json({
            success: false,
            error: 'This Idempotency-Key was already used with different delivery details. Use the original request details or contact support.'
          });
        }

        const existingTransactionResult = await client.query(
          `
          SELECT
            t.id,
            t.amount,
            t.type,
            t.status,
            t.description,
            t.payment_provider AS "paymentProvider",
            t.payment_reference AS "paymentReference"
          FROM transactions t
          INNER JOIN wallets w ON w.id = t.wallet_id
          WHERE w.user_id = $1
            AND t.payment_reference = $2
          LIMIT 1
          FOR UPDATE OF t
          `,
          [
            req.user.id,
            existingDelivery.paymentReference
          ]
        );

        const existingTransaction = existingTransactionResult.rows[0];

        const transactionIsValid =
          !!existingTransaction &&
          existingTransaction.type === 'DELIVERY_PAYMENT' &&
          String(existingTransaction.paymentProvider || '').toLowerCase() === 'paystack' &&
          existingTransaction.paymentReference === existingDelivery.paymentReference &&
          existingTransaction.description ===
            `Payment for standalone delivery #${existingDelivery.id}` &&
          Number.isSafeInteger(
            Math.round(Math.abs(Number(existingTransaction.amount)) * 100)
          ) &&
          Math.round(Math.abs(Number(existingTransaction.amount)) * 100) === amountInKobo;

        if (!transactionIsValid) {
          await client.query('ROLLBACK');
          dbTransactionOpen = false;

          return res.status(409).json({
            success: false,
            reconciliationRequired: true,
            deliveryId: existingDelivery.id,
            reference: existingDelivery.paymentReference,
            error: 'The existing delivery payment records require reconciliation. No new payment was started.'
          });
        }

        if (
          existingDelivery.paymentStatus === 'PAID' &&
          existingTransaction.status === 'COMPLETED' &&
          existingDelivery.paymentCompletedAt &&
          existingDelivery.status !== 'PAYMENT_PENDING'
        ) {
          await client.query('COMMIT');
          dbTransactionOpen = false;

          return res.status(200).json({
            success: true,
            alreadyPaid: true,
            message: 'This delivery has already been paid.',
            delivery: {
              id: existingDelivery.id,
              customerId: existingDelivery.customerId,
              status: existingDelivery.status,
              pickupAddress: existingDelivery.pickupAddress,
              pickupLatitude: existingDelivery.pickupLatitude,
              pickupLongitude: existingDelivery.pickupLongitude,
              dropoffAddress: existingDelivery.dropoffAddress,
              dropoffLatitude: existingDelivery.dropoffLatitude,
              dropoffLongitude: existingDelivery.dropoffLongitude,
              packageDescription: existingDelivery.packageDescription,
              packageType: existingDelivery.packageType,
              packageWeight: existingDelivery.packageWeight,
              recipientName: existingDelivery.recipientName,
              recipientPhone: existingDelivery.recipientPhone,
              distanceKm: existingDelivery.distanceKm,
              deliveryFee: existingDelivery.deliveryFee,
              paymentStatus: existingDelivery.paymentStatus,
              paymentReference: existingDelivery.paymentReference,
              requestedAt: existingDelivery.requestedAt
            },
            payment: {
              reference: existingDelivery.paymentReference,
              amount: Number(existingDelivery.deliveryFee),
              currency: 'NGN',
              status: 'PAID'
            },
            ridersContacted: 0
          });
        }

        if (
          existingDelivery.paymentStatus === 'PENDING' &&
          existingTransaction.status === 'PENDING' &&
          existingDelivery.paymentInitializationStatus === 'READY' &&
          existingDelivery.paymentAuthorizationUrl &&
          existingDelivery.paymentAccessCode
        ) {
          await client.query('COMMIT');
          dbTransactionOpen = false;

          return res.status(200).json({
            success: true,
            recovered: true,
            message: 'The existing payment checkout has been recovered.',
            delivery: {
              id: existingDelivery.id,
              customerId: existingDelivery.customerId,
              status: existingDelivery.status,
              pickupAddress: existingDelivery.pickupAddress,
              pickupLatitude: existingDelivery.pickupLatitude,
              pickupLongitude: existingDelivery.pickupLongitude,
              dropoffAddress: existingDelivery.dropoffAddress,
              dropoffLatitude: existingDelivery.dropoffLatitude,
              dropoffLongitude: existingDelivery.dropoffLongitude,
              packageDescription: existingDelivery.packageDescription,
              packageType: existingDelivery.packageType,
              packageWeight: existingDelivery.packageWeight,
              recipientName: existingDelivery.recipientName,
              recipientPhone: existingDelivery.recipientPhone,
              distanceKm: existingDelivery.distanceKm,
              deliveryFee: existingDelivery.deliveryFee,
              paymentStatus: existingDelivery.paymentStatus,
              paymentReference: existingDelivery.paymentReference,
              requestedAt: existingDelivery.requestedAt
            },
            payment: {
              authorizationUrl: existingDelivery.paymentAuthorizationUrl,
              accessCode: existingDelivery.paymentAccessCode,
              reference: existingDelivery.paymentReference,
              amount: Number(existingDelivery.deliveryFee),
              currency: 'NGN',
              status: 'PENDING'
            },
            ridersContacted: 0
          });
        }

        if (
          existingDelivery.paymentStatus === 'PENDING' &&
          existingTransaction.status === 'PENDING' &&
          ['INITIALIZING', 'UNKNOWN'].includes(
            existingDelivery.paymentInitializationStatus
          )
        ) {
          await client.query('COMMIT');
          dbTransactionOpen = false;

          return res.status(202).json({
            success: true,
            paymentPending: true,
            reconciliationRequired:
              existingDelivery.paymentInitializationStatus === 'UNKNOWN',
            deliveryId: existingDelivery.id,
            reference: existingDelivery.paymentReference,
            status: 'PENDING',
            initializationStatus:
              existingDelivery.paymentInitializationStatus,
            error: 'The original payment initialization is unresolved. Do not start another checkout or create another delivery.'
          });
        }

        await client.query('ROLLBACK');
        dbTransactionOpen = false;

        return res.status(409).json({
          success: false,
          reconciliationRequired: true,
          deliveryId: existingDelivery.id,
          reference: existingDelivery.paymentReference,
          error: 'The existing delivery payment state is inconsistent and requires reconciliation. No new payment was started.'
        });
      }

      const userResult = await client.query(
        `SELECT id, email
         FROM users
         WHERE id = $1`,
        [req.user.id]
      );

      user = userResult.rows[0];

      if (!user || !user.email) {
        await client.query('ROLLBACK');
        dbTransactionOpen = false;

        return res.status(400).json({
          error: 'A valid customer email is required for payment.'
        });
      }

      const wallet = await ensureFagaWallet(
        client,
        req.user.id
      );

      reference =
        `FAGA-DELIVERY-${req.user.id}-${Date.now()}-${crypto.randomUUID()}`;

      const deliveryResult = await client.query(
        `
        INSERT INTO deliveries (
          customer_id,
          status,
          pickup_address,
          pickup_latitude,
          pickup_longitude,
          dropoff_address,
          dropoff_latitude,
          dropoff_longitude,
          package_description,
          package_type,
          package_weight,
          recipient_name,
          recipient_phone,
          distance_km,
          delivery_fee,
          payment_status,
          payment_reference,
          idempotency_key,
          request_fingerprint,
          payment_initialization_status,
          requested_at,
          updated_at
        )
        VALUES (
          $1,
          'PAYMENT_PENDING',
          $2, $3, $4,
          $5, $6, $7,
          $8, $9, $10,
          $11, $12,
          $13, $14,
          'PENDING',
          $15,
          $16,
          $17,
          'INITIALIZING',
          CURRENT_TIMESTAMP,
          CURRENT_TIMESTAMP
        )
        RETURNING
          id,
          customer_id AS "customerId",
          status,
          pickup_address AS "pickupAddress",
          pickup_latitude AS "pickupLatitude",
          pickup_longitude AS "pickupLongitude",
          dropoff_address AS "dropoffAddress",
          dropoff_latitude AS "dropoffLatitude",
          dropoff_longitude AS "dropoffLongitude",
          package_description AS "packageDescription",
          package_type AS "packageType",
          package_weight AS "packageWeight",
          recipient_name AS "recipientName",
          recipient_phone AS "recipientPhone",
          distance_km AS "distanceKm",
          delivery_fee AS "deliveryFee",
          payment_status AS "paymentStatus",
          payment_reference AS "paymentReference",
          requested_at AS "requestedAt"
        `,
        [
          req.user.id,
          String(pickup.address).trim(),
          pickup.latitude,
          pickup.longitude,
          String(destination.address).trim(),
          destination.latitude,
          destination.longitude,
          packageDescription,
          packageType,
          packageWeight,
          String(recipient.name).trim(),
          String(recipient.phone).trim(),
          Number(distanceKm.toFixed(2)),
          deliveryFee,
          reference,
          idempotencyKey,
          requestFingerprint
        ]
      );

      delivery = deliveryResult.rows[0];

      const transactionResult = await client.query(
        `
        INSERT INTO transactions (
          wallet_id,
          amount,
          type,
          status,
          description,
          payment_provider,
          payment_reference
        )
        VALUES (
          $1,
          $2,
          'DELIVERY_PAYMENT',
          'PENDING',
          $3,
          'paystack',
          $4
        )
        RETURNING
          id,
          amount,
          type,
          status,
          description,
          payment_provider AS "paymentProvider",
          payment_reference AS "paymentReference",
          created_at AS "createdAt"
        `,
        [
          wallet.id,
          -deliveryFee,
          `Payment for standalone delivery #${delivery.id}`,
          reference
        ]
      );

      transaction = transactionResult.rows[0];

      await client.query('COMMIT');
      dbTransactionOpen = false;

    } catch (error) {
      if (dbTransactionOpen) {
        await client.query('ROLLBACK').catch(() => {});
      }

      console.error(
        'FAGA standalone delivery creation error:',
        error
      );

      return res.status(500).json({
        error: 'Unable to create delivery payment request.',
        details:
          process.env.NODE_ENV === 'production'
            ? undefined
            : error.message
      });

    } finally {
      if (!clientReleased) {
        client.release();
        clientReleased = true;
      }
    }

    // The delivery and pending transaction are safely committed.
    // No rider offers are created until verified payment settlement.

    try {
      const paystackResponse = await axios.post(
        'https://api.paystack.co/transaction/initialize',
        {
          email: user.email,
          amount: amountInKobo,
          reference,
          callback_url:
            process.env.PAYSTACK_CALLBACK_URL ||
            'https://faga-frontend-portal.vercel.app/user-portal/dashboard.html',
          metadata: {
            paymentType: 'DELIVERY_PAYMENT',
            billingType: 'standalone_delivery',
            deliveryId: delivery.id,
            userId: req.user.id,
            transactionId: transaction.id,
            amount: deliveryFee
          }
        },
        {
          headers: {
            Authorization:
              `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
            'Content-Type': 'application/json'
          },
          timeout: 15000
        }
      );

      const paystackData = paystackResponse.data?.data;

      if (
        paystackResponse.data?.status !== true ||
        !paystackData?.authorization_url ||
        !paystackData?.access_code ||
        paystackData.reference !== reference
      ) {
        throw new Error(
          paystackResponse.data?.message ||
          'Paystack returned an invalid initialization response.'
        );
      }

      // Persist the original Paystack checkout before returning it.
      const initializationUpdate = await pool.query(
        `
        UPDATE deliveries
        SET payment_initialization_status = 'READY',
            payment_authorization_url = $1,
            payment_access_code = $2,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $3
          AND customer_id = $4
          AND payment_reference = $5
          AND payment_status = 'PENDING'
          AND payment_initialization_status = 'INITIALIZING'
        RETURNING id
        `,
        [
          paystackData.authorization_url,
          paystackData.access_code,
          delivery.id,
          req.user.id,
          reference
        ]
      );

      if (initializationUpdate.rowCount !== 1) {
        // A webhook may have settled this payment before the checkout
        // session could be persisted. Re-read the authoritative state.
        const settlementStateResult = await pool.query(
          `
          SELECT
            d.*,
            t.status AS "transactionStatus"
          FROM deliveries d
          INNER JOIN transactions t
            ON t.payment_reference = d.payment_reference
           AND t.type = 'DELIVERY_PAYMENT'
           AND LOWER(t.payment_provider) = 'paystack'
          INNER JOIN wallets w
            ON w.id = t.wallet_id
           AND w.user_id = d.customer_id
          WHERE d.id = $1
            AND d.customer_id = $2
            AND d.payment_reference = $3
          LIMIT 1
          `,
          [delivery.id, req.user.id, reference]
        );

        const settledDelivery = settlementStateResult.rows[0];

        if (
          settledDelivery &&
          settledDelivery.payment_status === 'PAID' &&
          settledDelivery.transactionStatus === 'COMPLETED' &&
          settledDelivery.payment_completed_at &&
          settledDelivery.status !== 'PAYMENT_PENDING'
        ) {
          return res.status(200).json({
            success: true,
            alreadyPaid: true,
            paymentPending: false,
            message: 'Delivery payment was successfully confirmed.',
            delivery: settledDelivery,
            payment: {
              reference,
              amount: deliveryFee,
              currency: 'NGN',
              status: 'PAID'
            },
            ridersContacted: 0
          });
        }

        return res.status(202).json({
          success: true,
          paymentPending: true,
          reconciliationRequired: true,
          deliveryId: delivery.id,
          reference,
          status: 'PENDING',
          error: 'Paystack returned a checkout session, but FAGA could not safely persist its state. Do not initialize another payment.'
        });
      }

      return res.status(201).json({
        success: true,
        message: 'Delivery created. Complete payment to request a rider.',
        delivery,
        payment: {
          authorizationUrl: paystackData.authorization_url,
          accessCode: paystackData.access_code,
          reference,
          amount: deliveryFee,
          currency: 'NGN',
          status: 'PENDING'
        },
        ridersContacted: 0
      });

    } catch (paystackError) {
      // An initialization error may be ambiguous. Never create another
      // checkout automatically for this delivery or overwrite a payment
      // that a webhook has already settled.
      await pool.query(
        `
        UPDATE deliveries
        SET payment_initialization_status = 'UNKNOWN',
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
          AND customer_id = $2
          AND payment_reference = $3
          AND payment_status = 'PENDING'
          AND payment_initialization_status = 'INITIALIZING'
        `,
        [
          delivery.id,
          req.user.id,
          reference
        ]
      ).catch((updateError) => {
        console.error(
          'FAGA delivery initialization-state update failed:',
          updateError.message
        );
      });

      console.error(
        'FAGA delivery Paystack initialization error:',
        paystackError.response?.data ||
        paystackError.message
      );

      return res.status(502).json({
        success: false,
        paymentPending: true,
        deliveryId: delivery.id,
        reference,
        status: 'PENDING',
        error:
          paystackError.response?.data?.message ||
          'Unable to confirm Paystack initialization. The payment remains pending; do not create another delivery until this reference is reconciled.'
      });
    }
  }
);

app.post(
  '/api/deliveries/payment/verify',
  authorizeRoles('customer'),
  async (req, res) => {
    const reference = String(req.body?.reference || '').trim();

    if (!reference) {
      return res.status(422).json({
        success: false,
        message: 'Payment reference is required.'
      });
    }

    if (!process.env.PAYSTACK_SECRET_KEY) {
      return res.status(503).json({
        success: false,
        message: 'Payment verification is unavailable.'
      });
    }

    try {
      const gatewayResponse = await axios.get(
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
        {
          headers: {
            Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`
          },
          timeout: 15000
        }
      );

      const payment = gatewayResponse.data?.data;

      if (
        gatewayResponse.data?.status !== true ||
        !payment ||
        payment.status !== 'success' ||
        payment.reference !== reference ||
        payment.currency !== 'NGN' ||
        !Number.isSafeInteger(payment.amount) ||
        payment.amount <= 0
      ) {
        return res.status(400).json({
          success: false,
          message: 'Paystack payment verification failed.'
        });
      }

      const metadata = payment.metadata || {};
      const deliveryId = Number(metadata.deliveryId);
      const transactionId = Number(metadata.transactionId);
      const customerId = Number(req.user.id);

      if (
        metadata.billingType !== 'standalone_delivery' ||
        !Number.isSafeInteger(deliveryId) ||
        deliveryId <= 0 ||
        !Number.isSafeInteger(transactionId) ||
        transactionId <= 0 ||
        Number(metadata.userId) !== customerId
      ) {
        return res.status(400).json({
          success: false,
          message: 'Delivery payment metadata is invalid.'
        });
      }

      const settlement = await fagaSettlePaystackPayment(payment);

      if (
        settlement !== 'DELIVERY_PAYMENT' &&
        settlement !== 'ALREADY_SETTLED'
      ) {
        console.error(
          '[DELIVERY-PAYMENT-VERIFY] Unexpected settlement result:',
          settlement
        );

        return res.status(409).json({
          success: false,
          message: 'Delivery payment could not be settled.'
        });
      }

      return res.json({
        success: true,
        message: settlement === 'DELIVERY_PAYMENT'
          ? 'Delivery payment verified. Your delivery is now awaiting a rider.'
          : 'Delivery payment was already settled.',
        deliveryId,
        reference,
        paymentStatus: 'PAID',
        alreadyPaid: settlement === 'ALREADY_SETTLED'
      });

    } catch (error) {
      console.error(
        '[DELIVERY-PAYMENT-VERIFY]',
        error.response?.data || error.message
      );

      return res.status(502).json({
        success: false,
        message: 'Unable to verify and settle the delivery payment. You may retry verification using the same reference.'
      });
    }
  }
);
app.get(
  '/api/deliveries',
  authorizeRoles('customer'),
  async (req, res) => {
    try {
      const result = await pool.query(
        `
        SELECT
          id,
          customer_id AS "customerId",
          rider_id AS "riderId",
          status,
          pickup_address AS "pickupAddress",
          pickup_latitude AS "pickupLatitude",
          pickup_longitude AS "pickupLongitude",
          dropoff_address AS "dropoffAddress",
          dropoff_latitude AS "dropoffLatitude",
          dropoff_longitude AS "dropoffLongitude",
          package_description AS "packageDescription",
          package_type AS "packageType",
          package_weight AS "packageWeight",
          recipient_name AS "recipientName",
          recipient_phone AS "recipientPhone",
          distance_km AS "distanceKm",
          delivery_fee AS "deliveryFee",
          payment_status AS "paymentStatus",
          payment_reference AS "paymentReference",
          payment_completed_at AS "paymentCompletedAt",
          requested_at AS "requestedAt",
          accepted_at AS "acceptedAt",
          picked_up_at AS "pickedUpAt",
          delivered_at AS "deliveredAt",
          cancelled_at AS "cancelledAt"
        FROM deliveries
        WHERE customer_id = $1
        ORDER BY created_at DESC
        `,
        [req.user.id]
      );

      return res.json(result.rows);
    } catch (error) {
      console.error('FAGA delivery history error:', error);

      return res.status(500).json({
        error: 'Unable to retrieve deliveries.'
      });
    }
  }
);


// ==================================================
// CUSTOMER / RIDER: GET ONE DELIVERY
// ==================================================

app.get(
  '/api/deliveries/:id',
  authorizeRoles('customer', 'rider'),
  async (req, res) => {
    const deliveryId = Number.parseInt(req.params.id, 10);

    if (!Number.isInteger(deliveryId) || deliveryId <= 0) {
      return res.status(400).json({
        error: 'Invalid delivery ID.'
      });
    }

    try {
      const delivery = await getAuthorizedDelivery(
        deliveryId,
        req.user.id
      );

      if (!delivery) {
        return res.status(404).json({
          error: 'Delivery not found.'
        });
      }

      return res.json(delivery);
    } catch (error) {
      console.error('FAGA delivery lookup error:', error);

      return res.status(500).json({
        error: 'Unable to retrieve delivery.'
      });
    }
  }
);


// ==================================================
// RIDER: VIEW DELIVERY OFFERS
// ==================================================

app.get(
  '/api/rider/delivery-offers',
  authorizeRoles('rider'),
  async (req, res) => {
    try {
      const result = await pool.query(
        `
        SELECT
          dm.id AS "matchId",
          dm.delivery_id AS "deliveryId",
          dm.status AS "matchStatus",
          dm.offered_at AS "offeredAt",
          d.pickup_address AS "pickupAddress",
          d.dropoff_address AS "dropoffAddress",
          d.pickup_latitude AS "pickupLatitude",
          d.pickup_longitude AS "pickupLongitude",
          d.dropoff_latitude AS "dropoffLatitude",
          d.dropoff_longitude AS "dropoffLongitude",
          d.package_description AS "packageDescription",
          d.package_type AS "packageType",
          d.package_weight AS "packageWeight",
          d.distance_km AS "distanceKm",
          d.delivery_fee AS "deliveryFee",
          u.name AS "customerName"
        FROM delivery_matches dm
        INNER JOIN deliveries d ON d.id = dm.delivery_id
        INNER JOIN users u ON u.id = d.customer_id
        WHERE dm.rider_id = $1
          AND dm.status = 'OFFERED'
          AND d.status = 'PENDING'
        ORDER BY dm.offered_at DESC
        `,
        [req.user.id]
      );

      return res.json(result.rows);
    } catch (error) {
      console.error('FAGA rider delivery offers error:', error);
      return res.status(500).json({
        error: 'Unable to retrieve delivery offers.'
      });
    }
  }
);


// ==================================================
// RIDER: ACCEPT DELIVERY
// ==================================================

app.post(
  '/api/rider/deliveries/:id/accept',
  authorizeRoles('rider'),
  async (req, res) => {
    const deliveryId = Number.parseInt(req.params.id, 10);

    if (!Number.isInteger(deliveryId) || deliveryId <= 0) {
      return res.status(400).json({
        error: 'Invalid delivery ID.'
      });
    }

    const client = await pool.connect();
    let transactionStarted = false;

    try {
      await client.query('BEGIN');
      transactionStarted = true;

      // Lock rider first to serialize all job assignments.
      const riderResult = await client.query(
        `
        SELECT id, role, COALESCE(rider_available, FALSE) AS "riderAvailable"
        FROM users
        WHERE id = $1
        FOR UPDATE
        `,
        [req.user.id]
      );

      const rider = riderResult.rows[0];

      if (!rider || rider.role !== 'rider') {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(404).json({
          error: 'Rider account not found.'
        });
      }

      if (rider.riderAvailable !== true) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(409).json({
          error: 'You must be online before accepting a delivery.'
        });
      }

      const activeRide = await client.query(
        `
        SELECT id FROM rides
        WHERE driver_id = $1
          AND status IN (
            'DRIVER_ASSIGNED',
            'DRIVER_ARRIVING',
            'DRIVER_ARRIVED',
            'IN_PROGRESS'
          )
        LIMIT 1
        `,
        [req.user.id]
      );

      if (activeRide.rows.length > 0) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(409).json({
          error: 'You already have an active ride.'
        });
      }

      const activeDelivery = await client.query(
        `
        SELECT id FROM deliveries
        WHERE rider_id = $1
          AND status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
        LIMIT 1
        `,
        [req.user.id]
      );

      if (activeDelivery.rows.length > 0) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(409).json({
          error: 'You already have an active delivery.'
        });
      }

      // Lock delivery only after locking the rider.
      const deliveryResult = await client.query(
        `
        SELECT id, status
        FROM deliveries
        WHERE id = $1
        FOR UPDATE
        `,
        [deliveryId]
      );

      if (!deliveryResult.rows.length) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(404).json({
          error: 'Delivery not found.'
        });
      }

      if (deliveryResult.rows[0].status !== 'PENDING') {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(409).json({
          error: 'This delivery is no longer available.'
        });
      }

      const matchResult = await client.query(
        `
        SELECT id
        FROM delivery_matches
        WHERE delivery_id = $1
          AND rider_id = $2
          AND status = 'OFFERED'
        FOR UPDATE
        `,
        [deliveryId, req.user.id]
      );

      if (!matchResult.rows.length) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(403).json({
          error: 'This delivery offer is not available to you.'
        });
      }

      const updateResult = await client.query(
        `
        UPDATE deliveries
        SET rider_id = $1,
            status = 'ASSIGNED',
            accepted_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
          AND status = 'PENDING'
        RETURNING *
        `,
        [req.user.id, deliveryId]
      );

      if (!updateResult.rows.length) {
        throw new Error('Delivery assignment could not be completed.');
      }

      await client.query(
        `
        UPDATE delivery_matches
        SET status = 'ACCEPTED',
            responded_at = CURRENT_TIMESTAMP
        WHERE delivery_id = $1
          AND rider_id = $2
        `,
        [deliveryId, req.user.id]
      );

      await client.query(
        `
        UPDATE delivery_matches
        SET status = 'EXPIRED',
            responded_at = CURRENT_TIMESTAMP
        WHERE delivery_id = $1
          AND rider_id <> $2
          AND status = 'OFFERED'
        `,
        [deliveryId, req.user.id]
      );

      await client.query('COMMIT');
      transactionStarted = false;

      return res.json({
        success: true,
        message: 'Delivery accepted successfully.',
        delivery: updateResult.rows[0]
      });

    } catch (error) {
      if (transactionStarted) {
        await client.query('ROLLBACK').catch(() => {});
      }

      console.error('FAGA delivery acceptance error:', error);

      return res.status(500).json({
        error: 'Unable to accept delivery.'
      });
    } finally {
      client.release();
    }
  }
);


// ==================================================
// RIDER: DECLINE DELIVERY
// ==================================================

app.post(
  '/api/rider/deliveries/:id/decline',
  authorizeRoles('rider'),
  async (req, res) => {
    const deliveryId = Number.parseInt(req.params.id, 10);

    if (!Number.isInteger(deliveryId) || deliveryId <= 0) {
      return res.status(400).json({
        error: 'Invalid delivery ID.'
      });
    }

    try {
      const result = await pool.query(
        `
        UPDATE delivery_matches
        SET status = 'DECLINED',
            responded_at = CURRENT_TIMESTAMP
        WHERE delivery_id = $1
          AND rider_id = $2
          AND status = 'OFFERED'
        RETURNING
          id,
          delivery_id AS "deliveryId",
          status
        `,
        [deliveryId, req.user.id]
      );

      if (!result.rows.length) {
        return res.status(404).json({
          error: 'Active delivery offer not found.'
        });
      }

      return res.json({
        success: true,
        message: 'Delivery offer declined.',
        match: result.rows[0]
      });
    } catch (error) {
      console.error('FAGA delivery decline error:', error);
      return res.status(500).json({
        error: 'Unable to decline delivery.'
      });
    }
  }
);


// ==================================================
// ADMIN: ASSIGN RIDER TO DELIVERY
// ==================================================

app.patch(
  '/api/deliveries/:id/assign-rider',
  authorizeRoles('admin'),
  async (req, res) => {
    const riderId = Number.parseInt(req.body?.riderId, 10);
    const deliveryId = Number.parseInt(req.params.id, 10);

    if (
      !Number.isInteger(riderId) || riderId <= 0 ||
      !Number.isInteger(deliveryId) || deliveryId <= 0
    ) {
      return res.status(422).json({
        error: 'Valid rider ID and delivery ID are required.'
      });
    }

    const client = await pool.connect();
    let transactionStarted = false;

    try {
      await client.query('BEGIN');
      transactionStarted = true;

      // All assignment paths lock the rider before the delivery.
      const riderResult = await client.query(
        `
        SELECT id, role, COALESCE(rider_available, FALSE) AS "riderAvailable"
        FROM users
        WHERE id = $1
        FOR UPDATE
        `,
        [riderId]
      );

      const rider = riderResult.rows[0];

      if (!rider || rider.role !== 'rider') {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(404).json({
          error: 'Rider account not found.'
        });
      }

      if (rider.riderAvailable !== true) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(409).json({
          error: 'The selected rider is not online.'
        });
      }

      const activeRide = await client.query(
        `
        SELECT id FROM rides
        WHERE driver_id = $1
          AND status IN (
            'DRIVER_ASSIGNED',
            'DRIVER_ARRIVING',
            'DRIVER_ARRIVED',
            'IN_PROGRESS'
          )
        LIMIT 1
        `,
        [riderId]
      );

      const activeDelivery = await client.query(
        `
        SELECT id FROM deliveries
        WHERE rider_id = $1
          AND status IN ('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT')
        LIMIT 1
        `,
        [riderId]
      );

      if (
        activeRide.rows.length > 0 ||
        activeDelivery.rows.length > 0
      ) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(409).json({
          error: 'The selected rider already has an active job.'
        });
      }

      const deliveryResult = await client.query(
        `
        SELECT id
        FROM deliveries
        WHERE id = $1
          AND status = 'PENDING'
          AND rider_id IS NULL
        FOR UPDATE
        `,
        [deliveryId]
      );

      if (!deliveryResult.rows.length) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(409).json({
          error: 'Delivery not found or is no longer available for assignment.'
        });
      }

      const updateResult = await client.query(
        `
        UPDATE deliveries
        SET rider_id = $1,
            status = 'ASSIGNED',
            accepted_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
          AND status = 'PENDING'
          AND rider_id IS NULL
        RETURNING
          id,
          customer_id AS "customerId",
          rider_id AS "riderId",
          status,
          pickup_address AS "pickupAddress",
          dropoff_address AS "dropoffAddress"
        `,
        [riderId, deliveryId]
      );

      if (!updateResult.rows.length) {
        throw new Error('Delivery assignment could not be completed.');
      }

      await client.query(
        `
        UPDATE delivery_matches
        SET status = CASE
              WHEN rider_id = $2 THEN 'ACCEPTED'
              ELSE 'EXPIRED'
            END,
            responded_at = CURRENT_TIMESTAMP
        WHERE delivery_id = $1
          AND status = 'OFFERED'
        `,
        [deliveryId, riderId]
      );

      await client.query('COMMIT');
      transactionStarted = false;

      return res.json({
        success: true,
        delivery: updateResult.rows[0]
      });

    } catch (error) {
      if (transactionStarted) {
        await client.query('ROLLBACK').catch(() => {});
      }

      console.error('FAGA admin delivery assignment error:', error);

      return res.status(500).json({
        error: 'Unable to assign rider to delivery.'
      });
    } finally {
      client.release();
    }
  }
);

async function getAuthorizedDelivery(
  deliveryId,
  userId
) {

  const result =
    await pool.query(
      `
      SELECT

        d.*,

        u.name
          AS "riderName",

        u.email
          AS "riderEmail"

      FROM deliveries d

      LEFT JOIN users u
        ON u.id = d.rider_id

      WHERE
        d.id = $1

        AND (
          d.customer_id = $2
          OR d.rider_id = $2
        )
      `,
      [
        deliveryId,
        userId
      ]
    );


  return (
    result.rows[0] ||
    null
  );
}


// ==================================================
// RIDER: MARK PACKAGE PICKED UP
// ==================================================

app.post(
  '/api/rider/deliveries/:id/pickup',

  authorizeRoles('rider'),

  async (req, res) => {

    const deliveryId =
      Number.parseInt(
        req.params.id,
        10
      );


    if (
      !Number.isInteger(
        deliveryId
      )
    ) {

      return res.status(400).json({
        error:
          'Invalid delivery ID.'
      });
    }


    try {

      const result =
        await pool.query(
          `
          UPDATE deliveries

          SET

            status = 'PICKED_UP',

            picked_up_at =
              CURRENT_TIMESTAMP,

            updated_at =
              CURRENT_TIMESTAMP

          WHERE
            id = $1

            AND rider_id = $2

            AND status = 'ASSIGNED'

          RETURNING *
          `,
          [
            deliveryId,
            req.user.id
          ]
        );


      if (
        result.rows.length === 0
      ) {

        const delivery =
          await getAuthorizedDelivery(
            deliveryId,
            req.user.id
          );


        if (!delivery) {

          return res.status(404).json({
            error:
              'Delivery not found.'
          });
        }


        return res.status(409).json({
          error:
            `Delivery cannot be marked as picked up from its current status: ${delivery.status}.`
        });
      }


      return res.json({

        success: true,

        message:
          'Package marked as picked up.',

        delivery:
          result.rows[0]

      });

    } catch (error) {

      console.error(
        'Pickup update error:',
        error
      );

      return res.status(500).json({
        error:
          'Unable to update pickup status.'
      });
    }
  }
);


// ==================================================
// RIDER: START DELIVERY / TRANSIT
// ==================================================

app.post(
  '/api/rider/deliveries/:id/start',

  authorizeRoles('rider'),

  async (req, res) => {

    const deliveryId =
      Number.parseInt(
        req.params.id,
        10
      );


    if (
      !Number.isInteger(
        deliveryId
      )
    ) {

      return res.status(400).json({
        error:
          'Invalid delivery ID.'
      });
    }


    try {

      const result =
        await pool.query(
          `
          UPDATE deliveries

          SET

            status = 'IN_TRANSIT',

            updated_at =
              CURRENT_TIMESTAMP

          WHERE
            id = $1

            AND rider_id = $2

            AND status = 'PICKED_UP'

          RETURNING *
          `,
          [
            deliveryId,
            req.user.id
          ]
        );


      if (
        result.rows.length === 0
      ) {

        const delivery =
          await getAuthorizedDelivery(
            deliveryId,
            req.user.id
          );


        if (!delivery) {

          return res.status(404).json({
            error:
              'Delivery not found.'
          });
        }


        return res.status(409).json({
          error:
            `Delivery cannot start from its current status: ${delivery.status}.`
        });
      }


      return res.json({

        success: true,

        message:
          'Delivery is now in transit.',

        delivery:
          result.rows[0]

      });

    } catch (error) {

      console.error(
        'Transit status update error:',
        error
      );

      return res.status(500).json({
        error:
          'Unable to start delivery.'
      });
    }
  }
);


// ==================================================
// RIDER: UPDATE LIVE DELIVERY LOCATION
// ==================================================

app.post(
  '/api/rider/deliveries/:id/location',

  authorizeRoles('rider'),

  async (req, res) => {

    const deliveryId =
      Number.parseInt(
        req.params.id,
        10
      );

    const latitude =
      Number(req.body.latitude);

    const longitude =
      Number(req.body.longitude);


    if (
      !Number.isInteger(
        deliveryId
      )
    ) {

      return res.status(400).json({
        error:
          'Invalid delivery ID.'
      });
    }


    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||

      latitude < -90 ||
      latitude > 90 ||

      longitude < -180 ||
      longitude > 180
    ) {

      return res.status(400).json({
        error:
          'Valid latitude and longitude are required.'
      });
    }


    try {

      const delivery =
        await getAuthorizedDelivery(
          deliveryId,
          req.user.id
        );


      if (!delivery) {

        return res.status(404).json({
          error:
            'Delivery not found.'
        });
      }


      if (
        Number(delivery.rider_id) !==
        Number(req.user.id)
      ) {

        return res.status(403).json({
          error:
            'Only the assigned rider can update this delivery location.'
        });
      }


      if (
        ![
          'ASSIGNED',
          'PICKED_UP',
          'IN_TRANSIT'
        ].includes(
          delivery.status
        )
      ) {

        return res.status(409).json({
          error:
            `Location updates are not allowed while the delivery is ${delivery.status}.`
        });
      }


      const result =
        await pool.query(
          `
          INSERT INTO telemetries (
            delivery_id,
            latitude,
            longitude
          )

          VALUES (
            $1,
            $2,
            $3
          )

          RETURNING

            delivery_id
              AS "deliveryId",

            latitude,

            longitude,

            created_at
              AS "createdAt"
          `,
          [
            deliveryId,
            latitude,
            longitude
          ]
        );


      return res.status(201).json({

        success: true,

        location:
          result.rows[0]

      });

    } catch (error) {

      console.error(
        'Delivery location update error:',
        error
      );

      return res.status(500).json({
        error:
          'Unable to update delivery location.'
      });
    }
  }
);
// ==================================================
// CUSTOMER OR ASSIGNED RIDER:
// VIEW DELIVERY TRACKING
// ==================================================

app.get(
  '/api/deliveries/:id/tracking',

  async (req, res) => {

    const deliveryId =
      Number.parseInt(
        req.params.id,
        10
      );


    if (
      !Number.isInteger(
        deliveryId
      )
    ) {

      return res.status(400).json({
        error:
          'Invalid delivery ID.'
      });
    }


    try {

      const delivery =
        await getAuthorizedDelivery(
          deliveryId,
          req.user.id
        );


      if (!delivery) {

        return res.status(404).json({
          error:
            'Delivery not found.'
        });
      }


      const locationsResult =
        await pool.query(
          `
          SELECT

            id,

            latitude,

            longitude,

            created_at
              AS "timestamp"

          FROM telemetries

          WHERE delivery_id = $1

          ORDER BY
            created_at DESC

          LIMIT 100
          `,
          [deliveryId]
        );


      return res.json({

        success: true,

        delivery,

        currentLocation:
          locationsResult.rows[0] ||
          null,

        locations:
          locationsResult.rows

      });

    } catch (error) {

      console.error(
        'FAGA delivery tracking error:',
        error
      );

      return res.status(500).json({
        error:
          'Unable to retrieve delivery tracking.'
      });
    }
  }
);


// ==================================================
// RIDER: COMPLETE DELIVERY
// ==================================================

app.post(
  '/api/rider/deliveries/:id/complete',
  authorizeRoles('rider'),
  async (req, res) => {
    const deliveryId = Number.parseInt(req.params.id, 10);

    if (!Number.isSafeInteger(deliveryId) || deliveryId <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid delivery ID.'
      });
    }

    const client = await pool.connect();
    let transactionOpen = false;

    try {
      await client.query('BEGIN');
      transactionOpen = true;

      const deliveryResult = await client.query(
        `SELECT *
         FROM deliveries
         WHERE id = $1
           AND rider_id = $2
         FOR UPDATE`,
        [deliveryId, req.user.id]
      );

      const delivery = deliveryResult.rows[0];

      if (!delivery) {
        await client.query('ROLLBACK');
        transactionOpen = false;

        return res.status(404).json({
          success: false,
          message: 'Delivery not found.'
        });
      }

      const payoutReference = `FAGA-DELIVERY-PAYOUT-${deliveryId}`;

      if (delivery.status === 'DELIVERED') {
        const existingPayout = await client.query(
          `SELECT
             t.id,
             t.wallet_id,
             t.amount,
             t.type,
             t.status,
             w.user_id AS wallet_user_id
           FROM transactions t
           LEFT JOIN wallets w ON w.id = t.wallet_id
           WHERE t.payment_provider = 'faga'
             AND t.payment_reference = $1
           LIMIT 1`,
          [payoutReference]
        );

        const payout = existingPayout.rows[0];
        const expectedDeliveryFee = Number(delivery.delivery_fee);

        const payoutIsValid =
          payout &&
          Number(payout.wallet_user_id) === Number(req.user.id) &&
          Number.isFinite(expectedDeliveryFee) &&
          expectedDeliveryFee > 0 &&
          Math.round(Number(payout.amount) * 100) ===
            Math.round(expectedDeliveryFee * 100) &&
          payout.type === 'DELIVERY_EARNING' &&
          payout.status === 'COMPLETED';

        if (!payoutIsValid) {
          await client.query('ROLLBACK');
          transactionOpen = false;

          return res.status(409).json({
            success: false,
            message: 'Delivery is already marked delivered, but its rider payout is missing or failed integrity validation. Administrative reconciliation is required.'
          });
        }

        await client.query('COMMIT');
        transactionOpen = false;

        return res.json({
          success: true,
          alreadyCompleted: true,
          payoutStatus: 'COMPLETED',
          message: 'Delivery was already completed and its rider payout passed integrity validation.',
          deliveryId
        });
      }
      if (delivery.status !== 'IN_TRANSIT') {
        await client.query('ROLLBACK');
        transactionOpen = false;

        return res.status(409).json({
          success: false,
          message: `Delivery cannot be completed from its current status: ${delivery.status}.`
        });
      }

      const packageType = String(delivery.package_type || '').toUpperCase();

      if (packageType === 'MARKETPLACE') {
        const orderResult = await client.query(
          `SELECT id
           FROM marketplace_orders
           WHERE delivery_id = $1
             AND payment_status = 'PAID'
           FOR UPDATE`,
          [deliveryId]
        );

        if (!orderResult.rows.length) {
          await client.query('ROLLBACK');
          transactionOpen = false;

          return res.status(409).json({
            success: false,
            message: 'The linked marketplace order is not confirmed as paid. Rider payout is blocked.'
          });
        }
      } else if (delivery.payment_status !== 'PAID') {
        await client.query('ROLLBACK');
        transactionOpen = false;

        return res.status(409).json({
          success: false,
          message: 'Delivery payment must be confirmed before rider payout.'
        });
      }

      const deliveryFee = Number(delivery.delivery_fee);

      if (!Number.isFinite(deliveryFee) || deliveryFee <= 0) {
        throw new Error('Delivery fee is invalid; rider payout cannot be calculated.');
      }

      const riderWallet = await ensureFagaWallet(
        client,
        req.user.id
      );

      // The unique FAGA payout reference prevents a second credit.
      // The ledger insert and wallet credit share this DB transaction.
      const payoutInsert = await client.query(
        `INSERT INTO transactions (
           wallet_id,
           amount,
           type,
           status,
           description,
           payment_provider,
           payment_reference
         )
         VALUES (
           $1,
           $2,
           'DELIVERY_EARNING',
           'COMPLETED',
           $3,
           'faga',
           $4
         )
         ON CONFLICT (payment_provider, payment_reference)
         WHERE payment_reference IS NOT NULL
         DO NOTHING
         RETURNING id`,
        [
          riderWallet.id,
          deliveryFee,
          `Full delivery earnings for FAGA delivery #${deliveryId}`,
          payoutReference
        ]
      );

      if (payoutInsert.rows.length) {
        await client.query(
          `UPDATE wallets
           SET balance = balance + $1,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $2`,
          [deliveryFee, riderWallet.id]
        );
      } else {
        const existingPayout = await client.query(
          `SELECT wallet_id, amount, type, status
           FROM transactions
           WHERE payment_provider = 'faga'
             AND payment_reference = $1
           LIMIT 1`,
          [payoutReference]
        );

        const payout = existingPayout.rows[0];

        if (
          !payout ||
          Number(payout.wallet_id) !== Number(riderWallet.id) ||
          Math.round(Number(payout.amount) * 100) !== Math.round(deliveryFee * 100) ||
          payout.type !== 'DELIVERY_EARNING' ||
          payout.status !== 'COMPLETED'
        ) {
          throw new Error('Existing delivery payout failed integrity validation.');
        }
      }

      const deliveryUpdate = await client.query(
        `UPDATE deliveries
         SET status = 'DELIVERED',
             delivered_at = COALESCE(delivered_at, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
           AND rider_id = $2
           AND status = 'IN_TRANSIT'
         RETURNING *`,
        [deliveryId, req.user.id]
      );

      if (!deliveryUpdate.rows.length) {
        throw new Error('Delivery status could not be updated after payout processing.');
      }

      await client.query('COMMIT');
      transactionOpen = false;

      return res.json({
        success: true,
        message: 'Delivery completed and rider payout recorded successfully.',
        delivery: deliveryUpdate.rows[0],
        payout: {
          type: 'DELIVERY_EARNING',
          amount: deliveryFee,
          currency: 'NGN',
          status: 'COMPLETED',
          alreadyCredited: payoutInsert.rows.length === 0
        }
      });

    } catch (error) {
      if (transactionOpen) {
        await client.query('ROLLBACK').catch(() => {});
      }

      console.error(
        '[FAGA-DELIVERY-COMPLETION-PAYOUT]',
        error.message
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to complete delivery and record rider payout.'
      });

    } finally {
      client.release();
    }
  }
);
// ==================================================
// CUSTOMER: CANCEL DELIVERY
// ==================================================

app.post(
  '/api/deliveries/:id/cancel',

  authorizeRoles('customer'),

  async (req, res) => {

    const deliveryId =
      Number.parseInt(
        req.params.id,
        10
      );


    if (
      !Number.isInteger(
        deliveryId
      )
    ) {

      return res.status(400).json({
        error:
          'Invalid delivery ID.'
      });
    }


    const client =
      await pool.connect();


    try {

      await client.query(
        'BEGIN'
      );


      /*
       * Lock the delivery row so a rider
       * cannot accept/update it at the
       * same time the customer cancels it.
       */

      const deliveryResult =
        await client.query(
          `
          SELECT

            id,

            customer_id,

            rider_id,

            status

          FROM deliveries

          WHERE id = $1

          FOR UPDATE
          `,
          [deliveryId]
        );


      if (
        deliveryResult.rows.length === 0
      ) {

        await client.query(
          'ROLLBACK'
        );

        return res.status(404).json({
          error:
            'Delivery not found.'
        });
      }


      const delivery =
        deliveryResult.rows[0];


      if (
        Number(delivery.customer_id) !==
        Number(req.user.id)
      ) {

        await client.query(
          'ROLLBACK'
        );

        return res.status(403).json({
          error:
            'You are not authorized to cancel this delivery.'
        });
      }


      /*
       * A customer can only cancel
       * before the package has been picked up.
       */

      if (
        ![
          'PENDING',
          'ASSIGNED'
        ].includes(
          delivery.status
        )
      ) {

        await client.query(
          'ROLLBACK'
        );

        return res.status(409).json({
          error:
            `This delivery cannot be cancelled while it is ${delivery.status}.`
        });
      }


      const updateResult =
        await client.query(
          `
          UPDATE deliveries

          SET

            status = 'CANCELLED',

            cancelled_at =
              CURRENT_TIMESTAMP,

            updated_at =
              CURRENT_TIMESTAMP

          WHERE id = $1

          RETURNING *
          `,
          [deliveryId]
        );


      /*
       * Expire all outstanding rider
       * offers for this delivery.
       */

      await client.query(
        `
        UPDATE delivery_matches

        SET

          status = 'EXPIRED',

          responded_at =
            CURRENT_TIMESTAMP

        WHERE

          delivery_id = $1

          AND status IN (
            'OFFERED',
            'ACCEPTED'
          )
        `,
        [deliveryId]
      );


      await client.query(
        'COMMIT'
      );


      return res.json({

        success: true,

        message:
          'Delivery cancelled successfully.',

        delivery:
          updateResult.rows[0]

      });

    } catch (error) {

      await client.query(
        'ROLLBACK'
      );

      console.error(
        'FAGA delivery cancellation error:',
        error
      );

      return res.status(500).json({
        error:
          'Unable to cancel delivery.'
      });

    } finally {

      client.release();

    }
  }
);

// =========================================================
// FEATURE 3 ENDPOINTS: SECURED MARKETPLACE & RESTAURANTS
// =========================================================


// SELLER: Update Marketplace Pickup Location
app.put('/api/marketplace/seller/location', authorizeRoles('seller'), async (req, res) => {
  const { pickupAddress, latitude, longitude } = req.body || {};

  const address = typeof pickupAddress === 'string'
    ? pickupAddress.trim()
    : '';

  if (
    !address ||
    address.length > 1000 ||
    latitude === undefined ||
    latitude === null ||
    String(latitude).trim() === '' ||
    longitude === undefined ||
    longitude === null ||
    String(longitude).trim() === ''
  ) {
    return res.status(422).json({
      success: false,
      message: 'Pickup address, latitude, and longitude are required.'
    });
  }

  const lat = Number(latitude);
  const lon = Number(longitude);

  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    lat < -90 ||
    lat > 90 ||
    lon < -180 ||
    lon > 180
  ) {
    return res.status(422).json({
      success: false,
      message: 'Valid geographic coordinates are required.'
    });
  }

  try {
    const result = await pool.query(
      `UPDATE seller_profiles
       SET business_address = $1,
           latitude = $2,
           longitude = $3
       WHERE user_id = $4
       RETURNING id, store_name, business_address, latitude, longitude`,
      [address, lat, lon, req.user.id]
    );

    if (!result.rows.length) {
      return res.status(404).json({
        success: false,
        message: 'Seller profile registry missing.'
      });
    }

    return res.json({
      success: true,
      message: 'Marketplace pickup location updated successfully.',
      location: result.rows[0]
    });
  } catch (error) {
    console.error('Seller pickup location update failure:', error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to update marketplace pickup location.'
    });
  }
});

// CUSTOMER: Browse Marketplace Products
app.get('/api/marketplace/products', authorizeRoles('customer'), async (req, res) => {
  const rawStoreId = req.query.storeId;
  const storeId = rawStoreId === undefined ? null : Number(rawStoreId);

  const category =
    typeof req.query.category === 'string'
      ? req.query.category.trim()
      : '';

  const search =
    typeof req.query.search === 'string'
      ? req.query.search.trim()
      : '';

  if (
    (storeId !== null &&
      (!Number.isInteger(storeId) || storeId <= 0)) ||
    category.length > 100 ||
    search.length > 100
  ) {
    return res.status(422).json({
      success: false,
      message: 'Invalid Marketplace search or filter parameters.'
    });
  }

  try {
    const result = await pool.query(
      `SELECT
         mp.id,
         mp.store_id,
         mp.name,
         mp.description,
         mp.price,
         mp.inventory_count,
         mp.category,
         mp.is_available,
         mp.created_at,
         mp.updated_at,
         sp.store_name,
         sp.store_type,
         sp.business_address,
         sp.is_open
       FROM marketplace_products mp
       INNER JOIN seller_profiles sp ON sp.id = mp.store_id
       WHERE mp.is_available = TRUE
         AND mp.inventory_count > 0
         AND sp.is_open = TRUE
         AND ($1::int IS NULL OR mp.store_id = $1)
         AND ($2::text = '' OR mp.category = $2)
         AND (
           $3::text = ''
           OR mp.name ILIKE '%' || $3 || '%'
           OR COALESCE(mp.description, '') ILIKE '%' || $3 || '%'
         )
       ORDER BY mp.created_at DESC, mp.id DESC
       LIMIT 100`,
      [storeId, category, search]
    );

    return res.json({
      success: true,
      products: result.rows
    });
  } catch (error) {
    console.error('[MARKETPLACE-CATALOGUE-ERROR]', error.message);

    return res.status(500).json({
      success: false,
      message: 'Unable to load Marketplace products.'
    });
  }
});
// MERCHANT/RESTAURANT: Create Product
app.post('/api/marketplace/products', authorizeRoles('seller'), async (req, res) => {
  const { name, description, price, inventoryCount, category } = req.body;

  if (!name || typeof price !== 'number' || price < 0) {
    return res.status(422).json({ success: false, message: 'Valid name and a non-negative price are required.' });
  }

  try {
    const profile = await pool.query('SELECT id FROM seller_profiles WHERE user_id = \$1 LIMIT 1', [req.user.id]);
    if (!profile.rows.length) {
      return res.status(404).json({ success: false, message: 'Seller profile registry missing.' });
    }

    const result = await pool.query(
      `INSERT INTO marketplace_products (store_id, name, description, price, inventory_count, category)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [profile.rows[0].id, name.trim(), description || null, price, inventoryCount || 0, category || null]
    );

    return res.status(201).json({ success: true, product: result.rows[0] });
  } catch (error) {
    console.error('Product creation failure:', error.message);
    return res.status(500).json({ success: false, message: 'Unable to save product item.' });
  }
});

// CUSTOMER: Secure Checkout with Concurrency Lock
app.post('/api/marketplace/orders', authorizeRoles('customer'), async (req, res) => {
  const {
    storeId,
    items,
    deliveryAddress,
    paymentMethod,
    latitude,
    longitude
  } = req.body || {};

  const storeIdValue = Number(storeId);
  const destinationLatitude = Number(latitude);
  const destinationLongitude = Number(longitude);

  if (
    !Number.isInteger(storeIdValue) ||
    storeIdValue <= 0 ||
    !Array.isArray(items) ||
    items.length === 0 ||
    typeof deliveryAddress !== 'string' ||
    !deliveryAddress.trim() ||
    deliveryAddress.trim().length > 1000
  ) {
    return res.status(422).json({
      success: false,
      message: 'A valid store, cart inventory, and delivery address are required.'
    });
  }

  if (
    latitude === undefined ||
    latitude === null ||
    String(latitude).trim() === '' ||
    longitude === undefined ||
    longitude === null ||
    String(longitude).trim() === '' ||
    !Number.isFinite(destinationLatitude) ||
    !Number.isFinite(destinationLongitude) ||
    destinationLatitude < -90 ||
    destinationLatitude > 90 ||
    destinationLongitude < -180 ||
    destinationLongitude > 180
  ) {
    return res.status(422).json({
      success: false,
      message: 'Valid customer delivery coordinates are required.'
    });
  }

  for (const entry of items) {
    if (
      !entry ||
      !Number.isInteger(Number(entry.productId)) ||
      Number(entry.productId) <= 0 ||
      !Number.isInteger(Number(entry.quantity)) ||
      Number(entry.quantity) <= 0
    ) {
      return res.status(422).json({
        success: false,
        message: 'Every cart item must have a valid product ID and positive whole-number quantity.'
      });
    }
  }

  const productIds = items.map(entry => Number(entry.productId));
  if (new Set(productIds).size !== productIds.length) {
    return res.status(422).json({
      success: false,
      message: 'Duplicate product IDs are not allowed in one marketplace order. Combine quantities for each product.'
    });
  }
  // Require a stable client-generated key for safe checkout retries.
  const idempotencyKey = String(
    req.get('Idempotency-Key') || ''
  ).trim();

  if (!/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
    return res.status(400).json({
      success: false,
      message: 'A valid Idempotency-Key header is required. Reuse the same key when retrying checkout.'
    });
  }

  // Canonicalize cart items so their ordering does not change the fingerprint.
  const fingerprintItems = items
    .map(entry => ({
      productId: Number(entry.productId),
      quantity: Number(entry.quantity)
    }))
    .sort((a, b) => a.productId - b.productId);

  const requestFingerprint = crypto
    .createHash('sha256')
    .update(JSON.stringify({
      storeId: storeIdValue,
      items: fingerprintItems,
      deliveryAddress: deliveryAddress.trim(),
      latitude: destinationLatitude,
      longitude: destinationLongitude,
      paymentMethod: String(paymentMethod || 'CARD').trim().toUpperCase()
    }))
    .digest('hex');
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Serialize concurrent submissions using the same customer/key pair.
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`${req.user.id}:${idempotencyKey}`]
    );

    // Recover an existing order before checking or deducting inventory again.
    const existingOrderResult = await client.query(
      `SELECT
         id,
         request_fingerprint,
         total_amount,
         delivery_fee,
         distance_km,
         payment_status,
         status
       FROM marketplace_orders
       WHERE customer_id = $1
         AND idempotency_key = $2
       LIMIT 1
       FOR UPDATE`,
      [req.user.id, idempotencyKey]
    );

    const existingOrder = existingOrderResult.rows[0];

    if (existingOrder) {
      if (
        !existingOrder.request_fingerprint ||
        existingOrder.request_fingerprint !== requestFingerprint
      ) {
        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          message: 'This Idempotency-Key was already used with different checkout details. Use a new key for a different order.'
        });
      }

      await client.query('COMMIT');

      const existingSubtotal = Number(existingOrder.total_amount);
      const existingDeliveryFee = Number(existingOrder.delivery_fee);

      return res.status(200).json({
        success: true,
        message: 'Existing marketplace order recovered.',
        idempotentReplay: true,
        orderId: existingOrder.id,
        subtotal: existingSubtotal,
        deliveryFee: existingDeliveryFee,
        distanceKm: Number(existingOrder.distance_km),
        totalPayable: existingSubtotal + existingDeliveryFee,
        total: existingSubtotal + existingDeliveryFee,
        paymentStatus: existingOrder.payment_status,
        status: existingOrder.status
      });
    }

    const store = await client.query(
      `SELECT id, is_open, business_address, latitude, longitude
       FROM seller_profiles
       WHERE id = $1
       FOR SHARE`,
      [storeIdValue]
    );

    if (!store.rows.length || !store.rows[0].is_open) {
      await client.query('ROLLBACK');

      return res.status(409).json({
        success: false,
        message: 'This merchant is closed or unavailable.'
      });
    }

    const seller = store.rows[0];

    const hasPickupCoordinates =
      seller.latitude !== null &&
      seller.latitude !== undefined &&
      String(seller.latitude).trim() !== '' &&
      seller.longitude !== null &&
      seller.longitude !== undefined &&
      String(seller.longitude).trim() !== '';

    const pickupLatitude = hasPickupCoordinates
      ? Number(seller.latitude)
      : NaN;

    const pickupLongitude = hasPickupCoordinates
      ? Number(seller.longitude)
      : NaN;

    if (
      typeof seller.business_address !== 'string' ||
      !seller.business_address.trim() ||
      !hasPickupCoordinates ||
      !Number.isFinite(pickupLatitude) ||
      !Number.isFinite(pickupLongitude) ||
      pickupLatitude < -90 ||
      pickupLatitude > 90 ||
      pickupLongitude < -180 ||
      pickupLongitude > 180
    ) {
      await client.query('ROLLBACK');

      return res.status(409).json({
        success: false,
        message: 'This seller has not configured a valid marketplace pickup location.'
      });
    }

    const { distanceKm, deliveryFee } =
      calculateFagaDeliveryPricing(
        {
          latitude: pickupLatitude,
          longitude: pickupLongitude
        },
        {
          latitude: destinationLatitude,
          longitude: destinationLongitude
        }
      );

    let billTotal = 0;
    const validatedItems = [];

    for (const entry of items) {
      const productId = Number(entry.productId);
      const quantity = Number(entry.quantity);

      const product = await client.query(
        `SELECT id, name, price, inventory_count, is_available
         FROM marketplace_products
         WHERE id = $1 AND store_id = $2
         FOR UPDATE`,
        [productId, storeIdValue]
      );

      if (
        !product.rows.length ||
        !product.rows[0].is_available ||
        product.rows[0].inventory_count < quantity
      ) {
        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          message: `Item validation failed: ${product.rows[0]?.name || 'Unknown Item'} is out of stock.`
        });
      }

      const lineTotal = Number(product.rows[0].price) * quantity;

      if (!Number.isFinite(lineTotal) || lineTotal < 0) {
        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          message: 'A cart item has an invalid price.'
        });
      }

      billTotal += lineTotal;

      validatedItems.push({
        item: product.rows[0],
        qty: quantity
      });
    }

    const totalPayable = billTotal + deliveryFee;

    const orderResult = await client.query(
      `INSERT INTO marketplace_orders (
         customer_id,
         store_id,
         total_amount,
         delivery_fee,
         distance_km,
         payment_method,
         delivery_address,
         delivery_latitude,
         delivery_longitude,
         idempotency_key,
         request_fingerprint
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id`,
      [
        req.user.id,
        storeIdValue,
        billTotal,
        deliveryFee,
        distanceKm,
        paymentMethod || 'CARD',
        deliveryAddress.trim(),
        destinationLatitude,
        destinationLongitude,
        idempotencyKey,
        requestFingerprint
      ]
    );

    const orderId = orderResult.rows[0].id;

    for (const entry of validatedItems) {
      await client.query(
        `INSERT INTO order_items (
           order_id,
           product_id,
           quantity,
           unit_price
         )
         VALUES ($1, $2, $3, $4)`,
        [
          orderId,
          entry.item.id,
          entry.qty,
          entry.item.price
        ]
      );

      await client.query(
        `UPDATE marketplace_products
         SET inventory_count = inventory_count - $1
         WHERE id = $2`,
        [entry.qty, entry.item.id]
      );
      // Record the stock reservation in the same transaction as
      // the order and inventory deduction.
      await client.query(
        `INSERT INTO marketplace_stock_reservations
           (order_id, product_id, quantity, status, expires_at)
         VALUES
           ($1, $2, $3, 'RESERVED',
            CURRENT_TIMESTAMP + INTERVAL '30 minutes')`,
        [
          orderResult.rows[0].id,
          entry.item.id,
          entry.qty
        ]
      );
    }

    await client.query('COMMIT');

    return res.status(201).json({
      success: true,
      message: 'Order created successfully.',
      orderId,
      subtotal: billTotal,
      deliveryFee,
      distanceKm,
      totalPayable,
      total: totalPayable
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});

    console.error('Order checkout processing failure:', error.message);

    return res.status(500).json({
      success: false,
      message: 'Transaction could not be fulfilled.'
    });
  } finally {
    client.release();
  }
});

// CUSTOMER & SELLER: Single Order Retrieval Secure Access Control Isolation Layer
app.get('/api/marketplace/orders/:id', async (req, res) => {
  const orderId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(orderId)) return res.status(422).json({ success: false, message: 'Invalid token argument shape.' });

  try {
    // Explicit Database Ownership Verification Join Structure
    const result = await pool.query(
      `SELECT mo.*, sp.user_id AS merchant_user_id
       FROM marketplace_orders mo
       INNER JOIN seller_profiles sp ON sp.id = mo.store_id
       WHERE mo.id = $1`, [orderId]
    );

    if (!result.rows.length) return res.status(404).json({ success: false, message: 'Record entry trace missing.' });
    const order = result.rows[0];

    // Resource Protection Check: Block cross-tenant user data extraction attempts
    const isOwner = req.user.id === order.customer_id;
    const isTargetMerchant = req.user.id === order.merchant_user_id;
    const isAdmin = ['admin', 'super_admin'].includes(req.user.role);

    if (!isOwner && !isTargetMerchant && !isAdmin) {
      console.warn(`[DATA-BREACH-ATTEMPT] User ${req.user.id} tried to extract Marketplace Order #${orderId}`);
      return res.status(403).json({ success: false, message: 'Access Denied: You do not own this order transaction profile.' });
    }

    return res.json({ success: true, order });
  } catch (error) {
    console.error('[ORDER-FETCH-ERROR]', error.message);
    return res.status(500).json({ success: false, message: 'Query processing execution error.' });
  }
});


 // =========================================================
 // SELLER: MARK MARKETPLACE ORDER READY FOR PICKUP
 // =========================================================

 app.patch(
   '/api/marketplace/orders/:id/ready',
   authorizeRoles('seller'),
   async (req, res) => {
     const orderId = Number.parseInt(req.params.id, 10);

     if (!Number.isSafeInteger(orderId) || orderId <= 0) {
       return res.status(422).json({
         success: false,
         message: 'Invalid marketplace order ID.'
       });
     }

     const client = await pool.connect();

     try {
       await client.query('BEGIN');

       const orderResult = await client.query(
         `
         SELECT
           mo.id,
           mo.customer_id,
           mo.status,
           mo.payment_status,
           mo.delivery_id,
           mo.delivery_address,
           mo.delivery_latitude,
           mo.delivery_longitude,
           mo.total_amount,
           mo.delivery_fee,
           mo.distance_km,

           sp.user_id AS seller_user_id,
           sp.business_address AS pickup_address,
           sp.latitude AS pickup_latitude,
           sp.longitude AS pickup_longitude,

           u.name AS recipient_name,
           u.phone AS recipient_phone

         FROM marketplace_orders mo

         INNER JOIN seller_profiles sp
           ON sp.id = mo.store_id

         INNER JOIN users u
           ON u.id = mo.customer_id

         WHERE mo.id = $1
           AND sp.user_id = $2

         FOR UPDATE OF mo, sp
         `,
         [orderId, req.user.id]
       );

       const order = orderResult.rows[0];

       if (!order) {
         await client.query('ROLLBACK');

         return res.status(404).json({
           success: false,
           message: 'Marketplace order not found.'
         });
       }

       // Repeated requests must never create another delivery.
       if (order.delivery_id) {
         const existingDelivery = await client.query(
           `
           SELECT id, status
           FROM deliveries
           WHERE id = $1
           `,
           [order.delivery_id]
         );

         if (!existingDelivery.rows.length) {
           await client.query('ROLLBACK');

           return res.status(409).json({
             success: false,
             message: 'The order has a delivery reference that could not be verified.'
           });
         }

         await client.query('COMMIT');

         return res.json({
           success: true,
           message: 'A delivery has already been created for this order.',
           orderId,
           delivery: existingDelivery.rows[0],
           alreadyCreated: true
         });
       }

       if (order.payment_status !== 'PAID') {
         await client.query('ROLLBACK');

         return res.status(409).json({
           success: false,
           message: 'Only successfully paid orders can be prepared for pickup.'
         });
       }

       if (order.status !== 'ACCEPTED') {
         await client.query('ROLLBACK');

         return res.status(409).json({
           success: false,
           message: 'Only accepted marketplace orders can be marked ready for pickup.'
         });
       }

       const pickupLatitude = Number(order.pickup_latitude);
       const pickupLongitude = Number(order.pickup_longitude);
       const dropoffLatitude = Number(order.delivery_latitude);
       const dropoffLongitude = Number(order.delivery_longitude);
       const deliveryFee = Number(order.delivery_fee);
       const distanceKm = Number(order.distance_km);

       if (
         typeof order.pickup_address !== 'string' ||
         !order.pickup_address.trim() ||
         typeof order.delivery_address !== 'string' ||
         !order.delivery_address.trim() ||
         !Number.isFinite(pickupLatitude) ||
         pickupLatitude < -90 ||
         pickupLatitude > 90 ||
         !Number.isFinite(pickupLongitude) ||
         pickupLongitude < -180 ||
         pickupLongitude > 180 ||
         !Number.isFinite(dropoffLatitude) ||
         dropoffLatitude < -90 ||
         dropoffLatitude > 90 ||
         !Number.isFinite(dropoffLongitude) ||
         dropoffLongitude < -180 ||
         dropoffLongitude > 180 ||
         !Number.isFinite(deliveryFee) ||
         deliveryFee < 0 ||
         !Number.isFinite(distanceKm) ||
         distanceKm < 0 ||
         !order.recipient_name
       ) {
         await client.query('ROLLBACK');

         return res.status(409).json({
           success: false,
           message: 'Required seller pickup or customer delivery information is incomplete.'
         });
       }

       const deliveryResult = await client.query(
         `
         INSERT INTO deliveries (
           customer_id,
           status,

           pickup_address,
           pickup_latitude,
           pickup_longitude,

           dropoff_address,
           dropoff_latitude,
           dropoff_longitude,

           package_description,
           package_type,
           package_weight,

           recipient_name,
           recipient_phone,

           distance_km,
           delivery_fee,

           requested_at,
           updated_at
         )
         VALUES (
           $1,
           'PENDING',

           $2, $3, $4,

           $5, $6, $7,

           $8,
           'MARKETPLACE',
           1.00,

           $9,
           $10,

           $11,
           $12,

           CURRENT_TIMESTAMP,
           CURRENT_TIMESTAMP
         )
         RETURNING *
         `,
         [
           order.customer_id,

           order.pickup_address.trim(),
           pickupLatitude,
           pickupLongitude,

           order.delivery_address.trim(),
           dropoffLatitude,
           dropoffLongitude,

           'Marketplace order #' + orderId,

           order.recipient_name,
           order.recipient_phone,

           distanceKm,
           deliveryFee
         ]
       );

       const delivery = deliveryResult.rows[0];

       const ridersResult = await client.query(
         `
         SELECT
           u.id,
           u.name,
           u.email

         FROM users u

         WHERE u.role = 'rider'
           AND u.is_active = TRUE
           AND u.rider_available = TRUE
           AND u.id <> $1

           AND NOT EXISTS (
             SELECT 1
             FROM rides r
             WHERE r.driver_id = u.id
               AND r.status IN (
                 'DRIVER_ASSIGNED',
                 'DRIVER_ARRIVING',
                 'DRIVER_ARRIVED',
                 'IN_PROGRESS'
               )
           )

           AND NOT EXISTS (
             SELECT 1
             FROM deliveries d
             WHERE d.rider_id = u.id
               AND d.status IN (
                 'ASSIGNED',
                 'PICKED_UP',
                 'IN_TRANSIT'
               )
           )

         ORDER BY u.id ASC
         LIMIT 10
         `,
         [order.customer_id]
       );

       for (const rider of ridersResult.rows) {
         await client.query(
           `
           INSERT INTO delivery_matches (
             delivery_id,
             rider_id,
             status
           )
           VALUES ($1, $2, 'OFFERED')
           ON CONFLICT (delivery_id, rider_id)
           DO NOTHING
           `,
           [delivery.id, rider.id]
         );
       }

       const orderUpdate = await client.query(
         `
         UPDATE marketplace_orders
         SET delivery_id = $1,
             status = 'READY_FOR_PICKUP',
             updated_at = CURRENT_TIMESTAMP

         WHERE id = $2
           AND delivery_id IS NULL
           AND payment_status = 'PAID'
           AND status = 'ACCEPTED'

         RETURNING id
         `,
         [delivery.id, orderId]
       );

       if (!orderUpdate.rows.length) {
         throw new Error(
           'Marketplace order could not be linked to its delivery.'
         );
       }

       await client.query('COMMIT');

       return res.status(201).json({
         success: true,
         message: ridersResult.rows.length > 0
           ? 'Order marked ready. Delivery created and rider offers sent.'
           : 'Order marked ready. Delivery created; no available rider was found yet.',
         orderId,
         orderStatus: 'READY_FOR_PICKUP',
         delivery,
         ridersContacted: ridersResult.rows.length
       });

     } catch (error) {
       await client.query('ROLLBACK').catch(() => {});

       console.error(
         'Marketplace seller-ready delivery error:',
         error.message
       );

       return res.status(500).json({
         success: false,
         message: 'Unable to mark marketplace order ready for pickup.'
       });

     } finally {
       client.release();
     }
   }
 );

app.post(
  '/api/marketplace/orders/:id/confirm-receipt',
  authorizeRoles('customer'),
  async (req, res) => {
    const orderId = Number.parseInt(req.params.id, 10);

    if (!Number.isSafeInteger(orderId) || orderId <= 0) {
      return res.status(422).json({
        success: false,
        message: 'Invalid marketplace order ID.'
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const orderResult = await client.query(
        `
        SELECT
          id,
          customer_id,
          status,
          payment_status,
          delivery_id
        FROM marketplace_orders
        WHERE id = $1
          AND customer_id = $2
        FOR UPDATE
        `,
        [orderId, req.user.id]
      );

      const order = orderResult.rows[0];

      if (!order) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'Marketplace order not found.'
        });
      }

      // Idempotent response: never pay an already released escrow twice.
      if (order.status === 'RECEIPT_CONFIRMED') {
        const releasedEscrow = await client.query(
          `
          SELECT
            seller_user_id,
            seller_net_amount,
            commission_amount,
            release_transaction_id
          FROM marketplace_order_escrows
          WHERE order_id = $1
            AND status = 'RELEASED'
          `,
          [orderId]
        );

        if (
          !releasedEscrow.rows.length ||
          !releasedEscrow.rows[0].release_transaction_id
        ) {
          throw new Error(
            'Order receipt status and escrow release are inconsistent.'
          );
        }

        await client.query('COMMIT');

        return res.json({
          success: true,
          alreadyConfirmed: true,
          message: 'Receipt was already confirmed and seller payout released.',
          orderId,
          sellerPayout: Number(
            releasedEscrow.rows[0].seller_net_amount
          ),
          commission: Number(
            releasedEscrow.rows[0].commission_amount
          )
        });
      }

      if (order.payment_status !== 'PAID') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Only paid orders can be confirmed.'
        });
      }

      if (order.status !== 'READY_FOR_PICKUP') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'This order is not eligible for receipt confirmation.'
        });
      }

      if (!order.delivery_id) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'This order has no linked delivery.'
        });
      }

      const deliveryResult = await client.query(
        `
        SELECT id, status
        FROM deliveries
        WHERE id = $1
          AND customer_id = $2
        FOR UPDATE
        `,
        [order.delivery_id, req.user.id]
      );

      const delivery = deliveryResult.rows[0];

      if (!delivery || delivery.status !== 'DELIVERED') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'The linked delivery must be completed before receipt confirmation.'
        });
      }

      const escrowResult = await client.query(
        `
        SELECT
          id,
          seller_user_id,
          product_subtotal,
          commission_amount,
          seller_net_amount,
          delivery_fee,
          status,
          release_transaction_id
        FROM marketplace_order_escrows
        WHERE order_id = $1
        FOR UPDATE
        `,
        [orderId]
      );

      const escrow = escrowResult.rows[0];

      if (!escrow) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Marketplace order escrow was not found.'
        });
      }

      if (
        escrow.status !== 'HELD' ||
        escrow.release_transaction_id
      ) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Escrow is not available for release.'
        });
      }

      const productSubtotal = Number(escrow.product_subtotal);
      const commission = Number(escrow.commission_amount);
      const sellerNet = Number(escrow.seller_net_amount);
      const deliveryFee = Number(escrow.delivery_fee);

      if (
        !Number.isFinite(productSubtotal) ||
        !Number.isFinite(commission) ||
        !Number.isFinite(sellerNet) ||
        !Number.isFinite(deliveryFee) ||
        productSubtotal <= 0 ||
        commission < 0 ||
        sellerNet < 0 ||
        deliveryFee < 0 ||
        Math.round((commission + sellerNet) * 100) !==
          Math.round(productSubtotal * 100)
      ) {
        throw new Error('Marketplace escrow amounts failed validation.');
      }

      if (
        !escrow.seller_user_id ||
        Number(escrow.seller_user_id) === Number(req.user.id)
      ) {
        throw new Error('Marketplace seller identity is invalid.');
      }

      const sellerWallet = await ensureFagaWallet(
        client,
        escrow.seller_user_id
      );

      const walletLock = await client.query(
        `
        SELECT id
        FROM wallets
        WHERE id = $1
        FOR UPDATE
        `,
        [sellerWallet.id]
      );

      if (!walletLock.rows.length) {
        throw new Error('Seller wallet could not be locked.');
      }

      await client.query(
        `
        UPDATE wallets
        SET balance = balance + $1,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
        `,
        [sellerNet, sellerWallet.id]
      );

      const payoutTransaction = await client.query(
        `
        INSERT INTO transactions (
          wallet_id,
          amount,
          type,
          status,
          description
        )
        VALUES (
          $1,
          $2,
          'MARKETPLACE_SELLER_PAYOUT',
          'COMPLETED',
          $3
        )
        RETURNING id
        `,
        [
          sellerWallet.id,
          sellerNet,
          'Seller payout for marketplace order #' + orderId
        ]
      );

      await client.query(
        `
        INSERT INTO transactions (
          wallet_id,
          amount,
          type,
          status,
          description
        )
        VALUES (
          NULL,
          $1,
          'MARKETPLACE_COMMISSION',
          'COMPLETED',
          $2
        )
        `,
        [
          commission,
          'FAGA 10% commission for marketplace order #' + orderId
        ]
      );

      const escrowUpdate = await client.query(
        `
        UPDATE marketplace_order_escrows
        SET status = 'RELEASED',
            release_transaction_id = $1,
            released_at = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
          AND status = 'HELD'
          AND release_transaction_id IS NULL
        RETURNING id
        `,
        [payoutTransaction.rows[0].id, escrow.id]
      );

      if (!escrowUpdate.rows.length) {
        throw new Error('Escrow release could not be confirmed.');
      }

      const orderUpdate = await client.query(
        `
        UPDATE marketplace_orders
        SET status = 'RECEIPT_CONFIRMED',
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
          AND customer_id = $2
          AND status = 'READY_FOR_PICKUP'
          AND payment_status = 'PAID'
        RETURNING id
        `,
        [orderId, req.user.id]
      );

      if (!orderUpdate.rows.length) {
        throw new Error('Marketplace order confirmation failed.');
      }

      await client.query('COMMIT');

      return res.json({
        success: true,
        message: 'Receipt confirmed. Seller escrow released successfully.',
        orderId,
        orderStatus: 'RECEIPT_CONFIRMED',
        escrowStatus: 'RELEASED',
        sellerPayout: sellerNet,
        commission,
        deliveryFee,
        payoutTransactionId: payoutTransaction.rows[0].id
      });

    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});

      console.error(
        'Marketplace receipt confirmation error:',
        error.message
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to confirm marketplace order receipt.'
      });

    } finally {
      client.release();
    }
  }
);

// =========================================================
// FEATURE 4 ENDPOINTS: ON-DEMAND SERVICES & RADIAL GEO-SEARCH
// =========================================================

// CUSTOMER: Radial Proximity Search for Local Artisans
app.get('/api/services/search-artisans', authorizeRoles('customer'), async (req, res) => {
  const serviceType = String(req.query.serviceType || '').trim().toUpperCase();
  const clientLat = Number(req.query.latitude);
  const clientLng = Number(req.query.longitude);
  const radiusKm = Number(req.query.radius || 15); // Default matching boundary scale set to 15km

  if (
  !serviceType ||
  !Number.isFinite(clientLat) ||
  !Number.isFinite(clientLng) ||
  clientLat < -90 ||
  clientLat > 90 ||
  clientLng < -180 ||
  clientLng > 180 ||
  !Number.isFinite(radiusKm) ||
  radiusKm <= 0 ||
  radiusKm > 100
) {
  return res.status(422).json({
    success: false,
    message: 'Provide a valid service type, location coordinates, and radius.'
  });
}

  try {
    // 1 Degree of latitude is ~111km. Create a bounding index frame to limit database horizontal scanning rows.
    const latBoundaryOffset = radiusKm / 111.04;
    const lngBoundaryOffset = radiusKm / (111.04 * Math.cos(clientLat * (Math.PI / 180)));

    const matchingArtisans = await pool.query(
      `SELECT
  ap.user_id AS artisan_id,
  ap.id AS profile_id,
  ap.service_type,
  ap.hourly_rate,
  ap.bio,
  u.name,
  u.phone,
              (6371 * ACOS(COS(RADIANS($1)) * COS(RADIANS(ap.latitude)) * COS(RADIANS(ap.longitude) - RADIANS($2)) + SIN(RADIANS($1)) * SIN(RADIANS(ap.latitude)))) AS distance_km
       FROM artisan_profiles ap
       INNER JOIN users u ON u.id = ap.user_id
       WHERE ap.service_type = $3
         AND ap.is_available = TRUE
         AND ap.latitude BETWEEN ($1 - $4) AND ($1 + $4)
         AND ap.longitude BETWEEN ($2 - $5) AND ($2 + $5)
       ORDER BY distance_km ASC LIMIT 30`,
      [clientLat, clientLng, serviceType, latBoundaryOffset, lngBoundaryOffset]
    );

    // Filters out entries falling outside the true curve circular path boundary radius
    const searchResults = matchingArtisans.rows.filter(w => Number(w.distance_km) <= radiusKm);

    return res.json({ success: true, artisans: searchResults });
  } catch (error) {
    console.error('Proximity dispatch lookup execution error:', error.message);
    return res.status(500).json({ success: false, message: 'Unable to perform geospatial search.' });
  }
});

// CUSTOMER: Book an Artisan with Overlap Scheduling Matrix Safeguard
 // CUSTOMER: Retrieve the authenticated customer's artisan booking history
app.get('/api/services/bookings', authorizeRoles('customer'), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT
         ab.id,
         ab.customer_id,
         ab.artisan_id,
         ab.booking_date,
         ab.time_slot,
         ab.status,
         ab.agreed_cost,
         ab.payment_status,
         ab.problem_description,
         ab.created_at,
         ab.updated_at,
         ap.service_type,
         ap.hourly_rate,
         ap.bio AS artisan_bio,
         artisan.name AS artisan_name,
         artisan.phone AS artisan_phone,
         e.status AS escrow_status,
         e.gross_amount AS escrow_gross_amount,
         e.commission_amount AS escrow_commission_amount,
         e.artisan_net_amount AS escrow_artisan_net_amount
       FROM artisan_bookings ab
       INNER JOIN artisan_profiles ap
         ON ap.id = ab.artisan_id
       INNER JOIN users artisan
         ON artisan.id = ap.user_id
       LEFT JOIN artisan_booking_escrows e
         ON e.booking_id = ab.id
       WHERE ab.customer_id = $1
       ORDER BY ab.booking_date DESC, ab.created_at DESC
       LIMIT 200`,
      [req.user.id]
    );

    return res.json({
      success: true,
      bookings: result.rows
    });
  } catch (error) {
    console.error('Customer artisan booking history error:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Unable to retrieve your service bookings.'
    });
  }
});
app.post('/api/services/bookings', authorizeRoles('customer'), async (req, res) => {
  const { artisanId, bookingDate, timeSlot, agreedCost, problemDescription } = req.body;

  if (!artisanId || !bookingDate || !timeSlot || !agreedCost) {
    return res.status(422).json({ success: false, message: 'Missing structural parameters required for schedule validation.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Atomic transaction check to ensure worker is not double-booked
    const schedulingConflict = await client.query(
      `SELECT id FROM artisan_bookings
       WHERE artisan_id = $1 AND booking_date = $2 AND time_slot = $3 AND status IN ('REQUESTED', 'CONFIRMED', 'IN_PROGRESS') FOR UPDATE`,
      [artisanId, bookingDate, timeSlot]
    );

    if (schedulingConflict.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, message: 'This provider is already booked for that specific time window.' });
    }

    const bookingResult = await client.query(
      `INSERT INTO artisan_bookings (customer_id, artisan_id, booking_date, time_slot, agreed_cost, problem_description)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [req.user.id, artisanId, bookingDate, timeSlot, agreedCost, problemDescription || null]
    );

    await client.query('COMMIT');
    return res.status(201).json({ success: true, message: 'Booking reservation generated successfully.', booking: bookingResult.rows[0] });
  }  catch (error) {
  await client.query('ROLLBACK').catch(() => {});

  // A duplicate active booking means this slot is taken.
  if (error.code === '23505') {
    return res.status(409).json({
      success: false,
      message: 'This artisan is already booked for that time slot.'
    });
  }

  console.error('Artisan matrix booking process error:', error.message);

  return res.status(500).json({
    success: false,
    message: 'Reservation failed. Please try again.'
  });
} finally {
    client.release();
  }
});

// =========================================================
// PAYSTACK BILLING WORKFLOW MODULE
// =========================================================

// helper to safely load target wallet or configure on fallback
async function assertUserWalletRecord(client, userId) {
  const walletQuery = await client.query(
    `INSERT INTO wallets (user_id, balance) VALUES ($1, 0.00)
     ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
     RETURNING id, balance`, [userId]
  );
  return walletQuery.rows[0];
}


 // ---------------------------------------------------------
 // ARTISAN BOOKING: INITIALIZE PAYSTACK PAYMENT
 // ---------------------------------------------------------
app.post(
  '/api/services/bookings/:id/payment/initialize',
  authorizeRoles('customer'),
  async (req, res) => {
    const bookingId = Number.parseInt(req.params.id, 10);

    if (!Number.isSafeInteger(bookingId) || bookingId <= 0) {
      return res.status(422).json({
        success: false,
        message: 'Invalid booking ID.'
      });
    }

    if (!process.env.PAYSTACK_SECRET_KEY) {
      return res.status(503).json({
        success: false,
        message: 'Payment gateway is not configured.'
      });
    }

    // Require an explicit frontend callback URL.
    const callbackUrl = process.env.PAYSTACK_ARTISAN_CALLBACK_URL;

    if (!callbackUrl) {
      return res.status(503).json({
        success: false,
        message: 'Artisan payment callback URL is not configured.'
      });
    }

    let client;
    let transactionId;
    let reference;

    try {
      const bookingResult = await pool.query(
        `SELECT *
         FROM artisan_bookings
         WHERE id = $1 AND customer_id = $2`,
        [bookingId, req.user.id]
      );

      const booking = bookingResult.rows[0];

      if (!booking) {
        return res.status(404).json({
          success: false,
          message: 'Booking not found for this customer.'
        });
      }

      if (
        booking.status === 'CANCELLED' ||
        booking.payment_status === 'PAID' ||
        booking.payment_status === 'ESCROW_HELD'
      ) {
        return res.status(409).json({
          success: false,
          message: 'This booking cannot accept another payment.'
        });
      }

      const amount = Number(booking.agreed_cost);

      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({
          success: false,
          message: 'Booking amount is invalid.'
        });
      }

      const amountInKobo = Math.round(amount * 100);

      if (!Number.isSafeInteger(amountInKobo) || amountInKobo <= 0) {
        return res.status(400).json({
          success: false,
          message: 'Booking amount is outside the supported payment range.'
        });
      }

      const userResult = await pool.query(
        'SELECT email FROM users WHERE id = $1',
        [req.user.id]
      );

      const email = userResult.rows[0]?.email;

      if (!email) {
        return res.status(400).json({
          success: false,
          message: 'A valid customer email is required.'
        });
      }

      reference =
        `FAGA-ARTISAN-${bookingId}-${req.user.id}-${Date.now()}`;

      client = await pool.connect();
      await client.query('BEGIN');

      // Recheck and lock the booking before creating the transaction.
      const lockedBookingResult = await client.query(
        `SELECT *
         FROM artisan_bookings
         WHERE id = $1 AND customer_id = $2
         FOR UPDATE`,
        [bookingId, req.user.id]
      );

      const lockedBooking = lockedBookingResult.rows[0];

      if (
        !lockedBooking ||
        lockedBooking.status === 'CANCELLED' ||
        lockedBooking.payment_status === 'PAID' ||
        lockedBooking.payment_status === 'ESCROW_HELD'
      ) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Booking is no longer eligible for payment.'
        });
      }

      const wallet = await assertUserWalletRecord(
        client,
        req.user.id
      );


      // Prevent duplicate checkout attempts for this booking.
      // The booking row is already locked with FOR UPDATE.
      const existingPaymentResult = await client.query(
        `SELECT id, status, payment_reference
         FROM transactions
         WHERE wallet_id = $1
           AND type = 'ARTISAN_BOOKING_PAYMENT'
           AND description = $2
           AND LOWER(payment_provider) = 'paystack'
           AND status IN ('PENDING', 'COMPLETED')
         ORDER BY id DESC
         LIMIT 1
         FOR UPDATE`,
        [
          wallet.id,
          `Payment for artisan booking #${bookingId}`
        ]
      );

      const existingPayment = existingPaymentResult.rows[0];

      if (existingPayment) {
        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          message:
            existingPayment.status === 'PENDING'
              ? 'A payment attempt already exists. Verify or reconcile the existing payment before trying again.'
              : 'A completed payment already exists. Payment records require reconciliation.',
          paymentReference: existingPayment.payment_reference
        });
      }



      const transactionResult = await client.query(
        `INSERT INTO transactions
         (
           wallet_id,
           amount,
           type,
           status,
           description,
           payment_provider,
           payment_reference
         )
         VALUES ($1, $2, 'ARTISAN_BOOKING_PAYMENT',
                 'PENDING', $3, 'paystack', $4)
         RETURNING id`,
        [
          wallet.id,
          -amount,
          `Payment for artisan booking #${bookingId}`,
          reference
        ]
      );

      transactionId = transactionResult.rows[0].id;

      await client.query('COMMIT');

      const gatewayResponse = await axios.post(
        'https://api.paystack.co/transaction/initialize',
        {
          email,
          amount: amountInKobo,
          currency: 'NGN',
          reference,
          callback_url: callbackUrl,
          metadata: {
            billingType: 'artisan_booking',
            bookingId,
            userId: req.user.id,
            transactionId
          }
        },
        {
          headers: {
            Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
            'Content-Type': 'application/json'
          },
          timeout: 15000
        }
      );

      const gatewayData = gatewayResponse.data?.data;

      if (
        !gatewayResponse.data?.status ||
        !gatewayData?.authorization_url ||
        gatewayData.reference !== reference
      ) {
        throw new Error('Paystack returned an invalid initialization response.');
      }

      return res.json({
        success: true,
        bookingId,
        reference,
        authorizationUrl: gatewayData.authorization_url,
        accessCode: gatewayData.access_code
      });
    } catch (error) {
      if (client) {
        await client.query('ROLLBACK').catch(() => {});
      }


      console.error(
        '[ARTISAN-PAYMENT-INIT]',
        error.response?.data || error.message
      );

      return res.status(502).json({
        success: false,
        message: 'Unable to initialize artisan booking payment.'
      });
    } finally {
      if (client) client.release();
    }
  }
);

// ---------------------------------------------------------
// MARKETPLACE: INITIALIZE ORDER PAYMENT
// ---------------------------------------------------------
// ---------------------------------------------------------
// MARKETPLACE PAYMENT INITIALIZATION
// ---------------------------------------------------------

app.post(
  '/api/marketplace/orders/:id/payment/initialize',
  authorizeRoles('customer'),
  async (req, res) => {
    const orderId = Number.parseInt(req.params.id, 10);
    const customerId = Number(req.user.id);

    if (!Number.isSafeInteger(orderId) || orderId <= 0) {
      return res.status(422).json({
        success: false,
        message: 'Invalid marketplace order ID.'
      });
    }

    if (!process.env.PAYSTACK_SECRET_KEY) {
      return res.status(503).json({
        success: false,
        message: 'Payment gateway is not configured.'
      });
    }

    const callbackUrl = process.env.PAYSTACK_MARKET_CALLBACK_URL;

    if (!callbackUrl) {
      return res.status(503).json({
        success: false,
        message: 'Marketplace payment callback URL is not configured.'
      });
    }

    try {
      const callback = new URL(callbackUrl);

      if (
        callback.protocol !== 'https:' ||
        callback.username ||
        callback.password
      ) {
        return res.status(503).json({
          success: false,
          message: 'Marketplace callback URL must be a valid HTTPS URL.'
        });
      }
    } catch {
      return res.status(503).json({
        success: false,
        message: 'Marketplace callback URL is invalid.'
      });
    }

    let client;
    let transactionId;
    let reference;

    try {
      client = await pool.connect();
      await client.query('BEGIN');

      // Serialize checkout attempts for this order.
      const orderResult = await client.query(
        `SELECT *
         FROM marketplace_orders
         WHERE id = $1 AND customer_id = $2
         FOR UPDATE`,
        [orderId, customerId]
      );

      const order = orderResult.rows[0];

      if (!order) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'Marketplace order was not found.'
        });
      }

      if (order.status === 'CANCELLED') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'This order has been cancelled.'
        });
      }

      if (order.payment_status === 'PAID') {
        await client.query('COMMIT');
        return res.json({
          success: true,
          alreadyPaid: true,
          paymentStatus: 'PAID',
          orderId
        });
      }

      const productSubtotal = Number(order.total_amount);
      const deliveryFee = Number(order.delivery_fee);
      const amount = productSubtotal + deliveryFee;
      const amountKobo = Math.round(amount * 100);

      if (
        !Number.isFinite(productSubtotal) ||
        productSubtotal <= 0 ||
        !Number.isFinite(deliveryFee) ||
        deliveryFee < 0 ||
        !Number.isFinite(amount) ||
        amount <= 0 ||
        !Number.isSafeInteger(amountKobo) ||
        Math.abs(amountKobo / 100 - amount) > 0.000001
      ) {
        await client.query('ROLLBACK');
        return res.status(422).json({
          success: false,
          message: 'The order has an invalid payment amount.'
        });
      }

      const userResult = await client.query(
        'SELECT email FROM users WHERE id = $1',
        [customerId]
      );

      const email = String(userResult.rows[0]?.email || '').trim();

      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          success: false,
          message: 'A valid account email is required for payment.'
        });
      }

      const wallet = await assertUserWalletRecord(client, customerId);

      // Do not create another checkout while an earlier attempt
      // remains unresolved. A timeout does not prove Paystack failed.
      const existingResult = await client.query(
        `SELECT id, status, payment_reference
         FROM transactions
         WHERE wallet_id = $1
           AND type = 'MARKETPLACE_PAYMENT'
           AND description = $2
           AND LOWER(payment_provider) = 'paystack'
           AND status IN ('PENDING', 'COMPLETED')
         ORDER BY id DESC
         LIMIT 1
         FOR UPDATE`,
        [wallet.id, `Marketplace Settlement Order #${orderId}`]
      );

      const existing = existingResult.rows[0];

      if (existing?.status === 'COMPLETED') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Payment records require reconciliation before another checkout can be started.'
        });
      }

      if (existing?.status === 'PENDING') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'A payment attempt already exists for this order. Do not start another payment; the existing attempt must be verified or reconciled first.',
          paymentReference: existing.payment_reference
        });
      }

      reference =
        `FAGA-MARKET-${orderId}-${customerId}-${Date.now()}-${crypto.randomUUID()}`;

      const txResult = await client.query(
        `INSERT INTO transactions
           (wallet_id, amount, type, status, description,
            payment_provider, payment_reference)
         VALUES ($1, $2, 'MARKETPLACE_PAYMENT', 'PENDING',
                 $3, 'paystack', $4)
         RETURNING id`,
        [
          wallet.id,
          -amount,
          `Marketplace Settlement Order #${orderId}`,
          reference
        ]
      );

      transactionId = txResult.rows[0].id;

      await client.query(
        `UPDATE marketplace_orders
         SET payment_status = 'PENDING',
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND customer_id = $2`,
        [orderId, customerId]
      );

      await client.query('COMMIT');
    } catch (error) {
      if (client) {
        await client.query('ROLLBACK').catch(() => {});
      }

      console.error(
        '[MARKETPLACE-PAYMENT-RECORD-ERROR]',
        error.message
      );

      return res.status(500).json({
        success: false,
        message: 'Unable to prepare the marketplace payment.'
      });
    } finally {
      client?.release();
    }

    // Initialize Paystack only after the database transaction commits.
    // Preserve PENDING records if the gateway outcome is uncertain.
    try {
      const response = await axios.post(
        'https://api.paystack.co/transaction/initialize',
        {
          email,
          amount: amountKobo,
          currency: 'NGN',
          reference,
          callback_url: callbackUrl,
          metadata: {
            orderId,
            transactionId: Number(transactionId),
            userId: customerId
          }
        },
        {
          timeout: 20000,
          headers: {
            Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
            'Content-Type': 'application/json'
          }
        }
      );

      const gatewayData = response.data?.data;

      if (
        response.data?.status !== true ||
        !gatewayData?.authorization_url ||
        gatewayData.reference !== reference
      ) {
        console.error(
          '[MARKETPLACE-PAYMENT-INIT-INVALID-RESPONSE]',
          { orderId, transactionId, reference }
        );

        return res.status(502).json({
          success: false,
          message: 'Paystack did not confirm checkout initialization. Do not retry until this payment attempt has been reconciled.',
          paymentReference: reference
        });
      }

      return res.json({
        success: true,
        orderId,
        reference,
        authorizationUrl: gatewayData.authorization_url
      });
    } catch (error) {
      console.error('[MARKETPLACE-PAYMENT-INIT-ERROR]', {
        orderId,
        transactionId,
        reference,
        status: error.response?.status,
        message: error.message
      });

      // Intentionally retain PENDING status. The gateway may have
      // created a checkout session even though this request failed.
      return res.status(502).json({
        success: false,
        message: 'Payment initialization could not be confirmed. Do not start another payment until the existing attempt has been checked.',
        paymentReference: reference
      });
    }
  }
);


// ---------------------------------------------------------
// SECURED SEVER-TO-SERVER PAYMENT VERIFICATION
// ---------------------------------------------------------

app.post('/api/marketplace/orders/payment/verify', authorizeRoles('customer'), async (req, res) => {
  const reference = String(req.body?.reference || '').trim();

  if (!reference) {
    return res.status(422).json({
      success: false,
      message: 'Payment reference is required.'
    });
  }

  if (!process.env.PAYSTACK_SECRET_KEY) {
    return res.status(503).json({
      success: false,
      message: 'Payment verification is unavailable.'
    });
  }

  try {
    // Verify the payment directly with Paystack before FAGA settlement.
    const gatewayResponse = await axios.get(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`
        },
        timeout: 15000
      }
    );

    const payment = gatewayResponse.data?.data;

    // Recover stock only when Paystack explicitly confirms failure.
    // Pending, abandoned, timeout and unknown outcomes retain their
    // existing reservation for reconciliation.
    if (payment?.status === 'failed' && payment.reference === reference) {
      const failureClient = await pool.connect();

      try {
        await failureClient.query('BEGIN');

        const metadata = payment.metadata || {};
        const orderId = Number(metadata.orderId);
        const transactionId = Number(metadata.transactionId);
        const customerId = Number(req.user.id);

        if (
          !Number.isSafeInteger(orderId) ||
          orderId <= 0 ||
          !Number.isSafeInteger(transactionId) ||
          transactionId <= 0 ||
          Number(metadata.userId) !== customerId
        ) {
          throw new Error('Failed marketplace payment metadata is invalid.');
        }

        const transactionResult = await failureClient.query(
          `SELECT t.*, w.user_id
           FROM transactions t
           INNER JOIN wallets w ON w.id = t.wallet_id
           WHERE LOWER(t.payment_provider) = 'paystack'
             AND t.payment_reference = $1
           FOR UPDATE OF t`,
          [reference]
        );

        const transaction = transactionResult.rows[0];

        if (
          !transaction ||
          transaction.type !== 'MARKETPLACE_PAYMENT' ||
          Number(transaction.id) !== transactionId ||
          Number(transaction.user_id) !== customerId ||
          transaction.status !== 'PENDING'
        ) {
          throw new Error('Failed payment does not match a pending customer marketplace transaction.');
        }

        const expectedAmount = Math.round(
          Math.abs(Number(transaction.amount)) * 100
        );

        if (
          !Number.isSafeInteger(expectedAmount) ||
          !Number.isSafeInteger(payment.amount) ||
          expectedAmount !== payment.amount ||
          payment.currency !== 'NGN'
        ) {
          throw new Error('Failed marketplace payment amount or currency mismatch.');
        }

        const orderResult = await failureClient.query(
          `SELECT *
           FROM marketplace_orders
           WHERE id = $1 AND customer_id = $2
           FOR UPDATE`,
          [orderId, customerId]
        );

        const order = orderResult.rows[0];

        if (
          !order ||
          order.payment_status !== 'PENDING' ||
          order.status === 'CANCELLED'
        ) {
          throw new Error('Marketplace order is not eligible for failed-payment recovery.');
        }

        const escrowResult = await failureClient.query(
          `SELECT id
           FROM marketplace_order_escrows
           WHERE order_id = $1
           FOR UPDATE`,
          [orderId]
        );

        if (escrowResult.rows.length) {
          throw new Error('Marketplace escrow already exists; stock recovery is blocked.');
        }

        const reservationResult = await failureClient.query(
          `SELECT id, product_id, quantity, status
           FROM marketplace_stock_reservations
           WHERE order_id = $1
           FOR UPDATE`,
          [orderId]
        );

        const itemResult = await failureClient.query(
          `SELECT product_id, SUM(quantity)::int AS quantity
           FROM order_items
           WHERE order_id = $1
           GROUP BY product_id`,
          [orderId]
        );

        const reservations = reservationResult.rows;
        const items = itemResult.rows;

        if (
          reservations.length === 0 ||
          reservations.length !== items.length
        ) {
          throw new Error('Marketplace stock reservation records are incomplete; manual reconciliation is required.');
        }

        const itemQuantities = new Map(
          items.map(item => [
            Number(item.product_id),
            Number(item.quantity)
          ])
        );

        for (const reservation of reservations) {
          const productId = Number(reservation.product_id);
          const quantity = Number(reservation.quantity);

          if (
            reservation.status !== 'RESERVED' ||
            !Number.isSafeInteger(quantity) ||
            quantity <= 0 ||
            itemQuantities.get(productId) !== quantity
          ) {
            throw new Error('Marketplace stock reservation mismatch; manual reconciliation is required.');
          }
        }

        // Restore inventory and release each reservation atomically.
        for (const reservation of reservations) {
          const restored = await failureClient.query(
            `UPDATE marketplace_products
             SET inventory_count = inventory_count + $1,
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $2
             RETURNING id`,
            [reservation.quantity, reservation.product_id]
          );

          if (!restored.rows.length) {
            throw new Error('Unable to restore marketplace product inventory.');
          }
        }

        const released = await failureClient.query(
          `UPDATE marketplace_stock_reservations
           SET status = 'RELEASED',
               released_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE order_id = $1
             AND status = 'RESERVED'
           RETURNING id`,
          [orderId]
        );

        if (released.rows.length !== reservations.length) {
          throw new Error('Marketplace stock reservation release was incomplete.');
        }

        const failedTransaction = await failureClient.query(
          `UPDATE transactions
           SET status = 'FAILED'
           WHERE id = $1 AND status = 'PENDING'
           RETURNING id`,
          [transaction.id]
        );

        if (!failedTransaction.rows.length) {
          throw new Error('Marketplace payment transaction status changed during recovery.');
        }

        const failedOrder = await failureClient.query(
          `UPDATE marketplace_orders
           SET payment_status = 'FAILED',
               status = 'CANCELLED',
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $1
             AND customer_id = $2
             AND payment_status = 'PENDING'
           RETURNING id`,
          [orderId, customerId]
        );

        if (!failedOrder.rows.length) {
          throw new Error('Marketplace order status changed during recovery.');
        }

        await failureClient.query('COMMIT');

        return res.json({
          success: true,
          paymentFailed: true,
          orderId,
          message: 'Paystack confirmed the payment failed. The order was cancelled and reserved stock was restored.'
        });
      } catch (failureError) {
        await failureClient.query('ROLLBACK').catch(() => {});
        throw failureError;
      } finally {
        failureClient.release();
      }
    }

    if (
      !payment ||
      payment.status !== 'success' ||
      payment.reference !== reference ||
      payment.currency !== 'NGN' ||
      !Number.isSafeInteger(payment.amount) ||
      payment.amount <= 0
    ) {
      return res.status(400).json({
        success: false,
        message: 'Payment verification failed.'
      });
    }

    const metadata = payment.metadata || {};
    const orderId = Number(metadata.orderId);
    const transactionId = Number(metadata.transactionId);
    const customerId = Number(req.user.id);

    if (
      !Number.isSafeInteger(orderId) ||
      orderId <= 0 ||
      !Number.isSafeInteger(transactionId) ||
      transactionId <= 0 ||
      Number(metadata.userId) !== customerId
    ) {
      return res.status(400).json({
        success: false,
        message: 'Payment metadata is invalid.'
      });
    }

    // The shared settlement function locks and validates the original
    // transaction and order, checks the full payable amount, and creates
    // the marketplace escrow record in the same database transaction.
    const settlement = await fagaSettlePaystackPayment(payment);

    if (
      settlement === 'ALREADY_SETTLED' ||
      settlement === 'MARKETPLACE_ALREADY_PAID'
    ) {
      return res.json({
        success: true,
        alreadyPaid: true,
        orderId
      });
    }

    if (settlement !== 'MARKETPLACE_PAYMENT') {
      console.error(
        '[MARKETPLACE-PAYMENT-VERIFY] Unexpected settlement result:',
        settlement
      );

      return res.status(409).json({
        success: false,
        message: 'Marketplace payment could not be settled.'
      });
    }

    return res.json({
      success: true,
      message: 'Marketplace payment verified and escrow funded.',
      orderId
    });
  } catch (error) {
    console.error(
      '[MARKETPLACE-PAYMENT-VERIFY]',
      error.response?.data || error.message
    );

    return res.status(502).json({
      success: false,
      message: 'Unable to verify and settle the marketplace payment.'
    });
  }
});

// MARKETPLACE: SERVER-SIDE TRANSACTION VERIFICATION
// ---------------------------------------------------------
// =========================================================================
// PRODUCTION-GRADE PAYSTACK LEDGER MECHANICS (MARKETPLACE & ESCROW)
// =========================================================================

// MARKETPLACE: Secure Transaction Verification Gate
// ARTISAN ON-DEMAND: Secure Escrow Verification Gate

app.post('/api/services/bookings/payment/verify', authorizeRoles('customer'), async (req, res) => {
  const reference = String(req.body?.reference || '').trim();

  if (!reference) {
    return res.status(422).json({
      success: false,
      message: 'Payment reference is required.'
    });
  }

  if (!process.env.PAYSTACK_SECRET_KEY) {
    return res.status(503).json({
      success: false,
      message: 'Payment verification is unavailable.'
    });
  }

  try {
    const gatewayResponse = await axios.get(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`
        },
        timeout: 15000
      }
    );

    const payment = gatewayResponse.data?.data;
    const metadata = payment?.metadata || {};
    const bookingId = Number(metadata.bookingId);

    if (
      !payment ||
      payment.status !== 'success' ||
      payment.reference !== reference ||
      payment.currency !== 'NGN' ||
      !Number.isSafeInteger(payment.amount) ||
      payment.amount <= 0
    ) {
      return res.status(400).json({
        success: false,
        message: 'Paystack payment verification failed.'
      });
    }

    if (
      !Number.isSafeInteger(bookingId) ||
      bookingId <= 0 ||
      !Number.isSafeInteger(Number(metadata.transactionId)) ||
      Number(metadata.transactionId) <= 0 ||
      Number(metadata.userId) !== Number(req.user.id) ||
      metadata.billingType !== 'artisan_booking'
    ) {
      return res.status(400).json({
        success: false,
        message: 'Payment metadata is invalid.'
      });
    }

    // Both direct verification and the webhook use the same atomic
    // settlement routine, including creation of the artisan escrow ledger.
    const settlement = await fagaSettlePaystackPayment(payment);

    return res.json({
      success: true,
      message: settlement === 'ARTISAN_ESCROW'
        ? 'Artisan booking payment verified and funds are held in escrow.'
        : 'Artisan booking payment was already settled.',
      bookingId,
      alreadyPaid: settlement !== 'ARTISAN_ESCROW',
      settlement
    });
  } catch (error) {
    console.error(
      '[ARTISAN-PAYMENT-VERIFY]',
      error.response?.data || error.message
    );

    return res.status(502).json({
      success: false,
      message: 'Unable to verify the artisan booking payment.'
    });
  }
});


// ============================================================
// FAGA PAYSTACK WEBHOOK
// ============================================================

// Extend job applicant access without extending it twice.
async function fagaSettleJobAccessWebhook(
  client,
  payment,
  reference
) {
  const metadata = payment.metadata || {};

  if (metadata.purpose !== 'job_application_access') {
    return false;
  }

  const userId = Number(metadata.userId);
  const plan = String(metadata.plan || '');
  const planConfig = JOB_ACCESS_PLANS[plan];

  if (
    !Number.isSafeInteger(userId) ||
    userId <= 0 ||
    !planConfig
  ) {
    throw new Error('Invalid job access payment metadata.');
  }

  const accessResult = await client.query(
    `SELECT *
     FROM job_applicant_access_payments
     WHERE reference = $1
       AND user_id = $2
     FOR UPDATE`,
    [reference, userId]
  );

  const accessPayment = accessResult.rows[0];

  if (!accessPayment) {
    throw new Error('Job access payment record not found.');
  }

  if (
    accessPayment.status === 'PAID'
  ) {
    return true;
  }

  if (accessPayment.status !== 'PENDING') {
    throw new Error('Job access payment is not pending.');
  }

  if (
    accessPayment.plan !== plan ||
    Math.round(Number(accessPayment.amount) * 100) !== payment.amount
  ) {
    throw new Error('Job access payment amount or plan mismatch.');
  }

  if (
    payment.currency !== 'NGN' ||
    String(payment.customer?.email || '').toLowerCase() === ''
  ) {
    throw new Error('Invalid job access payment customer.');
  }

  // Serialize access extensions for this user.
  const userResult = await client.query(
    `SELECT id, email
     FROM users
     WHERE id = $1
     FOR UPDATE`,
    [userId]
  );

  const user = userResult.rows[0];

  if (
    !user ||
    String(user.email || '').toLowerCase() !==
      String(payment.customer.email).toLowerCase()
  ) {
    throw new Error('Job access payment customer does not match.');
  }

  const previous = await client.query(
    `SELECT MAX(expires_at) AS "expiresAt"
     FROM job_applicant_access_payments
     WHERE user_id = $1
       AND status = 'PAID'
       AND expires_at > CURRENT_TIMESTAMP`,
    [userId]
  );

  const startsAt = previous.rows[0]?.expiresAt || new Date();
  const start = new Date(startsAt);
  const expires = new Date(start);

  const originalDay = expires.getUTCDate();

  expires.setUTCDate(1);
  expires.setUTCMonth(
    expires.getUTCMonth() + planConfig.months
  );

  const lastDay = new Date(
    Date.UTC(
      expires.getUTCFullYear(),
      expires.getUTCMonth() + 1,
      0
    )
  ).getUTCDate();

  expires.setUTCDate(Math.min(originalDay, lastDay));

  await client.query(
    `UPDATE job_applicant_access_payments
     SET status = 'PAID',
         starts_at = $2,
         expires_at = $3,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $1
       AND status = 'PENDING'`,
    [
      accessPayment.id,
      start.toISOString(),
      expires.toISOString()
    ]
  );

  return true;
}


// Process one verified successful Paystack transaction.
async function fagaSettlePaystackPayment(payment, sharedClient = null) {
  const ownsClient = !sharedClient;{
  const reference = String(payment.reference || '').trim();

  if (
    !reference ||
    payment.status !== 'success' ||
    payment.currency !== 'NGN' ||
    !Number.isSafeInteger(payment.amount) ||
    payment.amount <= 0
  ) {
    throw new Error('Paystack transaction verification failed.');
  }

  const client = sharedClient || await pool.connect();

try {
  if (ownsClient) {
    await client.query('BEGIN');
  }

    // First check whether this reference belongs to job access.
    const jobAccessResult = await client.query(
      `SELECT id
       FROM job_applicant_access_payments
       WHERE reference = $1
       LIMIT 1`,
      [reference]
    );

    if (jobAccessResult.rows.length) {
      const settled = await fagaSettleJobAccessWebhook(
  client,
  payment,
  reference
);

if (settled !== true) {
  throw new Error('Job access payment metadata is invalid.');
}

if (ownsClient) {
  await client.query('COMMIT');
}
return 'JOB_ACCESS';

 }

    // Find and lock the original FAGA payment transaction.
    const transactionResult = await client.query(
      `SELECT
         t.*,
         w.user_id
       FROM transactions t
       INNER JOIN wallets w
         ON w.id = t.wallet_id
       WHERE LOWER(t.payment_provider) = 'paystack'
         AND t.payment_reference = $1
       FOR UPDATE OF t`,
      [reference]
    );

    const tx = transactionResult.rows[0];

    if (!tx) {
      throw new Error(
        `No FAGA payment transaction found for reference ${reference}.`
      );
    }

    const metadata = payment.metadata || {};
    const metadataUserId = Number(metadata.userId);

    if (
      metadata.userId !== undefined &&
      metadataUserId !== Number(tx.user_id)
    ) {
      throw new Error('Payment customer metadata mismatch.');
    }

    if (
      metadata.transactionId !== undefined &&
      Number(metadata.transactionId) !== Number(tx.id)
    ) {
      throw new Error('Payment transaction metadata mismatch.');
    }

    const expectedAmount = Math.round(
      Math.abs(Number(tx.amount)) * 100
    );

    if (
      !Number.isSafeInteger(expectedAmount) ||
      expectedAmount !== payment.amount
    ) {
      throw new Error('Payment amount does not match FAGA ledger.');
    }

    // A completed transaction must never be settled again. Verify that
    // standalone delivery payments still match their paid delivery record.
    if (tx.status === 'COMPLETED') {
      if (tx.type === 'MARKETPLACE_PAYMENT') {
        const orderId = Number(metadata.orderId);

        if (
          !Number.isSafeInteger(orderId) ||
          orderId <= 0 ||
          Number(metadata.userId) !== Number(tx.user_id) ||
          Number(metadata.transactionId) !== Number(tx.id) ||
          tx.description !== `Marketplace Settlement Order #${orderId}`
        ) {
          throw new Error(
            'Completed marketplace payment metadata is invalid; reconciliation is required.'
          );
        }

        const orderCheck = await client.query(
          `SELECT *
           FROM marketplace_orders
           WHERE id = $1
             AND customer_id = $2
           FOR UPDATE`,
          [orderId, tx.user_id]
        );

        const paidOrder = orderCheck.rows[0];

        if (
          !paidOrder ||
          paidOrder.payment_status !== 'PAID' ||
          paidOrder.status === 'CANCELLED'
        ) {
          throw new Error(
            'Completed marketplace payment has no matching paid order; manual reconciliation is required.'
          );
        }

        const sellerCheck = await client.query(
          `SELECT user_id
           FROM seller_profiles
           WHERE id = $1`,
          [paidOrder.store_id]
        );

        const seller = sellerCheck.rows[0];

        if (
          !seller ||
          !seller.user_id ||
          Number(seller.user_id) === Number(tx.user_id)
        ) {
          throw new Error(
            'Completed marketplace payment seller could not be verified.'
          );
        }

        const escrowCheck = await client.query(
          `SELECT
             seller_user_id,
             product_subtotal,
             commission_amount,
             seller_net_amount,
             delivery_fee,
             status,
             release_transaction_id,
             released_at
           FROM marketplace_order_escrows
           WHERE order_id = $1
           FOR UPDATE`,
          [orderId]
        );

        const escrow = escrowCheck.rows[0];

        const productSubtotal = Number(paidOrder.total_amount);
        const deliveryFee = Number(paidOrder.delivery_fee);
        const totalPayable = productSubtotal + deliveryFee;

        const expectedCommission =
          Math.round(productSubtotal * 10) / 100;

        const expectedSellerNet =
          Math.round((productSubtotal - expectedCommission) * 100) / 100;

        const toKobo = (value) => Math.round(Number(value) * 100);

        if (
          !Number.isFinite(productSubtotal) ||
          productSubtotal <= 0 ||
          !Number.isFinite(deliveryFee) ||
          deliveryFee < 0 ||
          !Number.isSafeInteger(Math.round(totalPayable * 100)) ||
          Math.round(totalPayable * 100) !== payment.amount ||
          !escrow ||
          Number(escrow.seller_user_id) !== Number(seller.user_id) ||
          toKobo(escrow.product_subtotal) !== toKobo(productSubtotal) ||
          toKobo(escrow.commission_amount) !== toKobo(expectedCommission) ||
          toKobo(escrow.seller_net_amount) !== toKobo(expectedSellerNet) ||
          toKobo(escrow.delivery_fee) !== toKobo(deliveryFee) ||
          !['HELD', 'RELEASED'].includes(escrow.status) ||
          (
            escrow.status === 'HELD' &&
            (escrow.release_transaction_id || escrow.released_at)
          ) ||
          (
            escrow.status === 'RELEASED' &&
            (!escrow.release_transaction_id || !escrow.released_at)
          )
        ) {
          throw new Error(
            'Completed marketplace payment does not match its order and escrow ledger; manual reconciliation is required.'
          );
        }
      }

      if (tx.type === 'DELIVERY_PAYMENT') {
        const deliveryId = Number(metadata.deliveryId);

        if (
          !Number.isSafeInteger(deliveryId) ||
          deliveryId <= 0 ||
          metadata.paymentType !== 'DELIVERY_PAYMENT' ||
          metadata.billingType !== 'standalone_delivery' ||
          Number(metadata.userId) !== Number(tx.user_id) ||
          Number(metadata.transactionId) !== Number(tx.id) ||
          tx.description !== `Payment for standalone delivery #${deliveryId}`
        ) {
          throw new Error(
            'Completed delivery payment metadata is invalid; reconciliation is required.'
          );
        }

        const deliveryCheck = await client.query(
          `SELECT
             id,
             customer_id,
             status,
             payment_status,
             payment_reference,
             payment_completed_at,
             delivery_fee
           FROM deliveries
           WHERE id = $1
             AND customer_id = $2
           FOR UPDATE`,
          [deliveryId, tx.user_id]
        );

        const settledDelivery = deliveryCheck.rows[0];

        if (
          !settledDelivery ||
          String(settledDelivery.payment_reference || '') !== reference ||
          settledDelivery.payment_status !== 'PAID' ||
          !settledDelivery.payment_completed_at ||
          settledDelivery.status === 'PAYMENT_PENDING' ||
          Math.round(Number(settledDelivery.delivery_fee) * 100) !== payment.amount
        ) {
          throw new Error(
            'Completed delivery payment does not match a fully paid delivery; manual reconciliation is required.'
          );
        }
      }

      if (tx.type === 'ARTISAN_BOOKING_PAYMENT') {
        const bookingId = Number(metadata.bookingId);
        const escrowCheck = await client.query(
          `SELECT e.id, e.status, ab.payment_status
           FROM artisan_booking_escrows e
           INNER JOIN artisan_bookings ab
             ON ab.id = e.booking_id
           WHERE e.payment_transaction_id = $1
             AND e.payment_reference = $2
             AND e.booking_id = $3`,
          [tx.id, reference, bookingId]
        );

        if (
          !escrowCheck.rows.length ||
          !['HELD', 'DISPUTED', 'RELEASED'].includes(escrowCheck.rows[0].status) ||
          !['ESCROW_HELD', 'PAID'].includes(escrowCheck.rows[0].payment_status)
        ) {
          throw new Error(
            'Completed artisan payment has no escrow ledger; manual reconciliation is required.'
          );
        }
      }

      if (ownsClient) {
        await client.query('COMMIT');
      }
      return 'ALREADY_SETTLED';
    }

    if (tx.status !== 'PENDING') {
      throw new Error(
        `FAGA transaction cannot be settled from status ${tx.status}.`
      );
    }


    // --------------------------------------------------------
    // 1. WALLET DEPOSIT
    // --------------------------------------------------------

    if (tx.type === 'DEPOSIT') {
      if (
        metadata.walletId !== undefined &&
        Number(metadata.walletId) !== Number(tx.wallet_id)
      ) {
        throw new Error('Deposit wallet metadata mismatch.');
      }

      const walletResult = await client.query(
        `SELECT id, user_id
         FROM wallets
         WHERE id = $1
         FOR UPDATE`,
        [tx.wallet_id]
      );

      const wallet = walletResult.rows[0];

      if (
        !wallet ||
        Number(wallet.user_id) !== Number(tx.user_id)
      ) {
        throw new Error('Deposit wallet ownership mismatch.');
      }

      const creditedWallet = await client.query(
        `UPDATE wallets
         SET balance = COALESCE(balance, 0) + $1,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2
           AND user_id = $3
         RETURNING id`,
        [Number(tx.amount), wallet.id, tx.user_id]
      );

      if (creditedWallet.rows.length !== 1) {
        throw new Error('Wallet deposit credit failed; reconciliation is required.');
      }

      const completedDeposit = await client.query(
        `UPDATE transactions
         SET status = 'COMPLETED'
         WHERE id = $1
           AND status = 'PENDING'
         RETURNING id`,
        [tx.id]
      );

      if (completedDeposit.rows.length !== 1) {
        throw new Error('Wallet deposit transaction could not be completed; reconciliation is required.');
      }

      if (ownsClient) {
        await client.query('COMMIT');
      }

      return 'WALLET_DEPOSIT';
    }


    // --------------------------------------------------------
    // 2. RIDE PAYMENT
    // --------------------------------------------------------

    if (tx.type === 'RIDE_PAYMENT') {
      const rideId = Number(metadata.rideId);

      if (!Number.isSafeInteger(rideId) || rideId <= 0) {
        throw new Error('Ride payment metadata is invalid.');
      }

      const rideResult = await client.query(
        `SELECT *
         FROM rides
         WHERE id = $1
         FOR UPDATE`,
        [rideId]
      );

      const ride = rideResult.rows[0];

      if (
        !ride ||
        Number(ride.customer_id) !== Number(tx.user_id) ||
        String(ride.payment_reference || '') !== reference
      ) {
        throw new Error('Ride payment ownership mismatch.');
      }

      if (ride.payment_status === 'PAID') {
        if (ownsClient) {
          await client.query('COMMIT');
        }
        return 'RIDE_ALREADY_PAID';
      }

      if (
        ride.status !== 'COMPLETED' ||
        !ride.driver_id ||
        !['CARD', 'BANK_TRANSFER'].includes(ride.payment_method)
      ) {
        throw new Error('Ride is not eligible for online settlement.');
      }

      const amounts = ridePaymentAmounts(ride.fare);

      if (
        Math.round(amounts.fare * 100) !== payment.amount
      ) {
        throw new Error('Ride fare does not match payment.');
      }

      const driverWallet = await ensureFagaWallet(
        client,
        ride.driver_id
      );

      await client.query(
        `UPDATE wallets
         SET balance = balance + $1,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [amounts.driverNet, driverWallet.id]
      );

      await client.query(
        `INSERT INTO transactions
         (wallet_id, amount, type, status, description,
          payment_provider, payment_reference)
         VALUES ($1, $2, 'RIDE_EARNING', 'COMPLETED',
                 $3, 'paystack', $4)`,
        [
          driverWallet.id,
          amounts.driverNet,
          `Net earnings for FAGA ride #${rideId}`,
          `${reference}-driver`
        ]
      );

      await client.query(
        `INSERT INTO transactions
         (wallet_id, amount, type, status, description,
          payment_provider, payment_reference)
         VALUES (NULL, $1, 'RIDE_COMMISSION', 'COMPLETED',
                 $2, 'paystack', $3)`,
        [
          amounts.commission,
          `10% commission for FAGA ride #${rideId}`,
          `${reference}-commission`
        ]
      );

      await client.query(
        `UPDATE transactions
         SET status = 'COMPLETED'
         WHERE id = $1
           AND status = 'PENDING'`,
        [tx.id]
      );

      await client.query(
        `UPDATE rides
         SET payment_status = 'PAID',
             commission_amount = $1,
             driver_net_amount = $2,
             payment_completed_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3`,
        [
          amounts.commission,
          amounts.driverNet,
          rideId
        ]
      );

      if (ownsClient) {
        await client.query('COMMIT');
      }
      return 'RIDE_PAYMENT';
    }


    // --------------------------------------------------------
    // 3. MARKETPLACE ORDER PAYMENT
    // --------------------------------------------------------

    if (tx.type === 'MARKETPLACE_PAYMENT') {
      const orderId = Number(metadata.orderId);

      if (!Number.isSafeInteger(orderId) || orderId <= 0) {
        throw new Error('Marketplace order metadata is invalid.');
      }

      const orderResult = await client.query(
        `SELECT *
         FROM marketplace_orders
         WHERE id = $1
           AND customer_id = $2
         FOR UPDATE`,
        [orderId, tx.user_id]
      );

      const order = orderResult.rows[0];

      if (!order) {
        throw new Error('Marketplace order ownership mismatch.');
      }

      if (order.payment_status === 'PAID') {
        throw new Error(
          'Marketplace order is already marked PAID while this payment transaction is not completed; manual reconciliation is required.'
        );
      }

      if (order.status === 'CANCELLED') {
        throw new Error('Cancelled order cannot be settled.');
      }

      const orderAmount = Number(order.total_amount);
      const deliveryFee = Number(order.delivery_fee);
      const totalPayable = orderAmount + deliveryFee;

      if (
        !Number.isFinite(orderAmount) ||
        orderAmount <= 0 ||
        !Number.isFinite(deliveryFee) ||
        deliveryFee < 0 ||
        !Number.isFinite(totalPayable) ||
        Math.round(totalPayable * 100) !== payment.amount
      ) {
        throw new Error('Marketplace order amount mismatch.');
      }

      const sellerResult = await client.query(
        `SELECT user_id
         FROM seller_profiles
         WHERE id = $1`,
        [order.store_id]
      );

      const seller = sellerResult.rows[0];

      if (
        !seller ||
        !seller.user_id ||
        Number(seller.user_id) === Number(tx.user_id)
      ) {
        throw new Error('Marketplace seller could not be verified.');
      }

      const grossTotal = Math.round(orderAmount * 100) / 100;
      const deliveryFeeAmount = Math.round(deliveryFee * 100) / 100;
      const commission = Math.round(grossTotal * 10) / 100;
      const merchantNet = Math.round(
        (grossTotal - commission) * 100
      ) / 100;

      // Verify that every order item has a matching stock reservation.
      const reservationCheck = await client.query(
        `SELECT
           COUNT(oi.id)::int AS item_count,
           COUNT(r.id)::int AS reservation_count,
           COALESCE(
             BOOL_AND(
               r.quantity = oi.quantity
               AND r.status IN ('RESERVED', 'COMMITTED')
             ),
             FALSE
           ) AS reservations_valid
         FROM order_items oi
         LEFT JOIN marketplace_stock_reservations r
           ON r.order_id = oi.order_id
          AND r.product_id = oi.product_id
         WHERE oi.order_id = $1`,
        [orderId]
      );

      const reservationSummary = reservationCheck.rows[0];

      if (
        !reservationSummary ||
        Number(reservationSummary.item_count) <= 0 ||
        Number(reservationSummary.item_count) !==
          Number(reservationSummary.reservation_count) ||
        reservationSummary.reservations_valid !== true
      ) {
        throw new Error(
          'Marketplace stock reservations are missing or inconsistent; payment settlement requires reconciliation.'
        );
      }

      // Commit reservations atomically with payment settlement.
      await client.query(
        `UPDATE marketplace_stock_reservations
         SET status = 'COMMITTED',
             committed_at = COALESCE(committed_at, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE order_id = $1
           AND status = 'RESERVED'`,
        [orderId]
      );
      // Hold the seller's 90% in escrow until delivery confirmation.
      // The delivery fee is recorded separately and is not deducted
      // from the seller's share.
      await client.query(
        `INSERT INTO marketplace_order_escrows
         (
           order_id,
           seller_user_id,
           product_subtotal,
           commission_amount,
           seller_net_amount,
           delivery_fee,
           status
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'HELD')`,
        [
          orderId,
          seller.user_id,
          grossTotal,
          commission,
          merchantNet,
          deliveryFeeAmount
        ]
      );

      await client.query(
        `UPDATE transactions
         SET status = 'COMPLETED'
         WHERE id = $1
           AND status = 'PENDING'`,
        [tx.id]
      );

      await client.query(
        `UPDATE marketplace_orders
         SET payment_status = 'PAID',
             status = 'ACCEPTED',
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [orderId]
      );

      if (ownsClient) {
        await client.query('COMMIT');
      }
      return 'MARKETPLACE_PAYMENT';
    }


    // --------------------------------------------------------
    // 4. ARTISAN BOOKING PAYMENT - ESCROW
    // --------------------------------------------------------

    if (tx.type === 'ARTISAN_BOOKING_PAYMENT') {
      const bookingId = Number(metadata.bookingId);

      if (
        metadata.billingType !== 'artisan_booking' ||
        !Number.isSafeInteger(bookingId) ||
        bookingId <= 0 ||
        Number(metadata.userId) !== Number(tx.user_id) ||
        Number(metadata.transactionId) !== Number(tx.id)
      ) {
        throw new Error('Artisan booking metadata is invalid.');
      }

      const bookingResult = await client.query(
        `SELECT ab.*, ap.user_id AS artisan_user_id
         FROM artisan_bookings ab
         INNER JOIN artisan_profiles ap
           ON ap.id = ab.artisan_id
         WHERE ab.id = $1
           AND ab.customer_id = $2
         FOR UPDATE OF ab`,
        [bookingId, tx.user_id]
      );

      const booking = bookingResult.rows[0];

      if (!booking) {
        throw new Error('Artisan booking ownership mismatch.');
      }

      if (
        tx.description !== `Payment for artisan booking #${bookingId}`
      ) {
        throw new Error('Artisan payment transaction description mismatch.');
      }

      if (booking.payment_status === 'ESCROW_HELD') {
        const existingEscrow = await client.query(
          `SELECT id, payment_transaction_id, payment_reference, status
           FROM artisan_booking_escrows
           WHERE booking_id = $1
           FOR UPDATE`,
          [bookingId]
        );

        const escrow = existingEscrow.rows[0];
        if (
          !escrow ||
          Number(escrow.payment_transaction_id) !== Number(tx.id) ||
          escrow.payment_reference !== reference ||
          !['HELD', 'DISPUTED', 'RELEASED'].includes(escrow.status)
        ) {
          throw new Error(
            'Artisan booking is marked paid but its escrow ledger requires reconciliation.'
          );
        }

        if (ownsClient) {
          await client.query('COMMIT');
        }
        return 'ARTISAN_ALREADY_PAID';
      }

      if (
        booking.status === 'CANCELLED' ||
        booking.payment_status === 'PAID' ||
        booking.payment_status === 'DISPUTED'
      ) {
        throw new Error('Artisan booking cannot accept payment.');
      }

      if (
        !booking.artisan_user_id ||
        Number(booking.artisan_user_id) === Number(tx.user_id)
      ) {
        throw new Error('Artisan booking provider identity is invalid.');
      }

      const amounts = artisanBookingPaymentAmounts(booking.agreed_cost);
      const transactionAmountCents = Math.round(
        Math.abs(Number(tx.amount)) * 100
      );

      if (
        Math.round(amounts.gross * 100) !== payment.amount ||
        transactionAmountCents !== payment.amount
      ) {
        throw new Error('Artisan booking amount mismatch.');
      }

      // Create the financial escrow record before marking the payment
      // complete. All three writes are part of the same DB transaction.
      await client.query(
        `INSERT INTO artisan_booking_escrows (
           booking_id,
           customer_id,
           artisan_profile_id,
           artisan_user_id,
           payment_transaction_id,
           payment_reference,
           gross_amount,
           commission_rate,
           commission_amount,
           artisan_net_amount,
           status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'HELD')`,
        [
          bookingId,
          tx.user_id,
          booking.artisan_id,
          booking.artisan_user_id,
          tx.id,
          reference,
          amounts.gross,
          amounts.commissionRate,
          amounts.commission,
          amounts.artisanNet
        ]
      );

      const transactionUpdate = await client.query(
        `UPDATE transactions
         SET status = 'COMPLETED'
         WHERE id = $1
           AND status = 'PENDING'
         RETURNING id`,
        [tx.id]
      );

      if (!transactionUpdate.rows.length) {
        throw new Error('Artisan payment transaction could not be completed.');
      }

      const bookingUpdate = await client.query(
        `UPDATE artisan_bookings
         SET payment_status = 'ESCROW_HELD',
             status = 'CONFIRMED',
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
           AND customer_id = $2
           AND payment_status NOT IN ('ESCROW_HELD', 'PAID')
           AND status <> 'CANCELLED'
         RETURNING id`,
        [bookingId, tx.user_id]
      );

      if (!bookingUpdate.rows.length) {
        throw new Error('Artisan booking could not be moved into escrow.');
      }

      if (ownsClient) {
        await client.query('COMMIT');
      }
      return 'ARTISAN_ESCROW';
    }

    // --------------------------------------------------------
    // 5. STANDALONE DELIVERY PAYMENT
    // --------------------------------------------------------

    if (tx.type === 'DELIVERY_PAYMENT') {
      const deliveryId = Number(metadata.deliveryId);

      if (
        !Number.isSafeInteger(deliveryId) ||
        deliveryId <= 0 ||
        metadata.paymentType !== 'DELIVERY_PAYMENT' ||
        metadata.billingType !== 'standalone_delivery' ||
        Number(metadata.userId) !== Number(tx.user_id) ||
        Number(metadata.transactionId) !== Number(tx.id)
      ) {
        throw new Error('Delivery payment metadata is invalid.');
      }

      if (
        tx.description !== `Payment for standalone delivery #${deliveryId}`
      ) {
        throw new Error('Delivery payment transaction description mismatch.');
      }

      const deliveryResult = await client.query(
        `SELECT *
         FROM deliveries
         WHERE id = $1
           AND customer_id = $2
         FOR UPDATE`,
        [deliveryId, tx.user_id]
      );

      const delivery = deliveryResult.rows[0];

      if (
        !delivery ||
        String(delivery.payment_reference || '') !== reference
      ) {
        throw new Error('Delivery payment ownership or reference mismatch.');
      }

      if (delivery.payment_status === 'PAID') {
        throw new Error(
          'Delivery is already marked paid but its payment transaction is not completed; reconciliation is required.'
        );
      }

      if (
        delivery.status !== 'PAYMENT_PENDING' ||
        delivery.payment_status !== 'PENDING'
      ) {
        throw new Error('Delivery is not eligible for payment settlement.');
      }

      const deliveryFee = Number(delivery.delivery_fee);
      const expectedDeliveryCents = Math.round(deliveryFee * 100);
      const transactionCents = Math.round(
        Math.abs(Number(tx.amount)) * 100
      );

      if (
        !Number.isFinite(deliveryFee) ||
        deliveryFee <= 0 ||
        !Number.isSafeInteger(expectedDeliveryCents) ||
        expectedDeliveryCents !== payment.amount ||
        transactionCents !== payment.amount
      ) {
        throw new Error('Standalone delivery payment amount mismatch.');
      }

      const transactionUpdate = await client.query(
        `UPDATE transactions
         SET status = 'COMPLETED'
         WHERE id = $1
           AND status = 'PENDING'
         RETURNING id`,
        [tx.id]
      );

      if (!transactionUpdate.rows.length) {
        throw new Error('Delivery payment transaction could not be completed.');
      }

      const deliveryUpdate = await client.query(
        `UPDATE deliveries
         SET payment_status = 'PAID',
             payment_completed_at = CURRENT_TIMESTAMP,
             payment_initialization_status = 'SETTLED',
             status = 'PENDING',
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
           AND customer_id = $2
           AND payment_status = 'PENDING'
           AND status = 'PAYMENT_PENDING'
         RETURNING id`,
        [deliveryId, tx.user_id]
      );

      if (!deliveryUpdate.rows.length) {
        throw new Error('Delivery could not be activated after payment.');
      }

      // Only paid standalone deliveries can enter rider matching.
      const ridersResult = await client.query(
        `
        SELECT
          u.id

        FROM users u

        WHERE
          u.role = 'rider'
          AND u.is_active = true
          AND u.rider_available = TRUE
          AND u.id <> $1

          AND NOT EXISTS (
            SELECT 1
            FROM rides r
            WHERE r.driver_id = u.id
              AND r.status IN (
                'DRIVER_ASSIGNED',
                'DRIVER_ARRIVING',
                'DRIVER_ARRIVED',
                'IN_PROGRESS'
              )
          )

          AND NOT EXISTS (
            SELECT 1
            FROM deliveries d
            WHERE d.rider_id = u.id
              AND d.status IN (
                'ASSIGNED',
                'PICKED_UP',
                'IN_TRANSIT'
              )
          )

        ORDER BY u.id ASC
        LIMIT 10
        `,
        [tx.user_id]
      );

      for (const rider of ridersResult.rows) {
        await client.query(
          `INSERT INTO delivery_matches (
             delivery_id,
             rider_id,
             status
           )
           VALUES ($1, $2, 'OFFERED')
           ON CONFLICT (delivery_id, rider_id)
           DO NOTHING`,
          [deliveryId, rider.id]
        );
      }

      if (ownsClient) {
        await client.query('COMMIT');
      }

      return 'DELIVERY_PAYMENT';
    }
    throw new Error(
      `Unsupported FAGA Paystack transaction type: ${tx.type}`
    );

  } catch (error) {
    if (ownsClient) {
      await client.query('ROLLBACK').catch(() => {});
    }
    throw error;
  } finally {
    if (ownsClient) {
      client.release();
    }
  }
}


}
// ------------------------------------------------------------
// PROVIDER BANK ACCOUNTS AND PAYOUTS
// Authenticated provider routes and Super Admin payout controls.
// ------------------------------------------------------------
app.use('/api', createProviderPayoutRouter({
  express,
  pool,
  axios,
  jwt,
  JWT_SECRET,
  authorizeRoles,
  authorizeSuperAdmin
}));

// ------------------------------------------------------------
// PAYSTACK WEBHOOK ENDPOINT
// ------------------------------------------------------------

app.post('/api/webhooks/paystack', async (req, res) => {
  // Never process an unsigned or modified request.
  if (!verifyFagaPaystackSignature(req)) {
    console.warn(
      '[PAYSTACK-WEBHOOK] Rejected invalid signature.',
      { ip: req.ip }
    );

    return res.status(401).json({
      success: false,
      message: 'Invalid Paystack webhook signature.'
    });
  }

  const event = req.body;

  if (
    !event ||
    typeof event !== 'object' ||
    typeof event.event !== 'string'
  ) {
    return res.status(400).json({
      success: false,
      message: 'Invalid Paystack webhook payload.'
    });
  }

  // Paystack uses this event to test endpoint reachability.
  if (event.event === 'ping') {
    return res.status(200).json({
      success: true,
      message: 'FAGA Paystack webhook is reachable.'
    });
  }

  // Transfer lifecycle events are independently verified with Paystack and
  // reconciled against the reserved provider-wallet debit before acknowledgement.
  if (['transfer.success', 'transfer.failed', 'transfer.reversed'].includes(event.event)) {
    try {
      const result = await processProviderTransferWebhook({ pool, axios, event });
      return res.status(200).json({
        success: true,
        message: result.duplicate ? 'Duplicate transfer event already processed.' : (result.unmatched ? 'Verified transfer event acknowledged; it is not a FAGA provider payout.' : 'Provider transfer event reconciled.'),
        reference: result.reference,
        status: result.status || null
      });
    } catch (error) {
      console.error('[PAYSTACK-WEBHOOK] Provider transfer reconciliation failed.', {
        reference: event.data?.reference || null,
        message: error.response?.data?.message || error.message
      });
      return res.status(500).json({
        success: false,
        message: 'Transfer webhook processing failed. Paystack may retry this event.'
      });
    }
  }

  // We only settle successful charges here.
  // Other event types are acknowledged but cannot credit accounts.
  if (event.event !== 'charge.success') {
    return res.status(200).json({
      success: true,
      message: 'Event acknowledged.',
      ignored: true
    });
  }

  const reference = String(
    event.data?.reference || ''
  ).trim();

  if (!reference || reference.length > 255) {
    return res.status(400).json({
      success: false,
      message: 'Payment reference is missing or invalid.'
    });
  }

  if (!process.env.PAYSTACK_SECRET_KEY) {
    console.error(
      '[PAYSTACK-WEBHOOK] PAYSTACK_SECRET_KEY is not configured.'
    );

    return res.status(503).json({
      success: false,
      message: 'Payment verification is not configured.'
    });
  }

  let client;

  try {
    // Independently confirm the transaction with Paystack.
    const verificationResponse = await axios.get(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`
        },
        timeout: 15000
      }
    );

    const payment = verificationResponse.data?.data;

    if (
      verificationResponse.data?.status !== true ||
      !payment ||
      payment.status !== 'success' ||
      payment.reference !== reference ||
      payment.currency !== 'NGN' ||
      !Number.isSafeInteger(payment.amount) ||
      payment.amount <= 0
    ) {
      throw new Error(
        'Paystack server-side transaction verification failed.'
      );
    }

    // Use the transaction ID when available. Reference is the fallback.
    const eventIdentifier = String(
      event.data?.id || reference
    );

    const eventKey = `${event.event}:${eventIdentifier}`;

    client = await pool.connect();
    await client.query('BEGIN');

    // Claim the event. Concurrent duplicate deliveries cannot
    // process the same event simultaneously.
    const eventInsert = await client.query(
      `INSERT INTO paystack_webhook_events
       (event_key, event_type, payment_reference, processing_status)
       VALUES ($1, $2, $3, 'PROCESSING')
       ON CONFLICT (event_key) DO NOTHING
       RETURNING id`,
      [
        eventKey,
        event.event,
        reference
      ]
    );

    if (!eventInsert.rows.length) {
      await client.query('ROLLBACK');

      return res.status(200).json({
        success: true,
        message: 'Duplicate webhook event already received.'
      });
    }

    // All financial settlement is performed before this event
    // is marked processed and committed.
    const settlementType = await fagaSettlePaystackPayment(
  payment,
  client
);

    await client.query(
      `UPDATE paystack_webhook_events
       SET processing_status = 'PROCESSED',
           processed_at = CURRENT_TIMESTAMP,
           last_error = NULL
       WHERE event_key = $1`,
      [eventKey]
    );

    await client.query('COMMIT');

    console.info(
      '[PAYSTACK-WEBHOOK] Payment settled.',
      {
        reference,
        settlementType,
        event: event.event
      }
    );

    return res.status(200).json({
      success: true,
      message: 'Payment webhook processed successfully.',
      reference,
      settlementType
    });

  } catch (error) {
    if (client) {
      await client.query('ROLLBACK').catch(() => {});

    }

    console.error(
      '[PAYSTACK-WEBHOOK] Processing failed.',
      {
        reference,
        message: error.response?.data?.message || error.message
      }
    );

    // A non-2xx response tells Paystack to retry delivery.
    return res.status(500).json({
      success: false,
      message: 'Webhook processing failed. Paystack may retry this event.'
    });

  } finally {
    if (client) {
      client.release();
    }
  }
});


// ==================================================
// GLOBAL 404 HANDLER
// ==================================================
//
// Any API route that reaches this point
// was not registered above.
//
// This is useful because it gives the
// frontend a JSON response instead of
// an HTML Express error page.
//

app.use(
  '/api',
  (req, res) => {

    return res.status(404).json({

      success: false,

      message:
        `FAGA API endpoint not found: ${req.method} ${req.originalUrl}`

    });
  }
);


// ==================================================
// GLOBAL ERROR HANDLER
// ==================================================

app.use(
  (error, req, res, next) => {

    console.error(
      'FAGA unhandled server error:',
      error
    );


    if (
      res.headersSent
    ) {

      return next(error);
    }


    return res.status(
      error.status ||
      500
    ).json({

      success: false,

      message:
        process.env.NODE_ENV === 'production'
          ? 'An unexpected server error occurred.'
          : (
              error.message ||
              'An unexpected server error occurred.'
            )

    });
  }
);



 // ==================================================
// START FAGA SERVER WITH SOCKET.IO
// ==================================================

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: Array.from(allowedOrigins),
    methods: ['GET', 'POST'],
    credentials: true
  },
  pingTimeout: 60000,
  pingInterval: 25000
});

// Tracks active sessions in memory.
const ActiveTrackingSessions = new Map();

// Disconnect all active Socket.IO sessions belonging to a user.
// This revokes sessions on the current server instance.
function disconnectAdministratorSockets(userId) {
  const id = Number(userId);

  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error('Invalid administrator user ID for session revocation.');
  }

  let disconnected = 0;

  for (const socket of io.sockets.sockets.values()) {
    if (Number(socket.userId) !== id) {
      continue;
    }

    socket.emit('session_revoked', {
      success: false,
      message: 'Administrator access has been revoked.'
    });

    socket.disconnect(true);
    disconnected++;
  }

  console.log(
    `[SECURITY] Revoked ${disconnected} Socket.IO session(s) for administrator ${id}.`
  );

  return disconnected;
}

// Authenticate Socket.IO connections using the existing JWT secret.

io.use(async (socket, next) => {
  const authHeader = socket.handshake.headers.authorization || '';
  const token =
    socket.handshake.auth?.token ||
    (authHeader.startsWith('Bearer ')
      ? authHeader.slice(7)
      : null);

  if (!token) {
    return next(new Error('Authentication failed: Missing token.'));
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);

    if (!decoded.id) {
      return next(new Error('Authentication failed: Invalid token.'));
    }

    const userResult = await pool.query(
      `
      SELECT
        u.id,
        u.role,
        u.is_active,
        u.must_change_password,
        aa.id AS admin_account_id,
        aa.admin_role AS admin_account_role,
        aa.is_active AS admin_account_active
      FROM users u
      LEFT JOIN admin_accounts aa
        ON aa.user_id = u.id
      WHERE u.id = $1
      LIMIT 1
      `,
      [decoded.id]
    );

    if (!userResult.rows.length) {
      return next(new Error('Authentication failed: User account not found.'));
    }

    const user = userResult.rows[0];

    if (user.is_active !== true) {
      return next(new Error('Authentication failed: User account is inactive.'));
    }

    if (user.must_change_password === true || decoded.pwdChangeOnly === true) {
      return next(
        new Error('Authentication failed: You must change your password before using real-time services.')
      );
    }

    const authenticatedRole =
      String(user.role || '').toLowerCase();

    if (['admin', 'super_admin'].includes(authenticatedRole)) {
      const adminRecordValid =
        user.admin_account_id &&
        user.admin_account_active === true &&
        String(user.admin_account_role || '').toLowerCase() === authenticatedRole;

      if (!adminRecordValid) {
        return next(
          new Error('Authentication failed: Administrator account is inactive or unauthorized.')
        );
      }
    }

    socket.userId = Number(user.id);
    socket.userRole = authenticatedRole;

    return next();
  } catch (error) {
    console.error('Socket.IO authentication error:', error.message);
    return next(new Error('Authentication failed: Invalid token or server error.'));
  }
});

  // =========================================================================
// PRODUCTION-GRADE SECURED REAL-TIME ENGINE (REPLACEMENT)
// =========================================================================
io.on('connection', (socket) => {
  console.log(`[SECURITY-GATE] Connected stream pipeline: ${socket.id} (UID: ${socket.userId})`);

  // Secure Room Join: Only the booking customer, assigned rider/driver, or admins can join a room

  socket.on('join_tracking', async (payload) => {
    if (!payload || typeof payload !== 'object') {
      return socket.emit('error', 'Missing registration criteria.');
    }

    const { trackingId, channelType } = payload;

    if (
      trackingId === undefined ||
      trackingId === null ||
      String(trackingId).trim() === '' ||
      typeof channelType !== 'string'
    ) {
      return socket.emit('error', 'Missing registration criteria.');
    }

    const type = channelType.toUpperCase();
    const id = Number(trackingId);

    if (
      !['RIDE', 'DELIVERY'].includes(type) ||
      !Number.isSafeInteger(id) ||
      id <= 0
    ) {
      return socket.emit('error', 'Malformed tracking request.');
    }

    try {
      let authorized = false;

      let isAdmin = false;

      if (['admin', 'super_admin'].includes(socket.userRole)) {
        const adminCheck = await pool.query(
          `
          SELECT 1
          FROM users u
          INNER JOIN admin_accounts aa
            ON aa.user_id = u.id
          WHERE u.id = $1
            AND u.role = aa.admin_role
            AND u.is_active = true
            AND aa.is_active = true
            AND aa.admin_role IN ('admin', 'super_admin')
          LIMIT 1
          `,
          [socket.userId]
        );

        if (adminCheck.rows.length === 0) {
          socket.emit(
            'error',
            'Administrator access has been revoked. Please reconnect.'
          );

          socket.disconnect(true);
          return;
        }

        isAdmin = true;
      }

      if (type === 'RIDE') {
        const result = await pool.query(
          'SELECT customer_id, driver_id FROM rides WHERE id = $1 LIMIT 1',
          [id]
        );

        if (result.rows.length) {
          const ride = result.rows[0];

          authorized =
            isAdmin ||
            Number(ride.customer_id) === socket.userId ||
            Number(ride.driver_id) === socket.userId;
        }
      } else {
        const result = await pool.query(
          'SELECT customer_id, rider_id FROM deliveries WHERE id = $1 LIMIT 1',
          [id]
        );

        if (result.rows.length) {
          const delivery = result.rows[0];

          authorized =
            isAdmin ||
            Number(delivery.customer_id) === socket.userId ||
            Number(delivery.rider_id) === socket.userId;
        }
      }

      if (!authorized) {
        console.warn(
          `[SECURITY-ALERT] Unauthorized room join blocked for User ${socket.userId} on ${type} #${id}`
        );

        return socket.emit(
          'error',
          'Access denied: You are not a party to this logistics contract.'
        );
      }

      const targetRoom = `${type}_ROOM_${id}`;
      await socket.join(targetRoom);

      console.log(
        `[REALTIME] Access Granted. User ${socket.userId} joined: ${targetRoom}`
      );
    } catch (err) {
      console.error('Tracking room authorization error:', err.message);

      socket.emit('error', 'Internal streaming gateway failure.');
    }
  });


  // Secure GPS Injection Protection: Verifies driver identity before broadcasting coordinates
  socket.on('stream_telemetry', async (payload) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return socket.emit('error', 'Malformed telemetry payload.');
    }

    const { trackingId, channelType, latitude, longitude } = payload;

    if (
      trackingId === undefined ||
      trackingId === null ||
      String(trackingId).trim() === '' ||
      typeof channelType !== 'string' ||
      typeof latitude === 'boolean' ||
      typeof longitude === 'boolean' ||
      latitude === null ||
      longitude === null ||
      latitude === '' ||
      longitude === ''
    ) {
      return socket.emit('error', 'Malformed telemetry payload.');
    }

    const id = Number(trackingId);
    const type = channelType.toUpperCase();
    const lat = Number(latitude);
    const lng = Number(longitude);

    if (
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      !['RIDE', 'DELIVERY'].includes(type) ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      return socket.emit('error', 'Invalid tracking ID or GPS coordinates.');
    }

    try {
      let verification;

      if (type === 'RIDE') {
        verification = await pool.query(
          `SELECT id, status
           FROM rides
           WHERE id = $1 AND driver_id = $2
           LIMIT 1`,
          [id, socket.userId]
        );
      } else {
        verification = await pool.query(
          `SELECT id, status
           FROM deliveries
           WHERE id = $1 AND rider_id = $2
           LIMIT 1`,
          [id, socket.userId]
        );
      }

      if (verification.rows.length === 0) {
        return socket.emit(
          'error',
          'Access denied: You are not the assigned driver or rider.'
        );
      }

      const status = String(verification.rows[0].status || '').toUpperCase();

      const terminalStatuses = new Set([
        'COMPLETED',
        'CANCELLED',
        'CANCELED',
        'DELIVERED'
      ]);

      if (terminalStatuses.has(status)) {
        return socket.emit(
          'error',
          'GPS updates are not allowed for a completed or cancelled job.'
        );
      }

      if (
        type === 'DELIVERY' &&
        !['PICKED_UP', 'IN_TRANSIT'].includes(status)
      ) {
        return socket.emit(
          'error',
          'GPS updates are allowed only after pickup and before delivery.'
        );
      }

      if (
        type === 'RIDE' &&
        ![
          'DRIVER_ASSIGNED',
          'DRIVER_ARRIVING',
          'DRIVER_ARRIVED',
          'IN_PROGRESS'
        ].includes(status)
      ) {
        return socket.emit(
          'error',
          'GPS updates are not allowed for this ride status.'
        );
      }

      const targetRoom = `${type}_ROOM_${id}`;

      io.to(targetRoom).emit('telemetry_updated', {
        trackingId: id,
        latitude: lat,
        longitude: lng,
        timestamp: new Date()
      });

      // Preserve the existing buffered telemetry persistence strategy.
      let session = ActiveTrackingSessions.get(targetRoom);

      if (!session) {
        session = { tick: 0 };
        ActiveTrackingSessions.set(targetRoom, session);
      }

      session.tick++;

      if (session.tick >= 15) {
        session.tick = 0;

        const targetTable = type === 'RIDE' ? 'ride_locations' : 'telemetries';
        const targetColumn = type === 'RIDE' ? 'ride_id' : 'delivery_id';

        await pool.query(
          `INSERT INTO ${targetTable} (${targetColumn}, latitude, longitude)
           VALUES ($1, $2, $3)`,
          [id, lat, lng]
        );
      }
    } catch (err) {
      console.error('[REALTIME-TELEMETRY-ERROR]', err.message);
      socket.emit('error', 'Unable to process GPS update.');
    }
  });

  socket.on('disconnect', () => {
    console.log(`[REALTIME-ENGINE] Closed mobile/web link channel: ${socket.id}`);
  });
});


// =========================================================
// ARTISAN / SERVICE PROVIDER DASHBOARD API
// Own-profile and booking-management endpoints.
// Only the authenticated provider can access their own records.
// =========================================================
const ARTISAN_DASHBOARD_ROLES = ['artisan', 'service_provider'];

app.get('/api/artisan/dashboard', authorizeRoles(...ARTISAN_DASHBOARD_ROLES), async (req, res) => {
  try {
    const profileResult = await pool.query(
      `SELECT id, user_id, service_type, hourly_rate, bio, is_available,
              latitude, longitude, created_at, updated_at
       FROM artisan_profiles WHERE user_id = $1`,
      [req.user.id]
    );
    const profile = profileResult.rows[0] || null;
    if (!profile) {
      return res.json({
        success: true,
        profile: null,
        stats: { total: 0, requested: 0, confirmed: 0, inProgress: 0, completed: 0 },
        bookings: []
      });
    }
    const bookingsResult = await pool.query(
      `SELECT b.id, b.customer_id, b.booking_date, b.time_slot, b.status,
              b.agreed_cost, b.payment_status, b.problem_description,
              b.created_at, b.updated_at, u.name AS customer_name, u.phone AS customer_phone
       FROM artisan_bookings b
       INNER JOIN users u ON u.id = b.customer_id
       WHERE b.artisan_id = $1
       ORDER BY b.booking_date DESC, b.created_at DESC
       LIMIT 200`,
      [profile.id]
    );
    const bookings = bookingsResult.rows;
    const count = status => bookings.filter(b => String(b.status).toUpperCase() === status).length;
    return res.json({
      success: true,
      profile,
      stats: {
        total: bookings.length,
        requested: count('REQUESTED'),
        confirmed: count('CONFIRMED'),
        inProgress: count('IN_PROGRESS'),
        completed: count('COMPLETED')
      },
      bookings
    });
  } catch (error) {
    console.error('[ARTISAN-DASHBOARD-ERROR]', error.message);
    return res.status(500).json({ success: false, message: 'Unable to load the service-provider dashboard.' });
  }
});

app.put('/api/artisan/profile', authorizeRoles(...ARTISAN_DASHBOARD_ROLES), async (req, res) => {
  const serviceType = String(req.body.serviceType || '').trim().toUpperCase();
  const bio = String(req.body.bio || '').trim();
  const hourlyRate = Number(req.body.hourlyRate);
  const isAvailable = req.body.isAvailable === true || req.body.isAvailable === 'true';
  const latitude = req.body.latitude === '' || req.body.latitude == null ? null : Number(req.body.latitude);
  const longitude = req.body.longitude === '' || req.body.longitude == null ? null : Number(req.body.longitude);

  if (!serviceType || serviceType.length > 100) {
    return res.status(422).json({ success: false, message: 'Enter a service category (up to 100 characters).' });
  }
  if (!Number.isFinite(hourlyRate) || hourlyRate < 0 || hourlyRate > 100000000) {
    return res.status(422).json({ success: false, message: 'Enter a valid non-negative service rate.' });
  }
  if (bio.length > 5000) {
    return res.status(422).json({ success: false, message: 'Profile description must be 5,000 characters or fewer.' });
  }
  if ((latitude !== null && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90)) ||
      (longitude !== null && (!Number.isFinite(longitude) || longitude < -180 || longitude > 180))) {
    return res.status(422).json({ success: false, message: 'Location coordinates are invalid.' });
  }
  if ((latitude === null) !== (longitude === null)) {
    return res.status(422).json({ success: false, message: 'Provide both latitude and longitude, or leave both blank.' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO artisan_profiles
         (user_id, service_type, hourly_rate, bio, is_available, latitude, longitude)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (user_id) DO UPDATE SET
         service_type = EXCLUDED.service_type,
         hourly_rate = EXCLUDED.hourly_rate,
         bio = EXCLUDED.bio,
         is_available = EXCLUDED.is_available,
         latitude = EXCLUDED.latitude,
         longitude = EXCLUDED.longitude,
         updated_at = CURRENT_TIMESTAMP
       RETURNING id, user_id, service_type, hourly_rate, bio, is_available,
                 latitude, longitude, created_at, updated_at`,
      [req.user.id, serviceType, hourlyRate, bio || null, isAvailable, latitude, longitude]
    );
    return res.json({ success: true, profile: result.rows[0] });
  } catch (error) {
    console.error('[ARTISAN-PROFILE-SAVE-ERROR]', error.message);
    return res.status(500).json({ success: false, message: 'Unable to save your service-provider profile.' });
  }
});

// CUSTOMER: Confirm satisfactory completion and release artisan escrow.
app.post(
  '/api/services/bookings/:id/confirm-completion',
  authorizeRoles('customer'),
  async (req, res) => {
    const bookingId = Number.parseInt(req.params.id, 10);

    if (!Number.isSafeInteger(bookingId) || bookingId <= 0) {
      return res.status(422).json({
        success: false,
        message: 'Invalid artisan booking ID.'
      });
    }

    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN');

      const bookingResult = await client.query(
        `SELECT ab.*, ap.user_id AS artisan_user_id
         FROM artisan_bookings ab
         INNER JOIN artisan_profiles ap
           ON ap.id = ab.artisan_id
         WHERE ab.id = $1
           AND ab.customer_id = $2
         FOR UPDATE OF ab`,
        [bookingId, req.user.id]
      );

      const booking = bookingResult.rows[0];

      if (!booking) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'Artisan booking was not found for this customer.'
        });
      }

      const escrowResult = await client.query(
        `SELECT *
         FROM artisan_booking_escrows
         WHERE booking_id = $1
           AND customer_id = $2
         FOR UPDATE`,
        [bookingId, req.user.id]
      );

      const escrow = escrowResult.rows[0];

      if (!escrow) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Artisan booking escrow was not found.'
        });
      }

      if (escrow.status === 'RELEASED') {
        if (
          booking.status !== 'COMPLETED' ||
          booking.payment_status !== 'PAID' ||
          !escrow.release_transaction_id ||
          !escrow.commission_transaction_id ||
          !escrow.customer_confirmed_at
        ) {
          throw new Error(
            'Released artisan escrow and booking payment status are inconsistent.'
          );
        }

        await client.query('COMMIT');
        return res.json({
          success: true,
          alreadyConfirmed: true,
          bookingId,
          escrowStatus: 'RELEASED',
          grossAmount: Number(escrow.gross_amount),
          artisanPayout: Number(escrow.artisan_net_amount),
          commission: Number(escrow.commission_amount),
          payoutTransactionId: escrow.release_transaction_id
        });
      }

      if (escrow.status === 'DISPUTED') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'This booking is disputed and cannot be released automatically.'
        });
      }

      if (
        escrow.status !== 'HELD' ||
        escrow.release_transaction_id ||
        escrow.commission_transaction_id
      ) {
        throw new Error('Artisan escrow is not available for release.');
      }

      if (
        booking.status !== 'COMPLETED' ||
        booking.payment_status !== 'ESCROW_HELD'
      ) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'The artisan must mark the booking completed before you can confirm it.'
        });
      }

      const gross = Number(escrow.gross_amount);
      const commission = Number(escrow.commission_amount);
      const artisanNet = Number(escrow.artisan_net_amount);
      const commissionRate = Number(escrow.commission_rate);
      const expectedAmounts = artisanBookingPaymentAmounts(gross, commissionRate);

      if (
        !Number.isFinite(gross) ||
        !Number.isFinite(commission) ||
        !Number.isFinite(artisanNet) ||
        !Number.isFinite(commissionRate) ||
        gross <= 0 ||
        commission < 0 ||
        artisanNet < 0 ||
        commissionRate < 0 ||
        commissionRate >= 1 ||
        Math.round((commission + artisanNet) * 100) !== Math.round(gross * 100) ||
        Math.round(gross * 100) !== Math.round(Number(booking.agreed_cost) * 100) ||
        Math.round(commission * 100) !== Math.round(expectedAmounts.commission * 100) ||
        Math.round(artisanNet * 100) !== Math.round(expectedAmounts.artisanNet * 100) ||
        Number(escrow.customer_id) !== Number(req.user.id) ||
        Number(escrow.artisan_profile_id) !== Number(booking.artisan_id) ||
        Number(escrow.artisan_user_id) !== Number(booking.artisan_user_id) ||
        Number(escrow.artisan_user_id) === Number(req.user.id)
      ) {
        throw new Error('Artisan escrow amounts or ownership failed validation.');
      }

      const artisanWallet = await ensureFagaWallet(
        client,
        escrow.artisan_user_id
      );

      const walletLock = await client.query(
        `SELECT id
         FROM wallets
         WHERE id = $1
         FOR UPDATE`,
        [artisanWallet.id]
      );

      if (!walletLock.rows.length) {
        throw new Error('Artisan wallet could not be locked.');
      }

      await client.query(
        `UPDATE wallets
         SET balance = balance + $1,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [artisanNet, artisanWallet.id]
      );

      const payoutTransaction = await client.query(
        `INSERT INTO transactions (
           wallet_id,
           amount,
           type,
           status,
           description,
           payment_provider,
           payment_reference
         )
         VALUES ($1, $2, 'ARTISAN_BOOKING_PAYOUT', 'COMPLETED',
                 $3, 'internal', $4)
         RETURNING id`,
        [
          artisanWallet.id,
          artisanNet,
          `Artisan payout for booking #${bookingId}`,
          `${escrow.payment_reference}-artisan-payout`
        ]
      );

      const commissionTransaction = await client.query(
        `INSERT INTO transactions (
           wallet_id,
           amount,
           type,
           status,
           description,
           payment_provider,
           payment_reference
         )
         VALUES (NULL, $1, 'ARTISAN_COMMISSION', 'COMPLETED',
                 $2, 'internal', $3)
         RETURNING id`,
        [
          commission,
          `FAGA ${(commissionRate * 100).toFixed(4)}% commission for artisan booking #${bookingId}`,
          `${escrow.payment_reference}-artisan-commission`
        ]
      );

      const escrowUpdate = await client.query(
        `UPDATE artisan_booking_escrows
         SET status = 'RELEASED',
             customer_confirmed_at = CURRENT_TIMESTAMP,
             release_transaction_id = $1,
             commission_transaction_id = $2,
             released_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3
           AND status = 'HELD'
           AND release_transaction_id IS NULL
           AND commission_transaction_id IS NULL
         RETURNING id`,
        [
          payoutTransaction.rows[0].id,
          commissionTransaction.rows[0].id,
          escrow.id
        ]
      );

      if (!escrowUpdate.rows.length) {
        throw new Error('Artisan escrow release could not be confirmed.');
      }

      const bookingUpdate = await client.query(
        `UPDATE artisan_bookings
         SET payment_status = 'PAID',
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
           AND customer_id = $2
           AND status = 'COMPLETED'
           AND payment_status = 'ESCROW_HELD'
         RETURNING id`,
        [bookingId, req.user.id]
      );

      if (!bookingUpdate.rows.length) {
        throw new Error('Artisan booking payment status could not be finalized.');
      }

      await client.query('COMMIT');

      return res.json({
        success: true,
        message: 'Completion confirmed. Artisan escrow released successfully.',
        bookingId,
        bookingStatus: 'COMPLETED',
        paymentStatus: 'PAID',
        escrowStatus: 'RELEASED',
        grossAmount: gross,
        artisanPayout: artisanNet,
        commission,
        payoutTransactionId: payoutTransaction.rows[0].id,
        commissionTransactionId: commissionTransaction.rows[0].id
      });
    } catch (error) {
      if (client) {
        await client.query('ROLLBACK').catch(() => {});
      }

      console.error('[ARTISAN-ESCROW-RELEASE-ERROR]', error.message);

      return res.status(500).json({
        success: false,
        message: 'Unable to confirm artisan booking completion.'
      });
    } finally {
      if (client) client.release();
    }
  }
);

// CUSTOMER: Dispute an artisan booking and freeze its held escrow.
app.post(
  '/api/services/bookings/:id/dispute',
  authorizeRoles('customer'),
  async (req, res) => {
    const bookingId = Number.parseInt(req.params.id, 10);
    const reason = String(req.body?.reason || '').trim();

    if (!Number.isSafeInteger(bookingId) || bookingId <= 0) {
      return res.status(422).json({
        success: false,
        message: 'Invalid artisan booking ID.'
      });
    }

    if (!reason || reason.length > 2000) {
      return res.status(422).json({
        success: false,
        message: 'A dispute reason of 1 to 2000 characters is required.'
      });
    }

    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN');

      const bookingResult = await client.query(
        `SELECT id, status, payment_status
         FROM artisan_bookings
         WHERE id = $1
           AND customer_id = $2
         FOR UPDATE`,
        [bookingId, req.user.id]
      );

      const booking = bookingResult.rows[0];

      if (!booking) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'Artisan booking was not found for this customer.'
        });
      }

      const escrowResult = await client.query(
        `SELECT id, status
         FROM artisan_booking_escrows
         WHERE booking_id = $1
           AND customer_id = $2
         FOR UPDATE`,
        [bookingId, req.user.id]
      );

      const escrow = escrowResult.rows[0];

      if (!escrow) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'No artisan escrow exists for this booking.'
        });
      }

      if (escrow.status === 'DISPUTED') {
        await client.query('COMMIT');
        return res.json({
          success: true,
          alreadyDisputed: true,
          bookingId,
          escrowStatus: 'DISPUTED'
        });
      }

      if (escrow.status !== 'HELD' || booking.payment_status !== 'ESCROW_HELD') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Only funds still held in escrow can be disputed.'
        });
      }

      const disputeUpdate = await client.query(
        `UPDATE artisan_booking_escrows
         SET status = 'DISPUTED',
             dispute_reason = $1,
             disputed_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2
           AND status = 'HELD'
         RETURNING id`,
        [reason, escrow.id]
      );

      if (!disputeUpdate.rows.length) {
        throw new Error('Artisan escrow dispute could not be recorded.');
      }

      await client.query('COMMIT');

      return res.json({
        success: true,
        message: 'Dispute recorded. Artisan escrow is frozen pending review.',
        bookingId,
        escrowStatus: 'DISPUTED'
      });
    } catch (error) {
      if (client) {
        await client.query('ROLLBACK').catch(() => {});
      }

      console.error('[ARTISAN-ESCROW-DISPUTE-ERROR]', error.message);

      return res.status(500).json({
        success: false,
        message: 'Unable to record the artisan booking dispute.'
      });
    } finally {
      if (client) client.release();
    }
  }
);

// ARTISAN: Update booking status without bypassing escrow controls.
app.patch(
  '/api/artisan/bookings/:id/status',
  authorizeRoles(...ARTISAN_DASHBOARD_ROLES),
  async (req, res) => {
    const bookingId = Number.parseInt(req.params.id, 10);
    const nextStatus = String(req.body?.status || '').trim().toUpperCase();

    const allowedTransitions = {
      REQUESTED: ['CONFIRMED', 'CANCELLED'],
      CONFIRMED: ['IN_PROGRESS', 'CANCELLED'],
      IN_PROGRESS: ['COMPLETED']
    };

    if (!Number.isSafeInteger(bookingId) || bookingId <= 0) {
      return res.status(422).json({
        success: false,
        message: 'Invalid booking ID.'
      });
    }

    if (!['CONFIRMED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(nextStatus)) {
      return res.status(422).json({
        success: false,
        message: 'Unsupported booking status.'
      });
    }

    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN');

      const profileResult = await client.query(
        'SELECT id FROM artisan_profiles WHERE user_id = $1',
        [req.user.id]
      );
      const profile = profileResult.rows[0];

      if (!profile) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Complete your provider profile first.'
        });
      }

      const currentResult = await client.query(
        `SELECT id, status, payment_status
         FROM artisan_bookings
         WHERE id = $1
           AND artisan_id = $2
         FOR UPDATE`,
        [bookingId, profile.id]
      );

      const current = currentResult.rows[0];

      if (!current) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          success: false,
          message: 'Booking not found for this provider.'
        });
      }

      if (!(allowedTransitions[String(current.status).toUpperCase()] || []).includes(nextStatus)) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: `Cannot change booking from ${current.status} to ${nextStatus}.`
        });
      }

      if (
        nextStatus === 'CANCELLED' &&
        ['ESCROW_HELD', 'PAID'].includes(String(current.payment_status).toUpperCase())
      ) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'A paid booking cannot be cancelled through this status route. Use the dispute and refund review process.'
        });
      }

      if (
        ['IN_PROGRESS', 'COMPLETED'].includes(nextStatus) &&
        current.payment_status !== 'ESCROW_HELD'
      ) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          success: false,
          message: 'Payment must be verified and held in escrow before work can progress.'
        });
      }

      if (['IN_PROGRESS', 'COMPLETED'].includes(nextStatus)) {
        const escrowResult = await client.query(
          `SELECT status
           FROM artisan_booking_escrows
           WHERE booking_id = $1
           FOR UPDATE`,
          [bookingId]
        );

        if (!escrowResult.rows.length || escrowResult.rows[0].status !== 'HELD') {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: 'This booking escrow is not active. Work cannot progress while payment is disputed or unavailable.'
          });
        }
      }

      const updated = await client.query(
        `UPDATE artisan_bookings
         SET status = $1,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2
           AND artisan_id = $3
           AND status = $4
         RETURNING id, status, payment_status, updated_at`,
        [nextStatus, bookingId, profile.id, current.status]
      );

      if (!updated.rows.length) {
        throw new Error('Artisan booking status update lost its concurrency check.');
      }

      await client.query('COMMIT');
      return res.json({
        success: true,
        booking: updated.rows[0]
      });
    } catch (error) {
      if (client) {
        await client.query('ROLLBACK').catch(() => {});
      }

      console.error('[ARTISAN-BOOKING-STATUS-ERROR]', error.message);

      return res.status(500).json({
        success: false,
        message: 'Unable to update booking status.'
      });
    } finally {
      if (client) client.release();
    }
  }
);


async function startServer() {
  try {
    await startDatabase();

    server.listen(PORT, () => {
      console.log(
        `FAGA API and Socket.IO listening on port ${PORT}`
      );
    });
  } catch (error) {
    console.error('FAGA server startup failed:', error);
    process.exit(1);
  }
}

startServer();

function authorizeRoles(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required.'
      });
    }

    const role = String(req.user.role || '').toLowerCase();

    const normalizedAllowedRoles = allowedRoles.map(
      allowedRole => String(allowedRole).toLowerCase()
    );

    // Defense in depth: administrator accounts must remain active
    // and must have a matching administrator record.
    if (['admin', 'super_admin'].includes(role)) {
      const validAdminRecord =
        req.user.admin_account_active === true &&
        String(req.user.admin_account_role || '').toLowerCase() === role;

      if (!validAdminRecord) {
        return res.status(403).json({
          success: false,
          message: 'Administrator account is inactive or unauthorized.'
        });
      }
    }

    // Super Admin inherits ordinary Admin permissions.
    const roleAllowed =
      normalizedAllowedRoles.includes(role) ||
      (
        role === 'super_admin' &&
        normalizedAllowedRoles.includes('admin')
      );

    if (!roleAllowed) {
      return res.status(403).json({
        success: false,
        message: 'You are not authorized for this action.'
      });
    }

    return next();
  };
}
