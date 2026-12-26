import { t } from '../i18n';
import { ArrowLeft, Plus, Users } from 'lucide-react';
import { openNewSession, openSession, sessionState } from '../services/sessions';
import { postProjectMessage } from '../services/projects';
import { reloadProjectHome } from '../services/projects';
import { useState } from 'react';
import { reportError } from '../store';
import { showView, useStore } from '../store';
import { Avatar } from './ui';

/**
 * A project's home: what it is, who is explicitly in it, its sessions and what has happened.
 * This is where project-scoped artifacts (conversation, spec) land as they arrive; sessions
 * open in the room as always.
 */
export function ProjectView() {
  const home = useStore((s) => s.projectHome);
  if (!home) return null;
  const project = home.project;
  return (
    <div className="page project-page">
      <div className="page-header">
        <button className="btn btn-sm" onClick={() => showView('sessions')}>
          <ArrowLeft size={13} /> {t('Sessions')}
        </button>
        <h1 className="page-title">
          {project?.name ?? t('Project')}
          {project?.color && (
            <span className="project-color" style={{ background: project.color }} />
          )}
        </h1>
        <button
          className="btn btn-sm"
          onClick={() => void reloadProjectHome(home.projectId)}
          title={t('Load the latest')}
        >
          {t('Refresh')}
        </button>
        <button
          className="btn btn-sm btn-primary"
          onClick={() => openNewSession(home.projectId)}
          title={t('Start a session that belongs to this project')}
        >
          <Plus size={13} /> {t('New session')}
        </button>
      </div>
      {home.error && <p className="setting-desc danger-text">{home.error}</p>}
      {project?.summary && <p className="setting-desc project-summary">{project.summary}</p>}

      <div className="project-columns">
        <section className="project-section">
          <h2 className="settings-subhead">{t('Sessions')}</h2>
          {home.sessions.length === 0 && (
            <p className="setting-desc">
              {t('No sessions in this project yet. New sessions can choose it when they start.')}
            </p>
          )}
          {home.sessions.map((s) => (
            <button
              key={s.id}
              className="project-session-row"
              onClick={() => void openSession(s.id)}
            >
              <span className={`nav-dot state-${sessionState(s)}`} />
              <span className="project-session-title">{s.title}</span>
              <span className="muted small">
                {s.status === 'active' ? t('active') : t('ended')}
              </span>
            </button>
          ))}
        </section>

        <section className="project-section">
          <h2 className="settings-subhead">
            <Users size={13} /> {t('Participants')}
          </h2>
          {home.participants.length === 0 && (
            <p className="setting-desc">
              {t('No explicit participants: every full organization member can see this project.')}
            </p>
          )}
          {home.participants.map((p) => (
            <div key={p.userId} className="project-participant-row">
              <Avatar name={p.name} />
              <span>{p.name}</span>
              <span className="muted small">
                {p.role === 'owner' ? t('project owner') : t('participant')}
              </span>
            </div>
          ))}
          {home.participants.length > 0 && (
            <p className="setting-desc">
              {t('Full organization members can also see this project without being listed.')}
            </p>
          )}
        </section>
      </div>

      <section className="project-section">
        <h2 className="settings-subhead">{t('Conversation')}</h2>
        <p className="setting-desc">
          {t(
            "The project's durable discussion: ideas, plans and decisions, before and around its tasks.",
          )}
        </p>
        <ProjectConversation projectId={home.projectId} />
      </section>

      <section className="project-section">
        <h2 className="settings-subhead">{t('Activity')}</h2>
        {home.activity.length === 0 && (
          <p className="setting-desc">{t('Nothing has happened in this project yet.')}</p>
        )}
        <div className="project-activity">
          {home.activity.map((a) => (
            <div key={a.id} className="project-activity-row">
              <span className="muted small project-activity-when">
                {new Date(a.createdAt).toLocaleString()}
              </span>
              <span>{a.text}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

/** The project's durable discussion stream, with a composer at the bottom. */
function ProjectConversation({ projectId }: { projectId: string }) {
  const messages = useStore((s) => s.projectHome?.messages ?? []);
  const me = useStore((s) => s.user?.id);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const post = () => {
    const body = draft.trim();
    if (!body || busy) return;
    setBusy(true);
    postProjectMessage(projectId, body)
      .then(() => setDraft(''))
      .catch(reportError)
      .finally(() => setBusy(false));
  };
  return (
    <div className="project-conversation">
      {messages.length === 0 && (
        <p className="setting-desc">
          {t('Nothing said yet. What is this project trying to find out?')}
        </p>
      )}
      {messages.map((m) => (
        <div key={m.id} className={`project-message ${m.userId === me ? 'own' : ''}`}>
          <Avatar name={m.name} />
          <div className="project-message-body">
            <div className="small muted">
              {m.name} · {new Date(m.createdAt).toLocaleString()}
            </div>
            <div className="project-message-text">{m.body}</div>
          </div>
        </div>
      ))}
      <div className="project-composer">
        <textarea
          className="input project-composer-input"
          placeholder={t('Discuss the idea, the plan, what to build first…')}
          value={draft}
          rows={2}
          maxLength={10000}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) post();
          }}
        />
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={busy || !draft.trim()}
          onClick={post}
        >
          {t('Post')}
        </button>
      </div>
    </div>
  );
}
