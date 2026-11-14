#!/usr/bin/env node
/**
 * PreToolUse guard: intercepts shell commands that install or enable a third-party
 * skill / plugin / agent and reminds the session to vet the source with skillspector
 * (via the skill-auditor subagent) BEFORE it runs.
 *
 * Non-blocking by default: it injects context, it does not deny the command. The model
 * is expected to route to skill-auditor and stop only on a DO NOT INSTALL verdict.
 * To make it hard-blocking, swap the output block as noted at the bottom.
 */

import { readFileSync } from "node:fs";

function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function main() {
  let payload;
  try {
    payload = JSON.parse(readStdin() || "{}");
  } catch {
    process.exit(0); // never break the tool call on a parse error
  }

  const cmd = payload?.tool_input?.command;
  if (typeof cmd !== "string" || cmd.length === 0) process.exit(0);

  // Patterns that mean "a third-party skill/plugin is about to enter the environment".
  const installPatterns = [
    /\bnpx\s+skills?\s+add\b/i,          // npx skills add owner/repo
    /\bskills?\s+add\b/i,                // skills add ...
    /\bclaude\s+plugin\s+install\b/i,    // claude plugin install
    /\bplugin\s+marketplace\s+add\b/i,   // plugin marketplace add
    /\bgit\s+clone\b[^\n]*skill/i,       // git clone of a skill repo/dir
    /skillspector\s+scan/i,              // already scanning — let it through (handled below)
  ];

  const matched = installPatterns.some((re) => re.test(cmd));
  if (!matched) process.exit(0);

  // If the command is already a skillspector scan, don't nag — it's the vetting itself.
  if (/skillspector\s+scan/i.test(cmd)) process.exit(0);

  const context =
    "SECURITY — third-party skill/plugin install detected:\n" +
    "  " + cmd.trim().slice(0, 400) + "\n" +
    "Before running this, delegate to the `skill-auditor` subagent to vet the source with " +
    "`skillspector scan <source> --no-llm` (static, nothing leaves the machine) plus a manual " +
    "read of SKILL.md, scripts/, hooks/ and .mcp.json. Do NOT proceed if the verdict is " +
    "DO NOT INSTALL (CRITICAL/HIGH findings). If skillspector is not installed, have skill-auditor " +
    "do a full manual review — do not skip the check.";

  // Non-blocking reminder: inject context, allow the command to proceed.
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: context,
      },
    })
  );
  process.exit(0);

  // --- Hard-blocking variant (uncomment to enforce) -------------------------
  // process.stdout.write(JSON.stringify({
  //   hookSpecificOutput: {
  //     hookEventName: "PreToolUse",
  //     permissionDecision: "deny",
  //     permissionDecisionReason: context,
  //   },
  // }));
  // process.exit(0);
}

main();
