import { describe, expect, it } from 'vitest';
import { DEFAULT_PORT, isModelId, modelIdFromFile, packageRootOf } from '../src/lib/paths.js';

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

  it('finds the package root from built code by a folder named exactly .cli-build', () => {
    expect(packageRootOf('/r/tools/model-bench/.cli-build/spike/chunks', '/')).toBe(
      '/r/tools/model-bench',
    );
    expect(packageRootOf('/r/tools/model-bench/.cli-build/src/lib', '/')).toBe(
      '/r/tools/model-bench',
    );
    expect(packageRootOf('C:\\r\\model-bench\\.cli-build\\spike', '\\')).toBe('C:\\r\\model-bench');
    // Not a folder that only starts with the name.
    expect(packageRootOf('/r/.cli-build-old/model-bench/src/lib', '/')).not.toBe('/r');
  });

  it("stays off the app's ports", () => {
    expect([3000, 5173, 5671, 5672, 5673]).not.toContain(DEFAULT_PORT);
  });
});
