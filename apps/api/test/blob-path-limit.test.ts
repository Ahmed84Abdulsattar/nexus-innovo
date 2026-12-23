import { MODEL_RELATIVE_PATH_MAX as STORE_MAX } from '@nexus/blob-store';
import { MODEL_RELATIVE_PATH_MAX as CONTRACT_MAX } from '@nexus/shared';
import { describe, expect, it } from 'vitest';

/**
 * `@nexus/blob-store` does not depend on `@nexus/shared`, so it keeps its own copy of this limit. The API uses
 * both: this test fails when one of them is changed alone.
 */
describe('model file path limit', () => {
  it('is the same in the blob store and in the API contract', () => {
    expect(STORE_MAX).toBe(CONTRACT_MAX);
  });
});
