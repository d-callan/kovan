import { describe, expect, it } from 'vitest';
import { EXECUTION_SCOPES, canExecute, executionScopesOf } from './apiKeyRisk';

describe('executionScopesOf', () => {
  it('classifies dispatch, control and machine as execution scopes', () => {
    expect(EXECUTION_SCOPES).toEqual(['dispatch', 'control', 'machine']);
    expect(canExecute(['machine'])).toBe(true);
    expect(canExecute(['read', 'dispatch'])).toBe(true);
    expect(canExecute(['control'])).toBe(true);
  });

  it('treats read-only keys as unable to cause execution', () => {
    expect(canExecute(['read'])).toBe(false);
    expect(canExecute([])).toBe(false);
    expect(executionScopesOf(['read'])).toEqual([]);
  });

  it('returns execution scopes in canonical order regardless of input order', () => {
    expect(executionScopesOf(['machine', 'read', 'dispatch'])).toEqual(['dispatch', 'machine']);
  });
});
