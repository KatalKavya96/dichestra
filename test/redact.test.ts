import { expect, it } from "vitest";
import { redact, redactDeep } from "../src/redact.js";

const secret = "aB3dE5fG7hJ9kL1mN3pQ5rS7";

it.each([
  ["an Anthropic key", `key sk-ant-api03-${secret} end`],
  ["a GitHub token", `ghp_${secret}`],
  ["a private key", `-----BEGIN RSA PRIVATE KEY-----\n${secret}\n-----END RSA PRIVATE KEY-----`],
  ["a password in a URL", `postgres://app:${secret}@db.local/x`],
  ["a quoted value", `const config = { apiKey: "${secret}" }`],
  ["JSON", `{"db_password": "${secret}"}`],
  [".env lines", `PORT=3000\nexport DB_PASSWORD=${secret}\n`],
])("redacts %s", (_, text) => {
  const result = redact(text);
  expect(result).toContain("«redacted»");
  expect(result).not.toContain(secret);
});

it.each([
  "const token = getToken(request);",
  "password: z.string().min(8)",
  "API_KEY=$VAULT_API_KEY",
  "http://localhost:3000/@scope/pkg",
  "commit 3e0e4964b7a1c2d3e4f5a6b7c8d9e0f1a2b3c4d5",
])("leaves ordinary code alone: %s", (text) => {
  expect(redact(text)).toBe(text);
});

it("reaches strings at any depth and keeps the rest", () => {
  const value = { a: [1, null, { b: `ghp_${secret}` }], c: true };
  expect(redactDeep(value)).toEqual({ a: [1, null, { b: "«redacted»" }], c: true });
});
