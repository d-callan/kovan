/**
 * Canonical harness descriptor metadata. Capability booleans are verification statements, not
 * guesses: false means unsupported or not yet proven for Kovan's use.
 */
export const HARNESSES = {
  kovan: {
    name: 'Kovan',
    external: false,
  },
  'claude-code': {
    name: 'Claude Code',
    external: true,
    accountProvider: 'Claude',
    terminalSignin: 'claude, then /login',
    resume: false,
  },
  codex: {
    name: 'Codex',
    external: true,
    accountProvider: 'OpenAI',
    terminalSignin: 'codex login',
    resume: false,
  },
  antigravity: {
    name: 'Antigravity',
    external: true,
    accountProvider: 'Antigravity',
    terminalSignin: 'agy login',
    resume: true,
  },
  devin: {
    name: 'Devin',
    external: true,
    accountProvider: 'Devin',
    terminalSignin: 'devin auth login',
    resume: true,
  },
} as const;

export type Harness = keyof typeof HARNESSES;
export type ExternalHarness = Exclude<Harness, 'kovan'>;

/** Every external harness Kovan can run, in the order they are offered in Settings. */
export const EXTERNAL_HARNESSES = [
  'claude-code',
  'codex',
  'antigravity',
  'devin',
] as const satisfies readonly ExternalHarness[];

export const HARNESS_NAMES = Object.fromEntries(
  Object.entries(HARNESSES).map(([id, descriptor]) => [id, descriptor.name]),
) as Record<Harness, string>;

export const ACCOUNT_PROVIDER = Object.fromEntries(
  EXTERNAL_HARNESSES.map((id) => [id, HARNESSES[id].accountProvider]),
) as Record<ExternalHarness, string>;

export const TERMINAL_SIGNIN = Object.fromEntries(
  EXTERNAL_HARNESSES.map((id) => [id, HARNESSES[id].terminalSignin]),
) as Record<ExternalHarness, string>;

/** Whether Kovan has verified that the harness can resume a persistent session. */
export const HARNESS_RESUME = Object.fromEntries(
  EXTERNAL_HARNESSES.map((id) => [id, HARNESSES[id].resume]),
) as Record<ExternalHarness, boolean>;
