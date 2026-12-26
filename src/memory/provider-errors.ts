export type ProviderErrorKind = "quota" | "transient" | "other";

const QUOTA_CODE_RE =
  /usage_limit|usage_not_included|rate_limit|insufficient_quota|quota_exceeded|resource_exhausted|GoUsageLimitError|FreeUsageLimitError/i;

const QUOTA_TEXT_RE = new RegExp(
  [
    // Explicit usage / rate / quota / billing / credit limit phrases
    String.raw`\b(?:usage|rate|quota|spend(?:ing)?|billing|credit)\s*[-_]?\s*limit(?:s|\s+has\s+been\s+reached|\s+reached|\s+exceeded)?\b`,
    // Structured error codes or provider-specific class names surfaced in message strings
    String.raw`\b(?:usage_limit_reached|usage_not_included|rate_limit_exceeded|insufficient_quota|quota_exceeded|resource_exhausted|GoUsageLimitError|FreeUsageLimitError)\b`,
    // Standard phrasing across OpenAI / Codex / Anthropic / Google / Bedrock / OpenRouter
    String.raw`\b(?:too\s+many\s+requests|quota\s+exceeded|exceeded\s+your\s+(?:current\s+)?quota|out\s+of\s+budget|available\s+balance|credit\s+balance\s+is\s+too\s+low|billing\s+hard\s+limit)\b`,
    // HTTP 429 status in formatted provider errors (requires HTTP/status context or leading/parenthesized status, not bare numbers like "at byte 429")
    String.raw`(?:^|[\s(:])(?:http(?:\/[\d.]+)?(?:\s+status)?\s*|status(?:\s+code)?\s*[:=]?\s*)429\b`,
    String.raw`(?:^|:\s+)429(?=\s*:|\s+-\s|\s+(?:too\s+many|rate|quota|usage|error)\b)`,
    String.raw`\(\s*429\s*\)(?=\s*[:\-]|$|\s+(?:too\s+many|rate|quota|usage|error|slow\s+down)\b)`,
  ].join("|"),
  "i",
);

const PERMANENT_4XX_TEXT_RE = new RegExp(
  [
    String.raw`(?:^|[\s(:])(?:http(?:\/[\d.]+)?(?:\s+status)?\s+|status(?:\s+code)?\s*[:=]?\s*)(?:40[0-79]|41\d|42[0-8]|4[3-9]\d)\b`,
    String.raw`(?:^|:\s+)(?:40[0-79]|41\d|42[0-8]|4[3-9]\d)\s*:`,
    String.raw`\(\s*(?:40[0-79]|41\d|42[0-8]|4[3-9]\d)\s*\)(?=\s*[:\-]|$)`,
    String.raw`(?:^|[\s(:])(?:400\s+bad\s+request|401\s+unauthorized|402\s+payment\s+required|403\s+forbidden|404\s+not\s+found|405\s+method\s+not\s+allowed|409\s+conflict|410\s+gone|413\s+(?:payload|request\s+entity)\s+too\s+large|415\s+unsupported\s+media\s+type|422\s+unprocessable)\b`,
  ].join("|"),
  "i",
);

const CANCELLED_ERROR_NAMES = new Set([
  "MemoryRunnerCancelledError",
  "LedgerAbortedError",
  "AbortError",
]);

const TRANSIENT_CODE_RE =
  /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|ECONNABORTED|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|ERR_STREAM_PREMATURE_CLOSE|overloaded_error|server_error|internal_error|api_error|service_unavailable|timeout|ThrottlingException|ServiceUnavailableException|InternalServerException|ModelTimeoutException|LedgerTimeoutError)$/i;

const TRANSIENT_TEXT_RE = new RegExp(
  [
    // Provider overload / capacity / temporary unavailability
    String.raw`\boverloaded\b`,
    String.raw`\bservers?\s+(?:are|is)\s+(?:currently\s+)?(?:overloaded|busy|unavailable)\b`,
    String.raw`\btemporarily\s+unavailable\b`,
    String.raw`\bplease\s+try\s+again\s+later\b`,
    String.raw`\btry\s+again\s+later\b`,
    String.raw`\bthrottl(?:ed|ing)\b`,
    // HTTP 408 / 5xx status codes in formatted provider errors (requires HTTP/status context, not "(max 500)" or "(500-1000)")
    String.raw`(?:^|[\s(:])(?:http(?:\/[\d.]+)?(?:\s+status)?\s+|status(?:\s+code)?\s*[:=]?\s*)(?:408|5\d\d)\b`,
    String.raw`(?:^|:\s+)(?:408|5\d\d)(?:\s*:|\s+(?:internal(?:\s+server)?|bad\s+gateway|service\s+unavailable|gateway\s+timeout|server\s+error|overloaded|unavailable|request\s+timeout)\b)`,
    String.raw`\(\s*(?:408|5\d\d)\s*\)(?=\s*[:\-]|$|\s+(?:internal|bad|service|gateway|server|error|overloaded|unavailable|timeout))`,
    String.raw`\b(?:408\s+request\s+timeout|500\s+internal\s+server\s+error|502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+timeout|529\s+overloaded)\b`,
    // Server / upstream error phrases
    String.raw`\b(?:service[\s_-]+unavailable|bad[\s_-]+gateway|gateway[\s_-]+timeout|internal[\s_-]+server[\s_-]+error|internal[\s_-]+error|server[\s_-]+error|provider[\s_-]+returned[\s_-]+error)\b`,
    // Network / connection / fetch failures
    String.raw`\b(?:econnreset|econnrefused|etimedout|enotfound|eai_again|ehostunreach|enetunreach|epipe|econnaborted)\b`,
    String.raw`\b(?:socket\s+hang\s+up|socket\s+(?:connection\s+was\s+)?closed|other\s+side\s+closed|upstream[\s_-]+connect|reset\s+before\s+headers|fetch\s+failed|error\s+sending\s+request\s+for\s+url|network\s+error|getaddrinfo)\b`,
    String.raw`\bconnection\s+(?:reset|refused|lost|closed|error|timed?\s*out)\b`,
    // Premature stream / transport drops
    String.raw`\b(?:stream\s+(?:ended|closed|dropped|reset|terminated|interrupted|disconnected)|ended\s+without|premature\s+close|websocket[\s_-]+(?:closed|error)|http2\s+request\s+did\s+not\s+get\s+a\s+response|unexpected\s+eof)\b`,
    // Timeouts (requires actual timeout context; avoids bare parameter names like "Invalid parameter 'timeout'")
    String.raw`\b(?:timed\s*out|time\s+out)\b`,
    String.raw`\b(?:request|connection|connect|read|write|headers?|body|socket|network|gateway|upstream|stream|idle|model|step|call|execution)\s+timeout\b`,
    String.raw`\btimeout\s+(?:exceeded|expired|error|after|waiting)\b`,
    String.raw`^\s*(?:error:\s*)?timeout\s*$`,
  ].join("|"),
  "i",
);

/**
 * Probe structured HTTP status codes on SDK error objects (`status`, `statusCode`,
 * `$metadata.httpStatusCode`, `$response.statusCode`, plus nested `cause`).
 */
export function extractErrorStatus(error: unknown, depth = 0): number | undefined {
  if (depth > 4 || !error || typeof error !== "object") return undefined;
  const rec = error as Record<string, unknown>;
  if (typeof rec.statusCode === "number") return rec.statusCode;
  if (typeof rec.status === "number") return rec.status;
  const metadata = rec.$metadata as Record<string, unknown> | undefined;
  if (typeof metadata?.httpStatusCode === "number") return metadata.httpStatusCode;
  const response = rec.$response as Record<string, unknown> | undefined;
  if (typeof response?.statusCode === "number") return response.statusCode;
  if (rec.cause !== undefined) return extractErrorStatus(rec.cause, depth + 1);
  return undefined;
}

/** Extract structured error code/type fields from SDK error objects and nested causes. */
export function extractErrorCodes(error: unknown, depth = 0): string[] {
  if (depth > 4 || !error || typeof error !== "object") return [];
  const rec = error as Record<string, unknown>;
  const codes: string[] = [];
  for (const field of ["code", "type", "errorCode", "name"] as const) {
    if (typeof rec[field] === "string" && rec[field]) codes.push(rec[field]);
  }
  const nestedErr = rec.error as Record<string, unknown> | undefined;
  if (nestedErr && typeof nestedErr === "object") {
    for (const field of ["code", "type"] as const) {
      if (typeof nestedErr[field] === "string" && nestedErr[field]) codes.push(nestedErr[field]);
    }
  }
  if (rec.cause !== undefined) {
    codes.push(...extractErrorCodes(rec.cause, depth + 1));
  }
  return codes;
}

function collectErrorMessages(errorOrMessage: unknown, depth = 0): string[] {
  if (depth > 4 || errorOrMessage === undefined || errorOrMessage === null) return [];
  if (typeof errorOrMessage === "string") return [errorOrMessage];
  if (errorOrMessage instanceof Error) {
    const out = [errorOrMessage.message];
    const extra = errorOrMessage as Error & { providerErrorMessage?: unknown; cause?: unknown };
    if (typeof extra.providerErrorMessage === "string") out.push(extra.providerErrorMessage);
    if (extra.cause !== undefined) out.push(...collectErrorMessages(extra.cause, depth + 1));
    return out;
  }
  if (typeof errorOrMessage === "object") {
    const rec = errorOrMessage as Record<string, unknown>;
    const out: string[] = [];
    for (const field of ["errorMessage", "message", "providerErrorMessage", "body"] as const) {
      if (typeof rec[field] === "string") out.push(rec[field]);
    }
    if (rec.cause !== undefined) out.push(...collectErrorMessages(rec.cause, depth + 1));
    return out;
  }
  return [String(errorOrMessage)];
}

function isCallerCancellationError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return typeof name === "string" && CANCELLED_ERROR_NAMES.has(name);
}

/**
 * Classify a provider/trial failure into `"quota"`, `"transient"`, or `"other"`.
 *
 * A structured HTTP status is authoritative when present: 429 -> `"quota"`, 408/5xx ->
 * `"transient"`, any other 4xx -> `"other"` without consulting text heuristics. Text heuristics
 * apply only when no structured status is present. Caller cancellations are always `"other"`.
 */
export function classifyProviderError(errorOrMessage: unknown): ProviderErrorKind {
  if (isCallerCancellationError(errorOrMessage)) return "other";

  const status = extractErrorStatus(errorOrMessage);
  if (status !== undefined) {
    // Deliberate: HTTP 429 stays "quota" with zero retries to avoid amplifying provider throttling; failed spans already carry over to the next compaction.
    if (status === 429) return "quota";
    if (status === 408 || (status >= 500 && status < 600)) return "transient";
    if (status >= 400 && status < 500) return "other";
  }

  const codes = extractErrorCodes(errorOrMessage);
  const messages = collectErrorMessages(errorOrMessage);

  // Explicit permanent 4xx status codes in text (any 4xx except 408 and 429) take precedence over
  // quota/rate-limit keywords (e.g. "403 Forbidden: rate limit policy forbids this endpoint").
  for (const text of messages) {
    if (PERMANENT_4XX_TEXT_RE.test(text)) return "other";
  }

  for (const code of codes) {
    if (QUOTA_CODE_RE.test(code)) return "quota";
  }
  for (const text of messages) {
    if (QUOTA_TEXT_RE.test(text)) return "quota";
  }

  for (const code of codes) {
    if (TRANSIENT_CODE_RE.test(code)) return "transient";
  }
  for (const text of messages) {
    if (TRANSIENT_TEXT_RE.test(text)) return "transient";
  }

  return "other";
}

export function isQuotaError(errorOrMessage: unknown): boolean {
  return classifyProviderError(errorOrMessage) === "quota";
}

export function isTransientProviderError(errorOrMessage: unknown): boolean {
  return classifyProviderError(errorOrMessage) === "transient";
}
