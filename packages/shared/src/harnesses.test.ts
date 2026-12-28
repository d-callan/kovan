import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_PROVIDER,
  EXTERNAL_HARNESSES,
  HARNESS_NAMES,
  HARNESS_RESUME,
  HARNESSES,
  TERMINAL_SIGNIN,
} from './harnesses.js';

describe('harness descriptors', () => {
  it('projects one canonical descriptor table without drifting', () => {
    expect(Object.keys(HARNESS_NAMES).sort()).toEqual(Object.keys(HARNESSES).sort());
    for (const harness of EXTERNAL_HARNESSES) {
      expect(HARNESSES[harness].external).toBe(true);
      expect(HARNESS_NAMES[harness]).toBe(HARNESSES[harness].name);
      expect(ACCOUNT_PROVIDER[harness]).toBe(HARNESSES[harness].accountProvider);
      expect(TERMINAL_SIGNIN[harness]).toBe(HARNESSES[harness].terminalSignin);
      expect(HARNESS_RESUME[harness]).toBe(HARNESSES[harness].resume);
    }
  });

  it('marks only verified persistent-session harnesses as resumable', () => {
    expect(HARNESS_RESUME).toEqual({
      'claude-code': false,
      codex: false,
      antigravity: true,
      devin: true,
    });
  });
});
