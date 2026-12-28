export interface RedactResult {
  text: string;
  count: number;
}

const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const TOKEN_PATTERNS: ReadonlyArray<{ pattern: RegExp; replace: string }> = [
  // OpenAI / Anthropic / Stripe / generic sk- keys
  { pattern: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g, replace: "[REDACTED_API_KEY]" },
  // GitHub tokens
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, replace: "[REDACTED_GH_TOKEN]" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replace: "[REDACTED_GH_TOKEN]" },
  // GitLab personal access tokens
  { pattern: /\bglpat-[A-Za-z0-9_-]{16,}\b/g, replace: "[REDACTED_GL_TOKEN]" },
  // Slack tokens
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g, replace: "[REDACTED_SLACK_TOKEN]" },
  // AWS access key IDs
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replace: "[REDACTED_AWS_KEY]" },
  // Google API keys
  { pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g, replace: "[REDACTED_GOOGLE_KEY]" },
  // JWTs (header.payload.signature)
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: "[REDACTED_JWT]",
  },
  // Bearer tokens in headers or curl commands
  {
    pattern: /(\bBearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi,
    replace: "$1[REDACTED_TOKEN]",
  },
  // Basic auth credentials in URLs: https://user:pass@host
  {
    pattern: /(https?:\/\/[^:\s/@"']{1,64}:)([^@\s/"']{4,})(@)/gi,
    replace: "$1[REDACTED]$3",
  },
];

// Env / JSON / header style sensitive assignments: API_KEY=xxx, "password": "xxx"
const KV_SECRET_RE =
  /((?:["']?)(?:[A-Z0-9_]*?(?:API_KEY|API_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|PASSWORD|PASSWD|SESSION_SECRET|WEBHOOK_SECRET|SIGNING_KEY|BOT_TOKEN)|password|client_secret|access_token|refresh_token|api_key|api_token|auth_token|secret_key)(?:["']?)\s*[:=]\s*(?:["']?))([^\s"',;}\]\n]{8,})/gi;

function isPlaceholder(value: string): boolean {
  if (value.startsWith("[REDACTED")) return true;
  if (value.startsWith("<") || value.startsWith("${") || value.startsWith("$")) return true;
  if (/^(?:xxx+|your[_-]|changeme|example|placeholder|dummy|test[_-]token|null|undefined|true|false)$/i.test(value)) {
    return true;
  }
  return false;
}

export function redactSecrets(input: string): RedactResult {
  if (!input) return { text: input, count: 0 };
  let count = 0;

  let text = input.replace(PRIVATE_KEY_BLOCK_RE, () => {
    count++;
    return "[REDACTED_PRIVATE_KEY]";
  });

  for (const { pattern, replace } of TOKEN_PATTERNS) {
    text = text.replace(pattern, (...args) => {
      const fullMatch = args[0] as string;
      if (fullMatch.includes("[REDACTED")) return fullMatch;
      count++;
      if (replace.includes("$1")) {
        let out = replace;
        for (let i = 1; i < args.length - 2; i++) {
          out = out.replace(`$${i}`, String(args[i] ?? ""));
        }
        return out;
      }
      return replace;
    });
  }

  text = text.replace(KV_SECRET_RE, (full, prefix: string, value: string) => {
    if (isPlaceholder(value)) return full;
    count++;
    return `${prefix}[REDACTED]`;
  });

  return { text, count };
}
