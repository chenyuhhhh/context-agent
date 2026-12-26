/**
 * Credential scrubbing for memory input, output, and debug event logs.
 *
 * Redaction runs on the way in (BEFORE any truncation) so secrets are never sent to extraction or
 * consolidation models, and again on the way out so a model that reconstructs one cannot persist it.
 *
 * This is a mitigation, not a guarantee: pattern-based redaction recognizes common credential
 * shapes, headers, private keys, URLs, and secret-named keys, not arbitrary unlabeled high-entropy
 * secrets, custom formats, or secrets split/encoded across turns.
 */

export interface RedactionResult {
  content: string;
  /** Rule names that matched, for auditing. Never contains the matched text itself. */
  matched: string[];
}

interface RegexRule {
  name: string;
  pattern: RegExp;
  replacement: string;
}

const PLACEHOLDER = "[redacted]";

const UNAMBIGUOUS_SECRET_KEY_RE =
  /(?:api|private|access|signing|auth|encryption|master|hmac|webhook|bearer|oauth)[_.-]?key|secret|password|passwd|credential/i;

/** Secret-indicating identifier words that always override metric qualifiers. */
const SECRET_QUALIFIER_WORDS = new Set([
  "api",
  "auth",
  "access",
  "refresh",
  "session",
  "bearer",
  "oauth",
  "csrf",
  "xsrf",
  "jwt",
  "hmac",
  "signing",
  "verify",
  "verification",
  "reset",
  "invite",
  "deploy",
  "login",
  "admin",
  "private",
  "personal",
  "client",
  "service",
  "bot",
  "webhook",
  "recovery",
  "encryption",
  "security",
]);

/** Metric/budget qualifier words valid for numeric/boolean token counts (singular or plural). */
const METRIC_QUALIFIER_WORDS = new Set([
  "count",
  "counts",
  "limit",
  "limits",
  "budget",
  "length",
  "size",
  "cap",
  "window",
  "reserve",
  "max",
  "min",
  "rate",
  "cost",
  "price",
  "estimate",
  "usage",
  "used",
  "ratio",
  "threshold",
  "recent",
  "context",
  "per",
  "avg",
  "mean",
  "median",
  "total",
]);

/** LLM I/O counter qualifiers valid only with plural `tokens` (e.g. `input_tokens: 123`, `cache_read_tokens: 500`). */
const PLURAL_TOKEN_METRIC_WORDS = new Set([
  "input",
  "output",
  "prompt",
  "completion",
  "cached",
  "reasoning",
  "thinking",
  "read",
  "write",
]);

function splitIdentifierWords(identifier: string): string[] {
  return identifier
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .split(/[_.-]+/)
    .map((word) => word.toLowerCase())
    .filter(Boolean);
}

function shouldRedactSecretAssignment(key: string, rawValue: string): boolean {
  const unquoted = rawValue.replace(/^(?:\\*["'])|(?:\\*["'])$/g, "").trim();
  if (!unquoted || unquoted === PLACEHOLDER) return false;
  if (UNAMBIGUOUS_SECRET_KEY_RE.test(key)) return true;

  const words = splitIdentifierWords(key);
  const hasTokenWord = words.some((word) => /^(?:.*)?tokens?\d*$/.test(word) && !word.startsWith("tokeniz"));
  if (!hasTokenWord) {
    // Only matched via `tokenizer` / `tokenize` / `tokenized` (NLP/FTS config, never a secret).
    return false;
  }

  if (words.some((word) => SECRET_QUALIFIER_WORDS.has(word))) {
    return true;
  }

  // Only allow known numeric/boolean token-count metrics; fail closed (redact) on everything else,
  // including `TOKENS=abc123`, `apitoken=...`, `token1=...`, `cache_token=847291038472`, and nested JSON.
  const isPureMetricLiteral = /^(?:\d+(?:\.\d+)?|true|false)$/i.test(unquoted);
  if (!isPureMetricLiteral) {
    return true;
  }

  const hasExactTokenOrTokens = words.includes("token") || words.includes("tokens");
  if (!hasExactTokenOrTokens) {
    return true;
  }

  if (words.some((word) => METRIC_QUALIFIER_WORDS.has(word))) {
    return false;
  }

  if (words.includes("tokens") && words.some((word) => PLURAL_TOKEN_METRIC_WORDS.has(word))) {
    return false;
  }

  return true;
}

/** Provider token prefixes ordered most-specific first (e.g. `sk-ant-` before `sk-`). */
const PREFIX_RULES: RegexRule[] = [
  { name: "anthropic_key", pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}/g, replacement: PLACEHOLDER },
  { name: "openai_key", pattern: /\bsk-[A-Za-z0-9_-]{16,}/g, replacement: PLACEHOLDER },
  { name: "stripe_key", pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, replacement: PLACEHOLDER },
  { name: "github_pat", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g, replacement: PLACEHOLDER },
  { name: "github_token", pattern: /\bgh[pousr]_[A-Za-z0-9]{16,}/g, replacement: PLACEHOLDER },
  { name: "gitlab_token", pattern: /\bglpat-[A-Za-z0-9_-]{16,}/g, replacement: PLACEHOLDER },
  { name: "npm_token", pattern: /\bnpm_[A-Za-z0-9]{20,}/g, replacement: PLACEHOLDER },
  { name: "pypi_token", pattern: /\bpypi-[A-Za-z0-9_-]{20,}/g, replacement: PLACEHOLDER },
  { name: "hf_token", pattern: /\bhf_[A-Za-z0-9]{20,}/g, replacement: PLACEHOLDER },
  { name: "sendgrid_key", pattern: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, replacement: PLACEHOLDER },
  { name: "slack_token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, replacement: PLACEHOLDER },
  { name: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: PLACEHOLDER },
  // Google API keys may end in `-` or `_`, so check non-key-char lookahead instead of `\b`.
  { name: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, replacement: PLACEHOLDER },
  { name: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replacement: PLACEHOLDER },
];

const PRIVATE_KEY_BEGIN_RE = /-{4,5}\s*BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?\s*-{4,5}/g;
const PRIVATE_KEY_END_RE = /-{4,5}\s*END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?\s*-{4,5}/g;

function isPrivateKeyBodyOrHeaderLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^(?:--- |## |<\/?[a-z][a-z0-9-]*\b)/i.test(trimmed)) return false;
  // PGP / RFC 4716 / PEM armor headers (e.g. Version:, Comment:, Subject:, Proc-Type:, DEK-Info:)
  if (/^[A-Za-z][A-Za-z0-9_-]{1,30}:\s+\S/.test(trimmed)) return true;
  // Base64 key material, PGP CRC24 checksum (=xxxx), or truncated key line (no spaces)
  if (/^[A-Za-z0-9+/=._\\-]{4,}$/.test(trimmed)) return true;
  // Truncation notice right after a cut key body
  if (/^\[?\.\.\..*\]?$/.test(trimmed)) return true;
  return false;
}

/**
 * Redact complete AND truncated PEM, PGP, and SSH2 (4-dash RFC 4716 or 5-dash) private key blocks.
 * Runs in linear time without nested quantifiers.
 */
function redactPrivateKeyBlocks(input: string): { content: string; matched: boolean } {
  PRIVATE_KEY_BEGIN_RE.lastIndex = 0;
  let match = PRIVATE_KEY_BEGIN_RE.exec(input);
  if (!match) return { content: input, matched: false };

  let out = "";
  let cursor = 0;
  let matched = false;

  while (match) {
    const start = match.index;
    const headerEnd = start + match[0].length;
    if (start < cursor) {
      PRIVATE_KEY_BEGIN_RE.lastIndex = cursor;
      match = PRIVATE_KEY_BEGIN_RE.exec(input);
      continue;
    }

    out += input.slice(cursor, start);
    matched = true;

    // 1. Prefer complete BEGIN...END block.
    PRIVATE_KEY_END_RE.lastIndex = headerEnd;
    const endMatch = PRIVATE_KEY_END_RE.exec(input);
    if (endMatch) {
      out += PLACEHOLDER;
      cursor = endMatch.index + endMatch[0].length;
      PRIVATE_KEY_BEGIN_RE.lastIndex = cursor;
      match = PRIVATE_KEY_BEGIN_RE.exec(input);
      continue;
    }

    // 2. Truncated/unclosed block inside a JSON-escaped single-line string (`\\n...`).
    if (input.startsWith("\\n", headerEnd) || input.startsWith("\\r\\n", headerEnd)) {
      let idx = headerEnd;
      while (idx < input.length) {
        const ch = input[idx]!;
        if (ch === "\n" || ch === "\r") break;
        if (ch === "\\" && idx + 1 < input.length) {
          const next = input[idx + 1]!;
          if (next === '"' || next === "'") break;
          idx += 2;
          continue;
        }
        if (ch === '"' || ch === "'") break;
        idx += 1;
      }
      out += PLACEHOLDER;
      cursor = idx;
      PRIVATE_KEY_BEGIN_RE.lastIndex = cursor;
      match = PRIVATE_KEY_BEGIN_RE.exec(input);
      continue;
    }

    // 3. Multiline truncated/unclosed private key block: consume armor headers + base64 body lines.
    let pos = headerEnd;
    if (input[pos] === "\r") pos += 1;
    if (input[pos] === "\n") pos += 1;
    let lastNonBlankEnd = headerEnd;
    let seenBodyLine = false;
    while (pos < input.length) {
      const nl = input.indexOf("\n", pos);
      const lineEnd = nl >= 0 ? nl : input.length;
      const rawLine = input.slice(pos, lineEnd).replace(/\r$/, "");
      if (!rawLine.trim()) {
        // Allow blank lines before base64 body (e.g. PGP Version header separator),
        // stop on a blank line AFTER key body material has started if followed by non-key prose.
        if (seenBodyLine) {
          const nextStart = nl >= 0 ? nl + 1 : input.length;
          const nextNl = input.indexOf("\n", nextStart);
          const nextLine = input.slice(nextStart, nextNl >= 0 ? nextNl : input.length).replace(/\r$/, "");
          if (!nextLine.trim() || !isPrivateKeyBodyOrHeaderLine(nextLine)) {
            break;
          }
        }
        pos = nl >= 0 ? nl + 1 : input.length;
        continue;
      }
      if (!isPrivateKeyBodyOrHeaderLine(rawLine)) {
        break;
      }
      if (/^[A-Za-z0-9+/=._\\-]{8,}$/.test(rawLine.trim())) {
        seenBodyLine = true;
      }
      lastNonBlankEnd = lineEnd;
      pos = nl >= 0 ? nl + 1 : input.length;
    }

    out += PLACEHOLDER;
    cursor = Math.max(headerEnd, lastNonBlankEnd);
    PRIVATE_KEY_BEGIN_RE.lastIndex = cursor;
    match = PRIVATE_KEY_BEGIN_RE.exec(input);
  }

  out += input.slice(cursor);
  return { content: out, matched };
}

/** Scan a single/double quoted string starting at `start` (handling closed, multiline-closed, and unclosed-to-EOL forms). */
function scanQuotedToken(
  input: string,
  start: number,
  quoteChar: '"' | "'",
  prefixBackslashes: number,
): { innerStart: number; innerEnd: number; tokenEnd: number; closed: boolean } {
  const openLen = prefixBackslashes + 1;
  const innerStart = start + openLen;
  let i = innerStart;

  if (prefixBackslashes === 0) {
    while (i < input.length) {
      const ch = input[i]!;
      if (ch === "\n" || ch === "\r") break;
      if (ch === "\\") {
        i += Math.min(2, input.length - i);
        continue;
      }
      if (ch === quoteChar) {
        return { innerStart, innerEnd: i, tokenEnd: i + 1, closed: true };
      }
      i += 1;
    }
    const lineEnd = i;

    // Look ahead across continuation lines for a multiline quoted secret (e.g. `secret="line1\n\nline3"`),
    // allowing up to 2 consecutive blank lines within a bounded window while stopping on structural
    // tags, markdown headings, or lines with an even number of quotes (unrelated prose).
    if (lineEnd < input.length) {
      let pos = input[lineEnd] === "\r" && input[lineEnd + 1] === "\n" ? lineEnd + 2 : lineEnd + 1;
      const maxPos = Math.min(input.length, innerStart + 2_048);
      let consecutiveBlanks = 0;
      for (let extraLine = 0; extraLine < 16 && pos < maxPos; extraLine += 1) {
        const nl = input.indexOf("\n", pos);
        const end = Math.min(maxPos, nl >= 0 ? nl : input.length);
        const trimmedLine = input.slice(pos, end).replace(/\r$/, "").trim();
        if (!trimmedLine) {
          consecutiveBlanks += 1;
          if (consecutiveBlanks > 2 || nl < 0) break;
          pos = nl + 1;
          continue;
        }
        consecutiveBlanks = 0;
        if (/^(?:## |<\/?[a-z][a-z0-9-]*\b)/i.test(trimmedLine)) break;

        let quoteCount = 0;
        let firstQuoteIdx = -1;
        for (let k = pos; k < end; k += 1) {
          const ch = input[k]!;
          if (ch === "\\") {
            k += 1;
            continue;
          }
          if (ch === quoteChar) {
            if (firstQuoteIdx < 0) firstQuoteIdx = k;
            quoteCount += 1;
          }
        }
        if (quoteCount > 0) {
          if (quoteCount % 2 === 1 && firstQuoteIdx >= 0) {
            return { innerStart, innerEnd: firstQuoteIdx, tokenEnd: firstQuoteIdx + 1, closed: true };
          }
          break;
        }
        if (nl < 0) break;
        pos = nl + 1;
      }
    }

    // Unclosed quote: fail closed by redacting through the end of the current line.
    return { innerStart, innerEnd: lineEnd, tokenEnd: lineEnd, closed: false };
  }

  // Escaped quote (e.g. `\"...\"` inside a JSON string): stop at `prefixBackslashes` backslashes + `quoteChar`.
  const closingSeq = `${"\\".repeat(prefixBackslashes)}${quoteChar}`;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === "\n" || ch === "\r") break;
    if (ch === "\\") {
      let bsCount = 0;
      while (i + bsCount < input.length && input[i + bsCount] === "\\") bsCount += 1;
      if (input[i + bsCount] === quoteChar) {
        if (bsCount === prefixBackslashes) {
          return { innerStart, innerEnd: i, tokenEnd: i + closingSeq.length, closed: true };
        }
        i += bsCount + 1;
        continue;
      }
      i += bsCount;
      continue;
    }
    if (ch === quoteChar) break;
    i += 1;
  }
  return { innerStart, innerEnd: i, tokenEnd: i, closed: false };
}

/** Scan a balanced `{...}` or `[...]` JSON-like value starting at `start`. */
function scanBalancedJsonContainer(input: string, start: number): number | undefined {
  const open = input[start];
  if (open !== "{" && open !== "[") return undefined;
  const stack: string[] = [open === "{" ? "}" : "]"];
  let inString: '"' | "'" | null = null;
  let i = start + 1;
  while (i < input.length && stack.length > 0) {
    const ch = input[i]!;
    if (inString) {
      if (ch === "\\") {
        i += Math.min(2, input.length - i);
        continue;
      }
      if (ch === inString) inString = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
    } else if (ch === "{") {
      stack.push("}");
    } else if (ch === "[") {
      stack.push("]");
    } else if (ch === "}" || ch === "]") {
      if (stack[stack.length - 1] === ch) {
        stack.pop();
      } else {
        return undefined;
      }
    }
    i += 1;
  }
  return stack.length === 0 ? i : undefined;
}

/** Fail-closed fallback for unbalanced/truncated JSON containers (`password={"nested":"secret` or multiline). */
function scanUnbalancedJsonContainerEnd(input: string, start: number): number {
  const nl = input.indexOf("\n", start);
  let end = nl >= 0 ? nl : input.length;
  if (end > start && input[end - 1] === "\r") end -= 1;

  // Consume indented JSON continuation lines (whether or not line 1 also carried a key/value after `{`/`[`).
  if (nl >= 0) {
    let pos = nl + 1;
    let lastEnd = end;
    const maxPos = Math.min(input.length, start + 8_192);
    for (let lineCount = 0; lineCount < 64 && pos < maxPos; lineCount += 1) {
      const nextNl = input.indexOf("\n", pos);
      const rawEnd = Math.min(maxPos, nextNl >= 0 ? nextNl : input.length);
      const line = input.slice(pos, rawEnd).replace(/\r$/, "");
      const trimmed = line.trim();
      if (!trimmed || /^(?:## |<\/?[a-z][a-z0-9-]*\b)/i.test(trimmed)) break;
      if (!/^[ \t]+(?:["'{}\[\]]|[A-Za-z0-9_.-]+\s*:)/.test(line) && !/^[}\]]+$/.test(trimmed)) break;
      lastEnd = rawEnd > pos && input[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
      if (nextNl < 0) break;
      pos = nextNl + 1;
    }
    return lastEnd;
  }
  return end;
}

function detectLeadingQuotedStart(
  input: string,
  pos: number,
): { quoteChar: '"' | "'"; prefixBackslashes: number } | undefined {
  let bs = 0;
  while (pos + bs < input.length && input[pos + bs] === "\\") bs += 1;
  const ch = input[pos + bs];
  if (ch === '"' || ch === "'") {
    return { quoteChar: ch, prefixBackslashes: bs };
  }
  return undefined;
}

const AUTH_HEADER_KEY_RE =
  /(?<![A-Za-z0-9_-])(\\*["']?)(proxy[-_]?authorization|authorization)\1([ \t]*[:=][ \t]*)/gi;
/** Matches one HTTP auth scheme token followed by whitespace and a non-empty credential. */
const AUTH_SCHEME_RE = /^([A-Za-z][A-Za-z0-9._-]*)([ \t]+)([\s\S]+)$/;

function formatRedactedAuthHeaderValue(rawValue: string): string | undefined {
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed === PLACEHOLDER) return undefined;
  const schemeMatch = AUTH_SCHEME_RE.exec(trimmed);
  if (schemeMatch) {
    if (schemeMatch[3]!.trim() === PLACEHOLDER) return undefined;
    return `${schemeMatch[1]!} ${PLACEHOLDER}`;
  }
  return PLACEHOLDER;
}

/** Detect an enclosing quote immediately before `pos` (e.g. `curl -H 'Authorization: ...'` or `\"Authorization: ...\"`). */
function detectEnclosingQuoteBefore(
  input: string,
  pos: number,
): { quoteStart: number; quoteChar: '"' | "'"; prefixBackslashes: number } | undefined {
  if (pos <= 0) return undefined;
  const ch = input[pos - 1];
  if (ch !== '"' && ch !== "'") return undefined;
  let bs = 0;
  while (pos - 2 - bs >= 0 && input[pos - 2 - bs] === "\\") bs += 1;
  return { quoteStart: pos - 1 - bs, quoteChar: ch, prefixBackslashes: bs };
}

/** Redact `Authorization` and `Proxy-Authorization` headers in plain, quoted, JSON, escaped-JSON, and tool-arg forms. */
function redactAuthorizationHeaders(input: string): { content: string; matched: boolean } {
  AUTH_HEADER_KEY_RE.lastIndex = 0;
  let match = AUTH_HEADER_KEY_RE.exec(input);
  if (!match) return { content: input, matched: false };

  let out = "";
  let cursor = 0;
  let matched = false;

  while (match) {
    const start = match.index;
    const keyPart = match[0];
    const keyQuote = match[1] ?? "";
    const valStart = start + keyPart.length;
    if (start < cursor) {
      AUTH_HEADER_KEY_RE.lastIndex = cursor;
      match = AUTH_HEADER_KEY_RE.exec(input);
      continue;
    }

    const qStart = detectLeadingQuotedStart(input, valStart);
    if (qStart) {
      const scanned = scanQuotedToken(input, valStart, qStart.quoteChar, qStart.prefixBackslashes);
      const inner = input.slice(scanned.innerStart, scanned.innerEnd);
      const replacementInner = formatRedactedAuthHeaderValue(inner);
      if (replacementInner === undefined) {
        AUTH_HEADER_KEY_RE.lastIndex = scanned.tokenEnd;
        match = AUTH_HEADER_KEY_RE.exec(input);
        continue;
      }
      const openQuote = input.slice(valStart, scanned.innerStart);
      const closeQuote = scanned.closed ? input.slice(scanned.innerEnd, scanned.tokenEnd) : "";
      out += input.slice(cursor, valStart);
      out += `${openQuote}${replacementInner}${closeQuote}`;
      cursor = scanned.tokenEnd;
      matched = true;
      AUTH_HEADER_KEY_RE.lastIndex = cursor;
      match = AUTH_HEADER_KEY_RE.exec(input);
      continue;
    }

    // Unquoted header value: either inside an enclosing header quote (`curl -H 'Authorization: ...'` / `\"Authorization: ...\"`)
    // or a plain line through EOL. Redact the whole credential for ANY scheme word, or the entire value if no scheme is present.
    const enclosing = !keyQuote ? detectEnclosingQuoteBefore(input, start) : undefined;
    let rawValEnd: number;
    if (enclosing) {
      const scanned = scanQuotedToken(input, enclosing.quoteStart, enclosing.quoteChar, enclosing.prefixBackslashes);
      rawValEnd = Math.max(valStart, scanned.innerEnd);
    } else {
      const rest = input.slice(valStart);
      const lineEndRel = rest.search(/[\r\n]/);
      const lineRest = lineEndRel >= 0 ? rest.slice(0, lineEndRel) : rest;
      rawValEnd = valStart + lineRest.trimEnd().length;
    }

    const rawVal = input.slice(valStart, rawValEnd);
    const replacement = formatRedactedAuthHeaderValue(rawVal);
    if (replacement !== undefined) {
      out += input.slice(cursor, valStart);
      out += replacement;
      cursor = rawValEnd;
      matched = true;
      AUTH_HEADER_KEY_RE.lastIndex = cursor;
      match = AUTH_HEADER_KEY_RE.exec(input);
      continue;
    }

    AUTH_HEADER_KEY_RE.lastIndex = Math.max(valStart, rawValEnd);
    match = AUTH_HEADER_KEY_RE.exec(input);
  }

  out += input.slice(cursor);
  return { content: out, matched };
}

const SECRET_ASSIGNMENT_KEY_RE =
  /(?<![A-Za-z0-9_.-])(\\*["']?)([A-Za-z0-9_.-]*(?:(?:api|private|access|signing|auth|encryption|master|hmac|webhook|bearer|oauth)[_.-]?key|secret|token|password|passwd|credential)[A-Za-z0-9_.-]*)\1(\s*[:=]\s*)/gi;
const SECRET_VALUE_AUTH_SCHEME_PREFIX_RE =
  /^(Bearer|Basic|Token|Digest|OAuth|Bot|ApiKey|Api-Key|Api_Key|SSWS|DPoP|Hawk|MAC|JWT|Negotiate|Mutual|HOBA|Vapid|SCRAM-SHA-(?:1|256)|AWS4-HMAC-SHA256|PrivateToken|Signature)([ \t]+)/i;
/** Unquoted scalar without internal commas (used to detect comma-separated benign metric lists). */
const SIMPLE_UNQUOTED_SCALAR_RE = /^[^\s,;}\]"'\r\n]+/;
/** Comma followed immediately by another `key=value` or `key:value` assignment (e.g. `input_tokens=120,output_tokens=30`). */
const NEXT_COMMA_ASSIGNMENT_RE = /^,[A-Za-z_][A-Za-z0-9_.-]*[ \t]*[:=]/;
/** Unquoted scalar value allowing internal commas (`a,b`) while never consuming a trailing delimiter comma (`4096, ` or `4096,"`). */
const UNQUOTED_SECRET_SCALAR_RE = /^[^\s,;}\]"'\r\n]+(?:,+[^\s,;}\]"'\r\n]+)*/;

/**
 * Redact key-value assignments whose key indicates a secret, handling:
 * - unquoted values (`api.key=abc`, `cache_token=847291038472`, `DATABASE_PASSWORD=first,second`)
 * - unquoted `<auth-scheme> <token>` values (`access_token: Bearer xyz` -> `access_token: Bearer [redacted]`)
 * - single/double quoted values with escaped quotes (`password="part1\"part2"`)
 * - escaped JSON strings (`\"token\": \"secret\"`)
 * - nested JSON objects and arrays (`password={"value":"x"}`, `secret=["a","b"]`)
 */
function redactSecretAssignments(input: string): { content: string; matched: boolean } {
  SECRET_ASSIGNMENT_KEY_RE.lastIndex = 0;
  let match = SECRET_ASSIGNMENT_KEY_RE.exec(input);
  if (!match) return { content: input, matched: false };

  let out = "";
  let cursor = 0;
  let matched = false;

  while (match) {
    const start = match.index;
    const fullPrefix = match[0];
    const key = match[2]!;
    const valStart = start + fullPrefix.length;
    if (start < cursor) {
      SECRET_ASSIGNMENT_KEY_RE.lastIndex = cursor;
      match = SECRET_ASSIGNMENT_KEY_RE.exec(input);
      continue;
    }

    if (valStart >= input.length || input.startsWith(PLACEHOLDER, valStart)) {
      SECRET_ASSIGNMENT_KEY_RE.lastIndex = valStart + (input.startsWith(PLACEHOLDER, valStart) ? PLACEHOLDER.length : 0);
      match = SECRET_ASSIGNMENT_KEY_RE.exec(input);
      continue;
    }

    let valEnd: number | undefined;
    let rawValue = "";

    // 1. Nested JSON object or array under a secret-like key (balanced OR unbalanced/truncated).
    if (input[valStart] === "{" || input[valStart] === "[") {
      const containerEnd =
        scanBalancedJsonContainer(input, valStart) ?? scanUnbalancedJsonContainerEnd(input, valStart);
      valEnd = containerEnd;
      rawValue = input.slice(valStart, containerEnd);
    }

    // 2. Quoted or escaped-quoted value (closed, multiline-closed, or unclosed-to-EOL).
    if (valEnd === undefined) {
      const qStart = detectLeadingQuotedStart(input, valStart);
      if (qStart) {
        const scanned = scanQuotedToken(input, valStart, qStart.quoteChar, qStart.prefixBackslashes);
        valEnd = scanned.tokenEnd;
        rawValue = input.slice(valStart, scanned.tokenEnd);
      }
    }

    // 3. Unquoted `<auth-scheme> <token>` value (e.g. `access_token: Bearer xyz` -> `access_token: Bearer [redacted]`).
    if (valEnd === undefined) {
      const authScheme = SECRET_VALUE_AUTH_SCHEME_PREFIX_RE.exec(input.slice(valStart));
      if (authScheme) {
        const credStart = valStart + authScheme[0].length;
        if (input.startsWith(PLACEHOLDER, credStart)) {
          SECRET_ASSIGNMENT_KEY_RE.lastIndex = credStart + PLACEHOLDER.length;
          match = SECRET_ASSIGNMENT_KEY_RE.exec(input);
          continue;
        }
        let credEnd: number | undefined;
        let credRaw = "";
        const credQuote = detectLeadingQuotedStart(input, credStart);
        if (credQuote) {
          const scanned = scanQuotedToken(input, credStart, credQuote.quoteChar, credQuote.prefixBackslashes);
          credEnd = scanned.tokenEnd;
          credRaw = input.slice(credStart, scanned.tokenEnd);
        } else {
          const credScalar = UNQUOTED_SECRET_SCALAR_RE.exec(input.slice(credStart));
          if (credScalar) {
            credEnd = credStart + credScalar[0].length;
            credRaw = credScalar[0];
          }
        }
        if (credEnd !== undefined && credRaw && shouldRedactSecretAssignment(key, `${authScheme[0]}${credRaw}`)) {
          out += input.slice(cursor, credStart);
          out += PLACEHOLDER;
          cursor = credEnd;
          matched = true;
          SECRET_ASSIGNMENT_KEY_RE.lastIndex = cursor;
          match = SECRET_ASSIGNMENT_KEY_RE.exec(input);
          continue;
        }
      }
    }

    // 4. Unquoted scalar value (allowing internal commas such as `DATABASE_PASSWORD=a,b`,
    //    while stopping at `,next_key=val` when the leading value is a benign metric literal).
    if (valEnd === undefined) {
      const rest = input.slice(valStart);
      const simple = SIMPLE_UNQUOTED_SCALAR_RE.exec(rest);
      if (
        simple &&
        !shouldRedactSecretAssignment(key, simple[0]) &&
        NEXT_COMMA_ASSIGNMENT_RE.test(rest.slice(simple[0].length))
      ) {
        valEnd = valStart + simple[0].length;
        rawValue = simple[0];
      } else {
        const scalar = UNQUOTED_SECRET_SCALAR_RE.exec(rest);
        if (scalar) {
          valEnd = valStart + scalar[0].length;
          rawValue = scalar[0];
        }
      }
    }

    if (valEnd !== undefined && rawValue && shouldRedactSecretAssignment(key, rawValue)) {
      out += input.slice(cursor, valStart);
      out += PLACEHOLDER;
      cursor = valEnd;
      matched = true;
      SECRET_ASSIGNMENT_KEY_RE.lastIndex = cursor;
      match = SECRET_ASSIGNMENT_KEY_RE.exec(input);
      continue;
    }

    SECRET_ASSIGNMENT_KEY_RE.lastIndex = valStart;
    match = SECRET_ASSIGNMENT_KEY_RE.exec(input);
  }

  out += input.slice(cursor);
  return { content: out, matched };
}

const COOKIE_HEADER_KEY_RE = /(?<![A-Za-z0-9_-])(\\*["']?)(set[-_]?cookie|cookie)\1([ \t]*[:=][ \t]*)/gi;
const BENIGN_COOKIE_PROSE_RE = /^(?:required|optional|enabled|disabled|none|true|false|header|headers|missing|invalid|unknown)\b/i;

/** Redact `Cookie:` / `Set-Cookie:` headers and `cookie=k=v` assignments in plain, curl `-H`, JSON, and escaped-JSON forms. */
function redactCookieHeaders(input: string): { content: string; matched: boolean } {
  COOKIE_HEADER_KEY_RE.lastIndex = 0;
  let match = COOKIE_HEADER_KEY_RE.exec(input);
  if (!match) return { content: input, matched: false };

  let out = "";
  let cursor = 0;
  let matched = false;

  while (match) {
    const start = match.index;
    const sep = match[3] ?? ":";
    const valStart = start + match[0].length;
    if (start < cursor) {
      COOKIE_HEADER_KEY_RE.lastIndex = cursor;
      match = COOKIE_HEADER_KEY_RE.exec(input);
      continue;
    }

    const qStart = detectLeadingQuotedStart(input, valStart);
    if (qStart) {
      const scanned = scanQuotedToken(input, valStart, qStart.quoteChar, qStart.prefixBackslashes);
      const trimmed = input.slice(scanned.innerStart, scanned.innerEnd).trim();
      if (!trimmed || trimmed === PLACEHOLDER || (!trimmed.includes("=") && BENIGN_COOKIE_PROSE_RE.test(trimmed))) {
        COOKIE_HEADER_KEY_RE.lastIndex = scanned.tokenEnd;
        match = COOKIE_HEADER_KEY_RE.exec(input);
        continue;
      }
      const openQuote = input.slice(valStart, scanned.innerStart);
      const closeQuote = scanned.closed ? input.slice(scanned.innerEnd, scanned.tokenEnd) : "";
      out += input.slice(cursor, valStart);
      out += `${openQuote}${PLACEHOLDER}${closeQuote}`;
      cursor = scanned.tokenEnd;
      matched = true;
      COOKIE_HEADER_KEY_RE.lastIndex = cursor;
      match = COOKIE_HEADER_KEY_RE.exec(input);
      continue;
    }

    // Unquoted cookie header value (e.g. `Cookie: session_id=abc; a=b` or `cookie=session_id=abc`).
    const isEqualsSep = sep.includes("=");
    let end = valStart;
    while (end < input.length) {
      const ch = input[end]!;
      if (ch === "\n" || ch === "\r" || ch === "'" || ch === '"') break;
      if (isEqualsSep && (ch === " " || ch === "\t")) {
        // After `cookie=`, continue across `; ` between pairs, but stop before unrelated trailing tokens.
        let prev = end - 1;
        while (prev >= valStart && (input[prev] === " " || input[prev] === "\t")) prev -= 1;
        if (prev < valStart || input[prev] !== ";") break;
      }
      end += 1;
    }
    const rawVal = input.slice(valStart, end).trimEnd();
    if (rawVal && rawVal !== PLACEHOLDER && rawVal.includes("=")) {
      out += input.slice(cursor, valStart);
      out += PLACEHOLDER;
      cursor = valStart + rawVal.length;
      matched = true;
      COOKIE_HEADER_KEY_RE.lastIndex = cursor;
      match = COOKIE_HEADER_KEY_RE.exec(input);
      continue;
    }

    COOKIE_HEADER_KEY_RE.lastIndex = valStart;
    match = COOKIE_HEADER_KEY_RE.exec(input);
  }

  out += input.slice(cursor);
  return { content: out, matched };
}

const CLI_SECRET_FLAG_PREFIX_RE =
  /(?<![A-Za-z0-9_-])(--(?:password|passwd|secret|token|api[-_]?key|access[-_]?token|auth[-_]?token|bearer[-_]?token|client[-_]?secret|private[-_]?key))([ \t]+|=)/gi;

const CLI_COOKIE_FLAG_PREFIX_RE = /(?<![A-Za-z0-9_-])(--cookie|-b)([ \t]+|=)/gi;

const CLI_CURL_USER_PREFIX_RE = /(?<![A-Za-z0-9_-])(-u(?:[ \t]*|=)|--user(?:[ \t]+|=))/g;

const MYSQL_SEGMENT_RE = /\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n;|&]*/gi;
const MYSQL_INLINE_PASS_PREFIX_RE = /(?<![A-Za-z0-9_-])(-p)(?!\[redacted\]|\s)/g;

/** Redact CLI secret flags (`--password`, `--cookie`/`-b`, `-u`/`--user`, `mysql -p`), including closed & unclosed quotes. */
function redactCliSecretFlags(input: string): { content: string; matched: boolean } {
  let output = input;
  let matched = false;

  const scanFlagValues = (
    text: string,
    prefixRe: RegExp,
    predicate: (rawValue: string, isQuoted: boolean, sep: string) => boolean,
    unquotedRe: RegExp,
    allowAuthScheme = false,
  ): { content: string; matched: boolean } => {
    prefixRe.lastIndex = 0;
    let match = prefixRe.exec(text);
    if (!match) return { content: text, matched: false };

    let out = "";
    let cursor = 0;
    let hit = false;
    while (match) {
      const start = match.index;
      const valStart = start + match[0].length;
      const sep = match[2] ?? "";
      if (start < cursor) {
        prefixRe.lastIndex = cursor;
        match = prefixRe.exec(text);
        continue;
      }
      if (valStart >= text.length || text.startsWith(PLACEHOLDER, valStart)) {
        prefixRe.lastIndex = valStart + (text.startsWith(PLACEHOLDER, valStart) ? PLACEHOLDER.length : 0);
        match = prefixRe.exec(text);
        continue;
      }

      const qStart = detectLeadingQuotedStart(text, valStart);
      if (qStart) {
        const scanned = scanQuotedToken(text, valStart, qStart.quoteChar, qStart.prefixBackslashes);
        const inner = text.slice(scanned.innerStart, scanned.innerEnd);
        if (inner.trim() && inner.trim() !== PLACEHOLDER && predicate(inner, true, sep)) {
          out += text.slice(cursor, valStart);
          if (qStart.prefixBackslashes > 0) {
            const openQuote = text.slice(valStart, scanned.innerStart);
            const closeQuote = scanned.closed ? text.slice(scanned.innerEnd, scanned.tokenEnd) : "";
            out += `${openQuote}${PLACEHOLDER}${closeQuote}`;
          } else {
            out += PLACEHOLDER;
          }
          cursor = scanned.tokenEnd;
          hit = true;
          prefixRe.lastIndex = cursor;
          match = prefixRe.exec(text);
          continue;
        }
        prefixRe.lastIndex = scanned.tokenEnd;
        match = prefixRe.exec(text);
        continue;
      }

      // Unquoted `<auth-scheme> <secret>` after a secret CLI flag (e.g. `--token Bearer SecretToken99`):
      // preserve the scheme word and redact the actual credential.
      if (allowAuthScheme) {
        const authScheme = SECRET_VALUE_AUTH_SCHEME_PREFIX_RE.exec(text.slice(valStart));
        if (authScheme) {
          const credStart = valStart + authScheme[0].length;
          if (text.startsWith(PLACEHOLDER, credStart)) {
            prefixRe.lastIndex = credStart + PLACEHOLDER.length;
            match = prefixRe.exec(text);
            continue;
          }
          const credQuote = detectLeadingQuotedStart(text, credStart);
          if (credQuote) {
            const scanned = scanQuotedToken(text, credStart, credQuote.quoteChar, credQuote.prefixBackslashes);
            const inner = text.slice(scanned.innerStart, scanned.innerEnd);
            if (inner.trim() && inner.trim() !== PLACEHOLDER) {
              out += text.slice(cursor, credStart);
              if (credQuote.prefixBackslashes > 0) {
                const openQuote = text.slice(credStart, scanned.innerStart);
                const closeQuote = scanned.closed ? text.slice(scanned.innerEnd, scanned.tokenEnd) : "";
                out += `${openQuote}${PLACEHOLDER}${closeQuote}`;
              } else {
                out += PLACEHOLDER;
              }
              cursor = scanned.tokenEnd;
              hit = true;
              prefixRe.lastIndex = cursor;
              match = prefixRe.exec(text);
              continue;
            }
          } else {
            const credScalar = unquotedRe.exec(text.slice(credStart));
            if (credScalar && credScalar[0] && !credScalar[0].startsWith(PLACEHOLDER) && !credScalar[0].startsWith("-")) {
              out += text.slice(cursor, credStart);
              out += PLACEHOLDER;
              cursor = credStart + credScalar[0].length;
              hit = true;
              prefixRe.lastIndex = cursor;
              match = prefixRe.exec(text);
              continue;
            }
          }
        }
      }

      const scalar = unquotedRe.exec(text.slice(valStart));
      if (scalar && scalar[0] && !scalar[0].startsWith(PLACEHOLDER) && predicate(scalar[0], false, sep)) {
        out += text.slice(cursor, valStart);
        out += PLACEHOLDER;
        cursor = valStart + scalar[0].length;
        hit = true;
        prefixRe.lastIndex = cursor;
        match = prefixRe.exec(text);
        continue;
      }

      prefixRe.lastIndex = valStart;
      match = prefixRe.exec(text);
    }

    out += text.slice(cursor);
    return { content: out, matched: hit };
  };

  // 1. `--password`, `--api-key`, `--token`, etc. (spaced or `=`, closed/multiline/escaped/unclosed quotes, `<scheme> <secret>`, or unquoted scalar allowing commas).
  const stdFlags = scanFlagValues(
    output,
    CLI_SECRET_FLAG_PREFIX_RE,
    (val, isQuoted, sep) => isQuoted || sep === "=" || !val.startsWith("-"),
    UNQUOTED_SECRET_SCALAR_RE,
    true,
  );
  if (stdFlags.matched) {
    matched = true;
    output = stdFlags.content;
  }

  // 2. `--cookie` / `-b` when value carries `k=v` cookie data (avoids false positives on `--cookie cookies.txt` and `git checkout -b branch`).
  const cookieFlags = scanFlagValues(
    output,
    CLI_COOKIE_FLAG_PREFIX_RE,
    (val) => val.includes("="),
    /^[^\s;}\]"'\n]+/,
  );
  if (cookieFlags.matched) {
    matched = true;
    output = cookieFlags.content;
  }

  // 3. `-u` / `--user` (spaced, `=`, or attached `-uadmin:pass` / `-u"admin:pass"`), requiring `user:pass` syntax and allowing commas.
  const userFlags = scanFlagValues(
    output,
    CLI_CURL_USER_PREFIX_RE,
    (val) => {
      const colonIdx = val.indexOf(":");
      return colonIdx > 0 && colonIdx < val.length - 1;
    },
    /^[^\s;}\]"'\n:]+:[^\s;}\]"'\n]+/,
  );
  if (userFlags.matched) {
    matched = true;
    output = userFlags.content;
  }

  // 4. `mysql -p<pass>` (including closed, escaped, or unclosed quotes and unquoted values with commas).
  MYSQL_SEGMENT_RE.lastIndex = 0;
  if (MYSQL_SEGMENT_RE.test(output)) {
    MYSQL_SEGMENT_RE.lastIndex = 0;
    output = output.replace(MYSQL_SEGMENT_RE, (segment) => {
      const res = scanFlagValues(segment, MYSQL_INLINE_PASS_PREFIX_RE, () => true, /^[^\s;}\]"'\n]+/);
      if (res.matched) matched = true;
      return res.content;
    });
  }

  return { content: output, matched };
}

// Match URL credentials greedily up to the LAST `@` inside the authority segment (before `/`, `?`, `#`, whitespace, or delimiters).
// Allow empty usernames (`redis://:secret@host`) for any scheme and allow `,` inside the password segment (after `:`) while keeping it excluded from usernames and token-only URLs.
const URL_USERPASS_RE =
  /\b([a-z][a-z0-9+.-]*:\/\/)(?!:?\[redacted\]@)[^\s/?#@:'"()[\]{}>,;]*:[^\s/?#'"()[\]{}>;]+@/gi;
const HTTPS_TOKEN_URL_RE = /\b(https?:\/\/)(?!\[redacted\]@)[^\s/?#'"()[\]{}>,;]+@/gi;

export function redactSecrets(content: string): RedactionResult {
  const matched: string[] = [];
  let output = content;

  // 1. Private key blocks (complete and truncated PEM, PGP, SSH2).
  const keyBlocks = redactPrivateKeyBlocks(output);
  if (keyBlocks.matched) {
    matched.push("private_key");
    output = keyBlocks.content;
  }

  // 2. Provider token prefixes & JWTs.
  for (const rule of PREFIX_RULES) {
    rule.pattern.lastIndex = 0;
    if (!rule.pattern.test(output)) continue;
    matched.push(rule.name);
    rule.pattern.lastIndex = 0;
    output = output.replace(rule.pattern, rule.replacement);
  }

  // 3. Authorization / Proxy-Authorization and Cookie / Set-Cookie headers.
  const authHeaders = redactAuthorizationHeaders(output);
  if (authHeaders.matched) {
    matched.push("authorization_header");
    output = authHeaders.content;
  }
  const cookieHeaders = redactCookieHeaders(output);
  if (cookieHeaders.matched) {
    matched.push("cookie_header");
    output = cookieHeaders.content;
  }

  // 4. Secret-named key assignments (including escaped quotes, multiline, unclosed, & nested/unbalanced JSON).
  const assignments = redactSecretAssignments(output);
  if (assignments.matched) {
    matched.push("secret_assignment");
    output = assignments.content;
  }

  // 5. CLI secret flags (`--password`, `--cookie`/`-b`, `-u`/`--user`, `mysql -p`).
  const cliFlags = redactCliSecretFlags(output);
  if (cliFlags.matched) {
    matched.push("cli_secret_flag");
    output = cliFlags.content;
  }

  // 6. URL credentials (`scheme://user:pass@host` allowing colons and `@` in pass, and `https://token@host`).
  let urlMatched = false;
  URL_USERPASS_RE.lastIndex = 0;
  if (URL_USERPASS_RE.test(output)) {
    urlMatched = true;
    URL_USERPASS_RE.lastIndex = 0;
    output = output.replace(URL_USERPASS_RE, `$1${PLACEHOLDER}@`);
  }
  HTTPS_TOKEN_URL_RE.lastIndex = 0;
  if (HTTPS_TOKEN_URL_RE.test(output)) {
    urlMatched = true;
    HTTPS_TOKEN_URL_RE.lastIndex = 0;
    output = output.replace(HTTPS_TOKEN_URL_RE, `$1${PLACEHOLDER}@`);
  }
  if (urlMatched) {
    matched.push("url_credentials");
  }

  return { content: output, matched };
}

/**
 * Recursively redact secrets in structured objects/arrays (e.g. debug event logs and tool arguments).
 * Redacts values under secret-like, Authorization, or Cookie keys even when nested objects/arrays or numbers.
 */
export function redactValueDeep(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") {
    return redactSecrets(value).content;
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) return "[circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValueDeep(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const safeKey = redactSecrets(key).content;
    if (/^(?:proxy[-_]?authorization|authorization)$/i.test(key)) {
      if (typeof item === "string") {
        const redacted = formatRedactedAuthHeaderValue(item);
        out[safeKey] = redacted ?? item;
      } else {
        out[safeKey] = PLACEHOLDER;
      }
      continue;
    }
    if (/^(?:set[-_]?cookie|cookie)$/i.test(key)) {
      if (typeof item === "string" && (!item.trim() || item.trim() === PLACEHOLDER)) {
        out[safeKey] = item;
      } else {
        out[safeKey] = PLACEHOLDER;
      }
      continue;
    }

    let serialized: string;
    try {
      serialized = typeof item === "string" ? JSON.stringify(item) : JSON.stringify(item);
    } catch {
      serialized = String(item);
    }
    if (item !== undefined && item !== null && shouldRedactSecretAssignment(key, serialized)) {
      out[safeKey] = PLACEHOLDER;
      continue;
    }
    out[safeKey] = redactValueDeep(item, seen);
  }
  return out;
}
