#!/usr/bin/env node
// Stands in for a real agent CLI. The prompt it reads on stdin is a JSON script:
// { write?: {path: text}, commit?: true, emit?: [events], stderr?, child?: true, hang?: true, exit?: n }
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const script = JSON.parse(input);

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
