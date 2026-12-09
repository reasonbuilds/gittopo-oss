#!/usr/bin/env node
import { realpathSync } from "node:fs";
import os from "node:os";
import { GITTOPO_CLI_COMMAND, nodeCommandFor } from "@gittopo/graph-ir";
import { runCli } from "./commands.js";

function ownCommand(): string {
  const entry = process.argv[1];
  if (entry === undefined) return GITTOPO_CLI_COMMAND;
  try {
    return nodeCommandFor(realpathSync(entry), os.homedir(), process.platform);
  } catch {
    return GITTOPO_CLI_COMMAND;
  }
}

const exitCode = await runCli(process.argv.slice(2), {
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
  command: ownCommand(),
});
process.exitCode = exitCode;
