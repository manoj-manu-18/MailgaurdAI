import { google } from 'googleapis';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { StoredTokens } from './gmailTypes.js';

export const REQUIRED_GMAIL_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.modify'
];

export const OAUTH_STATE_TTL_MS = 15 * 60 * 1000; // 15 minutes validity

export interface OAuthStateEntry {
  stateToken: string;
  userId: string;
  createdAt: number;
  redirectUri: string;
  consumed?: boolean;
}

// Dual persistence paths: project directory for local VS Code stability + OS tmpdir as fallback
const PRIMARY_STATE_FILE = path.join(process.cwd(), '.mailguard_oauth_states.json');
const SECONDARY_STATE_FILE = path.join(os.tmpdir(), 'mailguard_oauth_states.json');

const memoryOAuthStates = new Map<string, OAuthStateEntry>();
const consumedOAuthStates = new Map<string, { consumedAt: number }>();

const EPHEMERAL_HMAC_SECRET = crypto.randomBytes(32).toString('hex');

function getHmacSecret(): string {
  if (process.env.GOOGLE_CLIENT_SECRET && !process.env.GOOGLE_CLIENT_SECRET.includes('YOUR_')) {
    return process.env.GOOGLE_CLIENT_SECRET;
  }
  return EPHEMERAL_HMAC_SECRET;
}

function computeStateHmac(timestamp: number, entropy: string, redirectUri: string): string {
  const secret = getHmacSecret();
  return crypto.createHmac('sha256', secret)
    .update(`${timestamp}:${entropy}:${redirectUri}`)
    .digest('hex')
    .substring(0, 32);
}

function safeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function loadStatesFromDisk(): void {
  const filesToRead = [PRIMARY_STATE_FILE, SECONDARY_STATE_FILE];
  const now = Date.now();

  for (const filePath of filesToRead) {
    try {
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, 'utf-8');
        const data = JSON.parse(raw);
        
        // Handle array format (legacy/simple)
        if (Array.isArray(data)) {
          for (const item of data) {
            if (item && item.stateToken && !item.consumed && (now - item.createdAt) <= OAUTH_STATE_TTL_MS) {
              if (!memoryOAuthStates.has(item.stateToken)) {
                memoryOAuthStates.set(item.stateToken, item);
              }
            } else if (item && item.stateToken && item.consumed) {
              consumedOAuthStates.set(item.stateToken, { consumedAt: item.createdAt });
            }
          }
        } else if (data && typeof data === 'object') {
          // Structured format { pending: [...], consumed: [...] }
          if (Array.isArray(data.pending)) {
            for (const item of data.pending) {
              if (item && item.stateToken && (now - item.createdAt) <= OAUTH_STATE_TTL_MS) {
                if (!memoryOAuthStates.has(item.stateToken)) {
                  memoryOAuthStates.set(item.stateToken, item);
                }
              }
            }
          }
          if (Array.isArray(data.consumed)) {
            for (const item of data.consumed) {
              if (item && item.stateToken && (now - item.consumedAt) <= OAUTH_STATE_TTL_MS) {
                consumedOAuthStates.set(item.stateToken, { consumedAt: item.consumedAt });
              }
            }
          }
        }
      }
    } catch (err: any) {
      console.warn(`[Gmail OAuth] Warning reading state cache from ${filePath}:`, err?.message);
    }
  }

  // Ensure any token marked consumed in either store is never treated as pending
  for (const consumedToken of consumedOAuthStates.keys()) {
    memoryOAuthStates.delete(consumedToken);
  }
}

function writeFileAtomically(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `${base}.tmp.${process.pid}.${Date.now()}`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    // Fallback direct write (e.g. if antivirus/lock briefly prevents rename on Windows)
    fs.writeFileSync(filePath, content, { encoding: 'utf-8', mode: 0o600 });
  }
}

function persistStatesToDisk(): void {
  const payload = {
    pending: Array.from(memoryOAuthStates.values()),
    consumed: Array.from(consumedOAuthStates.entries()).map(([token, val]) => ({
      stateToken: token,
      consumedAt: val.consumedAt
    }))
  };
  const jsonStr = JSON.stringify(payload);

  const filesToWrite = [PRIMARY_STATE_FILE, SECONDARY_STATE_FILE];
  for (const filePath of filesToWrite) {
    try {
      writeFileAtomically(filePath, jsonStr);
    } catch {
      // Non-fatal if one path is read-only
    }
  }
}

// Pre-load persisted states on module initialization
loadStatesFromDisk();

export function pruneExpiredStates(skipPersist = false): number {
  const now = Date.now();
  let prunedCount = 0;
  
  for (const [key, entry] of memoryOAuthStates.entries()) {
    if (entry.consumed || (now - entry.createdAt) > OAUTH_STATE_TTL_MS) {
      memoryOAuthStates.delete(key);
      prunedCount++;
    }
  }

  for (const [key, entry] of consumedOAuthStates.entries()) {
    if ((now - entry.consumedAt) > OAUTH_STATE_TTL_MS) {
      consumedOAuthStates.delete(key);
      prunedCount++;
    }
  }

  if (prunedCount > 0 && !skipPersist) {
    persistStatesToDisk();
  }
  return prunedCount;
}

export function createOAuthState(userId: string, redirectUri: string): OAuthStateEntry {
  // Always refresh disk states before pruning and generating to support multi-process environments
  loadStatesFromDisk();
  pruneExpiredStates(true);

  const timestamp = Date.now();
  const randomEntropy = crypto.randomBytes(24).toString('hex');
  const signature = computeStateHmac(timestamp, randomEntropy, redirectUri);
  const stateToken = `mg_${timestamp}_${randomEntropy}.${signature}`;

  const entry: OAuthStateEntry = {
    stateToken,
    userId: userId || 'usr-admin-01',
    createdAt: timestamp,
    redirectUri,
    consumed: false
  };

  memoryOAuthStates.set(stateToken, entry);
  persistStatesToDisk();

  return entry;
}

export type StateValidationResult =
  | { valid: true; entry: OAuthStateEntry; ageMs: number }
  | { valid: false; reason: 'missing' | 'mismatched' | 'expired' | 'consumed'; ageMs: number | null };

export function validateAndConsumeOAuthState(stateParam: unknown, expectedRedirectUri?: string): StateValidationResult {
  let token: string | null = null;
  if (typeof stateParam === 'string') {
    token = stateParam.trim();
  } else if (Array.isArray(stateParam) && stateParam.length > 0 && typeof stateParam[0] === 'string') {
    token = stateParam[0].trim();
  }

  if (!token) {
    return { valid: false, reason: 'missing', ageMs: null };
  }

  // Refresh from disk cache to survive server restarts and multi-process invocations
  loadStatesFromDisk();

  // 1. Check if token was already consumed (Replay Attack Prevention)
  if (consumedOAuthStates.has(token)) {
    const consumedInfo = consumedOAuthStates.get(token);
    const ageMs = consumedInfo ? (Date.now() - consumedInfo.consumedAt) : null;
    return { valid: false, reason: 'consumed', ageMs };
  }

  // 2. Check pending states in memory / disk
  const entry = memoryOAuthStates.get(token);
  if (entry) {
    const ageMs = Date.now() - entry.createdAt;

    if (entry.consumed) {
      consumedOAuthStates.set(token, { consumedAt: Date.now() });
      memoryOAuthStates.delete(token);
      persistStatesToDisk();
      return { valid: false, reason: 'consumed', ageMs };
    }

    if (ageMs > OAUTH_STATE_TTL_MS) {
      memoryOAuthStates.delete(token);
      persistStatesToDisk();
      return { valid: false, reason: 'expired', ageMs };
    }

    if (expectedRedirectUri && entry.redirectUri && entry.redirectUri !== expectedRedirectUri) {
      return { valid: false, reason: 'mismatched', ageMs };
    }

    // Atomically mark consumed and delete from pending states
    entry.consumed = true;
    memoryOAuthStates.delete(token);
    consumedOAuthStates.set(token, { consumedAt: Date.now() });
    persistStatesToDisk();

    return { valid: true, entry, ageMs };
  }

  // 3. Fallback: Cryptographic HMAC Verification if process memory was wiped but token is authentic
  if (token.startsWith('mg_')) {
    const dotIndex = token.indexOf('.');
    if (dotIndex > 0) {
      const payload = token.substring(3, dotIndex); // after 'mg_'
      const signature = token.substring(dotIndex + 1);
      const parts = payload.split('_');
      if (parts.length === 2) {
        const timestamp = parseInt(parts[0], 10);
        const entropy = parts[1];
        if (!isNaN(timestamp)) {
          const ageMs = Date.now() - timestamp;
          if (ageMs > OAUTH_STATE_TTL_MS) {
            return { valid: false, reason: 'expired', ageMs };
          }

          // Verify HMAC with expected redirect URI if provided, or default
          const targetUri = expectedRedirectUri || getDefaultRedirectUri();
          const expectedSig = computeStateHmac(timestamp, entropy, targetUri);
          if (safeEqualHex(signature, expectedSig)) {
            // Reconstructed authenticated entry
            const reconstructedEntry: OAuthStateEntry = {
              stateToken: token,
              userId: 'usr-admin-01',
              createdAt: timestamp,
              redirectUri: targetUri,
              consumed: true
            };
            consumedOAuthStates.set(token, { consumedAt: Date.now() });
            persistStatesToDisk();
            return { valid: true, entry: reconstructedEntry, ageMs };
          }
        }
      }
    }
  }

  return { valid: false, reason: 'mismatched', ageMs: null };
}

export function clearOAuthStates(): void {
  memoryOAuthStates.clear();
  consumedOAuthStates.clear();
  try {
    if (fs.existsSync(PRIMARY_STATE_FILE)) fs.unlinkSync(PRIMARY_STATE_FILE);
  } catch {}
  try {
    if (fs.existsSync(SECONDARY_STATE_FILE)) fs.unlinkSync(SECONDARY_STATE_FILE);
  } catch {}
}

export function getPendingStatesCount(): number {
  return memoryOAuthStates.size;
}

export function isOAuthConfigured(): boolean {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  
  if (!clientId || !clientSecret) return false;
  if (clientId.includes('YOUR_') || clientSecret.includes('YOUR_')) return false;
  return true;
}

export type RedirectUriSource = 'GOOGLE_REDIRECT_URI' | 'APP_URL' | 'REQUEST_HOST' | 'DEFAULT_LOCALHOST';

export function getRedirectUriSource(requestHost?: string): RedirectUriSource {
  if (process.env.GOOGLE_REDIRECT_URI && process.env.GOOGLE_REDIRECT_URI.trim() && !process.env.GOOGLE_REDIRECT_URI.includes('YOUR_')) {
    return 'GOOGLE_REDIRECT_URI';
  }
  if (process.env.APP_URL && process.env.APP_URL.trim() && !process.env.APP_URL.includes('MY_APP_URL')) {
    return 'APP_URL';
  }
  if (requestHost && requestHost.trim()) {
    return 'REQUEST_HOST';
  }
  return 'DEFAULT_LOCALHOST';
}

export function getDefaultRedirectUri(requestHost?: string): string {
  if (process.env.GOOGLE_REDIRECT_URI && process.env.GOOGLE_REDIRECT_URI.trim() && !process.env.GOOGLE_REDIRECT_URI.includes('YOUR_')) {
    return process.env.GOOGLE_REDIRECT_URI.trim().replace(/\/+$/, '');
  }

  // Prefer APP_URL over request Host because reverse proxies (e.g. AI Studio Nginx)
  // forward Host: localhost:3000 even when the public origin is https://*.run.app.
  if (process.env.APP_URL && process.env.APP_URL.trim() && !process.env.APP_URL.includes('MY_APP_URL')) {
    const baseUrl = process.env.APP_URL.trim().replace(/\/+$/, '');
    return `${baseUrl}/api/gmail/oauth/callback`;
  }

  if (requestHost && (requestHost.includes('localhost') || requestHost.includes('127.0.0.1'))) {
    return `http://${requestHost}/api/gmail/oauth/callback`;
  }

  if (requestHost) {
    const protocol = requestHost.includes('localhost') ? 'http' : 'https';
    return `${protocol}://${requestHost}/api/gmail/oauth/callback`;
  }

  return 'http://localhost:3000/api/gmail/oauth/callback';
}

export function getOAuth2Client(redirectUriOverride?: string) {
  const clientId = process.env.GOOGLE_CLIENT_ID || '';
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || '';
  const redirectUri = redirectUriOverride || getDefaultRedirectUri();

  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

export function generateAuthUrl(stateToken: string, redirectUriOverride?: string): string {
  if (!isOAuthConfigured()) {
    throw new Error('Google OAuth 2.0 credentials (GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET) are not configured in environment variables.');
  }

  const oauth2Client = getOAuth2Client(redirectUriOverride);

  return oauth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: REQUIRED_GMAIL_SCOPES,
    state: stateToken
  });
}

export async function exchangeCodeForTokens(code: string, redirectUriOverride?: string): Promise<StoredTokens> {
  if (!isOAuthConfigured()) {
    throw new Error('Google OAuth credentials not configured on server.');
  }

  const oauth2Client = getOAuth2Client(redirectUriOverride);
  const { tokens } = await oauth2Client.getToken(code);
  return tokens as StoredTokens;
}

export function getMaskedClientId(): string {
  const clientId = process.env.GOOGLE_CLIENT_ID || '';
  if (!clientId) return 'NOT_CONFIGURED';
  if (clientId.length <= 16) return 'CONFIGURED';
  const prefix = clientId.substring(0, 14);
  const suffix = clientId.substring(clientId.length - 25);
  return `${prefix}...${suffix}`;
}

export function getGoogleProjectNumber(): string | null {
  const clientId = process.env.GOOGLE_CLIENT_ID || '';
  const match = clientId.match(/^(\d+)-/);
  return match ? match[1] : null;
}

export function getTrustedOriginFromRedirectUri(redirectUri?: string): string {
  if (redirectUri) {
    try {
      return new URL(redirectUri).origin;
    } catch {
      // Fallback below
    }
  }
  return 'http://localhost:3000';
}

export function sanitizeOAuthErrorMessage(raw: unknown): string {
  const str = typeof raw === 'string' ? raw : 'OAuth authorization error occurred.';
  return str
    .replace(/GOCSPX-[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/ya29\.[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/1\/\/[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 400);
}

export interface OAuthErrorClassification {
  error: string;
  title: string;
  description: string;
  source: 'google' | 'backend' | 'browser';
  httpStatus: number;
  resolution: string[];
  consoleUrl?: string;
  consoleLabel?: string;
  exactValue?: string;
  exactValueLabel?: string;
}

export interface ExtractedGoogleApiError {
  code: string;
  message: string;
  httpStatus: number;
}

export function extractGoogleApiError(err: any): ExtractedGoogleApiError {
  const statusRaw = err?.response?.status ?? err?.status ?? err?.code;
  const httpStatus = typeof statusRaw === 'number' && statusRaw >= 400 && statusRaw < 600
    ? statusRaw
    : 500;

  const data = err?.response?.data;
  // OAuth2 token endpoint error shape: { error: 'invalid_client', error_description: '...' }
  if (data && typeof data.error === 'string') {
    return {
      code: sanitizeOAuthErrorMessage(data.error),
      message: sanitizeOAuthErrorMessage(data.error_description || err?.message || data.error),
      httpStatus
    };
  }

  // Google REST API error shape: { error: { code: 403, message: '...', errors: [{ reason: 'accessNotConfigured' }] } }
  const nestedError = data?.error;
  if (nestedError && typeof nestedError === 'object') {
    const reason = Array.isArray(nestedError.errors) && nestedError.errors[0]?.reason
      ? String(nestedError.errors[0].reason)
      : (typeof nestedError.status === 'string' ? nestedError.status : '');
    const msg = sanitizeOAuthErrorMessage(nestedError.message || err?.message || 'Google API error.');
    return {
      code: reason || (httpStatus === 403 ? 'insufficient_permissions' : 'token_exchange_failed'),
      message: msg,
      httpStatus: typeof nestedError.code === 'number' ? nestedError.code : httpStatus
    };
  }

  const rawMsg = sanitizeOAuthErrorMessage(err?.message || 'OAuth authorization error occurred.');
  const lower = rawMsg.toLowerCase();
  if (lower.includes('gmail api has not been used') || lower.includes('accessnotconfigured') || lower.includes('is disabled')) {
    return { code: 'accessNotConfigured', message: rawMsg, httpStatus: 403 };
  }
  if (lower.includes('insufficient authentication scopes') || lower.includes('insufficientpermissions') || lower.includes('insufficient permission')) {
    return { code: 'insufficient_permissions', message: rawMsg, httpStatus: 403 };
  }
  if (lower.includes('redirect_uri_mismatch')) {
    return { code: 'redirect_uri_mismatch', message: rawMsg, httpStatus: 400 };
  }
  if (lower.includes('invalid_client') || lower.includes('unauthorized_client')) {
    return { code: 'invalid_client', message: rawMsg, httpStatus: 401 };
  }
  if (lower.includes('invalid_grant')) {
    return { code: 'invalid_grant', message: rawMsg, httpStatus: 400 };
  }
  if (lower.includes('admin_policy_enforced')) {
    return { code: 'admin_policy_enforced', message: rawMsg, httpStatus: 403 };
  }
  if (lower.includes('access_denied')) {
    return { code: 'access_denied', message: rawMsg, httpStatus: 403 };
  }

  return {
    code: 'token_exchange_failed',
    message: rawMsg,
    httpStatus
  };
}

export function classifyGoogleOAuthError(
  rawError: unknown,
  rawDescription?: unknown,
  context?: {
    redirectUri?: string;
    expectedEmail?: string;
    projectNumber?: string | null;
    httpStatus?: number;
  }
): OAuthErrorClassification {
  const errCodeRaw = sanitizeOAuthErrorMessage(rawError || 'unknown_error');
  const errDescRaw = sanitizeOAuthErrorMessage(rawDescription || '');
  const lowerCode = errCodeRaw.toLowerCase();
  const lowerDesc = errDescRaw.toLowerCase();
  const projectNum = context?.projectNumber || getGoogleProjectNumber() || 'your Google Cloud project';
  const redirectUri = context?.redirectUri || getDefaultRedirectUri();
  const email = context?.expectedEmail || 'your Gmail address';

  if (lowerCode === 'access_denied' || lowerDesc.includes('access_denied') || lowerDesc.includes('has not completed the google verification process')) {
    const isTestUserBlock = !lowerDesc.includes('cancelled') && !lowerDesc.includes('user denied');
    return {
      error: 'access_denied',
      title: 'Google OAuth 403: Access Denied (Google Cloud Setting)',
      description: errDescRaw || (isTestUserBlock
        ? 'Google blocked authorization because this Google Cloud OAuth app is in Testing mode and your Gmail account is not listed as an approved Test User (or you declined the permission prompt).'
        : 'Authorization was declined before access was granted.'),
      source: 'google',
      httpStatus: context?.httpStatus || 403,
      resolution: [
        `Open Google Cloud Console -> Project #${projectNum} -> APIs & Services -> OAuth consent screen (or Google Auth Platform -> Audience).`,
        `Under "Test users", click "+ ADD USERS", add ${email} (or the exact Gmail account you select in the popup), and click Save.`,
        'Wait 1-2 minutes for Google to propagate the change, then click "Authorize & Connect Gmail" again.',
        'If Google shows "Google hasn\'t verified this app", click "Advanced" -> "Go to MailGuard AI (unsafe)" -> Continue.'
      ],
      consoleUrl: `https://console.cloud.google.com/auth/audience?project=${encodeURIComponent(projectNum)}`,
      consoleLabel: 'Open OAuth Audience / Test Users',
      exactValue: email,
      exactValueLabel: 'Test User Email to Add'
    };
  }

  if (lowerCode === 'redirect_uri_mismatch' || lowerDesc.includes('redirect_uri_mismatch')) {
    return {
      error: 'redirect_uri_mismatch',
      title: 'Google OAuth Error: Redirect URI Mismatch',
      description: errDescRaw || 'The callback URL sent by MailGuard AI does not exactly match any Authorized Redirect URI registered in your Google Cloud OAuth Client.',
      source: 'google',
      httpStatus: context?.httpStatus || 400,
      resolution: [
        `Open Google Cloud Console -> Project #${projectNum} -> APIs & Services -> Credentials.`,
        'Click your OAuth 2.0 Web Client ID to edit it.',
        'Under "Authorized redirect URIs", add the EXACT URI shown below (no trailing slash, exact https:// scheme) and click Save.',
        'Wait 1-5 minutes and click "Authorize & Connect Gmail" again.'
      ],
      consoleUrl: `https://console.cloud.google.com/apis/credentials?project=${encodeURIComponent(projectNum)}`,
      consoleLabel: 'Open OAuth Credentials',
      exactValue: redirectUri,
      exactValueLabel: 'Exact Authorized Redirect URI'
    };
  }

  if (lowerCode === 'invalid_client' || lowerDesc.includes('invalid_client') || lowerCode === 'unauthorized_client' || lowerDesc.includes('deleted_client')) {
    return {
      error: 'invalid_client',
      title: 'Google OAuth Error: Invalid Client Credentials',
      description: errDescRaw || 'Google rejected the OAuth Client ID or Client Secret configured on the server.',
      source: 'google',
      httpStatus: context?.httpStatus || 401,
      resolution: [
        `Open Google Cloud Console -> Project #${projectNum} -> APIs & Services -> Credentials and verify the OAuth 2.0 Web Client still exists and is enabled.`,
        'Confirm GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in AI Studio Settings > Secrets (or local .env) match the exact Client ID and Secret with no extra spaces.',
        'Confirm the client type is "Web application" (not Desktop or Android).'
      ],
      consoleUrl: `https://console.cloud.google.com/apis/credentials?project=${encodeURIComponent(projectNum)}`,
      consoleLabel: 'Open OAuth Credentials'
    };
  }

  if (lowerCode === 'access_blocked' || lowerCode === 'org_internal' || lowerDesc.includes('access blocked') || lowerDesc.includes('org_internal') || lowerDesc.includes('app is blocked')) {
    return {
      error: 'access_blocked',
      title: 'Google OAuth 403: Access Blocked',
      description: errDescRaw || 'Google blocked this app from accessing the selected Google account.',
      source: 'google',
      httpStatus: context?.httpStatus || 403,
      resolution: [
        `If using a personal @gmail.com account, verify OAuth Audience User Type is set to "External" (not "Internal") in Project #${projectNum}.`,
        `Ensure ${email} is added under "Test users" in Google Auth Platform -> Audience.`,
        'If using a college/company Google Workspace account, try a personal @gmail.com test account added to Test Users.'
      ],
      consoleUrl: `https://console.cloud.google.com/auth/audience?project=${encodeURIComponent(projectNum)}`,
      consoleLabel: 'Open OAuth Audience Settings'
    };
  }

  if (lowerCode === 'admin_policy_enforced' || lowerDesc.includes('admin_policy_enforced')) {
    return {
      error: 'admin_policy_enforced',
      title: 'Google OAuth 403: Admin Policy Enforced',
      description: errDescRaw || 'Your Google Workspace administrator restricts third-party apps from accessing Gmail scopes.',
      source: 'google',
      httpStatus: context?.httpStatus || 403,
      resolution: [
        'This restriction is enforced by the organization that manages your Google Workspace email domain (college or company).',
        'For your demo, use a personal @gmail.com account added under "Test users" in Google Cloud Console.',
        'Or ask your Google Workspace Admin to trust your OAuth Client ID under Security -> API controls -> App Access Control.'
      ],
      consoleUrl: `https://console.cloud.google.com/auth/audience?project=${encodeURIComponent(projectNum)}`,
      consoleLabel: 'Open OAuth Audience Settings'
    };
  }

  if (lowerCode === 'accessnotconfigured' || lowerDesc.includes('gmail api has not been used') || lowerDesc.includes('accessnotconfigured') || lowerDesc.includes('service has been disabled')) {
    return {
      error: 'accessNotConfigured',
      title: 'Google API 403: Gmail API Not Enabled',
      description: errDescRaw || `The Gmail API is disabled or has not been enabled yet in Google Cloud Project #${projectNum}.`,
      source: 'google',
      httpStatus: context?.httpStatus || 403,
      resolution: [
        `Open Google Cloud Console -> Project #${projectNum} -> APIs & Services -> Library.`,
        'Search for "Gmail API" and click "Enable".',
        'Wait 1-2 minutes for propagation, then reconnect Gmail in MailGuard AI.'
      ],
      consoleUrl: `https://console.cloud.google.com/apis/library/gmail.googleapis.com?project=${encodeURIComponent(projectNum)}`,
      consoleLabel: 'Enable Gmail API in Console'
    };
  }

  if (lowerCode === 'insufficient_permissions' || lowerCode === 'insufficientpermissions' || lowerDesc.includes('insufficient authentication scopes') || lowerDesc.includes('insufficient permission')) {
    return {
      error: 'insufficient_permissions',
      title: 'Google API 403: Insufficient Permissions',
      description: errDescRaw || 'Google did not grant the required Gmail permissions (gmail.readonly and gmail.modify).',
      source: 'google',
      httpStatus: context?.httpStatus || 403,
      resolution: [
        'On Google\'s consent screen, check BOTH Gmail permission boxes before clicking Continue.',
        `In Google Cloud Console -> Project #${projectNum} -> Data Access (Scopes), confirm gmail.readonly and gmail.modify are listed.`,
        'Disconnect in MailGuard AI and click "Authorize & Connect Gmail" again to re-grant both scopes.'
      ],
      consoleUrl: `https://console.cloud.google.com/auth/scopes?project=${encodeURIComponent(projectNum)}`,
      consoleLabel: 'Check OAuth Scopes'
    };
  }

  if (lowerCode === 'invalid_grant' || lowerDesc.includes('invalid_grant')) {
    return {
      error: 'invalid_grant',
      title: 'Google OAuth Error: Authorization Code Expired or Reused',
      description: errDescRaw || 'The authorization code or refresh token was already used, expired, or revoked.',
      source: 'google',
      httpStatus: context?.httpStatus || 400,
      resolution: [
        'Click "Authorize & Connect Gmail" to start a fresh authorization request.',
        'Complete the Google consent screen promptly without refreshing the callback URL.',
        'Confirm your system clock is accurate.'
      ]
    };
  }

  if (lowerCode === 'missing' || lowerCode === 'expired' || lowerCode === 'consumed' || lowerCode === 'mismatched') {
    return {
      error: lowerCode,
      title: 'Backend CSRF State Verification Failed',
      description: errDescRaw || 'The server could not validate the OAuth state parameter for this authorization callback.',
      source: 'backend',
      httpStatus: context?.httpStatus || 400,
      resolution: [
        'Always start authorization by clicking "Authorize & Connect Gmail" inside MailGuard AI.',
        'Do not open /api/gmail/oauth/callback directly or refresh the callback tab after authorization.',
        'Ensure the browser URL origin matches the Effective Origin shown in OAuth Diagnostics.'
      ]
    };
  }

  return {
    error: errCodeRaw,
    title: context?.httpStatus === 403 ? `Google OAuth / API 403 (${errCodeRaw})` : `Gmail OAuth Error (${errCodeRaw})`,
    description: errDescRaw || 'An error occurred during Google Gmail authorization or token exchange.',
    source: (context?.httpStatus === 403 || lowerCode.includes('access') || lowerCode.includes('invalid_')) ? 'google' : 'backend',
    httpStatus: context?.httpStatus || 500,
    resolution: [
      `Verify Project #${projectNum} has the Gmail API enabled and your account added under OAuth Test Users.`,
      'Verify the Authorized Redirect URI in Google Cloud Console matches the exact URI shown in OAuth Diagnostics.',
      'Retry clicking "Authorize & Connect Gmail".'
    ],
    consoleUrl: `https://console.cloud.google.com/apis/credentials?project=${encodeURIComponent(projectNum)}`,
    consoleLabel: 'Open Google Cloud Console',
    exactValue: redirectUri,
    exactValueLabel: 'Exact Authorized Redirect URI'
  };
}

export function getOAuthDiagnostics(requestHost?: string) {
  const redirectUri = getDefaultRedirectUri(requestHost);
  const origin = getTrustedOriginFromRedirectUri(redirectUri);
  const redirectUriSource = getRedirectUriSource(requestHost);
  const appUrlRaw = process.env.APP_URL?.trim();
  const appUrlOrigin = appUrlRaw && !appUrlRaw.includes('MY_APP_URL')
    ? getTrustedOriginFromRedirectUri(appUrlRaw)
    : null;

  return {
    isConfigured: isOAuthConfigured(),
    clientIdMasked: getMaskedClientId(),
    projectNumber: getGoogleProjectNumber(),
    effectiveRedirectUri: redirectUri,
    effectiveOrigin: origin,
    redirectUriSource,
    appUrlConfigured: Boolean(appUrlOrigin),
    appUrlOrigin,
    redirectUriMatchesAppUrl: appUrlOrigin ? origin === appUrlOrigin : null,
    requiredScopes: REQUIRED_GMAIL_SCOPES
  };
}
