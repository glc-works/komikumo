/**
 * Library Update Diagnostics & Per-Source Circuit Breaker.
 * Classifies transient source errors (429 Rate Limit, Cloudflare, Timeout, Network)
 * and temporarily skips failing sources after consecutive errors so batch updates stay fast.
 */

export function classifyUpdateError(err) {
  const msg = String(err?.message || err || "").trim();
  const lower = msg.toLowerCase();
  const status = Number(err?.status || err?.statusCode || 0);

  if (status === 429 || /\b429\b|too many requests|rate.?limit/i.test(lower)) {
    return { kind: "rate_limit", label: "Rate Limited (429)", retryable: true, detail: msg };
  }
  if (
    status === 403 ||
    status === 503 ||
    /cloudflare|cf-ray|just a moment|captcha|turnstile|ddos/i.test(lower)
  ) {
    return { kind: "cloudflare", label: "Cloudflare / Anti-Bot", retryable: true, detail: msg };
  }
  if (
    err?.name === "AbortError" ||
    /timeout|timed out|etimedout|deadline/i.test(lower)
  ) {
    return { kind: "timeout", label: "Timeout", retryable: true, detail: msg };
  }
  if (/failed to fetch|network|cors|dns|econnrefused|enotfound|offline/i.test(lower)) {
    return { kind: "network", label: "Network / CORS", retryable: true, detail: msg };
  }
  if (/json|selector|parse|syntax|unexpected token/i.test(lower)) {
    return { kind: "parse", label: "Source Parser Error", retryable: false, detail: msg };
  }
  return { kind: "unknown", label: "Error", retryable: true, detail: msg || "Unknown error" };
}

export function createUpdateCircuitBreaker({
  failureThreshold = 3,
  cooldownMs = 10 * 60 * 1000,
} = {}) {
  const sources = new Map();

  function getEntry(sourceKey) {
    const key = String(sourceKey || "unknown").trim() || "unknown";
    if (!sources.has(key)) {
      sources.set(key, {
        sourceKey: key,
        consecutiveFailures: 0,
        openUntilMs: 0,
        lastError: null,
        lastFailureAtMs: 0,
      });
    }
    return sources.get(key);
  }

  function canAttempt(sourceKey, nowMs = Date.now()) {
    const entry = sources.get(String(sourceKey || "unknown").trim() || "unknown");
    if (!entry) return true;
    return nowMs >= entry.openUntilMs;
  }

  function recordSuccess(sourceKey) {
    const key = String(sourceKey || "unknown").trim() || "unknown";
    sources.delete(key);
  }

  function recordFailure(sourceKey, err, nowMs = Date.now()) {
    const entry = getEntry(sourceKey);
    const classified = classifyUpdateError(err);
    entry.consecutiveFailures += 1;
    entry.lastError = classified;
    entry.lastFailureAtMs = nowMs;
    if (entry.consecutiveFailures >= failureThreshold) {
      entry.openUntilMs = nowMs + cooldownMs;
    }
    return {
      ...classified,
      tripped: nowMs < entry.openUntilMs,
      consecutiveFailures: entry.consecutiveFailures,
      openUntilMs: entry.openUntilMs,
    };
  }

  function getOpenCircuits(nowMs = Date.now()) {
    const out = [];
    for (const entry of sources.values()) {
      if (nowMs < entry.openUntilMs) {
        out.push({
          sourceKey: entry.sourceKey,
          consecutiveFailures: entry.consecutiveFailures,
          remainingSec: Math.ceil((entry.openUntilMs - nowMs) / 1000),
          lastError: entry.lastError,
        });
      }
    }
    return out;
  }

  function reset(sourceKey = null) {
    if (sourceKey) {
      sources.delete(String(sourceKey).trim());
    } else {
      sources.clear();
    }
  }

  return {
    canAttempt,
    recordSuccess,
    recordFailure,
    getOpenCircuits,
    reset,
  };
}
