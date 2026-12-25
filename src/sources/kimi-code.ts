/**
 * Kimi Code CLI 本地数据访问服务
 * 读取 ~/.kimi-code 下的 session_index.jsonl 和 sessions/{workdir}/{session}/agents/main/wire.jsonl
 */

import fs from 'fs';
import path from 'path';
import _ from 'lodash';
import { z } from 'zod';
import { readJsonlCachedAsync, splitLines } from '../lib/jsonl-cache';
import { resolveDataRoot, resolveHomeDir } from '../lib/home-paths';
import { classifySoftToolError } from './tool-error-soft';
import type { UserQueueOrigin } from './types';

/**
 * Kimi 数据根：KIMI_DATA_DIR → 优先存在的 ~/.kimi-code / ~/.kimi（对齐 ccusage）
 */
export function resolveKimiBase(env: NodeJS.ProcessEnv = process.env): string {
  const home = resolveHomeDir(env);
  const preferred = path.join(home, '.kimi-code');
  return resolveDataRoot({
    envValue: env.KIMI_DATA_DIR,
    defaults: [preferred, path.join(home, '.kimi')],
    fallback: preferred,
    isOk: (p) => {
      try {
        return (
          fs.existsSync(path.join(p, 'session_index.jsonl')) ||
          fs.existsSync(path.join(p, 'sessions'))
        );
      } catch {
        return false;
      }
    },
  });
}

/** 每次 re-resolve，便于 KIMI_DATA_DIR / 测试注入 */
function kimiBase(): string {
  return resolveKimiBase();
}
function sessionIndexPath(): string {
  return path.join(kimiBase(), 'session_index.jsonl');
}

// ==================== Zod Schema ====================

const KimiSessionIndexItemSchema = z.object({
  sessionId: z.string(),
  sessionDir: z.string(),
  workDir: z.string(),
});

// createdAt/updatedAt 存在新旧两种格式: 旧为 ISO string, 新为 epoch 毫秒数字
const KimiEpochSchema = z.union([z.string(), z.number()]);

const KimiSessionStateSchema = z.object({
  createdAt: KimiEpochSchema,
  updatedAt: KimiEpochSchema,
  title: z.string().default('Untitled'),
  isCustomTitle: z.boolean().optional(),
  lastPrompt: z.string().optional(),
});

const KimiUsageSchema = z.object({
  inputOther: z.number().default(0),
  output: z.number().default(0),
  inputCacheRead: z.number().default(0),
  inputCacheCreation: z.number().default(0),
});

const KimiContentPartSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
  think: z.string().optional(),
});

const KimiMessageContentSchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.array(KimiContentPartSchema).default([]),
  toolCalls: z.array(z.unknown()).default([]),
  origin: z.object({ kind: z.string() }).passthrough(),
});

const KimiTurnPromptSchema = z.object({
  type: z.literal('turn.prompt'),
  input: z.array(KimiContentPartSchema).default([]),
  origin: z.object({ kind: z.string() }).passthrough(),
  time: z.number(),
});

const KimiAppendMessageSchema = z.object({
  type: z.literal('context.append_message'),
  message: KimiMessageContentSchema,
  time: z.number(),
});

const KimiLoopEventSchema = z.object({
  type: z.literal('context.append_loop_event'),
  event: z.record(z.unknown()),
  time: z.number(),
});

const KimiUsageRecordSchema = z.object({
  type: z.literal('usage.record'),
  model: z.string().optional(),
  usage: KimiUsageSchema,
  usageScope: z.string().optional(),
  time: z.number(),
});

const KimiWireEventSchema = z.union([
  KimiTurnPromptSchema,
  KimiAppendMessageSchema,
  KimiLoopEventSchema,
  KimiUsageRecordSchema,
  z.object({ type: z.string() }).passthrough(),
]);

// ==================== 导出类型 ====================

export type KimiSessionItem = {
  sessionId: string;
  sessionDir: string;
  workDir: string;
  title: string;
  createdAt: number;
  /**
   * 活动时间：max(state.updatedAt, agents 下各 wire.jsonl mtime)。
   * 注意：state.json.updatedAt 在 turn/swarm 中常不刷新，不能单独作脏标记。
   */
  updatedAt: number;
  /** listRefs 便宜脏标记：mtime + wire 总 size */
  dirtyMark?: string;
};

/** main wire 中 Agent / AgentSwarm 工具调用对应的子会话元数据 */
export type KimiSubagentMeta = {
  virtualSessionId: string;
  rootSessionId: string;
  parentSessionId: string;
  agentDir: string;
  toolCallId: string;
  subagentType: string;
  description?: string;
  promptPreview?: string;
  /** AgentSwarm result 中声明的 outcome（completed / failed / aborted / started） */
  outcome?: string;
  /** AgentSwarm result 中的错误详情 */
  errorInfo?: string;
};

export type KimiUsage = z.infer<typeof KimiUsageSchema>;

export type KimiMessageRole = 'user' | 'assistant';

export type KimiToolCallItem = {
  toolCallId: string;
  name: string;
  args: Record<string, unknown>;
  result?: unknown;
  description?: string;
  /** tool.call → tool.result 的毫秒区间（wire 外层 time 配对，拿不全则缺省） */
  stateTime?: { start: number; end: number };
};

/**
 * tool 耗时区间：两端都是有限毫秒时间戳且不倒序才成立。
 * 拿不全就不给 —— 用 message/step 时间估算会把 LLM 解码时间混进工具耗时。
 */
export function normalizeKimiToolTime(start: unknown, end: unknown): { start: number; end: number } | undefined {
  if (typeof start !== 'number' || typeof end !== 'number') return undefined;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return { start, end };
}

export type KimiMessageItem = {
  uuid: string;
  sessionId: string;
  role: KimiMessageRole;
  timestamp: number;
  text: string;
  thinking?: string;
  /** thinking effort: on / low / high / max 等 */
  thinkingEffort?: string;
  toolCalls: KimiToolCallItem[];
  /** 按原始出现顺序组织的 OpenCode 风格 parts（text / reasoning / tool） */
  parts?: any[];
  usage?: KimiUsage; // 该 step 的用量
  lastStepUsage?: KimiUsage; // 最终 step 的用量(用于 context window 计算)
  model?: string;
  latencyMs?: number;
  streamDurationMs?: number;
  finishReason?: string;
  /** 本逻辑 step 前的限流/失败重试聚合（429 等） */
  retryCount?: number;
  retryWaitMs?: number;
  rateLimit429?: boolean;
  cwd?: string;
  parentID?: string;
  /** 运行中插入：insert=turn.steer；interrupt=Esc 打断后重说 */
  origin?: UserQueueOrigin;
};

function isKimiRealUserAppend(ev: any): boolean {
  return ev?.type === 'context.append_message'
    && ev.message?.role === 'user'
    && ev.message?.origin?.kind === 'user';
}

/**
 * 从 user append 之前的事件推断插话/打断。
 * kimi 源有显式事件：prompt.steered / turn.steer(user) → insert；
 * turn.cancel(user_cancelled) / injection.interruption → interrupt。
 */
export function classifyKimiUserQueueOrigin(events: any[], userIndex: number): UserQueueOrigin | undefined {
  let insert = false;
  let interrupt = false;
  for (let i = userIndex - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev || typeof ev !== 'object') continue;
    if (isKimiRealUserAppend(ev)) break;
    const t = ev.type;
    const origin = ev.message?.origin || ev.origin;
    if (t === 'context.append_message' && origin?.kind === 'injection' && origin?.variant === 'interruption') {
      interrupt = true;
      break;
    }
    if (t === 'turn.cancel' && ev.reason === 'user_cancelled') interrupt = true;
    // turn.steer 写在 user append 之后，回看会误标下一条；只认 prompt.steered
    if (t === 'prompt.steered') insert = true;
  }
  if (interrupt) return 'interrupt';
  if (insert) return 'insert';
  return undefined;
}

// ==================== Session 列表 ====================

/**
 * Kimi state.json.updatedAt 在 turn/swarm 进行中常不刷新（仅 prompt 初期写一次）。
 * 脏检测 / 排序必须看 agents 目录下 wire.jsonl 的 mtime（+ size 防同 ms 追加漏检）。
 * 返回 max(stateUpdatedAt, wires mtime) 与 cheap dirty_mark。
 */
export async function getKimiSessionActivityMark(
  sessionDir: string,
  stateUpdatedAt = 0,
): Promise<{ updatedAt: number; dirtyMark: string }> {
  let maxMtime = stateUpdatedAt > 0 ? stateUpdatedAt : 0;
  let totalSize = 0;
  try {
    const agentsDir = path.join(sessionDir, 'agents');
    const agents = await fs.promises.readdir(agentsDir);
    await Promise.all(
      agents.map(async (agent) => {
        try {
          const st = await fs.promises.stat(path.join(agentsDir, agent, 'wire.jsonl'));
          totalSize += st.size;
          const m = Math.floor(st.mtimeMs);
          if (m > maxMtime) maxMtime = m;
        } catch {
          /* agent 无 wire 或竞态删除 */
        }
      }),
    );
  } catch {
    /* 无 agents 目录 */
  }
  return {
    updatedAt: maxMtime,
    dirtyMark: `${maxMtime}:${totalSize}`,
  };
}

/**
 * list 结果进程内 TTL 缓存: 全量 index+state 扫描代价 ~85-200ms,
 * detail 逐 session 调用会 O(N²) 放大。TTL 归属缓存条目 (写入时声明): 默认 3s,
 * 批量扫描入口可 warm 更长 ttlMs。
 */
const KIMI_LIST_TTL_MS = 3000;
/**
 * 列表缓存：key 必须含数据根。生产路径固定，但测试用 KIMI_DATA_DIR 切 fixture 根，
 * 不带 key 会让先跑的 fixture 结果污染后续真实数据断言（单跑过、全量挂）。
 */
let kimiListCache: { root: string; at: number; ttl: number; sessions: KimiSessionItem[] } | null = null;

export async function listKimiCodeSessions(opts?: { fresh?: boolean; ttlMs?: number }): Promise<KimiSessionItem[]> {
  const root = kimiBase();
  const cached = kimiListCache;
  if (!opts?.fresh && cached && cached.root === root && Date.now() - cached.at < cached.ttl) {
    return cached.sessions;
  }
  if (!fs.existsSync(sessionIndexPath())) {
    return [];
  }

  const indexContent = await fs.promises.readFile(sessionIndexPath(), 'utf-8');
  const indexItems = splitLines(indexContent)
    .filter(line => line.trim() !== '')
    .map(line => {
      try {
        return KimiSessionIndexItemSchema.parse(JSON.parse(line));
      } catch {
        return null;
      }
    })
    .filter(Boolean) as z.infer<typeof KimiSessionIndexItemSchema>[];

  const sessions: KimiSessionItem[] = [];
  for (const item of indexItems) {
    const statePath = path.join(item.sessionDir, 'state.json');
    try {
      const stateRaw = JSON.parse(await fs.promises.readFile(statePath, 'utf-8'));
      const state = KimiSessionStateSchema.parse(stateRaw);
      const stateUpdatedAt = new Date(state.updatedAt).getTime();
      const mark = await getKimiSessionActivityMark(item.sessionDir, stateUpdatedAt);
      sessions.push({
        sessionId: item.sessionId,
        sessionDir: item.sessionDir,
        workDir: item.workDir,
        title: state.title || state.lastPrompt || 'Untitled',
        createdAt: new Date(state.createdAt).getTime(),
        updatedAt: mark.updatedAt,
        dirtyMark: mark.dirtyMark,
      });
    } catch {
      const mark = await getKimiSessionActivityMark(item.sessionDir, 0);
      sessions.push({
        sessionId: item.sessionId,
        sessionDir: item.sessionDir,
        workDir: item.workDir,
        title: 'Untitled',
        createdAt: 0,
        updatedAt: mark.updatedAt,
        dirtyMark: mark.dirtyMark,
      });
    }
  }

  return (kimiListCache = { root, at: Date.now(), ttl: opts?.ttlMs ?? KIMI_LIST_TTL_MS, sessions }).sessions.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * listRefs 用：只读 index + wire mtime:size，不读 state.json。
 */
export type KimiSessionRef = {
  sessionId: string;
  sessionDir: string;
  workDir: string;
  dirtyMark: string;
  updatedAt: number;
};

export async function listKimiSessionRefs(): Promise<KimiSessionRef[]> {
  if (!fs.existsSync(sessionIndexPath())) return [];

  const indexContent = await fs.promises.readFile(sessionIndexPath(), 'utf-8');
  const indexItems = splitLines(indexContent)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      try {
        return KimiSessionIndexItemSchema.parse(JSON.parse(line));
      } catch {
        return null;
      }
    })
    .filter(Boolean) as z.infer<typeof KimiSessionIndexItemSchema>[];

  const refs: KimiSessionRef[] = [];
  await Promise.all(
    indexItems.map(async (item) => {
      // state.updatedAt 常滞后；活动以 wire mtime:size 为准
      let stateUpdatedAt = 0;
      try {
        const st = await fs.promises.stat(path.join(item.sessionDir, 'state.json'));
        stateUpdatedAt = Math.floor(st.mtimeMs);
      } catch {
        /* no state */
      }
      const mark = await getKimiSessionActivityMark(item.sessionDir, stateUpdatedAt);
      refs.push({
        sessionId: item.sessionId,
        sessionDir: item.sessionDir,
        workDir: item.workDir,
        dirtyMark: mark.dirtyMark,
        updatedAt: mark.updatedAt,
      });
    }),
  );
  return refs;
}

/** 按 id 取 KimiSessionItem（增量 sync） */
export async function getKimiSessionItemsByIds(sessionIds: string[]): Promise<KimiSessionItem[]> {
  if (!sessionIds.length) return [];
  const want = new Set(sessionIds);
  const refs = await listKimiSessionRefs();
  const matched = refs.filter((r) => want.has(r.sessionId));
  const sessions: KimiSessionItem[] = [];
  for (const r of matched) {
    let title = 'Untitled';
    let createdAt = 0;
    try {
      const stateRaw = JSON.parse(await fs.promises.readFile(path.join(r.sessionDir, 'state.json'), 'utf-8'));
      const state = KimiSessionStateSchema.parse(stateRaw);
      title = state.title || state.lastPrompt || 'Untitled';
      createdAt = new Date(state.createdAt).getTime();
    } catch {
      /* keep defaults */
    }
    sessions.push({
      sessionId: r.sessionId,
      sessionDir: r.sessionDir,
      workDir: r.workDir,
      title,
      createdAt,
      updatedAt: r.updatedAt,
      dirtyMark: r.dirtyMark,
    });
  }
  return sessions;
}

// ==================== Wire 事件解析 ====================

const KIMI_SUBAGENT_ID_SEP = '__';

/** 判断是否为模型别名占位 (如 subagent 的 __secondary__)，真实 model 在 llm.request.model */
const isModelAlias = (m?: string) => !!m && /^__.+__$/.test(m);

/** 裸 model id：`opencode-go/deepseek-v4-flash` → `deepseek-v4-flash` */
export function bareKimiModelId(m: string): string {
  const i = m.lastIndexOf('/');
  return i >= 0 ? m.slice(i + 1) : m;
}

/**
 * 同一槽位的两种记法合并：usage.record 常带 provider（`opencode-go/foo`），
 * llm.request 常是裸 id（`foo`）。别名视为空；同模型优先带 provider 的形式。
 */
export function preferKimiModel(a?: string, b?: string): string | undefined {
  const aa = a && !isModelAlias(a) ? a : undefined;
  const bb = b && !isModelAlias(b) ? b : undefined;
  if (!aa) return bb;
  if (!bb) return aa;
  if (aa === bb) return aa;
  if (aa.includes('/') && !bb.includes('/') && aa.endsWith(`/${bb}`)) return aa;
  if (bb.includes('/') && !aa.includes('/') && bb.endsWith(`/${aa}`)) return bb;
  return aa;
}

/**
 * llm.request 的模型口径：`modelAlias` 是会话配置的 provider/model (与 usage.record.model 同源)，
 * `model` 是上游裸 id；走中转时 (commandcode 等) `model` 可能是另一套 provider/id，
 * 直接采用会与 usage.record 分裂出第二个 model id。占位别名 (__secondary__) 时回退 model。
 */
export function resolveKimiRequestModel(e: { model?: unknown; modelAlias?: unknown }): string | undefined {
  const alias = typeof e.modelAlias === 'string' ? e.modelAlias.trim() : '';
  if (alias && !isModelAlias(alias)) return alias;
  const model = typeof e.model === 'string' ? e.model.trim() : '';
  return model && !isModelAlias(model) ? model : undefined;
}

/** 会话内：裸 id 仅在存在唯一 `provider/id` 时提升 */
export function buildKimiPreferredModelMap(models: Iterable<string | undefined>): Map<string, string> {
  const byBare = new Map<string, Set<string>>();
  for (const raw of models) {
    if (!raw || isModelAlias(raw)) continue;
    const bare = bareKimiModelId(raw);
    let set = byBare.get(bare);
    if (!set) {
      set = new Set();
      byBare.set(bare, set);
    }
    set.add(raw);
  }
  const map = new Map<string, string>();
  for (const [bare, forms] of byBare) {
    const prefixed = [...forms].filter(f => f.includes('/'));
    if (prefixed.length === 1) map.set(bare, prefixed[0]);
  }
  return map;
}

export function unifyKimiModelId(m: string | undefined, preferred: Map<string, string>): string | undefined {
  if (!m || isModelAlias(m)) return undefined;
  return preferred.get(bareKimiModelId(m)) || m;
}

/** models_used：去重并把裸 id 并入唯一的 provider/id */
export function collectKimiModelsUsed(models: Iterable<string | undefined>): string {
  const preferred = buildKimiPreferredModelMap(models);
  const set = new Set<string>();
  for (const raw of models) {
    const u = unifyKimiModelId(raw, preferred);
    if (u) set.add(u);
  }
  return Array.from(set).join(',');
}

export function parseKimiVirtualSessionId(sessionId: string): { rootSessionId: string; agentDir?: string } {
  const idx = sessionId.indexOf(KIMI_SUBAGENT_ID_SEP);
  if (idx === -1) return { rootSessionId: sessionId };
  return { rootSessionId: sessionId.slice(0, idx), agentDir: sessionId.slice(idx + KIMI_SUBAGENT_ID_SEP.length) };
}

export function buildKimiSubagentSessionId(rootSessionId: string, agentDir: string): string {
  return `${rootSessionId}${KIMI_SUBAGENT_ID_SEP}${agentDir}`;
}

export function parseAgentIdFromToolResult(output: unknown): string | undefined {
  if (typeof output !== 'string') return undefined;
  const m = output.match(/agent_id:\s*(agent-\d+)/);
  return m?.[1];
}

export type SwarmOutcomeInfo = { outcome?: string; errorInfo?: string; item?: string; bodyPreview?: string };

/** 解析 AgentSwarm tool result 中的 <subagent> 列表，提取 outcome / item / 错误信息 */
export function parseAgentSwarmResult(output: string): Record<string, SwarmOutcomeInfo> {
  const result: Record<string, SwarmOutcomeInfo> = {};
  // 匹配 <subagent agent_id="agent-N" ... outcome="...">...</subagent>
  const regex = /<subagent\s+([^>]*?)>([\s\S]*?)<\/subagent>/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(output)) !== null) {
    const attrs = match[1];
    const body = match[2].trim();
    const agentDir = attrs.match(/agent_id="([^"]+)"/)?.[1];
    if (!agentDir) continue;
    const outcome = attrs.match(/outcome="([^"]+)"/)?.[1];
    const item = attrs.match(/item="([^"]*)"/)?.[1];
    const isErr = outcome === 'failed' || outcome === 'aborted';
    result[agentDir] = {
      outcome,
      item,
      errorInfo: isErr && body ? body : undefined,
      bodyPreview: body ? body.slice(0, 160).replace(/\s+/g, ' ') : undefined,
    };
  }
  return result;
}

/** tool result 可能是 string 或 { output, isError } */
export function extractKimiToolOutputString(result: unknown): string | undefined {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    const o = result as { output?: unknown; content?: unknown };
    if (typeof o.output === 'string') return o.output;
    if (typeof o.content === 'string') return o.content;
  }
  return undefined;
}

/** 详情页 Agent / AgentSwarm tool part 上挂的子 agent 元数据 */
export type KimiSubagentToolAgentMeta = {
  agentDir?: string;
  item?: string;
  outcome?: string;
  errorInfo?: string;
  virtualSessionId?: string;
  /** completed body 摘要 / 错误预览 */
  bodyPreview?: string;
};

export type KimiSubagentToolMetadata = {
  kind: 'agent' | 'agentswarm';
  agents: KimiSubagentToolAgentMeta[];
  /** 单 Agent 时的子 session id（兼容 state.metadata.sessionId） */
  sessionId?: string;
  summary?: {
    completed: number;
    failed: number;
    aborted: number;
    started: number;
    total: number;
  };
};

function summarizeKimiSubagentAgents(agents: KimiSubagentToolAgentMeta[]): NonNullable<KimiSubagentToolMetadata['summary']> {
  const summary = { completed: 0, failed: 0, aborted: 0, started: 0, total: agents.length };
  for (const a of agents) {
    const o = (a.outcome || '').toLowerCase();
    if (o === 'completed' || o === 'done' || o === 'success') summary.completed += 1;
    else if (o === 'failed' || o === 'error') summary.failed += 1;
    else if (o === 'aborted') summary.aborted += 1;
    else summary.started += 1;
  }
  return summary;
}

/**
 * 从 Agent / AgentSwarm tool 的 args + result 构建前端可用的 metadata。
 * rootSessionId 可为虚拟 id，会自动取 root。
 */
export function buildKimiSubagentToolMetadata(params: {
  rootSessionId: string;
  toolName: string;
  args?: Record<string, unknown>;
  result?: unknown;
}): KimiSubagentToolMetadata | undefined {
  const name = (params.toolName || '').toLowerCase().replace(/[_-]/g, '');
  if (name !== 'agent' && name !== 'agentswarm') return undefined;

  const rootId = parseKimiVirtualSessionId(params.rootSessionId).rootSessionId;
  const args = params.args || {};
  const outStr = extractKimiToolOutputString(params.result);

  if (name === 'agent') {
    const agentDir = parseAgentIdFromToolResult(outStr);
    const outcome = outStr?.match(/status:\s*(\w+)/)?.[1];
    const desc = String(args.description || '').trim() || undefined;
    const agents: KimiSubagentToolAgentMeta[] = agentDir
      ? [{
          agentDir,
          item: desc,
          outcome,
          virtualSessionId: buildKimiSubagentSessionId(rootId, agentDir),
          bodyPreview: outcome === 'failed' || outcome === 'aborted'
            ? outStr?.slice(0, 160)
            : undefined,
          errorInfo: outcome === 'failed' || outcome === 'aborted' ? outStr?.slice(0, 2000) : undefined,
        }]
      : [];
    const sessionId = agentDir ? buildKimiSubagentSessionId(rootId, agentDir) : undefined;
    return {
      kind: 'agent',
      agents,
      sessionId,
      summary: summarizeKimiSubagentAgents(agents.length ? agents : [{ outcome: outStr ? undefined : 'started' }]),
    };
  }

  // AgentSwarm
  const items = Array.isArray(args.items) ? args.items.map(String) : [];
  const outcomeMap = outStr ? parseAgentSwarmResult(outStr) : {};
  const agents: KimiSubagentToolAgentMeta[] = [];

  if (Object.keys(outcomeMap).length > 0) {
    const dirs = Object.keys(outcomeMap).sort(
      (a, b) => parseInt(a.replace('agent-', ''), 10) - parseInt(b.replace('agent-', ''), 10),
    );
    for (const agentDir of dirs) {
      const info = outcomeMap[agentDir];
      agents.push({
        agentDir,
        item: info.item,
        outcome: info.outcome,
        errorInfo: info.errorInfo,
        bodyPreview: info.bodyPreview,
        virtualSessionId: buildKimiSubagentSessionId(rootId, agentDir),
      });
    }
  } else if (items.length > 0) {
    // 运行中 / 启动前被拒：按 items 占位，尚无 agentDir 则无法跳转
    const rejected = !!outStr && !outStr.includes('<subagent');
    for (const item of items) {
      agents.push({
        item,
        outcome: rejected ? 'failed' : 'started',
        bodyPreview: rejected ? outStr?.slice(0, 160) : undefined,
        errorInfo: rejected ? outStr?.slice(0, 2000) : undefined,
      });
    }
  }

  return {
    kind: 'agentswarm',
    agents,
    summary: summarizeKimiSubagentAgents(agents),
  };
}

function listKimiAgentDirs(sessionDir: string): string[] {
  const agentsDir = path.join(sessionDir, 'agents');
  if (!fs.existsSync(agentsDir)) return [];
  try {
    return fs.readdirSync(agentsDir)
      .filter(d => d !== 'main' && /^agent-\d+$/.test(d))
      .sort((a, b) => parseInt(a.replace('agent-', ''), 10) - parseInt(b.replace('agent-', ''), 10));
  } catch {
    return [];
  }
}

/** state.json.agents：运行中即可拿到 agentDir ↔ swarmItem 映射 */
function readKimiStateAgents(sessionDir: string): Record<string, { swarmItem?: string; type?: string; parentAgentId?: string | null }> {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(sessionDir, 'state.json'), 'utf-8'));
    return (raw?.agents && typeof raw.agents === 'object') ? raw.agents : {};
  } catch {
    return {};
  }
}

/**
 * 为一次 AgentSwarm 调用解析关联的 agent 目录。
 * - 已完成：优先用 result 中的 agent_id
 * - 运行中：用 state.json.swarmItem 对齐 items，再回退到尚未认领的 agent-* 目录
 */
function resolveSwarmAgentBindings(params: {
  items: string[];
  outcomeMap: Record<string, SwarmOutcomeInfo>;
  agentDirs: string[];
  stateAgents: Record<string, { swarmItem?: string }>;
  seen: Set<string>;
}): Array<{ agentDir: string; item?: string; outcome?: string; errorInfo?: string }> {
  const { items, outcomeMap, agentDirs, stateAgents, seen } = params;
  const bindings: Array<{ agentDir: string; item?: string; outcome?: string; errorInfo?: string }> = [];
  const used = new Set<string>();

  const push = (agentDir: string, item?: string, info?: SwarmOutcomeInfo) => {
    if (!agentDir || seen.has(agentDir) || used.has(agentDir)) return;
    used.add(agentDir);
    bindings.push({
      agentDir,
      item: item ?? info?.item,
      outcome: info?.outcome,
      errorInfo: info?.errorInfo,
    });
  };

  // 1) result 已返回：按 agent_id 绑定
  for (const [agentDir, info] of Object.entries(outcomeMap)) {
    push(agentDir, info.item, info);
  }
  if (bindings.length > 0) return bindings;

  // 2) 运行中：按 swarmItem / items 顺序绑定已出现的 agent 目录
  const unclaimed = agentDirs.filter(d => !seen.has(d));
  for (const item of items) {
    const byState = unclaimed.find(d => !used.has(d) && stateAgents[d]?.swarmItem === item);
    if (byState) {
      push(byState, item, { outcome: 'started' });
      continue;
    }
    const next = unclaimed.find(d => !used.has(d));
    if (next) push(next, item, { outcome: 'started' });
  }

  // items 为空时，仍把本轮尚未认领且在 state 中标记为 sub 的目录挂上
  if (items.length === 0) {
    for (const agentDir of unclaimed) {
      if (used.has(agentDir)) continue;
      if (stateAgents[agentDir] && stateAgents[agentDir].swarmItem === undefined) continue;
      push(agentDir, stateAgents[agentDir]?.swarmItem, { outcome: 'started' });
    }
  }

  return bindings;
}

/** 扫描 main wire，提取 Agent / AgentSwarm 子会话元数据（含运行中） */
export async function listKimiSubagentsFromMainWire(sessionDir: string, rootSessionId: string): Promise<KimiSubagentMeta[]> {
  const events = await readWireEvents(sessionDir, 'main');
  const loopEvents = events.filter(e => e.type === 'context.append_loop_event') as any[];
  const callById = new Map<string, any>();
  const resultByParentId = new Map<string, any>();
  // tool.call 可能同时带 toolCallId(call_*) 与内部 uuid 且二者不同,
  // tool.result 的 parentUuid 指向的是内部 uuid —— 两套键都要索引, 否则 result 配不上 call
  for (const row of loopEvents) {
    const evt = row.event;
    if (evt?.type === 'tool.call') {
      if (evt.toolCallId) callById.set(evt.toolCallId, evt);
      if (evt.uuid && evt.uuid !== evt.toolCallId) callById.set(evt.uuid, evt);
    } else if (evt?.type === 'tool.result') {
      if (evt.parentUuid) resultByParentId.set(evt.parentUuid, evt.result);
      if (evt.toolCallId && evt.toolCallId !== evt.parentUuid) resultByParentId.set(evt.toolCallId, evt.result);
    }
  }

  const metas: KimiSubagentMeta[] = [];
  const seen = new Set<string>();
  const agentDirs = listKimiAgentDirs(sessionDir);
  const stateAgents = readKimiStateAgents(sessionDir);

  // 1. Agent tool 创建的子会话（已完成：靠 tool.result 中的 agent_id）
  for (const row of loopEvents) {
    const evt = row.event;
    if (evt?.type !== 'tool.result') continue;
    const parentUuid = evt.parentUuid || evt.toolCallId;
    const callEvt = parentUuid ? callById.get(parentUuid) : undefined;
    if (!callEvt || callEvt.name !== 'Agent') continue;
    const agentDir = parseAgentIdFromToolResult(evt.result?.output);
    if (!agentDir || seen.has(agentDir)) continue;
    seen.add(agentDir);
    const args = callEvt.args || {};
    const display = callEvt.display || {};
    const prompt = String(args.prompt || display.prompt || '');
    const out = typeof evt.result?.output === 'string' ? evt.result.output : '';
    const statusMatch = out.match(/status:\s*(\w+)/);
    const outcome = statusMatch?.[1];
    const isErr = outcome === 'failed' || outcome === 'aborted';
    metas.push({
      virtualSessionId: buildKimiSubagentSessionId(rootSessionId, agentDir),
      rootSessionId,
      parentSessionId: rootSessionId,
      agentDir,
      toolCallId: callEvt.toolCallId || callEvt.uuid,
      subagentType: String(args.subagent_type || display.agent_name || 'subagent'),
      description: (args.description || callEvt.description || display.description) as string | undefined,
      promptPreview: prompt.slice(0, 200),
      outcome,
      errorInfo: isErr ? out.slice(0, 2000) : undefined,
    });
  }

  // 1b. Agent tool 仍在运行：result 未到，但 agents/ 或 state.json 已有目录
  const pendingAgentCalls = Array.from(callById.values()).filter(c => {
    if (c?.name !== 'Agent') return false;
    const id = c.toolCallId || c.uuid;
    return id && !resultByParentId.has(id);
  });
  if (pendingAgentCalls.length > 0) {
    const unclaimed = agentDirs.filter(d => !seen.has(d));
    for (let i = 0; i < pendingAgentCalls.length; i++) {
      const callEvt = pendingAgentCalls[i];
      const agentDir = unclaimed[i];
      if (!agentDir) break;
      seen.add(agentDir);
      const args = callEvt.args || {};
      const display = callEvt.display || {};
      const prompt = String(args.prompt || display.prompt || '');
      metas.push({
        virtualSessionId: buildKimiSubagentSessionId(rootSessionId, agentDir),
        rootSessionId,
        parentSessionId: rootSessionId,
        agentDir,
        toolCallId: callEvt.toolCallId || callEvt.uuid,
        subagentType: String(args.subagent_type || display.agent_name || 'subagent'),
        description: (args.description || callEvt.description || display.description) as string | undefined,
        promptPreview: prompt.slice(0, 200),
        outcome: 'started',
      });
    }
  }

  // 2. AgentSwarm：完成态用 result；运行中用 items + 磁盘/state 即时暴露
  for (const callEvt of Array.from(callById.values())) {
    if (callEvt?.name !== 'AgentSwarm') continue;
    const args = callEvt.args || {};
    const display = callEvt.display || {};
    const items = Array.isArray(args.items) ? args.items.map(String) : [];
    const baseDesc = String(args.description || display.description || callEvt.description || 'AgentSwarm');
    const subagentType = String(args.subagent_type || display.agent_name || 'swarm');
    const promptTemplate = String(args.prompt_template || '');
    const toolCallId = callEvt.toolCallId || callEvt.uuid;
    const swarmResult = toolCallId
      ? (resultByParentId.get(toolCallId) ?? (callEvt.uuid ? resultByParentId.get(callEvt.uuid) : undefined))
      : undefined;
    const outcomeMap = typeof swarmResult?.output === 'string'
      ? parseAgentSwarmResult(swarmResult.output)
      : ({} as Record<string, SwarmOutcomeInfo>);

    // 无 result 且磁盘上也还没有任何未认领 agent → 可能被框架拒绝，跳过
    const hasOutcome = Object.keys(outcomeMap).length > 0;
    const hasLiveAgents = agentDirs.some(d => !seen.has(d));
    if (!hasOutcome && !hasLiveAgents && items.length === 0) continue;

    const bindings = resolveSwarmAgentBindings({
      items,
      outcomeMap,
      agentDirs,
      stateAgents,
      seen,
    });
    // 运行中但目录尚未创建：仍不生成空壳，等 agent 目录落地后再展示
    if (bindings.length === 0) continue;

    for (const binding of bindings) {
      if (seen.has(binding.agentDir)) continue;
      seen.add(binding.agentDir);
      const item = binding.item;
      const promptPreview = item
        ? promptTemplate.replace(/\{\{item\}\}/g, item).slice(0, 200)
        : promptTemplate.slice(0, 200);
      metas.push({
        virtualSessionId: buildKimiSubagentSessionId(rootSessionId, binding.agentDir),
        rootSessionId,
        parentSessionId: rootSessionId,
        agentDir: binding.agentDir,
        toolCallId: toolCallId || '',
        subagentType,
        description: item ? `${baseDesc} - ${item}` : baseDesc,
        promptPreview,
        outcome: binding.outcome || (hasOutcome ? undefined : 'started'),
        errorInfo: binding.errorInfo,
      });
    }
  }

  // 3. 兜底：磁盘上已有、但 wire 未关联到的 agent（异常路径 / 元数据缺失）
  for (const agentDir of agentDirs) {
    if (seen.has(agentDir)) continue;
    seen.add(agentDir);
    const swarmItem = stateAgents[agentDir]?.swarmItem;
    metas.push({
      virtualSessionId: buildKimiSubagentSessionId(rootSessionId, agentDir),
      rootSessionId,
      parentSessionId: rootSessionId,
      agentDir,
      toolCallId: '',
      subagentType: 'subagent',
      description: swarmItem ? `swarm: ${swarmItem}` : agentDir,
      outcome: 'started',
    });
  }

  return metas;
}

async function readWireEvents(sessionDir: string, agentKey = 'main'): Promise<z.infer<typeof KimiWireEventSchema>[]> {
  const wirePath = path.join(sessionDir, 'agents', agentKey, 'wire.jsonl');
  // mtime 校验缓存: 同一 session 的 main wire 在 list 流程中会被读多次 (subagent 枚举 + 消息重建)
  // 异步读取, 多 session 并发时 IO 与 parse 可交错
  return (await readJsonlCachedAsync(wirePath)) ?? [];
}

/** kimi turn 终态信号 */
export type KimiTurnOutcome = {
  /** 用户主动取消（Esc / turn.cancel user_cancelled / prompt.aborted） */
  cancelled: boolean;
  /** 取消 / 失败原因（wire 原样） */
  reason?: string;
  /** 最后一轮是否以异常收尾（turn.ended failed / step.end finishReason=error） */
  failed: boolean;
};

/**
 * 读 main wire 的 turn 终态信号。
 *
 * 背景：kimi 用户取消 / 模型连续报错时，wire 尾部只落
 * turn.cancel(user_cancelled) → turn.ended(reason=cancelled) → prompt.aborted，
 * 且随后还会追加一条 injection 形态的 user 消息（system-reminder）。
 * checkSessionStatus 看到「最后一条是 user」只能判 in-progress → 页面永远挂「进行中」。
 *
 * 主信号用 kimi 自己写的 turn 结论（turn.ended 的 reason）；
 * 老 session 没有 turn.ended 时回退到 turn.cancel / prompt.aborted / step.end error。
 */
export async function readKimiTurnOutcome(sessionDir: string, agentKey = 'main'): Promise<KimiTurnOutcome> {
  const events = await readWireEvents(sessionDir, agentKey);
  if (!events.length) return { cancelled: false, failed: false };

  /** 取消后又开始新的一轮 → 不算终态 */
  const isActivityEvent = (row: any): boolean => {
    if (!row || typeof row !== 'object') return false;
    if (row.type === 'turn.prompt') return true;
    if (row.type === 'context.append_loop_event') {
      return row.event?.type === 'step.begin';
    }
    if (row.type === 'context.append_message') {
      return row.message?.origin?.kind === 'user';
    }
    return false;
  };

  // 1) 主信号：最后一个 turn.ended 的 reason（cancelled / failed / completed）
  let turnIdx = -1;
  let turnReason: string | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const row: any = events[i];
    if (row?.type !== 'turn.ended') continue;
    turnIdx = i;
    turnReason = typeof row.reason === 'string' ? row.reason : undefined;
    break;
  }
  const resumed = turnIdx >= 0 && events.slice(turnIdx + 1).some(isActivityEvent);
  if (turnIdx >= 0 && !resumed) {
    if (turnReason === 'cancelled') return { cancelled: true, reason: turnReason, failed: false };
    if (turnReason === 'failed') return { cancelled: false, reason: turnReason, failed: true };
  }

  // 2) 回退：turn.cancel(user_cancelled) / prompt.aborted
  let cancelIdx = -1;
  let cancelReason: string | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const row: any = events[i];
    if (row?.type === 'turn.cancel' && row.reason === 'user_cancelled') {
      cancelIdx = i;
      cancelReason = 'user_cancelled';
      break;
    }
    if (row?.type === 'prompt.aborted') {
      cancelIdx = i;
      cancelReason = 'prompt_aborted';
      break;
    }
  }
  const cancelled = cancelIdx >= 0 && !events.slice(cancelIdx + 1).some(isActivityEvent);

  // 3) 回退：最后一轮 step.end 以 error 收尾（模型连续报错，用户随后放弃）
  let failed = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const row: any = events[i];
    if (row?.type !== 'context.append_loop_event') continue;
    if (row.event?.type !== 'step.end') continue;
    // 该 step 之后又开了新一轮 → 只是历史失败，不是终态
    const resumedAfter = events.slice(i + 1).some(isActivityEvent);
    failed = row.event.finishReason === 'error' && !resumedAfter;
    break;
  }

  return { cancelled, reason: cancelReason ?? turnReason, failed };
}

function extractTextFromContent(content: unknown[]): string {
  if (!Array.isArray(content)) return '';
  return content
    .map(c => (typeof c === 'object' ? (c as any).text || (c as any).think || '' : String(c)))
    .filter(Boolean)
    .join('\n');
}

/**
 * 剥掉 kimi harness 注入到 user prompt 头部的 <git-context> 块。
 * subagent 首条 prompt(system_trigger) = git 快照 + 父 agent 下发的任务正文，
 * 不剥的话列表预览/标题只剩「Working directory: …」这类噪音，看不出在干嘛。
 */
const GIT_CONTEXT_BLOCK = /<\s*git-context\s*>[\s\S]*?<\s*\/\s*git-context\s*>/gi;
const GIT_CONTEXT_TAIL = /<\s*git-context\s*>[\s\S]*$/i;

export function stripKimiPromptInjection(text: string): string {
  if (!text) return '';
  let out = text.replace(GIT_CONTEXT_BLOCK, '');
  out = out.replace(GIT_CONTEXT_TAIL, '');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * wire 里 content.part 是流式 delta (常见 1~20 字), 不是完整段落.
 * 连续同类型必须拼接; 各成一块再用 \n join 会在 web markdown 里炸出假换行.
 */
export function appendKimiStreamedPart(
  parts: Array<{ type: string; text?: string; state?: string }>,
  type: 'text' | 'reasoning',
  text: string,
) {
  if (!text) return;
  const last = parts[parts.length - 1];
  if (last?.type === type) {
    last.text = (last.text || '') + text;
    return;
  }
  parts.push({ type, text, state: 'done' });
}

function extractThinkingFromContent(content: unknown[]): string {
  if (!Array.isArray(content)) return '';
  return content
    .map(c => (typeof c === 'object' ? (c as any).think || '' : ''))
    .filter(Boolean)
    .join('\n');
}

/** usage 紧跟 step.end 的容忍。窗口内的 record 优先按 [begin, end] 归步。 */
const USAGE_AFTER_END_MS = 10_000;

type KimiUsageTarget = {
  beginTime: number;
  endTime?: number;
  retryCount?: number;
  stepUsage: KimiUsage;
  model?: string;
};

function usageAmount(u: KimiUsage): number {
  return u.inputOther + u.output + u.inputCacheRead + u.inputCacheCreation;
}

function applyKimiUsage(step: KimiUsageTarget, rec: { usage?: Partial<KimiUsage>; model?: string }) {
  const u = rec.usage;
  const delta: KimiUsage = {
    inputOther: u?.inputOther || 0,
    output: u?.output || 0,
    inputCacheRead: u?.inputCacheRead || 0,
    inputCacheCreation: u?.inputCacheCreation || 0,
  };
  if (usageAmount(step.stepUsage) === 0) {
    step.stepUsage = delta;
  } else {
    step.stepUsage = {
      inputOther: step.stepUsage.inputOther + delta.inputOther,
      output: step.stepUsage.output + delta.output,
      inputCacheRead: step.stepUsage.inputCacheRead + delta.inputCacheRead,
      inputCacheCreation: step.stepUsage.inputCacheCreation + delta.inputCacheCreation,
    };
  }
  if (!step.model && rec.model) step.model = rec.model;
}

/**
 * 把 usage.record 归到 step。
 * record 在模型返回时就写，step.end 要等 tool.result。工具跑超过 10s 时，
 * 按 step.end 就近匹配会把这条用量贴到上一步，短 stream 窗口上的 decode TPS 被放大。
 * 先认 [begin, end] 内的 record，落在 end 之后的才退回「距 step.end 10s 内」。
 */
export function assignKimiUsageRecords(
  steps: KimiUsageTarget[],
  records: Array<{ time?: number; usage?: Partial<KimiUsage>; model?: string }>,
): void {
  const sortedUsage = [...records].sort((a, b) => (a.time || 0) - (b.time || 0));
  const used = new Set<number>();
  const live = steps.filter(s => !s.retryCount);

  const pickDuring = (t: number): KimiUsageTarget | undefined => {
    let best: KimiUsageTarget | undefined;
    for (const step of live) {
      if (t < step.beginTime) continue;
      if (step.endTime != null && t > step.endTime) continue;
      if (!best || step.beginTime >= best.beginTime) best = step;
    }
    return best;
  };

  const pickAfterEnd = (t: number): KimiUsageTarget | undefined => {
    let best: KimiUsageTarget | undefined;
    let bestDiff = Infinity;
    for (const step of live) {
      const diff = Math.abs(t - (step.endTime ?? step.beginTime));
      if (diff <= USAGE_AFTER_END_MS && diff < bestDiff) {
        bestDiff = diff;
        best = step;
      }
    }
    return best;
  };

  for (let i = 0; i < sortedUsage.length; i++) {
    const t = sortedUsage[i].time || 0;
    const step = pickDuring(t) || pickAfterEnd(t);
    if (!step) continue;
    used.add(i);
    applyKimiUsage(step, sortedUsage[i]);
  }

  // 仍没人要的 record 贴到最近的空 step，避免静默丢 token；空的没有才累加到最近一步
  for (let i = 0; i < sortedUsage.length; i++) {
    if (used.has(i)) continue;
    const t = sortedUsage[i].time || 0;
    let best: KimiUsageTarget | undefined;
    let bestDiff = Infinity;
    let empty: KimiUsageTarget | undefined;
    let emptyDiff = Infinity;
    for (const step of live) {
      const diff = Math.abs(t - (step.endTime ?? step.beginTime));
      if (diff < bestDiff) { bestDiff = diff; best = step; }
      if (usageAmount(step.stepUsage) === 0 && diff < emptyDiff) { emptyDiff = diff; empty = step; }
    }
    const pick = empty ?? best;
    if (pick) applyKimiUsage(pick, sortedUsage[i]);
  }
}

// ==================== 消息重建 ====================

export async function listKimiCodeMessages(params: {
  sessionId: string;
  sessionDir?: string;
  agentKey?: string;
}): Promise<KimiMessageItem[]> {
  const { sessionId, sessionDir, agentKey: agentKeyParam } = params;
  const parsed = parseKimiVirtualSessionId(sessionId);
  const agentKey = agentKeyParam || parsed.agentDir || 'main';
  const rootSessionId = parsed.rootSessionId;
  const dir = sessionDir || await findSessionDir(rootSessionId);
  if (!dir) {
    throw new Error(`Kimi session not found: ${sessionId}`);
  }
  const messageSessionId = parsed.agentDir ? sessionId : rootSessionId;

  const events = await readWireEvents(dir, agentKey);
  const messages: KimiMessageItem[] = [];

  const isSubagentWire = agentKey !== 'main';

  // 从 context.append_message / turn.prompt 中提取用户消息
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (event.type === 'context.append_message') {
      const msg = (event as any).message;
      const okUser = msg?.role === 'user' && (
        msg?.origin?.kind === 'user' || (isSubagentWire && msg?.origin?.kind === 'system_trigger')
      );
      if (okUser) {
        const origin = msg?.origin?.kind === 'user' ? classifyKimiUserQueueOrigin(events, i) : undefined;
        const text = stripKimiPromptInjection(extractTextFromContent(msg.content));
        // 纯 harness 注入（剥完只剩空）不算一轮用户输入，丢掉避免污染 prompts 与计数
        if (text) {
          messages.push({
            // 稳定 uuid：轮询重拉 detail 时保持一致，避免前端消息 id 漂移
            uuid: `kimi-user-${(event as any).time || 'append'}`,
            sessionId: messageSessionId,
            role: 'user',
            timestamp: (event as any).time || Date.now(),
            text,
            thinking: undefined,
            toolCalls: [],
            cwd: undefined,
            ...(origin ? { origin } : {}),
          });
        }
      }
    }
  }

  // 如果没有用户消息，尝试 turn.prompt
  if (messages.length === 0) {
    for (const event of events) {
      if (event.type === 'turn.prompt') {
        const e = event as any;
        const okPrompt = e.origin?.kind === 'user' || !e.origin?.kind
          || (isSubagentWire && (e.origin?.kind === 'system_trigger' || e.origin?.name === 'subagent'));
        if (okPrompt) {
          const text = stripKimiPromptInjection(extractTextFromContent(e.input));
          if (text) {
            messages.push({
              // 稳定 uuid：轮询重拉 detail 时保持一致，避免前端消息 id 漂移
              uuid: `kimi-user-${e.time || 'prompt'}`,
              sessionId: messageSessionId,
              role: 'user',
              timestamp: e.time || Date.now(),
              text,
              thinking: undefined,
              toolCalls: [],
            });
          }
        }
      }
    }
  }

  // 按时间排序用户消息
  messages.sort((a, b) => a.timestamp - b.timestamp);

  // 按 turnId 聚合 assistant loop events
  const loopEvents = events.filter(e => e.type === 'context.append_loop_event') as any[];
  const usageRecords = events.filter(e => e.type === 'usage.record') as any[];

  // 顶层 turn.step.retrying 事件：失败 attempt 的重试记录（不在 loopEvents 内）
  const retryByAttemptId = new Map<string, { count: number; waitMs: number; rateLimit429: boolean }>();
  for (const e of events as any[]) {
    if (e.type !== 'turn.step.retrying') continue;
    const id = String(e.stepId || '');
    if (!id) continue;
    const cur = retryByAttemptId.get(id) || { count: 0, waitMs: 0, rateLimit429: false };
    cur.count += 1;
    cur.waitMs += e.delayMs || 0;
    if (e.statusCode === 429 || e.errorName === 'APIProviderRateLimitError') cur.rateLimit429 = true;
    retryByAttemptId.set(id, cur);
  }

  // thinkingEffort: llm.request.turnStep → effort；config.update 作 fallback
  // model: usage.record 的 model 可能是别名 (如 subagent 的 __secondary__)，真实 model 在 llm.request (见 resolveKimiRequestModel)
  const effortByTurnStep = new Map<string, string>();
  const llmRequestEfforts: Array<{ time: number; effort: string }> = [];
  const modelByTurnStep = new Map<string, string>();
  const llmRequestModels: Array<{ time: number; model: string }> = [];
  let lastConfigEffort: string | undefined;
  for (const e of events as any[]) {
    if (e.type === 'config.update' && e.thinkingEffort) {
      lastConfigEffort = String(e.thinkingEffort);
    } else if (e.type === 'llm.request') {
      if (e.thinkingEffort) {
        const effort = String(e.thinkingEffort);
        if (e.turnStep) effortByTurnStep.set(String(e.turnStep), effort);
        if (typeof e.time === 'number') llmRequestEfforts.push({ time: e.time, effort });
      }
      const m = resolveKimiRequestModel(e);
      if (m) {
        if (e.turnStep) modelByTurnStep.set(String(e.turnStep), m);
        if (typeof e.time === 'number') llmRequestModels.push({ time: e.time, model: m });
      }
    }
  }
  llmRequestEfforts.sort((a, b) => a.time - b.time);
  llmRequestModels.sort((a, b) => a.time - b.time);

  // 识别 Kimi Code 的 context compaction 区间，避免其产生的 usage.record 被误配给普通 step
  const compactRanges = getKimiCompactRanges(events);
  const compactUsageRecords: typeof usageRecords = [];
  const normalUsageRecords: typeof usageRecords = [];
  for (const u of usageRecords) {
    const inCompact = compactRanges.some(r => u.time >= r.beginTime && u.time <= r.completeTime);
    if (inCompact) {
      compactUsageRecords.push(u);
    } else {
      normalUsageRecords.push(u);
    }
  }

  // 每个 step 通过 stepUuid 聚合，保留外层 event time
  // tool.result 通常只有 parentUuid/toolCallId，无 stepUuid，需回挂到对应 tool.call 的 step
  const stepsByUuid = new Map<string, any[]>();
  const toolCallStepMap = new Map<string, string>(); // toolCallId -> stepUuid
  // tool.call 的外层 time(ms)，tool.result 按 toolCallId(次选 uuid) 配成 state.time
  const toolCallTimeById = new Map<string, number>();
  for (const e of loopEvents) {
    const evt = { ...e.event, _outerTime: e.time };
    if (evt.type === 'tool.call') {
      const callId = evt.toolCallId || evt.uuid;
      const callStep = evt.stepUuid;
      if (callId && callStep) toolCallStepMap.set(callId, callStep);
      if (typeof e.time === 'number' && Number.isFinite(e.time)) {
        if (evt.toolCallId) toolCallTimeById.set(evt.toolCallId, e.time);
        if (evt.uuid && evt.uuid !== evt.toolCallId) toolCallTimeById.set(evt.uuid, e.time);
      }
    }
  }
  for (const e of loopEvents) {
    const evt = { ...e.event, _outerTime: e.time };
    let stepUuid = evt.stepUuid || evt.uuid;
    if (!stepUuid && evt.type === 'tool.result') {
      stepUuid = toolCallStepMap.get(evt.toolCallId || evt.parentUuid);
    }
    if (!stepUuid) continue;
    if (!stepsByUuid.has(stepUuid)) {
      stepsByUuid.set(stepUuid, []);
    }
    stepsByUuid.get(stepUuid)!.push(evt);
  }

  // 构建 step 元数据列表，便于按时间排序并与 usage.record 匹配
  type StepBuilder = {
    uuid: string;
    turnId: string;
    events: any[];
    beginTime: number;
    endTime?: number;
    stepUsage: KimiUsage;
    model?: string;
    thinkingEffort?: string;
    /** 本 attempt 触发的重试次数（turn.step.retrying 挂在失败 attempt 的 uuid 上） */
    retryCount?: number;
    retryWaitMs?: number;
    rateLimit429?: boolean;
  };

  const allSteps: StepBuilder[] = [];
  for (const [uuid, stepEvents] of stepsByUuid) {
    const first = stepEvents[0];
    const turnId = first?.turnId || 'unknown';
    const beginEvt = stepEvents.find(e => e.type === 'step.begin');
    const endEvt = stepEvents.find(e => e.type === 'step.end');
    const beginTime = beginEvt?._outerTime || stepEvents[0]?._outerTime || 0;
    const endTime = endEvt?._outerTime;
    // 顶层 turn.step.retrying: 429 限流等失败重试, stepId 指向失败 attempt 的 uuid
    const retry = retryByAttemptId.get(uuid);
    allSteps.push({
      uuid,
      turnId,
      events: stepEvents,
      beginTime,
      endTime,
      stepUsage: { inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0 },
      retryCount: retry?.count,
      retryWaitMs: retry?.waitMs,
      rateLimit429: retry?.rateLimit429,
    });
  }

  // usage.record 在模型返回时写入，长工具会把 step.end 拖出 10s 匹配窗
  const sortedSteps = allSteps.sort((a, b) => a.beginTime - b.beginTime);
  assignKimiUsageRecords(sortedSteps, normalUsageRecords);

  // 把 step 按 turnId 分组，并匹配 thinkingEffort（优先 turnStep，其次时间最近 llm.request）
  const stepsByTurn = new Map<string, StepBuilder[]>();
  for (const step of sortedSteps) {
    const turnId = step.turnId;
    if (turnId === 'unknown') continue;
    if (!stepsByTurn.has(turnId)) {
      stepsByTurn.set(turnId, []);
    }
    stepsByTurn.get(turnId)!.push(step);
  }
  Array.from(stepsByTurn.entries()).forEach(([turnId, steps]) => {
    steps.forEach((step, idx) => {
      // model：usage.record 可能是别名；llm.request 常是裸 id。同模型优先带 provider
      let realModel = modelByTurnStep.get(`${turnId}.${idx + 1}`);
      if (!realModel) {
        const mEnd = step.endTime ?? step.beginTime + 60_000;
        let mBest: { model: string; diff: number } | null = null;
        for (const r of llmRequestModels) {
          if (r.time < step.beginTime - 50) continue;
          if (r.time > mEnd + 2_000) break;
          const diff = Math.abs(r.time - step.beginTime);
          if (!mBest || diff < mBest.diff) mBest = { model: r.model, diff };
        }
        realModel = mBest?.model;
      }
      step.model = preferKimiModel(step.model, realModel);

      const byKey = effortByTurnStep.get(`${turnId}.${idx + 1}`);
      if (byKey) {
        step.thinkingEffort = byKey;
        return;
      }
      // 时间匹配：step 区间内或 begin 后最近的 llm.request
      const end = step.endTime ?? step.beginTime + 60_000;
      let best: { effort: string; diff: number } | null = null;
      for (const r of llmRequestEfforts) {
        if (r.time < step.beginTime - 50) continue;
        if (r.time > end + 2_000) break;
        const diff = Math.abs(r.time - step.beginTime);
        if (!best || diff < best.diff) best = { effort: r.effort, diff };
      }
      step.thinkingEffort = best?.effort || lastConfigEffort;
    });
  });

  // 无 usage.record 的 step 只拿到 llm.request 裸 id；会话内提升为唯一 provider/id
  const preferredModels = buildKimiPreferredModelMap([
    ...sortedSteps.map(s => s.model),
    ...llmRequestModels.map(r => r.model),
    ...modelByTurnStep.values(),
  ]);
  for (const step of sortedSteps) {
    step.model = unifyKimiModelId(step.model, preferredModels);
  }

  // kimi 的 turnId 从 0 开始，对应第 1 条用户消息后的 assistant 回复
  // 每个 step 生成一条独立的 assistant message，与 opencode 多 step 消息语义对齐
  const assistantMessages: KimiMessageItem[] = [];

  // 同 turn 内连续失败 attempt（429 重试）的 retry 数据先聚合，归入下一条真实 assistant message
  // turn 全失败时带不到载体 → carriedRetry 延迟到下一个有输出的 turn
  let carriedRetry = { count: 0, waitMs: 0, rateLimit429: false };

  // turnId → user uuid：用 turn.prompt 自带的 turnId 精确配对。
  // 不能用 turnIdx 索引 user 列表：task 等后台 turn 有 turnId 但不在 userMessages 里，会导致后续下标整体错位甚至越界丢 parentID
  const turnPromptToUserUuid = new Map<string, string>();
  const claimedUserIdx = new Set<number>();
  for (const event of events as any[]) {
    if (event.type !== 'turn.prompt') continue;
    const okOrigin = event.origin?.kind === 'user' || !event.origin?.kind
      || (isSubagentWire && (event.origin?.kind === 'system_trigger' || event.origin?.name === 'subagent'));
    if (!okOrigin || event.turnId === undefined) continue;
    const text = stripKimiPromptInjection(extractTextFromContent(event.input));
    if (!text) continue;
    const promptTime = event.time || 0;
    let bestIdx = -1;
    let bestDiff = Infinity;
    for (let i = 0; i < messages.length; i++) {
      if (claimedUserIdx.has(i)) continue;
      const diff = Math.abs(messages[i].timestamp - promptTime);
      if (diff < bestDiff) { bestDiff = diff; bestIdx = i; }
    }
    if (bestIdx >= 0 && bestDiff <= 10_000) {
      turnPromptToUserUuid.set(String(event.turnId), messages[bestIdx].uuid);
      claimedUserIdx.add(bestIdx);
    }
  }

  // 无独立用户 prompt 的 turn（如 kind=task 后台通知）归到其开始前最近一条 user
  const resolveTurnParentUuid = (turnId: string, steps: StepBuilder[]): string | undefined => {
    const direct = turnPromptToUserUuid.get(turnId);
    if (direct) return direct;
    const turnStart = steps[0]?.beginTime || 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].timestamp <= turnStart) return messages[i].uuid;
    }
    return undefined;
  };

  for (const [turnId, steps] of stepsByTurn) {
    if (turnId === 'unknown') continue;

    const parentUserUuid = resolveTurnParentUuid(turnId, steps);

    // 同 turn 内连续失败 attempt（429 重试）的 retry 数据先聚合，归入下一条真实 assistant message
    let pendingRetry = carriedRetry;
    carriedRetry = { count: 0, waitMs: 0, rateLimit429: false };
    let lastTurnAssistantMsg: KimiMessageItem | undefined;

    for (const step of steps) {
      const stepEvents = step.events;
      const toolCalls: KimiToolCallItem[] = [];
      const parts: any[] = [];
      const toolPartIndexByCallId = new Map<string, number>();
      const pendingToolCalls = new Map<string, KimiToolCallItem>();
      let latencyMs: number | undefined;
      let streamDurationMs: number | undefined;
      let finishReason: string | undefined;
      let lastStepEndTime: number | undefined;
      let model: string | undefined;

      for (const evt of stepEvents) {
        if (evt.type === 'content.part') {
          const part = evt.part;
          if (part?.type === 'text' && part.text) {
            appendKimiStreamedPart(parts, 'text', part.text);
          } else if (part?.type === 'think' && part.think) {
            appendKimiStreamedPart(parts, 'reasoning', part.think);
          }
        } else if (evt.type === 'tool.call') {
          const tc: KimiToolCallItem = {
            toolCallId: evt.toolCallId || evt.uuid,
            name: evt.name,
            args: evt.args || {},
            description: evt.description,
          };
          toolCalls.push(tc);
          pendingToolCalls.set(tc.toolCallId, tc);
          // 进行中先记起点 (只有 start, 无 end), 供前端「运行中」读秒; result 到达后再补齐区间
          const callStart = toolCallTimeById.get(tc.toolCallId);
          const toolPart: any = {
            type: 'tool',
            tool: tc.name,
            callID: tc.toolCallId,
            state: {
              status: 'calling',
              input: tc.args,
              output: undefined,
              title: tc.description,
              ...(callStart != null ? { time: { start: callStart } } : {}),
            },
          };
          toolPartIndexByCallId.set(tc.toolCallId, parts.length);
          parts.push(toolPart);
        } else if (evt.type === 'tool.result') {
          const tcId = evt.toolCallId || evt.parentUuid;
          // toolCallId 优先，退而用 parentUuid 指向的 tool.call uuid
          const callTime = tcId ? toolCallTimeById.get(tcId) : undefined;
          const toolTime = normalizeKimiToolTime(
            callTime ?? (evt.parentUuid ? toolCallTimeById.get(evt.parentUuid) : undefined),
            evt._outerTime,
          );
          const isError = !!(evt.result && typeof evt.result === 'object' && (evt.result as any).isError);
          const soft = isError
            ? classifySoftToolError({ result: evt.result })
            : { soft: false as const };
          // soft（用户中断等）→ completed，不计入 hard fail
          const status = isError && !soft.soft ? 'failed' : (evt.result !== undefined ? 'completed' : 'calling');
          const tc = pendingToolCalls.get(tcId);
          if (tc) {
            tc.result = evt.result;
            if (toolTime) tc.stateTime = toolTime;
          } else {
            // 尝试在全局 toolCalls 中回填（跨 step 的 tool result）
            const existing = toolCalls.find(t => t.toolCallId === tcId);
            if (existing) {
              existing.result = evt.result;
              if (toolTime) existing.stateTime = toolTime;
            }
          }
          // 回填 parts 中对应的 tool part
          const partIdx = toolPartIndexByCallId.get(tcId);
          if (partIdx !== undefined) {
            const toolPart = parts[partIdx];
            if (toolPart && toolPart.type === 'tool') {
              toolPart.state.status = status;
              toolPart.state.output = evt.result;
              // 完成态只保留两端配对成功的区间; 配对失败时清掉进行中的半个区间
              if (toolTime) toolPart.state.time = toolTime;
              else if (status !== 'calling') delete toolPart.state.time;
              if (isError && !soft.soft) toolPart.state.error = evt.result;
              if (soft.soft) {
                toolPart.state.metadata = {
                  ...(toolPart.state.metadata || {}),
                  errorSeverity: 'soft',
                  errorKind: soft.kind,
                };
              }
            }
          }
        } else if (evt.type === 'step.end') {
          if (evt.llmFirstTokenLatencyMs) {
            latencyMs = evt.llmFirstTokenLatencyMs;
          }
          if (evt.llmStreamDurationMs) {
            streamDurationMs = evt.llmStreamDurationMs;
          }
          finishReason = evt.finishReason;
          lastStepEndTime = evt._outerTime || lastStepEndTime;
          if (evt.model && !isModelAlias(evt.model)) model = evt.model;
        }
      }

      // 使用已匹配的 usage.record；若 step.end 里带 model 也保留
      const stepUsage = step.stepUsage;
      model = unifyKimiModelId(preferKimiModel(model, step.model), preferredModels);

      // 合并本 attempt 与前面连续失败 attempt 的 retry 数据
      const mergedRetry = {
        count: pendingRetry.count + (step.retryCount || 0),
        waitMs: pendingRetry.waitMs + (step.retryWaitMs || 0),
        rateLimit429: pendingRetry.rateLimit429 || !!step.rateLimit429,
      };
      pendingRetry = { count: 0, waitMs: 0, rateLimit429: false };
      // 429 重试的失败 attempt 无任何流式输出/用量 → 不生成 message，retry 数据传给下一个 attempt
      const isFailedAttempt = !!step.retryCount && !stepUsage?.output && toolCalls.length === 0 && parts.length === 0 && !latencyMs;
      if (isFailedAttempt) {
        pendingRetry = mergedRetry;
        continue;
      }

      const assistantMsg: KimiMessageItem = {
        // 稳定 uuid：stepUuid 来自 wire 事件，轮询重拉保持一致
        uuid: `kimi-step-${step.uuid}`,
        sessionId: messageSessionId,
        role: 'assistant',
        timestamp: lastStepEndTime || step.beginTime || Date.now(),
        text: parts.filter(p => p.type === 'text').map(p => p.text || '').join(''),
        thinking: parts.filter(p => p.type === 'reasoning').map(p => p.text || '').join('') || undefined,
        thinkingEffort: step.thinkingEffort,
        toolCalls,
        parts,
        usage: stepUsage,
        lastStepUsage: stepUsage,
        model,
        latencyMs,
        streamDurationMs,
        finishReason,
        ...(mergedRetry.count ? {
          retryCount: mergedRetry.count,
          retryWaitMs: Math.round(mergedRetry.waitMs),
          rateLimit429: mergedRetry.rateLimit429 || undefined,
        } : {}),
        parentID: parentUserUuid,
      };
      assistantMessages.push(assistantMsg);
      lastTurnAssistantMsg = assistantMsg;
    }

    // turn 末尾残留的失败重试：有 assistant message 则归并到最后一条；否则延迟到下一个 turn
    if (pendingRetry.count && lastTurnAssistantMsg) {
      const m = lastTurnAssistantMsg;
      m.retryCount = (m.retryCount || 0) + pendingRetry.count;
      m.retryWaitMs = (m.retryWaitMs || 0) + Math.round(pendingRetry.waitMs);
      if (pendingRetry.rateLimit429) m.rateLimit429 = true;
      pendingRetry = { count: 0, waitMs: 0, rateLimit429: false };
    } else if (pendingRetry.count) {
      carriedRetry = pendingRetry;
    }
  }

  // 解析并附加 Kimi Code 的 context compaction 事件，使其在 detail messages 中可见
  const compactAssistantMessages = buildKimiCompactMessages(events, messageSessionId, compactUsageRecords, messages);

  return [...messages, ...assistantMessages, ...compactAssistantMessages].sort((a, b) => a.timestamp - b.timestamp);
}

/** 最近一次 compaction 的 apply 时间（ms），用于 session.time_compacting */
export function getKimiLastCompactionApplyTime(events: any[]): number | undefined {
  const ranges = getKimiCompactRanges(events);
  if (ranges.length === 0) return undefined;
  return ranges[ranges.length - 1].applyTime;
}

function getKimiCompactRanges(events: any[]): Array<{
  beginTime: number;
  applyTime: number;
  completeTime: number;
  source?: string;
}> {
  const ranges: Array<{ beginTime: number; applyTime: number; completeTime: number; source?: string }> = [];
  let currentBegin: number | undefined;
  let currentApply: number | undefined;
  let currentSource: string | undefined;
  for (const event of events) {
    if (event.type === 'full_compaction.begin') {
      currentBegin = event.time;
      currentSource = typeof event.source === 'string' ? event.source : undefined;
    } else if (event.type === 'context.apply_compaction') {
      currentApply = event.time;
    } else if (event.type === 'full_compaction.complete') {
      if (currentBegin !== undefined && currentApply !== undefined) {
        ranges.push({
          beginTime: currentBegin,
          applyTime: currentApply,
          completeTime: event.time,
          source: currentSource,
        });
      }
      currentBegin = undefined;
      currentApply = undefined;
      currentSource = undefined;
    }
  }
  return ranges;
}

function buildKimiCompactMessages(
  events: any[],
  sessionId: string,
  compactUsageRecords: any[] = [],
  userMessages: KimiMessageItem[] = [],
): KimiMessageItem[] {
  const ranges = getKimiCompactRanges(events);
  if (ranges.length === 0) return [];

  const applyEvents = new Map<number, any>();
  for (const event of events) {
    if (event.type === 'context.apply_compaction') {
      applyEvents.set(event.time, event);
    }
  }

  const sortedUserMessages = [...userMessages].sort((a, b) => a.timestamp - b.timestamp);

  const messages: KimiMessageItem[] = [];
  for (const range of ranges) {
    const applyEvent = applyEvents.get(range.applyTime);
    if (!applyEvent) continue;

    const {
      summary,
      contextSummary,
      compactedCount,
      tokensBefore,
      tokensAfter,
      keptUserMessageCount,
    } = applyEvent;
    const sourceLabel = range.source === 'manual' ? '手动' : range.source === 'auto' ? '自动' : undefined;
    const lines: string[] = [
      sourceLabel ? `[Context Compacted] ${sourceLabel}压缩` : '[Context Compacted]',
    ];
    if (compactedCount !== undefined && tokensBefore !== undefined && tokensAfter !== undefined) {
      lines.push(`压缩了 ${compactedCount} 条消息，上下文从 ${tokensBefore} tokens 缩减到 ${tokensAfter} tokens（保留 ${keptUserMessageCount ?? '?'} 条用户消息）。`);
    }
    const durationMs = range.completeTime - range.beginTime;
    if (durationMs >= 0) {
      lines.push(`耗时 ${durationMs}ms。`);
    }
    if (summary) {
      lines.push('', '## 摘要', summary);
    }
    if (contextSummary && contextSummary !== summary) {
      lines.push('', '## 上下文摘要', contextSummary);
    }
    const text = lines.join('\n');

    // 累加本次 compact 期间产生的 usage.record（生成 summary 的 LLM 调用）
    const rangeUsage = compactUsageRecords.filter(u => u.time >= range.beginTime && u.time <= range.completeTime);
    const compactUsage: KimiUsage = {
      inputOther: 0,
      output: 0,
      inputCacheRead: 0,
      inputCacheCreation: 0,
    };
    for (const u of rangeUsage) {
      const usage = u.usage;
      if (!usage) continue;
      compactUsage.inputOther += usage.inputOther || 0;
      compactUsage.output += usage.output || 0;
      compactUsage.inputCacheRead += usage.inputCacheRead || 0;
      compactUsage.inputCacheCreation += usage.inputCacheCreation || 0;
    }

    // compact 发生在两条 user 之间，应挂到 apply 之前最后一条 user（不是下一条 prompt）
    const prevUserMsg = [...sortedUserMessages].reverse().find(u => u.timestamp < range.applyTime);
    const parentMsg = prevUserMsg;

    messages.push({
      // 稳定 uuid：compact apply 时间确定，轮询重拉保持一致
      uuid: `kimi-compact-${range.applyTime}`,
      sessionId,
      role: 'assistant',
      timestamp: range.applyTime,
      text,
      thinking: undefined,
      toolCalls: [],
      parts: [{
        type: 'text',
        text,
        state: 'done',
      }],
      usage: compactUsage,
      lastStepUsage: compactUsage,
      parentID: parentMsg?.uuid,
      // compact 已结束 → finish + completed，避免无下一句 prompt 时被判 in-progress
      finishReason: 'end_turn',
      streamDurationMs: Math.max(0, (range.completeTime || range.applyTime) - range.beginTime),
      latencyMs: Math.max(0, range.applyTime - range.beginTime),
    });
  }

  return messages;
}

/**
 * 直接累加 wire.jsonl 中所有 usage.record，获取 session 级别总用量
 * 比从重建消息中累加更准确（一个 turn 可能包含多个 step/usage record）
 */
export async function getKimiSessionUsageSummary(
  sessionIdOrDir: string,
  agentKey = 'main',
): Promise<{
  inputOther: number;
  output: number;
  inputCacheRead: number;
  inputCacheCreation: number;
  total: number;
  model?: string;
}> {
  let dir = sessionIdOrDir;
  if (!fs.existsSync(dir)) {
    const parsed = parseKimiVirtualSessionId(sessionIdOrDir);
    const found = await findSessionDir(parsed.rootSessionId);
    if (!found) throw new Error(`Kimi session not found: ${sessionIdOrDir}`);
    dir = found;
    if (!agentKey || agentKey === 'main') {
      agentKey = parsed.agentDir || 'main';
    }
  }

  const events = await readWireEvents(dir, agentKey);
  const summary = {
    inputOther: 0,
    output: 0,
    inputCacheRead: 0,
    inputCacheCreation: 0,
    total: 0,
    model: undefined as string | undefined,
  };

  for (const event of events) {
    if (event.type === 'usage.record') {
      const u = (event as any).usage;
      summary.inputOther += u.inputOther || 0;
      summary.output += u.output || 0;
      summary.inputCacheRead += u.inputCacheRead || 0;
      summary.inputCacheCreation += u.inputCacheCreation || 0;
      const m = (event as any).model;
      summary.model = preferKimiModel(summary.model, m);
    } else if (event.type === 'llm.request') {
      // llm.request 可解开 usage.record 别名；同模型优先带 provider 的形式
      const m = (event as any).model;
      summary.model = preferKimiModel(summary.model, m);
    }
  }

  summary.total = summary.inputOther + summary.inputCacheRead + summary.output;
  return summary;
}

async function findSessionDir(sessionId: string): Promise<string | null> {
  if (!fs.existsSync(sessionIndexPath())) {
    return null;
  }
  const content = await fs.promises.readFile(sessionIndexPath(), 'utf-8');
  const lines = splitLines(content).filter(line => line.trim() !== '');
  for (const line of lines) {
    try {
      const item = JSON.parse(line);
      if (item.sessionId === sessionId) {
        return item.sessionDir;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

// ==================== CLI 测试入口 ====================

if (require.main === module) {
  (async () => {
    const sessions = await listKimiCodeSessions();
    console.log(`共 ${sessions.length} 个 kimi sessions`);
    if (sessions.length > 0) {
      const last = sessions[0];
      console.log('最新 session:', last);
      const msgs = await listKimiCodeMessages({ sessionId: last.sessionId, sessionDir: last.sessionDir });
      console.log(`共 ${msgs.length} 条消息`);
      for (const m of msgs.slice(0, 10)) {
        console.log(`[${m.role}] ${m.text.slice(0, 80).replace(/\n/g, ' ')}... tokens=${JSON.stringify(m.usage)} tools=${m.toolCalls.length}`);
      }
    }
  })();
}
