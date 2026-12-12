/**
 * Skill 文档结构 Gate：防 SKILL.md 再次膨胀与 references/ 隐藏或断链
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const SKILL_DIR = path.resolve(import.meta.dir, '../../skills/ai-coding-sessions');
const SKILL_MD_PATH = path.join(SKILL_DIR, 'SKILL.md');
const REFS_DIR = path.join(SKILL_DIR, 'references');

describe('skills/ai-coding-sessions 文档结构 Gate', () => {
  const skillContent = fs.readFileSync(SKILL_MD_PATH, 'utf8');

  it('主 SKILL.md 保持调度台体量（<= 180 行）', () => {
    const lineCount = skillContent.split('\n').length;
    expect(lineCount).toBeLessThanOrEqual(180);
  });

  it('主 SKILL.md 引用的全部 ./references/*.md 均真实存在', () => {
    const refLinks = [...skillContent.matchAll(/\.\/references\/([a-z0-9-]+\.md)/gi)].map((m) => m[1]);
    expect(refLinks.length).toBeGreaterThan(0);
    for (const rel of refLinks) {
      expect(fs.existsSync(path.join(REFS_DIR, rel))).toBe(true);
    }
  });

  it('references/ 下每个 md 都在主 SKILL.md 显式挂出（消灭隐藏 ref）', () => {
    const files = fs.readdirSync(REFS_DIR).filter((f) => f.endsWith('.md')).sort();
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      expect(skillContent).toContain(`references/${f}`);
    }
  });
});
