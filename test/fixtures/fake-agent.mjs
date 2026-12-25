#!/usr/bin/env node
// Stands in for a real agent CLI. The prompt it reads on stdin is a JSON script:
// The pipeline calls it again with other prompts, for which the script has parts of its own:
// { review?, rereview?, fix?, adapt? }, each a script. By default a review approves.
// When both agents get one prompt, { claude?, codex? } say what only one of them does.
// { pid?, prompt?, argsIn?, answers?: path } save its id, what it was asked, its arguments and
// what the tools said, for a run whose directory is gone afterwards.
// { git?: [args] } saves what git prints.
// { mcp?: [[tool, args]], write?: {path: text}, commit?: true, emit?: [events], env?: true, args?: true, stderr?, child?: true, hang?: true, exit?: n }
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

if (process.argv[2] === "app-server") await serveApp();

let input = "";
for await (const chunk of process.stdin) input += chunk;
// The script is one line of the prompt. A briefing may surround it.
const whole = JSON.parse(input.split("\n").findLast((line) => /^{(?!"role")/.test(line)));
const role = findRole();
const vendor = process.argv.includes("exec") ? "codex" : "claude";
const script = role
  ? { emit: [success()], ...(whole[role] ?? {}) }
  : { ...whole, ...(whole[vendor] ?? {}) };
if (role?.includes("review")) script.mcp ??= [["submit_review", { findings: [] }]];

if (script.pid) writeFileSync(script.pid, String(process.pid));
if (script.prompt) writeFileSync(script.prompt, input);
if (script.argsIn) writeFileSync(script.argsIn, JSON.stringify(process.argv.slice(2)));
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
if (script.git) writeFileSync("git.txt", execFileSync("git", script.git));
if (script.env) writeFileSync("env.json", JSON.stringify(process.env));
if (script.args) writeFileSync("args.json", JSON.stringify(process.argv.slice(2)));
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

/** The part of Codex's app server that tells how much of a plan is used. */
async function serveApp() {
  const reply = (id, result) => console.log(JSON.stringify({ id, result }));
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (method === "initialize") reply(id, { userAgent: "fake" });
    if (method === "account/rateLimits/read") {
      console.log(JSON.stringify({ method: "some/notification", params: {} }));
      const window = (usedPercent, hours) => ({
        ...{ usedPercent, windowDurationMins: hours * 60, resetsAt: 4102444800 },
      });
      const rateLimits = { limitName: null, primary: window(12, 5), secondary: window(34, 168) };
      reply(id, { rateLimits, rateLimitsByLimitId: null });
    }
  }
  process.exit(0);
}

function findRole() {
  if (input.includes("`submit_review`")) {
    return input.includes("<earlier_findings>") ? "rereview" : "review";
  }
  if (input.startsWith("You worked on the task below")) return "fix";
  if (input.startsWith("Another agent did the task below")) return "adapt";
  return undefined;
}

/** The event that each vendor's CLI ends a good run with. */
function success() {
  return process.argv.includes("exec")
    ? { type: "turn.completed" }
    : { type: "result", subtype: "success", is_error: false, result: "Done" };
}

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
    const { text } = result.content[0];
    answers.push(text.startsWith("{") ? JSON.parse(text) : text);
  }
  await client.close();
  writeFileSync(script.answers ?? "answers.json", JSON.stringify(answers));
}
