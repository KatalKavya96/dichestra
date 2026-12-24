const REDACTED = "«redacted»";

/** Values that are secrets wherever they appear. */
const KNOWN_FORMATS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g, // OpenAI, Anthropic, DeepSeek, OpenRouter
  /\bxai-[A-Za-z0-9]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{35}/g,
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g,
  /\b[rs]k_live_[A-Za-z0-9]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
];

/** Values that are secrets because of what is written next to them. */
const IN_CONTEXT = [
  // postgres://user:password@host
  /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s:/@]+(?=@)/gi,
  // apiKey: "value", "db_password" = 'value'
  /((?:password|passwd|secret|token|api_?key|private_?key)["']?\s*[:=]\s*["'])[^"'\s]{8,}(?=["'])/gi,
  // DB_PASSWORD=value, as in .env files
  /(^[ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|KEY)[A-Z0-9_]*=)(?!["'$])\S{8,}/gm,
];

/**
 * Replaces likely secrets in a text. It goes by known formats and by names such as
 * "password", so it catches common mistakes, not every secret.
 */
export function redact(text: string): string {
  let result = text;
  for (const pattern of KNOWN_FORMATS) result = result.replace(pattern, REDACTED);
  for (const pattern of IN_CONTEXT) result = result.replace(pattern, `$1${REDACTED}`);
  return result;
}

/** Redacts every string inside a JSON-like value. */
export function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactDeep(item)]));
  }
  return value;
}
