/**
 * 同步耗时日志：默认关闭，宿主显式注入后才输出（开源包不污染调用方日志）。
 * store/sync.ts 与 sources/* 共用，给 ensureFresh 及逐源 convert 内部计时。
 */
type SyncLogger = (line: string) => void;
let syncLogger: SyncLogger | null = null;

/** 注入耗时日志；传 null 关闭。典型用法：setSyncLogger((line) => console.log(line)) */
export function setSyncLogger(fn: SyncLogger | null): void {
  syncLogger = fn;
}

/** 打一条耗时日志；无 logger 时零开销（仅一次 null 判断） */
export function syncDur(
  label: string,
  ms: number,
  extra?: Record<string, string | number | boolean>,
): void {
  if (!syncLogger) return;
  const parts = Object.entries(extra || {}).map(([k, v]) => `${k}=${v}`);
  syncLogger(`[fresh] ${label} ${Math.round(ms * 10) / 10}ms${parts.length ? ` ${parts.join(' ')}` : ''}`);
}
