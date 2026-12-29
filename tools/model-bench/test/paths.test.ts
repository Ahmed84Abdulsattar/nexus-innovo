import { describe, expect, it } from 'vitest';
import { DEFAULT_PORT, isModelId, modelIdFromFile } from '../src/lib/paths.js';

describe('model ids and the port', () => {
  it('makes an id that is safe as a folder name and in an address', () => {
    expect(modelIdFromFile('C:/x/Project1.ifc')).toBe('project1');
    expect(modelIdFromFile('Tower A (rev 3).IFC')).toBe('tower-a-rev-3');
    expect(modelIdFromFile('../../etc/passwd')).toBe('passwd');
    expect(() => modelIdFromFile('…….ifc')).toThrow();
  });

  it('accepts only such ids', () => {
    expect(isModelId('duplex-a')).toBe(true);
    for (const bad of ['', '..', 'a/b', 'A', '-a', 'a.b', 'a'.repeat(61)])
      expect(isModelId(bad)).toBe(false);
  });

  it("stays off the app's ports", () => {
    expect([3000, 5173, 5671, 5672, 5673]).not.toContain(DEFAULT_PORT);
  });
});
