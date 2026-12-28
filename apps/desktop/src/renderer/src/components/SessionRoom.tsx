import {
  can,
  machineCapabilityProblem,
  mayActOnLane,
  type LaneEvent,
  type Machine,
  type Participant,
  type Task,
} from '@kovan/shared';
import { t } from '../i18n';
import {
  ArrowLeft,
  CircleAlert,
  Eye,
  ArrowUp,
  ChevronRight,
  FileCode2,
  Gauge,
  GitBranch,
  Hand,
  History,
  ListPlus,
  Lock,
  X,
  ListChecks,
  MessageSquare,
  LogIn,
  LogOut,
  Square,
  Trash2,
  Users,
  Workflow,
  Bot,
} from 'lucide-react';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  foldEvents,
  HARNESS_NAMES,
  JEV_MODEL_ID,
  type AgentOption,
  type ConversationEvent,
  type Harness,
  optionLabel,
} from '../../../shared/agent';
import { answerApproval } from '../services/agent';
import {
  answerTeamApproval,
  closeSession,
  deleteSession,
  endSession,
  fixBlocker,
  joinSession,
  leaveSession,
  openSession,
  cancelMachineRun,
  openSessionCheckout,
  reassignMachineRun,
  retryMachineRun,
  sessionState,
  watchSession,
} from '../services/sessions';
import { readLocal, setState, showView, useStore, writeLocal } from '../store';
import { Chat, Composer, formatCost, type ApprovalHandler } from './AgentPanel';
import { SessionComments, TranscriptThread } from './Comments';
import { handOff, lockPath, steer, takeOverLane, unlockPath } from '../services/flow';
import { discardSubagent, retrySubagent, startSubagent, subagentPath } from '../services/sync';
import { openWorkspace } from '../services/workspace';
import { ReplayView } from './ReplayView';
import { SessionFiles } from '../fileOpener';
import { TaskGraph } from './TaskGraph';
import { loadMachines, workspaceMode } from '../services/team';
import { laneRoute, type Subagent } from '@kovan/shared';
import { addAiToSession } from '../services/agents';
import { PlanPanel } from './PlanPanel';
import { Avatar } from './ui';

// Stable empty values: a selector returning a fresh [] or {} re-renders forever.
const NONE_LIST: never[] = [];

function useUnfinishedDependencies(session: Task): Task[] {
  const active = useStore((s) => s.sessions[session.workspaceId] ?? NONE_LIST);
  const ended = useStore((s) => s.history[session.workspaceId] ?? NONE_LIST);
  const project = useStore((s) =>
    s.projectHome?.projectId === session.projectId ? s.projectHome.sessions : NONE_LIST,
  );
  return useMemo(() => {
    const candidates = new Map<string, Task>();
    for (const task of [...active, ...ended, ...project]) candidates.set(task.id, task);
    return session.dependsOn
      .map((id) => candidates.get(id))
      .filter(
        (dependency): dependency is Task =>
          dependency !== undefined && !['done', 'archived'].includes(dependency.taskState),
      );
  }, [active, ended, project, session]);
}

function waitingToStart(session: Task, dependencies: Task[]): boolean {
  return (
    (session.taskState === 'draft' || session.taskState === 'ready') && dependencies.length > 0
  );
}
const NONE_MAP: Record<string, never> = {};

/** The same words as the phone: what's going on, not the state machine's names. */
const STATE_LABEL = {
  running: 'Working',
  waiting: 'Needs a yes',
  awaiting: 'Stopped: someone needs to take over',
  review: 'Ready for review',
  idle: 'Nothing running',
  ended: 'Ended',
  draft: 'Draft',
  ready: 'Ready',
  done: 'Done',
} as const;

function machineRunText(session: Task): string {
  const run = session.machineRun;
  if (!run) return 'Waiting for the machine connector';
  if (run.status === 'failed') return `Machine run failed: ${run.error ?? 'unknown error'}`;
  if (run.status === 'cancelled') return 'Machine run cancelled';
  if (run.status === 'succeeded')
    return `Completed${run.endedAt ? ` ${new Date(run.endedAt).toLocaleString()}` : ''}`;
  if (session.machineOnline === false)
    return run.status === 'queued'
      ? 'Queued: the machine is offline and picks this up when it wakes'
      : 'Machine offline: the connector may have crashed or gone to sleep';
  if (run.cancellationRequestedAt) return 'Cancellation requested; waiting for the connector';
  if ((run.status === 'running' || run.status === 'claimed') && !run.active)
    return run.status === 'running'
      ? 'Machine run stalled: the connector is online but the harness is no longer active'
      : 'Machine claim stalled before the harness started';
  if (run.status === 'running')
    return `Started${run.startedAt ? ` ${new Date(run.startedAt).toLocaleString()}` : ''}`;
  if (run.status === 'claimed') return 'Claimed by the machine connector';
  return 'Waiting for the machine connector';
}

function canRetryMachineRun(session: Task): boolean {
  const run = session.machineRun;
  return Boolean(
    run &&
    run.status !== 'succeeded' &&
    !(run.active && session.machineOnline !== false) &&
    (run.status !== 'queued' || session.machineOnline === false),
  );
}

function canCancelMachineRun(session: Task): boolean {
  const run = session.machineRun;
  return Boolean(
    run && ['queued', 'claimed', 'running'].includes(run.status) && !run.cancellationRequestedAt,
  );
}

function agentLine(p: Participant): string {
  const harness = p.harness ? (HARNESS_NAMES[p.harness as Harness] ?? p.harness) : 'Agent';
  // CLI lanes report "claude-code · claude-haiku-5-5"; the harness is already named.
  const model =
    p.model === JEV_MODEL_ID
      ? 'JevRouter'
      : (p.model
          ?.replace(/^(claude-code|codex|antigravity|devin) · /, '')
          .replace(/^claude-(?=opus|sonnet|haiku)/, '') ?? null);
  return model && model !== 'default' ? `${harness} · ${model}` : harness;
}

/** Keeps a scroller pinned to the newest output unless the reader scrolled up. */
function useStick(dep: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [dep]);
  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };
  return { ref, onScroll };
}

function DependencyOverrideChoice({
  blockers,
  checked,
  onChange,
}: {
  blockers: Task[];
  checked: boolean;
  onChange(checked: boolean): void;
}) {
  return blockers.length === 0 ? null : (
    <div className="dependency-override">
      <span className="muted small">
        {t('Waiting on {tasks}', {
          tasks: blockers.map((dependency) => dependency.title).join(', '),
        })}
      </span>
      <label className="dependency-override-check">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        <span>{t('Start anyway before dependencies finish')}</span>
      </label>
    </div>
  );
}

const RAIL_WIDTH = 270;

/**
 * A drag handle between two columns. It resizes the column before it (a lane) or after it (the
 * rail), from that column's width when the drag began; a double click resets it.
 */
function Splitter({
  resizes,
  min,
  max,
  onChange,
  onDone,
  onReset,
}: {
  resizes: 'before' | 'after';
  min: number;
  max: number;
  onChange(width: number): void;
  onDone?(width: number): void;
  onReset(): void;
}) {
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const handle = e.currentTarget;
    const column = resizes === 'before' ? handle.previousElementSibling : handle.nextElementSibling;
    if (!column) return;
    e.preventDefault();
    const startX = e.clientX;
    const start = column.getBoundingClientRect().width;
    let width = start;
    handle.classList.add('dragging');
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      width = Math.round(Math.min(max, Math.max(min, start + (resizes === 'before' ? dx : -dx))));
      onChange(width);
    };
    const up = () => {
      handle.classList.remove('dragging');
      onDone?.(width);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  return (
    <div
      className="nav-resizer room-splitter"
      role="separator"
      aria-orientation="vertical"
      title="Drag to resize · double-click to reset"
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
    />
  );
}

function Lane({
  session,
  participant,
  events,
  mine,
  canAnswer,
  othersAgents,
  width,
}: {
  session: Task;
  participant: Participant;
  events: LaneEvent[];
  mine: boolean;
  /** Whether this person may answer for this lane's agent (see `mayActOnLane`). */
  canAnswer: boolean;
  othersAgents: 'owners' | 'editors';
  /** Set once someone drags its edge; otherwise lanes share the room evenly. */
  width?: number | undefined;
}) {
  const conversation = useStore((s) => s.conversation);
  const local = mine && conversation?.session?.id === session.id ? conversation : null;
  const source = (local?.events ??
    (events as unknown as ConversationEvent[])) as ConversationEvent[];
  const items = useMemo(() => foldEvents(source), [source]);
  const { ref, onScroll } = useStick(items);
  const [commenting, setCommenting] = useState<number | null>(null);
  const aiTeammates = useStore((st) => st.aiAgents[session.workspaceId]);
  const roleOf = aiTeammates?.find((a) => a.id === participant.userId)?.role ?? null;
  const route = laneRoute(participant);
  const live = session.status === 'active';
  const state = live ? participant.state : 'idle';

  // Who answers for this lane's agent: its person, the owners, and editors when allowed.
  const owner =
    participant.kind === 'agent' ? (participant.hostName ?? 'its host') : participant.name;
  const approvals: ApprovalHandler = local
    ? { answer: answerApproval, note: 'Approves this exact action, once' }
    : {
        answer: (id, ok) => void answerTeamApproval(session.id, participant.userId, id, ok),
        note: `You answer for ${owner}'s agent · the first answer counts`,
        blocked: canAnswer
          ? undefined
          : `${owner} answers this${othersAgents === 'editors' ? ', or any editor' : ', or an owner of the workspace'}.`,
      };

  return (
    <section
      className={`lane ${mine ? 'lane-mine' : ''}`}
      style={width ? { flex: `0 0 ${width}px` } : undefined}
    >
      <header className="lane-head">
        {participant.kind === 'agent' ? (
          <span className="ai-avatar sm" title="AI teammate">
            <Bot size={12} />
          </span>
        ) : (
          <Avatar name={participant.name} src={participant.avatarUrl} size={20} />
        )}
        <span className="lane-name">
          {participant.name}
          {participant.kind === 'agent' && <span className="ai-badge">AI</span>}
          {roleOf && <span className="role-chip">{t(roleOf)}</span>}
          {mine && <span className="muted"> (you)</span>}
        </span>
        {route.kind === 'unknown' ? (
          <span className="lane-agent mono" title={agentLine(participant)}>
            {agentLine(participant)}
          </span>
        ) : (
          <span
            className={`route-chip ${route.kind}`}
            title={`${t(route.detail)} (${agentLine(participant)})`}
          >
            {t(route.key, route.values)}
          </span>
        )}
        <span className={`state-chip state-${state}`}>{STATE_LABEL[state]}</span>
      </header>
      <div className="lane-scroll" ref={ref} onScroll={onScroll}>
        {items.length === 0 ? (
          <div className="lane-empty">
            {mine && live
              ? t('Prompt your agent below. Everyone in the task sees this lane live.')
              : t("Nothing from {name}'s agent yet.", { name: participant.name })}
          </div>
        ) : (
          <Chat
            items={items}
            userName={participant.name}
            assigned={participant.kind === 'agent'}
            avatarUrl={participant.avatarUrl}
            approvals={approvals}
            annotate={{
              comment: (i) => setCommenting(commenting === i ? null : i),
              after: (i, excerpt) => (
                <TranscriptThread
                  session={session}
                  laneUserId={participant.userId}
                  index={i}
                  excerpt={excerpt}
                  composing={commenting === i}
                  onDone={() => setCommenting(null)}
                />
              ),
            }}
          />
        )}
        {state === 'running' && items.at(-1)?.kind !== 'tool' && (
          <div className="thinking">
            <span className="dot-pulse" /> Working…
          </div>
        )}
      </div>
      {live &&
        (local ? (
          <Composer />
        ) : mine ? (
          <div className="lane-foot">
            Your lane runs on another machine. Open this workspace here to prompt from this one.
          </div>
        ) : participant.kind === 'agent' ? (
          <TaskBox session={session} participant={participant} />
        ) : (
          <SteerBox session={session} participant={participant} />
        ))}
    </section>
  );
}

/** In an AI teammate's lane: give it a task, or guide the one it is on. */
function TaskBox({ session, participant }: { session: Task; participant: Participant }) {
  const role = useStore((s) => s.teamWorkspaces.find((w) => w.id === session.workspaceId)?.role);
  const [text, setText] = useState('');
  const canAsk = Boolean(role && can(role, 'agent.steer'));
  const running = participant.state === 'running' || participant.state === 'waiting';
  const name = participant.name;
  const send = () =>
    void steer(session.id, participant.userId, text.trim()).then((ok) => ok && setText(''));
  return (
    <div className="steer-box">
      <textarea
        className="composer-input"
        rows={2}
        disabled={!canAsk}
        placeholder={
          !canAsk
            ? `${name} is an AI teammate. Your role can watch.`
            : running
              ? `${name} is working. Guide it…`
              : t('Give {name} a task…', { name })
        }
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && text.trim()) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="steer-bar">
        <span className="muted small">
          {session.machine
            ? t('Runs on {host}', { host: session.machine.name })
            : participant.hostName
              ? t("Runs on {host}'s machine · paid by {host}", { host: participant.hostName })
              : t('Not running on any machine')}
          {!running && canAsk && ' · starts only when you send it'}
        </span>
        <span className="spacer" />
        {canAsk && (
          <button
            className="send-btn"
            title={running ? 'Send guidance (Enter)' : 'Delegate this task (Enter)'}
            disabled={!text.trim()}
            onClick={send}
          >
            <ArrowUp size={14} />
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * In a teammate's lane: guide their running agent (it runs on their account), or take over
 * their work — their agent stops at a safe checkpoint and yours carries on.
 */
function SteerBox({ session, participant }: { session: Task; participant: Participant }) {
  const role = useStore((s) => s.teamWorkspaces.find((w) => w.id === session.workspaceId)?.role);
  const [text, setText] = useState('');
  const canSteer = Boolean(role && can(role, 'agent.steer'));
  const canTake = Boolean(role && can(role, 'agent.takeover'));
  const running = participant.state === 'running' || participant.state === 'waiting';
  const name = participant.name;
  return (
    <div className="steer-box">
      <textarea
        className="composer-input"
        rows={2}
        disabled={!canSteer || !running}
        placeholder={
          !canSteer
            ? `${name} is using ${agentLine(participant)}. Your role can watch.`
            : running
              ? `${name} is using ${agentLine(participant)}. Guide their agent as it works…`
              : participant.state === 'awaiting'
                ? `${name}'s agent stopped (${participant.awaitingReason ?? 'usage limit'}). Take over to continue.`
                : `${name} is using ${agentLine(participant)}. Their agent is idle.`
        }
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && text.trim()) {
            e.preventDefault();
            void steer(session.id, participant.userId, text.trim()).then((ok) => ok && setText(''));
          }
        }}
      />
      <div className="steer-bar">
        <span
          className="muted small"
          title={
            !running && participant.snapshotAt
              ? `${name}'s work as of then (uncommitted edits too), saved on the team's Git remote under a hidden ref, so it can be taken over. Git sync in Settings → Workspaces turns this off.`
              : undefined
          }
        >
          {running
            ? `Guidance runs on ${name}'s account`
            : participant.snapshotAt
              ? `Last checkpoint ${ago(participant.snapshotAt)} · on the team remote`
              : ''}
        </span>
        <span className="spacer" />
        {canTake && (
          <button
            className={`btn btn-sm ${participant.state === 'awaiting' ? 'btn-primary' : ''}`}
            title="Their agent stops at a safe checkpoint; yours continues on your account"
            onClick={() => void takeOverLane(session.id, participant.userId, name)}
          >
            <Hand size={12} /> Take over
          </button>
        )}
        {canSteer && running && (
          <button
            className="send-btn"
            title="Guide (Enter)"
            disabled={!text.trim()}
            onClick={() =>
              void steer(session.id, participant.userId, text.trim()).then(
                (ok) => ok && setText(''),
              )
            }
          >
            <ArrowUp size={14} />
          </button>
        )}
      </div>
    </div>
  );
}

function ago(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  return minutes < 1
    ? t('just now')
    : minutes < 60
      ? t('{n}m ago', { n: minutes })
      : t('{n}h ago', { n: Math.round(minutes / 60) });
}

function DiffText({ diff }: { diff: string }) {
  return (
    <pre className="final-diff mono">
      {diff.split('\n').map((line, i) => (
        <div
          key={i}
          className={
            line.startsWith('+') && !line.startsWith('+++')
              ? 'add'
              : line.startsWith('-') && !line.startsWith('---')
                ? 'del'
                : line.startsWith('@@')
                  ? 'hunk'
                  : line.startsWith('diff ')
                    ? 'file'
                    : ''
          }
        >
          {line || ' '}
        </div>
      ))}
    </pre>
  );
}

const joinKey = (o: AgentOption) => `${o.harness}:${o.model}:${o.account ?? ''}`;

function joinLabel(o: AgentOption, accounts: { id: string; name: string }[]): string {
  return optionLabel(
    o,
    undefined,
    o.account ? accounts.find((a) => a.id === o.account)?.name : undefined,
  );
}

function JoinAgentPicker({
  choices,
  value,
  onChange,
}: {
  choices: AgentOption[];
  value: string;
  onChange: (key: string) => void;
}) {
  const accounts = useStore((s) => s.agentAccounts);
  return (
    <select
      className="select"
      title="Agent for your lane"
      value={value}
      onChange={(e) => onChange(e.target.value)}
    >
      {choices.map((o) => (
        <option key={joinKey(o)} value={joinKey(o)}>
          {joinLabel(o, accounts)}
        </option>
      ))}
    </select>
  );
}

function ConfigureAgentsButton() {
  return (
    <button
      className="btn btn-primary btn-sm"
      onClick={() => {
        setState({ settingsSection: 'agents' });
        showView('settings');
      }}
    >
      Configure an agent first
    </button>
  );
}

function SessionTab({ session }: { session: Task }) {
  const room = useStore((s) => s.room);
  const user = useStore((s) => s.user);
  const presence = useStore((s) => s.presence[session.workspaceId] ?? NONE_LIST);
  const role = useStore((s) => s.teamWorkspaces.find((w) => w.id === session.workspaceId)?.role);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [moving, setMoving] = useState(false);
  const [moveTargets, setMoveTargets] = useState<Machine[] | null>(null);
  const [moveTarget, setMoveTarget] = useState('');
  const canDelete = Boolean(role && (can(role, 'task.delete') || session.createdBy === user?.id));
  const roster = useStore((st) => st.aiAgents[session.workspaceId]);
  const roles = new Map((roster ?? []).filter((a) => a.role).map((a) => [a.id, a.role!]));
  const me = session.participants.find((p) => p.userId === user?.id);
  const live = session.status === 'active';
  const online = new Set(presence.map((p) => p.userId));
  const blocker = room?.blocker ?? null;
  const joinChoices = useStore((s) => s.settings.agentOrder);
  const [joinKeyChoice, setJoinKeyChoice] = useState('');
  const joinChoice =
    joinChoices.find((o) => joinKey(o) === joinKeyChoice) ?? joinChoices[0] ?? null;
  const unfinished = useUnfinishedDependencies(session);
  const pickupBlocked = waitingToStart(session, unfinished);
  const [overrideDependencies, setOverrideDependencies] = useState(false);
  const blockerKey = unfinished.map((dependency) => dependency.id).join('|');
  useEffect(() => setOverrideDependencies(false), [session.id, blockerKey]);
  const fixLabel =
    blocker?.fix === 'branch'
      ? `Switch to ${blocker.branch}`
      : blocker?.fix === 'setup'
        ? 'Set up the workspace'
        : blocker?.fix === 'provider'
          ? blocker.section === 'agents'
            ? 'Open Agents'
            : 'Add a key'
          : blocker?.fix === 'watch' && !me
            ? 'Watch instead'
            : null;

  return (
    <>
      <div className="rail-people">
        {session.participants.map((p) => (
          <div key={p.userId} className="rail-person">
            <span className="rail-avatar">
              {p.kind === 'agent' ? (
                <span className="ai-avatar sm" title="AI teammate">
                  <Bot size={12} />
                </span>
              ) : (
                <Avatar name={p.name} src={p.avatarUrl} size={22} />
              )}
              {online.has(p.userId) && <span className="online-dot" />}
            </span>
            <span className="rail-name">
              <span>
                {p.name}
                {p.kind === 'agent' && <span className="ai-badge">AI</span>}
                {p.kind === 'agent' && roles.get(p.userId) && (
                  <span className="role-chip">{t(roles.get(p.userId)!)}</span>
                )}
                {p.userId === user?.id && <span className="muted"> (you)</span>}
              </span>
              <span className="rail-sub">
                {p.mode === 'watch'
                  ? 'watching'
                  : p.kind === 'agent' && (session.machine || p.hostName)
                    ? `${agentLine(p)} · on ${session.machine?.name ?? `${p.hostName}'s machine`}`
                    : agentLine(p)}
              </span>
            </span>
            {p.mode === 'watch' ? (
              <Eye size={13} className="muted" />
            ) : (
              <span className={`rail-state state-${live ? p.state : 'idle'}`}>
                {live ? STATE_LABEL[p.state].toLowerCase() : ''}
              </span>
            )}
          </div>
        ))}
        {session.participants.length === 0 && <div className="rail-empty">No one here yet.</div>}
      </div>

      {blocker && (
        <div className="rail-blocker">
          <CircleAlert size={14} />
          <div>
            <div>{blocker.reason}</div>
            {fixLabel && (
              <button
                className="btn btn-sm"
                onClick={() => joinChoice && void fixBlocker(session, joinChoice)}
              >
                {fixLabel}
              </button>
            )}
          </div>
        </div>
      )}

      {live && (
        <div className="rail-actions">
          {me?.mode !== 'join' &&
            (joinChoice ? (
              <>
                <DependencyOverrideChoice
                  blockers={pickupBlocked ? unfinished : []}
                  checked={overrideDependencies}
                  onChange={setOverrideDependencies}
                />
                <JoinAgentPicker
                  choices={joinChoices}
                  value={joinKey(joinChoice)}
                  onChange={setJoinKeyChoice}
                />
                <button
                  className="btn btn-primary btn-sm"
                  disabled={room?.joining || (pickupBlocked && !overrideDependencies)}
                  onClick={() => void joinSession(session, joinChoice, '', overrideDependencies)}
                >
                  <LogIn size={13} />{' '}
                  {room?.joining
                    ? 'Checking…'
                    : session.taskState === 'ready' || session.taskState === 'draft'
                      ? 'Pick up with your agent'
                      : 'Join with your agent'}
                </button>
              </>
            ) : (
              <ConfigureAgentsButton />
            ))}
          {!me && (
            <button className="btn btn-sm" onClick={() => void watchSession(session)}>
              <Eye size={13} /> Watch
            </button>
          )}
          {me && (
            <button className="btn btn-sm" onClick={() => void leaveSession(session)}>
              <LogOut size={13} /> Leave
            </button>
          )}
          {role && can(role, 'task.join') && (
            <button
              className="btn btn-sm btn-danger-ghost"
              onClick={() => void endSession(session)}
            >
              <Square size={11} /> End execution
            </button>
          )}
        </div>
      )}

      {!live && canDelete && (
        <div className="rail-actions">
          {confirmDelete ? (
            <>
              <span className="small muted">
                Delete for good? Its transcript, plan, comments and changes go with it.
              </span>
              <button
                className="btn btn-sm btn-danger-ghost"
                onClick={() => void deleteSession(session)}
              >
                <Trash2 size={12} /> Delete now
              </button>
              <button className="btn btn-sm" onClick={() => setConfirmDelete(false)}>
                Cancel
              </button>
            </>
          ) : (
            <button className="btn btn-sm btn-danger-ghost" onClick={() => setConfirmDelete(true)}>
              <Trash2 size={12} /> Delete task
            </button>
          )}
        </div>
      )}

      <div className="rail-section">
        <div className="rail-label">Branch</div>
        <div className="mono small">
          <GitBranch size={12} /> {session.branch ?? 'no branch'}
        </div>
      </div>
      {session.machine && (
        <div className="rail-section">
          <div className="rail-label">Machine</div>
          <div className="mono small" title={session.worktreePath ?? undefined}>
            {session.machine.name}
            {session.machineRun?.harness && (
              <div className="muted small">
                {session.machineRun.harness}
                {session.machineRun.model ? ` · ${session.machineRun.model}` : ''}
                {` · attempt ${session.machineRun.attempt}`}
              </div>
            )}
            <div
              className="small"
              style={session.machineRun?.status === 'failed' ? { color: 'var(--warn)' } : undefined}
            >
              {machineRunText(session)}
            </div>
            {session.machineRun?.error && session.machineRun.status !== 'failed' && (
              <div className="small" style={{ color: 'var(--warn)' }}>
                {session.machineRun.error}
              </div>
            )}
            {session.machineRun?.processId && (
              <div className="muted small">Process {session.machineRun.processId}</div>
            )}
            {session.worktreePath && <div className="muted rail-path">{session.worktreePath}</div>}
            {canRetryMachineRun(session) && (
              <button className="btn btn-sm" onClick={() => void retryMachineRun(session.id)}>
                Retry on this machine
              </button>
            )}
            {canRetryMachineRun(session) &&
              (moving ? (
                <div className="machine-move">
                  {moveTargets === null ? (
                    <span className="muted small">Loading your machines…</span>
                  ) : moveTargets.length === 0 ? (
                    <span className="muted small">
                      No capable machine of yours can take this work.
                    </span>
                  ) : (
                    <>
                      <select
                        className="select"
                        value={moveTarget}
                        onChange={(e) => setMoveTarget(e.target.value)}
                      >
                        {moveTargets.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                            {m.online ? '' : ' (offline — queues)'}
                          </option>
                        ))}
                      </select>
                      <button
                        className="btn btn-sm btn-primary"
                        disabled={!moveTarget}
                        onClick={() => {
                          setMoving(false);
                          void reassignMachineRun(session.id, moveTarget);
                        }}
                      >
                        Move here
                      </button>
                    </>
                  )}
                  <button className="btn btn-sm" onClick={() => setMoving(false)}>
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  className="btn btn-sm"
                  onClick={() => {
                    setMoving(true);
                    setMoveTargets(null);
                    void loadMachines(`/api/workspaces/${session.workspaceId}`)
                      .then((list) => {
                        const requirements = {
                          harness: session.machineRun?.harness ?? null,
                          model: session.machineRun?.model ?? null,
                          resume: session.kind === 'planning',
                          executable: session.machineRun?.instructions != null,
                        };
                        const others = list.filter(
                          (m) =>
                            m.id !== session.machine?.id &&
                            m.running < m.slots &&
                            !machineCapabilityProblem(m, requirements),
                        );
                        setMoveTargets(others);
                        setMoveTarget(others[0]?.id ?? '');
                      })
                      .catch(() => setMoveTargets([]));
                  }}
                >
                  Move to another machine
                </button>
              ))}
            {canCancelMachineRun(session) && (
              <button className="btn btn-sm" onClick={() => void cancelMachineRun(session.id)}>
                Cancel machine run
              </button>
            )}
          </div>
        </div>
      )}
      {session.issue && (
        <div className="rail-section">
          <div className="rail-label">Issue</div>
          <div className="mono small" title="Its pull request closes this issue">
            {session.issue.url ? (
              <a href={session.issue.url} target="_blank" rel="noreferrer">
                #{session.issue.number}
              </a>
            ) : (
              `#${session.issue.number}`
            )}
          </div>
        </div>
      )}
      <div className="rail-section">
        <div className="rail-label">Spent on this task</div>
        <div className="mono small">{formatCost(session.cost)}</div>
      </div>
      {session.touchedFiles.length > 0 && (
        <div className="rail-section">
          <div className="rail-label">Touched files</div>
          {session.touchedFiles.slice(0, 12).map((f) => (
            <div key={f} className="rail-file mono" title={f}>
              <FileCode2 size={12} /> {f}
            </div>
          ))}
          {session.touchedFiles.length > 12 && (
            <div className="muted small">and {session.touchedFiles.length - 12} more</div>
          )}
        </div>
      )}
    </>
  );
}

/** The right rail: people and actions, the plan, and the session's comments. */
const ACTIVITY_FILTERS: { id: string; label: string; kinds: string[] | null }[] = [
  { id: 'all', label: 'All', kinds: null },
  {
    id: 'turns',
    label: 'Turns',
    kinds: ['turn_started', 'turn_interrupted', 'steer', 'limit_hit'],
  },
  {
    id: 'permissions',
    label: 'Permissions',
    kinds: ['mode_changed', 'lock', 'unlock', 'approval_answered'],
  },
  { id: 'takeovers', label: 'Takeovers', kinds: ['takeover_requested', 'handed_over'] },
  {
    id: 'git',
    label: 'Git',
    kinds: [
      'subagent_started',
      'subagent_integrated',
      'subagent_failed',
      'paused',
      'resumed',
      'sync_paused',
      'conflict',
      'pr_opened',
      'merged',
    ],
  },
  {
    id: 'other',
    label: 'Other',
    kinds: ['comment', 'outcome_unknown', 'outcome_recorded', 'joined', 'left'],
  },
];

function ActivityFeed({ session }: { session: Task }) {
  const feed = useStore((s) => s.activity[session.id]);
  const [filter, setFilter] = useState('all');
  const kinds = ACTIVITY_FILTERS.find((f) => f.id === filter)?.kinds ?? null;
  const shown = (feed ?? []).filter((a) => !kinds || kinds.includes(a.kind));
  return (
    <div className="activity-feed">
      <div className="activity-filters">
        {ACTIVITY_FILTERS.map((f) => (
          <button
            key={f.id}
            className={filter === f.id ? 'on' : ''}
            onClick={() => setFilter(f.id)}
          >
            {f.label}
          </button>
        ))}
      </div>
      {shown.length === 0 && <div className="rail-empty">Nothing yet.</div>}
      {shown.slice(0, 80).map((a) => (
        <div key={a.id} className={`activity-row kind-${a.kind}`}>
          <div>{a.text}</div>
          <div className="muted small mono">
            {new Date(a.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            {a.detail ? ` · ${a.detail}` : ''}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Who spent what in this session, from the turns in the lanes. */
function UsagePanel({ session }: { session: Task }) {
  const lanes = useStore((s) => s.room?.lanes ?? NONE_MAP);
  const conversation = useStore((s) => s.conversation);
  const me = useStore((s) => s.user?.id);
  const rows = session.participants
    .filter((p) => p.mode === 'join')
    .map((p) => {
      const events =
        p.userId === me && conversation?.session?.id === session.id
          ? (conversation.events as { type: string; cost?: number }[])
          : ((lanes[p.userId] ?? []) as { type: string; cost?: number }[]);
      const ends = events.filter((e) => e.type === 'turn_end');
      return { p, turns: ends.length, cost: ends.reduce((sum, e) => sum + (e.cost ?? 0), 0) };
    });
  return (
    <div className="usage-rows">
      {rows.map(({ p, turns, cost }) => (
        <div key={p.userId} className="usage-row">
          <span>{p.name}</span>
          <span className="muted small">{agentLine(p)}</span>
          <span className="spacer" />
          <span className="mono small">
            {turns} turn{turns === 1 ? '' : 's'} · {formatCost(cost)}
          </span>
        </div>
      ))}
      <div className="usage-row total">
        <span>Task</span>
        <span className="spacer" />
        <span className="mono small">{formatCost(session.cost)}</span>
      </div>
    </div>
  );
}

function QueuePanel({ session }: { session: Task }) {
  const conversation = useStore((s) => s.conversation);
  const queued = useStore((s) =>
    conversation?.session?.id === session.id ? s.queues[conversation.id] : undefined,
  );
  if (!queued?.length)
    return <div className="rail-empty">Nothing queued. Pick “Queue next” in your composer.</div>;
  return (
    <div className="threads">
      {queued.map((q, i) => (
        <div key={i} className="queue-item" title={q.text}>
          <span className="mono muted">{i + 1}</span>
          <span className="queue-text">{q.text}</span>
        </div>
      ))}
    </div>
  );
}

function LocksPanel({ session }: { session: Task }) {
  const me = useStore((s) => s.user?.id);
  const role = useStore((s) => s.teamWorkspaces.find((w) => w.id === session.workspaceId)?.role);
  const [path, setPath] = useState('');
  const name = (id: string) => session.participants.find((p) => p.userId === id)?.name ?? 'someone';
  const canLock = Boolean(role && can(role, 'task.join')) && session.status === 'active';
  return (
    <div className="locks">
      {session.locks.map((l) => (
        <div key={l.path} className="rail-file mono" title={`Locked by ${name(l.userId)}`}>
          <Lock size={11} /> {l.path}
          <span className="spacer" />
          <span className="muted small">{name(l.userId)}</span>
          {(l.userId === me || role === 'owner') && (
            <button
              className="icon-btn"
              title="Unlock"
              onClick={() => void unlockPath(session.id, l.path)}
            >
              <X size={11} />
            </button>
          )}
        </div>
      ))}
      {canLock && (
        <form
          className="plan-add"
          onSubmit={(e) => {
            e.preventDefault();
            if (path.trim()) void lockPath(session.id, path.trim()).then(() => setPath(''));
          }}
        >
          <Lock size={12} className="muted" />
          <input
            className="input mono"
            placeholder="Lock a file: agents won't edit it"
            value={path}
            onChange={(e) => setPath(e.target.value)}
          />
        </form>
      )}
    </div>
  );
}

function HandOffMenu({ session }: { session: Task }) {
  const members = useStore((s) => s.members[session.workspaceId]?.members ?? NONE_LIST);
  const me = useStore((s) => s.user?.id);
  const workspace = useStore((s) => s.teamWorkspaces.find((w) => w.id === session.workspaceId));
  const [open, setOpen] = useState(false);
  // Alone in a Solo workspace there is nobody to hand work to.
  if (workspaceMode(workspace) === 'solo') return null;
  return (
    <span className="popover-anchor">
      <button
        className="btn btn-sm"
        onClick={() => setOpen(!open)}
        title="Give your lane's work to a teammate"
      >
        <Hand size={12} /> Hand off
      </button>
      {open && (
        <div className="menu plan-menu" onMouseLeave={() => setOpen(false)}>
          <div className="menu-label">Hand your work to</div>
          {members
            .filter((m) => m.userId !== me)
            .map((m) => (
              <button
                key={m.userId}
                className="menu-item"
                onClick={() => {
                  setOpen(false);
                  void handOff(session.id, m.userId, m.name);
                }}
              >
                <span className="menu-title">{m.name}</span>
                <span className="menu-hint">{m.role}</span>
              </button>
            ))}
        </div>
      )}
    </span>
  );
}

/** The right rail: the video's sections, each folding open on its own. */
const SUB_LABEL: Record<Subagent['status'], string> = {
  running: 'RUNNING',
  checking: 'CHECKING',
  passed: 'PASSED',
  integrated: 'INTEGRATED',
  failed: 'FAILED',
  conflict: 'CONFLICT',
  cancelled: 'DISCARDED',
  answered: 'ANSWERED',
};

const CHECK_MARK: Record<Subagent['checks'][number]['status'], string> = {
  passed: '✓',
  failed: '✗',
  not_run: '–',
  blocked: '⊘',
};

function SubagentRow({ sub, mine }: { sub: Subagent; mine: boolean }) {
  const done = sub.status === 'integrated' || sub.status === 'answered';
  const bad = sub.status === 'failed' || sub.status === 'conflict';
  const progress =
    sub.status === 'running'
      ? Math.min(85, 10 + sub.rev * 12)
      : sub.status === 'checking'
        ? 85 + (sub.checksTotal ? (sub.checksPassed / sub.checksTotal) * 15 : 0)
        : 100;
  return (
    <div className="subagent">
      <div className="subagent-head">
        <span className={`subagent-status ${sub.status}`}>{SUB_LABEL[sub.status]}</span>
        <span className="subagent-task" title={sub.task}>
          {sub.task}
        </span>
      </div>
      <div className="subagent-meta">
        <span className="add">+{sub.added}</span>
        <span className="del">−{sub.removed}</span>
        {sub.checksTotal > 0 && (
          <span title="Checks passed">
            {sub.checksPassed}/{sub.checksTotal}
          </span>
        )}
        <span title="Revisions: each edit it made">rev {sub.rev}</span>
        <span className="spacer" />
        <span>{sub.parentName}</span>
      </div>
      {sub.status !== 'cancelled' && (
        <div className={`subagent-bar ${done ? 'done' : bad ? 'bad' : ''}`}>
          <span style={{ width: `${progress}%` }} />
        </div>
      )}
      {sub.detail && (
        <div className="subagent-detail" title={sub.detail}>
          {sub.detail}
        </div>
      )}
      {sub.checks.length > 0 && (
        <ul className="subagent-checks">
          {sub.checks.map((c) => (
            <li key={c.name} className={`check-${c.status}`} title={c.detail ?? c.command ?? ''}>
              <span className="check-mark">{CHECK_MARK[c.status]}</span>
              <span className="check-name">{c.name}</span>
              <span className="check-state">
                {c.status === 'not_run' ? 'not run' : c.status}
                {c.ms !== null && c.status !== 'not_run' ? ` · ${(c.ms / 1000).toFixed(1)}s` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
      {mine && bad && (
        <div className="subagent-actions">
          <button
            className="btn btn-sm"
            onClick={() =>
              void subagentPath(sub.id).then((p) => {
                if (p) void openWorkspace(p);
              })
            }
          >
            Review
          </button>
          <button className="btn btn-sm" onClick={() => void retrySubagent(sub.id)}>
            Check again
          </button>
          <button className="btn btn-sm" onClick={() => void discardSubagent(sub.id)}>
            Discard
          </button>
        </div>
      )}
      {mine && sub.status === 'running' && (
        <div className="subagent-actions">
          <button className="btn btn-sm" onClick={() => void discardSubagent(sub.id)}>
            Stop
          </button>
        </div>
      )}
    </div>
  );
}

function SubagentsPanel({ session }: { session: Task }) {
  const subs = useStore((s) => s.subagents[session.id]) ?? NONE_LIST;
  const me = useStore((s) => s.user?.id);
  const lane = useStore((s) =>
    s.conversation?.session?.id === session.id ? s.conversation.id : null,
  );
  const [task, setTask] = useState('');
  return (
    <div className="subagents">
      {subs.length === 0 && (
        <p className="muted small">
          A subagent takes a side task in its own worktree from a snapshot of your lane; your agent
          keeps going. It joins your lane once its checks pass, exactly once.
        </p>
      )}
      {subs.map((sub) => (
        <SubagentRow key={sub.id} sub={sub} mine={sub.parentUserId === me} />
      ))}
      {lane && session.status === 'active' && (
        <form
          className="rail-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!task.trim()) return;
            void startSubagent(lane, task.trim()).then((ok) => ok && setTask(''));
          }}
        >
          <input
            className="input"
            placeholder="A side task for a subagent…"
            value={task}
            onChange={(e) => setTask(e.target.value)}
          />
        </form>
      )}
    </div>
  );
}

const NO_AGENTS: never[] = [];
/** Adds an AI participant to the session roster; it does not start work until asked. */
function AddAiTeammate({ session }: { session: Task }) {
  const agents = useStore((s) => s.aiAgents[session.workspaceId]) ?? NO_AGENTS;
  const order = useStore((s) => s.settings.agentOrder);
  const accounts = useStore((s) => s.agentAccounts);
  const [executionIndex, setExecutionIndex] = useState(0);
  const execution = order[executionIndex] ?? order[0];
  const accountName = (step: (typeof order)[number]) =>
    step.account
      ? (accounts.find((a) => a.id === step.account)?.name ?? 'removed account')
      : step.harness !== 'kovan'
        ? accounts.find((a) => a.harness === step.harness)?.name
        : undefined;
  const free = agents.filter(
    (a) => !session.participants.some((p) => p.userId === a.id && p.mode === 'join'),
  );
  if (free.length === 0) return null;
  return (
    <label className="add-ai">
      <Bot size={13} />
      <select
        className="select"
        value=""
        onChange={(e) =>
          e.target.value && void addAiToSession(session, e.target.value, execution ?? null)
        }
      >
        <option value="">Add an AI participant…</option>
        {free.map((a) => (
          <option key={a.id} value={a.id}>
            {a.name} · {a.model}
          </option>
        ))}
      </select>
      {order.length > 0 && (
        <select
          className="select"
          title="Execution on this machine"
          value={executionIndex}
          onChange={(e) => setExecutionIndex(Number(e.target.value))}
        >
          {order.map((step, i) => (
            <option key={`${i}:${step.harness}:${step.model}:${step.account ?? ''}`} value={i}>
              {optionLabel(step, undefined, accountName(step))}
            </option>
          ))}
        </select>
      )}
      <span className="small muted">
        {execution
          ? `Runs with ${optionLabel(execution, undefined, accountName(execution))} on your machine when delegated.`
          : 'No runnable agent is configured here; it can join, but delegation needs Settings → Agents.'}{' '}
        Adding does not start work.
      </span>
    </label>
  );
}

function Rail({ session, width }: { session: Task; width: number }) {
  const [open, setOpen] = useState<Record<string, boolean>>({
    people: true,
    comments: true,
    plan: true,
    activity: true,
  });
  // A notice ("Ana mentioned you") can ask for a section: it opens, and scrolls into view.
  const focus = useStore((s) => s.railFocus);
  useEffect(() => {
    if (!focus) return;
    setOpen((o) => ({ ...o, [focus]: true }));
    setState({ railFocus: null });
    requestAnimationFrame(() =>
      document.querySelector(`[data-rail="${focus}"]`)?.scrollIntoView({ block: 'nearest' }),
    );
  }, [focus]);
  const plan = useStore((s) => s.plans[session.id]);
  const comments = useStore((s) => s.comments[session.workspaceId]);
  const feed = useStore((s) => s.activity[session.id]);
  const subs = useStore((s) => s.subagents[session.id]);
  const me = useStore((s) => s.user?.id);
  const joined = session.participants.some((p) => p.userId === me && p.mode === 'join');
  const openComments = (comments ?? []).filter(
    (c) =>
      c.taskId === session.id &&
      !c.parentId &&
      c.status === 'open' &&
      (c.anchor.kind === 'session' || c.anchor.kind === 'transcript'),
  ).length;
  const steps = plan?.steps ?? [];
  const section = (
    id: string,
    icon: React.ReactNode,
    title: string,
    count: string | null,
    body: React.ReactNode,
  ) => (
    <div className="rail-section-fold" data-rail={id}>
      <button className="rail-fold-head" onClick={() => setOpen({ ...open, [id]: !open[id] })}>
        <ChevronRight size={12} className={open[id] ? 'turned' : ''} />
        {icon}
        <span>{title}</span>
        {count && <span className="rail-count">{count}</span>}
      </button>
      {open[id] && <div className="rail-fold-body">{body}</div>}
    </div>
  );
  return (
    <aside className="room-rail" style={{ width }}>
      {section(
        'people',
        <Users size={13} />,
        'People',
        String(session.participants.length),
        <>
          <SessionTab session={session} />
          {joined && session.status === 'active' && <HandOffMenu session={session} />}
          {session.status === 'active' && <AddAiTeammate session={session} />}
        </>,
      )}
      {section(
        'comments',
        <MessageSquare size={13} />,
        'Comments',
        openComments ? String(openComments) : null,
        <SessionComments session={session} />,
      )}
      {section(
        'plan',
        <ListChecks size={13} />,
        'Plan',
        steps.length ? `${steps.filter((x) => x.status === 'done').length}/${steps.length}` : null,
        <PlanPanel session={session} />,
      )}
      {section(
        'subagents',
        <Workflow size={13} />,
        'Subagents',
        subs?.length ? String(subs.length) : null,
        <SubagentsPanel session={session} />,
      )}
      {section('queue', <ListPlus size={13} />, 'Queue', null, <QueuePanel session={session} />)}
      {section(
        'locks',
        <Lock size={13} />,
        'Locks',
        session.locks.length ? String(session.locks.length) : null,
        <LocksPanel session={session} />,
      )}
      {section(
        'activity',
        <History size={13} />,
        'Activity',
        feed?.length ? String(feed.length) : null,
        <ActivityFeed session={session} />,
      )}
      {section('usage', <Gauge size={13} />, 'Usage', null, <UsagePanel session={session} />)}
    </aside>
  );
}

function LaneJoinControl({ session, joining }: { session: Task; joining: boolean }) {
  const choices = useStore((s) => s.settings.agentOrder);
  const [key, setKey] = useState('');
  const choice = choices.find((o) => joinKey(o) === key) ?? choices[0] ?? null;
  const unfinished = useUnfinishedDependencies(session);
  const pickupBlocked = waitingToStart(session, unfinished);
  const [overrideDependencies, setOverrideDependencies] = useState(false);
  const blockerKey = unfinished.map((dependency) => dependency.id).join('|');
  useEffect(() => setOverrideDependencies(false), [session.id, blockerKey]);
  if (!choice) return <ConfigureAgentsButton />;
  return (
    <>
      <DependencyOverrideChoice
        blockers={pickupBlocked ? unfinished : []}
        checked={overrideDependencies}
        onChange={setOverrideDependencies}
      />
      <JoinAgentPicker choices={choices} value={joinKey(choice)} onChange={setKey} />
      <button
        className="btn btn-primary"
        disabled={joining || (pickupBlocked && !overrideDependencies)}
        onClick={() => void joinSession(session, choice, '', overrideDependencies)}
      >
        <LogIn size={14} />{' '}
        {joining
          ? 'Checking…'
          : session.taskState === 'ready' || session.taskState === 'draft'
            ? 'Pick up with your agent'
            : 'Join with your agent'}
      </button>
    </>
  );
}

export function SessionRoom() {
  const room = useStore((s) => s.room);
  const user = useStore((s) => s.user);
  const workspaces = useStore((s) => s.teamWorkspaces);
  const tab = useStore((s) => s.roomTab);
  const setTab = (roomTab: typeof tab) => setState({ roomTab });
  const conversation = useStore((s) => s.conversation);
  const session = room?.session ?? null;
  // Another session opens on its lanes.
  const taskId = session?.id;
  useEffect(() => setState({ roomTab: 'lanes' }), [taskId]);
  // Hooks stay above the early return: the room loads after the first render.
  const [laneWidths, setLaneWidths] = useState<Record<string, number>>({});
  const [railWidth, setRailWidth] = useState(() => readLocal('kovan.roomRailWidth', RAIL_WIDTH));

  if (!room || !session)
    return (
      <section className="page">
        <div className="room-loading muted">Opening the task…</div>
      </section>
    );

  const ws = workspaces.find((w) => w.id === session.workspaceId);
  const role = ws?.role;
  const othersAgents = ws?.othersAgents ?? 'owners';
  const canAnswerLane = (p: Participant) =>
    mayActOnLane({
      role,
      userId: user?.id,
      lane: { userId: p.userId, hostId: p.hostId ?? null },
      othersAgents,
      action: 'approval.answer',
    });
  const lanes = session.participants.filter((p) => p.mode === 'join');
  // People whose lanes have events but who left still show in history.
  const extra = Object.keys(room.lanes)
    .filter((id) => !lanes.some((p) => p.userId === id))
    .map((id): Participant => ({
      userId: id,
      name: 'Former participant',
      avatarUrl: null,
      mode: 'join',
      harness: null,
      model: null,
      state: 'idle',
      joinedAt: '',
      awaitingReason: null,
      snapshotAt: null,
      snapshotSha: null,
      snapshotRef: null,
      paused: null,
      kind: 'human',
      hostId: null,
      hostName: null,
    }));
  const state = sessionState(session);
  const joined = lanes.some((p) => p.userId === user?.id);
  const laneHere = conversation?.session?.id === session.id;

  return (
    <section className="room">
      <header className="room-head">
        <button
          className="icon-btn"
          title="Back to Tasks"
          onClick={() => {
            closeSession();
            showView('tasks');
          }}
        >
          <ArrowLeft size={15} />
        </button>
        <span className="room-title">{session.title}</span>
        <span className="room-sub">/ {ws?.name ?? 'workspace'}</span>
        <span className={`state-chip state-${state}`}>{STATE_LABEL[state]}</span>
        <span className="spacer" />
        {joined && !laneHere && session.status === 'active' && (
          <button
            className="btn btn-sm"
            title="Your lane works in this task's own checkout"
            onClick={() =>
              void openSessionCheckout(session).then(async (ok) => {
                if (ok) await openSession(session.id);
              })
            }
          >
            <GitBranch size={13} /> Open my checkout
          </button>
        )}
        <div className="segmented">
          <button className={tab === 'lanes' ? 'on' : ''} onClick={() => setTab('lanes')}>
            {session.status === 'ended' ? 'Transcript' : 'Lanes'}
          </button>
          <button
            className={tab === 'tasks' ? 'on' : ''}
            title="The tasks as a graph: what waits for what, and where each one stands"
            onClick={() => setTab('tasks')}
          >
            Tasks
          </button>
          <button
            className={tab === 'replay' ? 'on' : ''}
            title="What happened, in order, with where things stood at any moment"
            onClick={() => setTab('replay')}
          >
            Replay
          </button>

          {session.status === 'ended' && (
            <button className={tab === 'diff' ? 'on' : ''} onClick={() => setTab('diff')}>
              Final diff
            </button>
          )}
        </div>
      </header>
      <SessionFiles session={session}>
        <div className="room-body">
          {tab === 'tasks' ? (
            <TaskGraph session={session} />
          ) : tab === 'replay' ? (
            <ReplayView session={session} />
          ) : tab === 'diff' && session.status === 'ended' ? (
            <div className="room-diff">
              {room.diff ? (
                <DiffText diff={room.diff} />
              ) : (
                <div className="lane-empty">No final diff was saved for this task.</div>
              )}
            </div>
          ) : (
            <div className="lanes">
              {[...lanes, ...extra].map((p, i, all) => (
                <Fragment key={p.userId}>
                  <Lane
                    session={session}
                    participant={p}
                    events={room.lanes[p.userId] ?? []}
                    mine={p.userId === user?.id}
                    canAnswer={canAnswerLane(p)}
                    othersAgents={othersAgents}
                    width={laneWidths[p.userId]}
                  />
                  {i < all.length - 1 && (
                    <Splitter
                      resizes="before"
                      min={240}
                      max={1400}
                      onChange={(w) => setLaneWidths((x) => ({ ...x, [p.userId]: w }))}
                      onReset={() => setLaneWidths({})}
                    />
                  )}
                </Fragment>
              ))}
              {lanes.length + extra.length === 0 && (
                <div className="lanes-empty">
                  <div className="empty-title">No agents here yet</div>
                  <p className="empty-text">
                    Join with your agent to take a lane. Everyone in the task sees every lane live;
                    watchers are visible too.
                  </p>
                  {session.detail && <p className="empty-text task-detail">{session.detail}</p>}
                  {session.status === 'active' &&
                    !session.participants.some(
                      (p) => p.userId === user?.id && p.mode === 'join',
                    ) && <LaneJoinControl session={session} joining={room.joining} />}
                </div>
              )}
            </div>
          )}
          <Splitter
            resizes="after"
            min={220}
            max={640}
            onChange={setRailWidth}
            onDone={(w) => writeLocal('kovan.roomRailWidth', w)}
            onReset={() => {
              setRailWidth(RAIL_WIDTH);
              writeLocal('kovan.roomRailWidth', RAIL_WIDTH);
            }}
          />
          <Rail session={session} width={railWidth} />
        </div>
      </SessionFiles>
    </section>
  );
}
