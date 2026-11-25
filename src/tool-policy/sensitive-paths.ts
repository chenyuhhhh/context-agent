import { closeSync, constants as fsConstants, type Dirent, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { isPathInside, resolveSymlinksWithinRoot } from "./path-resolution.js";

/**
 * Single source of truth for sensitive/credential path classification across host file tools
 * (`read`, `grep`, `find`, `ls`, `edit`, `write`), guarded-mode shell checks, WorktreeManager
 * symlink validation, evidence/measurement helpers, and Bubblewrap kernel sandbox secret masking.
 *
 * Classification rule:
 * 1. Exact credential/key directories (`.ssh`, `.aws`, `.gnupg`, `.kube`) at any depth.
 * 2. `.env`, `.env.<...>`, `.env_<...>`, `.env-<...>`, `*.env`, `.envrc`, `.envrc.<...>`,
 *    `.envrc_<...>`, `.envrc-<...>` (including multi-dot and backup names), exempt ONLY when the
 *    template token (`example`, `sample`, `template`, `dist`) is explicit with no trailing backup
 *    suffix (`~`, `.bak`, etc.).
 * 3. Exact secret config files (`.htpasswd`, `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`,
 *    `auth.json`, `tokens.json`) and multi-segment `.docker/config.json` (keeping `.docker/Dockerfile`
 *    readable), including backup/copy suffixes.
 * 4. Key-store extensions (`*.p12`, `*.pfx`, `*.p8`, `*.jks`, `*.keystore`, `*.kdbx`, `*.ppk`),
 *    SSH private key stems (`id_rsa`, `id_ed25519`, `id_ecdsa`, `id_dsa` with optional prefixes/suffixes),
 *    structured key/credential stems (`*private*key*`, `*secret*key*`, `*credential*`,
 *    `api_key`/`api-key`/`apikey`), and `secret`/`secrets` data files (`secret.yaml`, `secrets.prod.yaml`).
 * 5. Content-inspected files (when inspecting real regular files on disk up to 256 KiB via
 *    non-blocking `O_NOFOLLOW | O_NONBLOCK` + `fstat` regular-file verification):
 *    - `*.key`: sensitive by default UNLESS its content is clearly a public key or certificate
 *      (with no private key block).
 *    - `*.pem`, `*.crt`, `*.asc`: sensitive when the scanned prefix contains a PEM or PGP private
 *      key block (`PRIVATE KEY-----` or `-----BEGIN PGP PRIVATE KEY BLOCK-----`).
 *    - Service-account style JSON: sensitive when content contains a non-empty `"private_key"` field.
 */

export const ENV_ALLOWED_SUFFIXES = ["example", "sample", "template", "dist"] as const;

const TEMPLATE_TOKENS = new Set<string>(ENV_ALLOWED_SUFFIXES);

/** Directory segments whose entire subtrees hold credentials/keys (case-insensitive, any depth). */
export const SENSITIVE_DIR_SEGMENTS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
] as const;

const SENSITIVE_DIR_SET = new Set<string>(SENSITIVE_DIR_SEGMENTS);

/** Exact secret filenames (case-insensitive, any depth). */
export const SENSITIVE_EXACT_FILE_SEGMENTS = [
  ".env",
  ".envrc",
  ".htpasswd",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".git-credentials",
  "auth.json",
  "tokens.json",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
] as const;

const DOT_SECRET_CONFIG_FILES = [".htpasswd", ".npmrc", ".netrc", ".pypirc", ".git-credentials"] as const;

/** Exact path segments (files or directories) that are sensitive at any depth (case-insensitive). */
export const SENSITIVE_EXACT_SEGMENTS = [
  ...SENSITIVE_DIR_SEGMENTS,
  ...SENSITIVE_EXACT_FILE_SEGMENTS,
  "credential",
  "credentials",
] as const;

/** Multi-segment relative paths that are sensitive at any depth (case-insensitive). */
export const SENSITIVE_RELATIVE_PATHS = [
  ".docker/config.json",
] as const;

/**
 * Multi-segment sensitive rules derived directly from `SENSITIVE_RELATIVE_PATHS` so host read
 * policy and Bubblewrap symlink inspection share a single definition and cannot drift.
 */
const MULTI_SEGMENT_SENSITIVE_RULES: ReadonlyArray<{ parent: string; childBase: string }> =
  SENSITIVE_RELATIVE_PATHS.map((rel) => {
    const [parent, childBase] = rel.toLowerCase().split("/");
    return { parent: parent!, childBase: childBase! };
  });

const MULTI_SEGMENT_PREFIX_SET = new Set<string>(MULTI_SEGMENT_SENSITIVE_RULES.map((rule) => rule.parent));

/** Returns `true` when `segment` is the directory prefix of a multi-segment sensitive rule (e.g. `.docker`). */
export function isMultiSegmentSensitivePrefix(segment: string): boolean {
  return MULTI_SEGMENT_PREFIX_SET.has(segment.toLowerCase());
}

/** Key-store / encrypted-key extensions sensitive unconditionally by extension (subject to explicit template exemption). */
export const SENSITIVE_KEYSTORE_EXTENSIONS = [
  "p12",
  "pfx",
  "p8",
  "jks",
  "keystore",
  "kdbx",
  "ppk",
] as const;

const SENSITIVE_KEYSTORE_EXT_SET = new Set<string>(SENSITIVE_KEYSTORE_EXTENSIONS);

/**
 * File extensions associated with key material, certificates, or serialized credential/config data.
 * Ordinary source code extensions (`.ts`, `.js`, `.py`, `.go`, `.rs`, `.md`, `.pub`, etc.) are
 * excluded so source files with `key`, `secret`, `private`, or `credentials` in their names stay readable.
 */
export const SENSITIVE_DATA_EXTENSIONS = [
  "pem",
  "key",
  "crt",
  "p8",
  "p12",
  "pfx",
  "der",
  "jks",
  "keystore",
  "jwk",
  "ppk",
  "gpg",
  "asc",
  "kdbx",
  "json",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "properties",
  "xml",
  "txt",
  "secret",
  "env",
] as const;

const SENSITIVE_DATA_EXT_SET = new Set<string>(SENSITIVE_DATA_EXTENSIONS);

/** Trailing backup/copy extensions peeled before classifying the underlying filename. */
export const SENSITIVE_BACKUP_EXTENSIONS = [
  "bak",
  "backup",
  "old",
  "orig",
  "tmp",
  "save",
  "swp",
  "swo",
  "copy",
] as const;

const SENSITIVE_BACKUP_EXT_SET = new Set<string>(SENSITIVE_BACKUP_EXTENSIONS);

/** Wildcard stem patterns (case-insensitive) sensitive when extensionless or carrying a data/key extension. */
export const SENSITIVE_WILDCARD_SEGMENTS = [
  "*private*key",
  "*secret*key",
] as const;

/** Home-directory credential & agent-state directories masked by Bubblewrap in addition to workspace traversal. */
export const DEFAULT_SENSITIVE_HOME_DIRS = [
  ...SENSITIVE_DIR_SEGMENTS,
  ".docker",
  ".azure",
  ".pi",
  ".claude",
  ".codex",
  ".gemini",
  ".t3",
  ".config/gh",
  ".config/gcloud",
  ".config/context-agent",
  ".local/share/context-agent",
] as const;

/** Home-directory credential & shell-history files masked by Bubblewrap in addition to workspace traversal. */
export const DEFAULT_SENSITIVE_HOME_FILES = [
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".config/git/credentials",
  ".pgpass",
  ".my.cnf",
  ".cargo/credentials",
  ".cargo/credentials.toml",
  ".vault-token",
  ".pi/agent/auth.json",
  ".bash_history",
  ".zsh_history",
  ".sh_history",
  ".history",
  ".local/share/fish/fish_history",
  ".python_history",
  ".node_repl_history",
  ".psql_history",
  ".mysql_history",
  ".lesshst",
] as const;

/** Generous wall-clock limit for the unbounded workspace sensitive-path walk before failing closed. */
export const DEFAULT_MAX_SECRET_SCAN_MS = 10_000;
/** Default mask ceiling below Bubblewrap's hardcoded 9000-arg limit before refusing launch fail-closed. */
export const DEFAULT_MAX_SECRET_MASK_PATHS = 2_000;
/** Default entry bound for scanning inside `.git` directories (outside `objects/`). */
export const DEFAULT_MAX_GIT_SENSITIVE_SCAN_ENTRIES = 20_000;

const SSH_KEY_STEM_RE = /(?:^|[._-])id_(?:rsa|ed25519|ecdsa|dsa)(?:$|[._-])/;
const KEY_OR_CRED_STEM_RE = /(?:private.*key|secret.*key|credentials?|(?:^|[._-])api[_-]?keys?(?:$|[._-]))/;
const SECRETS_STEM_RE = /(?:^|[._-])secrets?(?:$|[._-])/;

const CONTENT_KEY_EXTENSIONS = new Set(["pem", "key", "crt", "asc"]);
const SERVICE_ACCOUNT_JSON_STEM_RE =
  /(?:^|[._-])(?:service[_.-]?account|gcp|gcloud|google|firebase|adminsdk|adc|sa)(?:$|[._-])/;
const SKIPPED_JSON_FILENAMES = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "jsconfig.json",
  "composer.json",
]);
const JSON_PRIVATE_KEY_FIELD_RE = /"private_key"\s*:\s*"[^"]+"/;
const JSON_SERVICE_ACCOUNT_TYPE_RE = /"type"\s*:\s*"service_account"/;
const PRIVATE_KEY_MARKERS = [
  "PRIVATE KEY-----",
  "-----BEGIN PGP PRIVATE KEY BLOCK-----",
] as const;
const PUBLIC_KEY_OR_CERT_MARKERS = [
  "-----BEGIN PUBLIC KEY-----",
  "-----BEGIN RSA PUBLIC KEY-----",
  "-----BEGIN EC PUBLIC KEY-----",
  "-----BEGIN PGP PUBLIC KEY BLOCK-----",
  "-----BEGIN CERTIFICATE-----",
  "-----BEGIN TRUSTED CERTIFICATE-----",
  "-----BEGIN X509 CERTIFICATE-----",
  "-----BEGIN CERTIFICATE REQUEST-----",
  "-----BEGIN NEW CERTIFICATE REQUEST-----",
] as const;
const OPENSSH_PUBLIC_KEY_LINE_RE =
  /^(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)\s+[A-Za-z0-9+/=]+(?:\s+[^\r\n]*)?$/;
const AGE_PUBLIC_KEY_LINE_RE = /^age1[02-9ac-hj-np-z]{58}$/;
/** Fixed 256 KiB prefix cap for `.pem`/`.crt`/`.asc`/`.key`/JSON content inspection. */
export const CONTENT_KEY_INSPECT_BYTES = 256 * 1024;
export const CONTENT_JSON_INSPECT_BYTES = 256 * 1024;

const JSON_PRIVATE_KEY_NEEDLE = Buffer.from('"private_key"', "latin1");
const PRIVATE_KEY_MARKER_BUFFERS = PRIVATE_KEY_MARKERS.map((marker) => Buffer.from(marker, "latin1"));
const CONTENT_INSPECT_SCRATCH = Buffer.allocUnsafe(Math.max(CONTENT_KEY_INSPECT_BYTES, CONTENT_JSON_INSPECT_BYTES));
const MIN_SERVICE_ACCOUNT_JSON_BYTES = 17; // `"private_key":"x"`

function containsPrivateKeyMarker(text: string): boolean {
  return PRIVATE_KEY_MARKERS.some((marker) => text.includes(marker));
}

function bufferContainsPrivateKeyMarker(buf: Buffer): boolean {
  return PRIVATE_KEY_MARKER_BUFFERS.some((needle) => buf.includes(needle));
}

function isClearlyPublicKeyOrCert(text: string): boolean {
  if (!text.trim()) return false;
  if (containsPrivateKeyMarker(text) || /PRIVATE\s+KEY/i.test(text) || /AGE-SECRET-KEY-/i.test(text)) {
    return false;
  }
  if (PUBLIC_KEY_OR_CERT_MARKERS.some((marker) => text.includes(marker))) {
    return true;
  }
  const meaningfulLines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  if (meaningfulLines.length === 0) return false;
  return meaningfulLines.every(
    (line) => OPENSSH_PUBLIC_KEY_LINE_RE.test(line) || AGE_PUBLIC_KEY_LINE_RE.test(line),
  );
}

export class SensitivePathScanError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SensitivePathScanError";
  }
}

/** Returns `true` when `segment` is a sensitive directory name (`.ssh`, `.aws`, `.gnupg`, `.kube`). */
export function isSensitiveDirectoryName(segment: string): boolean {
  return SENSITIVE_DIR_SET.has(segment.toLowerCase());
}

function stripBackupSuffixes(lowerSegment: string): { base: string; hadBackupSuffix: boolean } {
  let current = lowerSegment;
  let hadBackupSuffix = false;
  while (current.endsWith("~")) {
    current = current.slice(0, -1);
    hadBackupSuffix = true;
  }
  const hasLeadingDot = current.startsWith(".");
  const body = hasLeadingDot ? current.slice(1) : current;
  const parts = body.split(".");
  while (parts.length > 1 && SENSITIVE_BACKUP_EXT_SET.has(parts[parts.length - 1]!)) {
    parts.pop();
    hadBackupSuffix = true;
  }
  const base = (hasLeadingDot ? "." : "") + parts.join(".");
  return { base, hadBackupSuffix };
}

function parseNormalizedSegmentLower(lowerSegment: string): {
  base: string;
  hadBackupSuffix: boolean;
  parts: string[];
  isExplicitTemplate: boolean;
  isExtensionless: boolean;
  ext: string;
  hasDataExt: boolean;
  stem: string;
} | undefined {
  if (!lowerSegment) return undefined;
  const { base, hadBackupSuffix } = stripBackupSuffixes(lowerSegment);
  if (!base || base === ".") return undefined;
  const body = base.startsWith(".") ? base.slice(1) : base;
  const parts = body.split(".").filter((p) => p.length > 0);
  if (parts.length === 0) return undefined;

  const lastPart = parts[parts.length - 1]!;
  const penultimatePart = parts.length >= 3 ? parts[parts.length - 2] : undefined;
  const isExtensionless = parts.length === 1;
  const ext = isExtensionless ? "" : lastPart;
  const hasDataExt = !isExtensionless && SENSITIVE_DATA_EXT_SET.has(ext);
  const stem = isExtensionless ? parts[0]! : parts.slice(0, -1).join(".");

  const isExplicitTemplate =
    !hadBackupSuffix &&
    parts.length >= 2 &&
    (TEMPLATE_TOKENS.has(lastPart) ||
      (penultimatePart !== undefined &&
        TEMPLATE_TOKENS.has(penultimatePart) &&
        SENSITIVE_DATA_EXT_SET.has(lastPart)) ||
      (ext === "env" && parts.length === 2 && TEMPLATE_TOKENS.has(parts[0]!)));

  return { base, hadBackupSuffix, parts, isExplicitTemplate, isExtensionless, ext, hasDataExt, stem };
}

function classifySegmentLower(lower: string): boolean {
  if (!lower) return false;
  const firstCode = lower.charCodeAt(0);
  const lastCode = lower.charCodeAt(lower.length - 1);

  if (firstCode === 46 /* '.' */) {
    // 1. Exact sensitive directory names (`.ssh`, `.aws`, `.gnupg`, `.kube`).
    if (SENSITIVE_DIR_SET.has(lower)) return true;

    const hadTilde = lastCode === 126 /* '~' */;
    const withoutTilde = hadTilde ? lower.replace(/~+$/, "") : lower;

    // 2. `.env`, `.env.<...>`, `.env_<...>`, `.env-<...>`, `.envrc`, `.envrc.<...>`, `.envrc_<...>`, `.envrc-<...>`.
    for (const envName of [".env", ".envrc"] as const) {
      if (withoutTilde === envName) return true;
      if (
        withoutTilde.startsWith(`${envName}.`) ||
        withoutTilde.startsWith(`${envName}_`) ||
        withoutTilde.startsWith(`${envName}-`)
      ) {
        const rest = withoutTilde.slice(envName.length + 1);
        const suffixParts = rest.split(/[._-]+/).filter(Boolean);
        const lastSuffix = suffixParts[suffixParts.length - 1];
        if (!hadTilde && lastSuffix && TEMPLATE_TOKENS.has(lastSuffix)) {
          return false;
        }
        return true;
      }
    }

    // 3. Exact dot-config secret files (`.htpasswd`, `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`) + suffixes.
    for (const dotSecret of DOT_SECRET_CONFIG_FILES) {
      if (withoutTilde === dotSecret) return true;
      if (withoutTilde.startsWith(`${dotSecret}.`)) {
        const suffixParts = withoutTilde.slice(dotSecret.length + 1).split(".").filter(Boolean);
        const lastSuffix = suffixParts[suffixParts.length - 1];
        if (!hadTilde && lastSuffix && TEMPLATE_TOKENS.has(lastSuffix)) {
          return false;
        }
        return true;
      }
    }
  } else if (lastCode !== 126 /* '~' */) {
    // Fast path for non-dot names with a non-data, non-backup final extension (e.g. `.ts`, `.js`, `.md`, `.map`):
    // rules 4-8 only match extensionless names or names whose effective extension is in `SENSITIVE_DATA_EXT_SET`.
    const lastDot = lower.lastIndexOf(".");
    if (lastDot > 0 && lastDot < lower.length - 1) {
      const tailExt = lower.slice(lastDot + 1);
      if (!SENSITIVE_DATA_EXT_SET.has(tailExt) && !SENSITIVE_BACKUP_EXT_SET.has(tailExt)) {
        return false;
      }
    }
  }

  // 4. Peel trailing backup extensions (`.bak`, `.old`, `.orig`, `.tmp`, `~`, etc.) for remaining rules.
  const parsed = parseNormalizedSegmentLower(lower);
  if (!parsed) return false;
  const { base, isExplicitTemplate, isExtensionless, ext, hasDataExt, stem } = parsed;

  // Exact `auth.json` and `tokens.json` (including `.bak`, `~`, etc.).
  if (base === "auth.json" || base === "tokens.json") return true;

  // Explicit template token exempts when no backup suffix is attached.
  if (isExplicitTemplate) {
    return false;
  }

  if (!isExtensionless && !hasDataExt) {
    return false;
  }

  // 5. SSH private key names (`id_rsa`, `id_ed25519`, `id_ecdsa`, `id_dsa` with optional prefix/suffix).
  // Keeps `id_rsa.pub` and source files like `id_rsa.ts` readable.
  if (SSH_KEY_STEM_RE.test(stem)) {
    return true;
  }

  // 6. Structured key & credential stems (`*private*key*`, `*secret*key*`, `*credential*`, `api_key`/`api-key`/`apikey`).
  if (KEY_OR_CRED_STEM_RE.test(stem)) {
    return true;
  }

  // 7. `secret.<...>.<dataExt>` and `secrets.<...>.<dataExt>` (e.g. `secret.yaml`, `secret.json`,
  // `secrets.prod.json`, `secrets.yaml.bak`). Requires a data extension so ordinary directories
  // and source files (`src/secret.ts`, `src/secrets/redactor.ts`, `src/secrets.ts`) stay readable.
  if (hasDataExt && SECRETS_STEM_RE.test(stem)) {
    return true;
  }

  // 8. Standalone `.env` extension (`prod.env`, `local.env`) and key-store extensions
  // (`*.p12`, `*.pfx`, `*.p8`, `*.jks`, `*.keystore`, `*.kdbx`, `*.ppk`).
  // Note: `*.pem`, `*.key`, `*.crt`, and service-account JSON are content-inspected on disk via
  // `isFileContentSensitive` so public certs, test fixtures, and non-key JSON remain readable.
  if (ext === "env" || SENSITIVE_KEYSTORE_EXT_SET.has(ext)) {
    return true;
  }

  return false;
}

function classifySegment(rawSegment: string): boolean {
  if (!rawSegment) return false;
  return classifySegmentLower(rawSegment.toLowerCase());
}

/**
 * Classify a single child entry given its already-verified non-sensitive parent directory name
 * (lowercased). Equivalent to `isSensitiveRelativePath(parentRel + "/" + name)` in O(1) depth work.
 */
function classifyChildSegment(parentNameLower: string, nameLower: string): boolean {
  if (classifySegmentLower(nameLower)) return true;
  if (parentNameLower && MULTI_SEGMENT_PREFIX_SET.has(parentNameLower)) {
    const { base } = stripBackupSuffixes(nameLower);
    for (const rule of MULTI_SEGMENT_SENSITIVE_RULES) {
      if (parentNameLower === rule.parent && base === rule.childBase) {
        return true;
      }
    }
  }
  return false;
}

function readFilePrefixBuffer(
  filePath: string,
  maxBytes: number,
  options: { knownRegularFile?: boolean; minBytes?: number } = {},
): { ok: true; buf: Buffer; truncated: boolean; skippedSmall?: boolean } | { ok: false; code?: string } {
  // Refuse non-regular files before opening when caller has not already verified DT_REG via Dirent,
  // so device nodes / FIFOs / sockets are never opened by standalone content checks.
  if (!options.knownRegularFile) {
    try {
      const preStat = lstatSync(filePath);
      if (!preStat.isFile()) {
        return { ok: false, code: "ENOTREG" };
      }
    } catch (error) {
      return { ok: false, code: (error as NodeJS.ErrnoException).code };
    }
  }

  let fd: number | undefined;
  try {
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      return { ok: false, code: "ENOTREG" };
    }
    const fileSize = Number(fdStat.size);
    if (options.minBytes !== undefined && fileSize < options.minBytes) {
      return { ok: true, buf: CONTENT_INSPECT_SCRATCH.subarray(0, 0), truncated: false, skippedSmall: true };
    }
    const toRead = Math.min(maxBytes, Math.max(0, fileSize));
    if (toRead === 0) {
      return { ok: true, buf: CONTENT_INSPECT_SCRATCH.subarray(0, 0), truncated: fileSize > maxBytes };
    }
    let offset = 0;
    while (offset < toRead) {
      const bytesRead = readSync(fd, CONTENT_INSPECT_SCRATCH, offset, toRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return {
      ok: true,
      buf: CONTENT_INSPECT_SCRATCH.subarray(0, offset),
      truncated: fileSize > maxBytes,
    };
  } catch (error) {
    return { ok: false, code: (error as NodeJS.ErrnoException).code };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function isFileContentSensitiveInternal(
  filePath: string,
  fileName: string,
  knownRegularFile: boolean,
  lowerName?: string,
): boolean {
  const lower = lowerName ?? fileName.toLowerCase();
  if (!lower) return false;
  // Fast exit for filenames whose extension cannot resolve to `json` or `pem`/`key`/`crt`/`asc`.
  if (lower.charCodeAt(lower.length - 1) !== 126 /* '~' */) {
    const lastDot = lower.lastIndexOf(".");
    if (lastDot <= 0) return false;
    if (lastDot < lower.length - 1) {
      const tailExt = lower.slice(lastDot + 1);
      if (tailExt !== "json" && !CONTENT_KEY_EXTENSIONS.has(tailExt) && !SENSITIVE_BACKUP_EXT_SET.has(tailExt)) {
        return false;
      }
    }
  }

  const parsed = parseNormalizedSegmentLower(lower);
  if (!parsed || parsed.isExplicitTemplate || parsed.isExtensionless) return false;

  const { base, ext, stem } = parsed;
  if (CONTENT_KEY_EXTENSIONS.has(ext)) {
    const prefix = readFilePrefixBuffer(filePath, CONTENT_KEY_INSPECT_BYTES, { knownRegularFile });
    if (!prefix.ok) {
      if (ext === "key") {
        // Non-existent or non-regular files (FIFOs, devices, sockets, symlinks) are not masked
        // as regular key files (host tools refuse special files separately); unreadable regular
        // `.key` files fail closed as sensitive.
        if (
          prefix.code === "ENOENT" ||
          prefix.code === "ENOTDIR" ||
          prefix.code === "ENOTREG" ||
          prefix.code === "ELOOP"
        ) {
          return false;
        }
        return true;
      }
      return prefix.code === "EACCES" || prefix.code === "EPERM";
    }
    if (ext === "key") {
      if (prefix.truncated) return true;
      return !isClearlyPublicKeyOrCert(prefix.buf.toString("latin1"));
    }
    return bufferContainsPrivateKeyMarker(prefix.buf);
  }

  if (ext === "json") {
    if (SKIPPED_JSON_FILENAMES.has(base) || base.startsWith("tsconfig.")) {
      return false;
    }
    const isServiceAccountNamed = SERVICE_ACCOUNT_JSON_STEM_RE.test(stem);
    const prefix = readFilePrefixBuffer(filePath, CONTENT_JSON_INSPECT_BYTES, {
      knownRegularFile,
      minBytes: MIN_SERVICE_ACCOUNT_JSON_BYTES,
    });
    if (!prefix.ok) {
      return isServiceAccountNamed && (prefix.code === "EACCES" || prefix.code === "EPERM");
    }
    if (prefix.skippedSmall || !prefix.buf.includes(JSON_PRIVATE_KEY_NEEDLE)) {
      return false;
    }
    const text = prefix.buf.toString("latin1");
    if (!JSON_PRIVATE_KEY_FIELD_RE.test(text)) {
      return false;
    }
    if (isServiceAccountNamed) {
      return true;
    }
    return JSON_SERVICE_ACCOUNT_TYPE_RE.test(text) || containsPrivateKeyMarker(text);
  }

  return false;
}

/**
 * Content-based sensitivity inspection for regular files on disk (up to 256 KiB, non-blocking):
 * - `*.key`: sensitive by default UNLESS its content is clearly a public key or certificate
 *   (and fits within the inspection cap with no private key material).
 * - `*.pem`, `*.crt`, `*.asc`: sensitive when the scanned prefix contains a PEM or PGP private
 *   key block (`PRIVATE KEY-----` or `-----BEGIN PGP PRIVATE KEY BLOCK-----`).
 * - Service-account style JSON: sensitive when content contains a non-empty `"private_key"` field.
 */
export function isFileContentSensitive(filePath: string, fileName?: string): boolean {
  const name = fileName ?? path.basename(filePath);
  return isFileContentSensitiveInternal(filePath, name, false);
}

function classifyPathSegments(segments: readonly string[]): boolean {
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (classifySegment(seg)) return true;
    if (i > 0) {
      const prevLower = segments[i - 1]!.toLowerCase();
      const { base } = stripBackupSuffixes(seg.toLowerCase());
      for (const rule of MULTI_SEGMENT_SENSITIVE_RULES) {
        if (prevLower === rule.parent && base === rule.childBase) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Classify a workspace-relative path (POSIX or native separators) against ALL single-segment
 * and multi-segment sensitive-path rules.
 */
export function isSensitiveRelativePath(relPath: string): boolean {
  if (!relPath) return false;
  return classifyPathSegments(relPath.split(/[\\/]+/).filter(Boolean));
}

export interface WorkspacePathSensitivityDecision {
  inside: boolean;
  sensitive: boolean;
  real?: string;
}

/**
 * Single authoritative workspace sensitivity classifier shared by:
 * - Host `read` / `grep` / `find` / `ls` / `edit` / `write` (`GuardedToolPolicy.checkReadAccess`)
 * - Bubblewrap workspace sensitive-path masking (`collectWorkspaceSensitivePaths`)
 *
 * Resolves symlinks strictly within `realRoot` without ever statting outside `realRoot`, and
 * evaluates `isSensitiveRelativePath` on BOTH the lexical workspace-relative path and the
 * symlink-resolved workspace-relative path.
 */
export function evaluateWorkspacePathSensitivity(
  realRoot: string,
  lexicalPath: string,
  options: { aliasRoot?: string } = {},
): WorkspacePathSensitivityDecision {
  const normalizedRoot = path.resolve(realRoot);
  const normalizedAlias = options.aliasRoot ? path.resolve(options.aliasRoot) : undefined;
  const resolved = resolveSymlinksWithinRoot(normalizedRoot, lexicalPath, { aliasRoot: normalizedAlias });
  if (!resolved.inside) {
    return { inside: false, sensitive: false };
  }
  const relLexical =
    (normalizedAlias && isPathInside(normalizedAlias, lexicalPath)
      ? path.relative(normalizedAlias, lexicalPath)
      : undefined) ??
    (isPathInside(normalizedRoot, lexicalPath) ? path.relative(normalizedRoot, lexicalPath) : lexicalPath);
  const relReal = path.relative(normalizedRoot, resolved.real);
  const sensitive =
    isSensitiveRelativePath(relLexical) ||
    isSensitiveRelativePath(relReal) ||
    resolved.visitedRelativePaths.some((hopRel) => isSensitiveRelativePath(hopRel)) ||
    isFileContentSensitive(resolved.real);
  return { inside: true, sensitive, real: resolved.real };
}

/**
 * Returns `true` when `target` (a filesystem path or guarded-mode shell command string) matches
 * any sensitive credential or secret path rule.
 */
export function isSensitivePath(target: string): boolean {
  if (!target) return false;
  const rawSegments = target.split(/[\\/]+/).filter(Boolean);
  if (classifyPathSegments(rawSegments)) return true;

  // Also inspect whitespace/shell-delimited tokens so guarded-mode bash command checks
  // (e.g. `cat .env.local.bak` or `cat "sub/private_key.pem.bak"`) match the exact same rule.
  if (/[\s"'`;&|<>()=]/.test(target)) {
    const tokens = target.split(/[\s"'`;&|<>()=]+/).filter(Boolean);
    for (const token of tokens) {
      const tokenSegments = token.split(/[\\/]+/).filter(Boolean);
      if (classifyPathSegments(tokenSegments)) return true;
    }
  }
  return false;
}

/**
 * Returns `true` when any strict ancestor directory of `relativePath` is itself sensitive
 * (e.g. `sub/.ssh/id_rsa` -> `true`, whereas `sub/.ssh` -> `false` and `sub/.env` -> `false`).
 */
export function hasSensitiveDirectoryAncestor(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalized) return false;
  const parts = normalized.split("/");
  if (parts.length <= 1) return false;
  let prefix = "";
  for (let i = 0; i < parts.length - 1; i += 1) {
    prefix = prefix ? `${prefix}/${parts[i]}` : parts[i]!;
    if (isSensitivePath(prefix)) return true;
  }
  return false;
}

/**
 * Ripgrep `--iglob` exclusion patterns derived directly from unconditional sensitive rules.
 *
 * Placed AFTER any caller-supplied `--glob` so explicit globs like `.env` or `credentials.json`
 * cannot bypass them. Conditional and multi-dot rules (`.env.<suffix>` vs `.env.example`,
 * `private_key.pem.bak`, `secrets.yaml`, symlink targets) are additionally enforced per match via
 * `GuardedToolPolicy.checkReadAccess`.
 */
export function sensitiveRipgrepExcludeGlobs(): string[] {
  const globs: string[] = [];
  for (const dir of SENSITIVE_DIR_SEGMENTS) {
    globs.push(`!${dir}`, `!**/${dir}/**`);
  }
  for (const exact of [
    ".env",
    ".envrc",
    ".htpasswd",
    ".npmrc",
    ".netrc",
    ".pypirc",
    ".git-credentials",
    "auth.json",
    "tokens.json",
    "credential",
    "credentials",
  ]) {
    globs.push(`!${exact}`, `!**/${exact}/**`);
  }
  for (const rel of SENSITIVE_RELATIVE_PATHS) {
    globs.push(`!${rel}`, `!**/${rel}`);
  }
  return globs;
}

export interface WorkspaceSensitiveScanOptions {
  /** Generous wall-clock timeout in milliseconds; exceeding it throws `SensitivePathScanError`. */
  maxScanMs?: number;
  /** Maximum non-`objects/` entries inspected inside `.git` directories before failing closed. */
  maxGitScanEntries?: number;
  /**
   * When true, also collect every existing `.gitattributes` file anywhere in the workspace tree
   * during the same single pass (used when git filter/diff/merge drivers are configured).
   */
  collectGitAttributes?: boolean;
  /**
   * When true, also collect any existing `.gitmodules` or `.husky` entries anywhere in the tree
   * during the same single pass.
   */
  collectNestedGitProtected?: boolean;
  /**
   * When true, also collect every non-root `.git` entry (submodule gitfiles, nested repos)
   * encountered anywhere under the workspace root during the same single pass.
   */
  collectGitEntries?: boolean;
  /** Optional directory-reader override (primarily for tests simulating `DT_UNKNOWN` dirents). */
  readDir?: (dirPath: string) => readonly Dirent[];
}

export interface MaskedSymlinkRecord {
  linkPath: string;
  expectedTarget: string;
}

export interface SensitiveFileIdentity {
  path: string;
  dev: number;
  ino: number;
  nlink: number;
}

export interface WorkspaceGitEntry {
  path: string;
  kind: "dir" | "file" | "symlink";
}

export interface WorkspaceSensitiveScanResult {
  /** Real directories to mask with empty tmpfs. */
  directories: string[];
  /** Real regular files to mask with `/dev/null`. */
  files: string[];
  /** Symlinks whose resolved targets were masked (re-verified immediately before spawn). */
  maskedSymlinks: MaskedSymlinkRecord[];
  /** `(dev, ino)` keys (`"${dev}:${ino}"`) of every sensitive regular file discovered in the scan. */
  sensitiveFileInodes: ReadonlySet<string>;
  /** Sensitive regular files inside the workspace with `nlink > 1` (sandbox fails closed at launch). */
  hardlinkedSensitiveFiles: SensitiveFileIdentity[];
  /** Existing `.gitattributes` paths found anywhere in the tree (when `collectGitAttributes` is set). */
  gitAttributesFiles: string[];
  /** Existing nested `.gitmodules` / `.husky` paths found anywhere in the tree (when `collectNestedGitProtected` is set). */
  nestedProtectedPaths: Array<{ path: string; kind: "dir" | "file" }>;
  /** Existing non-root `.git` entries (submodule gitfiles, nested `.git` dirs/symlinks) found in the tree. */
  gitEntries: WorkspaceGitEntry[];
  visitedEntries: number;
  elapsedMs: number;
}

export interface WorkspaceSensitiveScanIndex {
  readonly realRoot: string;
  readonly scan: WorkspaceSensitiveScanResult;
  readonly maskedDirList: readonly string[];
  readonly maskedFileSet: ReadonlySet<string>;
  readonly sensitiveInodes: ReadonlySet<string>;
}

function resolveRealPathSafe(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

/**
 * Unbounded, single-pass, fail-closed workspace walk to locate every sensitive file and directory
 * (plus optional `.git` / `.gitattributes` / nested `.gitmodules` / `.husky` entries).
 *
 * Drives BOTH Bubblewrap masking and host `read`/`grep`/`find`/`ls` denials so they evaluate the
 * exact same computed set of real paths and sensitive `(dev, ino)` pairs.
 */
export function collectWorkspaceSensitivePaths(
  workspaceRoot: string,
  options: WorkspaceSensitiveScanOptions = {},
): WorkspaceSensitiveScanResult {
  const startMs = performance.now();
  const maxScanMs = options.maxScanMs ?? DEFAULT_MAX_SECRET_SCAN_MS;
  const maxGitScanEntries = options.maxGitScanEntries ?? DEFAULT_MAX_GIT_SENSITIVE_SCAN_ENTRIES;
  const collectGitAttributes = Boolean(options.collectGitAttributes);
  const collectNestedGitProtected = Boolean(options.collectNestedGitProtected);
  const collectGitEntries = Boolean(options.collectGitEntries);
  const readDir = options.readDir ?? ((dirPath: string) => readdirSync(dirPath, { withFileTypes: true }));

  const classifyDirentKind = (
    entry: Dirent,
    fullPath: string,
    failClosedOnStatError = true,
  ): "file" | "dir" | "symlink" | "other" => {
    if (entry.isFile()) return "file";
    if (entry.isDirectory()) return "dir";
    if (entry.isSymbolicLink()) return "symlink";
    if (entry.isFIFO() || entry.isSocket() || entry.isBlockDevice() || entry.isCharacterDevice()) {
      return "other";
    }
    // Fallback for filesystems returning DT_UNKNOWN (e.g. XFS ftype=0, FUSE, overlayfs, NFS, 9p).
    let st;
    try {
      st = lstatSync(fullPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || !failClosedOnStatError) return "other";
      throw new SensitivePathScanError(
        `Workspace sensitive-path scan failed statting '${fullPath}': ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (st.isFile()) return "file";
    if (st.isDirectory()) return "dir";
    if (st.isSymbolicLink()) return "symlink";
    return "other";
  };

  const resolvedWorkspace = path.resolve(workspaceRoot);
  const realRoot = resolveRealPathSafe(resolvedWorkspace) ?? resolvedWorkspace;

  const directories = new Set<string>();
  const files = new Set<string>();
  const maskedSymlinksMap = new Map<string, string>();
  const sensitiveFileInodes = new Set<string>();
  const hardlinkedSensitiveFilesMap = new Map<string, SensitiveFileIdentity>();
  const gitAttributesFiles = new Set<string>();
  const nestedProtectedPaths = new Map<string, "dir" | "file">();
  const gitEntriesMap = new Map<string, "dir" | "file" | "symlink">();
  const walkedSensitiveDirs = new Set<string>();
  let visitedEntries = 0;
  let gitScanEntries = 0;

  const dirStack: string[] = [realRoot];
  const relStack: string[] = [""];
  const parentNameLowerStack: string[] = [""];

  const checkTimeout = (): void => {
    const elapsed = performance.now() - startMs;
    if (elapsed > maxScanMs) {
      throw new SensitivePathScanError(
        `Workspace sensitive-path scan exceeded wall-clock limit (${maxScanMs}ms after ${visitedEntries} entries) under ${realRoot}`,
      );
    }
  };

  const recordSensitiveFileIdentity = (absFilePath: string): void => {
    let st;
    try {
      st = lstatSync(absFilePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      throw new SensitivePathScanError(
        `Workspace sensitive-path scan failed statting '${absFilePath}': ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (!st.isFile()) return;
    const dev = Number(st.dev);
    const ino = Number(st.ino);
    const nlink = Number(st.nlink);
    sensitiveFileInodes.add(`${dev}:${ino}`);
    if (isPathInside(realRoot, absFilePath) && nlink > 1) {
      hardlinkedSensitiveFilesMap.set(absFilePath, { path: absFilePath, dev, ino, nlink });
    }
  };

  const collectSensitiveDirInodes = (rootSensitiveDir: string): void => {
    if (!isPathInside(realRoot, rootSensitiveDir) || walkedSensitiveDirs.has(rootSensitiveDir)) return;
    walkedSensitiveDirs.add(rootSensitiveDir);
    const subStack = [rootSensitiveDir];
    while (subStack.length > 0) {
      const currentDir = subStack.pop()!;
      let subEntries;
      try {
        subEntries = readDir(currentDir);
      } catch (error) {
        throw new SensitivePathScanError(
          `Workspace sensitive-path scan failed reading '${currentDir}': ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      for (let i = 0; i < subEntries.length; i += 1) {
        visitedEntries += 1;
        if ((visitedEntries & 1023) === 0) checkTimeout();
        const sub = subEntries[i]!;
        const subPath = `${currentDir}${path.sep}${sub.name}`;
        const subKind = classifyDirentKind(sub, subPath);
        if (subKind === "file") {
          recordSensitiveFileIdentity(subPath);
        } else if (subKind === "dir") {
          subStack.push(subPath);
        }
      }
    }
  };

  const maskResolvedTarget = (realTarget: string, linkPath?: string): void => {
    let targetStats;
    try {
      targetStats = lstatSync(realTarget);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      throw new SensitivePathScanError(
        `Workspace sensitive-path scan failed inspecting symlink target '${realTarget}': ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    if (targetStats.isDirectory()) {
      // Never tmpfs-mask `realRoot` itself or an ancestor of `realRoot`.
      if (!isPathInside(realTarget, realRoot)) {
        directories.add(realTarget);
        collectSensitiveDirInodes(realTarget);
        if (linkPath) maskedSymlinksMap.set(linkPath, realTarget);
      }
    } else if (targetStats.isFile()) {
      files.add(realTarget);
      recordSensitiveFileIdentity(realTarget);
      if (linkPath) maskedSymlinksMap.set(linkPath, realTarget);
    }
  };

  const inspectSymlinkForSensitivity = (
    fullPath: string,
    relPath: string,
    name: string,
    pathIsSensitive: boolean,
  ): void => {
    // Use the single shared `evaluateWorkspacePathSensitivity` decision for in-workspace targets,
    // and fall back to `realpathSync` + `isSensitivePath`/`isFileContentSensitive` for outside targets.
    const decision = evaluateWorkspacePathSensitivity(realRoot, fullPath);
    const realTarget = decision.inside ? decision.real : resolveRealPathSafe(fullPath);
    if (!realTarget) return;

    const targetContentSensitive = isFileContentSensitive(realTarget);
    const targetIsSensitive =
      (decision.inside ? decision.sensitive : isSensitivePath(realTarget)) || targetContentSensitive;

    // If either the workspace symlink's own name OR its resolved target is sensitive, mask the
    // target (including outside targets when the workspace symlink's name is sensitive).
    if (decision.inside ? (decision.sensitive || targetContentSensitive) : (pathIsSensitive || targetIsSensitive)) {
      maskResolvedTarget(realTarget, fullPath);
      return;
    }

    // Multi-segment prefix symlink (e.g. `.docker -> realdocker` or chained `.docker -> mid -> realdocker`):
    // inspect direct children through the exact same `isSensitiveRelativePath` rule so every child
    // that host `read` refuses is masked while benign siblings (`.docker/Dockerfile`) stay readable.
    if (isMultiSegmentSensitivePrefix(name)) {
      let targetStats;
      try {
        targetStats = lstatSync(realTarget);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return;
        throw new SensitivePathScanError(
          `Workspace sensitive-path scan failed inspecting symlink target '${realTarget}': ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      if (!targetStats.isDirectory()) return;

      let targetChildren;
      try {
        targetChildren = readDir(realTarget);
      } catch (error) {
        // Fail closed for in-workspace targets; unreadable outside targets cannot be read by bwrap either.
        if (isPathInside(realRoot, realTarget)) {
          throw new SensitivePathScanError(
            `Workspace sensitive-path scan failed reading symlinked directory '${realTarget}': ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }
        return;
      }

      const targetInsideWorkspace = isPathInside(realRoot, realTarget);
      maskedSymlinksMap.set(fullPath, realTarget);
      for (const child of targetChildren) {
        visitedEntries += 1;
        if ((visitedEntries & 1023) === 0) checkTimeout();

        const childLexicalRel = `${relPath}/${child.name}`;
        const childAbs = path.join(realTarget, child.name);
        const childKind = classifyDirentKind(child, childAbs, targetInsideWorkspace);
        const childIsSymlink = childKind === "symlink";
        const childReal = childIsSymlink ? resolveRealPathSafe(childAbs) : childAbs;
        if (!childReal) continue;
        if (
          !isSensitiveRelativePath(childLexicalRel) &&
          !(childIsSymlink && isSensitivePath(childReal)) &&
          !isFileContentSensitive(childReal, path.basename(childReal))
        ) {
          continue;
        }
        maskResolvedTarget(childReal, childIsSymlink ? childAbs : undefined);
      }
    }
  };

  /**
   * Bounded sensitive-file scan inside a `.git` directory (skipping direct `objects/` packfiles/blobs)
   * so secrets stored inside `.git/` or `nested/.git/` are masked identically for host tools and bwrap.
   */
  const scanGitDirForSensitivePaths = (gitAbsDir: string, gitRelDir: string): void => {
    const gDirStack: string[] = [gitAbsDir];
    const gRelStack: string[] = [gitRelDir];
    const gParentLowerStack: string[] = [".git"];
    while (gDirStack.length > 0) {
      const curAbs = gDirStack.pop()!;
      const curRel = gRelStack.pop()!;
      const curParentLower = gParentLowerStack.pop()!;
      let gitDirEntries;
      try {
        gitDirEntries = readDir(curAbs);
      } catch (error) {
        throw new SensitivePathScanError(
          `Workspace sensitive-path scan failed reading git directory '${curAbs}': ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      for (let i = 0; i < gitDirEntries.length; i += 1) {
        visitedEntries += 1;
        gitScanEntries += 1;
        if (gitScanEntries > maxGitScanEntries) {
          throw new SensitivePathScanError(
            `Workspace .git sensitive-path scan exceeded entry limit (${maxGitScanEntries}) under ${gitAbsDir}`,
          );
        }
        if ((visitedEntries & 1023) === 0) checkTimeout();

        const sub = gitDirEntries[i]!;
        const subName = sub.name;
        const subFullPath = `${curAbs}${path.sep}${subName}`;
        const subKind = classifyDirentKind(sub, subFullPath);

        if (curAbs === gitAbsDir && subName === "objects" && subKind === "dir") {
          continue;
        }

        const subNameLower = subName.toLowerCase();
        const subPathIsSensitive = classifyChildSegment(curParentLower, subNameLower);
        if (subKind === "file") {
          if (subPathIsSensitive || isFileContentSensitiveInternal(subFullPath, subName, true, subNameLower)) {
            files.add(subFullPath);
            recordSensitiveFileIdentity(subFullPath);
          }
          continue;
        }
        if (subKind === "dir") {
          if (subPathIsSensitive) {
            directories.add(subFullPath);
            collectSensitiveDirInodes(subFullPath);
            continue;
          }
          gDirStack.push(subFullPath);
          gRelStack.push(`${curRel}/${subName}`);
          gParentLowerStack.push(subNameLower);
          continue;
        }
        if (subKind === "symlink") {
          inspectSymlinkForSensitivity(subFullPath, `${curRel}/${subName}`, subName, subPathIsSensitive);
        }
      }
    }
  };

  while (dirStack.length > 0) {
    const absDir = dirStack.pop()!;
    const relDir = relStack.pop()!;
    const parentNameLower = parentNameLowerStack.pop()!;

    let entries;
    try {
      entries = readDir(absDir);
    } catch (error) {
      throw new SensitivePathScanError(
        `Workspace sensitive-path scan failed reading '${absDir}': ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    const isRootDir = relDir === "";

    for (let i = 0; i < entries.length; i += 1) {
      visitedEntries += 1;
      if ((visitedEntries & 1023) === 0) {
        checkTimeout();
      }

      const entry = entries[i]!;
      const name = entry.name;
      const fullPath = `${absDir}${path.sep}${name}`;
      const kind = classifyDirentKind(entry, fullPath);

      if (name === ".git") {
        // Root `.git` is handled by `resolveGitProtection`; non-root `.git` entries (submodule
        // gitfiles and nested standalone `.git` repos) are yielded to git protection / bwrap RO.
        // Sensitive files inside any `.git/` directory (skipping direct `objects/`) are scanned in a
        // bounded pass so both host tools and bwrap mask them from the shared set.
        if (!isRootDir && collectGitEntries) {
          gitEntriesMap.set(
            fullPath,
            kind === "dir" ? "dir" : kind === "file" ? "file" : "symlink",
          );
        }
        if (kind === "dir") {
          scanGitDirForSensitivePaths(fullPath, isRootDir ? name : `${relDir}/${name}`);
        }
        continue;
      }

      if (collectGitAttributes && name === ".gitattributes") {
        gitAttributesFiles.add(fullPath);
      }
      if (collectNestedGitProtected && !isRootDir && (name === ".gitmodules" || name === ".husky")) {
        nestedProtectedPaths.set(fullPath, kind === "dir" ? "dir" : "file");
      }

      const nameLower = name.toLowerCase();
      const pathIsSensitive = classifyChildSegment(parentNameLower, nameLower);

      if (kind === "file") {
        if (pathIsSensitive || isFileContentSensitiveInternal(fullPath, name, true, nameLower)) {
          files.add(fullPath);
          recordSensitiveFileIdentity(fullPath);
        }
        continue;
      }

      if (kind === "dir") {
        if (pathIsSensitive) {
          directories.add(fullPath);
          collectSensitiveDirInodes(fullPath);
          // Do not descend into the main walk for a directory that is hidden behind empty tmpfs.
          continue;
        }
        dirStack.push(fullPath);
        relStack.push(isRootDir ? name : `${relDir}/${name}`);
        parentNameLowerStack.push(nameLower);
        continue;
      }

      if (kind === "symlink") {
        inspectSymlinkForSensitivity(fullPath, isRootDir ? name : `${relDir}/${name}`, name, pathIsSensitive);
      }
    }
  }

  checkTimeout();

  return {
    directories: [...directories],
    files: [...files],
    maskedSymlinks: [...maskedSymlinksMap.entries()].map(([linkPath, expectedTarget]) => ({
      linkPath,
      expectedTarget,
    })),
    sensitiveFileInodes,
    hardlinkedSensitiveFiles: [...hardlinkedSensitiveFilesMap.values()],
    gitAttributesFiles: [...gitAttributesFiles],
    nestedProtectedPaths: [...nestedProtectedPaths.entries()].map(([p, kind]) => ({ path: p, kind })),
    gitEntries: [...gitEntriesMap.entries()].map(([p, kind]) => ({ path: p, kind })),
    visitedEntries,
    elapsedMs: performance.now() - startMs,
  };
}

/** Build a fast lookup index from a single workspace sensitive-path scan for host file tools. */
export function buildWorkspaceSensitiveScanIndex(
  workspaceRoot: string,
  options: WorkspaceSensitiveScanOptions = {},
): WorkspaceSensitiveScanIndex {
  const resolved = path.resolve(workspaceRoot);
  const realRoot = resolveRealPathSafe(resolved) ?? resolved;
  const scan = collectWorkspaceSensitivePaths(realRoot, options);
  return {
    realRoot,
    scan,
    maskedDirList: scan.directories,
    maskedFileSet: new Set(scan.files),
    sensitiveInodes: scan.sensitiveFileInodes,
  };
}

/**
 * Returns `true` when `realPath` is denied by the computed workspace sensitive-path scan
 * (inside a masked directory, in the masked file set, or a regular file sharing `(dev, ino)`
 * with any sensitive file in the workspace).
 */
export function isPathDeniedBySensitiveScan(index: WorkspaceSensitiveScanIndex, realPath: string): boolean {
  if (index.maskedFileSet.has(realPath)) return true;
  if (index.maskedDirList.some((dir) => isPathInside(dir, realPath))) return true;
  if (index.sensitiveInodes.size > 0) {
    try {
      const st = lstatSync(realPath);
      if (st.isFile() && index.sensitiveInodes.has(`${Number(st.dev)}:${Number(st.ino)}`)) {
        return true;
      }
    } catch {
      // Non-existent or inaccessible paths are handled by caller fallback.
    }
  }
  return false;
}

/**
 * Returns `true` when `realPath` lies STRICTLY inside a masked sensitive directory in `index`
 * (e.g. `sub/.ssh/id_rsa` or `normal-ssh/config` when `.ssh -> normal-ssh`, while `sub/.ssh`
 * itself is `false` so directory entries at the parent level match bwrap's visibility).
 */
export function hasMaskedDirectoryAncestor(index: WorkspaceSensitiveScanIndex, realPath: string): boolean {
  return index.maskedDirList.some((dir) => realPath !== dir && isPathInside(dir, realPath));
}
