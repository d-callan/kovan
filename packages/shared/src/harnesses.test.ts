import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_PROVIDER,
  EXTERNAL_HARNESSES,
  HARNESS_NAMES,
  HARNESS_RESUME,
  CLI_MODELS,
  SIGNIN_FLOW,
  DEFAULT_MODEL_CHOICE,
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
      expect(CLI_MODELS[harness]).toBe(HARNESSES[harness].models);
      expect(SIGNIN_FLOW[harness]).toBe(HARNESSES[harness].signinFlow);
      expect(DEFAULT_MODEL_CHOICE[harness]).toBe(HARNESSES[harness].defaultModelChoice);
      expect(HARNESSES[harness].permissions.mediation.length).toBeGreaterThan(20);
      if (harness === 'antigravity' || harness === 'devin') {
        expect(HARNESSES[harness].acp.resumeMethod).toMatch(/^(resume|load)$/);
      }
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
