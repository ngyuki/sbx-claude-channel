#!/usr/bin/env node
// sbx-claude-channel の入口
import { parseArgs } from "node:util";
import { readVersion } from "./version.ts";

const USAGE = [
    "usage: sbx-claude-channel [--no-skills]   run as a stdio MCP server",
    "       sbx-claude-channel --version       print the version",
    "",
    "options:",
    "  --no-skills   do not serve the skill for the main agent over MCP",
    "",
].join("\n");

let args;
try {
    args = parseArgs({ options: { version: { type: "boolean" }, "no-skills": { type: "boolean" } } }).values;
} catch (e: any) {
    process.stderr.write(`${e.message}\n${USAGE}`);
    process.exit(2);
}
if (args.version) {
    console.log(readVersion());
} else {
    const { runServer } = await import("./server.ts");
    await runServer({ skills: !args["no-skills"] });
}
