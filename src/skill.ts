// メインエージェント向けのスキル（skills/sbx-claude-channel/SKILL.md）を、MCP の Skills extension で配る
//
// バンドルした 1 ファイルでは、scripts/bundle.ts が esbuild の define で埋め込んだ文字列を使う
// src/ から動かすときは、リポジトリの skills/ から読む
import { readFileSync } from "node:fs";
import { memorySkillFiles, SkillsExtension } from "@modelcontextprotocol/server/ext/skills";

const SKILL_FILE = "sbx-claude-channel/SKILL.md";

declare const SBX_CHANNEL_SKILL: string | undefined;
function skillText(): string {
    if (typeof SBX_CHANNEL_SKILL === "string") return SBX_CHANNEL_SKILL;
    return readFileSync(new URL(`../skills/${SKILL_FILE}`, import.meta.url), "utf8");
}

export function loadSkills() {
    return SkillsExtension.load(memorySkillFiles({ [SKILL_FILE]: skillText() }), { strict: true });
}
