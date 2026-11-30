import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const REVIEW_DIR = HERE;
export const PROJECT_ROOT = path.resolve(HERE, "..", "..");
export const WORK_DIR = path.join(HERE, "work");
export const REPORT_DIR = path.join(HERE, "report");

export const CLAUDE_BIN = process.env.WEFT_CLAUDE_BIN ?? "claude";
export const CODEX_BIN =
  process.env.WEFT_CODEX_BIN ??
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";

export const CLAUDE_MODEL = process.env.WEFT_CLAUDE_MODEL ?? "sonnet";
export const DEFAULT_TIMEOUT_MS = Number(process.env.WEFT_PROBE_TIMEOUT_MS ?? 120_000);
