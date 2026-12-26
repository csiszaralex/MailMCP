import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// D39: the Dockerfile holds the exact Node version; .node-version only the major, for fnm.
const nodeMajor = readFileSync('.node-version', 'utf8').trim();
const dockerfile = readFileSync('Dockerfile', 'utf8');

/** The image of every FROM line, without a --platform or similar flag, in order. */
function fromImages(): { image: string; stage: string | undefined }[] {
  return [...dockerfile.matchAll(/^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/gim)].map((m) => ({
    image: m[1] ?? '',
    stage: m[2],
  }));
}

describe('Dockerfile', () => {
  // A literal FROM line, not an ARG default: Dependabot updates only those.
  it('names the node image once, in its first FROM, on the major in .node-version, pinned by digest', () => {
    expect(nodeMajor).toMatch(/^\d+$/);
    const [first] = fromImages();
    expect(first?.image).toMatch(
      new RegExp(`^node:${nodeMajor}\\.\\d+\\.\\d+-alpine[0-9.]*@sha256:[0-9a-f]{64}$`),
    );
    expect(first?.stage).toBeDefined();
    expect(dockerfile.match(/node:\d/g)).toHaveLength(1);
    expect(dockerfile).not.toMatch(/^ARG\b/m);
  });

  it('builds every later stage on an earlier stage', () => {
    const [first, ...rest] = fromImages();
    const stages = [first?.stage];
    expect(rest.length).toBeGreaterThan(0);
    for (const { image, stage } of rest) {
      expect(stages, image).toContain(image);
      if (stage !== undefined) stages.push(stage);
    }
  });
});
