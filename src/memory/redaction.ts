/**
 * Credential scrubbing for memory input and output.
 *
 * Flush reads raw conversation: user messages, assistant text, and tool results. Any of those can
 * carry a token, key, or `.env` line, and unlike a transcript a memory document is durable and is
 * re-injected into every later session. Redaction runs on the way in so secrets are never sent to
 * the extraction model, and again on the way out so a model that reconstructs one cannot persist it.
 *
 * This is a mitigation, not a guarantee: it recognizes common shapes, not every secret.
 */

export interface RedactionResult {
  content: string;
  /** Rule names that matched, for auditing. Never contains the matched text itself. */
  matched: string[];
}

interface Rule {
  name: string;
  pattern: RegExp;
  replacement: string;
}

const PLACEHOLDER = "[redacted]";

const RULES: Rule[] = [
  // Provider key formats.
  { name: "openai_key", pattern: /\bsk-[A-Za-z0-9_-]{16,}/g, replacement: PLACEHOLDER },
  { name: "anthropic_key", pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}/g, replacement: PLACEHOLDER },
  { name: "github_token", pattern: /\bgh[pousr]_[A-Za-z0-9]{16,}/g, replacement: PLACEHOLDER },
  { name: "slack_token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, replacement: PLACEHOLDER },
  { name: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: PLACEHOLDER },
  { name: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g, replacement: PLACEHOLDER },
  { name: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replacement: PLACEHOLDER },
  // PEM private key blocks, including the body.
  {
    name: "private_key",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: PLACEHOLDER,
  },
  // Authorization headers.
  { name: "authorization_header", pattern: /\b(authorization\s*:\s*)(bearer|basic|token)\s+\S+/gi, replacement: `$1$2 ${PLACEHOLDER}` },
  // Assignments whose name marks the value as secret: KEY=..., "token": "...", password: ...
  {
    name: "secret_assignment",
    pattern: /\b([A-Za-z0-9_.-]*(?:api[_-]?key|secret|token|password|passwd|credential|private[_-]?key|access[_-]?key)[A-Za-z0-9_.-]*)(\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}\n]+)/gi,
    replacement: `$1$2${PLACEHOLDER}`,
  },
  // Connection strings carrying inline credentials.
  { name: "url_credentials", pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s:/@]+:[^\s:/@]+@/gi, replacement: `$1${PLACEHOLDER}@` },
];

export function redactSecrets(content: string): RedactionResult {
  const matched: string[] = [];
  let output = content;
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    if (!rule.pattern.test(output)) continue;
    matched.push(rule.name);
    rule.pattern.lastIndex = 0;
    output = output.replace(rule.pattern, rule.replacement);
  }
  return { content: output, matched };
}
