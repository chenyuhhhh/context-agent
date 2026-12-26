import { afterAll, afterEach, beforeEach } from "vitest";
import { cleanupHermeticModelRuntimeDirs } from "./helpers/hermetic-model-runtime.js";

/**
 * Provider credential environment variables read by `@earendil-works/pi-ai`
 * (see `env-api-keys.js`, `providers/*.js`, and `api/*.js`).
 * Stripped from the test process so real ambient credentials can never leak
 * into tests.
 */
export const PROVIDER_CREDENTIAL_ENV_VARS = [
  // Anthropic
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  // OpenAI & Azure OpenAI
  "OPENAI_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "AZURE_OPENAI_BASE_URL",
  "AZURE_OPENAI_RESOURCE_NAME",
  "AZURE_OPENAI_API_VERSION",
  "AZURE_OPENAI_DEPLOYMENT_NAME_MAP",
  // Google / Gemini / Vertex
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  // Other built-in pi-ai providers
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "GROQ_API_KEY",
  "CEREBRAS_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "NVIDIA_API_KEY",
  "RADIUS_API_KEY",
  "AI_GATEWAY_API_KEY",
  "ANT_LING_API_KEY",
  "QWEN_TOKEN_PLAN_API_KEY",
  "QWEN_TOKEN_PLAN_CN_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CN_API_KEY",
  "MOONSHOT_API_KEY",
  "HF_TOKEN",
  "FIREWORKS_API_KEY",
  "TOGETHER_API_KEY",
  "BASETEN_API_KEY",
  "OPENCODE_API_KEY",
  "KIMI_API_KEY",
  "COPILOT_GITHUB_TOKEN",
  // Cloudflare
  "CLOUDFLARE_API_KEY",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_GATEWAY_ID",
  // Xiaomi
  "XIAOMI_API_KEY",
  "XIAOMI_TOKEN_PLAN_CN_API_KEY",
  "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
  "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
  // Amazon Bedrock / AWS
  "AWS_PROFILE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
] as const;

for (const envVar of PROVIDER_CREDENTIAL_ENV_VARS) {
  delete process.env[envVar];
}

const blockedNetworkAttempts: string[] = [];

/**
 * Drain recorded blocked outbound network attempts (used by guard self-tests that
 * deliberately trigger and assert on blocked calls).
 */
export function consumeBlockedNetworkAttempts(): string[] {
  return blockedNetworkAttempts.splice(0);
}

function isLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "::ffff:127.0.0.1"
  );
}

function extractUrlString(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (typeof input === "object" && input !== null && "url" in input) {
    return String((input as { url: unknown }).url);
  }
  return String(input);
}

function assertLoopbackUrl(input: unknown, transport: "fetch" | "WebSocket"): void {
  const urlString = extractUrlString(input);
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    const message = `Blocked outbound ${transport} to unparseable URL "${urlString}" in tests`;
    blockedNetworkAttempts.push(`${transport} ${urlString}`);
    throw new Error(message);
  }
  if (parsed.protocol === "data:" || parsed.protocol === "blob:") {
    return;
  }
  if (!isLoopbackHost(parsed.hostname)) {
    const message = `Blocked outbound ${transport} to ${parsed.href} in tests (only loopback hosts localhost, 127.0.0.1, ::1 are allowed)`;
    blockedNetworkAttempts.push(`${transport} ${parsed.href}`);
    throw new Error(message);
  }
}

const GUARD_INSTALLED = Symbol.for("pi.test.hermeticNetworkGuardInstalled");
const g = globalThis as typeof globalThis & { [GUARD_INSTALLED]?: boolean };

if (!g[GUARD_INSTALLED]) {
  g[GUARD_INSTALLED] = true;

  const nativeFetch = globalThis.fetch;
  if (typeof nativeFetch === "function") {
    const guardedFetch: typeof globalThis.fetch = function guardedFetch(input, init) {
      assertLoopbackUrl(input, "fetch");
      return nativeFetch.call(globalThis, input, init);
    };
    Object.defineProperty(globalThis, "fetch", {
      value: guardedFetch,
      writable: true,
      configurable: true,
    });
  }

  const NativeWebSocket = globalThis.WebSocket;
  if (typeof NativeWebSocket === "function") {
    class GuardedWebSocket extends NativeWebSocket {
      constructor(url: string | URL, ...rest: unknown[]) {
        assertLoopbackUrl(url, "WebSocket");
        if (rest.length === 0) {
          super(url);
        } else {
          // Node/undici WebSocket accepts protocols or an options object (e.g. `{ headers }`).
          super(url, ...(rest as [string | string[]]));
        }
      }
    }
    Object.defineProperty(globalThis, "WebSocket", {
      value: GuardedWebSocket,
      writable: true,
      configurable: true,
    });
  }
}

beforeEach(() => {
  blockedNetworkAttempts.length = 0;
});

afterEach(() => {
  if (blockedNetworkAttempts.length > 0) {
    const attempts = blockedNetworkAttempts.splice(0);
    throw new Error(
      `Test attempted outbound network access (blocked by hermetic test guard):\n  - ${attempts.join("\n  - ")}`,
    );
  }
});

afterAll(async () => {
  await cleanupHermeticModelRuntimeDirs();
});
