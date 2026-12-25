import '../site';
import '../styles/pages.css';
import type { InviteLookup, OrgInviteLookup, ProjectInviteLookup } from '@kovan/shared';
import { ApiError, api } from '../lib/api';
import { h } from '../lib/dom';
import { errorText, mountSession } from '../lib/session';

const invite = document.querySelector<HTMLElement>('[data-invite]')!;
const root = document.querySelector<HTMLElement>('[data-app]')!;
const params = new URLSearchParams(window.location.search);
const token = params.get('t') ?? '';
const kindParam = params.get('kind');
const kind = kindParam === 'project' || kindParam === 'org' ? kindParam : 'workspace';
// The token is a secret: it leaves the address bar, so it isn't shared by a copied URL.
if (token) window.history.replaceState(null, '', '/join/');

// Role words come from @kovan/shared at build time (see vite.config.ts).
const ROLE_WORDS = __ROLE_WORDS__;

const onPhone = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

type Lookup =
  | { kind: 'workspace'; value: InviteLookup }
  | { kind: 'project'; value: ProjectInviteLookup }
  | { kind: 'org'; value: OrgInviteLookup };

function installationSteps(repoUrl?: string | null, inviterName?: string | null): HTMLElement {
  return h(
    'section',
    { class: 'panel' },
    h('div', { class: 'panel-head' }, h('h2', {}, 'What you need')),
    h(
      'ol',
      { class: 'steps' },
      h(
        'li',
        {},
        h('strong', {}, 'Kovan on your computer. '),
        'That is where agents work on the code. ',
        h('a', { href: '/download/' }, 'Download it'),
        '. To only follow along, the Kovan phone app is enough.',
      ),
      repoUrl
        ? h(
            'li',
            {},
            h('strong', {}, 'Access to the repository. '),
            `Kovan opens ${repoUrl} with your own Git access. If you can't open it, ask ${inviterName ?? 'the person who invited you'} to add you there too.`,
          )
        : null,
      h(
        'li',
        {},
        h('strong', {}, 'A configured agent on your machine, '),
        'when you want to run work yourself: for example Devin, Claude Code, Codex, or Kovan through your own model provider. Kovan asks the first time you need it.',
      ),
    ),
  );
}

function headline(lookup: Lookup): { title: string; body: string } {
  if (lookup.kind === 'workspace') {
    const value = lookup.value;
    const who = value.inviterName ?? 'Someone';
    return {
      title: `${who} invited you to ${value.workspaceName}`,
      body: `You'd join as ${ROLE_WORDS[value.role]}. Kovan is where a team and its AI coding agents work on the same code together.`,
    };
  }
  if (lookup.kind === 'project') {
    const value = lookup.value;
    const who = value.inviterName ?? 'Someone';
    return {
      title: `${who} invited you to ${value.projectName}`,
      body: `This is a project-only invitation in ${value.organizationName}. It does not make you a full organization member or show you unrelated projects.`,
    };
  }
  const value = lookup.value;
  const who = value.inviterName ?? 'Someone';
  return {
    title: `${who} invited you to join ${value.organizationName}`,
    body: `You'd join as a full organization ${value.role}. Full organization members can see every project in the organization.`,
  };
}

function pendingLookup(lookup: Lookup): boolean {
  return lookup.value.status === 'pending';
}

async function loadLookup(): Promise<Lookup> {
  if (kind === 'project')
    return {
      kind,
      value: await api.get<ProjectInviteLookup>(
        `/api/project-invites/lookup?t=${encodeURIComponent(token)}`,
      ),
    };
  if (kind === 'org')
    return {
      kind,
      value: await api.get<OrgInviteLookup>(
        `/api/org-invites/lookup?t=${encodeURIComponent(token)}`,
      ),
    };
  return {
    kind: 'workspace',
    value: await api.get<InviteLookup>(`/api/invites/lookup?t=${encodeURIComponent(token)}`),
  };
}

async function showInvite(): Promise<Lookup | null> {
  if (!token) {
    invite.replaceChildren(
      h(
        'header',
        { class: 'page-head' },
        h('p', { class: 'label' }, 'Invite'),
        h('h1', {}, 'This link has no invite in it'),
        h('p', {}, 'Open the link from your invite email again, or ask for a new one.'),
      ),
    );
    return null;
  }
  try {
    const lookup = await loadLookup();
    const copy = headline(lookup);
    const repoUrl =
      lookup.kind === 'workspace'
        ? lookup.value.repoUrl
        : lookup.kind === 'project'
          ? lookup.value.repoUrl
          : null;
    const parts: (HTMLElement | null)[] = [
      h(
        'header',
        { class: 'page-head' },
        h(
          'p',
          { class: 'label' },
          kind === 'org' ? 'Organization invite' : kind === 'project' ? 'Project invite' : 'Invite',
        ),
        h('h1', {}, copy.title),
        h('p', {}, copy.body),
      ),
      pendingLookup(lookup) ? installationSteps(repoUrl, lookup.value.inviterName) : null,
      onPhone && pendingLookup(lookup) && kind === 'workspace'
        ? h(
            'p',
            { class: 'panel-text' },
            'Kovan on this phone? ',
            h(
              'a',
              { class: 'btn btn-secondary', href: `kovan://join?t=${encodeURIComponent(token)}` },
              'Open the invite in the app',
            ),
          )
        : null,
    ];
    invite.replaceChildren(...parts.filter((p): p is HTMLElement => p !== null));
    return lookup;
  } catch (error) {
    invite.replaceChildren(
      h(
        'header',
        { class: 'page-head' },
        h('p', { class: 'label' }, 'Invite'),
        h('h1', {}, "This invite can't be used"),
        h('p', { class: 'message bad' }, errorText(error)),
      ),
    );
    return null;
  }
}

function acceptPath(lookup: Lookup): string {
  if (lookup.kind === 'project') return '/api/project-invites/accept';
  if (lookup.kind === 'org') return '/api/org-invites/accept';
  return '/api/invites/accept';
}

function successCopy(
  lookup: Lookup,
  done: Record<string, unknown>,
): { title: string; body: string } {
  if (lookup.kind === 'project') {
    const name = String(done.projectName ?? lookup.value.projectName);
    return {
      title: `You're in ${name}`,
      body: 'Open Kovan on your computer, signed in with this account. The invited project is available to you; unrelated organization projects are not.',
    };
  }
  if (lookup.kind === 'org') {
    const name = String(done.organizationName ?? lookup.value.organizationName);
    return {
      title: `You joined ${name}`,
      body: 'Open Kovan on your computer, signed in with this account. As a full organization member, you can see the organization’s projects.',
    };
  }
  const name = String(done.workspaceName ?? lookup.value.workspaceName);
  return {
    title: `You're in ${name}`,
    body: `Open Kovan on your computer or your phone, signed in with this account: ${name} is in your workspaces.`,
  };
}

void showInvite().then((lookup) => {
  if (!lookup) return;
  if (lookup.value.status === 'revoked') {
    root.replaceChildren(
      h('p', { class: 'message bad' }, 'This invite was taken back. Ask for a new one.'),
    );
    return;
  }
  if (lookup.value.status === 'expired') {
    root.replaceChildren(
      h('p', { class: 'message bad' }, 'This invite has expired. Ask for a new one.'),
    );
    return;
  }
  mountSession(root, 'Join', ({ user }, view) => {
    const join = h(
      'button',
      { class: 'btn btn-primary btn-lg', type: 'button' },
      `Join as ${user.name}`,
    );
    const note = h('p', { class: 'panel-text' });
    join.addEventListener('click', () => {
      join.disabled = true;
      void api
        .post<Record<string, unknown>>(acceptPath(lookup), { token })
        .then((done) => {
          const copy = successCopy(lookup, done);
          root.replaceChildren(
            h(
              'section',
              { class: 'panel' },
              h('div', { class: 'panel-head' }, h('h2', {}, copy.title)),
              h('p', { class: 'panel-text' }, copy.body),
              h('a', { class: 'btn btn-secondary', href: '/download/' }, 'Get Kovan'),
            ),
          );
        })
        .catch((error: unknown) => {
          join.disabled = false;
          if (error instanceof ApiError && error.status === 401) return view.fail(error);
          note.className = 'message bad';
          note.textContent = errorText(error);
        });
    });
    root.replaceChildren(
      h(
        'section',
        { class: 'panel' },
        h('div', { class: 'panel-head' }, h('h2', {}, 'Join')),
        h(
          'p',
          { class: 'panel-text' },
          `You're signed in as ${user.email ?? user.name}. The invite went to ${lookup.value.sentTo}; you can join with this account either way.`,
        ),
        join,
        note,
      ),
    );
  });
});
