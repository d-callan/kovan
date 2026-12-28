import { t } from '../i18n';
import {
  TASK_LIFECYCLE_STATES,
  canMoveTaskLifecycle,
  machineCapabilityProblem,
  HARNESS_NAMES,
  type Harness,
  type Machine,
  type Task,
  type TaskLifecycleState,
} from '@kovan/shared';
import { ArrowLeft, Bot, Check, Plus, Users } from 'lucide-react';
import {
  delegateMachineRun,
  openNewSession,
  openSession,
  sessionState,
} from '../services/sessions';
import {
  answerAgentRequest,
  approveGraduation,
  createProjectTaskDrafts,
  postProjectMessage,
  rescindGraduation,
  returnToPlanning,
  saveProjectPlan,
  reloadProjectHome,
  orgMemberCandidates,
  mergeTaskDrafts,
  setTaskLifecycle,
  updateTaskDraft,
  updateTaskOwner,
} from '../services/projects';
import { useEffect, useState } from 'react';
import { reportError } from '../store';
import { showView, useStore } from '../store';
import { Avatar } from './ui';
import { Markdown } from './Markdown';
import { FileText, Pencil, X } from 'lucide-react';
import { loadMachines, reloadMembers } from '../services/team';
import { seedTaskDrafts, taskTitles } from '../services/taskDrafts';
import { DialogKeys } from './DialogKeys';

const TASK_STATE_LABEL: Record<TaskLifecycleState, string> = {
  draft: 'Draft',
  ready: 'Ready',
  active: 'Active',
  review: 'Review',
  done: 'Done',
  archived: 'Archived',
};

/** Project tasks that must still finish or be archived before this one starts. */
function unfinishedDependencies(task: Task, sessions: Task[]): Task[] {
  return task.dependsOn
    .map((id) => sessions.find((candidate) => candidate.id === id))
    .filter(
      (dependency): dependency is Task =>
        Boolean(dependency) && !['done', 'archived'].includes(dependency!.taskState),
    );
}

/** Deliberate lifecycle control beside a project task row; execution itself stays in the room. */
function TaskLifecycleSelect({ projectId, session }: { projectId: string; session: Task }) {
  const choices = TASK_LIFECYCLE_STATES.filter(
    (state) =>
      canMoveTaskLifecycle(session.taskState, state) &&
      // Completion states need the execution room's final diff, so they only become available
      // after the room has ended (ending active work itself moves it into review).
      (!['review', 'done', 'archived'].includes(state) || session.status === 'ended') &&
      // Draft/ready work becomes active through pickup or machine delegation, not by relabeling it.
      (state !== 'active' || (session.taskState !== 'draft' && session.taskState !== 'ready')),
  );
  if (choices.length <= 1)
    return <span className="muted small">{t(TASK_STATE_LABEL[session.taskState])}</span>;
  return (
    <select
      className="input lifecycle-select"
      value={session.taskState}
      aria-label={t('Task state')}
      onChange={(e) => {
        const state = e.target.value as TaskLifecycleState;
        if (state === session.taskState) return;
        void setTaskLifecycle(projectId, session.id, state).catch(reportError);
      }}
    >
      {choices.map((state) => (
        <option key={state} value={state}>
          {t(TASK_STATE_LABEL[state])}
        </option>
      ))}
    </select>
  );
}

function DraftReviewActions({ projectId, session }: { projectId: string; session: Task }) {
  const [confirmReject, setConfirmReject] = useState(false);
  const [busy, setBusy] = useState(false);
  const move = (state: TaskLifecycleState) => {
    if (busy) return;
    setBusy(true);
    void setTaskLifecycle(projectId, session.id, state).catch((error) => {
      setBusy(false);
      reportError(error);
    });
  };
  if (confirmReject)
    return (
      <>
        <span className="muted small">{t('Archive this draft?')}</span>
        <button
          className="btn btn-sm btn-danger-ghost"
          disabled={busy}
          onClick={() => move('archived')}
        >
          <X size={12} /> {t('Reject')}
        </button>
        <button className="btn btn-sm" disabled={busy} onClick={() => setConfirmReject(false)}>
          {t('Cancel')}
        </button>
      </>
    );
  return (
    <>
      <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => move('ready')}>
        <Check size={12} /> {t('Accept')}
      </button>
      <button className="btn btn-sm" disabled={busy} onClick={() => setConfirmReject(true)}>
        <X size={12} /> {t('Reject')}
      </button>
    </>
  );
}

/** Sends a machineless draft/ready task to one of the person's machines, activating it. */
function DelegateTaskDialog({
  projectId,
  session,
  blockers,
  onClose,
}: {
  projectId: string;
  session: Task;
  blockers: Task[];
  onClose(): void;
}) {
  const [machines, setMachines] = useState<Machine[] | null>(null);
  const [overrideDependencies, setOverrideDependencies] = useState(false);
  const blockerKey = blockers.map((dependency) => dependency.id).join('|');
  useEffect(() => setOverrideDependencies(false), [session.id, blockerKey]);
  const [machine, setMachine] = useState('auto');
  const [machineHarness, setMachineHarness] = useState<string | null>(null);
  const [machineModel, setMachineModel] = useState<string | null>(null);
  const [instructions, setInstructions] = useState(session.detail);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    loadMachines(`/api/workspaces/${session.workspaceId}`)
      .then((list) => live && setMachines(list))
      .catch((error) => {
        if (live) {
          setMachines([]);
          reportError(error);
        }
      });
    return () => {
      live = false;
    };
  }, [session.workspaceId]);
  const requirements = { harness: machineHarness, model: machineModel, executable: true };
  const capable = (m: Machine) => !machineCapabilityProblem(m, requirements);
  const chosen = machines?.find((m) => m.id === machine) ?? null;
  const harnesses = [
    ...new Set(
      (machines ?? []).flatMap((m) =>
        m.agents.filter((agent) => agent.ready && agent.works).map((agent) => agent.name),
      ),
    ),
  ];
  const models = machineHarness
    ? [
        ...new Set(
          (machines ?? []).flatMap(
            (m) =>
              m.agents.find((agent) => agent.name === machineHarness && agent.ready && agent.works)
                ?.models ?? [],
          ),
        ),
      ]
    : [];
  const usable = machines?.some((m) => m.running < m.slots && capable(m)) ?? false;
  const chosenProblem = chosen ? machineCapabilityProblem(chosen, requirements) : null;
  const chosenBusy = chosen ? chosen.running >= chosen.slots : false;
  const submit = () => {
    const text = instructions.trim();
    if (!text || busy) return;
    setBusy(true);
    void delegateMachineRun(session.id, {
      machine,
      instructions: text,
      machineHarness,
      machineModel,
      overrideDependencies,
    }).then((ok) => {
      setBusy(false);
      if (ok) {
        void reloadProjectHome(projectId);
        onClose();
      }
    });
  };
  return (
    <div className="overlay modal-overlay" onMouseDown={onClose}>
      <form
        className="modal dialog"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <DialogKeys onClose={onClose} />
        <div className="modal-head">
          <h2 className="modal-title">Delegate task</h2>
          <p className="modal-desc">
            Send “{session.title}” to one of your machines. Delegating starts the task.
          </p>
          <button type="button" className="icon-btn modal-close" title="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="dialog-body">
          <label className="field-label">
            Machine
            <select className="select" value={machine} onChange={(e) => setMachine(e.target.value)}>
              <option value="auto">Choose for me</option>
              {(machines ?? []).map((m) => (
                <option key={m.id} value={m.id} disabled={m.running >= m.slots || !capable(m)}>
                  {m.name} · {m.running}/{m.slots} slots{m.online ? '' : ' · offline, queues'}
                  {!capable(m) ? ' · cannot run this choice' : ''}
                </option>
              ))}
            </select>
          </label>
          <label className="field-label">
            Harness
            <select
              className="select"
              value={machineHarness ?? ''}
              onChange={(e) => {
                setMachineHarness(e.target.value || null);
                setMachineModel(null);
              }}
            >
              <option value="">Machine's configured default</option>
              {harnesses.map((harness) => (
                <option key={harness} value={harness}>
                  {HARNESS_NAMES[harness as Harness] ?? harness}
                </option>
              ))}
            </select>
          </label>
          {machineHarness && (
            <label className="field-label">
              Model
              <select
                className="select"
                value={machineModel ?? ''}
                onChange={(e) => setMachineModel(e.target.value || null)}
              >
                <option value="">Configured model for this harness</option>
                {models.map((model) => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
              </select>
            </label>
          )}
          {machines === null ? (
            <p className="small muted">Loading your machines…</p>
          ) : machines.length === 0 ? (
            <p className="small muted">
              No machine of yours is registered here. Open Kovan on a machine that holds this
              repository first.
            </p>
          ) : (
            <p className="small muted">
              {chosen
                ? `${chosen.name} uses its configured agents; offline work waits for its connector.`
                : machineHarness
                  ? 'Kovan picks the least busy capable machine that holds this repository.'
                  : 'Kovan picks the least busy of your machines that holds this repository.'}
            </p>
          )}
          {chosenProblem && (
            <p className="small" style={{ color: 'var(--warn)' }}>
              {chosenProblem}
            </p>
          )}
          {blockers.length > 0 && (
            <div className="choice-list">
              <div className="choice-list-note">
                {t('Waiting on {tasks}', {
                  tasks: blockers.map((dependency) => dependency.title).join(', '),
                })}
              </div>
              <label className="choice-list-row">
                <input
                  type="checkbox"
                  checked={overrideDependencies}
                  onChange={(e) => setOverrideDependencies(e.target.checked)}
                />
                <span>{t('Start anyway before dependencies finish')}</span>
              </label>
            </div>
          )}
          <label className="field-label">
            First instructions
            <textarea
              className="input"
              autoFocus
              rows={5}
              maxLength={8000}
              placeholder="What should the agent do first?"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
            />
          </label>
        </div>
        <div className="dialog-foot">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={
              busy ||
              !instructions.trim() ||
              machines === null ||
              !usable ||
              Boolean(chosenProblem) ||
              chosenBusy ||
              (blockers.length > 0 && !overrideDependencies)
            }
          >
            {busy ? 'Delegating…' : 'Delegate and start'}
          </button>
        </div>
      </form>
    </div>
  );
}

/** Reassigns accountability for accepted work without changing who or what is executing it. */
function TaskOwnerDialog({
  projectId,
  session,
  ownerCandidates,
  onClose,
}: {
  projectId: string;
  session: Task;
  ownerCandidates: { id: string; name: string }[];
  onClose(): void;
}) {
  const initialOwnerId = session.owner?.id ?? null;
  const [ownerId, setOwnerId] = useState<string | null>(initialOwnerId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unchanged = ownerId === initialOwnerId;
  const submit = () => {
    if (busy || unchanged) return;
    setBusy(true);
    setError(null);
    updateTaskOwner(projectId, session.id, { ownerId })
      .then(onClose)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="overlay modal-overlay" onMouseDown={onClose}>
      <form
        className="modal dialog"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <DialogKeys onClose={onClose} />
        <div className="modal-head">
          <h2 className="modal-title">{t('Assign owner')}</h2>
          <p className="modal-desc">
            {t(
              'Choose who is accountable for this task. Ownership does not start execution or grant machine access.',
            )}
          </p>
          <button type="button" className="icon-btn modal-close" title="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="dialog-body">
          <label className="field-label">
            {t('Owner')}
            <select
              className="input"
              autoFocus
              value={ownerId ?? ''}
              onChange={(e) => setOwnerId(e.target.value || null)}
            >
              <option value="">{t('No owner')}</option>
              {ownerCandidates.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.name}
                </option>
              ))}
            </select>
          </label>
          <p className="small muted">
            {t('The owner must be able to pick up work in this project today.')}
          </p>
          {error && <p className="setting-desc danger-text">{error}</p>}
        </div>
        <div className="dialog-foot">
          <button type="button" className="btn" onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || unchanged}>
            {busy ? t('Saving…') : t('Save owner')}
          </button>
        </div>
      </form>
    </div>
  );
}

/** Edits a still-unaccepted proposal, including which project tasks must finish first. */
function EditTaskDraftDialog({
  projectId,
  session,
  tasks,
  ownerCandidates,
  onClose,
}: {
  projectId: string;
  session: Task;
  tasks: Task[];
  ownerCandidates: { id: string; name: string }[];
  onClose(): void;
}) {
  const [title, setTitle] = useState(session.title);
  const [detail, setDetail] = useState(session.detail);
  const [dependsOn, setDependsOn] = useState<string[]>(session.dependsOn);
  const [ownerId, setOwnerId] = useState<string | null>(session.owner?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const candidates = tasks.filter(
    (candidate) => candidate.id !== session.id && candidate.kind === 'task',
  );
  const toggle = (taskId: string, checked: boolean) => {
    setDependsOn((current) =>
      checked ? [...new Set([...current, taskId])] : current.filter((id) => id !== taskId),
    );
  };
  const submit = () => {
    const cleanTitle = title.trim();
    if (!cleanTitle || busy || dependsOn.length > 20) return;
    setBusy(true);
    setError(null);
    updateTaskDraft(projectId, session.id, {
      title: cleanTitle,
      detail: detail.trim(),
      dependsOn,
      ownerId,
    })
      .then(onClose)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="overlay modal-overlay" onMouseDown={onClose}>
      <form
        className="modal dialog"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <DialogKeys onClose={onClose} />
        <div className="modal-head">
          <h2 className="modal-title">{t('Edit draft task')}</h2>
          <p className="modal-desc">
            {t(
              'Change the proposal before accepting it. Dependencies say what must finish first; the owner is only a suggestion.',
            )}
          </p>
          <button type="button" className="icon-btn modal-close" title="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="dialog-body">
          <label className="field-label">
            {t('Task title')}
            <input
              className="input"
              autoFocus
              maxLength={120}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label className="field-label">
            {t('Details')}
            <textarea
              className="input"
              rows={5}
              maxLength={8000}
              placeholder={t('Scope, acceptance notes and context')}
              value={detail}
              onChange={(e) => setDetail(e.target.value)}
            />
          </label>
          <label className="field-label">
            {t('Suggested owner')}
            <select
              className="input"
              value={ownerId ?? ''}
              onChange={(e) => setOwnerId(e.target.value || null)}
            >
              <option value="">{t('No suggested owner')}</option>
              {ownerCandidates.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.name}
                </option>
              ))}
            </select>
          </label>
          <div className="choice-list">
            <div className="choice-list-head">{t('Must finish before this task')}</div>
            {candidates.length === 0 && (
              <div className="choice-list-note">{t('No other tasks in this project yet.')}</div>
            )}
            {candidates.map((candidate) => {
              const checked = dependsOn.includes(candidate.id);
              return (
                <label key={candidate.id} className="choice-list-row">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!checked && dependsOn.length >= 20}
                    onChange={(e) => toggle(candidate.id, e.target.checked)}
                  />
                  <span>
                    {candidate.title}{' '}
                    <span className="muted small">{t(TASK_STATE_LABEL[candidate.taskState])}</span>
                  </span>
                </label>
              );
            })}
            <div className="choice-list-note">
              {t('Dependencies are ordering constraints, not automatic execution.')}
            </div>
          </div>
          {error && <p className="setting-desc danger-text">{error}</p>}
        </div>
        <div className="dialog-foot">
          <button type="button" className="btn" onClick={onClose}>
            {t('Cancel')}
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || !title.trim() || dependsOn.length > 20}
          >
            {busy ? t('Saving…') : t('Save proposal')}
          </button>
        </div>
      </form>
    </div>
  );
}

/** Combines the surviving draft's detail with the scope evidence of drafts selected for merge. */
function composedMergedDetail(target: Task, sources: Task[]): string {
  const parts = [];
  if (target.detail.trim()) parts.push(target.detail.trim());
  for (const source of sources) {
    const detail = source.detail.trim();
    parts.push(
      detail ? `Merged from “${source.title}”:\n${detail}` : `Merged from “${source.title}”.`,
    );
  }
  return parts.join('\n\n');
}

/**
 * Merges draft proposals into the row's draft. The survivor stays a draft: the person decides
 * the combined title/scope/owner here, and nothing executes or leaves the review workflow.
 */
function MergeTaskDraftDialog({
  projectId,
  session,
  tasks,
  ownerCandidates,
  onClose,
}: {
  projectId: string;
  session: Task;
  tasks: Task[];
  ownerCandidates: { id: string; name: string }[];
  onClose(): void;
}) {
  const drafts = tasks.filter(
    (candidate) =>
      candidate.id !== session.id && candidate.kind === 'task' && candidate.taskState === 'draft',
  );
  const [sourceIds, setSourceIds] = useState<string[]>([]);
  const [title, setTitle] = useState(session.title);
  const [detail, setDetail] = useState(session.detail);
  const [detailTouched, setDetailTouched] = useState(false);
  const [ownerId, setOwnerId] = useState<string | null>(session.owner?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selected = drafts.filter((candidate) => sourceIds.includes(candidate.id));
  const mergedIds = new Set([session.id, ...sourceIds]);
  const dependencyIds = [
    ...new Set(
      [session, ...selected]
        .flatMap((task) => task.dependsOn)
        .filter((dependencyId) => !mergedIds.has(dependencyId)),
    ),
  ];
  const dependencyNames = dependencyIds.map(
    (dependencyId) => tasks.find((task) => task.id === dependencyId)?.title ?? t('another task'),
  );
  const sourceOwnerNames = [
    ...new Set(
      selected.map((source) => source.owner?.name).filter((name): name is string => Boolean(name)),
    ),
  ];
  const toggle = (taskId: string, checked: boolean) => {
    const nextIds = checked
      ? [...new Set([...sourceIds, taskId])]
      : sourceIds.filter((id) => id !== taskId);
    setSourceIds(nextIds);
    if (!detailTouched) {
      const nextSources = drafts.filter((candidate) => nextIds.includes(candidate.id));
      setDetail(composedMergedDetail(session, nextSources));
    }
  };
  const submit = () => {
    const cleanTitle = title.trim();
    if (!cleanTitle || sourceIds.length === 0 || detail.length > 8000 || busy) return;
    setBusy(true);
    setError(null);
    mergeTaskDrafts(projectId, session.id, {
      sourceIds,
      title: cleanTitle,
      detail: detail.trim(),
      ownerId,
    })
      .then(onClose)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="overlay modal-overlay" onMouseDown={onClose}>
      <form
        className="modal dialog"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <DialogKeys onClose={onClose} />
        <div className="modal-head">
          <h2 className="modal-title">{t('Merge draft tasks')}</h2>
          <p className="modal-desc">
            {t(
              'Combine other draft proposals into this one. The merged task stays a draft and does not start executing.',
            )}
          </p>
          <button type="button" className="icon-btn modal-close" title="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="dialog-body">
          <div className="choice-list">
            <div className="choice-list-head">
              {t('Drafts to merge into “{title}”', { title: session.title })}
            </div>
            {drafts.length === 0 && (
              <div className="choice-list-note">{t('No other draft tasks in this project.')}</div>
            )}
            {drafts.map((candidate) => (
              <label key={candidate.id} className="choice-list-row">
                <input
                  type="checkbox"
                  checked={sourceIds.includes(candidate.id)}
                  onChange={(e) => toggle(candidate.id, e.target.checked)}
                />
                <span>
                  {candidate.title}
                  {candidate.owner && (
                    <span className="muted small">
                      {' '}
                      · {t('Suggested owner: {name}', { name: candidate.owner.name })}
                    </span>
                  )}
                </span>
              </label>
            ))}
            <div className="choice-list-note">
              {t(
                'Their external dependencies are combined. Tasks waiting on a merged draft will wait on this one.',
              )}
            </div>
          </div>
          <label className="field-label">
            {t('Merged task title')}
            <input
              className="input"
              maxLength={120}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label className="field-label">
            {t('Merged details')}
            <textarea
              className="input"
              rows={7}
              placeholder={t('Scope, acceptance notes and context')}
              value={detail}
              onChange={(e) => {
                setDetail(e.target.value);
                setDetailTouched(true);
              }}
            />
          </label>
          {detail.length > 8000 && (
            <p className="setting-desc danger-text">
              {t('Merged details may be at most 8000 characters.')}
            </p>
          )}
          <label className="field-label">
            {t('Suggested owner')}
            <select
              className="input"
              value={ownerId ?? ''}
              onChange={(e) => setOwnerId(e.target.value || null)}
            >
              <option value="">{t('No suggested owner')}</option>
              {ownerCandidates.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.name}
                </option>
              ))}
            </select>
          </label>
          {sourceOwnerNames.length > 0 && (
            <p className="small muted">
              {t('Merged drafts suggested owners: {names}', { names: sourceOwnerNames.join(', ') })}
            </p>
          )}
          {dependencyNames.length > 0 && (
            <p className="small muted">
              {t('Combined dependencies: {tasks}', { tasks: dependencyNames.join(', ') })}
            </p>
          )}
          {error && <p className="setting-desc danger-text">{error}</p>}
        </div>
        <div className="dialog-foot">
          <button type="button" className="btn" onClick={onClose}>
            {t('Cancel')}
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || sourceIds.length === 0 || !title.trim() || detail.length > 8000}
          >
            {busy ? t('Merging…') : t('Merge drafts')}
          </button>
        </div>
      </form>
    </div>
  );
}

/** Turns plan or proposal text into draft tasks. Drafts execute nothing until a person acts. */
function TaskDraftsDialog({
  projectId,
  seed,
  onClose,
}: {
  projectId: string;
  seed: string;
  onClose(): void;
}) {
  const [text, setText] = useState(seed);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titles = taskTitles(text);
  const tooLong = titles.some((title) => title.length > 120);
  const submit = () => {
    if (busy || titles.length === 0 || titles.length > 20 || tooLong) return;
    setBusy(true);
    setError(null);
    createProjectTaskDrafts(projectId, titles)
      .then(onClose)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="overlay modal-overlay" onMouseDown={onClose}>
      <form
        className="modal dialog"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <DialogKeys onClose={onClose} />
        <div className="modal-head">
          <h2 className="modal-title">Decompose into draft tasks</h2>
          <p className="modal-desc">
            One task per line. Paste an agent proposal or edit what the plan suggests. Drafts do not
            run: make one ready, pick it up, or delegate it when the work is clear.
          </p>
          <button type="button" className="icon-btn modal-close" title="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="dialog-body">
          <textarea
            className="input"
            autoFocus
            rows={10}
            placeholder={'Map the data model\nSketch the import path\nAdd verification'}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <p className={`small ${titles.length > 20 || tooLong ? 'danger-text' : 'muted'}`}>
            {titles.length} draft{titles.length === 1 ? '' : 's'}
            {titles.length > 20 ? ' · at most 20' : ''}
            {tooLong ? ' · each title may be at most 120 characters' : ''}
          </p>
          {error && <p className="setting-desc danger-text">{error}</p>}
        </div>
        <div className="dialog-foot">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || titles.length === 0 || titles.length > 20 || tooLong}
          >
            {busy ? 'Creating drafts…' : 'Create draft tasks'}
          </button>
        </div>
      </form>
    </div>
  );
}

/**
 * A project's home: what it is, who is explicitly in it, its sessions and what has happened.
 * This is where project-scoped artifacts (conversation, spec) land as they arrive; sessions
 * open in the room as always.
 */
export function ProjectView() {
  const home = useStore((s) => s.projectHome);
  const workspaceId = home?.project?.workspaceId ?? null;
  const orgId = home?.project?.orgId ?? null;
  const memberEntry = useStore((s) => (workspaceId ? s.members[workspaceId] : undefined));
  const [delegating, setDelegating] = useState<Task | null>(null);
  const [editing, setEditing] = useState<Task | null>(null);
  const [merging, setMerging] = useState<Task | null>(null);
  const [assigning, setAssigning] = useState<Task | null>(null);
  const [orgOwners, setOrgOwners] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    if (workspaceId && !memberEntry) void reloadMembers(workspaceId);
  }, [workspaceId, memberEntry]);
  useEffect(() => {
    let cancelled = false;
    setOrgOwners([]);
    if (orgId)
      void orgMemberCandidates(orgId).then((members) => {
        if (!cancelled) setOrgOwners(members);
      });
    return () => {
      cancelled = true;
    };
  }, [orgId]);
  if (!home) return null;
  const project = home.project;
  const ownerCandidates = new Map<string, string>();
  for (const participant of home.participants)
    ownerCandidates.set(participant.userId, participant.name);
  if (project?.isDefault)
    for (const member of memberEntry?.members ?? [])
      if (member.kind === 'human' && (member.role === 'editor' || member.role === 'owner'))
        ownerCandidates.set(member.userId, member.name);
  for (const member of orgOwners) ownerCandidates.set(member.id, member.name);
  // Keep an already-valid implicit org member visible even when neither explicit list names them.
  for (const task of home.sessions)
    if (task.owner) ownerCandidates.set(task.owner.id, task.owner.name);
  const ownerList = [...ownerCandidates.entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div className="page project-page">
      <div className="page-header">
        <button className="btn btn-sm" onClick={() => showView('tasks')}>
          <ArrowLeft size={13} /> {t('Tasks')}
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
          title={t('Create a task that belongs to this project')}
        >
          <Plus size={13} /> {t('New task')}
        </button>
      </div>
      {home.error && <p className="setting-desc danger-text">{home.error}</p>}
      {project?.summary && <p className="setting-desc project-summary">{project.summary}</p>}

      {home.agentRequests.length > 0 && (
        <section className="project-section">
          <h2 className="settings-subhead">
            <Bot size={13} /> {t('Teammate requests')}
          </h2>
          {home.agentRequests.map((r) => (
            <div key={r.id} className="project-request">
              <span className="project-request-text">
                {r.mine
                  ? t('{name} asks to borrow {agent}', {
                      name: r.requesterName,
                      agent: r.agentName,
                    })
                  : r.status === 'pending'
                    ? t('Waiting for the owner of {agent} to approve your request', {
                        agent: r.agentName,
                      })
                    : t('{agent}: {status}', { agent: r.agentName, status: r.status })}
              </span>
              {r.mine && r.status === 'pending' && (
                <span className="project-request-actions">
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={() => void answerAgentRequest(home.projectId, r.id, true)}
                  >
                    {t('Approve')}
                  </button>
                  <button
                    className="btn btn-sm"
                    onClick={() => void answerAgentRequest(home.projectId, r.id, false)}
                  >
                    {t('Decline')}
                  </button>
                </span>
              )}
            </div>
          ))}
        </section>
      )}

      <section className="project-section">
        <h2 className="settings-subhead">
          <FileText size={13} /> {t('Plan')}
        </h2>
        <ProjectPlanSection projectId={home.projectId} />
      </section>

      <div className="project-columns">
        <section className="project-section">
          <h2 className="settings-subhead">{t('Tasks')}</h2>
          {home.sessions.length === 0 && (
            <p className="setting-desc">
              {t(
                'No tasks in this project yet. Create one when the work is clear enough to pick up.',
              )}
            </p>
          )}
          {home.sessions.map((s) => {
            const follows = unfinishedDependencies(s, home.sessions);
            return (
              <div key={s.id} className="project-session-item">
                <button className="project-session-row" onClick={() => void openSession(s.id)}>
                  <span className={`nav-dot state-${sessionState(s)}`} />
                  <span className="project-session-main">
                    <span className="project-session-title">{s.title}</span>
                    {s.detail && <span className="project-session-detail">{s.detail}</span>}
                    {s.owner && (
                      <span className="project-session-detail">
                        {s.taskState === 'draft'
                          ? t('Suggested owner: {name}', { name: s.owner.name })
                          : t('Owner: {name}', { name: s.owner.name })}
                      </span>
                    )}
                    {follows.length > 0 && (
                      <span className="project-session-detail">
                        {t('Waiting on {tasks}', {
                          tasks: follows.map((dependency) => dependency.title).join(', '),
                        })}
                      </span>
                    )}
                  </span>
                  <span className="muted small">
                    {s.kind === 'task'
                      ? t(TASK_STATE_LABEL[s.taskState])
                      : s.status === 'active'
                        ? t('active')
                        : t('ended')}
                  </span>
                </button>
                {s.kind === 'task' && s.taskState === 'draft' && (
                  <>
                    <button className="btn btn-sm" onClick={() => setEditing(s)}>
                      <Pencil size={12} /> {t('Edit')}
                    </button>
                    {home.sessions.some(
                      (candidate) =>
                        candidate.id !== s.id &&
                        candidate.kind === 'task' &&
                        candidate.taskState === 'draft',
                    ) && (
                      <button className="btn btn-sm" onClick={() => setMerging(s)}>
                        {t('Merge')}
                      </button>
                    )}
                  </>
                )}
                {s.kind === 'task' && s.taskState !== 'draft' && s.taskState !== 'archived' && (
                  <button className="btn btn-sm" onClick={() => setAssigning(s)}>
                    <Users size={12} /> {s.owner ? t('Reassign') : t('Assign')}
                  </button>
                )}
                {s.kind === 'task' &&
                  (s.taskState === 'draft' ? (
                    <DraftReviewActions projectId={home.projectId} session={s} />
                  ) : (
                    <TaskLifecycleSelect projectId={home.projectId} session={s} />
                  ))}
                {s.kind === 'task' &&
                  (s.taskState === 'draft' || s.taskState === 'ready') &&
                  !s.machine && (
                    <button className="btn btn-sm" onClick={() => setDelegating(s)}>
                      {t('Delegate')}
                    </button>
                  )}
              </div>
            );
          })}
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
      {delegating && (
        <DelegateTaskDialog
          projectId={home.projectId}
          session={delegating}
          blockers={unfinishedDependencies(delegating, home.sessions)}
          onClose={() => setDelegating(null)}
        />
      )}
      {editing && (
        <EditTaskDraftDialog
          projectId={home.projectId}
          session={editing}
          tasks={home.sessions}
          ownerCandidates={ownerList}
          onClose={() => setEditing(null)}
        />
      )}
      {merging && (
        <MergeTaskDraftDialog
          projectId={home.projectId}
          session={merging}
          tasks={home.sessions}
          ownerCandidates={ownerList}
          onClose={() => setMerging(null)}
        />
      )}
      {assigning && (
        <TaskOwnerDialog
          projectId={home.projectId}
          session={assigning}
          ownerCandidates={ownerList}
          onClose={() => setAssigning(null)}
        />
      )}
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

/**
 * The living plan document: rendered markdown normally, a plain editor when editing. Saves build
 * on the loaded revision; a conflict means someone else saved first and their text is not lost.
 */
function ProjectPlanSection({ projectId }: { projectId: string }) {
  const plan = useStore((s) => s.projectHome?.plan ?? null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const graduation = useStore((s) => s.projectHome?.graduation ?? null);
  const project = useStore((s) => s.projectHome?.project ?? null);
  const meId = useStore((s) => s.user?.id);
  if (!plan) return null;
  const start = () => {
    setDraft(plan.body);
    setError(null);
    setEditing(true);
  };
  const save = () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    saveProjectPlan(projectId, plan.revision, draft)
      .then(() => setEditing(false))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const bar = (
    <GraduationBar
      projectId={projectId}
      mode={project?.mode ?? 'planning'}
      access={project?.access ?? null}
      graduation={graduation}
      meId={meId ?? null}
    />
  );
  if (editing)
    return (
      <div className="project-plan-editor">
        {bar}
        <textarea
          className="input project-plan-textarea"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          rows={14}
          maxLength={200000}
          autoFocus
        />
        {error && <p className="setting-desc danger-text">{error}</p>}
        <div className="project-plan-actions">
          <button className="btn btn-sm btn-primary" disabled={busy} onClick={save}>
            {busy ? t('Saving…') : t('Save revision')}
          </button>
          <button className="btn btn-sm" disabled={busy} onClick={() => setEditing(false)}>
            {t('Cancel')}
          </button>
          <span className="muted small">
            {t('Based on revision {n}; saving creates the next one.', { n: plan.revision })}
          </span>
        </div>
      </div>
    );
  return (
    <div className="project-plan">
      {bar}
      {plan.body ? (
        <div className="project-plan-body">
          <Markdown text={plan.body} />
        </div>
      ) : (
        <p className="setting-desc">
          {t('No plan yet. What is this project trying to do, and how will it know it worked?')}
        </p>
      )}
      <div className="project-plan-actions">
        <button className="btn btn-sm" onClick={start}>
          <Pencil size={12} /> {plan.body ? t('Edit plan') : t('Write the plan')}
        </button>
        <button className="btn btn-sm" onClick={() => setDrafting(true)}>
          {t('Decompose into tasks')}
        </button>
        {plan.revision > 0 && (
          <span className="muted small">
            {t('Revision {n}', { n: plan.revision })}
            {plan.authorName ? ` · ${plan.authorName}` : ''}
          </span>
        )}
      </div>
      {drafting && (
        <TaskDraftsDialog
          projectId={projectId}
          seed={seedTaskDrafts(plan.body)}
          onClose={() => setDrafting(false)}
        />
      )}
    </div>
  );
}

/**
 * Where the project stands: planning until the owner-participants approve the plan, implementation
 * after. Owners approve or take their approval back; anyone sees honestly whose approval is missing.
 */
function GraduationBar({
  projectId,
  mode,
  access,
  graduation,
  meId,
}: {
  projectId: string;
  mode: 'planning' | 'implementation';
  access: string | null;
  graduation: {
    required: { userId: string; name: string }[];
    approved: { userId: string; name: string }[];
  } | null;
  meId: string | null;
}) {
  const [busy, setBusy] = useState(false);
  if (mode === 'implementation')
    return (
      <div className="project-graduation-bar">
        <span className="small">
          {t('Implementation mode: the plan is approved and tasks execute.')}
        </span>
        {access === 'owner' && (
          <button
            className="btn btn-sm btn-ghost"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              returnToPlanning(projectId)
                .catch(reportError)
                .finally(() => setBusy(false));
            }}
          >
            {t('Return to planning')}
          </button>
        )}
      </div>
    );
  const approvedIds = new Set((graduation?.approved ?? []).map((a) => a.userId));
  const missing = (graduation?.required ?? []).filter((r) => !approvedIds.has(r.userId));
  const mineApproved = meId ? approvedIds.has(meId) : false;
  const mine = access === 'owner';
  const act = (fn: (id: string) => Promise<void>) => {
    setBusy(true);
    fn(projectId)
      .catch(reportError)
      .finally(() => setBusy(false));
  };
  return (
    <div className="project-graduation-bar">
      <span className="small">
        {missing.length === 0
          ? t('Every owner approved; graduating…')
          : t('Planning mode: graduates when every project owner approves the plan.')}
        {missing.length > 0 && ` ${t('Waiting on')} ${missing.map((m) => m.name).join(', ')}.`}
      </span>
      {mine &&
        (mineApproved ? (
          <button
            className="btn btn-sm btn-ghost"
            disabled={busy}
            onClick={() => act(rescindGraduation)}
          >
            {t('Take my approval back')}
          </button>
        ) : (
          <button
            className="btn btn-sm btn-primary"
            disabled={busy}
            onClick={() => act(approveGraduation)}
          >
            {t('Approve the plan')}
          </button>
        ))}
    </div>
  );
}
