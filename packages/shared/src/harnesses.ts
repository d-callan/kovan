export const CLAUDE_MODELS: { id: string; label: string }[] = [
  { id: 'default', label: 'Default' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'opus', label: 'Opus' },
  { id: 'haiku', label: 'Haiku' },
];

export const CODEX_MODELS: { id: string; label: string }[] = [
  { id: 'default', label: 'Default' },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
  { id: 'gpt-6-astra', label: 'GPT-6 Astra' },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
  { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra' },
];

/** Dynamic account-specific catalogs replace this seed once the CLI answers. */
export const ACP_MODELS: { id: string; label: string }[] = [{ id: 'default', label: 'Default' }];

export interface HarnessAuthStatus {
  signedIn: boolean;
  who: string | null;
}

function claudeAuthStatus(stdout: string, _stderr: string): HarnessAuthStatus {
  try {
    const status = JSON.parse(stdout) as { loggedIn?: boolean; email?: string };
    return { signedIn: status.loggedIn === true, who: status.email ?? null };
  } catch {
    return { signedIn: false, who: null };
  }
}

function codexAuthStatus(stdout: string, stderr: string): HarnessAuthStatus {
  const out = `${stdout}${stderr}`;
  const signedIn = /logged in/i.test(out) && !/not logged in/i.test(out);
  return {
    signedIn,
    who: signedIn ? (/using (.+)/i.exec(out)?.[1]?.trim() ?? null) : null,
  };
}

// Spike-verified: "Signed in as <email> (Google OAuth)"; errors otherwise.
function antigravityAuthStatus(stdout: string, stderr: string): HarnessAuthStatus {
  const out = `${stdout}${stderr}`;
  const who = /signed in as (\S+)/i.exec(out)?.[1]?.trim() ?? null;
  return { signedIn: who !== null, who };
}

// Spike-verified: exits 0 both ways, so parse the text — "Not logged in" is the tell.
function devinAuthStatus(stdout: string, stderr: string): HarnessAuthStatus {
  const out = `${stdout}${stderr}`;
  return {
    signedIn: !/not logged in/i.test(out) && /logged in|signed in|authenticated/i.test(out),
    who: null,
  };
}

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
    command: 'claude',
    accountProvider: 'Claude',
    routeKey: 'Claude Code · your subscription',
    payer: 'your Claude subscription',
    terminalSignin: 'claude, then /login',
    signinFlow: 'type /login if it does not ask',
    permissions: {
      interactive: {
        plan: 'plan',
        request: 'manual',
        allow: 'acceptEdits',
        full: 'bypassPermissions',
      },
      unattended: { plan: 'plan', request: 'default', allow: 'acceptEdits', full: 'acceptEdits' },
      mediation:
        'Interactive permission prompts are mediated by Kovan; unattended runs use the machine policy bridge and never bypass.',
    },
    defaultModelChoice: 'Auto pick by how hard the task is',
    models: CLAUDE_MODELS,
    resume: false,
    auth: {
      loginArgs: ['auth', 'login'],
      statusArgs: ['auth', 'status'],
      parseStatus: claudeAuthStatus,
    },
    accountEnv: (directory: string) => ({ CLAUDE_CONFIG_DIR: directory }),
    catalogProbe: null,
  },
  codex: {
    name: 'Codex',
    external: true,
    command: 'codex',
    accountProvider: 'OpenAI',
    routeKey: 'Codex · your subscription',
    payer: 'your Codex (OpenAI) plan',
    terminalSignin: 'codex login',
    signinFlow: 'it opens your browser',
    permissions: {
      interactive: {
        plan: 'read-only',
        request: 'read-only',
        allow: 'workspace-write',
        full: 'danger-full-access',
      },
      mediation:
        'codex exec cannot pause for approval mid-run, so request is read-only like plan; step-by-step approval belongs to the terminal UI.',
    },
    defaultModelChoice: 'Codex decide',
    models: CODEX_MODELS,
    resume: false,
    auth: {
      loginArgs: ['login'],
      statusArgs: ['login', 'status'],
      parseStatus: codexAuthStatus,
    },
    accountEnv: (directory: string) => ({ CODEX_HOME: directory }),
    catalogProbe: null,
  },
  antigravity: {
    name: 'Antigravity',
    external: true,
    command: 'agy',
    accountProvider: 'Antigravity',
    routeKey: 'Antigravity · your Google account',
    payer: 'your Google account',
    terminalSignin: 'agy login',
    signinFlow: 'it opens your browser',
    permissions: {
      interactive: { plan: 'plan', request: 'accept-edits', allow: 'accept-edits', full: 'auto' },
      mediation:
        'ACP raises cards for shell and network actions; no executing mode mediates file writes, and auto is the verified maximum rather than a bypass.',
    },
    defaultModelChoice: 'Antigravity use its current model',
    models: ACP_MODELS,
    resume: true,
    acp: {
      mcpInjection: 'session',
      resumeMethod: 'resume',
      closeOnExit: true,
      launchModelFlag: false,
    },
    auth: {
      loginArgs: ['login'],
      statusArgs: ['login', '--status'],
      parseStatus: antigravityAuthStatus,
    },
    accountEnv: (directory: string, accountId: string) => ({
      HOME: directory,
      KOVAN_AGENT_ACCOUNT: accountId,
    }),
    catalogProbe: {
      args: ['--output-format', 'json', 'models'],
      parser: 'antigravity',
    },
  },
  devin: {
    name: 'Devin',
    external: true,
    command: 'devin',
    accountProvider: 'Devin',
    routeKey: 'Devin · your Cognition plan',
    payer: 'your Cognition plan',
    terminalSignin: 'devin auth login',
    signinFlow: 'it opens your browser',
    permissions: {
      interactive: {
        plan: 'plan',
        request: 'accept-edits',
        allow: 'accept-edits',
        full: 'accept-edits',
      },
      mediation:
        'ACP raises cards for shell and network actions; Devin has no verified autonomous mode, so full remains accept-edits rather than a bypass.',
    },
    defaultModelChoice: 'Devin use its current model',
    models: ACP_MODELS,
    resume: true,
    acp: {
      mcpInjection: 'devin-config',
      resumeMethod: 'load',
      closeOnExit: false,
      launchModelFlag: true,
    },
    auth: {
      loginArgs: ['auth', 'login'],
      statusArgs: ['auth', 'status'],
      parseStatus: devinAuthStatus,
    },
    accountEnv: (directory: string, accountId: string) => ({
      HOME: directory,
      XDG_CONFIG_HOME: `${directory}/.config`,
      XDG_DATA_HOME: `${directory}/.local/share`,
      KOVAN_AGENT_ACCOUNT: accountId,
    }),
    catalogProbe: {
      args: ['models', 'list', '--format', 'json'],
      parser: 'devin',
    },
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

export const CLI_MODELS = Object.fromEntries(
  EXTERNAL_HARNESSES.map((id) => [id, HARNESSES[id].models]),
) as Record<ExternalHarness, { id: string; label: string }[]>;

export const SIGNIN_FLOW = Object.fromEntries(
  EXTERNAL_HARNESSES.map((id) => [id, HARNESSES[id].signinFlow]),
) as Record<ExternalHarness, string>;

export const DEFAULT_MODEL_CHOICE = Object.fromEntries(
  EXTERNAL_HARNESSES.map((id) => [id, HARNESSES[id].defaultModelChoice]),
) as Record<ExternalHarness, string>;
