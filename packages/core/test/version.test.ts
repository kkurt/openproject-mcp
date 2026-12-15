import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { VERSION } from '@openproject-agent/core';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const versionOf = (dir: string): string => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;

describe('release version', () => {
  it('every package and VERSION match the root package.json version', () => {
    const expected = versionOf(root);
    const packages = readdirSync(join(root, 'packages'));
    expect(packages).toEqual(expect.arrayContaining(['core', 'mcp', 'orchestrator']));
    for (const name of packages) {
      expect({ name, version: versionOf(join(root, 'packages', name)) }).toEqual({ name, version: expected });
    }
    expect(VERSION).toBe(expected);
  });
});
