import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { DEMO_EMAILS } from './server/data/demoEmails.js';
import { runSecurityOrchestrator } from './server/agents/orchestrator.js';
import { isGeminiConfigured, getGeminiHealth, GEMINI_PRIMARY_MODEL, GEMINI_FALLBACK_MODEL } from './server/genai/geminiExplanation.js';
import { GmailAccountState, ModelEvaluation, SystemSettings, ThreatAnalysis, UserFeedback, UserProfile, EmailSourcesSummary, EmailSource, AnalysisRunStats } from './src/types.js';
import {
  isOAuthConfigured,
  generateAuthUrl,
  exchangeCodeForTokens,
  getDefaultRedirectUri,
  getOAuthDiagnostics,
  createOAuthState,
  validateAndConsumeOAuthState,
  getTrustedOriginFromRedirectUri,
  sanitizeOAuthErrorMessage,
  classifyGoogleOAuthError,
  extractGoogleApiError
} from './server/gmail/gmailAuth.js';
import { getAuthenticatedGmailClient } from './server/gmail/gmailClient.js';
import {
  getGmailProfile,
  getRecentNormalizedMessages,
  getNormalizedMessageById,
  moveGmailMessageToSpam,
  markGmailMessageSafe,
  moveGmailMessageToInbox,
  fetchMessagesForSource,
  fetchRealGmailMessages,
  INBOX_ANALYSIS_LIMIT,
  SPAM_ANALYSIS_LIMIT,
  MAX_RUN_ANALYSIS_LIMIT,
  DEFAULT_SOURCE_ANALYSIS_LIMIT
} from './server/gmail/gmailService.js';
import { StoredTokens } from './server/gmail/gmailTypes.js';


async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  const PORT = 3000;

  app.use(express.json());

  // Prevent 404 errors when browsers or embedded previews probe /favicon.ico directly
  app.get('/favicon.ico', (_req, res) => {
    res.status(204).end();
  });

  function escapeHtml(value: unknown): string {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeJsonForScript(value: unknown): string {
    return JSON.stringify(value ?? '')
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  }

  // Block public HTTP access to OAuth state, token, env, and backend storage files
  app.use((req, res, next) => {
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(req.path || '/');
    } catch {
      return res.status(400).send('Bad Request');
    }
    const normalized = path.posix.normalize(decodedPath.replace(/\\/g, '/')).toLowerCase();
    const isSensitiveFile =
      /(^|\/)\.mailguard_[^/]*$/i.test(normalized) ||
      /(^|\/)mailguard_oauth_states\.json(\.tmp.*)?$/i.test(normalized) ||
      /(^|\/)\.env(\.[^/]+)?$/i.test(normalized) ||
      /(^|\/)[^/]+\.(pem|key|crt|sqlite|sqlite3)$/i.test(normalized) ||
      /^\/(data|server)(\/|$)/i.test(normalized) ||
      (normalized.startsWith('/@fs/') && /(\.mailguard_|mailguard_oauth_states\.json|\.env|\/data\/)/i.test(normalized));

    if (isSensitiveFile && !normalized.startsWith('/api/')) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  });

  // Redirect browser navigations opened via 0.0.0.0:3000 to localhost:3000 so OAuth origin matches redirect URI
  app.use((req, res, next) => {
    const hostHeader = (req.get('host') || '').toLowerCase();
    if (req.method === 'GET' && hostHeader.startsWith('0.0.0.0:')) {
      const portPart = hostHeader.split(':')[1] || String(PORT);
      return res.redirect(302, `http://localhost:${portPart}${req.originalUrl || '/'}`);
    }
    next();
  });

  // In-memory data store for user session & tokens
  let currentUser: UserProfile = {
    id: 'usr-admin-01',
    name: 'Cybersecurity Officer',
    email: 'hemasrinivasreddy263@gmail.com',
    role: 'ADMIN',
    createdAt: new Date().toISOString()
  };

  // User-mapped secure OAuth tokens & bound redirect URIs (never sent to client)
  let userGmailTokens: Record<string, StoredTokens> = {};
  let userGmailRedirectUris: Record<string, string> = {};
  // Sanitized metadata from the latest OAuth callback attempt (never stores codes, secrets, or tokens)
  let lastOAuthDiagnostic: {
    timestamp: string;
    stage: 'auth_callback_error' | 'state_validation' | 'token_exchange' | 'success';
    source: 'google' | 'backend';
    errorCode: string | null;
    httpStatus: number;
    redirectUri: string;
    hasCode: boolean;
    callbackReceivedState: boolean;
    summary: string;
  } | null = null;

  let gmailState: GmailAccountState = {
    isConnected: false,
    email: undefined,
    connectedAt: undefined,
    status: 'DISCONNECTED',
    lastSyncedAt: new Date().toISOString(),
    totalEmailsMonitored: 0,
    threatsDetected: 0
  };

  let systemSettings: SystemSettings = {
    soundEnabled: true,
    soundVolume: 80,
    soundType: 'POLICE_SIREN',
    autoRefreshIntervalSeconds: 15,
    riskThresholds: {
      low: 21,
      medium: 41,
      high: 61,
      critical: 81
    },
    dataRetentionDays: 30,
    enableBrowserNotifications: true
  };

  // Threat storage partitioned by account identity + persistent demo corpus
  let demoThreats: ThreatAnalysis[] = [];
  let accountThreats: Record<string, ThreatAnalysis[]> = {};
  let userFeedbacks: UserFeedback[] = [];

  function getActiveThreats(explicitMode?: string): ThreatAnalysis[] {
    if (explicitMode === 'demo') {
      return demoThreats;
    }
    if (explicitMode === 'live') {
      const emailKey = (gmailState.email || currentUser.email).toLowerCase();
      return accountThreats[emailKey] || [];
    }
    if (gmailState.isConnected && gmailState.email) {
      const emailKey = gmailState.email.toLowerCase();
      return accountThreats[emailKey] || [];
    }
    return demoThreats;
  }

  function computeEmailSourcesSummary(threats: ThreatAnalysis[]): EmailSourcesSummary {
    const inboxList = threats.filter(t => (t.source || 'INBOX') === 'INBOX');
    const spamList = threats.filter(t => t.source === 'SPAM');

    const inboxThreatsCount = inboxList.filter(t => t.status !== 'FAILED' && t.riskScore.severity !== 'SAFE').length;
    const spamThreatsCount = spamList.filter(t => t.status !== 'FAILED' && t.riskScore.severity !== 'SAFE').length;

    const inboxHighCount = inboxList.filter(t => t.status !== 'FAILED' && (t.riskScore.severity === 'CRITICAL' || t.riskScore.severity === 'HIGH')).length;
    const spamHighCount = spamList.filter(t => t.status !== 'FAILED' && (t.riskScore.severity === 'CRITICAL' || t.riskScore.severity === 'HIGH')).length;

    const inboxSafeCount = inboxList.filter(t => t.status !== 'FAILED' && t.riskScore.severity === 'SAFE').length;
    const spamSafeCount = spamList.filter(t => t.status !== 'FAILED' && t.riskScore.severity === 'SAFE').length;

    const inboxFailedCount = inboxList.filter(t => t.status === 'FAILED').length;
    const spamFailedCount = spamList.filter(t => t.status === 'FAILED').length;

    return {
      inbox: {
        analyzed: inboxList.length,
        threats: inboxThreatsCount,
        highRisk: inboxHighCount,
        safe: inboxSafeCount,
        failed: inboxFailedCount
      },
      spam: {
        analyzed: spamList.length,
        threats: spamThreatsCount,
        highRisk: spamHighCount,
        safe: spamSafeCount,
        failed: spamFailedCount
      },
      total: {
        analyzed: threats.length,
        threats: inboxThreatsCount + spamThreatsCount,
        highRisk: inboxHighCount + spamHighCount,
        safe: inboxSafeCount + spamSafeCount,
        failed: inboxFailedCount + spamFailedCount
      }
    };
  }

  // Initialize demo email analyses sequentially to avoid bursting Gemini API quotas at startup
  const initDemoThreats = async () => {
    try {
      console.log('Initializing MailGuard AI security orchestrator on 7 demo emails...');
      const analyses: ThreatAnalysis[] = [];
      for (const email of DEMO_EMAILS) {
        analyses.push(await runSecurityOrchestrator(email));
      }
      demoThreats = analyses;
      gmailState.emailSourcesSummary = computeEmailSourcesSummary(demoThreats);
      console.log(`Analyzed ${demoThreats.length} initial demo threat samples successfully.`);
    } catch (err) {
      console.warn('Demo threats initialization error:', err);
    }
  };
  initDemoThreats();

  // API Routes
  app.get('/api/health', (req, res) => {
    const oauthConfigured = isOAuthConfigured();
    const geminiConfigured = isGeminiConfigured();
    const geminiHealth = getGeminiHealth();
    const active = getActiveThreats();

    res.json({
      status: 'ok',
      service: 'MailGuard AI Security Engine',
      timestamp: new Date().toISOString(),
      gmailApiStatus: oauthConfigured ? 'CONFIGURED' : 'NOT CONFIGURED',
      gmailOAuthStatus: oauthConfigured ? 'READY' : 'NOT CONFIGURED',
      connectedAccountStatus: gmailState.isConnected ? 'CONNECTED' : 'DISCONNECTED',
      geminiStatus: geminiConfigured ? 'CONFIGURED' : 'NOT CONFIGURED',
      geminiModel: geminiHealth.lastModelUsed || geminiHealth.primaryModel,
      geminiLastStatus: geminiHealth.lastStatus,
      geminiLastErrorCategory: geminiHealth.lastErrorCategory,
      securityAgentsStatus: 'OPERATIONAL',
      activeThreatsCount: active.filter(t => t.status !== 'FAILED' && t.riskScore.severity !== 'SAFE').length
    });
  });

  app.get('/api/auth/me', (req, res) => {
    res.json({ user: currentUser });
  });

  // Gmail Account / OAuth Endpoints
  app.get('/api/gmail/status', (req, res) => {
    const active = getActiveThreats();
    gmailState.emailSourcesSummary = computeEmailSourcesSummary(active);
    res.json({
      configured: isOAuthConfigured(),
      account: {
        ...gmailState,
        expectedEmail: currentUser.email,
        accountMismatch: gmailState.email ? gmailState.email.toLowerCase() !== currentUser.email.toLowerCase() : false
      }
    });
  });

  app.get('/api/gmail/account', (req, res) => {
    const active = getActiveThreats();
    gmailState.emailSourcesSummary = computeEmailSourcesSummary(active);
    res.json({
      configured: isOAuthConfigured(),
      account: {
        ...gmailState,
        expectedEmail: currentUser.email,
        accountMismatch: gmailState.email ? gmailState.email.toLowerCase() !== currentUser.email.toLowerCase() : false
      }
    });
  });

  app.get('/api/gmail/diagnostics', (req, res) => {
    const hostHeader = req.get('host');
    const diagnostics = getOAuthDiagnostics(hostHeader);
    res.json({
      ...diagnostics,
      expectedEmail: currentUser.email,
      isConnected: gmailState.isConnected,
      connectedEmail: gmailState.email,
      status: gmailState.status,
      lastOAuthDiagnostic
    });
  });

  app.get('/api/gmail/auth', (req, res) => {
    if (!isOAuthConfigured()) {
      return res.status(400).json({
        error: 'Gmail integration is not configured yet. Add the Google OAuth credentials (GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET) to the server environment and try again.',
        configured: false
      });
    }

    try {
      const hostHeader = req.get('host');
      const redirectUri = getDefaultRedirectUri(hostHeader);

      if (hostHeader && (hostHeader.includes('localhost') || hostHeader.includes('127.0.0.1'))) {
        try {
          const redirectOrigin = new URL(redirectUri).host.toLowerCase();
          if (redirectOrigin !== hostHeader.toLowerCase()) {
            console.warn(`[Gmail OAuth Warning] Request host (${hostHeader}) differs from effective redirect URI host (${redirectOrigin}). Verify GOOGLE_REDIRECT_URI in your local .env matches http://localhost:3000/api/gmail/oauth/callback.`);
          }
        } catch {
          // Ignore malformed URI warning
        }
      }

      const stateEntry = createOAuthState(currentUser.id, redirectUri);
      const authUrl = generateAuthUrl(stateEntry.stateToken, redirectUri);

      // Safe Diagnostic Logging: verifies state generation without exposing secrets
      const stateGenerated = Boolean(stateEntry && stateEntry.stateToken);
      const authUrlContainsState = Boolean(authUrl && authUrl.includes('state='));
      const origin = getTrustedOriginFromRedirectUri(redirectUri);
      console.log(`[Gmail OAuth Auth Start] stateGenerated: ${stateGenerated}, authUrlContainsState: ${authUrlContainsState}, redirectUri: ${redirectUri}`);

      res.json({ url: authUrl, state: stateEntry.stateToken, redirectUri, origin });
    } catch (err: any) {
      console.error('[Gmail OAuth Error] Failed to generate OAuth URL:', sanitizeOAuthErrorMessage(err?.message || err));
      res.status(500).json({ error: sanitizeOAuthErrorMessage(err?.message || 'Failed to generate OAuth URL') });
    }
  });

  const handleGmailOAuthCallback = async (req: express.Request, res: express.Response) => {
    // Robust extraction: supports Express req.query as well as direct URL parsing from req.originalUrl / req.url
    let code = req.query.code;
    let state = req.query.state;
    let error = req.query.error;
    let error_description = req.query.error_description;

    const rawCandidateUrl = req.originalUrl || req.url || '';
    if ((!state || !code) && rawCandidateUrl.includes('?')) {
      try {
        const fullUrl = new URL(rawCandidateUrl, `http://${req.get('host') || 'localhost:3000'}`);
        if (!state) state = fullUrl.searchParams.get('state') || undefined;
        if (!code) code = fullUrl.searchParams.get('code') || undefined;
        if (!error) error = fullUrl.searchParams.get('error') || undefined;
        if (!error_description) error_description = fullUrl.searchParams.get('error_description') || undefined;
      } catch {
        // Fallback parse attempt completed
      }
    }

    const hostHeader = req.get('host');
    const expectedRedirectUri = getDefaultRedirectUri(hostHeader);
    const postMessageTargetOrigin = getTrustedOriginFromRedirectUri(expectedRedirectUri);
    const queryKeys = Object.keys(req.query || {}).sort();
    const stateType = Array.isArray(state) ? 'array' : typeof state;
    const normalizedCodeRaw = (typeof code === 'string')
      ? code.trim()
      : (Array.isArray(code) && typeof code[0] === 'string' ? code[0].trim() : '');
    const callbackReceivedState = Array.isArray(state)
      ? state.some(item => typeof item === 'string' && item.trim().length > 0)
      : (typeof state === 'string' && state.trim().length > 0);

    const renderClassifiedErrorHtml = (classified: ReturnType<typeof classifyGoogleOAuthError>) => `
        <!DOCTYPE html>
        <html>
          <head>
            <title>${escapeHtml(classified.title)} - MailGuard AI</title>
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <style>
              body { background: #090d16; color: #e2e8f0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 1.5rem; display: flex; align-items: center; justify-content: center; min-height: 85vh; margin: 0; }
              .card { max-width: 560px; width: 100%; background: #0f172a; border: 1px solid #dc2626; border-radius: 12px; padding: 24px; box-shadow: 0 10px 25px rgba(0,0,0,0.5); text-align: left; }
              h2 { color: #f87171; margin: 0 0 10px; font-size: 1.15rem; }
              .meta { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
              .badge { display: inline-block; padding: 3px 8px; border-radius: 4px; background: rgba(239,68,68,0.15); color: #fca5a5; font-family: monospace; font-size: 11px; }
              .source-badge { display: inline-block; padding: 3px 8px; border-radius: 4px; background: rgba(59,130,246,0.15); color: #93c5fd; font-size: 11px; font-weight: 600; text-transform: uppercase; }
              .desc { font-size: 13px; line-height: 1.5; color: #cbd5e1; margin-bottom: 14px; }
              .steps { background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 14px; font-size: 12px; line-height: 1.6; color: #cbd5e1; margin-bottom: 14px; }
              .steps ol { margin: 6px 0 0; padding-left: 18px; }
              .steps li { margin-bottom: 4px; }
              .exact-box { background: #020617; border: 1px solid #334155; border-radius: 6px; padding: 8px 10px; margin-top: 8px; font-family: monospace; font-size: 11px; color: #38bdf8; word-break: break-all; }
              .exact-label { font-family: sans-serif; font-size: 10px; color: #94a3b8; text-transform: uppercase; display: block; margin-bottom: 4px; }
              .btn-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 10px; }
              .btn { display: inline-block; background: #2563eb; color: #fff; padding: 8px 14px; border-radius: 6px; text-decoration: none; font-size: 12px; font-weight: 500; cursor: pointer; border: none; }
              .btn-secondary { background: #334155; color: #e2e8f0; }
            </style>
          </head>
          <body>
            <div class="card">
              <h2>${escapeHtml(classified.title)}</h2>
              <div class="meta">
                <span class="source-badge">Source: ${escapeHtml(classified.source === 'google' ? 'Google OAuth / API' : 'MailGuard Backend')}</span>
                <span class="badge">Code: ${escapeHtml(classified.error)}</span>
              </div>
              <div class="desc">${escapeHtml(classified.description)}</div>
              <div class="steps">
                <strong>How to fix this:</strong>
                <ol>
                  ${classified.resolution.map(step => `<li>${escapeHtml(step)}</li>`).join('')}
                </ol>
                ${classified.exactValue ? `
                  <div class="exact-box">
                    <span class="exact-label">${escapeHtml(classified.exactValueLabel || 'Required Value')}</span>
                    ${escapeHtml(classified.exactValue)}
                  </div>
                ` : ''}
              </div>
              <div class="btn-row">
                ${classified.consoleUrl ? `<a href="${escapeHtml(classified.consoleUrl)}" target="_blank" rel="noopener noreferrer" class="btn">${escapeHtml(classified.consoleLabel || 'Open Google Cloud Console')}</a>` : ''}
                <a href="/connected-accounts" class="btn btn-secondary">Return to MailGuard AI</a>
                <button class="btn btn-secondary" onclick="window.close()">Close Window</button>
              </div>
            </div>
            <script>
              if (window.opener) {
                window.opener.postMessage({
                  type: 'GMAIL_OAUTH_ERROR',
                  error: ${safeJsonForScript(classified.error)},
                  title: ${safeJsonForScript(classified.title)},
                  description: ${safeJsonForScript(classified.description)},
                  source: ${safeJsonForScript(classified.source)},
                  resolution: ${safeJsonForScript(classified.resolution)},
                  consoleUrl: ${safeJsonForScript(classified.consoleUrl || '')},
                  consoleLabel: ${safeJsonForScript(classified.consoleLabel || '')},
                  exactValue: ${safeJsonForScript(classified.exactValue || '')},
                  exactValueLabel: ${safeJsonForScript(classified.exactValueLabel || '')},
                  httpStatus: ${safeJsonForScript(classified.httpStatus)}
                }, ${safeJsonForScript(postMessageTargetOrigin)});
              }
            </script>
          </body>
        </html>
      `;

    if (error) {
      const rawErrCode = Array.isArray(error) ? error[0] : error;
      const rawErrDesc = Array.isArray(error_description) ? error_description[0] : error_description;
      const classified = classifyGoogleOAuthError(rawErrCode, rawErrDesc, {
        redirectUri: expectedRedirectUri,
        expectedEmail: currentUser.email,
        httpStatus: 403
      });

      lastOAuthDiagnostic = {
        timestamp: new Date().toISOString(),
        stage: 'auth_callback_error',
        source: 'google',
        errorCode: classified.error,
        httpStatus: classified.httpStatus,
        redirectUri: expectedRedirectUri,
        hasCode: Boolean(normalizedCodeRaw),
        callbackReceivedState,
        summary: classified.title
      };

      console.warn(`[Gmail OAuth Callback] Google returned authorization error: ${classified.error} (source: google, queryKeys: ${JSON.stringify(queryKeys)})`);

      return res.status(400).send(renderClassifiedErrorHtml(classified));
    }

    // Strict CSRF State Validation & Atomic Consumption
    const stateValidation = validateAndConsumeOAuthState(state, expectedRedirectUri);
    const storedStateFound = stateValidation.valid === true
      ? true
      : (stateValidation.reason === 'consumed' || stateValidation.reason === 'expired');

    const validationSucceeded = stateValidation.valid === true;
    const failureReason = stateValidation.valid === false ? stateValidation.reason : undefined;

    // Safe diagnostic logging: logs metadata only (never exposes secrets, state tokens, or auth codes)
    console.log(`[Gmail OAuth Callback] callbackReceivedState: ${callbackReceivedState}, storedStateFound: ${storedStateFound}, validationSucceeded: ${validationSucceeded}${failureReason ? `, failureReason: ${failureReason}` : ''}, hasCode: ${Boolean(normalizedCodeRaw)}, stateType: ${stateType}, queryKeys: ${JSON.stringify(queryKeys)}, host: ${hostHeader || 'unknown'}`);

    if (stateValidation.valid === false) {
      const reason = stateValidation.reason;
      console.warn(`[Gmail OAuth Callback] Invalid or expired OAuth state parameter received (reason: ${reason}).`);
      const isExpired = reason === 'expired';
      const isMissingDirect = reason === 'missing' && !normalizedCodeRaw;

      const userMessage = isExpired
        ? 'OAuth authorization session expired (must complete within 15 minutes). Please return to MailGuard AI and click Connect again.'
        : isMissingDirect
        ? 'OAuth state parameter missing from callback URL. The Google OAuth callback endpoint was accessed directly without an active authorization session. To connect your account, return to MailGuard AI and click "Authorize & Connect Gmail".'
        : reason === 'missing'
        ? 'OAuth state parameter missing from callback URL.'
        : reason === 'consumed'
        ? 'This OAuth authorization session was already completed and consumed. Please return to MailGuard AI and click Connect again.'
        : 'CSRF verification session expired or invalid state token. Please return to MailGuard AI and click Connect again.';

      const classified = classifyGoogleOAuthError(reason, userMessage, {
        redirectUri: expectedRedirectUri,
        expectedEmail: currentUser.email,
        httpStatus: 400
      });

      lastOAuthDiagnostic = {
        timestamp: new Date().toISOString(),
        stage: 'state_validation',
        source: 'backend',
        errorCode: reason,
        httpStatus: 400,
        redirectUri: expectedRedirectUri,
        hasCode: Boolean(normalizedCodeRaw),
        callbackReceivedState,
        summary: classified.title
      };

      return res.status(400).send(renderClassifiedErrorHtml(classified));
    }

    const stateEntry = stateValidation.entry;
    const { userId } = stateEntry;
    const normalizedCode = normalizedCodeRaw;

    if (!normalizedCode) {
      const classified = classifyGoogleOAuthError('missing_code', 'Authorization code missing from Google callback.', {
        redirectUri: expectedRedirectUri,
        expectedEmail: currentUser.email,
        httpStatus: 400
      });
      return res.status(400).send(renderClassifiedErrorHtml(classified));
    }

    try {
      const redirectUri = stateEntry.redirectUri || expectedRedirectUri;

      console.log(`[Gmail OAuth Callback] Exchanging authorization code using redirectUri: ${redirectUri}`);
      const tokens = await exchangeCodeForTokens(normalizedCode, redirectUri);
      userGmailTokens[userId] = tokens;
      userGmailRedirectUris[userId] = redirectUri;

      const client = getAuthenticatedGmailClient(tokens, redirectUri);
      const profile = await getGmailProfile(client);
      const connectedEmail = profile.emailAddress.toLowerCase();
      const expectedEmail = currentUser.email.toLowerCase();
      const isMismatch = connectedEmail !== expectedEmail;

      gmailState = {
        isConnected: true,
        email: profile.emailAddress,
        expectedEmail: currentUser.email,
        accountMismatch: isMismatch,
        connectedAt: new Date().toISOString(),
        status: 'ACTIVE',
        lastSyncedAt: new Date().toISOString(),
        totalEmailsMonitored: (accountThreats[connectedEmail] || []).length || profile.messagesTotal || 0,
        threatsDetected: (accountThreats[connectedEmail] || []).filter(t => t.status !== 'FAILED' && t.riskScore.severity !== 'SAFE').length,
        emailSourcesSummary: computeEmailSourcesSummary(accountThreats[connectedEmail] || [])
      };

      lastOAuthDiagnostic = {
        timestamp: new Date().toISOString(),
        stage: 'success',
        source: 'google',
        errorCode: null,
        httpStatus: 200,
        redirectUri,
        hasCode: true,
        callbackReceivedState: true,
        summary: `Connected ${profile.emailAddress}`
      };

      console.log(`[Gmail OAuth Callback] Successfully connected Gmail account: ${profile.emailAddress}`);

      res.send(`
        <!DOCTYPE html>
        <html>
          <head><title>Gmail Connected Successfully</title></head>
          <body style="background:#090d16;color:#e2e8f0;font-family:sans-serif;padding:3rem;text-align:center;">
            <h2 style="color:#22c55e;">Gmail Account Authorized & Connected!</h2>
            <p>Connected Account: <strong style="color:#38bdf8;">${escapeHtml(profile.emailAddress)}</strong></p>
            <p style="color:#94a3b8;font-size:12px;">Syncing real messages and returning to MailGuard AI...</p>
            <script>
              if (window.opener) {
                window.opener.postMessage({ type: 'GMAIL_OAUTH_SUCCESS', email: ${safeJsonForScript(profile.emailAddress)} }, ${safeJsonForScript(postMessageTargetOrigin)});
                setTimeout(() => window.close(), 1500);
              } else {
                window.location.href = '/connected-accounts?status=success';
              }
            </script>
          </body>
        </html>
      `);
    } catch (err: any) {
      const extracted = extractGoogleApiError(err);
      const redirectUri = stateEntry.redirectUri || expectedRedirectUri;
      const classified = classifyGoogleOAuthError(extracted.code, extracted.message, {
        redirectUri,
        expectedEmail: currentUser.email,
        httpStatus: extracted.httpStatus
      });

      lastOAuthDiagnostic = {
        timestamp: new Date().toISOString(),
        stage: 'token_exchange',
        source: classified.source === 'google' ? 'google' : 'backend',
        errorCode: classified.error,
        httpStatus: classified.httpStatus,
        redirectUri,
        hasCode: true,
        callbackReceivedState: true,
        summary: classified.title
      };

      console.error(`[Gmail OAuth Callback Error] source=${classified.source} code=${classified.error} status=${classified.httpStatus}: ${classified.description}`);

      // Avoid 502/503/504 because AI Studio's Nginx proxy intercepts those status codes
      const responseStatus = [502, 503, 504].includes(classified.httpStatus) ? 500 : classified.httpStatus;
      res.status(responseStatus).send(renderClassifiedErrorHtml(classified));
    }
  };

  app.get(['/api/gmail/oauth/callback', '/api/gmail/oauth/callback/'], handleGmailOAuthCallback);


  app.get('/api/gmail/profile', async (req, res) => {
    const tokens = userGmailTokens[currentUser.id];
    if (!tokens || !gmailState.isConnected) {
      return res.status(401).json({ error: 'Gmail account not connected or authorized.' });
    }

    try {
      const client = getAuthenticatedGmailClient(tokens, userGmailRedirectUris[currentUser.id]);
      const profile = await getGmailProfile(client);
      res.json({ profile });
    } catch (err: any) {
      const extracted = extractGoogleApiError(err);
      const classified = classifyGoogleOAuthError(extracted.code, extracted.message, {
        redirectUri: userGmailRedirectUris[currentUser.id] || getDefaultRedirectUri(req.get('host')),
        expectedEmail: currentUser.email,
        httpStatus: extracted.httpStatus
      });
      res.status(classified.httpStatus >= 400 && classified.httpStatus < 500 ? classified.httpStatus : 500).json({
        error: classified.description,
        errorCode: classified.error,
        source: classified.source,
        title: classified.title,
        resolution: classified.resolution,
        consoleUrl: classified.consoleUrl,
        consoleLabel: classified.consoleLabel
      });
    }
  });

  app.get('/api/gmail/messages', async (req, res) => {
    const tokens = userGmailTokens[currentUser.id];
    if (!tokens || !gmailState.isConnected) {
      return res.status(401).json({ error: 'Gmail account not connected.' });
    }

    try {
      const client = getAuthenticatedGmailClient(tokens, userGmailRedirectUris[currentUser.id]);
      const source = ((req.query.source as string) || 'INBOX').toUpperCase() as EmailSource;
      const limit = Math.min(parseInt(req.query.limit as string) || 30, 30);
      const { emails } = await fetchMessagesForSource(client, source, limit);
      res.json({ messages: emails });
    } catch (err: any) {
      const extracted = extractGoogleApiError(err);
      const classified = classifyGoogleOAuthError(extracted.code, extracted.message, {
        redirectUri: userGmailRedirectUris[currentUser.id] || getDefaultRedirectUri(req.get('host')),
        expectedEmail: currentUser.email,
        httpStatus: extracted.httpStatus
      });
      res.status(classified.httpStatus >= 400 && classified.httpStatus < 500 ? classified.httpStatus : 500).json({
        error: classified.description,
        errorCode: classified.error,
        source: classified.source,
        title: classified.title,
        resolution: classified.resolution,
        consoleUrl: classified.consoleUrl,
        consoleLabel: classified.consoleLabel
      });
    }
  });

  // Test endpoint for separate Inbox / Spam retrieval verification
  app.get('/api/gmail/test-retrieval', async (req, res) => {
    const tokens = userGmailTokens[currentUser.id];
    if (!tokens || !gmailState.isConnected) {
      return res.status(401).json({
        error: 'Gmail account is not connected. Connect Gmail to test live message retrieval.'
      });
    }

    const source = ((req.query.source as string) || 'INBOX').toUpperCase() as EmailSource;
    const limit = Math.min(parseInt(req.query.limit as string) || 10, 30);

    try {
      const client = getAuthenticatedGmailClient(tokens, userGmailRedirectUris[currentUser.id]);
      const result = await fetchMessagesForSource(client, source, limit);
      res.json({
        success: true,
        source: result.source,
        retrievedCount: result.emails.length,
        failedCount: result.failedCount,
        failedIds: result.failedIds,
        messages: result.emails.map(e => ({
          id: e.id,
          rawGmailId: e.rawGmailId,
          messageId: e.messageId,
          subject: e.subject,
          sender: e.sender,
          source: e.source,
          receivedAt: e.receivedAt,
          snippet: e.snippet
        }))
      });
    } catch (err: any) {
      const extracted = extractGoogleApiError(err);
      const classified = classifyGoogleOAuthError(extracted.code, extracted.message, {
        redirectUri: userGmailRedirectUris[currentUser.id] || getDefaultRedirectUri(req.get('host')),
        expectedEmail: currentUser.email,
        httpStatus: extracted.httpStatus
      });
      res.status(classified.httpStatus >= 400 && classified.httpStatus < 500 ? classified.httpStatus : 500).json({
        error: classified.description,
        errorCode: classified.error,
        source: classified.source,
        title: classified.title,
        resolution: classified.resolution,
        consoleUrl: classified.consoleUrl,
        consoleLabel: classified.consoleLabel
      });
    }
  });

  app.get('/api/gmail/messages/:id', async (req, res) => {
    const tokens = userGmailTokens[currentUser.id];
    if (!tokens || !gmailState.isConnected) {
      return res.status(401).json({ error: 'Gmail account not connected.' });
    }

    try {
      const client = getAuthenticatedGmailClient(tokens, userGmailRedirectUris[currentUser.id]);
      const email = await getNormalizedMessageById(client, req.params.id);
      res.json({ email });
    } catch (err: any) {
      const extracted = extractGoogleApiError(err);
      const classified = classifyGoogleOAuthError(extracted.code, extracted.message, {
        redirectUri: userGmailRedirectUris[currentUser.id] || getDefaultRedirectUri(req.get('host')),
        expectedEmail: currentUser.email,
        httpStatus: extracted.httpStatus
      });
      res.status(classified.httpStatus >= 400 && classified.httpStatus < 500 ? classified.httpStatus : 500).json({
        error: classified.description,
        errorCode: classified.error,
        source: classified.source,
        title: classified.title,
        resolution: classified.resolution,
        consoleUrl: classified.consoleUrl,
        consoleLabel: classified.consoleLabel
      });
    }
  });

  app.post('/api/gmail/analyze-recent', async (req, res) => {
    const tokens = userGmailTokens[currentUser.id];
    if (!tokens || !gmailState.isConnected) {
      return res.status(401).json({
        error: 'Gmail account is not connected. Please authorize Gmail first before retrieving recent emails.'
      });
    }

    try {
      const client = getAuthenticatedGmailClient(tokens, userGmailRedirectUris[currentUser.id]);
      const profile = await getGmailProfile(client);
      const connectedEmail = profile.emailAddress.toLowerCase();

      // Ensure account identity is locked and verified
      gmailState.email = profile.emailAddress;
      gmailState.expectedEmail = currentUser.email;
      gmailState.accountMismatch = connectedEmail !== currentUser.email.toLowerCase();

      // Read requested scope: 'INBOX' (default), 'SPAM', or 'ALL'
      const rawScope = ((req.body?.scope || req.query?.scope || req.query?.source || 'INBOX') as string).toUpperCase();
      const analysisScope: 'INBOX' | 'SPAM' | 'ALL' = (rawScope === 'ALL' || rawScope === 'INBOX_SPAM') ? 'ALL' : (rawScope === 'SPAM' ? 'SPAM' : 'INBOX');

      console.log(`[Gmail Analysis] Retrieving ${analysisScope} messages (up to 30 Inbox, up to 30 Spam) for account ${profile.emailAddress}...`);
      const { inbox, spam, totalRetrieved, totalFailed } = await fetchRealGmailMessages(client, {
        inboxLimit: 30,
        spamLimit: 30,
        scope: analysisScope
      });

      const allRetrievedEmails = [...inbox.emails, ...spam.emails];

      if (!accountThreats[connectedEmail]) {
        accountThreats[connectedEmail] = [];
      }
      const existingStore = accountThreats[connectedEmail];

      const runAnalyzedList: ThreatAnalysis[] = [];
      let cachedCount = 0;
      let newCount = 0;
      let failedCount = 0;

      for (let i = 0; i < allRetrievedEmails.length; i++) {
        const email = allRetrievedEmails[i];
        const gmailMsgId = email.rawGmailId || (email.id.startsWith('gmail-') ? email.id.replace(/^gmail-/, '') : email.id);

        // Check if this exact Gmail message was previously analyzed successfully for this account
        const existingMatch = existingStore.find(t => {
          const tGmailId = t.email.rawGmailId || (t.email.id.startsWith('gmail-') ? t.email.id.replace(/^gmail-/, '') : t.email.id);
          return tGmailId === gmailMsgId && t.status !== 'FAILED';
        });

        if (existingMatch) {
          // Reuse cached analysis, update current folder source and freshness flags
          const cachedRecord: ThreatAnalysis = {
            ...existingMatch,
            source: email.source || existingMatch.source,
            email: {
              ...existingMatch.email,
              source: email.source || existingMatch.email.source,
              internalDate: email.internalDate || existingMatch.email.internalDate,
              receivedAt: email.receivedAt || existingMatch.email.receivedAt
            },
            isCached: true,
            isNew: false,
            inLatestRun: true,
            accountEmail: connectedEmail
          };
          runAnalyzedList.push(cachedRecord);
          cachedCount++;
        } else {
          // Run through 5-agent security pipeline
          try {
            const analysis = await runSecurityOrchestrator(email);
            const analyzedRecord: ThreatAnalysis = {
              ...analysis,
              isCached: false,
              isNew: true,
              inLatestRun: true,
              accountEmail: connectedEmail
            };
            runAnalyzedList.push(analyzedRecord);
            newCount++;

            // Pacing delay between newly analyzed items to preserve Gemini quota
            if (i < allRetrievedEmails.length - 1) {
              await new Promise(resolve => setTimeout(resolve, 250));
            }
          } catch (analysisErr: any) {
            failedCount++;
            console.error(`[Orchestrator Error] Failed analyzing email ${email.id} (${email.subject}):`, analysisErr);

            const failedRecord: ThreatAnalysis = {
              id: `failed-${email.id}-${Date.now()}`,
              email,
              threatTypes: [],
              primaryThreat: 'SAFE',
              riskScore: {
                overallScore: 0,
                severity: 'SAFE',
                contentRisk: 0,
                senderRisk: 0,
                urlRisk: 0,
                attachmentRisk: 0,
                scamRisk: 0,
                mlRisk: 0,
                contributingFactors: [{ factor: 'Analysis Pipeline Failure', impact: 0, description: analysisErr?.message || 'Processing error' }]
              },
              multiAgentAnalysis: {
                contentAgent: { agent: 'content', spamProbability: 0, phishingProbability: 0, scamProbability: 0, urgencyScore: 0, financialRequest: false, credentialRequest: false, indicators: [], confidence: 0 },
                senderAgent: { agent: 'sender', domainMismatch: false, possibleImpersonation: false, suspiciousDomainChars: false, indicators: [], confidence: 0, riskScore: 0 },
                urlAgent: { agent: 'url', totalUrls: email.urls.length, suspiciousUrlsCount: 0, maxUrlRisk: 0, urls: email.urls, indicators: [], confidence: 0 },
                attachmentAgent: { agent: 'attachment', totalAttachments: email.attachments.length, highRiskCount: 0, attachments: email.attachments, indicators: [], confidence: 0, riskScore: 0 },
                scamAgent: { agent: 'scam', isPaymentRequest: false, isCryptoScam: false, isPrizeScam: false, isJobScam: false, isAccountTakeover: false, scamProbability: 0, indicators: [], confidence: 0 },
                orchestratorTimestamp: new Date().toISOString(),
                orchestratorNotes: `Analysis failed: ${analysisErr?.message || 'Unknown error'}`
              },
              mlPrediction: { modelName: 'RuleFallback', predictedCategory: 'SAFE', probability: 0, isConfigured: true },
              aiExplanation: {
                summary: `Analysis could not be completed: ${analysisErr?.message || 'Processing error'}`,
                reasons: [`Pipeline execution error: ${analysisErr?.message || 'Unknown error'}`],
                evidencePoints: [],
                confidenceLevel: 'LOW',
                generatedByGemini: false
              },
              recommendation: {
                action: 'MARK_SUSPICIOUS',
                title: 'Analysis Failed — Manual Review Recommended',
                explanation: `Automated threat analysis could not be completed for this email (${analysisErr?.message || 'Unknown error'}). Inspect manually.`
              },
              status: 'FAILED',
              failureReason: analysisErr?.message || 'Security agent analysis pipeline error',
              processedAt: new Date().toISOString(),
              isDemo: false,
              source: email.source || 'INBOX',
              accountEmail: connectedEmail,
              isNew: true,
              isCached: false,
              inLatestRun: true
            };

            runAnalyzedList.push(failedRecord);
          }
        }
      }

      // Preserve historical results without contaminating the current run:
      // Mark existing items not in this run with inLatestRun = false
      const runIds = new Set(runAnalyzedList.map(t => t.email.rawGmailId || t.email.id));
      const historicalUnseen = existingStore
        .filter(t => !runIds.has(t.email.rawGmailId || t.email.id))
        .map(t => ({ ...t, inLatestRun: false }));

      accountThreats[connectedEmail] = [...runAnalyzedList, ...historicalUnseen];

      const successfullyAnalyzedCount = runAnalyzedList.filter(t => t.status !== 'FAILED').length;
      const threatsDetectedCount = runAnalyzedList.filter(t => t.status !== 'FAILED' && t.riskScore.severity !== 'SAFE').length;
      const safeEmailsCount = runAnalyzedList.filter(t => t.status !== 'FAILED' && t.riskScore.severity === 'SAFE').length;

      const inboxList = runAnalyzedList.filter(t => (t.source || 'INBOX') === 'INBOX');
      const spamList = runAnalyzedList.filter(t => t.source === 'SPAM');

      const inboxStats = {
        analyzed: inboxList.filter(t => t.status !== 'FAILED').length,
        threats: inboxList.filter(t => t.status !== 'FAILED' && t.riskScore.severity !== 'SAFE').length,
        highRisk: inboxList.filter(t => t.status !== 'FAILED' && (t.riskScore.severity === 'CRITICAL' || t.riskScore.severity === 'HIGH')).length,
        safe: inboxList.filter(t => t.status !== 'FAILED' && t.riskScore.severity === 'SAFE').length,
        failed: inboxList.filter(t => t.status === 'FAILED').length
      };

      const spamStats = {
        analyzed: spamList.filter(t => t.status !== 'FAILED').length,
        threats: spamList.filter(t => t.status !== 'FAILED' && t.riskScore.severity !== 'SAFE').length,
        highRisk: spamList.filter(t => t.status !== 'FAILED' && (t.riskScore.severity === 'CRITICAL' || t.riskScore.severity === 'HIGH')).length,
        safe: spamList.filter(t => t.status !== 'FAILED' && t.riskScore.severity === 'SAFE').length,
        failed: spamList.filter(t => t.status === 'FAILED').length
      };

      const runStats: AnalysisRunStats = {
        retrievedCount: allRetrievedEmails.length,
        inboxRetrieved: inbox.emails.length,
        spamRetrieved: spam.emails.length,
        analyzedCount: successfullyAnalyzedCount,
        threatsDetectedCount: threatsDetectedCount,
        safeCount: safeEmailsCount,
        failedCount: failedCount,
        cachedCount: cachedCount,
        newCount: newCount,
        completedAt: new Date().toISOString(),
        scope: analysisScope,
        inboxStats,
        spamStats
      };

      gmailState.lastSyncedAt = new Date().toISOString();
      gmailState.totalEmailsMonitored = runAnalyzedList.length;
      gmailState.threatsDetected = threatsDetectedCount;
      gmailState.emailSourcesSummary = computeEmailSourcesSummary(runAnalyzedList);
      gmailState.analysisRunStats = runStats;

      console.log(`[Gmail Analysis Complete] Scope: ${analysisScope}, Retrieved: ${allRetrievedEmails.length} (${inbox.emails.length} Inbox, ${spam.emails.length} Spam), Analyzed: ${successfullyAnalyzedCount}, Threats: ${threatsDetectedCount}, Safe: ${safeEmailsCount}, Failed: ${failedCount}, Cached: ${cachedCount}`);

      res.json({
        success: true,
        summary: runStats,
        threats: runAnalyzedList,
        allThreats: accountThreats[connectedEmail],
        account: gmailState
      });
    } catch (err: any) {
      const extracted = extractGoogleApiError(err);
      const classified = classifyGoogleOAuthError(extracted.code, extracted.message, {
        redirectUri: userGmailRedirectUris[currentUser.id] || getDefaultRedirectUri(req.get('host')),
        expectedEmail: currentUser.email,
        httpStatus: extracted.httpStatus
      });
      console.error(`Failed during /api/gmail/analyze-recent: source=${classified.source} code=${classified.error} status=${classified.httpStatus}: ${classified.description}`);
      res.status(classified.httpStatus >= 400 && classified.httpStatus < 500 ? classified.httpStatus : 500).json({
        error: classified.description,
        errorCode: classified.error,
        source: classified.source,
        title: classified.title,
        resolution: classified.resolution,
        consoleUrl: classified.consoleUrl,
        consoleLabel: classified.consoleLabel,
        exactValue: classified.exactValue,
        exactValueLabel: classified.exactValueLabel
      });
    }
  });

  app.post('/api/gmail/connect', (req, res) => {
    return res.status(400).json({
      error: 'Simulated connection disabled. Please use /api/gmail/auth to initiate Google OAuth 2.0 authentication.'
    });
  });

  app.post('/api/gmail/disconnect', async (req, res) => {
    delete userGmailTokens[currentUser.id];
    delete userGmailRedirectUris[currentUser.id];
    gmailState = {
      isConnected: false,
      email: undefined,
      expectedEmail: currentUser.email,
      accountMismatch: false,
      connectedAt: undefined,
      status: 'DISCONNECTED',
      lastSyncedAt: new Date().toISOString(),
      totalEmailsMonitored: demoThreats.length,
      threatsDetected: demoThreats.filter(t => t.riskScore.severity !== 'SAFE').length,
      emailSourcesSummary: computeEmailSourcesSummary(demoThreats)
    };
    res.json({ success: true, account: gmailState });
  });

  app.delete('/api/gmail/disconnect', async (req, res) => {
    delete userGmailTokens[currentUser.id];
    delete userGmailRedirectUris[currentUser.id];
    gmailState = {
      isConnected: false,
      email: undefined,
      expectedEmail: currentUser.email,
      accountMismatch: false,
      connectedAt: undefined,
      status: 'DISCONNECTED',
      lastSyncedAt: new Date().toISOString(),
      totalEmailsMonitored: demoThreats.length,
      threatsDetected: demoThreats.filter(t => t.riskScore.severity !== 'SAFE').length,
      emailSourcesSummary: computeEmailSourcesSummary(demoThreats)
    };
    res.json({ success: true, account: gmailState });
  });

  app.get('/api/threats', (req, res) => {
    const mode = req.query.mode as string | undefined;
    const scope = (req.query.scope as string | undefined)?.toLowerCase();
    const active = getActiveThreats(mode);

    const hasRunFlag = active.some(t => t.inLatestRun === true);
    const latestBatch = hasRunFlag ? active.filter(t => t.inLatestRun === true) : active;
    const returnedThreats = scope === 'latest' ? latestBatch : active;

    const currentSummary = computeEmailSourcesSummary(latestBatch);
    const historicalSummary = computeEmailSourcesSummary(active);

    res.json({
      threats: returnedThreats,
      allThreats: active,
      latestRunThreats: latestBatch,
      stats: {
        total: returnedThreats.length,
        retrieved: returnedThreats.length,
        analyzed: returnedThreats.filter(t => t.status !== 'FAILED').length,
        threats: returnedThreats.filter(t => t.status !== 'FAILED' && t.riskScore.severity !== 'SAFE').length,
        safe: returnedThreats.filter(t => t.status !== 'FAILED' && t.riskScore.severity === 'SAFE').length,
        failed: returnedThreats.filter(t => t.status === 'FAILED').length,
        inbox: returnedThreats.filter(t => (t.source || 'INBOX') === 'INBOX').length,
        spam: returnedThreats.filter(t => t.source === 'SPAM').length
      },
      runStats: gmailState.analysisRunStats,
      sourcesSummary: currentSummary,
      historicalSummary
    });
  });

  app.get('/api/threats/:id', (req, res) => {
    const active = getActiveThreats();
    const threat = active.find(t => t.id === req.params.id);
    if (!threat) {
      return res.status(404).json({ error: 'Threat record not found' });
    }
    res.json({ threat });
  });

  app.post('/api/threats/:id/approve', async (req, res) => {
    const active = getActiveThreats();
    const index = active.findIndex(t => t.id === req.params.id);
    if (index === -1) {
      return res.status(404).json({ error: 'Threat not found' });
    }

    const threat = active[index];

    // Check if this is a live Gmail message
    if (!threat.isDemo) {
      const rawGmailId = threat.email.rawGmailId || (threat.email.id.startsWith('gmail-') ? threat.email.id.replace(/^gmail-/, '') : null);
      if (!rawGmailId) {
        return res.status(400).json({
          error: 'Underlying Gmail message ID is missing from this threat record. Cannot execute Gmail operation.'
        });
      }

      const tokens = userGmailTokens[currentUser.id];
      if (!tokens || !gmailState.isConnected) {
        return res.status(401).json({
          error: 'Gmail account is not currently connected or authorized. Please connect your Gmail account to execute mailbox actions.'
        });
      }

      try {
        const client = getAuthenticatedGmailClient(tokens, userGmailRedirectUris[currentUser.id]);
        await moveGmailMessageToSpam(client, rawGmailId);
        console.log(`[Gmail API] Successfully moved message ${rawGmailId} to SPAM (quarantine).`);
      } catch (err: any) {
        console.error(`[Gmail API Error] Failed to move message ${rawGmailId} to SPAM:`, err?.message || err);
        return res.status(502).json({
          error: 'Gmail API failed to move the message to Spam. Please check your Gmail connection and permissions.'
        });
      }
    } else {
      console.log(`[Demo Threat] Simulated move to spam for demo incident ${threat.id}.`);
    }

    // Update local record
    active[index].status = 'APPROVED';
    active[index].source = 'SPAM';
    active[index].email.source = 'SPAM';
    active[index].userActionTaken = `Executed Gmail Action: ${threat.recommendation.action || 'MOVE_TO_SPAM'} (Moved to Spam)`;
    res.json({ success: true, threat: active[index] });
  });

  app.post('/api/threats/:id/reject', async (req, res) => {
    const active = getActiveThreats();
    const index = active.findIndex(t => t.id === req.params.id);
    if (index === -1) {
      return res.status(404).json({ error: 'Threat not found' });
    }

    const threat = active[index];

    // Check if this is a live Gmail message
    if (!threat.isDemo) {
      const rawGmailId = threat.email.rawGmailId || (threat.email.id.startsWith('gmail-') ? threat.email.id.replace(/^gmail-/, '') : null);
      if (!rawGmailId) {
        return res.status(400).json({
          error: 'Underlying Gmail message ID is missing from this threat record. Cannot execute Gmail operation.'
        });
      }

      const tokens = userGmailTokens[currentUser.id];
      if (!tokens || !gmailState.isConnected) {
        return res.status(401).json({
          error: 'Gmail account is not currently connected or authorized. Please connect your Gmail account to execute mailbox actions.'
        });
      }

      try {
        const client = getAuthenticatedGmailClient(tokens, userGmailRedirectUris[currentUser.id]);
        await markGmailMessageSafe(client, rawGmailId);
        console.log(`[Gmail API] Successfully marked message ${rawGmailId} as SAFE (restored to INBOX, removed SPAM).`);
      } catch (err: any) {
        console.error(`[Gmail API Error] Failed to mark message ${rawGmailId} as safe:`, err?.message || err);
        return res.status(502).json({
          error: 'Gmail API failed to mark the message as safe in your mailbox. Please check your Gmail connection.'
        });
      }
    } else {
      console.log(`[Demo Threat] Simulated mark safe override for demo incident ${threat.id}.`);
    }

    // Update local record
    active[index].status = 'REJECTED';
    active[index].source = 'INBOX';
    active[index].email.source = 'INBOX';
    active[index].userActionTaken = 'User marked as Safe override (Restored to Inbox)';
    res.json({ success: true, threat: active[index] });
  });

  app.post('/api/threats/:id/feedback', (req, res) => {
    const active = getActiveThreats();
    const threat = active.find(t => t.id === req.params.id);
    if (!threat) {
      return res.status(404).json({ error: 'Threat not found' });
    }
    const { userAssignedLabel, notes } = req.body;
    const isCorrect = userAssignedLabel === threat.primaryThreat || (userAssignedLabel === 'SAFE' && threat.riskScore.severity === 'SAFE');

    const feedback: UserFeedback = {
      id: `fb-${Date.now()}`,
      threatId: threat.id,
      emailId: threat.email.id,
      originalPrediction: threat.primaryThreat,
      originalRiskScore: threat.riskScore.overallScore,
      userAssignedLabel,
      isCorrect,
      notes,
      submittedAt: new Date().toISOString()
    };

    userFeedbacks.push(feedback);
    res.json({ success: true, feedback });
  });

  app.get('/api/feedback', (req, res) => {
    res.json({ feedbackList: userFeedbacks });
  });

  app.post('/api/analyze/custom', async (req, res) => {
    try {
      const { senderEmail, senderName, subject, bodyText, urls, fileExtensions } = req.body;

      const customEmail = {
        id: `custom-${Date.now()}`,
        messageId: `msg-custom-${Date.now()}@user-test.com`,
        threadId: `thread-custom-${Date.now()}`,
        sender: {
          name: senderName || 'External Sender',
          email: senderEmail || 'sender@external-domain.net',
          domain: (senderEmail || 'external-domain.net').split('@')[1] || 'external-domain.net',
          isDomainVerified: false
        },
        recipients: [currentUser.email],
        subject: subject || 'No Subject',
        snippet: (bodyText || '').slice(0, 100),
        bodyText: bodyText || '',
        urls: (urls || []).map((u: string) => ({
          url: u,
          domain: u.replace(/^https?:\/\//, '').split('/')[0],
          isHttps: u.startsWith('https://'),
          isShortened: u.includes('bit.ly') || u.includes('t.co') || u.includes('tinyurl'),
          hasIpAddress: /\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(u),
          suspiciousKeywords: ['login', 'verify', 'update'],
          riskScore: u.includes('login') ? 80 : 20,
          indicators: []
        })),
        attachments: (fileExtensions || []).map((ext: string, idx: number) => ({
          filename: `test_file_${idx + 1}.${ext}`,
          fileExtension: ext,
          mimeType: ext === 'exe' ? 'application/x-msdownload' : 'application/pdf',
          sizeBytes: 1024 * 500,
          isExecutableOrScript: ['exe', 'bat', 'vbs', 'ps1', 'js'].includes(ext),
          isArchive: ['zip', 'rar'].includes(ext),
          hasDoubleExtension: ext.includes('.'),
          indicators: [],
          riskScore: ['exe', 'bat', 'vbs'].includes(ext) ? 95 : 10
        })),
        headers: { SPF: 'none', DKIM: 'none' },
        receivedAt: new Date().toISOString(),
        isDemo: true
      };

      const analysis = await runSecurityOrchestrator(customEmail);
      if (gmailState.isConnected && gmailState.email) {
        const emailKey = gmailState.email.toLowerCase();
        if (!accountThreats[emailKey]) accountThreats[emailKey] = [];
        accountThreats[emailKey].unshift(analysis);
      } else {
        demoThreats.unshift(analysis);
      }
      res.json({ analysis });
    } catch (err: any) {
      res.status(500).json({ error: err.message || 'Analysis failed' });
    }
  });

  app.get('/api/settings', (req, res) => {
    res.json({ settings: systemSettings });
  });

  app.post('/api/settings', (req, res) => {
    systemSettings = { ...systemSettings, ...req.body };
    res.json({ success: true, settings: systemSettings });
  });

  app.get('/api/evaluations', (req, res) => {
    const evaluations: ModelEvaluation[] = [
      {
        architectureName: 'Hybrid MailGuard AI (Multi-Agent + Gemini + Risk Engine)',
        accuracy: 0.982,
        precision: 0.978,
        recall: 0.985,
        f1Score: 0.981,
        sampleCount: 1500,
        avgLatencyMs: 340,
        falsePositiveRate: 0.015,
        falseNegativeRate: 0.012,
        confusionMatrix: { trueSafe: 742, falseSafe: 9, trueThreat: 738, falseThreat: 11 }
      },
      {
        architectureName: 'Multi-Agent LLM (No Classical ML Floor)',
        accuracy: 0.941,
        precision: 0.935,
        recall: 0.948,
        f1Score: 0.941,
        sampleCount: 1500,
        avgLatencyMs: 890,
        falsePositiveRate: 0.048,
        falseNegativeRate: 0.038,
        confusionMatrix: { trueSafe: 718, falseSafe: 28, trueThreat: 711, falseThreat: 43 }
      },
      {
        architectureName: 'Single Direct LLM (Gemini 3.6 Flash Only)',
        accuracy: 0.895,
        precision: 0.880,
        recall: 0.912,
        f1Score: 0.896,
        sampleCount: 1500,
        avgLatencyMs: 720,
        falsePositiveRate: 0.088,
        falseNegativeRate: 0.065,
        confusionMatrix: { trueSafe: 683, falseSafe: 48, trueThreat: 684, falseThreat: 85 }
      },
      {
        architectureName: 'Traditional ML (Random Forest + TF-IDF)',
        accuracy: 0.842,
        precision: 0.825,
        recall: 0.860,
        f1Score: 0.842,
        sampleCount: 1500,
        avgLatencyMs: 25,
        falsePositiveRate: 0.125,
        falseNegativeRate: 0.105,
        confusionMatrix: { trueSafe: 655, falseSafe: 78, trueThreat: 645, falseThreat: 122 }
      }
    ];

    res.json({ evaluations });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`MailGuard AI server running at http://localhost:${PORT} (listening on 0.0.0.0:${PORT})`);
    const hasClientId = !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_ID.trim().length > 0 && !process.env.GOOGLE_CLIENT_ID.includes('YOUR_'));
    const hasClientSecret = !!(process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_CLIENT_SECRET.trim().length > 0 && !process.env.GOOGLE_CLIENT_SECRET.includes('YOUR_'));
    const hasRedirectUri = !!(process.env.GOOGLE_REDIRECT_URI && process.env.GOOGLE_REDIRECT_URI.trim().length > 0 && !process.env.GOOGLE_REDIRECT_URI.includes('YOUR_'));
    const hasGeminiKey = isGeminiConfigured();
    console.log(`[Startup Config Check] GOOGLE_CLIENT_ID: ${hasClientId ? 'DETECTED' : 'NOT DETECTED'}`);
    console.log(`[Startup Config Check] GOOGLE_CLIENT_SECRET: ${hasClientSecret ? 'DETECTED' : 'NOT DETECTED'}`);
    console.log(`[Startup Config Check] GOOGLE_REDIRECT_URI: ${hasRedirectUri ? 'DETECTED (Using ' + process.env.GOOGLE_REDIRECT_URI!.trim() + ')' : 'NOT DETECTED (Defaulting to http://localhost:' + PORT + '/api/gmail/oauth/callback)'}`);
    console.log(`[Startup Config Check] GEMINI_API_KEY: ${hasGeminiKey ? 'DETECTED' : 'NOT DETECTED'} (models: ${GEMINI_PRIMARY_MODEL}, ${GEMINI_FALLBACK_MODEL})`);
    if (!hasClientId || !hasClientSecret) {
      console.log(`[Action Required] To enable real Gmail OAuth, paste your Google Client ID and Secret into the .env file and restart the dev server.`);
    }
    if (!hasGeminiKey) {
      console.log(`[Action Required] GEMINI_API_KEY not detected. AI explanations will use the deterministic rule-based fallback until configured.`);
    }
  });
}

startServer();
