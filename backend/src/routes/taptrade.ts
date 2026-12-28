// @ts-ignore - Module resolution in sandbox environment
import { Router } from 'express';
// @ts-ignore - Module resolution in sandbox environment
import bcrypt from 'bcryptjs';
// @ts-ignore - Module resolution in sandbox environment
import multer from 'multer';
// @ts-ignore - Module resolution in sandbox environment
import { z } from 'zod';
import supabase from '../services/supabaseClient';
import { ok } from '../utils/respond';
import { requireAuth, signUserToken } from '../utils/jwt';
import { logger } from '../utils/logger';
import { uploadImageToStorage, deleteImageFromStorage, isStorageUrl } from '../utils/imageUpload';
import {
  sendMatchNotification,
  sendMessageNotification,
  sendTradeCompletedNotification,
  sendTradeConfirmationNeededNotification
} from '../services/pushNotificationService';
import * as unoSendService from '../services/unoSendService';
import * as admin from 'firebase-admin';
// @ts-ignore - Module resolution in sandbox environment
import type { Request, Response } from 'express';

// Extend Request type with userId
// @ts-ignore - Module augmentation in sandbox environment
declare module 'express-serve-static-core' {
  interface Request {
    userId?: string;
  }
}

// Type alias for multer file
type MulterFile = {
  fieldname: string;
  originalname: string;
  encoding: string;
  mimetype: string;
  buffer: any; // Buffer type - using any to avoid @types/node dependency in linter
  size: number;
};

const router = Router();
const lastSeenWrite = new Map<string, number>();
const SEEN_WRITE_EVERY_MS = 60 * 60 * 1000;

router.use((req: Request, res: Response, next) => {
  res.on('finish', () => {
    const id = uid(req);                       // set by requireAuth; empty for public routes
    if (!id || res.statusCode >= 400) return;
    const now = Date.now();
    if (now - (lastSeenWrite.get(id) ?? 0) < SEEN_WRITE_EVERY_MS) return;
    lastSeenWrite.set(id, now);
    markUserActive(id).catch((err) => console.error('[Activity] failed:', err?.message));
  });
  next();
});

async function markUserActive(userId: string): Promise<void> {
  await supabase.from('users').update({ last_active_at: new Date().toISOString() }).eq('id', userId);

  // 'inactive' is only ever set by the inactivity job, so it is safe to undo here
  const { data } = await supabase
    .from('products')
    .update({ status: 'active' })
    .eq('user_id', userId)
    .eq('status', 'inactive')
    .select('id');
  if (data?.length) console.log(`[Activity] reactivated ${data.length} product(s) for user=${userId}`);
}
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fieldSize: 50 * 1024 * 1024, // 50MB for fields (to handle large base64 image arrays)
    fileSize: 10 * 1024 * 1024, // 10MB per file
    fields: 50, // Maximum number of non-file fields
    files: 20, // Maximum number of file fields
  }
});

// ---------- Helpers ----------
function uid(req: Request): string {
  return String((req as any).userId || '');
}

async function blockedUserIds(userId: string): Promise<Set<string>> {
  const ids = new Set<string>();
  if (!userId) return ids;
  const { data, error } = await supabase
    .from('user_blocks')
    .select('blocker_id, blocked_id')
    .or(`blocker_id.eq.${userId},blocked_id.eq.${userId}`);
  if (error) {
    // Table missing (before migration 001) or a hiccup: hide nobody rather than break the app
    console.warn('[Safety] blockedUserIds failed:', error.message);
    return ids;
  }
  for (const row of data || []) {
    ids.add(String(row.blocker_id === userId ? row.blocked_id : row.blocker_id));
  }
  return ids;
}

async function fetchUserById(userId: string) {
  const { data, error } = await supabase
    .from('users')
    .select('*')
    .eq('id', userId)
    .maybeSingle();
  return { data, error };
}

// ---------- Firebase ID tokens (Phase E) ----------
// Old Flutter apps send no Firebase token. LEGACY_AUTH=true (production only, during the switch)
// keeps them working; without it the server requires a verified token.
const LEGACY_AUTH = ((globalThis as any).process?.env?.LEGACY_AUTH ?? '') === 'true';

type FirebaseIdentity = { uid: string; email?: string; emailVerified: boolean; phone?: string };

/** Verifies a Firebase ID token; null if it's missing, expired or forged. */
async function verifyFirebaseToken(idToken?: string | null): Promise<FirebaseIdentity | null> {
  if (!idToken) return null;
  try {
    const t = await admin.auth().verifyIdToken(idToken);
    return { uid: t.uid, email: t.email, emailVerified: t.email_verified === true, phone: t.phone_number };
  } catch (e: any) {
    console.warn('[Auth] invalid Firebase token:', e?.code || e?.message);
    return null;
  }
}

/** E2: never send the password hash to the app; say whether a password exists instead. */
function publicUser(user: any) {
  if (!user) return user;
  const { password_hash, ...rest } = user;
  return { ...rest, has_password: !!password_hash };
}

// ---------- Auth / User ----------
const registerBody = z.object({
  email: z.string().email().optional().or(z.literal('')),
  username: z.string().min(1),
  password: z.string().min(6),
  contact: z.string().optional().or(z.literal('')),
  country_code: z.string().optional().or(z.literal('')),
  full_name: z.string().optional().or(z.literal('')),
  phone_verified: z.boolean().optional(),
  email_verified: z.boolean().optional(),
  id_token: z.string().optional()
});

router.post('/api/user/register/', async (req: Request, res: Response) => {
  const parsed = registerBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Invalid payload', errors: parsed.error.flatten() });

  let { email, username, password, contact, country_code, full_name, phone_verified, email_verified, id_token } = parsed.data;

  // E1b: the phone must be proven by a Firebase phone token (old apps only while LEGACY_AUTH=true)
  let verifiedPhoneDigits: string | null = null;
  if (id_token) {
    const who = await verifyFirebaseToken(id_token);
    if (!who?.phone) {
      return res.status(400).json({ success: false, message: 'Phone verification expired. Please verify your phone again.' });
    }
    verifiedPhoneDigits = who.phone.replace(/\D/g, '');
    phone_verified = true;
    email_verified = false;                      // email isn't verified in this flow
  } else if (!LEGACY_AUTH) {
    return res.status(400).json({ success: false, message: 'Please update TapTrade to create an account.' });
  }

  // Require phone verification for new registration flow
  if (!phone_verified) {
    return res.status(400).json({
      success: false,
      message: 'Phone verification is required. Please verify your phone number before registration.'
    });
  }

  // Parse phone number if it starts with + (full format like +966555555555)
  if (contact && contact.startsWith('+')) {
    const digitsOnly = contact.replace(/\D/g, '');
    if (digitsOnly.length > 9) {
      // Extract country code (all digits except last 9)
      country_code = digitsOnly.substring(0, digitsOnly.length - 9);
      // Extract phone number (last 9 digits)
      contact = digitsOnly.substring(digitsOnly.length - 9);
      console.log(`[Registration] Parsed phone: +${contact} -> country_code: ${country_code}, contact: ${contact}`);
    }
  }

  // Check if phone number already exists
  if (contact && country_code) {
    const { data: existingUser } = await supabase
      .from('users')
      .select('id, username')
      .eq('contact', contact)
      .eq('country_code', country_code)
      .maybeSingle();

    if (existingUser) {
      console.log(`[Registration] Phone number already registered: +${country_code}${contact}`);
      return res.status(400).json({
        success: false,
        message: 'This phone number is already registered. Please use a different number or login.',
      });
    }
  }

    if (verifiedPhoneDigits && verifiedPhoneDigits !== `${country_code || '966'}${contact}`) {
    return res.status(400).json({ success: false, message: 'The verified phone number does not match.' });
  }


  // Prevent duplicate accounts vs. social/email logins
  if (email) {
    const { data: existingEmail } = await supabase
      .from('users')
      .select('id, social_provider')
      .ilike('email', email)
      .maybeSingle();

    if (existingEmail) {
      const hint = existingEmail.social_provider === 'google'
        ? 'Please sign in with Google.'
        : existingEmail.social_provider === 'apple'
        ? 'Please sign in with Apple.'
        : 'Please log in instead.';
      return res.status(400).json({
        success: false,
        message: `This email is already registered. ${hint}`,
      });
    }
  }


  const password_hash = bcrypt.hashSync(password, 10);

  // Try to insert into existing Supabase table
  const { data: user, error } = await supabase
    .from('users')
    .insert({
      email: email || null,
      username,
      contact: contact || null,
      country_code: country_code || '966', // Default to Saudi Arabia if not provided
      full_name: full_name || null,
      password_hash,
      is_active: true,
      is_admin: false,
      is_registered: true,
      is_deleted: false,
      user_type: 'user',
      is_profile_completed: false,
      phone_verified: phone_verified || false,
      email_verified: email_verified || false,
    })
    .select('*')
    .maybeSingle();

  if (error || !user) {
    await logger.error('User registration failed', undefined, {
      error: (error as any)?.message || 'unknown',
      username
    });
    return res.status(500).json({ success: false, message: 'Failed to register', error: (error as any)?.message || 'unknown' });
  }

  const token = signUserToken({ sub: String(user.id), username: user.username });
  await logger.success('New user registered', String(user.id), { username: user.username });
  return res.status(201).json({ success: true, message: 'Registered', token, data: publicUser(user) });
});

// ---------- Email OTP System ----------
// In-memory OTP storage (for production, use Redis or database)
const otpStore: Map<string, { otp: string; expiresAt: number; attempts: number }> = new Map();

// Generate a 6-digit OTP
function generateOtp(): string {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

// Clean up expired OTPs periodically
setInterval(() => {
  const now = Date.now();
  for (const [email, data] of otpStore.entries()) {
    if (data.expiresAt < now) {
      otpStore.delete(email);
    }
  }
}, 60000); // Clean every minute

// Send OTP to email
router.post('/api/email/send-otp/', async (req: Request, res: Response) => {
  try {
    const { email } = req.body;

    if (!email || typeof email !== 'string') {
      return res.status(400).json({ success: false, message: 'Email is required' });
    }

    // Validate email format
    const emailRegex = /^[\w-\.]+@([\w-]+\.)+[\w-]{2,4}$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ success: false, message: 'Invalid email format' });
    }

    // Check rate limiting (max 3 OTPs per 5 minutes)
    const existingOtp = otpStore.get(email.toLowerCase());
    if (existingOtp && existingOtp.attempts >= 3) {
      const remainingTime = Math.ceil((existingOtp.expiresAt - Date.now()) / 1000);
      if (remainingTime > 0) {
        return res.status(429).json({
          success: false,
          message: `Too many attempts. Please wait ${remainingTime} seconds.`
        });
      }
    }

    // Generate OTP
    const otp = generateOtp();
    const expiresAt = Date.now() + 5 * 60 * 1000; // 5 minutes

    // Store OTP
    otpStore.set(email.toLowerCase(), {
      otp,
      expiresAt,
      attempts: (existingOtp?.attempts || 0) + 1,
    });

    // TODO: In production, send actual email using nodemailer or similar
    // For now, log the OTP (in development) and simulate email sent
    console.log(`[Email OTP] Sending OTP ${otp} to ${email}`);
    await logger.info('Email OTP sent', undefined, { email, otp_preview: `${otp.substring(0, 2)}****` });

    // In development mode, include the OTP in response for testing
    // REMOVE THIS IN PRODUCTION!
    const isDevelopment = process.env.NODE_ENV !== 'production';

    return res.json({
      success: true,
      message: 'OTP sent to your email',
      ...(isDevelopment && { otp }) // Only include OTP in development
    });
  } catch (error: any) {
    await logger.error('Failed to send email OTP', undefined, { error: error?.message });
    return res.status(500).json({ success: false, message: 'Failed to send OTP' });
  }
});

// Verify email OTP
router.post('/api/email/verify-otp/', async (req: Request, res: Response) => {
  try {
    const { email, otp } = req.body;

    if (!email || !otp) {
      return res.status(400).json({ success: false, message: 'Email and OTP are required' });
    }

    const storedData = otpStore.get(email.toLowerCase());

    if (!storedData) {
      return res.status(400).json({ success: false, message: 'OTP expired or not found. Please request a new one.' });
    }

    if (storedData.expiresAt < Date.now()) {
      otpStore.delete(email.toLowerCase());
      return res.status(400).json({ success: false, message: 'OTP has expired. Please request a new one.' });
    }

    if (storedData.otp !== otp) {
      return res.status(400).json({ success: false, message: 'Invalid OTP. Please try again.' });
    }

    // OTP verified - delete it
    otpStore.delete(email.toLowerCase());

    await logger.success('Email OTP verified', undefined, { email });

    return res.json({
      success: true,
      message: 'Email verified successfully',
      email_verified: true
    });
  } catch (error: any) {
    await logger.error('Failed to verify email OTP', undefined, { error: error?.message });
    return res.status(500).json({ success: false, message: 'Failed to verify OTP' });
  }
});

// ---------- SMS OTP System (UnoSend with Firebase fallback) ----------
// In-memory SMS verification storage
interface SmsVerificationSession {
  phone: string;
  verification_id: string;
  provider: 'unosend' | 'firebase';
  expiresAt: number;
  attempts: number;
  sentAt: number;
}

const smsVerificationStore: Map<string, SmsVerificationSession> = new Map();

// Clean up expired SMS verification sessions periodically
setInterval(() => {
  const now = Date.now();
  for (const [phone, session] of smsVerificationStore.entries()) {
    if (session.expiresAt < now) {
      smsVerificationStore.delete(phone);
    }
  }
}, 60000); // Clean every minute

// ==================== Password Reset Session Management ====================

interface PasswordResetSession {
  phone: string;
  resetToken: string;
  verifiedAt: number;
  expiresAt: number; // 15 minutes from verification
  used: boolean;
}

const passwordResetSessions = new Map<string, PasswordResetSession>();

// Cleanup expired reset sessions every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [token, session] of passwordResetSessions.entries()) {
    if (session.expiresAt < now || session.used) {
      passwordResetSessions.delete(token);
    }
  }
}, 5 * 60 * 1000);

// Password reset rate limiting (3 attempts per 10 minutes per phone)
interface ForgotPasswordAttempt {
  count: number;
  resetAt: number;
}

const forgotPasswordAttempts = new Map<string, ForgotPasswordAttempt>();

function checkForgotPasswordRateLimit(phone: string): boolean {
  const now = Date.now();
  const record = forgotPasswordAttempts.get(phone);

  if (!record || record.resetAt < now) {
    forgotPasswordAttempts.set(phone, { count: 1, resetAt: now + 10 * 60 * 1000 });
    return true;
  }

  if (record.count >= 3) {
    return false; // Rate limit exceeded
  }

  record.count++;
  return true;
}

// Cleanup expired rate limit records every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [phone, record] of forgotPasswordAttempts.entries()) {
    if (record.resetAt < now) {
      forgotPasswordAttempts.delete(phone);
    }
  }
}, 5 * 60 * 1000);

// ==================== SMS OTP Endpoints ====================

router.post('/api/sms/send-otp/', async (req: Request, res: Response) => {
  try {
    const { phone } = req.body;

    if (!phone || typeof phone !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'Phone number is required'
      });
    }

    // Validate phone format (E.164)
    if (!phone.match(/^\+[1-9]\d{1,14}$/)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid phone number format. Please use E.164 format (e.g., +14155551234)'
      });
    }

    // Firebase-only: OTP is sent client-side via Firebase Auth.
    // Always direct the app to use Firebase (no UnoSend attempt).
    await logger.info('SMS OTP requested — directing client to Firebase', undefined, { phone });

    return res.status(503).json({
      success: false,
      message: 'Use Firebase phone verification',
      fallback_needed: true,
      provider: 'firebase'
    });

  } catch (error: any) {
    await logger.error('Failed to process OTP request', undefined, { error: error?.message });
    return res.status(500).json({
      success: false,
      message: 'Failed to send OTP',
      fallback_needed: true
    });
  }
});

// Verify SMS OTP
router.post('/api/sms/verify-otp/', async (req: Request, res: Response) => {
  try {
    const { phone, code, verification_id } = req.body;

    if (!phone || !code) {
      return res.status(400).json({
        success: false,
        message: 'Phone number and OTP code are required'
      });
    }

    // Validate phone format
    if (!phone.match(/^\+[1-9]\d{1,14}$/)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid phone number format'
      });
    }

    // Validate OTP code (6 digits)
    if (!code.match(/^\d{6}$/)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid OTP code. Please enter a 6-digit code.'
      });
    }

    const session = smsVerificationStore.get(phone);

    if (!session) {
      return res.status(400).json({
        success: false,
        message: 'Verification session not found. Please request a new OTP.'
      });
    }

    if (session.expiresAt < Date.now()) {
      smsVerificationStore.delete(phone);
      return res.status(400).json({
        success: false,
        message: 'OTP has expired. Please request a new one.'
      });
    }

    // Only verify via UnoSend if it was sent via UnoSend
    if (session.provider === 'unosend') {
      await logger.info('Verifying SMS OTP via UnoSend', undefined, { phone });

      const verifyResult = await unoSendService.verifyOtp(phone, code);

      if (verifyResult.success) {
        // OTP verified - delete session
        smsVerificationStore.delete(phone);

        await logger.success('SMS OTP verified via UnoSend', undefined, { phone });

        return res.json({
          success: true,
          message: 'Phone verified successfully',
          phone_verified: true,
          provider: 'unosend'
        });
      } else {
        await logger.warning('SMS OTP verification failed', undefined, {
          phone,
          error: verifyResult.error
        });

        return res.status(400).json({
          success: false,
          message: verifyResult.error || 'Invalid OTP code',
          attempts_remaining: verifyResult.attempts_remaining,
          provider: 'unosend'
        });
      }
    } else {
      // Firebase verification should be handled on frontend
      // This endpoint is only for UnoSend verification
      return res.status(400).json({
        success: false,
        message: 'This verification session uses Firebase. Please verify on the client side.',
        provider: session.provider
      });
    }

  } catch (error: any) {
    await logger.error('Failed to verify SMS OTP', undefined, { error: error?.message });
    return res.status(500).json({
      success: false,
      message: 'Failed to verify OTP'
    });
  }
});

// ==================== Password Reset Endpoints ====================

// Helper function to parse phone number into country_code and contact
function parsePhoneNumber(fullPhone: string): { countryCode: string; contact: string } | null {
  // Validate E.164 format
  if (!fullPhone.match(/^\+[1-9]\d{1,14}$/)) {
    return null;
  }

  // Remove + prefix
  const digits = fullPhone.substring(1);

  // Try common country code patterns
  // Saudi Arabia: +966
  if (digits.startsWith('966')) {
    return { countryCode: '966', contact: digits.substring(3) };
  }
  // UAE: +971
  if (digits.startsWith('971')) {
    return { countryCode: '971', contact: digits.substring(3) };
  }
  // Egypt: +20
  if (digits.startsWith('20')) {
    return { countryCode: '20', contact: digits.substring(2) };
  }
  // Default: try 1-3 digit country codes
  for (let len = 1; len <= 3; len++) {
    const code = digits.substring(0, len);
    const number = digits.substring(len);
    if (number.length >= 7) { // Minimum valid phone number length
      return { countryCode: code, contact: number };
    }
  }

  return null;
}

// Step 1: Initiate password reset (client verifies phone via Firebase SMS)
router.post('/api/user/forgot-password/', async (req: Request, res: Response) => {
  try {
    const { phone } = req.body;

    if (!phone || typeof phone !== 'string') {
      return res.status(400).json({ success: false, message: 'Phone number is required' });
    }

    if (!phone.match(/^\+[1-9]\d{1,14}$/)) {
      return res.status(400).json({ success: false, message: 'Invalid phone number format. Please use E.164 format (e.g., +966555555555)' });
    }

    if (!checkForgotPasswordRateLimit(phone)) {
      await logger.warning('Password reset rate limit exceeded', undefined, { phone });
      return res.status(429).json({ success: false, message: 'Too many password reset attempts. Please try again in 10 minutes.' });
    }

    const parsed = parsePhoneNumber(phone);
    if (!parsed) {
      return res.status(400).json({ success: false, message: 'Invalid phone number format' });
    }

    const { data: user } = await supabase
      .from('users')
      .select('id')
      .eq('country_code', parsed.countryCode)
      .eq('contact', parsed.contact)
      .maybeSingle();

    await logger.info('Password reset initiated', user?.id, { phone });

    // The client app sends the SMS OTP itself via Firebase Phone Auth,
    // then calls /api/user/verify-reset-otp/ with the Firebase ID token.
    return res.json({
      success: true,
      message: 'If this phone number is registered, you will receive a verification code.',
      verification_id: 'firebase',
      provider: 'firebase',
      expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString()
    });
  } catch (error: any) {
    await logger.error('Failed to initiate password reset', undefined, { error: error?.message });
    return res.status(500).json({ success: false, message: 'Failed to process password reset request' });
  }
});

// Step 2: Verify Firebase-verified phone (ID token) and generate reset token
router.post('/api/user/verify-reset-otp/', async (req: Request, res: Response) => {
  try {
    const { phone, firebase_id_token } = req.body;

    if (!phone || !firebase_id_token) {
      return res.status(400).json({ success: false, message: 'Phone number and firebase_id_token are required' });
    }

    const apiKey = process.env.FIREBASE_WEB_API_KEY;
    if (!apiKey) {
      await logger.error('FIREBASE_WEB_API_KEY is not configured', undefined, {});
      return res.status(500).json({ success: false, message: 'Password reset is temporarily unavailable' });
    }

    // Verify the Firebase ID token and confirm which phone number it belongs to
    let fbPhone: string | null = null;
    try {
      const fbResp = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: firebase_id_token })
      });
      const fbData: any = await fbResp.json();
      if (fbResp.ok && fbData?.users?.length) {
        fbPhone = fbData.users[0].phoneNumber || null;
      }
    } catch (fbError: any) {
      await logger.error('Firebase token verification failed', undefined, { error: fbError?.message });
    }

    if (!fbPhone) {
      return res.status(401).json({ success: false, message: 'Invalid or expired verification. Please request a new code.' });
    }

    if (fbPhone !== phone) {
      await logger.warning('Password reset phone mismatch', undefined, { phone, fbPhone });
      return res.status(401).json({ success: false, message: 'Phone verification mismatch. Please try again.' });
    }

    const parsed = parsePhoneNumber(phone);
    if (!parsed) {
      return res.status(400).json({ success: false, message: 'Invalid phone number format' });
    }

    const { data: user, error: userError } = await supabase
      .from('users')
      .select('id')
      .eq('country_code', parsed.countryCode)
      .eq('contact', parsed.contact)
      .maybeSingle();

    if (userError || !user) {
      return res.status(404).json({ success: false, message: 'No account found for this phone number' });
    }

    const resetToken = crypto.randomUUID();
    const expiresAt = Date.now() + 15 * 60 * 1000; // 15 minutes

    passwordResetSessions.set(resetToken, {
      phone,
      resetToken,
      verifiedAt: Date.now(),
      expiresAt,
      used: false
    });

    await logger.info('Password reset phone verified via Firebase', user.id, { phone });

    return res.json({
      success: true,
      message: 'Phone verified. You can now reset your password.',
      reset_token: resetToken,
      expires_at: new Date(expiresAt).toISOString()
    });
  } catch (error: any) {
    await logger.error('Failed to verify password reset', undefined, { error: error?.message });
    return res.status(500).json({ success: false, message: 'Failed to verify OTP' });
  }
});

// Step 3: Reset password with verified token
const resetPasswordBody = z.object({
  reset_token: z.string().uuid(),
  new_password: z.string().min(6, 'Password must be at least 6 characters'),
});

router.post('/api/user/reset-password/', async (req: Request, res: Response) => {
  try {
    const parsed = resetPasswordBody.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: 'Invalid request',
        errors: parsed.error.flatten()
      });
    }

    const { reset_token, new_password } = parsed.data;

    // Get reset session
    const session = passwordResetSessions.get(reset_token);

    if (!session) {
      return res.status(400).json({
        success: false,
        message: 'Invalid or expired reset token. Please start the password reset process again.'
      });
    }

    // Check if expired
    if (session.expiresAt < Date.now()) {
      passwordResetSessions.delete(reset_token);
      return res.status(400).json({
        success: false,
        message: 'Reset token has expired. Please start the password reset process again.'
      });
    }

    // Check if already used
    if (session.used) {
      passwordResetSessions.delete(reset_token);
      return res.status(400).json({
        success: false,
        message: 'This reset token has already been used. Please start a new password reset if needed.'
      });
    }

    // Parse phone number to get user
    const parsed_phone = parsePhoneNumber(session.phone);
    if (!parsed_phone) {
      return res.status(400).json({
        success: false,
        message: 'Invalid session data'
      });
    }

    const { data: user, error: userError } = await supabase
      .from('users')
      .select('id, username')
      .eq('country_code', parsed_phone.countryCode)
      .eq('contact', parsed_phone.contact)
      .maybeSingle();

    if (userError || !user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Hash new password
    const hashedPassword = await bcrypt.hash(new_password, 10);

    // Update password in database
    const { error: updateError } = await supabase
      .from('users')
      .update({ password_hash: hashedPassword })
      .eq('id', user.id);

    if (updateError) {
      await logger.error('Failed to update password', user.id, { error: updateError.message });
      return res.status(500).json({
        success: false,
        message: 'Failed to update password'
      });
    }

    // Mark token as used and delete
    session.used = true;
    passwordResetSessions.delete(reset_token);

    await logger.success('Password reset completed', user.id, { phone: session.phone });

    return res.json({
      success: true,
      message: 'Password reset successfully. You can now log in with your new password.'
    });

  } catch (error: any) {
    await logger.error('Failed to reset password', undefined, { error: error?.message });
    return res.status(500).json({
      success: false,
      message: 'Failed to reset password'
    });
  }
});

// ==================== Login & Registration ====================

const loginBody = z.object({
  username: z.string().min(1).optional(),
  email: z.string().email().optional(),
  password: z.string().min(1),
}).refine((data: { username?: string; email?: string; password: string }) => data.username || data.email, {
  message: "Either username or email is required",
  path: ["username"],
});

router.post('/api/user/login/', async (req: Request, res: Response) => {
  const parsed = loginBody.safeParse(req.body);
  if (!parsed.success) {
    await logger.warning('Invalid login payload', undefined, { errors: parsed.error.flatten() });
    return res.status(400).json({ success: false, message: 'Invalid payload', errors: parsed.error.flatten() });
  }

  const { username, email, password } = parsed.data;

  // Build query - check username or email
  let query = supabase.from('users').select('*');

  if (username) {
    query = query.ilike('username', username);
  } else if (email) {
    query = query.ilike('email', email);
  }

  const { data: user, error } = await query.maybeSingle();

  if (error || !user) {
    await logger.warning('Login failed - user not found', undefined, { username: username || email });
    // Return generic message for security (don't reveal if email exists)
    return res.status(401).json({ success: false, message: 'Email or password is incorrect' });
  }

  // E2: Google/Apple accounts without a password get a hint instead of "incorrect password"
  if (!(user as any).password_hash && (user as any).social_provider) {
    const provider = (user as any).social_provider === 'apple' ? 'Apple' : 'Google';
    return res.status(401).json({
      success: false,
      message: `This account uses ${provider} sign-in. Sign in with ${provider}, then set a password in Profile.`,
    });
  }
  const okPass = bcrypt.compareSync(password, String((user as any).password_hash || ''));

  if (!okPass) {
    await logger.warning('Login failed - invalid password', String(user.id), { username: user.username });
    // Return same generic message for security
    return res.status(401).json({ success: false, message: 'Email or password is incorrect' });
  }

  const token = signUserToken({ sub: String(user.id), username: user.username });
  await logger.success('User logged in successfully', String(user.id), { username: user.username });
  return res.json({ success: true, message: 'Logged in', token, data: publicUser(user) });
});

// Social login/register for Google and Apple Sign-In
const socialLoginBody = z.object({
  email: z.string().email().optional(),
  full_name: z.string().optional(),
  username: z.string().optional(),
  origin: z.enum(['google', 'apple']),
  uid: z.string().min(1, 'Firebase UID is required'),
  id_token: z.string().optional(),            // E1: proof of the Google/Apple sign-in
});

router.post('/api/user/api/social_login_or_register/', async (req: Request, res: Response) => {
  try {
    const parsed = socialLoginBody.safeParse(req.body);
    if (!parsed.success) {
      await logger.warning('Invalid social login payload', undefined, { errors: parsed.error.flatten() });
      return res.status(400).json({ success: false, message: 'Invalid payload', errors: parsed.error.flatten() });
    }

    const { full_name, username, origin, id_token } = parsed.data;
    let uid = parsed.data.uid;
    let email = parsed.data.email;
    let emailTrusted = false;                   // only a verified token proves the email

    // E1: identity comes from the verified token, not from the request body
    if (id_token) {
      const who = await verifyFirebaseToken(id_token);
      if (!who) {
        return res.status(401).json({ success: false, message: 'Sign-in could not be verified. Please try again.' });
      }
      uid = who.uid;
      email = who.email ?? email;
      emailTrusted = who.emailVerified;
    } else if (!LEGACY_AUTH) {
      return res.status(401).json({ success: false, message: 'Please update TapTrade to sign in.' });
    }

    await logger.info(`Social login attempt via ${origin}`, undefined, { email, uid, verified: !!id_token });

    // Existing user by Firebase UID
    let { data: existingUser } = await supabase
      .from('users')
      .select('*')
      .eq('firebase_uid', uid)
      .maybeSingle();

    // Same email already registered
    if (!existingUser && email) {
      const { data: userByEmail } = await supabase
        .from('users')
        .select('*')
        .ilike('email', email)
        .maybeSingle();

      if (userByEmail) {
        if (!emailTrusted) {
          // E1: an unproven email must never open someone else's account
          return res.status(409).json({
            success: false,
            message: 'This email already has a TapTrade account. Please log in with your email and password.',
          });
        }
        existingUser = userByEmail;
        await supabase
          .from('users')
          .update({ firebase_uid: uid, social_provider: origin })
          .eq('id', userByEmail.id);
        await logger.info('Linked existing account to social login', String(userByEmail.id), { email, origin });
      }
    }

    if (existingUser) {
      const token = signUserToken({ sub: String(existingUser.id), username: existingUser.username || '' });
      await logger.success(`Social login successful via ${origin}`, String(existingUser.id), {
        email: existingUser.email,
        username: existingUser.username,
      });
      return res.json({
        success: true,
        message: 'Login successful',
        token,
        data: { id: existingUser.id, access: token, user: publicUser(existingUser) },
      });
    }

        if (id_token) {
      return res.json({
        success: true,
        needs_phone: true,
        message: 'Verify your phone number to finish signing in.',
      });
    }
    // New user - create account
    const generatedUsername = username || full_name?.replace(/\s+/g, '_').toLowerCase() || `user_${Date.now()}`;
    const { data: usernameCheck } = await supabase
      .from('users')
      .select('id')
      .ilike('username', generatedUsername)
      .maybeSingle();
    const finalUsername = usernameCheck
      ? `${generatedUsername}_${Math.random().toString(36).substring(2, 7)}`
      : generatedUsername;

    const { data: newUser, error: createError } = await supabase
      .from('users')
      .insert({
        email: email || null,
        username: finalUsername,
        full_name: full_name || '',
        firebase_uid: uid,
        social_provider: origin,
        is_profile_completed: false,
        email_verified: emailTrusted,
      })
      .select('*')
      .single();

    if (createError || !newUser) {
      await logger.error('Failed to create social user', undefined, { error: createError?.message, email });
      return res.status(500).json({ success: false, message: 'Failed to create account. Please try again.' });
    }

    const token = signUserToken({ sub: String(newUser.id), username: newUser.username });
    await logger.success(`New social user created via ${origin}`, String(newUser.id), {
      email: newUser.email,
      username: newUser.username,
    });

    return res.status(201).json({
      success: true,
      message: 'Account created successfully',
      token,
      data: { id: newUser.id, access: token, user: publicUser(newUser) },
    });
  } catch (error: any) {
    await logger.error('Social login failed', undefined, { error: error?.message });
    return res.status(500).json({ success: false, message: 'Authentication failed. Please try again.' });
  }
});

// E3 (#3): finish a new Google/Apple sign-in with a verified phone.
// Phone already has an account: link the social identity to it. Otherwise: create the account.
const socialCompleteBody = z.object({
  origin: z.enum(['google', 'apple']),
  id_token: z.string().min(1),          // Firebase token from Google/Apple sign-in
  phone_id_token: z.string().min(1),    // Firebase token from the phone OTP
  full_name: z.string().optional(),
  username: z.string().optional(),
});

function socialLoginReply(res: Response, status: number, user: any, message: string) {
  const token = signUserToken({ sub: String(user.id), username: user.username || '' });
  return res.status(status).json({
    success: true,
    message,
    token,
    data: { id: user.id, access: token, user: publicUser(user) },
  });
}

router.post('/api/user/social/complete/', async (req: Request, res: Response) => {
  const parsed = socialCompleteBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Invalid payload' });
  const { origin, id_token, phone_id_token, full_name, username } = parsed.data;

  try {
    const social = await verifyFirebaseToken(id_token);
    if (!social) {
      return res.status(401).json({ success: false, message: 'Sign-in could not be verified. Please try again.' });
    }
    const phone = await verifyFirebaseToken(phone_id_token);
    const digits = phone?.phone?.replace(/\D/g, '');
    if (!digits || digits.length <= 9) {
      return res.status(400).json({ success: false, message: 'Phone verification expired. Please verify your phone again.' });
    }
    const country_code = digits.substring(0, digits.length - 9);
    const contact = digits.substring(digits.length - 9);

    // Already linked (e.g. a retry): just log in
    const { data: byUid } = await supabase.from('users').select('*').eq('firebase_uid', social.uid).maybeSingle();
    if (byUid) return socialLoginReply(res, 200, byUid, 'Login successful');

    // The phone already has an account: link it
    const { data: byPhone } = await supabase
      .from('users')
      .select('*')
      .eq('contact', contact)
      .eq('country_code', country_code)
      .maybeSingle();

    if (byPhone) {
      if (byPhone.firebase_uid && byPhone.firebase_uid !== social.uid) {
        return res.status(409).json({
          success: false,
          message: 'This phone number is already linked to another Google or Apple account. Please sign in with that account, or with your password.',
        });
      }
      const { data: linked, error: linkErr } = await supabase
        .from('users')
        .update({
          firebase_uid: social.uid,
          social_provider: origin,
          phone_verified: true,
          ...(byPhone.email ? {} : { email: social.email ?? null }),
        })
        .eq('id', byPhone.id)
        .select('*')
        .single();
      if (linkErr || !linked) {
        return res.status(500).json({ success: false, message: 'Failed to link your account. Please try again.' });
      }
      await logger.success(`Linked ${origin} sign-in to existing account by phone`, String(linked.id));
      return socialLoginReply(res, 200, linked, 'Login successful');
    }

    // New phone: create the account
    const base = username || full_name?.replace(/\s+/g, '_').toLowerCase() || `user_${Date.now()}`;
    const { data: taken } = await supabase.from('users').select('id').ilike('username', base).maybeSingle();
    const finalUsername = taken ? `${base}_${Math.random().toString(36).substring(2, 7)}` : base;

    const { data: newUser, error: createErr } = await supabase
      .from('users')
      .insert({
        email: social.email || null,
        username: finalUsername,
        full_name: full_name || '',
        firebase_uid: social.uid,
        social_provider: origin,
        contact,
        country_code,
        phone_verified: true,
        email_verified: social.emailVerified,
        is_profile_completed: false,
      })
      .select('*')
      .single();
    if (createErr || !newUser) {
      await logger.error('Failed to create social user (E3)', undefined, { error: createErr?.message });
      return res.status(500).json({ success: false, message: 'Failed to create account. Please try again.' });
    }
    await logger.success(`New ${origin} user created with verified phone`, String(newUser.id));
    return socialLoginReply(res, 201, newUser, 'Account created successfully');
  } catch (err: any) {
    await logger.error('Social complete failed', undefined, { error: err?.message });
    return res.status(500).json({ success: false, message: 'Authentication failed. Please try again.' });
  }
});

router.post('/api/user/account/activation/', async (_req: Request, res: Response) => {
  return res.json({ success: true, message: 'Activated' });
});

router.get('/api/user/me/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  const { data: user, error } = await fetchUserById(userId);
  if (error || !user) return res.status(404).json({ success: false, message: 'User not found' });
  return res.json(ok('OK', publicUser(user)));
});

// E2 (#2): set a password (Google/Apple users) or change it (needs the current one)
const setPasswordBody = z.object({
  password: z.string().min(8).regex(/[A-Z]/).regex(/[a-z]/).regex(/[0-9]/),
  current_password: z.string().optional(),
});

router.post('/api/user/set-password/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  const parsed = setPasswordBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      message: 'Password must be at least 8 characters with an uppercase letter, a lowercase letter and a number.',
    });
  }
  const { password, current_password } = parsed.data;

  try {
    const { data: user } = await supabase
      .from('users')
      .select('id, password_hash')
      .eq('id', userId)
      .maybeSingle();
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    // Changing an existing password requires the current one
    if (user.password_hash) {
      if (!current_password || !bcrypt.compareSync(current_password, String(user.password_hash))) {
        return res.status(400).json({ success: false, message: 'Current password is incorrect.' });      }
    }

    const { error } = await supabase
      .from('users')
      .update({ password_hash: bcrypt.hashSync(password, 10) })
      .eq('id', userId);
    if (error) {
      await logger.error('Failed to set password', userId, { error: error.message });
      return res.status(500).json({ success: false, message: 'Failed to save password' });
    }

    await logger.success(user.password_hash ? 'Password changed' : 'Password set', userId);
    return res.json({ success: true, message: 'Password saved', data: { has_password: true } });
  } catch (err: any) {
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});


router.post('/api/user/updateProfile/', requireAuth, upload.single('image'), async (req: Request, res: Response) => {
  const userId = uid(req);
  const body = req.body || {};

  // Accept most fields as-is; Flutter sends JSON or multipart fields
  console.log('Profile update body:', JSON.stringify(body));
  const update: any = {};
  const allowed = [
    'email', 'username', 'contact', 'country_code', 'full_name', 'address',
    'longitude', 'latitude', 'dob', 'gender', 'is_profile_completed',
    'fcm_token', // For push notifications
  ];
  // E1b: verification flags are set by the server; old apps may still send them while LEGACY_AUTH=true
  if (LEGACY_AUTH) allowed.push('phone_verified', 'email_verified');
  for (const k of allowed) {
    if (typeof body[k] !== 'undefined') update[k] = body[k];
  }

  // Parse phone number if contact is being updated and starts with + (full format like +966555555555)
  if (update.contact && update.contact.startsWith('+')) {
    const digitsOnly = update.contact.replace(/\D/g, '');
    if (digitsOnly.length > 9) {
      // Extract country code (all digits except last 9)
      update.country_code = digitsOnly.substring(0, digitsOnly.length - 9);
      // Extract phone number (last 9 digits)
      update.contact = digitsOnly.substring(digitsOnly.length - 9);
      console.log(`[Profile Update] Parsed phone: country_code: ${update.country_code}, contact: ${update.contact}`);
    }
  }

    // E1b: a Firebase phone token proves the number; it becomes the saved contact
  if (body.id_token) {
    const who = await verifyFirebaseToken(String(body.id_token));
    const digits = who?.phone?.replace(/\D/g, '');
    if (!digits || digits.length <= 9) {
      return res.status(400).json({ success: false, message: 'Phone verification expired. Please verify your phone again.' });
    }
    update.country_code = digits.substring(0, digits.length - 9);
    update.contact = digits.substring(digits.length - 9);
    update.phone_verified = true;
  } else if (!LEGACY_AUTH && typeof update.contact !== 'undefined') {
    // A different number is unverified until proven (same number: keep the current status)
    const { data: current } = await supabase
      .from('users')
      .select('contact, country_code')
      .eq('id', userId)
      .maybeSingle();
    const sameNumber =
      String(update.contact ?? '') === String(current?.contact ?? '') &&
      String(update.country_code ?? current?.country_code ?? '') === String(current?.country_code ?? '');
    if (!sameNumber) update.phone_verified = false;
  }

  // Check if phone number already exists for a different user
  if (update.contact && update.country_code) {
    const { data: existingUser } = await supabase
      .from('users')
      .select('id, username')
      .eq('contact', update.contact)
      .eq('country_code', update.country_code)
      .neq('id', userId) // Exclude current user
      .maybeSingle();

    if (existingUser) {
      console.log(`[Profile Update] Phone number already in use by another user: +${update.country_code}${update.contact}`);
      return res.status(400).json({
        success: false,
        message: 'This phone number is already registered to another account. Please use a different number.',
      });
    }
  }

  // If an image file is uploaded, process it as base64 data URI
  if ((req as any).file) {
    const file = (req as any).file as MulterFile;
    const imageUrl = `data:${file.mimetype};base64,${file.buffer.toString('base64')}`;
    update.image = imageUrl;
  }

  const { data: user, error } = await supabase
    .from('users')
    .update(update)
    .eq('id', userId)
    .select('*')
    .maybeSingle();

  if (error || !user) {
    console.error('Update profile error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update profile', error });
  }
  return res.json(ok('Profile updated', publicUser(user)));
});

router.get('/api/user/check-user/', async (req: Request, res: Response) => {
  const username = String(req.query.username || '').trim();
  const email = String(req.query.email || '').trim();

  if (!username && !email) return res.status(400).json({ success: false, message: 'username or email is required' });

  let query = supabase.from('users').select('id, username, email');
  if (username) query = (query as any).ilike('username', username);
  if (email) query = (query as any).ilike('email', email);

  const { data, error } = await (query as any).maybeSingle();
  if (error) return res.status(500).json({ success: false, message: 'Lookup failed' });
  return res.json({ success: true, message: 'OK', exists: !!data });
});

/** products.images may be a real array, a JSON string, or a single URL. */
function toUrlList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string' && value.length > 0) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [value];
    }
  }
  return [];
}

// B6: full account deletion (App Store / Play: deleting an account must delete its data)
router.delete('/api/user/delete/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  try {
    const { data: user } = await supabase.from('users').select('*').eq('id', userId).maybeSingle();
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    // 1. Collect photo files before the rows disappear (files don't cascade)
    const { data: products } = await supabase
      .from('products')
      .select('image, images')
      .eq('user_id', userId);
    const photoUrls = new Set<string>();
    for (const p of products || []) {
      for (const candidate of [(p as any).image, ...toUrlList((p as any).images)]) {
        if (typeof candidate === 'string' && isStorageUrl(candidate)) photoUrls.add(candidate);
      }
    }

    // 2. The account itself. Cascades remove products, matches, messages, trade requests,
    //    preferences, interests, blocks, and likes/passes (migration 002).
    const { error } = await supabase.from('users').delete().eq('id', userId);
    if (error) {
      console.error('[Account] delete failed:', error);
      return res.status(500).json({ success: false, message: 'Failed to delete user' });
    }

    // From here on the account is gone; clean-up problems are logged, never returned
    // 3. Photo files
    await Promise.all([...photoUrls].map((url) => deleteImageFromStorage(url)));

    // 4. Log rows keyed by this user (no database link)
    const { error: logsError } = await supabase.from('logs').delete().eq('user_id', userId);
    if (logsError) console.warn('[Account] logs cleanup failed:', logsError.message);

    // 5. Firebase sign-in account (Google sign-in users)
    const firebaseUid = (user as any).firebase_uid;
    if (firebaseUid) {
      try {
        await admin.auth().deleteUser(String(firebaseUid));
      } catch (e: any) {
        if (e?.code !== 'auth/user-not-found') console.warn('[Account] Firebase user cleanup failed:', e?.message);
      }
    }

    console.log(`[Account] deleted user=${userId} photos=${photoUrls.size} firebase=${firebaseUid ? 'yes' : 'no'}`);
    return res.json({ success: true, message: 'Deleted' });
  } catch (e: any) {
    console.error('[Account] delete error:', e);
    return res.status(500).json({ success: false, message: 'Failed to delete user' });
  }
});

router.post('/api/user/forgotpassword/', async (_req: Request, res: Response) => {
  // Deprecated: Use /api/user/forgot-password/ (with phone OTP verification) instead
  return res.status(410).json({
    success: false,
    message: 'This endpoint is deprecated. Please use /api/user/forgot-password/ with phone verification.',
    new_endpoint: '/api/user/forgot-password/'
  });
});

// ---------- Categories / Interests ----------
router.get('/getallcategories/', async (req: Request, res: Response) => {
  // Get locale from Accept-Language header
  const acceptLanguage = req.headers['accept-language'] || 'en';
  const isArabic = acceptLanguage.startsWith('ar');

  const { data, error } = await supabase.from('categories').select('id, name, name_ar, description').order('id');
  if (error) {
    // Fallback dummy values if table doesn't exist yet
    return res.json({ success: true, message: 'OK', data: [{ id: 1, name: 'General', description: '' }] });
  }

  // Return localized name based on locale
  const localizedData = (data || []).map((cat: any) => ({
    id: cat.id,
    name: isArabic && cat.name_ar ? cat.name_ar : cat.name,
    description: cat.description
  }));

  return res.json({ success: true, message: 'OK', data: localizedData });
});

router.get('/getallinterests/', async (req: Request, res: Response) => {
  const acceptLanguage = req.headers['accept-language'] || 'en';
  const isArabic = acceptLanguage.startsWith('ar');

  const { data, error } = await supabase.from('categories').select('id, name, name_ar').order('id');
  if (error) {
    return res.json({ success: true, message: 'OK', data: [{ id: 1, name: 'General' }] });
  }

  const localizedData = (data || []).map((cat: any) => ({
    id: cat.id,
    name: isArabic && cat.name_ar ? cat.name_ar : cat.name
  }));

  return res.json({ success: true, message: 'OK', data: localizedData });
});

router.post('/add-interests/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  const body = req.body || {};

  // Accept ids (interest_ids/category_ids) or names (interest_names/category_names)
  let categoryIds: number[] = [];

  const idList = body.category_ids ?? body.interest_ids;
  const nameList = body.category_names ?? body.interest_names;

  if (Array.isArray(idList)) {
    categoryIds = idList.map((id: any) => Number(id));
  } else if (Array.isArray(nameList)) {
    const { data: cats, error: lookupError } = await supabase
      .from('categories')
      .select('id')
      .in('name', nameList);

    if (lookupError || !cats) {
      return res.status(400).json({ success: false, message: 'Failed to find category IDs' });
    }
    categoryIds = cats.map((c: any) => Number(c.id));
  }

  if (!categoryIds.length) return res.json({ success: true, message: 'OK', data: [] });

  await supabase.from('user_categories').delete().eq('user_id', userId);

  const rows = categoryIds.map((categoryId: number) => ({ user_id: userId, category_id: categoryId }));
  const { error } = await supabase.from('user_categories').insert(rows);
  if (error) return res.status(500).json({ success: false, message: 'Failed to save categories' });

  await supabase.from('users').update({ is_profile_completed: true }).eq('id', userId);

  return res.json({ success: true, message: 'Saved', data: categoryIds });
});

router.get('/getuserinterests/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  const acceptLanguage = req.headers['accept-language'] || 'en';
  const isArabic = acceptLanguage.startsWith('ar');

  const { data, error } = await supabase
    .from('user_categories')
    .select('category_id, categories(name, name_ar)')
    .eq('user_id', userId);
  if (error) return res.json({ success: true, message: 'OK', data: [] });

  const out = (data || []).map((r: any) => ({
    id: r.category_id,
    interest_name: isArabic && r.categories?.name_ar ? r.categories.name_ar : (r.categories?.name || '')
  }));
  return res.json({ success: true, message: 'OK', data: out });
});

// ---------- Products ----------
router.post('/add_products/', requireAuth, upload.any(), async (req: Request, res: Response) => {
  const userId = uid(req);
  const body: any = req.body || {};
  const files = ((req as any).files as MulterFile[]) || [];

  await logger.info('Product creation request', userId, {
    title: body.title,
    category: body.category,
    files_count: files.length,
  });

  // Process uploaded files - upload to Supabase Storage
  // First file with fieldname 'image' is the primary image
  // All files with fieldname 'images' are additional images
  let primaryImageUrl = '';
  const imageUrls: string[] = [];

  try {
    // Extract primary image (fieldname: 'image')
    const primaryFile = files.find(f => f.fieldname === 'image');
    if (primaryFile) {
      primaryImageUrl = await uploadImageToStorage(primaryFile.buffer, primaryFile.mimetype, 'products');
      imageUrls.push(primaryImageUrl);
    }

    // Extract additional images (fieldname: 'images')
    const additionalFiles = files.filter(f => f.fieldname === 'images');
    for (const file of additionalFiles) {
      const imageUrl = await uploadImageToStorage(file.buffer, file.mimetype, 'products');
      if (!imageUrls.includes(imageUrl)) { // Avoid duplicates
        imageUrls.push(imageUrl);
      }
    }
  } catch (uploadError: any) {
    console.error('Image upload error:', uploadError);
    return res.status(500).json({
      success: false,
      message: 'Failed to upload images',
      error: uploadError.message
    });
  }

  // Handle category - can be ID (number) or name (string)
  let categoryId: number | null = null;
  if (body.category_id) {
    categoryId = typeof body.category_id === 'string' ? parseFloat(body.category_id) || null : body.category_id;
  } else if (body.category) {
    // If category is a string (name), look it up
    if (typeof body.category === 'string') {
      const { data: categoryData } = await supabase
        .from('categories')
        .select('id')
        .ilike('name', body.category)
        .maybeSingle();
      if (categoryData) {
        categoryId = Number(categoryData.id);
      }
    } else if (typeof body.category === 'number') {
      categoryId = body.category;
    }
  }

  // Limit total images to 4 (including primary)
  const MAX_IMAGES = 4;
  if (imageUrls.length > MAX_IMAGES) {
    imageUrls.splice(MAX_IMAGES);
    await logger.warning('Images limited to maximum of 4', userId, {
      attempted_count: imageUrls.length,
      limited_to: MAX_IMAGES
    });
  }

  // Also check images from body if provided
  let finalImages = imageUrls.length > 0 ? imageUrls : (body.images || []);

  // Remove duplicates using Set to prevent duplicate images in database
  finalImages = Array.from(new Set(finalImages));

  if (finalImages.length > MAX_IMAGES) {
    finalImages = finalImages.slice(0, MAX_IMAGES);
    await logger.warning('Images from body limited to maximum of 4', userId, {
      limited_to: MAX_IMAGES
    });
  }

  // Validate min_price < max_price
  const minPrice = typeof body.min_price === 'string' ? parseFloat(body.min_price) || parseFloat(body.minPrice || '0') : (body.min_price ?? body.minPrice ?? 0);
  const maxPrice = typeof body.max_price === 'string' ? parseFloat(body.max_price) || parseFloat(body.maxPrice || '0') : (body.max_price ?? body.maxPrice ?? 0);

  if (minPrice >= maxPrice) {
    await logger.warning('Invalid price range - min_price must be less than max_price', userId, {
      min_price: minPrice,
      max_price: maxPrice,
    });
    return res.status(400).json({
      success: false,
      message: 'Minimum price must be less than maximum price'
    });
  }

  // Validate description (required, max 500 chars)
  const description = body.description ?? body.productDescription ?? '';
  if (description.trim().length === 0) {
    await logger.warning('Missing required description', userId);
    return res.status(400).json({
      success: false,
      message: 'Product description is required'
    });
  }
  if (description.length > 500) {
    await logger.warning('Description too long - rejecting', userId, {
      original_length: description.length,
    });
    return res.status(400).json({
      success: false,
      message: 'Description is too long (max 500 characters)'
    });
  }

  // Validate quantity (1-99 range)
  const quantity = body.quantity !== undefined ? parseInt(String(body.quantity)) || 1 : 1;
  if (quantity < 1 || quantity > 99) {
    await logger.warning('Invalid quantity - must be between 1 and 99', userId, {
      quantity: quantity,
    });
    return res.status(400).json({
      success: false,
      message: 'Quantity must be between 1 and 99'
    });
  }

  // Validate product condition
  const allowedConditions = ['New', 'Like New', 'Good', 'Fair', 'Poor'];
  const condition = body.product_condition ?? body.productCondition ?? 'New';
  if (!allowedConditions.includes(condition)) {
    await logger.warning('Invalid product condition', userId, {
      condition: condition,
    });
    return res.status(400).json({
      success: false,
      message: `Invalid product condition. Allowed values: ${allowedConditions.join(', ')}`
    });
  }
  body.product_condition = condition;  // Normalize

  const insertData: any = {
    user_id: userId,
    category_id: categoryId,
    title: body.title ?? '',
    description: body.description ?? '',
    min_price: minPrice,
    max_price: maxPrice,
    product_condition: body.product_condition ?? body.productCondition ?? '',
    quantity: quantity,
    status: body.status ?? 'active',
    image: primaryImageUrl || body.image || '',
    images: finalImages,
  };

  const { data, error } = await supabase.from('products').insert(insertData).select('*').maybeSingle();
  if (error) {
    console.error('Error inserting product:', error);
    return res.status(500).json({ success: false, message: 'Failed to create product', error: error.message });
  }
  if (!data) {
    console.error('Product insert returned no data');
    return res.status(500).json({ success: false, message: 'Failed to create product' });
  }
  return res.status(201).json({ success: true, message: 'Created', data });
});

router.post('/add_user_products/', requireAuth, upload.any(), async (req: Request, res: Response) => {
  // Alias for compatibility - use same logic as /add_products/
  const userId = uid(req);
  const body: any = req.body || {};
  const files = ((req as any).files as MulterFile[]) || [];

  // Process uploaded files - upload to Supabase Storage
  let primaryImageUrl = '';
  const imageUrls: string[] = [];

  try {
    // Extract primary image (fieldname: 'image')
    const primaryFile = files.find(f => f.fieldname === 'image');
    if (primaryFile) {
      primaryImageUrl = await uploadImageToStorage(primaryFile.buffer, primaryFile.mimetype, 'products');
      imageUrls.push(primaryImageUrl);
    }

    // Extract additional images (fieldname: 'images')
    const additionalFiles = files.filter(f => f.fieldname === 'images');
    for (const file of additionalFiles) {
      const imageUrl = await uploadImageToStorage(file.buffer, file.mimetype, 'products');
      if (!imageUrls.includes(imageUrl)) { // Avoid duplicates
        imageUrls.push(imageUrl);
      }
    }
  } catch (uploadError: any) {
    console.error('Image upload error:', uploadError);
    return res.status(500).json({
      success: false,
      message: 'Failed to upload images',
      error: uploadError.message
    });
  }

  // Handle category - can be ID (number) or name (string)
  let categoryId: number | null = null;
  if (body.category_id) {
    categoryId = typeof body.category_id === 'string' ? parseFloat(body.category_id) || null : body.category_id;
  } else if (body.category) {
    // If category is a string (name), look it up
    if (typeof body.category === 'string') {
      const { data: categoryData } = await supabase
        .from('categories')
        .select('id')
        .ilike('name', body.category)
        .maybeSingle();
      if (categoryData) {
        categoryId = Number(categoryData.id);
      }
    } else if (typeof body.category === 'number') {
      categoryId = body.category;
    }
  }

  // Limit total images to 4 (including primary)
  const MAX_IMAGES = 4;
  if (imageUrls.length > MAX_IMAGES) {
    imageUrls.splice(MAX_IMAGES);
    await logger.warning('Images limited to maximum of 4', userId, {
      attempted_count: imageUrls.length,
      limited_to: MAX_IMAGES
    });
  }

  // Also check images from body if provided
  let finalImages = imageUrls.length > 0 ? imageUrls : (body.images || []);

  // Remove duplicates using Set to prevent duplicate images in database
  finalImages = Array.from(new Set(finalImages));

  if (finalImages.length > MAX_IMAGES) {
    finalImages = finalImages.slice(0, MAX_IMAGES);
    await logger.warning('Images from body limited to maximum of 4', userId, {
      limited_to: MAX_IMAGES
    });
  }

  // Validate min_price < max_price
  const minPrice = typeof body.min_price === 'string' ? parseFloat(body.min_price) || parseFloat(body.minPrice || '0') : (body.min_price ?? body.minPrice ?? 0);
  const maxPrice = typeof body.max_price === 'string' ? parseFloat(body.max_price) || parseFloat(body.maxPrice || '0') : (body.max_price ?? body.maxPrice ?? 0);

  if (minPrice >= maxPrice) {
    await logger.warning('Invalid price range - min_price must be less than max_price', userId, {
      min_price: minPrice,
      max_price: maxPrice,
    });
    return res.status(400).json({
      success: false,
      message: 'Minimum price must be less than maximum price'
    });
  }

  // Validate description (required, max 500 chars)
  const description = body.description ?? body.productDescription ?? '';
  if (description.trim().length === 0) {
    await logger.warning('Missing required description', userId);
    return res.status(400).json({
      success: false,
      message: 'Product description is required'
    });
  }
  if (description.length > 500) {
    await logger.warning('Description too long - rejecting', userId, {
      original_length: description.length,
    });
    return res.status(400).json({
      success: false,
      message: 'Description is too long (max 500 characters)'
    });
  }

  // Validate quantity (1-99 range)
  const quantity = body.quantity !== undefined ? parseInt(String(body.quantity)) || 1 : 1;
  if (quantity < 1 || quantity > 99) {
    await logger.warning('Invalid quantity - must be between 1 and 99', userId, {
      quantity: quantity,
    });
    return res.status(400).json({
      success: false,
      message: 'Quantity must be between 1 and 99'
    });
  }

  // Validate product condition
  const allowedConditions = ['New', 'Like New', 'Good', 'Fair', 'Poor'];
  const condition = body.product_condition ?? body.productCondition ?? 'New';
  if (!allowedConditions.includes(condition)) {
    await logger.warning('Invalid product condition', userId, {
      condition: condition,
    });
    return res.status(400).json({
      success: false,
      message: `Invalid product condition. Allowed values: ${allowedConditions.join(', ')}`
    });
  }
  body.product_condition = condition;  // Normalize

  const insertData: any = {
    user_id: userId,
    category_id: categoryId,
    title: body.title ?? '',
    description: body.description ?? '',
    min_price: minPrice,
    max_price: maxPrice,
    product_condition: body.product_condition ?? body.productCondition ?? '',
    quantity: quantity,
    status: body.status ?? 'active',
    image: primaryImageUrl || body.image || '',
    images: finalImages,
  };

  const { data, error } = await supabase.from('products').insert(insertData).select('*').maybeSingle();
  if (error) {
    console.error('Error inserting product:', error);
    return res.status(500).json({ success: false, message: 'Failed to create product', error: error.message });
  }
  if (!data) {
    console.error('Product insert returned no data');
    return res.status(500).json({ success: false, message: 'Failed to create product' });
  }
  return res.status(201).json({ success: true, message: 'Created', data });
});

router.get('/getallproducts/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  await logger.info('Fetching user products', userId);

  // Check locale for category translation
  const acceptLanguage = req.headers['accept-language'] || 'en';
  const isArabic = acceptLanguage.startsWith('ar');

  // Return only the authenticated user's products
  const { data: products, error } = await supabase
    .from('products')
    .select('*')
    .eq('user_id', userId)
    .order('id', { ascending: false });

  if (error) {
    console.error('Error fetching products:', error);
    return res.json({ success: true, message: 'OK', data: [] });
  }

  console.log(`Found ${products?.length || 0} products for user ${userId}`);

    // #14: how many different people liked each of my products
  const productIds = (products || []).map((p: any) => p.id);
  const likers = new Map<number, Set<string>>();
  if (productIds.length) {
    for (let from = 0; ; from += 1000) {        // Supabase returns max 1000 rows per request
      const { data: likes, error: likesErr } = await supabase
        .from('match_feedback')
        .select('user_id, other_product_id')
        .eq('has_like', true)
        .in('other_product_id', productIds)
        .order('id')
        .range(from, from + 999);
      if (likesErr || !likes) break;
      for (const l of likes as any[]) {
        const pid = Number(l.other_product_id);
        if (!likers.has(pid)) likers.set(pid, new Set());
        likers.get(pid)!.add(String(l.user_id));
      }
      if (likes.length < 1000) break;
    }
  }

  // Fetch all categories with both English and Arabic names
  const { data: categories } = await supabase
    .from('categories')
    .select('id, name, name_ar');

  // Map categories with localized names
  const categoryMap = new Map((categories || []).map((cat: any) => [
    Number(cat.id),
    isArabic && cat.name_ar ? cat.name_ar : cat.name
  ]));

  // Map the data to include category name as a string and convert prices to strings
  const mappedData = (products || []).map((product: any) => {
    const categoryName = product.category_id ? (categoryMap.get(Number(product.category_id)) || '') : '';
    return {
      id: product.id,
      user_id: product.user_id,
      category_id: product.category_id,
      category: categoryName,
      title: product.title || '',
      description: product.description || '',
      min_price: String(product.min_price ?? 0),
      max_price: String(product.max_price ?? 0),
      quantity: product.quantity !== undefined ? product.quantity : 1,
      image: product.image || '',
      images: product.images || [],
      product_condition: product.product_condition || '',
      status: product.status || 'active',
      created_at: product.created_at,
      updated_at: product.updated_at,
      like_count: likers.get(Number(product.id))?.size ?? 0,
    };
  });

  console.log(`Returning ${mappedData.length} mapped products`);
  return res.json({ success: true, message: 'OK', data: mappedData });
});

router.post('/update_products/', requireAuth, upload.any(), async (req: Request, res: Response) => {
  try {
    const userId = uid(req);
    const body: any = req.body || {};
    const files = ((req as any).files as MulterFile[]) || [];

    await logger.info('Product update request initiated', userId || undefined, {
      product_id: body.product_id || body.id,
      files_count: files.length,
      method: req.method,
      path: req.path,
    });

    const productId = Number(body.product_id || body.id || req.query.id || 0);

    if (!productId || isNaN(productId)) {
      await logger.error('Invalid product ID in update request', userId || undefined, { product_id: productId });
      return res.status(400).json({ success: false, message: 'product_id is required and must be a valid number' });
    }

    // Verify the product belongs to the user
    const { data: existingProduct, error: fetchError } = await supabase
      .from('products')
      .select('*')
      .eq('id', productId)
      .eq('user_id', userId)
      .maybeSingle();

    if (fetchError || !existingProduct) {
      return res.status(404).json({ success: false, message: 'Product not found or access denied' });
    }

    // Process uploaded files (new images) - upload to Supabase Storage
    let primaryImageUrl = '';
    const imageUrls: string[] = [];

    try {
      // Extract primary image (fieldname: 'image')
      const primaryFile = files.find(f => f.fieldname === 'image');
      if (primaryFile) {
        primaryImageUrl = await uploadImageToStorage(primaryFile.buffer, primaryFile.mimetype, 'products');
        imageUrls.push(primaryImageUrl);
      }

      // Extract additional images (fieldname: 'images')
      const additionalFiles = files.filter(f => f.fieldname === 'images');
      for (const file of additionalFiles) {
        const imageUrl = await uploadImageToStorage(file.buffer, file.mimetype, 'products');
        if (!imageUrls.includes(imageUrl)) {
          imageUrls.push(imageUrl);
        }
      }
    } catch (uploadError: any) {
      console.error('Image upload error:', uploadError);
      return res.status(500).json({
        success: false,
        message: 'Failed to upload images',
        error: uploadError.message
      });
    }

    // Limit total images to 4 (including primary)
    const MAX_IMAGES = 4;
    if (imageUrls.length > MAX_IMAGES) {
      imageUrls.splice(MAX_IMAGES);
      await logger.warning('Images limited to maximum of 4', userId || undefined, {
        attempted_count: imageUrls.length,
        limited_to: MAX_IMAGES
      });
    }

    // Handle existing images from body (if provided as URLs/base64 strings)
    // Multer parses arrays as strings, so we need to parse it
    let existingImagesArray: string[] = [];
    if (body.existing_images) {
      try {
        // If it's a string (JSON array), parse it
        if (typeof body.existing_images === 'string') {
          existingImagesArray = JSON.parse(body.existing_images);
        } else if (Array.isArray(body.existing_images)) {
          existingImagesArray = body.existing_images;
        }
      } catch (e) {
        console.error('Error parsing existing_images:', e);
        // If parsing fails, try to use it as a single string
        if (typeof body.existing_images === 'string' && body.existing_images.trim()) {
          existingImagesArray = [body.existing_images];
        }
      }
    }

    // Add existing images to the array
    for (const imgUrl of existingImagesArray) {
      if (typeof imgUrl === 'string' && imgUrl.trim() && !imageUrls.includes(imgUrl)) {
        imageUrls.push(imgUrl);
      }
    }

    // If no new files but existing_images provided, use those
    if (imageUrls.length === 0 && existingImagesArray.length > 0) {
      imageUrls.push(...existingImagesArray.filter((img: any) => typeof img === 'string' && img.trim()));
    }

    // If no images provided at all, keep existing images from database
    if (imageUrls.length === 0 && !primaryImageUrl) {
      primaryImageUrl = existingProduct.image || '';
      if (existingProduct.images && Array.isArray(existingProduct.images)) {
        imageUrls.push(...existingProduct.images);
      } else if (existingProduct.image) {
        imageUrls.push(existingProduct.image);
      }
    } else if (primaryImageUrl && imageUrls.length === 0) {
      // If only primary image provided, use it
      imageUrls.push(primaryImageUrl);
    } else if (!primaryImageUrl && imageUrls.length > 0) {
      // If only additional images provided, use first as primary
      primaryImageUrl = imageUrls[0];
    }

    // Handle category - can be ID (number) or name (string)
    let categoryId: number | null = existingProduct.category_id;
    if (body.category_id !== undefined) {
      categoryId = typeof body.category_id === 'string' ? parseFloat(body.category_id) || null : body.category_id;
    } else if (body.category) {
      if (typeof body.category === 'string') {
        const { data: categoryData } = await supabase
          .from('categories')
          .select('id')
          .ilike('name', body.category)
          .maybeSingle();
        if (categoryData) {
          categoryId = Number(categoryData.id);
        }
      } else if (typeof body.category === 'number') {
        categoryId = body.category;
      }
    }

    // Validate min_price < max_price
    const minPrice = body.min_price !== undefined
      ? (typeof body.min_price === 'string' ? parseFloat(body.min_price) || parseFloat(body.minPrice || '0') : (body.min_price ?? body.minPrice ?? existingProduct.min_price))
      : existingProduct.min_price;
    const maxPrice = body.max_price !== undefined
      ? (typeof body.max_price === 'string' ? parseFloat(body.max_price) || parseFloat(body.maxPrice || '0') : (body.max_price ?? body.maxPrice ?? existingProduct.max_price))
      : existingProduct.max_price;

    if (minPrice >= maxPrice) {
      await logger.warning('Invalid price range - min_price must be less than max_price', userId || undefined, {
        min_price: minPrice,
        max_price: maxPrice,
        product_id: productId,
      });
      return res.status(400).json({
        success: false,
        message: 'Minimum price must be less than maximum price'
      });
    }

    // Validate description if provided
    if (body.description !== undefined) {
      if (body.description.trim().length === 0) {
        await logger.warning('Description cannot be empty', userId || undefined, {
          product_id: productId,
        });
        return res.status(400).json({
          success: false,
          message: 'Product description is required and cannot be empty'
        });
      }
      if (body.description.length > 500) {
        await logger.warning('Description too long - truncating to 500 characters', userId || undefined, {
          original_length: body.description.length,
          product_id: productId,
        });
        body.description = body.description.substring(0, 500);
      }
    }

    // Validate quantity if provided (1-99 range)
    if (body.quantity !== undefined) {
      const parsedQuantity = parseInt(String(body.quantity));
      if (parsedQuantity < 1 || parsedQuantity > 99) {
        await logger.warning('Invalid quantity - must be between 1 and 99', userId || undefined, {
          quantity: parsedQuantity,
          product_id: productId,
        });
        return res.status(400).json({
          success: false,
          message: 'Quantity must be between 1 and 99'
        });
      }
    }

    const updateData: any = {
      category_id: categoryId,
      title: body.title !== undefined ? body.title : existingProduct.title,
      description: body.description !== undefined ? body.description : existingProduct.description,
      min_price: minPrice,
      max_price: maxPrice,
      product_condition: body.product_condition !== undefined ? body.product_condition : existingProduct.product_condition,
      quantity: body.quantity !== undefined ? parseInt(String(body.quantity)) : existingProduct.quantity,
      status: body.status !== undefined ? body.status : existingProduct.status,
    };

    // Optimize image updates: Only update if images have actually changed
    // This prevents timeouts when re-writing large base64 arrays
    const hasNewFiles = files.length > 0;
    const existingDbImages = existingProduct.images && Array.isArray(existingProduct.images)
      ? existingProduct.images
      : (existingProduct.image ? [existingProduct.image] : []);

    // Only update images if:
    // 1. We have new files (need to add them)
    // 2. User explicitly provided existing_images AND they're different from DB
    // 3. Primary image changed
    if (hasNewFiles) {
      // New files provided - update images array
      if (primaryImageUrl) {
        updateData.image = primaryImageUrl;
      }
      if (imageUrls.length > 0) {
        // Remove duplicates before updating
        updateData.images = Array.from(new Set(imageUrls));
      }
    } else if (existingImagesArray.length > 0) {
      // User explicitly provided existing_images - check if different from DB
      const existingSet = new Set(existingDbImages.map((img: string) => img.substring(0, 100))); // Compare first 100 chars
      const newSet = new Set(existingImagesArray.map((img: string) => img.substring(0, 100)));
      const isDifferent = existingSet.size !== newSet.size ||
        !existingImagesArray.every((img: string) => {
          const prefix = img.substring(0, 100);
          return Array.from(existingSet).some(existing => existing === prefix);
        });

      if (isDifferent) {
        // Remove duplicates before updating
        updateData.images = Array.from(new Set(existingImagesArray));
        if (existingImagesArray.length > 0 && !primaryImageUrl) {
          updateData.image = existingImagesArray[0];
        }
      }
    } else if (primaryImageUrl && primaryImageUrl !== existingProduct.image) {
      // Only primary image changed
      updateData.image = primaryImageUrl;
      // Keep existing images array (deduplicated)
      if (existingDbImages.length > 0) {
        updateData.images = Array.from(new Set(existingDbImages));
      }
    }

    // Optimize: Only update fields that have actually changed
    // Remove undefined/null values to avoid unnecessary updates
    Object.keys(updateData).forEach(key => {
      if (updateData[key] === undefined || updateData[key] === null) {
        delete updateData[key];
      }
    });

    // If no actual changes, return existing product
    if (Object.keys(updateData).length === 0) {
      await logger.info('No changes detected in product update', userId || undefined, { product_id: productId });
      return res.json({ success: true, message: 'No changes', data: existingProduct });
    }

    // Perform the update with timeout handling
    let data: any = null;
    let error: any = null;

    try {
      const result = await supabase
        .from('products')
        .update(updateData)
        .eq('id', productId)
        .eq('user_id', userId)
        .select('*')
        .maybeSingle();

      data = result.data;
      error = result.error;
    } catch (updateError: any) {
      // Handle timeout or other errors
      const errorMessage = updateError?.message || String(updateError);
      if (errorMessage.includes('timeout') || errorMessage.includes('canceling statement')) {
        await logger.error('Product update timed out - likely due to large image data', userId || undefined, {
          product_id: productId,
          images_count: imageUrls.length,
          error: errorMessage,
        });
        return res.status(500).json({
          success: false,
          message: 'Update timed out. The images may be too large. Try reducing the number of images or image sizes.',
          error: 'Database operation timeout'
        });
      }
      error = updateError;
    }

    if (error) {
      await logger.error('Failed to update product in database', userId || undefined, {
        product_id: productId,
        error: error.message
      });
      return res.status(500).json({ success: false, message: 'Failed to update product', error: error.message });
    }
    if (!data) {
      await logger.error('Product update returned no data', userId || undefined, { product_id: productId });
      return res.status(500).json({ success: false, message: 'Failed to update product' });
    }

    await logger.success('Product updated successfully', userId || undefined, {
      product_id: data.id,
      title: data.title
    });
    return res.json({ success: true, message: 'Updated', data });
  } catch (error: any) {
    const userId = uid(req);
    await logger.error('Unexpected error in update_products', userId || undefined, {
      error: error?.message || String(error),
      stack: error?.stack
    });
    return res.status(500).json({ success: false, message: 'Internal server error', error: error?.message || String(error) });
  }
});

router.delete('/delete_products/:id/', requireAuth, async (req: Request, res: Response) => {
  const productId = Number(req.params.id || req.query.id || req.body?.id || 0);
  if (!productId) return res.status(400).json({ success: false, message: 'id is required' });

  const userId = uid(req);

  try {
    // Verify the product belongs to the user before deleting
    const { data: product, error: fetchError } = await supabase
      .from('products')
      .select('user_id')
      .eq('id', productId)
      .single();

    if (fetchError || !product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    if (product.user_id !== userId) {
      return res.status(403).json({ success: false, message: 'You can only delete your own products' });
    }

    await logger.info('Starting product deletion with cascade', userId, { product_id: productId });

    // Step 1: Find all NON-completed matches related to this product
    const { data: relatedMatches } = await supabase
      .from('matches')
      .select('id')
      .or(`user1_product_id.eq.${productId},user2_product_id.eq.${productId}`)
      .neq('status', 'completed');

    const matchIds = (relatedMatches || []).map(m => m.id);

    if (matchIds.length > 0) {
      // Step 2: Delete all messages for these matches
      const { error: messagesError } = await supabase
        .from('messages')
        .delete()
        .in('match_id', matchIds);

      if (messagesError) {
        await logger.error('Failed to delete messages', userId, { error: messagesError.message, product_id: productId });
      } else {
        await logger.info('Deleted messages for matches', userId, { match_count: matchIds.length, product_id: productId });
      }

      // Step 3: Delete the matches themselves
      const { error: matchesError } = await supabase
        .from('matches')
        .delete()
        .in('id', matchIds);

      if (matchesError) {
        await logger.error('Failed to delete matches', userId, { error: matchesError.message, product_id: productId });
      } else {
        await logger.info('Deleted matches', userId, { match_count: matchIds.length, product_id: productId });
      }
    }

    // Step 4: Delete all NON-completed trade_requests related to this product
    const { error: tradeRequestsError } = await supabase
      .from('trade_requests')
      .delete()
      .or(`user_product_id.eq.${productId},other_product_id.eq.${productId}`)
      .neq('status', 'completed');

    if (tradeRequestsError) {
      await logger.error('Failed to delete trade requests', userId, { error: tradeRequestsError.message, product_id: productId });
    } else {
      await logger.info('Deleted trade requests for product', userId, { product_id: productId });
    }

    // Step 5: Delete match_feedback (likes/dislikes) related to this product
    const { error: feedbackError } = await supabase
      .from('match_feedback')
      .delete()
      .or(`user_product_id.eq.${productId},other_product_id.eq.${productId}`);

    if (feedbackError) {
      await logger.warning('Failed to delete match feedback', userId, { error: feedbackError.message, product_id: productId });
    }

    // Step 6: Soft-delete the product — mark as 'deleted' so it is hidden from
    // listings and swipe suggestions, but the row is preserved so completed-deal
    // history can still reference the product title and image.
    const { error } = await supabase
      .from('products')
      .update({ status: 'deleted' })
      .eq('id', productId);
    if (error) {
      await logger.error('Failed to soft-delete product', userId, { error: error.message, product_id: productId });
      return res.status(500).json({ success: false, message: 'Failed to delete product' });
    }

    await logger.success('Product soft-deleted successfully', userId, {
      product_id: productId,
      deleted_matches: matchIds.length
    });

    return res.json({
      success: true,
      message: 'Product deleted successfully',
      deleted_matches: matchIds.length
    });
  } catch (error: any) {
    await logger.error('Error during product deletion', userId, { error: error.message, product_id: productId });
    return res.status(500).json({
      success: false,
      message: 'An error occurred while deleting the product',
      error: error.message
    });
  }
});

// ---------- Activate Product ----------
router.post('/activate_product/:id/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  const productId = Number(req.params.id);

  if (!productId || isNaN(productId)) {
    return res.status(400).json({ success: false, message: 'Invalid product ID' });
  }

  // Verify product ownership
  const { data: product, error: fetchErr } = await supabase
    .from('products')
    .select('id, user_id, status')
    .eq('id', productId)
    .maybeSingle();

  if (fetchErr || !product) {
    return res.status(404).json({ success: false, message: 'Product not found' });
  }

  if (product.user_id !== userId) {
    return res.status(403).json({ success: false, message: 'Not your product' });
  }

  if (product.status === 'active') {
    return res.json({ success: true, message: 'Product is already active' });
  }

  const { error: updateErr } = await supabase
    .from('products')
    .update({ status: 'active' })
    .eq('id', productId);

  if (updateErr) {
    await logger.error('Failed to activate product', userId, { error: updateErr.message, product_id: productId });
    return res.status(500).json({ success: false, message: 'Failed to activate product' });
  }

  await logger.info('Product activated', userId, { product_id: productId });
  return res.json({ success: true, message: 'Product activated successfully' });
});

// ---------- Trade Preferences ----------
router.post('/api/trade/preferences/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  const tradeRadius = String(req.body?.trade_radius ?? req.body?.tradeRadius ?? '500');
  const interests = Array.isArray(req.body?.interests) ? req.body.interests : [];

  // Extract meeting preference field with default
  const meetingPreference = String(req.body?.meeting_preference ?? 'public_place');

  // Upsert preference row with meeting preference
  await supabase.from('trade_preferences').upsert({
    user_id: userId,
    trade_radius: tradeRadius,
    meeting_preference: meetingPreference,
  });

  // Replace category preferences (interests retired -> categories)
  if (interests.length) {
    await supabase.from('trade_preference_categories').delete().eq('user_id', userId);
    await supabase.from('trade_preference_categories').insert(
      interests.map((i: any) => ({ user_id: userId, category_id: Number(i.id ?? i) }))
    );
  }

  return res.json({ success: true, message: 'Saved' });
});

router.get('/api/trade/getuserpreferences/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);

  // Select fields including meeting preference
  const pref = await supabase
    .from('trade_preferences')
    .select('trade_radius, meeting_preference')
    .eq('user_id', userId)
    .maybeSingle();

  const ints = await supabase
    .from('trade_preference_categories')
    .select('category_id, categories(name)')
    .eq('user_id', userId);

  const interests = (ints.data || []).map((r: any) => ({ id: r.category_id, interest_name: r.categories?.name || '' }));

  return res.json({
    success: true,
    message: 'OK',
    trade_radius: (pref.data as any)?.trade_radius ?? '500',
    meeting_preference: (pref.data as any)?.meeting_preference ?? 'public_place',
    interests,
  });
});

// ---------- Matching / Feedback / Trades (minimal compatible shapes) ----------
router.get('/api/trade/api/nearby-users/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  const includeInteracted = req.query.include_interacted === 'true'; // Query param to include already-liked products

  try {
    // Get current user's info (location and trade radius)
    const { data: currentUser } = await supabase
      .from('users')
      .select('latitude, longitude')
      .eq('id', userId)
      .maybeSingle();

    if (!currentUser || !currentUser.latitude || !currentUser.longitude) {
      return res.json({
        success: true,
        message: 'User location not set',
        matching_products: [],
      });
    }

    // Get current user's trade radius preference
    const { data: tradePreference } = await supabase
      .from('trade_preferences')
      .select('trade_radius')
      .eq('user_id', userId)
      .maybeSingle();

    const tradeRadiusKm = tradePreference?.trade_radius
      ? parseFloat(tradePreference.trade_radius)
      : 500; // Default 500km

    // Get current user's products
    const { data: userProducts } = await supabase
      .from('products')
      .select('*')
      .eq('user_id', userId)
      .eq('status', 'active')
      .gt('quantity', 0);

    // F1 (#16): a user with no products can ask for a demo deck (new app sends ?demo=true).
    // Their side of each pair is a placeholder; demo swipes are never saved by the app.
    const demo = req.query.demo === 'true' && (!userProducts || userProducts.length === 0);
    if (!demo && (!userProducts || userProducts.length === 0)) {
      return res.json({
        success: true,
        message: 'No products found',
        matching_products: [],
      });
    }
    const myProducts: any[] = demo
      ? [{ id: -1, title: '', description: '', min_price: 0, max_price: 0, quantity: 1,
           image: '', images: [], product_condition: '', status: 'active', category_id: null, user_id: userId }]
      : (userProducts as any[]);

    // Get user's existing feedback to filter out already-interacted products
    const { data: existingFeedback } = await supabase
      .from('match_feedback')
      .select('user_product_id, other_product_id, has_like, has_dislike, created_at')
      .eq('user_id', userId);

    // Comment #11: a dislike hides the deal for DISLIKE_HIDE_DAYS, then it comes back.
    // created_at is the time of the latest swipe (each swipe replaces the row).
    const DISLIKE_HIDE_DAYS = 7;
    const dislikeCutoff = Date.now() - DISLIKE_HIDE_DAYS * 24 * 60 * 60 * 1000;

    // Create sets of interacted product pairs
    const likedPairs = new Set<string>(); // Products user liked (can show again)
    const dislikedPairs = new Set<string>(); // Disliked within the last 7 days (don't show)
    let expiredDislikes = 0;
    if (existingFeedback) {
      for (const feedback of existingFeedback) {
        const pairKey = `${feedback.user_product_id}-${feedback.other_product_id}`;
        if (feedback.has_like) {
          likedPairs.add(pairKey);
        }
        if (feedback.has_dislike) {
          const swipedAt = feedback.created_at ? new Date(feedback.created_at).getTime() : 0;
          if (swipedAt >= dislikeCutoff) dislikedPairs.add(pairKey);
          else expiredDislikes++;
        }
      }
    }
          // Comment #9: preferred categories rank the deck (trade preferences; else sign-up interests)
    const { data: prefCats } = await supabase
      .from('trade_preference_categories')
      .select('category_id')
      .eq('user_id', userId);
    let preferredCategories = new Set<number>((prefCats ?? []).map((r: any) => Number(r.category_id)));
    if (preferredCategories.size === 0) {
      const { data: interestCats } = await supabase
        .from('user_categories')
        .select('category_id')
        .eq('user_id', userId);
      preferredCategories = new Set<number>((interestCats ?? []).map((r: any) => Number(r.category_id)));
    }
    

    // Get all other users' products with user location info
    const { data: otherProducts } = await supabase
      .from('products')
      .select('*, users!inner(id, username, latitude, longitude)')
      .neq('user_id', userId)
      .eq('status', 'active')
      .gt('quantity', 0);

    if (!otherProducts || otherProducts.length === 0) {
      return res.json({
        success: true,
        message: 'No nearby products found',
        matching_products: [],
      });
    }

    // Helper function to calculate distance using Haversine formula
    function calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
      const R = 6371; // Earth's radius in km
      const dLat = (lat2 - lat1) * Math.PI / 180;
      const dLon = (lon2 - lon1) * Math.PI / 180;
      const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
      const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      return R * c; // Distance in km
    }
    
    const blocked = await blockedUserIds(userId);
    // Build matching products array
    const matchingProducts: any[] = [];
    const alreadyLikedProducts: any[] = []; // Products user already liked (for fallback)
    let skippedDisliked = 0;

    for (const userProduct of myProducts) {
      for (const otherProduct of otherProducts) {
                if (blocked.has(String((otherProduct as any).user_id))) continue;
        const otherUser = (otherProduct as any).users;

        // Skip if other user doesn't have location
        if (!otherUser || !otherUser.latitude || !otherUser.longitude) {
          continue;
        }

        // Calculate distance
        const distance = calculateDistance(
          parseFloat(currentUser.latitude),
          parseFloat(currentUser.longitude),
          parseFloat(otherUser.latitude),
          parseFloat(otherUser.longitude)
        );

        // Filter by trade radius
        if (distance > tradeRadiusKm) {
          continue;
        }

        // Price-range overlap (skip only when BOTH sides have a real max)
        const uMin = parseFloat(userProduct.min_price || '0');
        const uMax = parseFloat(userProduct.max_price || '0');
        const oMin = parseFloat(otherProduct.min_price || '0');
        const oMax = parseFloat(otherProduct.max_price || '0');
        if (uMax > 0 && oMax > 0) {
          const overlaps = uMin <= oMax && oMin <= uMax;
          if (!overlaps) continue;
        }

        const pairKey = `${userProduct.id}-${otherProduct.id}`;
        const wasDisliked = dislikedPairs.has(pairKey);
        const wasLiked = likedPairs.has(pairKey);

        // Always skip disliked products
        if (wasDisliked) {
          skippedDisliked++;
          continue;
        }

        const productData = {
          user_product: {
            id: userProduct.id,
            title: userProduct.title || '',
            description: userProduct.description || '',
            min_price: String(userProduct.min_price || '0'),
            max_price: String(userProduct.max_price || '0'),
            quantity: userProduct.quantity || 1,
            image: userProduct.image || '',
            images: userProduct.images || [],
            product_condition: userProduct.product_condition || '',
            status: userProduct.status || 'active',
            category: userProduct.category_id || 0,
            user: userProduct.user_id || '',
          },
          other_product: {
            id: otherProduct.id,
            title: otherProduct.title || '',
            description: otherProduct.description || '',
            min_price: String(otherProduct.min_price || '0'),
            max_price: String(otherProduct.max_price || '0'),
            quantity: otherProduct.quantity || 1,
            image: otherProduct.image || '',
            images: otherProduct.images || [],
            product_condition: otherProduct.product_condition || '',
            status: otherProduct.status || 'active',
            category: otherProduct.category_id || 0,
            user: otherProduct.user_id || '',
          },
          nearby_user: {
            id: otherUser.id || '',
            username: otherUser.username || '',
            latitude: parseFloat(otherUser.latitude) || 0.0,
            longitude: parseFloat(otherUser.longitude) || 0.0,
            trade_radius: String(tradeRadiusKm),
          },

          matching_interest_count:
            userProduct.category_id && otherProduct.category_id &&
            userProduct.category_id === otherProduct.category_id ? 1 : 0,

          // #9: 2 = their item is in my preferred categories, +1 = same category as my item
          rank_score:
            (preferredCategories.has(Number(otherProduct.category_id)) ? 2 : 0) +
            (userProduct.category_id && userProduct.category_id === otherProduct.category_id ? 1 : 0),
          distance_km: Math.round(distance * 10) / 10,

          already_liked: wasLiked,
        };

        // Separate already-liked products from new products
        if (wasLiked && !includeInteracted) {
          alreadyLikedProducts.push(productData);
        } else {
          matchingProducts.push(productData);
        }
      }
    }

    console.log(`Found ${matchingProducts.length} new products, ${alreadyLikedProducts.length} already liked, ${skippedDisliked} disliked, ${expiredDislikes} dislikes expired for user ${userId}`);
    // Rank most-relevant first: category match, then closeness
    // #9: rank by preference score, then nearest first (same rule for the liked fallback)
    const byRank = (a: any, b: any) => (b.rank_score - a.rank_score) || (a.distance_km - b.distance_km);
    matchingProducts.sort(byRank);
    alreadyLikedProducts.sort(byRank);
    if (demo) matchingProducts.splice(20);

    return res.json({
      success: true,
      message: 'OK',
      matching_products: matchingProducts,
      already_liked_products: alreadyLikedProducts, // Send liked products separately for fallback
      total_nearby: matchingProducts.length + alreadyLikedProducts.length,
      skipped_disliked: skippedDisliked,
      is_demo: demo,
    });
  } catch (error) {
    console.error('Error fetching nearby users:', error);
    return res.status(500).json({
      success: false,
      message: 'Error fetching products',
      matching_products: [],
    });
  }
});

router.post('/api/trade/create-matchfeedback/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  const body = req.body;

  console.log('=== CREATE MATCH FEEDBACK ===');
  console.log('User ID from token:', userId);
  console.log('Request body:', JSON.stringify(body, null, 2));

  try {
    // Extract fields from request body
    const nearbyUserId = body.nearby_user || body.nearbyUser;
    const userProductId = body.user_product || body.userProduct;
    const nearbyUserProductId = body.nearby_user_product || body.nearbyUserProduct;
    const feedback = body.feedback; // 'like' or 'dislike'
    const hasLike = body.has_like === true || body.hasLike === true || feedback === 'like';
    const hasDislike = body.has_dislike === true || body.hasDislike === true || feedback === 'dislike';

    console.log('Parsed values:', { nearbyUserId, userProductId, nearbyUserProductId, feedback, hasLike, hasDislike });

    // Validate required fields
    if (!nearbyUserId || !userProductId || !nearbyUserProductId || !feedback) {
      console.log('Validation failed - missing fields');
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: nearby_user, user_product, nearby_user_product, feedback'
      });
    }

    // Ensure product IDs are integers
    const userProductIdInt = typeof userProductId === 'number' ? userProductId : parseInt(String(userProductId), 10);
    const nearbyUserProductIdInt = typeof nearbyUserProductId === 'number' ? nearbyUserProductId : parseInt(String(nearbyUserProductId), 10);

    console.log('Parsed product IDs:', { userProductIdInt, nearbyUserProductIdInt });

    // Use upsert to handle both insert and update
    // First, delete any existing feedback for this combination to avoid constraint issues
    const { error: deleteError } = await supabase
      .from('match_feedback')
      .delete()
      .eq('user_id', userId)
      .eq('nearby_user_id', nearbyUserId)
      .eq('user_product_id', userProductIdInt)
      .eq('other_product_id', nearbyUserProductIdInt);

    if (deleteError) {
      console.log('Delete error (may be OK if no existing record):', deleteError);
    }

    // Now insert the new feedback
    const insertData = {
      user_id: userId,
      nearby_user_id: nearbyUserId,
      user_product_id: userProductIdInt,
      other_product_id: nearbyUserProductIdInt,
      has_like: hasLike,
      has_dislike: hasDislike,
    };
    console.log('Insert data:', insertData);

    const { data: feedbackData, error: insertError } = await supabase
      .from('match_feedback')
      .insert(insertData)
      .select()
      .maybeSingle();

    if (insertError) {
      console.error('Error creating match feedback:', insertError);
      console.error('Full error details:', JSON.stringify(insertError, null, 2));
      return res.status(500).json({ success: false, message: 'Failed to save feedback', error: insertError.message });
    }
    console.log('Insert successful:', feedbackData);

    // Check for mutual match if this was a like
    let isMutualMatch = false;
    let mutualMatchData: any = null;

    if (hasLike) {
      // Check if the other user has also liked our product
      // The other user's feedback would have:
      // - user_id = nearbyUserId (the other user)
      // - nearby_user_id = userId (current user)
      // - user_product_id = nearbyUserProductId (their product that we liked)
      // - other_product_id = userProductId (our product)
      const { data: otherFeedback } = await supabase
        .from('match_feedback')
        .select('*')
        .eq('user_id', nearbyUserId)
        .eq('nearby_user_id', userId)
        .eq('user_product_id', nearbyUserProductId)
        .eq('other_product_id', userProductId)
        .eq('has_like', true)
        .maybeSingle();

      if (otherFeedback) {
        isMutualMatch = true;
        mutualMatchData = otherFeedback;
        console.log(`🎉 MUTUAL MATCH DETECTED! User ${userId} and ${nearbyUserId} both liked each other's products`);

        // Auto-create match record
        // Check if match already exists FOR THESE SPECIFIC PRODUCTS
        const { data: existingMatch } = await supabase
          .from('matches')
          .select('*')
          .or(`and(user1_id.eq.${userId},user2_id.eq.${nearbyUserId},user1_product_id.eq.${userProductIdInt},user2_product_id.eq.${nearbyUserProductIdInt}),and(user1_id.eq.${nearbyUserId},user2_id.eq.${userId},user1_product_id.eq.${nearbyUserProductIdInt},user2_product_id.eq.${userProductIdInt})`)
          .maybeSingle();

        if (!existingMatch) {
          // Create new match - insert without joins first
          const { data: newMatch, error: matchError } = await supabase
            .from('matches')
            .insert({
              user1_id: userId,
              user2_id: nearbyUserId,
              user1_product_id: userProductIdInt,
              user2_product_id: nearbyUserProductIdInt,
              status: 'active'
            })
            .select('*')
            .single();

          if (!matchError && newMatch) {
            console.log('Match record created:', newMatch.id);

            // Fetch users separately (no foreign keys needed)
            const { data: users } = await supabase
              .from('users')
              .select('id, username')
              .in('id', [userId, nearbyUserId]);

            // Fetch products separately (no foreign keys needed)
            const { data: products } = await supabase
              .from('products')
              .select('id, title, image, min_price, max_price, product_condition')
              .in('id', [userProductIdInt, nearbyUserProductIdInt]);

            const user1Data = users?.find((u: any) => u.id === userId);
            const user2Data = users?.find((u: any) => u.id === nearbyUserId);
            const product1Data = products?.find((p: any) => p.id === userProductIdInt);
            const product2Data = products?.find((p: any) => p.id === nearbyUserProductIdInt);

            mutualMatchData = {
              ...mutualMatchData,
              match: {
                id: newMatch.id,
                user1_id: newMatch.user1_id,
                user2_id: newMatch.user2_id,
                user1_product_id: newMatch.user1_product_id,
                user2_product_id: newMatch.user2_product_id,
                matched_at: newMatch.matched_at,
                status: newMatch.status,
                my_product: product1Data,
                their_product: product2Data,
                other_user: user2Data
              }
            };
            console.log('✅ Match data built successfully:', JSON.stringify(mutualMatchData, null, 2));

            // Send push notifications to BOTH users about the match
            try {
              // Fetch FCM tokens for both users
              const { data: usersForNotif } = await supabase
                .from('users')
                .select('id, fcm_token')
                .in('id', [userId, nearbyUserId]);

              const currentUserToken = usersForNotif?.find((u: any) => u.id === userId)?.fcm_token;
              const otherUserToken = usersForNotif?.find((u: any) => u.id === nearbyUserId)?.fcm_token;

              // Notify current user about their match
              if (currentUserToken && product2Data) {
                await sendMatchNotification(
                  currentUserToken,
                  product2Data.title || 'a product',
                  newMatch.id
                );
              }

              // Notify the other user about the match
              if (otherUserToken && product1Data) {
                await sendMatchNotification(
                  otherUserToken,
                  product1Data.title || 'a product',
                  newMatch.id
                );
              }
              console.log('[Push] Match notifications sent');
            } catch (notifError) {
              console.log('[Push] Failed to send match notifications:', notifError);
            }
          } else if (matchError) {
            console.error('Error creating match record:', matchError);
          }
        } else {
          console.log('Match already exists:', existingMatch.id);

          // Fetch match record
          const { data: fullMatch } = await supabase
            .from('matches')
            .select('*')
            .eq('id', existingMatch.id)
            .single();

          if (fullMatch) {
            // Fetch users separately
            const { data: users } = await supabase
              .from('users')
              .select('id, username')
              .in('id', [fullMatch.user1_id, fullMatch.user2_id]);

            // Fetch products separately
            const { data: products } = await supabase
              .from('products')
              .select('id, title, image, min_price, max_price, product_condition')
              .in('id', [fullMatch.user1_product_id, fullMatch.user2_product_id]);

            const isUser1 = fullMatch.user1_id === userId;
            const user1Data = users?.find((u: any) => u.id === fullMatch.user1_id);
            const user2Data = users?.find((u: any) => u.id === fullMatch.user2_id);
            const product1Data = products?.find((p: any) => p.id === fullMatch.user1_product_id);
            const product2Data = products?.find((p: any) => p.id === fullMatch.user2_product_id);

            mutualMatchData = {
              ...mutualMatchData,
              match: {
                id: fullMatch.id,
                user1_id: fullMatch.user1_id,
                user2_id: fullMatch.user2_id,
                user1_product_id: fullMatch.user1_product_id,
                user2_product_id: fullMatch.user2_product_id,
                matched_at: fullMatch.matched_at,
                status: fullMatch.status,
                my_product: isUser1 ? product1Data : product2Data,
                their_product: isUser1 ? product2Data : product1Data,
                other_user: isUser1 ? user2Data : user1Data
              }
            };
            console.log('✅ Existing match data built successfully');
          }
        }
      }
    }

    return res.status(201).json({
      success: true,
      message: 'Saved',
      data: feedbackData,
      is_mutual_match: isMutualMatch,
      mutual_match_data: mutualMatchData,
    });
  } catch (error) {
    console.error('Error in create-matchfeedback:', error);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

router.get('/api/trade/matchfeedback/user/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);

  // Only return products the user LIKED (not dislikes)
  // First, get the match feedback records
  const { data: feedbackData, error: feedbackError } = await supabase
    .from('match_feedback')
    .select('*')
    .eq('user_id', userId)
    .eq('has_like', true);

  if (feedbackError) {
    console.error('Error fetching liked products:', feedbackError);
    return res.json({ success: true, message: 'OK', data: [] });
  }

  if (!feedbackData || feedbackData.length === 0) {
    return res.json({ success: true, message: 'OK', data: [] });
  }

  // Now fetch the products for each feedback item
  const enrichedData = await Promise.all(feedbackData.map(async (item: any) => {
    const [userProductResult, otherProductResult] = await Promise.all([
      supabase.from('products').select('*').eq('id', item.user_product_id).maybeSingle(),
      supabase.from('products').select('*').eq('id', item.other_product_id).maybeSingle(),
    ]);

    return {
      ...item,
      user_product: userProductResult.data,
      other_product: otherProductResult.data,
    };
  }));

  const data = enrichedData;
  const error = null;

  // Transform data to match the Flutter model expectations
  // Flutter LikeData model expects specific field names and formats
  const transformedData = (data || []).map((item: any) => {
    // Transform user_product to match LikeUserProduct model
    const userProduct = item.user_product ? {
      id: item.user_product.id,
      title: item.user_product.title || '',
      min_price: String(item.user_product.min_price || '0'),
      max_price: String(item.user_product.max_price || '0'),
      image: item.user_product.image || '',
      product_condition: item.user_product.product_condition || '',
      status: item.user_product.status || 'active',
      category: item.user_product.category_id || 0,
      user: item.user_product.user_id || '',
    } : null;

    // Transform other_product to match LikeUserProduct model
    // Flutter expects 'nearby_user_product' key
    const otherProduct = item.other_product ? {
      id: item.other_product.id,
      title: item.other_product.title || '',
      min_price: String(item.other_product.min_price || '0'),
      max_price: String(item.other_product.max_price || '0'),
      image: item.other_product.image || '',
      product_condition: item.other_product.product_condition || '',
      status: item.other_product.status || 'active',
      category: item.other_product.category_id || 0,
      user: item.other_product.user_id || '',
    } : null;

    return {
      id: item.id,
      user_id: item.user_id,
      nearby_user_id: item.nearby_user_id,
      user_product_id: item.user_product_id,
      other_product_id: item.other_product_id,
      has_like: item.has_like,
      has_dislike: item.has_dislike,
      feedback: item.has_like ? 'like' : 'dislike',
      created_at: item.created_at,
      updated_at: item.updated_at,
      user_product: userProduct,
      nearby_user_product: otherProduct, // Flutter expects this key name
    };
  });

  console.log(`Found ${transformedData.length} liked products for user ${userId}`);
  return res.json({ success: true, message: 'OK', data: transformedData });
});

// GET /api/trade/disliked-products/ - Fetch all disliked products (refused matches)
router.get('/api/trade/disliked-products/', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = uid(req);
    await logger.info('Fetching disliked products history', userId);

    // Get all disliked feedback records for user
    const { data: dislikedFeedback, error } = await supabase
      .from('match_feedback')
      .select('id, user_product_id, other_product_id, nearby_user_id, created_at')
      .eq('user_id', userId)
      .eq('has_dislike', true)
      .order('created_at', { ascending: false });

    if (error) {
      await logger.error('Error fetching disliked products', userId, { error: error.message });
      return res.status(500).json({ success: false, message: 'Failed to fetch disliked products' });
    }

    if (!dislikedFeedback || dislikedFeedback.length === 0) {
      return res.json({ success: true, message: 'OK', data: [] });
    }

    // Enrich with product and user details
    const enrichedData = await Promise.all(
      dislikedFeedback.map(async (feedback) => {
        // Fetch user's product
        const { data: userProduct } = await supabase
          .from('products')
          .select('id, title, min_price, max_price, image, product_condition, status, category_id')
          .eq('id', feedback.user_product_id)
          .maybeSingle();

        // Fetch other user's product
        const { data: otherProduct } = await supabase
          .from('products')
          .select('id, title, min_price, max_price, image, product_condition, status, category_id, user_id')
          .eq('id', feedback.other_product_id)
          .maybeSingle();

        // Fetch other user info
        const { data: otherUser } = await supabase
          .from('users')
          .select('id, username, first_name, last_name, latitude, longitude')
          .eq('id', feedback.nearby_user_id)
          .maybeSingle();

        // Calculate cooldown status
        const dislikedAt = new Date(feedback.created_at);
        const now = new Date();
        const cooldownMs = 48 * 60 * 60 * 1000; // 2 days in milliseconds
        const elapsedMs = now.getTime() - dislikedAt.getTime();
        const canReSwipe = elapsedMs >= cooldownMs;
        const timeUntilAvailable = canReSwipe ? 0 : cooldownMs - elapsedMs;

        return {
          id: feedback.id,
          user_product: userProduct ? {
            id: userProduct.id,
            title: userProduct.title,
            min_price: userProduct.min_price,
            max_price: userProduct.max_price,
            image: userProduct.image,
            product_condition: userProduct.product_condition,
            status: userProduct.status,
            category: userProduct.category_id
          } : null,
          other_product: otherProduct ? {
            id: otherProduct.id,
            title: otherProduct.title,
            min_price: otherProduct.min_price,
            max_price: otherProduct.max_price,
            image: otherProduct.image,
            product_condition: otherProduct.product_condition,
            status: otherProduct.status,
            category: otherProduct.category_id,
            user_id: otherProduct.user_id
          } : null,
          other_user: otherUser ? {
            id: otherUser.id,
            username: otherUser.username,
            first_name: otherUser.first_name,
            last_name: otherUser.last_name,
            full_name: `${otherUser.first_name || ''} ${otherUser.last_name || ''}`.trim() || otherUser.username
          } : null,
          disliked_at: feedback.created_at,
          can_re_swipe: canReSwipe,
          time_until_available: timeUntilAvailable
        };
      })
    );

    // Filter out records where products or users no longer exist
    const validData = enrichedData.filter(d => d.user_product && d.other_product && d.other_user);

    await logger.success('Disliked products fetched', userId, { count: validData.length });

    return res.json({
      success: true,
      message: 'OK',
      data: validData
    });
  } catch (error: any) {
    console.error('Error in get disliked products:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      error: error.message
    });
  }
});

// DELETE /api/trade/disliked-products/:feedbackId/ - Remove a dislike record
router.delete('/api/trade/disliked-products/:feedbackId/', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = uid(req);
    const feedbackId = Number(req.params.feedbackId);

    if (!feedbackId) {
      return res.status(400).json({ success: false, message: 'Feedback ID is required' });
    }

    await logger.info('Removing dislike record', userId, { feedback_id: feedbackId });

    // Verify the feedback belongs to the user
    const { data: feedback, error: fetchError } = await supabase
      .from('match_feedback')
      .select('user_id, other_product_id')
      .eq('id', feedbackId)
      .single();

    if (fetchError || !feedback) {
      return res.status(404).json({ success: false, message: 'Dislike record not found' });
    }

    if (feedback.user_id !== userId) {
      return res.status(403).json({ success: false, message: 'Unauthorized' });
    }

    // Delete the feedback record
    const { error } = await supabase
      .from('match_feedback')
      .delete()
      .eq('id', feedbackId);

    if (error) {
      await logger.error('Failed to remove dislike', userId, { error: error.message });
      return res.status(500).json({ success: false, message: 'Failed to remove dislike' });
    }

    await logger.success('Dislike record removed', userId, {
      feedback_id: feedbackId,
      product_id: feedback.other_product_id
    });

    return res.json({
      success: true,
      message: 'Dislike removed successfully',
      product_id: feedback.other_product_id
    });
  } catch (error: any) {
    console.error('Error removing dislike:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      error: error.message
    });
  }
});

// ---------- Ratings (D2: #22, #23) ----------
const rateBody = z.object({
  match_id: z.coerce.number().int().positive(),
  stars: z.coerce.number().int().min(1).max(5),
});

/** Average (1 decimal) and count of stars a user has received. */
async function ratingSummary(userId: string): Promise<{ average: number | null; count: number }> {
  const { data } = await supabase.from('user_ratings').select('stars').eq('rated_id', userId);
  const stars = (data ?? []).map((r: any) => Number(r.stars));
  const count = stars.length;
  const average = count ? Math.round((stars.reduce((a, b) => a + b, 0) / count) * 10) / 10 : null;
  return { average, count };
}

/** The match if I'm in it, plus the other user's id. */
async function myMatch(matchId: number, userId: string) {
  const { data: match } = await supabase
    .from('matches')
    .select('id, user1_id, user2_id, status')
    .eq('id', matchId)
    .maybeSingle();
  if (!match || (match.user1_id !== userId && match.user2_id !== userId)) return null;
  const otherId = match.user1_id === userId ? match.user2_id : match.user1_id;
  return { match, otherId: String(otherId) };
}

// POST /api/ratings/  { match_id, stars }  — rate the other person (only after completion)
router.post('/api/ratings/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  const parsed = rateBody.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'Invalid rating' });
  const { match_id, stars } = parsed.data;

  try {
    const found = await myMatch(match_id, userId);
    if (!found) return res.status(404).json({ success: false, message: 'Match not found' });
    if (found.match.status !== 'completed') {
      return res.status(409).json({ success: false, message: 'You can rate after the trade is completed.' });
    }

    const { error } = await supabase
      .from('user_ratings')
      .upsert(
        { match_id, rater_id: userId, rated_id: found.otherId, stars, created_at: new Date().toISOString() },
        { onConflict: 'match_id,rater_id' },
      );
    if (error) {
      console.error('[Ratings] save failed:', error.message);
      return res.status(500).json({ success: false, message: 'Failed to save rating' });
    }

    console.log(`[Ratings] match=${match_id} rater=${userId} stars=${stars}`);
    return res.json({ success: true, message: 'Saved', data: await ratingSummary(found.otherId) });
  } catch (err: any) {
    console.error('[Ratings] error:', err?.message);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// GET /api/ratings/match/:matchId/  — my stars for this trade + the other person's average
router.get('/api/ratings/match/:matchId/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  const matchId = Number(req.params.matchId);
  if (!matchId) return res.status(400).json({ success: false, message: 'Invalid match' });

  try {
    const found = await myMatch(matchId, userId);
    if (!found) return res.status(404).json({ success: false, message: 'Match not found' });

    const { data: mine } = await supabase
      .from('user_ratings')
      .select('stars')
      .eq('match_id', matchId)
      .eq('rater_id', userId)
      .maybeSingle();

    const summary = await ratingSummary(found.otherId);
    return res.json({
      success: true,
      message: 'OK',
      data: {
        my_stars: mine?.stars ?? null,
        can_rate: found.match.status === 'completed',
        other_user_average: summary.average,
        other_user_count: summary.count,
      },
    });
  } catch (err: any) {
    console.error('[Ratings] error:', err?.message);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// GET /api/trade/trade-requests/:userId/ - Fetch all trade requests for a user
router.get('/api/trade/trade-requests/:userId/', requireAuth, async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const currentUserId = uid(req);

    await logger.info('Fetching trade requests', currentUserId, { userId });

    // Fetch trade requests where user is either requester or receiver
    const { data: tradeRequests, error } = await supabase
      .from('trade_requests')
      .select('*')
      .or(`requester_id.eq.${userId},receiver_id.eq.${userId}`)
      .order('created_at', { ascending: false });

    if (error) {
      await logger.error('Error fetching trade requests', currentUserId, { error: error.message });
      return res.status(500).json({ success: false, message: 'Failed to fetch trade requests' });
    }

    if (!tradeRequests || tradeRequests.length === 0) {
      return res.json({ success: true, message: 'OK', data: [] });
    }

    // Fetch product and user details for each trade request
    const enrichedData = await Promise.all(
      tradeRequests.map(async (trade) => {
        // Fetch user product
        const { data: userProduct } = await supabase
          .from('products')
          .select('id, title, min_price, max_price, image, product_condition, status, category, user_id')
          .eq('id', trade.user_product_id)
          .maybeSingle();

        // Fetch other product
        const { data: otherProduct } = await supabase
          .from('products')
          .select('id, title, min_price, max_price, image, product_condition, status, category, user_id')
          .eq('id', trade.other_product_id)
          .maybeSingle();

        return {
          id: trade.id,
          requester: trade.requester_id,
          receiver: trade.receiver_id,
          user_product: userProduct ? {
            id: userProduct.id,
            title: userProduct.title,
            min_price: userProduct.min_price,
            max_price: userProduct.max_price,
            image: userProduct.image,
            product_condition: userProduct.product_condition,
            status: userProduct.status,
            category: userProduct.category,
            user: userProduct.user_id,
          } : null,
          other_product: otherProduct ? {
            id: otherProduct.id,
            title: otherProduct.title,
            min_price: otherProduct.min_price,
            max_price: otherProduct.max_price,
            image: otherProduct.image,
            product_condition: otherProduct.product_condition,
            status: otherProduct.status,
            category: otherProduct.category,
            user: otherProduct.user_id,
          } : null,
          status: trade.status,
          payment_status: trade.payment_status,
          completed_by_requester: trade.completed_by_requester,
          completed_by_receiver: trade.completed_by_receiver,
          requester_completed_at: trade.requester_completed_at,
          receiver_completed_at: trade.receiver_completed_at,
          created_at: trade.created_at,
          type: 'direct',
        };
      })
    );

    await logger.success('Trade requests fetched successfully', currentUserId, { count: enrichedData.length });
    return res.json({ success: true, message: 'OK', data: enrichedData });
  } catch (error: any) {
    await logger.error('Exception in trade requests fetch', uid(req), { error: error.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// POST /api/trade/trade-requests/create/ - Create a new trade request
router.post('/api/trade/trade-requests/create/', requireAuth, async (req: Request, res: Response) => {
  try {
    const currentUserId = uid(req);
    const { user_product_id, other_product_id, receiver_id, requester_id } = req.body;

    await logger.info('Creating trade request', currentUserId, { user_product_id, other_product_id });

    // Validate required fields
    if (!user_product_id || !other_product_id || !receiver_id || !requester_id) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: user_product_id, other_product_id, receiver_id, requester_id'
      });
    }

    // Verify requester is current user
    if (requester_id !== currentUserId) {
      return res.status(403).json({ success: false, message: 'Unauthorized: Cannot create request for another user' });
    }

    // Check if trade request already exists
    const { data: existing } = await supabase
      .from('trade_requests')
      .select('id')
      .eq('requester_id', requester_id)
      .eq('receiver_id', receiver_id)
      .eq('user_product_id', user_product_id)
      .eq('other_product_id', other_product_id)
      .in('status', ['pending', 'accepted', 'in_progress', 'pending_confirmation'])
      .maybeSingle();

    if (existing) {
      return res.status(409).json({
        success: false,
        message: 'Trade request already exists for these products'
      });
    }

    // Create trade request
    const { data: tradeRequest, error } = await supabase
      .from('trade_requests')
      .insert({
        requester_id,
        receiver_id,
        user_product_id,
        other_product_id,
        status: 'pending',
        payment_status: 'unpaid',
      })
      .select()
      .single();

    if (error) {
      await logger.error('Error creating trade request', currentUserId, { error: error.message });
      return res.status(500).json({ success: false, message: 'Failed to create trade request' });
    }

    await logger.success('Trade request created', currentUserId, { tradeRequestId: tradeRequest.id });
    return res.status(201).json({ success: true, message: 'Trade request created successfully', data: tradeRequest });
  } catch (error: any) {
    await logger.error('Exception in trade request creation', uid(req), { error: error.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// POST /api/trade/accept-requests/:tradeRequestId/ - Accept a trade request
router.post('/api/trade/accept-requests/:tradeRequestId/', requireAuth, async (req: Request, res: Response) => {
  try {
    const currentUserId = uid(req);
    const { tradeRequestId } = req.params;

    await logger.info('Accepting trade request', currentUserId, { tradeRequestId });

    // Fetch trade request
    const { data: tradeRequest, error: fetchError } = await supabase
      .from('trade_requests')
      .select('*')
      .eq('id', tradeRequestId)
      .maybeSingle();

    if (fetchError || !tradeRequest) {
      return res.status(404).json({ success: false, message: 'Trade request not found' });
    }

    // Verify current user is the receiver
    if (tradeRequest.receiver_id !== currentUserId) {
      return res.status(403).json({ success: false, message: 'Unauthorized: Only receiver can accept' });
    }

    // Verify status is pending
    if (tradeRequest.status !== 'pending') {
      return res.status(400).json({
        success: false,
        message: `Cannot accept trade request with status: ${tradeRequest.status}`
      });
    }

    // Update status to accepted
    const { data: updatedTrade, error: updateError } = await supabase
      .from('trade_requests')
      .update({ status: 'accepted' })
      .eq('id', tradeRequestId)
      .select()
      .single();

    if (updateError) {
      await logger.error('Error accepting trade request', currentUserId, { error: updateError.message });
      return res.status(500).json({ success: false, message: 'Failed to accept trade request' });
    }

    await logger.success('Trade request accepted', currentUserId, { tradeRequestId });
    return res.json({ success: true, message: 'Trade request accepted successfully', data: updatedTrade });
  } catch (error: any) {
    await logger.error('Exception in trade request acceptance', uid(req), { error: error.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// POST /api/trade/mark-complete/:tradeRequestId/ - First user marks trade as complete
router.post('/api/trade/mark-complete/:tradeRequestId/', requireAuth, async (req: Request, res: Response) => {
  try {
    const currentUserId = uid(req);
    const { tradeRequestId } = req.params;

    await logger.info('Marking trade as complete', currentUserId, { tradeRequestId });

    // Fetch trade request
    const { data: tradeRequest, error: fetchError } = await supabase
      .from('trade_requests')
      .select('*')
      .eq('id', tradeRequestId)
      .maybeSingle();

    if (fetchError || !tradeRequest) {
      return res.status(404).json({ success: false, message: 'Trade request not found' });
    }

    // Verify current user is part of the trade
    const isRequester = tradeRequest.requester_id === currentUserId;
    const isReceiver = tradeRequest.receiver_id === currentUserId;

    if (!isRequester && !isReceiver) {
      return res.status(403).json({ success: false, message: 'Unauthorized: Not part of this trade' });
    }

    // Verify status is accepted or in_progress
    if (!['pending', 'accepted', 'in_progress'].includes(tradeRequest.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot mark complete. Current status: ${tradeRequest.status}`
      });
    }

    // Check if user already marked complete
    if ((isRequester && tradeRequest.completed_by_requester) || (isReceiver && tradeRequest.completed_by_receiver)) {
      return res.status(400).json({
        success: false,
        message: 'You have already marked this trade as complete'
      });
    }

    // Update completion status
    const updates: any = {
      status: 'pending_confirmation',
    };

    if (isRequester) {
      updates.completed_by_requester = true;
      updates.requester_completed_at = new Date().toISOString();
    } else {
      updates.completed_by_receiver = true;
      updates.receiver_completed_at = new Date().toISOString();
    }

    const { data: updatedTrade, error: updateError } = await supabase
      .from('trade_requests')
      .update(updates)
      .eq('id', tradeRequestId)
      .select()
      .single();

    if (updateError) {
      await logger.error('Error marking trade complete', currentUserId, { error: updateError.message });
      return res.status(500).json({ success: false, message: 'Failed to mark trade as complete' });
    }

    await logger.success('Trade marked as complete', currentUserId, { tradeRequestId });

    // Notify the other party to confirm
    try {
      const otherUserId = isRequester ? tradeRequest.receiver_id : tradeRequest.requester_id;
      const { data: otherUser } = await supabase
        .from('users')
        .select('fcm_token')
        .eq('id', otherUserId)
        .maybeSingle();

      // Fetch product info for the notification
      const productId = isRequester ? tradeRequest.other_product_id : tradeRequest.user_product_id;
      const { data: product } = await supabase
        .from('products')
        .select('title')
        .eq('id', productId)
        .maybeSingle();

      if (otherUser?.fcm_token) {
        await sendTradeConfirmationNeededNotification(
          otherUser.fcm_token,
          product?.title || 'a product',
          parseInt(tradeRequestId)
        );
      }
    } catch (notifError) {
      console.log('[Push] Failed to send trade confirmation notification:', notifError);
    }

    return res.json({
      success: true,
      message: 'Trade marked as complete. Waiting for other party to confirm.',
      data: updatedTrade
    });
  } catch (error: any) {
    await logger.error('Exception in marking trade complete', uid(req), { error: error.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// POST /api/trade/confirm-complete/:tradeRequestId/ - Second user confirms completion
router.post('/api/trade/confirm-complete/:tradeRequestId/', requireAuth, async (req: Request, res: Response) => {
  try {
    const currentUserId = uid(req);
    const { tradeRequestId } = req.params;

    await logger.info('Confirming trade completion', currentUserId, { tradeRequestId });

    // Fetch trade request
    const { data: tradeRequest, error: fetchError } = await supabase
      .from('trade_requests')
      .select('*')
      .eq('id', tradeRequestId)
      .maybeSingle();

    if (fetchError || !tradeRequest) {
      return res.status(404).json({ success: false, message: 'Trade request not found' });
    }

    // Verify current user is part of the trade
    const isRequester = tradeRequest.requester_id === currentUserId;
    const isReceiver = tradeRequest.receiver_id === currentUserId;

    if (!isRequester && !isReceiver) {
      return res.status(403).json({ success: false, message: 'Unauthorized: Not part of this trade' });
    }

    // Verify status is pending_confirmation
    if (tradeRequest.status !== 'pending_confirmation') {
      return res.status(400).json({
        success: false,
        message: `Cannot confirm. Current status: ${tradeRequest.status}`
      });
    }

    // Check if user already confirmed
    if ((isRequester && tradeRequest.completed_by_requester) || (isReceiver && tradeRequest.completed_by_receiver)) {
      return res.status(400).json({
        success: false,
        message: 'You have already confirmed this trade'
      });
    }

    // Update completion status
    const updates: any = {};

    if (isRequester) {
      updates.completed_by_requester = true;
      updates.requester_completed_at = new Date().toISOString();
    } else {
      updates.completed_by_receiver = true;
      updates.receiver_completed_at = new Date().toISOString();
    }

    // Check if both parties have now confirmed
    const bothConfirmed =
      (isRequester ? true : tradeRequest.completed_by_requester) &&
      (isReceiver ? true : tradeRequest.completed_by_receiver);

    if (bothConfirmed) {
      updates.status = 'completed';
      updates.payment_status = 'paid'; // For legacy compatibility
    }

    const { data: updatedTrade, error: updateError } = await supabase
      .from('trade_requests')
      .update(updates)
      .eq('id', tradeRequestId)
      .select()
      .single();

    if (updateError) {
      await logger.error('Error confirming trade completion', currentUserId, { error: updateError.message });
      return res.status(500).json({ success: false, message: 'Failed to confirm trade completion' });
    }

    // When both confirmed, also mark the match as completed
    if (bothConfirmed) {
      try {
        // Update match in both product-order orientations
        await supabase.from('matches').update({ status: 'completed' })
          .eq('user1_product_id', tradeRequest.user_product_id)
          .eq('user2_product_id', tradeRequest.other_product_id);
        await supabase.from('matches').update({ status: 'completed' })
          .eq('user1_product_id', tradeRequest.other_product_id)
          .eq('user2_product_id', tradeRequest.user_product_id);
      } catch (matchUpdateErr) {
        console.error('[Trade] Failed to update match status:', matchUpdateErr);
      }
    }

    await logger.success('Trade completion confirmed', currentUserId, { tradeRequestId, completed: bothConfirmed });

    if (bothConfirmed) {
      try {
        const { data: usersForNotif } = await supabase
          .from('users')
          .select('id, fcm_token')
          .in('id', [tradeRequest.requester_id, tradeRequest.receiver_id]);

        const requesterToken = usersForNotif?.find((u: any) => u.id === tradeRequest.requester_id)?.fcm_token;
        const receiverToken = usersForNotif?.find((u: any) => u.id === tradeRequest.receiver_id)?.fcm_token;

        // Fetch product title for the notification
        const { data: product } = await supabase
          .from('products')
          .select('title')
          .eq('id', tradeRequest.user_product_id)
          .maybeSingle();

        const productTitle = product?.title || 'a product';

        if (requesterToken) {
          await sendTradeCompletedNotification(requesterToken, productTitle, parseInt(tradeRequestId));
        }
        if (receiverToken) {
          await sendTradeCompletedNotification(receiverToken, productTitle, parseInt(tradeRequestId));
        }
      } catch (notifError) {
        console.log('[Push] Failed to send trade completion notifications:', notifError);
      }
    }
    return res.json({
      success: true,
      message: bothConfirmed ? 'Trade completed successfully!' : 'Confirmation recorded. Waiting for other party.',
      data: updatedTrade
    });
  } catch (error: any) {
    await logger.error('Exception in confirming trade completion', uid(req), { error: error.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// POST /api/trade/cancel/:tradeRequestId/ - Cancel a trade request
router.post('/api/trade/cancel/:tradeRequestId/', requireAuth, async (req: Request, res: Response) => {
  try {
    const currentUserId = uid(req);
    const { tradeRequestId } = req.params;

    await logger.info('Cancelling trade request', currentUserId, { tradeRequestId });

    // Fetch trade request
    const { data: tradeRequest, error: fetchError } = await supabase
      .from('trade_requests')
      .select('*')
      .eq('id', tradeRequestId)
      .maybeSingle();

    if (fetchError || !tradeRequest) {
      return res.status(404).json({ success: false, message: 'Trade request not found' });
    }

    // Verify current user is part of the trade
    if (tradeRequest.requester_id !== currentUserId && tradeRequest.receiver_id !== currentUserId) {
      return res.status(403).json({ success: false, message: 'Unauthorized: Not part of this trade' });
    }

    // Cannot cancel completed trades
    if (tradeRequest.status === 'completed') {
      return res.status(400).json({
        success: false,
        message: 'Cannot cancel a completed trade'
      });
    }

    // Update status to cancelled
    const { data: updatedTrade, error: updateError } = await supabase
      .from('trade_requests')
      .update({ status: 'cancelled' })
      .eq('id', tradeRequestId)
      .select()
      .single();

    if (updateError) {
      await logger.error('Error cancelling trade request', currentUserId, { error: updateError.message });
      return res.status(500).json({ success: false, message: 'Failed to cancel trade request' });
    }

    await logger.success('Trade request cancelled', currentUserId, { tradeRequestId });
    return res.json({ success: true, message: 'Trade request cancelled successfully', data: updatedTrade });
  } catch (error: any) {
    await logger.error('Exception in trade cancellation', uid(req), { error: error.message });
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

// Legacy endpoint - kept for backward compatibility
router.post('/api/trade/trade_payment_status/', requireAuth, async (_req: Request, res: Response) => {
  return res.json({ success: true, message: 'OK' });
});

// Trader public profile placeholder
router.get('/api/user/profile/', async (_req: Request, res: Response) => {
  return res.json({ success: true, message: 'OK', data: null });
});

// Test endpoint for logging (for debugging)
router.get('/test-logging/', async (req: Request, res: Response) => {
  try {
    console.log('[Test-Logging] Starting test...');

    // Test write operations
    const writeResults = [];
    writeResults.push(await logger.info('Test log entry', undefined, { test: true, timestamp: new Date().toISOString() }));
    writeResults.push(await logger.warning('Test warning log', undefined, { test: true }));
    writeResults.push(await logger.error('Test error log', undefined, { test: true }));
    writeResults.push(await logger.success('Test success log', undefined, { test: true }));

    // Wait a bit for writes to complete
    await new Promise(resolve => setTimeout(resolve, 500));

    // Try to read logs to verify they were written
    console.log('[Test-Logging] Attempting to read logs...');
    const { data: logs, error: readError } = await supabase
      .from('logs')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(10);

    // Check table existence
    const { error: tableCheckError } = await supabase
      .from('logs')
      .select('id')
      .limit(1);

    if (readError || tableCheckError) {
      const error = readError || tableCheckError;
      console.error('[Test-Logging] Error:', error);
      return res.status(500).json({
        success: false,
        message: 'Failed to access logs table',
        error: error?.message,
        code: error?.code,
        hint: error?.hint,
        details: error?.details,
        troubleshooting: {
          step1: 'Run CREATE_LOGS_TABLE.sql in Supabase SQL Editor',
          step2: 'Verify SUPABASE_SERVICE_ROLE_KEY is set correctly',
          step3: 'Check RLS policies allow service_role to insert/select',
          step4: 'Check backend console for [Logger] error messages'
        }
      });
    }

    // Filter test logs
    const testLogs = (logs || []).filter((log: any) =>
      log.message?.includes('Test') ||
      (log.metadata && typeof log.metadata === 'object' && (log.metadata as any).test === true)
    );

    return res.json({
      success: true,
      message: 'Test logs created',
      logsWritten: 4,
      logsFound: logs?.length || 0,
      testLogsFound: testLogs.length,
      recentLogs: testLogs.slice(0, 5),
      allRecentLogs: (logs || []).slice(0, 5),
      tableExists: true,
      note: 'Check backend console for [Logger] messages to see if writes succeeded'
    });
  } catch (error: any) {
    console.error('[Test-Logging] Exception:', error);
    return res.status(500).json({
      success: false,
      message: 'Error testing logs',
      error: error?.message || String(error),
      stack: error?.stack
    });
  }
});

// =====================================================
// MATCHES & CHAT SYSTEM
// =====================================================

/**
 * Create a match when mutual like is detected
 * Called automatically by match detection logic
 */
 // POST /api/matches/:matchId/mark-complete/ - Mark a match's trade as complete
 router.post('/api/matches/:matchId/mark-complete/', requireAuth, async (req: Request, res: Response) => {
   try {
     const currentUserId = uid(req);
     const matchId = parseInt(req.params.matchId);

     const { data: match } = await supabase
       .from('matches')
       .select('*')
       .eq('id', matchId)
       .maybeSingle();

     if (!match) {
       return res.status(404).json({ success: false, message: 'Match not found' });
     }
     if (match.user1_id !== currentUserId && match.user2_id !== currentUserId) {
       return res.status(403).json({ success: false, message: 'Unauthorized' });
     }

     const isUser1 = match.user1_id === currentUserId;
     const myProductId    = isUser1 ? match.user1_product_id : match.user2_product_id;
     const theirProductId = isUser1 ? match.user2_product_id : match.user1_product_id;
     const otherUserId    = isUser1 ? match.user2_id : match.user1_id;

     // Find existing trade_request for this match
     let { data: tradeRequest } = await supabase
       .from('trade_requests')
       .select('*')
       .or(
         `and(requester_id.eq.${match.user1_id},receiver_id.eq.${match.user2_id},user_product_id.eq.${match.user1_product_id}),` +
         `and(requester_id.eq.${match.user2_id},receiver_id.eq.${match.user1_id},user_product_id.eq.${match.user2_product_id})`
       )
       .not('status', 'in', '("rejected","cancelled")')
       .maybeSingle();

     if (!tradeRequest) {
       // Create one (status=accepted since both users already matched)
       const { data: newTr, error: createErr } = await supabase
         .from('trade_requests')
         .insert({
           requester_id: currentUserId,
           receiver_id: otherUserId,
           user_product_id: myProductId,
           other_product_id: theirProductId,
           status: 'accepted',
         })
         .select()
         .single();
       if (createErr) {
         return res.status(500).json({ success: false, message: 'Failed to create trade request' });
       }
       tradeRequest = newTr;
     }

     // Auto-accept if still pending
     if (tradeRequest.status === 'pending') {
       await supabase.from('trade_requests').update({ status: 'accepted' }).eq('id', tradeRequest.id);
       tradeRequest.status = 'accepted';
     }

     const isRequester = tradeRequest.requester_id === currentUserId;

     // Guard: already marked by this user?
     if ((isRequester && tradeRequest.completed_by_requester) ||
         (!isRequester && tradeRequest.completed_by_receiver)) {
       return res.status(400).json({ success: false, message: 'You have already marked this trade as complete' });
     }

     const otherAlreadyCompleted = isRequester
       ? tradeRequest.completed_by_receiver
       : tradeRequest.completed_by_requester;

     const updates: any = otherAlreadyCompleted
       ? { status: 'completed', completed_by_requester: true, completed_by_receiver: true }
       : {
           status: 'pending_confirmation',
           ...(isRequester
             ? { completed_by_requester: true, requester_completed_at: new Date().toISOString() }
             : { completed_by_receiver: true,  receiver_completed_at:  new Date().toISOString() }),
         };

     const { data: updatedTrade, error: updateError } = await supabase
       .from('trade_requests')
       .update(updates)
       .eq('id', tradeRequest.id)
       .select()
       .single();

     if (updateError) {
       return res.status(500).json({ success: false, message: 'Failed to update trade' });
     }

     // When both users have confirmed, also mark the match row as 'completed'
     // so it appears in GET /api/matches/?status=completed (Completed Deals tab)
     if (otherAlreadyCompleted) {
       await supabase.from('matches').update({ status: 'completed' }).eq('id', matchId);
     }

     return res.json({
       success: true,
       message: otherAlreadyCompleted
         ? 'Trade completed successfully!'
         : 'Trade marked as complete. Waiting for other party to confirm.',
       data: updatedTrade,
     });

   } catch (error: any) {
     console.error('Error in match mark-complete:', error);
     return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
   }
 });
router.post('/api/matches/create/', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = uid(req);
    const body: any = req.body || {};

    const { user1_id, user2_id, user1_product_id, user2_product_id } = body;

    if (!user1_id || !user2_id || !user1_product_id || !user2_product_id) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields: user1_id, user2_id, user1_product_id, user2_product_id'
      });
    }

    // Check if match already exists (either direction)
    const { data: existingMatch } = await supabase
      .from('matches')
      .select('*')
      .or(`and(user1_id.eq.${user1_id},user2_id.eq.${user2_id},user1_product_id.eq.${user1_product_id},user2_product_id.eq.${user2_product_id}),and(user1_id.eq.${user2_id},user2_id.eq.${user1_id},user1_product_id.eq.${user2_product_id},user2_product_id.eq.${user1_product_id})`)
      .maybeSingle();

    if (existingMatch) {
      return res.json({
        success: true,
        message: 'Match already exists',
        data: existingMatch
      });
    }

    // Create new match
    const { data: match, error } = await supabase
      .from('matches')
      .insert({
        user1_id,
        user2_id,
        user1_product_id,
        user2_product_id,
        status: 'active'
      })
      .select()
      .single();

    if (error) {
      console.error('Error creating match:', error);
      return res.status(500).json({
        success: false,
        message: 'Failed to create match',
        error: error.message
      });
    }

    await logger.success('Match created', userId, {
      match_id: match.id,
      user1_id,
      user2_id
    });

    return res.status(201).json({
      success: true,
      message: 'Match created successfully',
      data: match
    });
  } catch (error: any) {
    console.error('Error in create match:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      error: error.message
    });
  }
});

/**
 * Get all matches for the authenticated user
 * Returns matches with other user's name and product details
 */
router.get('/api/matches/', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = uid(req);
    const status = (req.query.status as string) || 'active';

    // Get matches where user is either user1 or user2
    const { data: matches, error } = await supabase
      .from('matches')
      .select(`
        *,
        user1:user1_id (id, username, first_name, last_name, image),
        user2:user2_id (id, username, first_name, last_name, image),
        user1_product:user1_product_id (id, title, image, images),
        user2_product:user2_product_id (id, title, image, images)
      `)
      .or(`user1_id.eq.${userId},user2_id.eq.${userId}`)
      .eq('status', status)
      .order('last_message_at', { ascending: false, nullsFirst: false });

    if (error) {
      console.error('Error fetching matches:', error);
      return res.status(500).json({
        success: false,
        message: 'Failed to fetch matches',
        error: error.message
      });
    }

    // Phase B: hide chats with anyone either side has blocked
    const blocked = await blockedUserIds(userId);
    const visibleMatches = (matches || []).filter((m: any) =>
      !blocked.has(String(m.user1_id === userId ? m.user2_id : m.user1_id)));

    // Transform matches to include the "other" user's info
    const transformedMatches = await Promise.all(visibleMatches.map(async (match: any) => {
      const isUser1 = match.user1_id === userId;
      const otherUser = isUser1 ? match.user2 : match.user1;
      const myProduct = isUser1 ? match.user1_product : match.user2_product;
      const otherProduct = isUser1 ? match.user2_product : match.user1_product;
      const unreadCount = isUser1 ? match.user1_unread_count : match.user2_unread_count;

      // Fetch the last message for this match
      let lastMessage = null;
      const { data: lastMessageData } = await supabase
        .from('messages')
        .select('message_text, message_type')
        .eq('match_id', match.id)
        .order('sent_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (lastMessageData) {
        // #18: photos show as a label in the list, not their URL
        lastMessage = lastMessageData.message_type === 'image' ? '📷 Photo' : lastMessageData.message_text;
      }

      // Look up the trade request that links these two products
      let tradeRequestId = null;
      let tradeRequestStatus: string | null = null;
      if (match.user1_product_id && match.user2_product_id) {
        const { data: tr1 } = await supabase
          .from('trade_requests')
          .select('id, status')
          .eq('user_product_id', match.user1_product_id)
          .eq('other_product_id', match.user2_product_id)
          .order('created_at', { ascending: false })
          .limit(1);
        const { data: tr2 } = await supabase
          .from('trade_requests')
          .select('id, status')
          .eq('user_product_id', match.user2_product_id)
          .eq('other_product_id', match.user1_product_id)
          .order('created_at', { ascending: false })
          .limit(1);
        tradeRequestId = (tr1 && tr1[0] ? tr1[0].id : null) || (tr2 && tr2[0] ? tr2[0].id : null);
        tradeRequestStatus = (tr1 && tr1[0] ? tr1[0].status : null) || (tr2 && tr2[0] ? tr2[0].status : null);

        // No trade request exists yet — auto-create one so mark-complete works
        if (!tradeRequestId) {
          const { data: newTr, error: insertErr } = await supabase
            .from('trade_requests')
            .insert({
              requester_id: match.user1_id,
              receiver_id: match.user2_id,
              user_product_id: match.user1_product_id,
              other_product_id: match.user2_product_id,
              status: 'accepted',
              payment_status: 'unpaid',
            })
            .select('id')
            .single();
          if (insertErr) {
            console.error('Auto-create trade_request failed:', insertErr.message);
          } else {
            tradeRequestId = newTr?.id ?? null;
          }
        }
      }

      return {
        match_id: match.id,
        user1_id: match.user1_id,
        user2_id: match.user2_id,
        matched_at: match.matched_at,
        last_message_at: match.last_message_at,
        last_message: lastMessage,
        status: match.status,
        unread_count: unreadCount,
        other_user: {
          id: otherUser?.id,
          username: otherUser?.username,
          first_name: otherUser?.first_name,
          last_name: otherUser?.last_name,
          full_name: `${otherUser?.first_name || ''} ${otherUser?.last_name || ''}`.trim() || otherUser?.username,
          image: otherUser?.image || null
        },
        my_product: myProduct,
        other_product: otherProduct,
        trade_request_id: tradeRequestId,
        trade_request_status: tradeRequestStatus
      };
    }));

    return res.json({
      success: true,
      message: 'OK',
      data: transformedMatches
    });
  } catch (error: any) {
    console.error('Error in get matches:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      error: error.message
    });
  }
});

/**
 * Get a single match by ID
 * Used for navigation from notifications
 */
router.get('/api/matches/:matchId', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = uid(req);
    const { matchId } = req.params;

    // Get the specific match where user is either user1 or user2
    const { data: match, error } = await supabase
      .from('matches')
      .select(`
        *,
        user1:user1_id (id, username, first_name, last_name, profile_picture_url),
        user2:user2_id (id, username, first_name, last_name, profile_picture_url),
        user1_product:user1_product_id (id, title, image, images),
        user2_product:user2_product_id (id, title, image, images)
      `)
      .eq('id', matchId)
      .or(`user1_id.eq.${userId},user2_id.eq.${userId}`)
      .maybeSingle();

    if (error) {
      console.error('[Matches] Error fetching match:', error);
      return res.status(500).json({
        success: false,
        message: 'Failed to fetch match',
        error: error.message
      });
    }

    if (!match) {
      return res.status(404).json({
        success: false,
        message: 'Match not found'
      });
    }
        const otherIdForBlock = match.user1_id === userId ? match.user2_id : match.user1_id;
    if ((await blockedUserIds(userId)).has(String(otherIdForBlock))) {
      return res.status(404).json({ success: false, message: 'Match not found' });
    }

    // Determine other user and unread count
    const isUser1 = match.user1_id === userId;
    const otherUser = isUser1 ? match.user2 : match.user1;
    const otherProduct = isUser1 ? match.user2_product : match.user1_product;
    const myProduct = isUser1 ? match.user1_product : match.user2_product;
    const unreadCount = isUser1 ? match.user1_unread_count : match.user2_unread_count;

    // Fetch the last message for this match
    let lastMessage = null;
    const { data: lastMessageData } = await supabase
      .from('messages')
      .select('message_text')
      .eq('match_id', match.id)
      .order('sent_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (lastMessageData) {
      lastMessage = lastMessageData.message_text;
    }

    return res.json({
      success: true,
      message: 'OK',
      data: {
        match_id: match.id,
        user1_id: match.user1_id,
        user2_id: match.user2_id,
        matched_at: match.matched_at,
        last_message_at: match.last_message_at,
        last_message: lastMessage,
        status: match.status,
        unread_count: unreadCount,
        other_user: {
          id: otherUser?.id,
          username: otherUser?.username,
          first_name: otherUser?.first_name,
          last_name: otherUser?.last_name,
          profile_picture_url: otherUser?.profile_picture_url,
          full_name: `${otherUser?.first_name || ''} ${otherUser?.last_name || ''}`.trim() || otherUser?.username,
           image: otherUser?.image || null
        },
        my_product: myProduct,
        other_product: otherProduct
      }
    });
  } catch (error: any) {
    console.error('[Matches] Unexpected error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      error: error.message
    });
  }
});

/**
 * Get messages for a specific match
 */
router.get('/api/matches/:matchId/messages/', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = uid(req);
    const matchId = req.params.matchId;

    // Verify user is part of this match
    const { data: match, error: matchError } = await supabase
      .from('matches')
      .select('*')
      .eq('id', matchId)
      .or(`user1_id.eq.${userId},user2_id.eq.${userId}`)
      .single();

    if (matchError || !match) {
      return res.status(404).json({
        success: false,
        message: 'Match not found or access denied'
      });
    }

        // Phase B: no chat between blocked users
    const otherForRead = match.user1_id === userId ? match.user2_id : match.user1_id;
    if ((await blockedUserIds(userId)).has(String(otherForRead))) {
      return res.status(404).json({ success: false, message: 'Match not found or access denied' });
    }
    // Get messages
    const { data: messages, error } = await supabase
      .from('messages')
      .select(`
        *,
        sender:sender_id (id, username, first_name, last_name)
      `)
      .eq('match_id', matchId)
      .order('sent_at', { ascending: true });

    if (error) {
      console.error('Error fetching messages:', error);
      return res.status(500).json({
        success: false,
        message: 'Failed to fetch messages',
        error: error.message
      });
    }

    return res.json({
      success: true,
      message: 'OK',
      data: messages || []
    });
  } catch (error: any) {
    console.error('Error in get messages:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      error: error.message
    });
  }
});

/**
 * Send a message in a match
 */
router.post('/api/matches/:matchId/messages/', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = uid(req);
    const matchId = req.params.matchId;
    const body: any = req.body || {};

    const { message_text, message_type = 'text' } = body;

    if (!message_text || message_text.trim().length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Message text is required'
      });
    }

    // Verify user is part of this match and get receiver info
    const { data: match, error: matchError } = await supabase
      .from('matches')
      .select('*')
      .eq('id', matchId)
      .or(`user1_id.eq.${userId},user2_id.eq.${userId}`)
      .single();

    if (matchError || !match) {
      return res.status(404).json({
        success: false,
        message: 'Match not found or access denied'
      });
    }

    // Determine receiver (the other user in the match)
    const receiverId = match.user1_id === userId ? match.user2_id : match.user1_id;

    // Phase B: no messages between blocked users
    if ((await blockedUserIds(userId)).has(String(receiverId))) {
      return res.status(403).json({ success: false, message: "You can't send messages in this chat." });
    }
    // Insert message
    const { data: message, error } = await supabase
      .from('messages')
      .insert({
        match_id: matchId,
        sender_id: userId,
        receiver_id: receiverId,
        message_text: message_text.trim(),
        message_type
      })
      .select(`
        *,
        sender:sender_id (id, username, first_name, last_name)
      `)
      .single();

    if (error) {
      console.error('Error sending message:', error);
      return res.status(500).json({
        success: false,
        message: 'Failed to send message',
        error: error.message
      });
    }

    await logger.info('Message sent', userId, {
      match_id: matchId,
      message_id: message.id
    });

    // Send push notification to receiver
    try {
      const { data: receiver } = await supabase
        .from('users')
        .select('fcm_token')
        .eq('id', receiverId)
        .maybeSingle();

      const { data: sender } = await supabase
        .from('users')
        .select('username')
        .eq('id', userId)
        .maybeSingle();

      if (receiver?.fcm_token) {
        await sendMessageNotification(
          receiver.fcm_token,
          sender?.username || 'Someone',
          message_text.trim(),
          parseInt(matchId)
        );
      }
    } catch (notifError) {
      console.log('[Push] Failed to send message notification:', notifError);
      // Don't fail the request if notification fails
    }

    return res.status(201).json({
      success: true,
      message: 'Message sent successfully',
      data: message
    });
  } catch (error: any) {
    console.error('Error in send message:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      error: error.message
    });
  }
});

/**
 * D3 (#18): send a photo in a match chat.
 * multipart: "image" (JPEG/PNG/WebP, max 10 MB). Stored as a message with message_type 'image'
 * and the public URL in message_text, so the normal messages endpoint returns it.
 */
router.post('/api/matches/:matchId/images/', requireAuth, upload.single('image'), async (req: Request, res: Response) => {
  const userId = uid(req);
  const matchId = Number(req.params.matchId);
  const file = (req as any).file as MulterFile | undefined;

  if (!matchId) return res.status(400).json({ success: false, message: 'Invalid match' });
  if (!file || !['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
    return res.status(400).json({ success: false, message: 'Please send a JPEG, PNG or WebP image.' });
  }

  try {
    const { data: match } = await supabase
      .from('matches')
      .select('id, user1_id, user2_id')
      .eq('id', matchId)
      .maybeSingle();
    if (!match || (match.user1_id !== userId && match.user2_id !== userId)) {
      return res.status(404).json({ success: false, message: 'Match not found or access denied' });
    }
    const receiverId = String(match.user1_id === userId ? match.user2_id : match.user1_id);

    // Same rule as text messages (B2)
    const blocked = await blockedUserIds(userId);
    if (blocked.has(receiverId)) {
      return res.status(403).json({ success: false, message: "You can't send messages in this chat." });
    }

    const imageUrl = await uploadImageToStorage(file.buffer, file.mimetype, 'chat');

    const { data: message, error } = await supabase
      .from('messages')
      .insert({
        match_id: matchId,
        sender_id: userId,
        receiver_id: receiverId,
        message_text: imageUrl,
        message_type: 'image',
      })
      .select(`
        *,
        sender:sender_id (id, username, first_name, last_name)
      `)
      .single();

    if (error) {
      console.error('[ChatImage] insert failed:', error.message);
      return res.status(500).json({ success: false, message: 'Failed to send photo' });
    }
    console.log(`[ChatImage] match=${matchId} sender=${userId} bytes=${file.size}`);

    // Push, like text messages (body is a label, not the URL)
    try {
      const { data: receiver } = await supabase.from('users').select('fcm_token').eq('id', receiverId).maybeSingle();
      const { data: sender } = await supabase.from('users').select('username').eq('id', userId).maybeSingle();
      if (receiver?.fcm_token) {
        await sendMessageNotification(receiver.fcm_token, sender?.username || 'Someone', '📷 Photo', matchId);
      }
    } catch (notifError) {
      console.log('[Push] Failed to send photo notification:', notifError);
    }

    return res.status(201).json({ success: true, message: 'Photo sent', data: message });
  } catch (err: any) {
    console.error('[ChatImage] error:', err?.message);
    return res.status(500).json({ success: false, message: 'Failed to send photo' });
  }
});

/**
 * Mark messages as read in a match
 */
router.put('/api/matches/:matchId/read/', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = uid(req);
    const matchId = req.params.matchId;

    // Verify user is part of this match
    const { data: match, error: matchError } = await supabase
      .from('matches')
      .select('*')
      .eq('id', matchId)
      .or(`user1_id.eq.${userId},user2_id.eq.${userId}`)
      .single();

    if (matchError || !match) {
      return res.status(404).json({
        success: false,
        message: 'Match not found or access denied'
      });
    }

    // Mark all messages as read
    const { error: updateError } = await supabase
      .from('messages')
      .update({
        is_read: true,
        read_at: new Date().toISOString()
      })
      .eq('match_id', matchId)
      .eq('receiver_id', userId)
      .eq('is_read', false);

    if (updateError) {
      console.error('Error marking messages as read:', updateError);
      return res.status(500).json({
        success: false,
        message: 'Failed to mark messages as read',
        error: updateError.message
      });
    }

    // Reset unread counter for this user
    const isUser1 = match.user1_id === userId;
    const updateField = isUser1 ? 'user1_unread_count' : 'user2_unread_count';

    await supabase
      .from('matches')
      .update({ [updateField]: 0 })
      .eq('id', matchId);

    return res.json({
      success: true,
      message: 'Messages marked as read'
    });
  } catch (error: any) {
    console.error('Error in mark read:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      error: error.message
    });
  }
});

/**
 * TEST endpoint for notification testing
 * TODO: Remove this endpoint after testing
 */
router.post('/api/test/notification', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = uid(req);
    const { type } = req.body; // 'match', 'message', 'trade_completed', 'trade_pending'

    if (!type || !['match', 'message', 'trade_completed', 'trade_pending'].includes(type)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid notification type. Must be one of: match, message, trade_completed, trade_pending'
      });
    }

    // Get user's FCM token
    const { data: user, error: userError } = await supabase
      .from('users')
      .select('fcm_token, username')
      .eq('id', userId)
      .single();

    if (userError || !user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    if (!user.fcm_token) {
      return res.status(400).json({
        success: false,
        message: 'No FCM token found for user. Make sure notifications are enabled.'
      });
    }

    // Send test notification based on type
    let result;
    const testMatchId = 999;
    const testTradeRequestId = 888;

    try {
      if (type === 'match') {
        result = await sendMatchNotification(user.fcm_token, 'Test Product', testMatchId);
      } else if (type === 'message') {
        result = await sendMessageNotification(user.fcm_token, 'Test User', 'This is a test message', testMatchId);
      } else if (type === 'trade_completed') {
        result = await sendTradeCompletedNotification(user.fcm_token, 'Test Product', testTradeRequestId);
      } else if (type === 'trade_pending') {
        result = await sendTradeConfirmationNeededNotification(user.fcm_token, 'Test Product', testTradeRequestId);
      }

      return res.json({
        success: true,
        message: `Test ${type} notification sent`,
        data: {
          fcmToken: user.fcm_token,
          notificationType: type,
          result: result
        }
      });
    } catch (notificationError: any) {
      console.error('[Test] Notification send error:', notificationError);
      return res.status(500).json({
        success: false,
        message: 'Failed to send notification',
        error: notificationError.message
      });
    }
  } catch (error: any) {
    console.error('[Test] Error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
      error: error.message
    });
  }
});

// ==================== Safety: block & report (Phase B) ====================

const REPORT_REASONS = ['spam', 'scam', 'inappropriate', 'offensive', 'prohibited_item', 'harassment', 'other'] as const;

const blockSchema = z.object({ user_id: z.string().min(1) });

const reportSchema = z.object({
  reported_user_id: z.string().min(1).optional(),
  product_id: z.coerce.number().int().positive().optional(),
  match_id: z.coerce.number().int().positive().optional(),
  reason: z.enum(REPORT_REASONS),
  details: z.string().trim().max(1000).optional(),
  also_block: z.boolean().optional(),
}).refine((d) => d.reported_user_id || d.product_id, {
  message: 'reported_user_id or product_id is required',
});

async function insertBlock(blockerId: string, blockedId: string) {
  return supabase
    .from('user_blocks')
    .upsert({ blocker_id: blockerId, blocked_id: blockedId }, { onConflict: 'blocker_id,blocked_id', ignoreDuplicates: true });
}

// Block a user: both sides stop seeing each other's products, chats and messages
router.post('/api/safety/block/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  const parsed = blockSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'user_id is required' });
  const blockedId = parsed.data.user_id;
  if (blockedId === userId) return res.status(400).json({ success: false, message: "You can't block yourself" });

  const { error } = await insertBlock(userId, blockedId);
  if (error) {
    console.error('[Safety] block failed:', error);
    return res.status(500).json({ success: false, message: 'Failed to block user' });
  }
  return res.json({ success: true, message: 'User blocked' });
});

// Unblock (only blocks I made)
router.post('/api/safety/unblock/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  const parsed = blockSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'user_id is required' });

  const { error } = await supabase
    .from('user_blocks')
    .delete()
    .eq('blocker_id', userId)
    .eq('blocked_id', parsed.data.user_id);
  if (error) {
    console.error('[Safety] unblock failed:', error);
    return res.status(500).json({ success: false, message: 'Failed to unblock user' });
  }
  return res.json({ success: true, message: 'User unblocked' });
});

// Users I blocked (for the "Blocked users" screen)
router.get('/api/safety/blocked/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  const { data, error } = await supabase
    .from('user_blocks')
    .select('blocked_id, created_at, blocked:blocked_id (id, username, first_name, last_name, image)')
    .eq('blocker_id', userId)
    .order('created_at', { ascending: false });
  if (error) {
    console.error('[Safety] blocked list failed:', error);
    return res.status(500).json({ success: false, message: 'Failed to load blocked users' });
  }
  const list = (data || []).map((row: any) => ({
    user_id: row.blocked_id,
    username: row.blocked?.username ?? null,
    first_name: row.blocked?.first_name ?? null,
    last_name: row.blocked?.last_name ?? null,
    image: row.blocked?.image ?? null,
    blocked_at: row.created_at,
  }));
  return res.json({ success: true, message: 'OK', data: list });
});

// Report a user and/or a listing; optionally block in the same step
router.post('/api/safety/report/', requireAuth, async (req: Request, res: Response) => {
  const userId = uid(req);
  const parsed = reportSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ success: false, message: parsed.error.issues[0]?.message || 'Invalid report' });
  }
  const r = parsed.data;

  // A listing report: find its owner
  let reportedUserId: string | null = r.reported_user_id ?? null;
  if (!reportedUserId && r.product_id) {
    const { data: product } = await supabase
      .from('products')
      .select('user_id')
      .eq('id', r.product_id)
      .maybeSingle();
    reportedUserId = product?.user_id ? String(product.user_id) : null;
  }
  if (reportedUserId === userId) {
    return res.status(400).json({ success: false, message: "You can't report yourself" });
  }

  const { error } = await supabase.from('user_reports').insert({
    reporter_id: userId,
    reported_user_id: reportedUserId,
    product_id: r.product_id ?? null,
    match_id: r.match_id ?? null,
    reason: r.reason,
    details: r.details || null,
  });
  if (error) {
    console.error('[Safety] report failed:', error);
    return res.status(500).json({ success: false, message: 'Failed to send report' });
  }

  let blocked = false;
  if (r.also_block && reportedUserId) {
    const { error: blockError } = await insertBlock(userId, reportedUserId);
    if (blockError) console.error('[Safety] block after report failed:', blockError);
    else blocked = true;
  }

  console.log(`[Safety] report: reason=${r.reason} user=${reportedUserId} product=${r.product_id ?? '-'} blocked=${blocked}`);
  return res.json({ success: true, message: 'Report received', blocked });
});

export default router;

