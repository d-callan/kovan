import type {
  Experiment,
  ExperimentAgentExecutionInboxItem,
  ExperimentAgentRequestInboxItem,
} from '@kovan/shared';
import { ArrowLeft, ExternalLink, FlaskConical, GitCompare, Plus } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { t } from '../i18n';
import {
  answerExperimentAgentRequest,
  archiveExperiment,
  cancelExperimentExecution,
  closeExperiment,
  createExperiment,
  loadExperimentInbox,
  loadExperiments,
  openExperiment,
  postExperimentMessage,
  reloadExperimentHome,
  reopenExperiment,
} from '../services/experiments';
import { currentOrg } from '../services/team';
import { reportError, useStore } from '../store';
import { PageHeader } from './PageHeader';
import { Avatar } from './ui';

function InboxCard({ request }: { request: ExperimentAgentRequestInboxItem }) {
  const [busy, setBusy] = useState(false);
  const answer = (approve: boolean) => {
    if (busy) return;
    setBusy(true);
    void answerExperimentAgentRequest(request.id, approve)
      .catch(reportError)
      .finally(() => setBusy(false));
  };
  return (
    <div className="project-request">
      <div className="project-request-text">
        <strong>
          {t('{name} asks to borrow {agent}', {
            name: request.requesterName,
            agent: request.agentName,
          })}
        </strong>
        <div className="muted small">
          {t('Experiment: {title}', { title: request.experimentTitle })}
        </div>
        <div className="small">{request.mentionText}</div>
        <div className="muted small">
          {t(
            'Approving this request lets your agent use experiment context and work in its directory on your machine. You do not get access to the rest of the experiment, and you can stop lending while it is active.',
          )}
        </div>
      </div>
      <div className="project-request-actions">
        <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => answer(true)}>
          {t('Approve')}
        </button>
        <button className="btn btn-sm" disabled={busy} onClick={() => answer(false)}>
          {t('Decline')}
        </button>
      </div>
    </div>
  );
}

function LentExecutionCard({ execution }: { execution: ExperimentAgentExecutionInboxItem }) {
  const [busy, setBusy] = useState(false);
  const stop = () => {
    if (busy) return;
    setBusy(true);
    void cancelExperimentExecution(execution.experimentId, execution.agentUserId)
      .catch(reportError)
      .finally(() => setBusy(false));
  };
  return (
    <div className="project-request">
      <div className="project-request-text">
        <strong>{t('{agent} is running on your machine', { agent: execution.agentName })}</strong>
        <div className="muted small">
          {t('Experiment: {title}', { title: execution.experimentTitle })} · {execution.machineName}{' '}
          · {t(execution.state)}
        </div>
      </div>
      <div className="project-request-actions">
        <button className="btn btn-sm" disabled={busy} onClick={stop}>
          {t('Stop lending')}
        </button>
      </div>
    </div>
  );
}

function ExperimentInbox() {
  const requests = useStore((s) => s.experimentRequestInbox);
  const executions = useStore((s) => s.lentExperimentExecutions);
  if (requests.length === 0 && executions.length === 0) return null;
  return (
    <section className="project-section">
      <h2 className="group-label">{t('Agent lending')}</h2>
      {executions.map((execution) => (
        <LentExecutionCard
          key={`${execution.experimentId}:${execution.agentUserId}`}
          execution={execution}
        />
      ))}
      {requests.map((request) => (
        <InboxCard key={request.id} request={request} />
      ))}
    </section>
  );
}

function CreateExperiment({ orgId }: { orgId: string }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true);
    void createExperiment(orgId, title.trim(), summary.trim())
      .then(() => {
        setTitle('');
        setSummary('');
        setOpen(false);
      })
      .catch(reportError)
      .finally(() => setBusy(false));
  };
  if (!open)
    return (
      <button className="btn btn-primary" onClick={() => setOpen(true)}>
        <Plus size={14} /> {t('New experiment')}
      </button>
    );
  return (
    <form className="project-invite-form" onSubmit={submit}>
      <input
        className="input"
        value={title}
        autoFocus
        maxLength={120}
        placeholder={t('Experiment title')}
        onChange={(event) => setTitle(event.target.value)}
      />
      <input
        className="input"
        value={summary}
        maxLength={4000}
        placeholder={t('What are you trying to learn?')}
        onChange={(event) => setSummary(event.target.value)}
      />
      <button className="btn btn-sm btn-primary" disabled={!title.trim() || busy}>
        {t('Create')}
      </button>
      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setOpen(false)}>
        {t('Cancel')}
      </button>
    </form>
  );
}

function ExperimentRow({ experiment }: { experiment: Experiment }) {
  return (
    <button
      type="button"
      className="project-card project-main"
      onClick={() => void openExperiment(experiment.id).catch(reportError)}
    >
      <FlaskConical size={18} />
      <span className="project-session-main">
        <span className="project-session-title">{experiment.title}</span>
        <span className="project-session-detail">
          {experiment.directory} · {t(experiment.status)}
          {experiment.summary ? ` · ${experiment.summary}` : ''}
        </span>
      </span>
    </button>
  );
}

function ExperimentList() {
  const experiments = useStore((s) => s.experiments);
  const active = experiments.filter((experiment) => experiment.status === 'active');
  const archived = experiments.filter((experiment) => experiment.status === 'archived');
  return (
    <>
      <ExperimentInbox />
      <section className="project-section">
        <h2 className="group-label">{t('Active experiments')}</h2>
        {active.length === 0 ? (
          <div className="empty-text">
            {t(
              'Experiments are free-form directories plus durable conversations. Ask agents for feedback, notes, scripts, data, or runs before an idea becomes project work.',
            )}
          </div>
        ) : (
          <div className="project-list">
            {active.map((experiment) => (
              <ExperimentRow key={experiment.id} experiment={experiment} />
            ))}
          </div>
        )}
      </section>
      {archived.length > 0 && (
        <section className="project-section">
          <h2 className="group-label">{t('Archived')}</h2>
          <div className="project-list">
            {archived.map((experiment) => (
              <ExperimentRow key={experiment.id} experiment={experiment} />
            ))}
          </div>
        </section>
      )}
    </>
  );
}

function RepositoryCard() {
  const home = useStore((s) => s.experimentHome);
  if (!home?.experiment || !home.repository) return null;
  const repository = home.repository;
  return (
    <section className="project-section">
      <h2 className="group-label">{t('Experiment output')}</h2>
      <div className="project-plan-body">
        <div>
          <strong>{home.experiment.directory}</strong>
        </div>
        <div className="muted small">
          {t('Files publish to branch {branch}; the directory itself stays free-form.', {
            branch: repository.branch,
          })}
        </div>
        <div className="comment-actions">
          {repository.branchUrl && (
            <a className="link-btn" href={repository.branchUrl} target="_blank" rel="noreferrer">
              <ExternalLink size={12} /> {t('Inspect branch')}
            </a>
          )}
          {repository.compareUrl && (
            <a className="link-btn" href={repository.compareUrl} target="_blank" rel="noreferrer">
              <GitCompare size={12} /> {t('Compare or merge')}
            </a>
          )}
        </div>
      </div>
    </section>
  );
}

function ExecutionCard() {
  const home = useStore((s) => s.experimentHome);
  const [busy, setBusy] = useState<string | null>(null);
  if (!home?.experiment || !home.execution || home.execution.agents.length === 0) return null;
  const experiment = home.experiment;
  const stop = (agentUserId: string) => {
    if (busy) return;
    setBusy(agentUserId);
    void cancelExperimentExecution(home.experimentId, agentUserId)
      .catch(reportError)
      .finally(() => setBusy(null));
  };
  return (
    <section className="project-section">
      <h2 className="group-label">{t('Agent execution')}</h2>
      {home.execution.agents.map((agent) => (
        <div className="project-request" key={agent.agentUserId}>
          <div className="project-request-text">
            <strong>{agent.agentName}</strong>
            <div className="muted small">
              {t(agent.state)}
              {agent.machineName ? ` · ${agent.machineName}` : ''}
              {agent.queuedMentions > 0
                ? ` · ${t('{count} queued mentions', { count: agent.queuedMentions })}`
                : ''}
              {agent.lastRunStatus
                ? ` · ${t('last run: {status}', { status: agent.lastRunStatus })}`
                : ''}
            </div>
            {agent.publication.state !== 'unknown' && (
              <div className="muted small">
                {agent.publication.state === 'published'
                  ? t('Latest experiment output was published.')
                  : t('Publication failed: {error}', {
                      error: agent.publication.error ?? 'unknown',
                    })}
              </div>
            )}
            {agent.lastError && <div className="muted small">{agent.lastError}</div>}
          </div>
          {experiment.canManage && agent.state !== 'idle' && (
            <div className="project-request-actions">
              <button
                className="btn btn-sm"
                disabled={busy === agent.agentUserId}
                onClick={() => stop(agent.agentUserId)}
              >
                {t('Stop agent')}
              </button>
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

function AgentRequests() {
  const home = useStore((s) => s.experimentHome);
  const [busy, setBusy] = useState<string | null>(null);
  if (!home || home.agentRequests.length === 0) return null;
  const answer = (requestId: string, approve: boolean) => {
    if (busy) return;
    setBusy(requestId);
    void answerExperimentAgentRequest(requestId, approve)
      .then(() => reloadExperimentHome(home.experimentId))
      .catch(reportError)
      .finally(() => setBusy(null));
  };
  return (
    <section className="project-section">
      <h2 className="group-label">{t('Agent requests')}</h2>
      {home.agentRequests.map((request) => (
        <div className="project-request" key={request.id}>
          <div className="project-request-text">
            {t('{name} asks to borrow {agent}', {
              name: request.requesterName,
              agent: request.agentName,
            })}
            <div className="muted small">{t(request.status)}</div>
          </div>
          {request.mine && request.status === 'pending' && (
            <div className="project-request-actions">
              <button
                className="btn btn-sm btn-primary"
                disabled={busy === request.id}
                onClick={() => answer(request.id, true)}
              >
                {t('Approve')}
              </button>
              <button
                className="btn btn-sm"
                disabled={busy === request.id}
                onClick={() => answer(request.id, false)}
              >
                {t('Decline')}
              </button>
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

function Conversation() {
  const home = useStore((s) => s.experimentHome);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  if (!home?.experiment) return null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const body = text.trim();
    if (!body || busy) return;
    setBusy(true);
    void postExperimentMessage(home.experimentId, body)
      .then(() => setText(''))
      .catch(reportError)
      .finally(() => setBusy(false));
  };
  return (
    <section className="project-section project-conversation">
      <h2 className="group-label">{t('Conversation')}</h2>
      {home.messages.length === 0 && (
        <div className="empty-text">
          {t(
            'Start with the question, evidence, or uncertainty. Mention an AI teammate by name to ask it for feedback or work.',
          )}
        </div>
      )}
      {home.messages.map((message) => (
        <div className="project-message" key={message.id}>
          <Avatar name={message.name} src={message.avatarUrl} size={24} />
          <div className="project-message-body">
            <div className="muted small">
              {message.name} · {new Date(message.createdAt).toLocaleString()}
            </div>
            <div className="project-message-text">{message.body}</div>
          </div>
        </div>
      ))}
      <form className="project-composer" onSubmit={submit}>
        <textarea
          className="input project-composer-input"
          rows={3}
          value={text}
          placeholder={
            home.experiment.status === 'archived'
              ? t('Reopen the experiment to continue the conversation')
              : t('Discuss the idea, or mention an agent by name…')
          }
          disabled={home.experiment.status === 'archived'}
          onChange={(event) => setText(event.target.value)}
        />
        <button
          className="btn btn-primary"
          disabled={!text.trim() || busy || home.experiment.status === 'archived'}
        >
          {t('Send')}
        </button>
      </form>
    </section>
  );
}

function ExperimentHome() {
  const home = useStore((s) => s.experimentHome);
  const [busy, setBusy] = useState(false);
  if (!home) return null;
  if (!home.experiment)
    return <div className="empty-text">{home.error ?? t('Loading experiment…')}</div>;
  const experiment = home.experiment;
  const toggleLifecycle = () => {
    if (busy) return;
    setBusy(true);
    const action = experiment.status === 'active' ? archiveExperiment : reopenExperiment;
    void action(experiment.id)
      .catch(reportError)
      .finally(() => setBusy(false));
  };
  return (
    <>
      <ExperimentInbox />
      {home.error && <div className="empty-text">{home.error}</div>}
      {experiment.summary && <p className="project-summary">{experiment.summary}</p>}
      <div className="project-columns">
        <div>
          <Conversation />
        </div>
        <div>
          <RepositoryCard />
          <ExecutionCard />
          <AgentRequests />
          <section className="project-section">
            <h2 className="group-label">{t('Participants')}</h2>
            {home.participants.map((participant) => (
              <div className="project-participant-row" key={participant.userId}>
                <Avatar name={participant.name} src={participant.avatarUrl} size={22} />
                <span>{participant.name}</span>
                <span className="muted small">{t(participant.role)}</span>
              </div>
            ))}
            <div className="muted small">
              {t(
                'Full organization members can read experiments. Explicit participants are for collaborators and narrower access.',
              )}
            </div>
          </section>
          {experiment.canManage && (
            <section className="project-section">
              <button className="btn btn-sm" disabled={busy} onClick={toggleLifecycle}>
                {experiment.status === 'active' ? t('Archive experiment') : t('Reopen experiment')}
              </button>
            </section>
          )}
        </div>
      </div>
    </>
  );
}

export function ExperimentsPage() {
  const signedIn = useStore((s) => s.signedIn);
  const orgs = useStore((s) => s.orgs);
  const currentOrgId = useStore((s) => s.currentOrgId);
  const teamWorkspaces = useStore((s) => s.teamWorkspaces);
  const home = useStore((s) => s.experimentHome);
  const org = currentOrg({ orgs, currentOrgId, teamWorkspaces });

  useEffect(() => {
    closeExperiment();
    if (!signedIn || !org) return;
    void Promise.all([loadExperiments(org.id), loadExperimentInbox()]).catch(reportError);
  }, [signedIn, org?.id]);

  if (!signedIn)
    return (
      <div className="page project-page">
        <PageHeader title={t('Experiments')} />
        <div className="empty">
          <FlaskConical className="empty-mark" size={32} />
          <div className="empty-title">{t('Sign in to use experiments')}</div>
          <div className="empty-text">
            {t(
              'Experiments are organization-scoped conversations and repositories for ideas before they become project work.',
            )}
          </div>
        </div>
      </div>
    );

  return (
    <div className="page project-page">
      <PageHeader title={home?.experiment?.title ?? t('Experiments')}>
        {home ? (
          <button className="btn btn-sm" onClick={closeExperiment}>
            <ArrowLeft size={13} /> {t('All experiments')}
          </button>
        ) : org ? (
          <CreateExperiment orgId={org.id} />
        ) : null}
      </PageHeader>
      {!org ? (
        <div className="empty-text">{t('No organization is available yet.')}</div>
      ) : home ? (
        <ExperimentHome />
      ) : (
        <ExperimentList />
      )}
    </div>
  );
}
