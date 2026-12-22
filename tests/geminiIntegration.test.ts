import dotenv from 'dotenv';
dotenv.config();

import {
  isGeminiConfigured,
  classifyGeminiError,
  executeGeminiWithRetryAndFallback,
  generateGeminiExplanation,
  GEMINI_PRIMARY_MODEL,
  GEMINI_FALLBACK_MODEL,
  getGeminiHealth,
} from '../server/genai/geminiExplanation.js';
import { runSecurityOrchestrator } from '../server/agents/orchestrator.js';
import { DEMO_EMAILS } from '../server/data/demoEmails.js';

let totalTests = 0;
let passedTests = 0;

function assert(condition: boolean, testName: string, details?: any) {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`[PASS] ${testName}`);
  } else {
    console.error(`[FAIL] ${testName}`, details || '');
    throw new Error(`Assertion failed: ${testName}`);
  }
}

async function runGeminiTestSuite() {
  console.log('--- STARTING GEMINI API RETRY, FALLBACK & INTEGRATION TEST SUITE ---');

  // Test 1: Key detection & placeholder rejection
  {
    const saved = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    assert(isGeminiConfigured() === false, 'Empty GEMINI_API_KEY detected as unconfigured');
    process.env.GEMINI_API_KEY = 'MY_GEMINI_API_KEY';
    assert(isGeminiConfigured() === false, 'Placeholder MY_GEMINI_API_KEY rejected');
    process.env.GEMINI_API_KEY = 'YOUR_API_KEY_HERE';
    assert(isGeminiConfigured() === false, 'Placeholder YOUR_API_KEY_HERE rejected');
    if (saved !== undefined) process.env.GEMINI_API_KEY = saved;
    else delete process.env.GEMINI_API_KEY;
  }

  // Test 2: Error classification & secret redaction
  {
    const netErr = classifyGeminiError(new TypeError('fetch failed'));
    assert(netErr.category === 'network' && netErr.retryable === true, 'fetch failed classified as retryable network error');

    const dnsErr = classifyGeminiError(Object.assign(new Error('getaddrinfo ENOTFOUND generativelanguage.googleapis.com'), { cause: { code: 'ENOTFOUND' } }));
    assert(dnsErr.category === 'dns' && dnsErr.retryable === true && dnsErr.tryNextModel === false, 'ENOTFOUND classified as retryable DNS error without redundant model switch');

    const authErr = classifyGeminiError(Object.assign(new Error('API_KEY_INVALID AIzaSyTestFakeKey1234567890'), { status: 400 }));
    assert(authErr.category === 'auth' && authErr.retryable === false && authErr.tryNextModel === false, '400 API_KEY_INVALID classified as non-retryable auth error');
    assert(!authErr.message.includes('AIzaSyTestFakeKey1234567890'), 'API key pattern redacted from error messages');

    const rateErr = classifyGeminiError(Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 }));
    assert(rateErr.category === 'rate_limit' && rateErr.retryable === true, '429 RESOURCE_EXHAUSTED classified as retryable rate_limit');

    const dailyErr = classifyGeminiError(Object.assign(new Error('429 Rate limit exceeded (limit: 20 requests per day on Free Tier). Please retry in 22h'), { status: 429 }));
    assert(dailyErr.category === 'rate_limit' && dailyErr.retryable === false && dailyErr.tryNextModel === true, 'Daily quota 429 skips retries and fails over to next model');

    const serverErr = classifyGeminiError(Object.assign(new Error('Service Unavailable'), { status: 503 }));
    assert(serverErr.category === 'server_error' && serverErr.retryable === true, '503 classified as retryable server_error');

    const notFoundErr = classifyGeminiError(Object.assign(new Error('Model not found'), { status: 404 }));
    assert(notFoundErr.category === 'model_not_found' && notFoundErr.retryable === false && notFoundErr.tryNextModel === true, '404 triggers immediate fallback to next model');
  }

  // Test 3: Retry with exponential backoff succeeds on transient fetch failed
  {
    let calls = 0;
    const result = await executeGeminiWithRetryAndFallback('test prompt', {
      models: [GEMINI_PRIMARY_MODEL, GEMINI_FALLBACK_MODEL],
      maxRetriesPerModel: 2,
      baseBackoffMs: 10,
      invokeModel: async () => {
        calls++;
        if (calls < 3) throw new TypeError('fetch failed');
        return '{"summary":"ok","reasons":["r1"],"recommendationTitle":"Safe","recommendationExplanation":"Clean"}';
      },
    });
    assert(result.text !== null && result.modelUsed === GEMINI_PRIMARY_MODEL && result.attempts === 3, 'Retries transient fetch failed and succeeds on 3rd attempt');
  }

  // Test 4: Auth failure stops immediately without retrying or trying fallback model
  {
    let calls = 0;
    const result = await executeGeminiWithRetryAndFallback('test prompt', {
      models: [GEMINI_PRIMARY_MODEL, GEMINI_FALLBACK_MODEL],
      maxRetriesPerModel: 2,
      baseBackoffMs: 10,
      invokeModel: async () => {
        calls++;
        throw Object.assign(new Error('PERMISSION_DENIED'), { status: 403 });
      },
    });
    assert(result.text === null && result.errorCategory === 'auth' && calls === 1, 'Auth error fails fast without retry loop or fallback model');
  }

  // Test 5: Timeout bounds hanging requests and falls back to second model
  {
    const seenModels: string[] = [];
    const result = await executeGeminiWithRetryAndFallback('test prompt', {
      models: [GEMINI_PRIMARY_MODEL, GEMINI_FALLBACK_MODEL],
      timeoutMs: 60,
      maxRetriesPerModel: 0,
      baseBackoffMs: 5,
      invokeModel: async (model) => {
        seenModels.push(model);
        if (model === GEMINI_PRIMARY_MODEL) {
          await new Promise(resolve => setTimeout(resolve, 250));
          return 'too late';
        }
        return '{"summary":"fallback model ok"}';
      },
    });
    assert(result.text === '{"summary":"fallback model ok"}' && result.modelUsed === GEMINI_FALLBACK_MODEL, 'Timeout aborts slow primary model and succeeds with fallback model');
    assert(seenModels.length === 2, 'Attempted both primary and fallback models exactly once');
  }

  // Test 6: Exhausted retries return null without crashing and orchestrator falls back safely
  {
    const saved = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    const analysis = await runSecurityOrchestrator(DEMO_EMAILS[0]);
    assert(analysis.aiExplanation.generatedByGemini === false, 'Unconfigured fallback marks generatedByGemini=false');
    assert(analysis.aiExplanation.summary.toLowerCase().includes('unavailable'), 'Fallback clearly discloses AI explanation is unavailable');
    assert(analysis.riskScore.overallScore >= 0 && analysis.riskScore.overallScore <= 100, 'Multi-agent pipeline and risk engine succeed when Gemini is unconfigured');
    if (saved !== undefined) process.env.GEMINI_API_KEY = saved;
    else delete process.env.GEMINI_API_KEY;
  }

  // Test 7: Live Gemini API request (if GEMINI_API_KEY is present in environment)
  if (isGeminiConfigured()) {
    const sample = DEMO_EMAILS[0];
    const analysis = await runSecurityOrchestrator(sample);
    assert(analysis.aiExplanation.generatedByGemini === true, `Live Gemini call succeeded via ${getGeminiHealth().lastModelUsed || GEMINI_PRIMARY_MODEL}`);
    assert(analysis.aiExplanation.summary.length > 10, 'Live Gemini returned non-empty security summary');
    assert(Array.isArray(analysis.aiExplanation.reasons) && analysis.aiExplanation.reasons.length > 0, 'Live Gemini returned structured reasons array');
    const health = getGeminiHealth();
    assert(health.lastStatus === 'ok' || health.lastStatus === 'degraded', `Gemini health status updated (${health.lastStatus})`);
  } else {
    console.log('[INFO] GEMINI_API_KEY not configured in shell environment; skipped live Gemini call check.');
  }

  console.log(`\n--- ALL ${passedTests}/${totalTests} GEMINI API TESTS PASSED SUCCESSFULLY ---`);
}

runGeminiTestSuite().catch(err => {
  console.error('Gemini API test suite failed:', err);
  process.exit(1);
});
