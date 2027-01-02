/**
 * CLI 默认 user-prompt-filter 配置自动发现。
 *
 * 仅在 CLI main() 入口显式调用，不在库 import 顶层自动执行，
 * 以免污染宿主注入或单测环境。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  configureUserPromptFilter,
  type UserPromptFilterConfig,
} from '../core/user-prompt-filter';

export function resolveDefaultUserPromptFilterConfigPath(): string {
  const fromEnv = process.env.AI_CODING_SESSIONS_FILTER_CONFIG?.trim();
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), '.config', 'ai-coding-sessions', 'user-prompt-filter.json');
}

/**
 * 若默认或 env 指定的配置文件存在，解析 JSON 并注入 configureUserPromptFilter。
 * 文件不存在返回 null；解析失败仅 warn 不阻塞 CLI。
 */
export function loadDefaultUserPromptFilterConfig(
  explicitPath?: string,
): UserPromptFilterConfig | null {
  const configPath = explicitPath?.trim() || resolveDefaultUserPromptFilterConfigPath();
  if (!configPath || !fs.existsSync(configPath)) return null;
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.warn(`[user-prompt-filter] 配置文件格式无效（期望对象）: ${configPath}`);
      return null;
    }
    const obj = parsed as Partial<UserPromptFilterConfig>;
    const config: UserPromptFilterConfig = {
      rules: Array.isArray(obj.rules) ? obj.rules : [],
      ...(Array.isArray(obj.sessionRules) ? { sessionRules: obj.sessionRules } : {}),
    };
    configureUserPromptFilter(config);
    return config;
  } catch (e) {
    console.warn(`[user-prompt-filter] 加载配置文件失败，已忽略: ${configPath}`, e);
    return null;
  }
}
