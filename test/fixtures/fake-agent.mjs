#!/usr/bin/env node
// Stands in for a real agent CLI. The prompt it reads on stdin is a JSON script:
// { mcp?: [[tool, args]], write?: {path: text}, commit?: true, emit?: [events], env?: true, stderr?, child?: true, hang?: true, exit?: n }
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

let input = "";
for await (const chunk of process.stdin) input += chunk;
// The script is one line of the prompt. A briefing may surround it.
const script = JSON.parse(input.split("\n").findLast((line) => line.startsWith("{")));

if (script.mcp) await callTools(script.mcp);

for (const [file, text] of Object.entries(script.write ?? {})) writeFileSync(file, text);
if (script.commit) {
  execFileSync("git", ["add", "-A"]);
  execFileSync("git", [
    ...["-c", "user.name=agent", "-c", "user.email=agent@example.com"],
    ...["-c", "commit.gpgsign=false", "commit", "-qm", "work"],
  ]);
}
for (const event of script.emit ?? []) {
  console.log(typeof event === "string" ? event : JSON.stringify(event));
}
if (script.env) writeFileSync("env.json", JSON.stringify(process.env));
if (script.stderr) console.error(script.stderr);
if (script.child || script.hang) {
  // A child that ignores SIGTERM, like a stuck test runner or a forgotten dev server.
  const child = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  await once(child.stdout, "data");
  writeFileSync("child.pid", String(child.pid));
}
if (script.hang) setInterval(() => {}, 1000);
else process.exit(script.exit ?? 0);

/** Calls memory tools the way each real CLI is told to, and saves the answers. */
async function callTools(calls) {
  const args = process.argv.slice(2).join(" ");
  const url = args.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/)[0];
  const headers = { Authorization: `Bearer ${process.env.DICHESTRA_TOKEN}` };
  const client = new Client({ name: "fake", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }),
  );
  const answers = [];
  for (const [name, input] of calls) {
    const result = await client.callTool({ name, arguments: input });
    answers.push(JSON.parse(result.content[0].text));
  }
  await client.close();
  writeFileSync("answers.json", JSON.stringify(answers));
}
