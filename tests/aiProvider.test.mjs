import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AIProviderError,
  DEFAULT_GEMINI_MODEL,
  DEEPSEEK_V4_FLASH_MODEL,
  generateDeepSeekContent,
  generateOpenRouterContent,
  generateOpenAIContent,
  generateExperientialContent,
  conservativeChatInputTokenReservation,
  isOpenAIFreeTier,
  getAIProviderForModel,
  getCachedAIReportForModel,
  isSupportedAIModel,
  normalizeDeepSeekApiBaseUrl
} from '../services/aiProvider.js';

test('Experiential quota reservation uses a UTF-8 upper bound, not chars per token', () => {
  const system = 'Return JSON only.';
  const tokenDense = '💥'.repeat(64);
  const reservation = conservativeChatInputTokenReservation(system, tokenDense);
  const bytes = Buffer.byteLength(system, 'utf8') + Buffer.byteLength(tokenDense, 'utf8');

  assert.equal(reservation, bytes + 32);
  assert.ok(reservation > Math.ceil((system.length + tokenDense.length) / 4));
});

test('Experiential adapter sends the OpenAI-compatible Luna request on gpt-6-luna by default', async () => {
  let request;
  const result = await generateExperientialContent({
    model: 'deepseek-v4-flash',
    contents: 'Analyze this crash evidence.',
    config: {
      systemInstruction: 'Return JSON only.',
      responseMimeType: 'application/json',
      maxOutputTokens: 512
    }
  }, {
    apiKey: 'test-key',
    baseUrl: 'https://example.test/v1',
    maxRetries: 0,
    fetchImpl: async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return new Response(JSON.stringify({
        model: 'gpt-6-luna',
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 7, total_tokens: 27 }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  });

  assert.equal(request.url, 'https://example.test/v1/chat/completions');
  assert.equal(request.options.headers.Authorization, 'Bearer test-key');
  assert.deepEqual(request.body.messages, [
    { role: 'system', content: 'Return JSON only.' },
    { role: 'user', content: 'Analyze this crash evidence.' }
  ]);
  assert.equal(request.body.model, 'gpt-6-luna');
  assert.equal('temperature' in request.body, false);
  assert.deepEqual(request.body.response_format, { type: 'json_object' });
  assert.equal(request.body.max_completion_tokens, 512);
  assert.equal(result.text, '{"ok":true}');
  assert.equal(result.usageMetadata.totalTokenCount, 27);
});

test('Experiential adapter classifies quota responses for OpenAI fallback', async () => {
  await assert.rejects(
    () => generateExperientialContent({ contents: 'x', config: {} }, {
      apiKey: 'test-key',
      maxRetries: 0,
      fetchImpl: async () => new Response(
        JSON.stringify({ error: { message: 'free tier quota exhausted' } }),
        { status: 429 }
      )
    }),
    error => error instanceof AIProviderError
      && error.code === 'AI_QUOTA_EXHAUSTED'
      && error.retryable === false
  );
});

test('Experiential adapter latches an explicitly daily quota response for the day', async () => {
  await assert.rejects(
    () => generateExperientialContent({ contents: 'x', config: {} }, {
      apiKey: 'test-key',
      maxRetries: 0,
      fetchImpl: async () => new Response(
        JSON.stringify({ error: { message: 'daily free tier limit reached' } }),
        { status: 429 }
      )
    }),
    error => error instanceof AIProviderError
      && error.code === 'AI_DAILY_QUOTA_EXHAUSTED'
      && error.retryable === false
  );
});

// Issue #138: only explicit quota signals latch the route; other 429s are a
// short rate limit. Errors say whether the provider can have run the request.
const experiential = (fetchImpl, options = {}) => generateExperientialContent({ contents: 'x', config: {} }, {
  apiKey: 'test-key',
  maxRetries: 0,
  sleepImpl: async () => {},
  fetchImpl,
  ...options
});

test('Experiential adapter treats a plain 429 as a transient rate limit, not quota', async () => {
  await assert.rejects(
    () => experiential(async () => new Response(
      JSON.stringify({ error: { message: 'Rate limit reached, slow down', type: 'rate_limit_error' } }),
      { status: 429, headers: { 'Retry-After': '7' } }
    )),
    error => error instanceof AIProviderError
      && error.code === 'AI_RATE_LIMITED'
      && error.retryable === true
      && error.notProcessed === true
      && error.retryAfterMs === 7000
  );

  const sleeps = [];
  let calls = 0;
  const result = await experiential(async () => (++calls === 1
    ? new Response(JSON.stringify({ error: { message: 'Too many requests' } }), { status: 429, headers: { 'Retry-After': '1' } })
    : new Response(JSON.stringify({ model: 'gpt-6-luna', choices: [{ message: { content: '{"ok":true}' } }], usage: {} }), { status: 200 })),
  { maxRetries: 1, sleepImpl: async ms => { sleeps.push(ms); } });
  assert.equal(result.text, '{"ok":true}');
  assert.deepEqual(sleeps, [1000], 'the retry honors Retry-After');
});

test('Experiential adapter still latches explicit quota codes on a 429', async () => {
  await assert.rejects(
    () => experiential(async () => new Response(
      JSON.stringify({ error: { message: 'You exceeded your current quota', code: 'insufficient_quota' } }),
      { status: 429 }
    )),
    error => error.code === 'AI_QUOTA_EXHAUSTED' && error.notProcessed === true
  );
});

test('Experiential failures say whether the provider can have run the request', async () => {
  const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) });
  const reset = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) });
  const timeout = Object.assign(new Error('aborted'), { name: 'TimeoutError' });
  const cases = [
    [async () => { throw refused; }, true],
    [async () => { throw reset; }, false],
    [async () => { throw timeout; }, false],
    [async () => new Response('bad request', { status: 400 }), true],
    [async () => new Response('upstream', { status: 500 }), false],
    [async () => new Response(JSON.stringify({ error: { message: 'model overloaded' } }), { status: 200 }), false]
  ];
  for (const [fetchImpl, notProcessed] of cases) {
    await assert.rejects(() => experiential(fetchImpl), error => error.notProcessed === notProcessed);
  }
});

test('an empty Experiential response carries the usage it consumed', async () => {
  await assert.rejects(
    () => experiential(async () => new Response(JSON.stringify({
      choices: [{ message: { content: '' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 1200, completion_tokens: 256 }
    }), { status: 200 })),
    error => error.code === 'INVALID_AI_RESPONSE'
      && error.notProcessed === false
      && error.usageMetadata.promptTokenCount === 1200
      && error.usageMetadata.candidatesTokenCount === 256
  );
});

test('AI provider selection accepts server-supported model IDs only', () => {
  assert.equal(getAIProviderForModel(DEFAULT_GEMINI_MODEL), 'gemini');
  assert.equal(getAIProviderForModel('gemini-3.5-flash'), 'gemini');
  assert.equal(getAIProviderForModel(DEEPSEEK_V4_FLASH_MODEL), 'deepseek');
  assert.equal(getAIProviderForModel('deepseek-v4-pro'), null);
  assert.equal(getAIProviderForModel('../../deepseek-v4-flash'), null);
  assert.equal(isSupportedAIModel('not-a-model'), false);
});

test('model-aware cache lookup never crosses AI providers', () => {
  const geminiReport = { text: '{"summary":"Gemini"}' };
  const deepSeekReport = { text: '{"summary":"DeepSeek"}' };
  const cached = {
    aiModel: DEEPSEEK_V4_FLASH_MODEL,
    aiReport: deepSeekReport,
    aiReports: {
      [DEFAULT_GEMINI_MODEL]: geminiReport,
      [DEEPSEEK_V4_FLASH_MODEL]: deepSeekReport
    }
  };

  assert.equal(getCachedAIReportForModel(cached, DEFAULT_GEMINI_MODEL), geminiReport);
  assert.equal(getCachedAIReportForModel(cached, DEEPSEEK_V4_FLASH_MODEL), deepSeekReport);
  assert.equal(getCachedAIReportForModel(cached, 'gemini-3.5-flash'), null);
  assert.equal(getCachedAIReportForModel({ aiReport: geminiReport }, DEFAULT_GEMINI_MODEL), geminiReport);
  assert.equal(getCachedAIReportForModel({ aiReport: geminiReport }, DEEPSEEK_V4_FLASH_MODEL), null);
});

test('DeepSeek base URL normalization accepts a base or full endpoint', () => {
  assert.equal(normalizeDeepSeekApiBaseUrl('api.deepseek.com/'), 'https://api.deepseek.com');
  assert.equal(normalizeDeepSeekApiBaseUrl('http://localhost:3000/'), 'http://localhost:3000');
  assert.equal(
    normalizeDeepSeekApiBaseUrl('https://api.deepseek.com/chat/completions/'),
    'https://api.deepseek.com/chat/completions'
  );
  assert.throws(
    () => normalizeDeepSeekApiBaseUrl('http://api.deepseek.com'),
    error => error instanceof AIProviderError && error.code === 'DEEPSEEK_INVALID_BASE_URL'
  );
});

test('DeepSeek adapter sends server-owned JSON thinking request and normalizes its response', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({
      model: DEEPSEEK_V4_FLASH_MODEL,
      choices: [{
        finish_reason: 'stop',
        message: { content: '{"summary":"ok","probableCause":"driver","culprit":"x.sys","recommendations":["update"]}' }
      }],
      usage: {
        prompt_tokens: 125,
        completion_tokens: 40,
        total_tokens: 165,
        prompt_cache_hit_tokens: 100,
        completion_tokens_details: { reasoning_tokens: 12 }
      }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const result = await generateDeepSeekContent({
    model: DEEPSEEK_V4_FLASH_MODEL,
    contents: 'Analyze this dump and return JSON.',
    config: {
      systemInstruction: 'Return structured JSON only.',
      responseMimeType: 'application/json',
      temperature: 0.5,
      maxOutputTokens: 4096
    }
  }, {
    apiKey: 'test-key',
    fetchImpl,
    maxRetries: 0,
    reasoningEffort: 'high'
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-key');
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.model, DEEPSEEK_V4_FLASH_MODEL);
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'Return structured JSON only.' },
    { role: 'user', content: 'Analyze this dump and return JSON.' }
  ]);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.deepEqual(body.thinking, { type: 'enabled' });
  assert.equal(body.reasoning_effort, 'high');
  assert.equal(body.max_tokens, 4096);
  assert.equal('temperature' in body, false);

  assert.match(result.text, /"summary":"ok"/);
  assert.equal(result.modelVersion, DEEPSEEK_V4_FLASH_MODEL);
  assert.equal(result.candidates[0].finishReason, 'STOP');
  assert.deepEqual(result.usageMetadata, {
    promptTokenCount: 125,
    candidatesTokenCount: 40,
    totalTokenCount: 165,
    cachedContentTokenCount: 100,
    thoughtsTokenCount: 12
  });
});

test('DeepSeek adapter retries transient responses and does not retry authentication failures', async () => {
  let transientCalls = 0;
  const recovered = await generateDeepSeekContent({
    model: DEEPSEEK_V4_FLASH_MODEL,
    contents: 'Return JSON.',
    config: { responseMimeType: 'application/json' }
  }, {
    apiKey: 'test-key',
    sleepImpl: async () => {},
    fetchImpl: async () => {
      transientCalls++;
      if (transientCalls === 1) {
        return new Response(JSON.stringify({ error: { message: 'busy' } }), { status: 503 });
      }
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }],
        usage: {}
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  });
  assert.equal(transientCalls, 2);
  assert.equal(recovered.text, '{"ok":true}');

  let authCalls = 0;
  await assert.rejects(
    generateDeepSeekContent({
      model: DEEPSEEK_V4_FLASH_MODEL,
      contents: 'Return JSON.',
      config: {}
    }, {
      apiKey: 'bad-key',
      fetchImpl: async () => {
        authCalls++;
        return new Response(JSON.stringify({ error: { message: 'invalid key' } }), { status: 401 });
      },
      sleepImpl: async () => {}
    }),
    error => error instanceof AIProviderError && error.code === 'AI_AUTH_FAILED'
  );
  assert.equal(authCalls, 1);
});

test('DeepSeek adapter supports non-thinking mode and rejects empty responses', async () => {
  let requestBody;
  await assert.rejects(
    generateDeepSeekContent({
      model: DEEPSEEK_V4_FLASH_MODEL,
      contents: 'Return JSON.',
      config: { temperature: 0.25 }
    }, {
      apiKey: 'test-key',
      thinkingEnabled: false,
      maxRetries: 0,
      fetchImpl: async (_url, options) => {
        requestBody = JSON.parse(options.body);
        return new Response(JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: '' } }],
          usage: {}
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }),
    error => error instanceof AIProviderError && error.code === 'INVALID_AI_RESPONSE'
  );

  assert.deepEqual(requestBody.thinking, { type: 'disabled' });
  assert.equal(requestBody.temperature, 0.25);
  assert.equal('reasoning_effort' in requestBody, false);
});

test('DeepSeek adapter retries a rare empty JSON-mode response once', async () => {
  let calls = 0;
  const result = await generateDeepSeekContent({
    model: DEEPSEEK_V4_FLASH_MODEL,
    contents: 'Return JSON.',
    config: { responseMimeType: 'application/json' }
  }, {
    apiKey: 'test-key',
    fetchImpl: async () => {
      calls++;
      return new Response(JSON.stringify({
        choices: [{
          finish_reason: 'stop',
          message: { content: calls === 1 ? '' : '{"ok":true}' }
        }],
        usage: {}
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
  });

  assert.equal(calls, 2);
  assert.equal(result.text, '{"ok":true}');
});


// Thin fetch stub: each entry describes one HTTP response; returns a client
// whose calls are recorded for assertions.
function createOpenRouterClientForTest(responses) {
  let call = 0;
  return (request, options = {}) => generateOpenRouterContent(request, {
    apiKey: 'test-key',
    maxRetries: 0,
    sleepImpl: () => Promise.resolve(),
    fetchImpl: async (_url, init) => {
      const spec = responses[Math.min(call, responses.length - 1)];
      call += 1;
      if (!spec.status || spec.status === 200) {
        return new Response(spec.body, { status: 200, headers: init.headers });
      }
      return new Response(spec.body, { status: spec.status });
    },
    ...options,
  });
}

test('OpenRouter adapter normalizes chat-completions responses and maps errors', async () => {
  const client = createOpenRouterClientForTest([
    {
      status: 200,
      body: JSON.stringify({
        model: 'deepseek/deepseek-chat-v3.1:free',
        choices: [{ message: { content: '{"summary":"ok"}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
    },
  ]);
  const result = await client({ contents: 'analyze this' });

  assert.equal(result.text, '{"summary":"ok"}');
  assert.equal(result.usageMetadata.totalTokenCount, 15);

  await assert.rejects(
    () => createOpenRouterClientForTest([{ status: 402, body: JSON.stringify({ error: { message: 'Insufficient Balance' } }) }])({ contents: 'x' }),
    error => error.code === 'AI_UPSTREAM_ERROR' && error.retryable === false,
  );
});

// OpenAI free-tier adapter: body shape, tier passthrough, quota classification.
function createOpenAIClientForTest(responses) {
  const captured = [];
  return {
    calls: captured,
    client: (request, options = {}) => generateOpenAIContent(request, {
      apiKey: 'test-key',
      maxRetries: 0,
      sleepImpl: () => Promise.resolve(),
      fetchImpl: async (_url, init) => {
        captured.push(JSON.parse(init.body));
        const spec = responses[Math.min(captured.length - 1, responses.length - 1)];
        if (!spec.status || spec.status === 200) {
          return new Response(spec.body, { status: 200 });
        }
        return new Response(spec.body, { status: spec.status });
      },
      ...options,
    }),
  };
}

test('OpenAI adapter sends reasoning-model-safe JSON bodies and passes service_tier', async () => {
  const { calls, client } = createOpenAIClientForTest([
    {
      status: 200,
      body: JSON.stringify({
        model: 'gpt-5.6-luna',
        service_tier: 'data sharing incentive',
        choices: [{ message: { content: '{"summary":"ok"}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      }),
    },
  ]);
  const result = await client({
    contents: 'analyze',
    config: { responseMimeType: 'application/json', maxOutputTokens: 512 },
  });

  assert.equal(result.text, '{"summary":"ok"}');
  assert.equal(result.serviceTier, 'data sharing incentive');
  assert.equal(isOpenAIFreeTier(result.serviceTier), true);
  assert.equal(calls[0].max_completion_tokens, 512);
  assert.equal(calls[0].temperature, undefined);
  assert.equal(calls[0].max_tokens, undefined);
  assert.equal(calls[0].response_format.type, 'json_object');
});

test('OpenAI adapter classifies insufficient_quota as exhausted, not retryable', async () => {
  const { client } = createOpenAIClientForTest([
    {
      status: 429,
      body: JSON.stringify({ error: { type: 'insufficient_quota', message: 'You exceeded your current quota' } }),
    },
  ]);
  await assert.rejects(
    () => client({ contents: 'x' }),
    error => error.code === 'AI_QUOTA_EXHAUSTED' && error.retryable === false,
  );
});

// A transport error on the first attempt followed by a 200 must resolve: the
// adapters clear lastNetworkError on every successful fetch, so a recovered
// retry is never reported as a failure (and the paid completion discarded).
test('adapters resolve when a network error recovers on retry', async () => {
  const okBody = JSON.stringify({
    choices: [{ message: { content: '{"summary":"ok"}' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
  });
  const cases = [
    ['DeepSeek', (fetchImpl) => generateDeepSeekContent(
      { model: DEEPSEEK_V4_FLASH_MODEL, contents: 'Return JSON.', config: {} },
      { apiKey: 'test-key', fetchImpl, sleepImpl: async () => {} }
    )],
    ['OpenRouter', (fetchImpl) => generateOpenRouterContent(
      { contents: 'Return JSON.', config: {} },
      { apiKey: 'test-key', fetchImpl, sleepImpl: async () => {} }
    )],
    ['OpenAI', (fetchImpl) => generateOpenAIContent(
      { contents: 'Return JSON.', config: {} },
      { apiKey: 'test-key', fetchImpl, sleepImpl: async () => {} }
    )]
  ];

  for (const [label, run] of cases) {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error('ECONNRESET');
      }
      return new Response(okBody, { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const result = await run(fetchImpl);
    assert.equal(calls, 2, `${label} should retry after a transport error`);
    assert.equal(result.text, '{"summary":"ok"}', `${label} should return the retried response`);
  }
});

test('isOpenAIFreeTier recognizes the live complimentary tier string', () => {
  assert.equal(isOpenAIFreeTier('incentivized-tier'), true);
  assert.equal(isOpenAIFreeTier('data sharing incentive tier - input tokens'), true);
  assert.equal(isOpenAIFreeTier('default'), false);
  assert.equal(isOpenAIFreeTier('flex'), false);
  assert.equal(isOpenAIFreeTier(undefined), false);
});

// Reasoning effort is selectable below 'high' so an operator can trade depth for
// latency when the reasoning trace is overrunning the request timeout. Unknown
// values must never reach the provider as an invalid argument.
async function deepSeekEffortRequest(reasoningEffort) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({
      model: DEEPSEEK_V4_FLASH_MODEL,
      choices: [{ finish_reason: 'stop', message: { content: '{"summary":"ok"}' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  await generateDeepSeekContent({
    model: DEEPSEEK_V4_FLASH_MODEL,
    contents: 'Analyze this dump and return JSON.',
    config: { responseMimeType: 'application/json', maxOutputTokens: 16384 }
  }, { apiKey: 'test-key', fetchImpl, maxRetries: 0, reasoningEffort });

  return JSON.parse(calls[0].options.body);
}

test('DeepSeek reasoning effort accepts levels below high', async () => {
  for (const effort of ['minimal', 'low', 'medium', 'high', 'max']) {
    const body = await deepSeekEffortRequest(effort);
    assert.equal(body.reasoning_effort, effort, `${effort} should pass through`);
  }
});

test('DeepSeek reasoning effort falls back to high for unrecognised values', async () => {
  for (const effort of ['turbo', '', null, undefined, 'HIGH']) {
    const body = await deepSeekEffortRequest(effort);
    assert.equal(body.reasoning_effort, 'high', `${String(effort)} should collapse to high`);
  }
});

test('DeepSeek max_tokens carries the configured output budget', async () => {
  const body = await deepSeekEffortRequest('high');
  // The budget must cover reasoning + answer; too small truncates the JSON
  // mid-object and surfaces as finish_reason "LENGTH".
  assert.equal(body.max_tokens, 16384);
});


// Issue #260: usage from every attempt a provider ran reaches the caller.
test('DeepSeek empty-response retry adds the first attempt\'s usage to the result', async () => {
  let calls = 0;
  const result = await generateDeepSeekContent({
    model: DEEPSEEK_V4_FLASH_MODEL,
    contents: 'Return JSON.',
    config: { responseMimeType: 'application/json' }
  }, {
    apiKey: 'test-key',
    sleepImpl: async () => {},
    fetchImpl: async () => {
      calls++;
      const first = calls === 1;
      return new Response(JSON.stringify({
        choices: [{ finish_reason: first ? 'length' : 'stop', message: { content: first ? '' : '{"ok":true}' } }],
        usage: first
          ? { prompt_tokens: 9000, completion_tokens: 16000, total_tokens: 25000, completion_tokens_details: { reasoning_tokens: 16000 } }
          : { prompt_tokens: 9000, completion_tokens: 500, total_tokens: 9500, completion_tokens_details: { reasoning_tokens: 300 } }
      }), { status: 200 });
    }
  });

  assert.equal(calls, 2);
  assert.equal(result.usageMetadata.promptTokenCount, 18000);
  assert.equal(result.usageMetadata.candidatesTokenCount, 16500);
  assert.equal(result.usageMetadata.totalTokenCount, 34500);
  assert.equal(result.usageMetadata.thoughtsTokenCount, 16300);
});

test('DeepSeek empty responses on every attempt carry the summed usage on the error', async () => {
  await assert.rejects(
    () => generateDeepSeekContent({ model: DEEPSEEK_V4_FLASH_MODEL, contents: 'x', config: {} }, {
      apiKey: 'test-key',
      sleepImpl: async () => {},
      fetchImpl: async () => new Response(JSON.stringify({
        choices: [{ finish_reason: 'length', message: { content: '' } }],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }
      }), { status: 200 })
    }),
    error => error.code === 'INVALID_AI_RESPONSE'
      && error.usageMetadata?.promptTokenCount === 200
      && error.usageMetadata?.candidatesTokenCount === 100
  );
});

test('Experiential 5xx retry counts the failed attempt alongside the final usage', async () => {
  let calls = 0;
  const ok = () => new Response(JSON.stringify({
    choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }
  }), { status: 200 });

  // A 5xx with no usage block: the attempt is reported as unmetered.
  const unmetered = await experiential(async () => (++calls === 1 ? new Response('upstream', { status: 502 }) : ok()), { maxRetries: 1 });
  assert.equal(calls, 2);
  assert.equal(unmetered.usageMetadata.promptTokenCount, 100);
  assert.equal(unmetered.unmeteredAttempts, 1);

  // A 5xx that does report usage is added to the result.
  calls = 0;
  const metered = await experiential(async () => (++calls === 1
    ? new Response(JSON.stringify({ error: { message: 'boom' }, usage: { prompt_tokens: 80, completion_tokens: 10, total_tokens: 90 } }), { status: 500 })
    : ok()), { maxRetries: 1 });
  assert.equal(metered.usageMetadata.promptTokenCount, 180);
  assert.equal(metered.usageMetadata.candidatesTokenCount, 60);
  assert.equal(metered.usageMetadata.totalTokenCount, 240);
  assert.equal(metered.unmeteredAttempts ?? 0, 0);
});

const deepSeek = (fetchImpl, options = {}) => generateDeepSeekContent(
  { model: DEEPSEEK_V4_FLASH_MODEL, contents: 'x', config: {} },
  { apiKey: 'test-key', sleepImpl: async () => {}, fetchImpl, ...options }
);
const okReply = () => new Response(JSON.stringify({
  choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }], usage: {}
}), { status: 200 });

test('DeepSeek 502 and 504 are transient: retried, and retryable when they persist (issue #206)', async () => {
  for (const status of [502, 504]) {
    let calls = 0;
    const result = await deepSeek(async () => (++calls === 1 ? new Response('bad gateway', { status }) : okReply()));
    assert.equal(result.text, '{"ok":true}');
    assert.equal(calls, 2);

    calls = 0;
    await assert.rejects(
      deepSeek(async () => { calls += 1; return new Response('bad gateway', { status }); }),
      error => error.code === 'AI_UPSTREAM_ERROR' && error.status === status && error.retryable === true
    );
    assert.equal(calls, 3);
  }
});

// Issue #207: Retry-After was capped at 2 s and its HTTP-date form ignored, so a
// provider asking for 30 s was called again 28 s too early.
const adapters = {
  DeepSeek: deepSeek,
  OpenRouter: (fetchImpl, options) => generateOpenRouterContent({ contents: 'x', config: {} }, { apiKey: 'k', sleepImpl: async () => {}, fetchImpl, ...options }),
  OpenAI: (fetchImpl, options) => generateOpenAIContent({ contents: 'x', config: {} }, { apiKey: 'k', sleepImpl: async () => {}, fetchImpl, ...options }),
  Experiential: (fetchImpl, options) => experiential(fetchImpl, { maxRetries: 1, ...options })
};
const busy = (retryAfter, status = 503) => new Response(JSON.stringify({ error: { message: 'busy' } }), { status, headers: { 'Retry-After': retryAfter } });

test('an adapter asked to wait longer than it may stops with a retryable error (issue #207)', async () => {
  for (const [name, call] of Object.entries(adapters)) {
    for (const status of [429, 503]) {
      for (const retryAfter of ['30', new Date(Date.now() + 60_000).toUTCString()]) {
        const sleeps = [];
        let calls = 0;
        await assert.rejects(
          call(async () => { calls += 1; return busy(retryAfter, status); }, { sleepImpl: async ms => { sleeps.push(ms); } }),
          error => error instanceof AIProviderError && error.retryable === true && error.status === status,
          `${name} ${status} ${retryAfter}`
        );
        assert.equal(calls, 1, `${name} ${status}: not retried early`);
        assert.deepEqual(sleeps, []);
      }
    }
  }
});

test('a Retry-After the leg can afford is waited out in full, seconds or HTTP-date (issue #207)', async () => {
  const waited = async (retryAfter, options) => {
    const sleeps = [];
    let calls = 0;
    await deepSeek(async () => (++calls === 1 ? busy(retryAfter) : okReply()), { sleepImpl: async ms => { sleeps.push(ms); }, ...options });
    return sleeps;
  };
  assert.deepEqual(await waited('7'), [7000]);
  assert.deepEqual(await waited('7', { remainingMs: () => 60_000 }), [7000]);
  const [ms] = await waited(new Date(Date.now() + 6_000).toUTCString());
  assert.ok(ms > 3_000 && ms <= 6_000, `HTTP-date wait ${ms}`);

  // Not when it would leave no time for the retry.
  let calls = 0;
  await assert.rejects(
    deepSeek(async () => { calls += 1; return busy('7'); }, { remainingMs: () => 8_000 }),
    error => error.retryable === true && error.status === 503
  );
  assert.equal(calls, 1);
});

test('a retry wait ends when the leg is aborted (issue #207)', async () => {
  const controller = new AbortController();
  let calls = 0;
  const started = Date.now();
  const pending = deepSeek(async (_url, { signal }) => {
    signal.throwIfAborted();
    calls += 1;
    return busy('2');
  }, { signal: controller.signal, sleepImpl: undefined });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, error => error.code === 'AI_TIMEOUT' && error.retryable === true);
  assert.equal(calls, 1);
  assert.ok(Date.now() - started < 1_500, 'the 2 s wait was cut short');
});

test('Experiential retryable 429 passes the real AbortSignal to sleepImpl instead of shadowed errorText (#445)', async () => {
  const controller = new AbortController();
  let calls = 0;
  const result = await experiential(async (_url, { signal }) => {
    assert.ok(signal instanceof AbortSignal);
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ error: { message: 'rate limit burst' } }), {
        status: 429,
        headers: { 'Retry-After': '0' }
      });
    }
    return okReply();
  }, { signal: controller.signal, maxRetries: 1, sleepImpl: undefined });
  assert.equal(calls, 2);
  assert.equal(result.text, '{"ok":true}');
});
