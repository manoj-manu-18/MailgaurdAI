import { GoogleGenAI } from '@google/genai';
import { MultiAgentAnalysis, NormalizedEmail, Recommendation, RiskScoreBreakdown, ThreatType } from '../../src/types.js';

export const GEMINI_PRIMARY_MODEL = 'gemini-3.5-flash-lite';
export const GEMINI_FALLBACK_MODEL = 'gemini-helium';
export const CANDIDATE_MODELS = [GEMINI_PRIMARY_MODEL, GEMINI_FALLBACK_MODEL] as const;

export const GEMINI_REQUEST_TIMEOUT_MS = 18_000;
export const GEMINI_MAX_RETRIES_PER_MODEL = 2; // Up to 3 attempts total per model
export const GEMINI_BASE_BACKOFF_MS = 500;
export const GEMINI_MAX_BACKOFF_MS = 4_000;
const DAILY_QUOTA_COOLDOWN_MS = 15 * 60 * 1000; // Skip daily-quota-exhausted model for 15 minutes

export type GeminiErrorCategory =
  | 'unconfigured'
  | 'auth'
  | 'rate_limit'
  | 'model_not_found'
  | 'network'
  | 'dns'
  | 'timeout'
  | 'server_error'
  | 'invalid_response'
  | 'unknown';

export interface GeminiHealthState {
  configured: boolean;
  primaryModel: string;
  fallbackModel: string;
  lastStatus: 'unknown' | 'ok' | 'degraded' | 'unavailable' | 'unconfigured';
  lastErrorCategory: GeminiErrorCategory | null;
  lastErrorMessage: string | null;
  lastSuccessAt: string | null;
  lastModelUsed: string | null;
}

export interface GeminiCallOptions {
  models?: readonly string[];
  timeoutMs?: number;
  maxRetriesPerModel?: number;
  baseBackoffMs?: number;
  invokeModel?: (model: string, prompt: string, systemInstruction: string, signal: AbortSignal) => Promise<string | undefined>;
}

export interface GeminiCallResult {
  text: string | null;
  modelUsed: string | null;
  attempts: number;
  errorCategory: GeminiErrorCategory | null;
  errorMessage: string | null;
}

interface ExplanationResult {
  summary: string;
  reasons: string[];
  evidencePoints: string[];
  confidenceLevel: 'HIGH' | 'MEDIUM' | 'LOW';
  generatedByGemini: boolean;
  recommendation: Recommendation;
}

let aiClient: GoogleGenAI | null = null;
let aiClientKeyFingerprint: string | null = null;
const explanationCache = new Map<string, ExplanationResult>();
const modelCooldownUntil = new Map<string, number>();

const healthState: GeminiHealthState = {
  configured: false,
  primaryModel: GEMINI_PRIMARY_MODEL,
  fallbackModel: GEMINI_FALLBACK_MODEL,
  lastStatus: 'unknown',
  lastErrorCategory: null,
  lastErrorMessage: null,
  lastSuccessAt: null,
  lastModelUsed: null,
};

const RESPONSE_JSON_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: '1-2 sentence plain language summary of the security assessment.' },
    reasons: {
      type: 'array',
      items: { type: 'string' },
      description: 'Concise list of 2-5 evidence-backed reasons supporting the assessment.',
    },
    recommendationTitle: { type: 'string', description: 'Short title of the recommended action.' },
    recommendationExplanation: { type: 'string', description: '1-2 sentences explaining why the user should take this action.' },
  },
  required: ['summary', 'reasons', 'recommendationTitle', 'recommendationExplanation'],
};

const SYSTEM_INSTRUCTION = `You are the lead AI Security Analyst for MailGuard AI.
Evaluate the email context and automated security agent findings accurately and return strictly valid JSON matching the requested schema.
Keep explanations concise, factual, and grounded in the email content.
Handle negated or benign statements accurately: text like "No password, payment information, urgent request, suspicious links, or attachments are included" is safe and must never be flagged as an active threat.`;

export function isGeminiConfigured(): boolean {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return false;
  if (apiKey === 'MY_GEMINI_API_KEY' || apiKey.includes('YOUR_')) return false;
  return apiKey.length >= 10;
}

function getSafeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  // Never leak API keys or query-string credentials in logs or diagnostics
  return raw
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/(api[_-]?key|key)=([^&\s]+)/gi, '$1=[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 240);
}

export function classifyGeminiError(err: any): {
  category: GeminiErrorCategory;
  retryable: boolean;
  tryNextModel: boolean;
  message: string;
} {
  const message = getSafeErrorMessage(err);
  const lower = message.toLowerCase();
  const status = Number(err?.status ?? err?.code ?? 0);
  const causeCode = String(err?.cause?.code ?? err?.code ?? '').toUpperCase();

  if (
    status === 401 ||
    status === 403 ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('permission_denied') ||
    lower.includes('unauthenticated')
  ) {
    return {
      category: 'auth',
      retryable: false,
      tryNextModel: false,
      message: `Authentication/permission failed (${status || 'auth error'}). Verify GEMINI_API_KEY in root .env.`,
    };
  }

  if (
    status === 404 ||
    lower.includes('not_found') ||
    lower.includes('not found') ||
    lower.includes('is not supported')
  ) {
    return {
      category: 'model_not_found',
      retryable: false,
      tryNextModel: true,
      message: `Model endpoint not found (${status || 404}): ${message}`,
    };
  }

  if (
    status === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('rate limit') ||
    lower.includes('quota')
  ) {
    const isDailyQuota = lower.includes('per day') || lower.includes('daily') || lower.includes('retry in ');
    return {
      category: 'rate_limit',
      retryable: !isDailyQuota,
      tryNextModel: true,
      message: `Rate limit or quota reached (${status || 429}): ${message}`,
    };
  }

  if (
    err?.name === 'AbortError' ||
    causeCode === 'ETIMEDOUT' ||
    causeCode === 'UND_ERR_CONNECT_TIMEOUT' ||
    lower.includes('aborted') ||
    lower.includes('timeout') ||
    lower.includes('timed out')
  ) {
    return {
      category: 'timeout',
      retryable: true,
      tryNextModel: true,
      message: `Request timed out: ${message}`,
    };
  }

  if (causeCode === 'ENOTFOUND' || causeCode === 'EAI_AGAIN' || lower.includes('enotfound') || lower.includes('eai_again') || lower.includes('getaddrinfo')) {
    return {
      category: 'dns',
      retryable: true,
      tryNextModel: false,
      message: `DNS resolution failed (${causeCode || 'DNS'}): Check internet/DNS connectivity to generativelanguage.googleapis.com.`,
    };
  }

  if (
    lower.includes('fetch failed') ||
    causeCode === 'ECONNRESET' ||
    causeCode === 'ECONNREFUSED' ||
    causeCode === 'EPIPE' ||
    causeCode === 'UND_ERR_SOCKET' ||
    lower.includes('network') ||
    lower.includes('socket')
  ) {
    return {
      category: 'network',
      retryable: true,
      tryNextModel: true,
      message: `Network transport failed (${causeCode || 'fetch failed'}): ${message}`,
    };
  }

  if (status >= 500 || lower.includes('unavailable') || lower.includes('overloaded') || lower.includes('internal error')) {
    return {
      category: 'server_error',
      retryable: true,
      tryNextModel: true,
      message: `Temporary Gemini server error (${status || '5xx'}): ${message}`,
    };
  }

  if (status === 400 || lower.includes('invalid_argument')) {
    return {
      category: 'invalid_response',
      retryable: false,
      tryNextModel: true,
      message: `Invalid request (${status || 400}): ${message}`,
    };
  }

  return {
    category: 'unknown',
    retryable: true,
    tryNextModel: true,
    message: message || 'Unexpected Gemini API error',
  };
}

function getGeminiClient(): GoogleGenAI | null {
  if (!isGeminiConfigured()) {
    aiClient = null;
    aiClientKeyFingerprint = null;
    healthState.configured = false;
    healthState.lastStatus = 'unconfigured';
    return null;
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const keyFingerprint = `${apiKey.length}:${apiKey.slice(0, 4)}`;

  if (!aiClient || aiClientKeyFingerprint !== keyFingerprint) {
    try {
      aiClient = new GoogleGenAI({
        apiKey,
        httpOptions: {
          timeout: GEMINI_REQUEST_TIMEOUT_MS,
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
      aiClientKeyFingerprint = keyFingerprint;
      healthState.configured = true;
    } catch (err) {
      console.warn('[Gemini API] Failed to initialize client:', getSafeErrorMessage(err));
      healthState.configured = false;
      healthState.lastStatus = 'unavailable';
      healthState.lastErrorCategory = 'unknown';
      healthState.lastErrorMessage = 'Failed to initialize Gemini SDK client.';
      return null;
    }
  }

  healthState.configured = true;
  return aiClient;
}

export function getGeminiHealth(): GeminiHealthState {
  const configured = isGeminiConfigured();
  return {
    ...healthState,
    configured,
    lastStatus: configured ? healthState.lastStatus : 'unconfigured',
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function computeBackoffMs(attempt: number, baseBackoffMs: number): number {
  const exp = Math.min(GEMINI_MAX_BACKOFF_MS, baseBackoffMs * Math.pow(2, attempt));
  const jitter = Math.floor(Math.random() * Math.min(200, Math.max(20, Math.floor(baseBackoffMs * 0.25))));
  return Math.min(GEMINI_MAX_BACKOFF_MS, exp + jitter);
}

async function defaultInvokeModel(
  model: string,
  prompt: string,
  systemInstruction: string,
  signal: AbortSignal
): Promise<string | undefined> {
  const client = getGeminiClient();
  if (!client) {
    throw new Error('GEMINI_API_KEY is not configured.');
  }

  const interaction = await client.interactions.create(
    {
      model,
      input: prompt,
      system_instruction: systemInstruction,
      store: false,
      generation_config: {
        thinking_level: 'minimal',
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: RESPONSE_JSON_SCHEMA,
      },
    },
    { signal, timeout: GEMINI_REQUEST_TIMEOUT_MS }
  );

  return interaction.output_text?.trim();
}

async function invokeWithTimeout<T>(
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fn(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          const timeoutErr = new Error(`Gemini request timed out after ${timeoutMs}ms`);
          timeoutErr.name = 'AbortError';
          reject(timeoutErr);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function executeGeminiWithRetryAndFallback(
  prompt: string,
  options: GeminiCallOptions = {}
): Promise<GeminiCallResult> {
  const useCustomInvoker = typeof options.invokeModel === 'function';
  if (!useCustomInvoker && !getGeminiClient()) {
    return {
      text: null,
      modelUsed: null,
      attempts: 0,
      errorCategory: 'unconfigured',
      errorMessage: 'GEMINI_API_KEY is not configured.',
    };
  }

  const models = options.models ?? CANDIDATE_MODELS;
  const timeoutMs = options.timeoutMs ?? GEMINI_REQUEST_TIMEOUT_MS;
  const maxRetries = Math.max(0, options.maxRetriesPerModel ?? GEMINI_MAX_RETRIES_PER_MODEL);
  const baseBackoffMs = Math.max(0, options.baseBackoffMs ?? GEMINI_BASE_BACKOFF_MS);
  const invoke = options.invokeModel ?? defaultInvokeModel;

  let totalAttempts = 0;
  let lastCategory: GeminiErrorCategory = 'unknown';
  let lastMessage = 'Gemini API unavailable.';

  for (const model of models) {
    const cooldownExpiry = modelCooldownUntil.get(model);
    if (!useCustomInvoker && cooldownExpiry && cooldownExpiry > Date.now()) {
      lastCategory = 'rate_limit';
      lastMessage = `Model ${model} is in temporary quota cooldown.`;
      continue;
    }

    let shouldTryNextModel = true;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      totalAttempts++;
      try {
        const text = await invokeWithTimeout(timeoutMs, (signal) =>
          invoke(model, prompt, SYSTEM_INSTRUCTION, signal)
        );

        const trimmed = text?.trim();
        if (trimmed) {
          modelCooldownUntil.delete(model);
          healthState.lastStatus = model === GEMINI_PRIMARY_MODEL ? 'ok' : 'degraded';
          healthState.lastErrorCategory = null;
          healthState.lastErrorMessage = null;
          healthState.lastSuccessAt = new Date().toISOString();
          healthState.lastModelUsed = model;
          return {
            text: trimmed,
            modelUsed: model,
            attempts: totalAttempts,
            errorCategory: null,
            errorMessage: null,
          };
        }

        lastCategory = 'invalid_response';
        lastMessage = `Model ${model} returned an empty response.`;
        console.warn(`[Gemini API] ${lastMessage}`);
        break;
      } catch (err) {
        const classified = classifyGeminiError(err);
        lastCategory = classified.category;
        lastMessage = classified.message;
        shouldTryNextModel = classified.tryNextModel;

        if (!useCustomInvoker && classified.category === 'rate_limit' && !classified.retryable) {
          modelCooldownUntil.set(model, Date.now() + DAILY_QUOTA_COOLDOWN_MS);
        }

        const willRetry = classified.retryable && attempt < maxRetries;
        const logMsg =
          `[Gemini API] Model ${model} attempt ${attempt + 1}/${maxRetries + 1} failed [${classified.category}]: ${classified.message}` +
          (willRetry ? ' (retrying with backoff...)' : '');
        if (willRetry) {
          console.info(logMsg);
        } else {
          console.warn(logMsg);
        }

        if (willRetry) {
          const delayMs = computeBackoffMs(attempt, baseBackoffMs);
          await sleep(delayMs);
          continue;
        }

        break;
      }
    }

    if (!shouldTryNextModel) {
      break;
    }
  }

  healthState.lastStatus = 'unavailable';
  healthState.lastErrorCategory = lastCategory;
  healthState.lastErrorMessage = lastMessage;

  return {
    text: null,
    modelUsed: null,
    attempts: totalAttempts,
    errorCategory: lastCategory,
    errorMessage: lastMessage,
  };
}

function buildFallbackExplanation(
  allIndicators: string[],
  riskScore: RiskScoreBreakdown,
  threatTypes: ThreatType[],
  reasonNote: string
): ExplanationResult {
  const baseSummary =
    riskScore.severity === 'SAFE'
      ? 'This email passed all automated security checks. No suspicious links, credential requests, or unsafe attachments were detected.'
      : `Threat Detected: ${threatTypes.join(', ')} with a risk score of ${riskScore.overallScore}/100 (${riskScore.severity}). Automated security agents identified suspicious content, sender, URL, attachment, or scam indicators.`;

  const defaultReasons =
    allIndicators.length > 0
      ? allIndicators.slice(0, 5)
      : ['Email authentication and structure match standard expected safe communications.'];

  const defaultRecommendation: Recommendation =
    riskScore.severity === 'SAFE'
      ? {
          action: 'MARK_SAFE',
          title: 'No Action Needed',
          explanation: 'Email passed automated checks. You can interact with this message normally.',
        }
      : riskScore.severity === 'CRITICAL' || riskScore.severity === 'HIGH'
      ? {
          action: 'MOVE_TO_SPAM',
          title: 'Move Email to Spam / Quarantine',
          explanation:
            'Do not click any links or download attachments. Move this message to Spam to prevent credential theft or malware execution.',
          suggestedGmailLabel: 'MailGuard/Threat-Blocked',
        }
      : {
          action: 'MARK_SUSPICIOUS',
          title: 'Flag as Suspicious',
          explanation:
            'Proceed with caution. Verify sender via an out-of-band communication channel before acting on any request.',
          suggestedGmailLabel: 'MailGuard/Suspicious',
        };

  return {
    summary: `${baseSummary} (${reasonNote})`,
    reasons: defaultReasons,
    evidencePoints: allIndicators,
    confidenceLevel: 'MEDIUM',
    generatedByGemini: false,
    recommendation: defaultRecommendation,
  };
}

export async function generateGeminiExplanation(
  email: NormalizedEmail,
  multiAgent: MultiAgentAnalysis,
  riskScore: RiskScoreBreakdown,
  threatTypes: ThreatType[]
): Promise<ExplanationResult> {
  // Check in-memory cache first (only successful Gemini explanations are cached)
  const cacheKey = `${email.messageId || email.id}-${riskScore.overallScore}`;
  if (explanationCache.has(cacheKey)) {
    return explanationCache.get(cacheKey)!;
  }

  const allIndicators: string[] = [
    ...multiAgent.contentAgent.indicators,
    ...multiAgent.senderAgent.indicators,
    ...multiAgent.urlAgent.indicators,
    ...multiAgent.attachmentAgent.indicators,
    ...multiAgent.scamAgent.indicators,
  ];

  if (!isGeminiConfigured()) {
    return buildFallbackExplanation(
      allIndicators,
      riskScore,
      threatTypes,
      'AI explanation unavailable: GEMINI_API_KEY not configured — using rule-based security engine'
    );
  }

  const prompt = `Analyze the following email security context and produce a clear, accurate, human-readable security assessment in JSON format.

EMAIL DETAILS:
- Subject: "${email.subject}"
- Sender: "${email.sender.name}" <${email.sender.email}> (Domain: ${email.sender.domain})
- Full Body Text: "${email.bodyText.slice(0, 1000)}"

SECURITY AGENT DETECTED EVIDENCE:
${allIndicators.length > 0 ? allIndicators.map(i => `- ${i}`).join('\n') : '- No automated threat indicators detected. All checks passed.'}

RISK METRICS:
- Overall Score: ${riskScore.overallScore}/100
- Severity: ${riskScore.severity}
- Threat Categories: ${threatTypes.join(', ')}

Return strictly valid JSON with summary, reasons, recommendationTitle, and recommendationExplanation.`;

  const callResult = await executeGeminiWithRetryAndFallback(prompt);

  if (callResult.text) {
    try {
      const parsed = JSON.parse(callResult.text);
      const baseFallback = buildFallbackExplanation(allIndicators, riskScore, threatTypes, '');
      const cleanSummary =
        typeof parsed?.summary === 'string' && parsed.summary.trim().length > 0
          ? parsed.summary.trim()
          : '';
      const cleanReasons = Array.isArray(parsed?.reasons)
        ? parsed.reasons.filter((r: unknown): r is string => typeof r === 'string' && r.trim().length > 0)
        : [];

      if (cleanSummary) {
        const result: ExplanationResult = {
          summary: cleanSummary,
          reasons: cleanReasons.length > 0 ? cleanReasons : baseFallback.reasons,
          evidencePoints: allIndicators,
          confidenceLevel: 'HIGH',
          generatedByGemini: true,
          recommendation: {
            action: baseFallback.recommendation.action,
            title:
              typeof parsed?.recommendationTitle === 'string' && parsed.recommendationTitle.trim()
                ? parsed.recommendationTitle.trim()
                : baseFallback.recommendation.title,
            explanation:
              typeof parsed?.recommendationExplanation === 'string' && parsed.recommendationExplanation.trim()
                ? parsed.recommendationExplanation.trim()
                : baseFallback.recommendation.explanation,
            suggestedGmailLabel: baseFallback.recommendation.suggestedGmailLabel,
          },
        };
        explanationCache.set(cacheKey, result);
        return result;
      }

      console.warn('[Gemini API] Parsed JSON did not include a valid summary; using deterministic fallback.');
    } catch {
      console.warn('[Gemini API] Could not parse JSON response; using deterministic fallback.');
      healthState.lastStatus = 'unavailable';
      healthState.lastErrorCategory = 'invalid_response';
      healthState.lastErrorMessage = 'Model returned invalid JSON.';
    }
  }

  // Never cache transient fallback responses so future calls can recover automatically
  return buildFallbackExplanation(
    allIndicators,
    riskScore,
    threatTypes,
    'AI explanation temporarily unavailable — using rule-based security engine'
  );
}
