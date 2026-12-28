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

  it('keeps operational launch, account, and catalog metadata canonical', () => {
    expect(HARNESSES['claude-code'].command).toBe('claude');
    expect(HARNESSES.codex.command).toBe('codex');
    expect(HARNESSES.antigravity.command).toBe('agy');
    expect(HARNESSES.devin.command).toBe('devin');
    expect(HARNESSES.codex.auth.statusArgs).toEqual(['login', 'status']);
    expect(HARNESSES.antigravity.accountEnv('/tmp/a', 'acct')).toEqual({
      HOME: '/tmp/a',
      KOVAN_AGENT_ACCOUNT: 'acct',
    });
    expect(HARNESSES.devin.accountEnv('/tmp/d', 'acct')).toEqual({
      HOME: '/tmp/d',
      XDG_CONFIG_HOME: '/tmp/d/.config',
      XDG_DATA_HOME: '/tmp/d/.local/share',
      KOVAN_AGENT_ACCOUNT: 'acct',
    });
    expect(HARNESSES.antigravity.catalogProbe.args).toEqual(['--output-format', 'json', 'models']);
    expect(HARNESSES.devin.catalogProbe.args).toEqual(['models', 'list', '--format', 'json']);
  });

  it('parses sign-in status through the same descriptors the desktop uses', () => {
    expect(
      HARNESSES['claude-code'].auth.parseStatus('{"loggedIn":true,"email":"a@example.com"}', ''),
    ).toEqual({ signedIn: true, who: 'a@example.com' });
    expect(HARNESSES.codex.auth.parseStatus('Logged in using ChatGPT', '')).toMatchObject({
      signedIn: true,
    });
    expect(
      HARNESSES.antigravity.auth.parseStatus('Signed in as a@example.com (Google OAuth)', ''),
    ).toEqual({ signedIn: true, who: 'a@example.com' });
    expect(HARNESSES.devin.auth.parseStatus('Not logged in', '').signedIn).toBe(false);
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
