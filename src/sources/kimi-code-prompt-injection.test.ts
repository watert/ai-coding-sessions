/**
 * kimi subagent 首条 prompt 头部的 <git-context> 注入剥壳
 */
import { describe, expect, test } from 'bun:test';
import { stripKimiPromptInjection } from './kimi-code';

describe('stripKimiPromptInjection', () => {
  test('剥掉 git-context 块，保留父 agent 下发的任务正文', () => {
    const raw = `<git-context>
Working directory: /Users/waterwu/www/github/thera-edge-one
Remote: https://github.com/watert/thera-edge-one.git
Branch: main
Dirty files (4):
  M agent-video-cut/README.md
Recent commits:
  593d2a6 feat(video-vitals): spritesheet
</git-context>

目标：审计 agent-video-cut 的可移植性。`;
    const out = stripKimiPromptInjection(raw);
    expect(out).not.toContain('git-context');
    expect(out).not.toContain('Working directory');
    expect(out.startsWith('目标：审计')).toBe(true);
  });

  test('未闭合的尾部 git-context 一并剥掉', () => {
    expect(stripKimiPromptInjection('做 A\n<git-context>\nWorking directory: /x')).toBe('做 A');
  });

  test('纯注入文本剥完为空（调用方据此丢弃该轮）', () => {
    expect(stripKimiPromptInjection('<git-context>\nBranch: main\n</git-context>')).toBe('');
  });

  test('正文里正常出现的尖括号标签不受影响', () => {
    expect(stripKimiPromptInjection('把 <div> 换成 <span>')).toBe('把 <div> 换成 <span>');
  });
});
