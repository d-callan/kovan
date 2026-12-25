import { graphColumns, type Plan, type PlanStep, type Session } from '@kovan/shared';
import { ScrollView, StyleSheet, View } from 'react-native';
import { useActions } from '../lib/actions';
import { usd } from '../lib/board';
import { t, useLocale } from '../lib/i18n';
import { colors, fonts, radius } from '../lib/theme';
import { Act, T } from './ui';

function runLabel(state: NonNullable<PlanStep['runState']>): string {
  switch (state) {
    case 'waiting':
      return t('waiting');
    case 'waiting_for_approval':
      return t('needs a yes');
    case 'running':
      return t('running');
    case 'done':
      return t('done');
    case 'failed':
      return t('failed');
    case 'blocked':
      return t('blocked');
    case 'cancelled':
      return t('stopped');
  }
}

/** A plan step without a run, in words. */
const statusLabel = (status: PlanStep['status']) =>
  status === 'todo' ? t('to do') : status === 'doing' ? t('in progress') : t('done');

const stateWord = (x: PlanStep) => (x.runState ? runLabel(x.runState) : statusLabel(x.status));

function runColor(state: PlanStep['runState'] | PlanStep['status']): string {
  switch (state) {
    case 'running':
    case 'done':
    case 'doing':
      return colors.okSoft;
    case 'failed':
      return colors.danger;
    case 'blocked':
    case 'waiting_for_approval':
      return colors.warn;
    default:
      return colors.fg3;
  }
}

/**
 * The session's tasks as the desktop's graph reads, top to bottom on a phone: one stage per
 * column of the graph, each task after what it depends on, with its state, owner, spend and why.
 */
export function TaskList({
  plan,
  session,
  canApprove,
}: {
  plan: Plan | null;
  session: Session;
  canApprove: boolean;
}) {
  useLocale();
  const act = useActions();
  const live = session.status === 'active';
  const steps = plan?.steps ?? [];
  const nameOf = (id: string | null) =>
    session.participants.find((p) => p.userId === id)?.name ??
    (id ? t('someone') : t('nobody yet'));
  const titleOf = (id: string) => steps.find((x) => x.id === id)?.title ?? t('another task');
  const columns = graphColumns(steps.map((x) => ({ ...x, key: x.id })));
  const counts: Record<string, number> = {};
  for (const x of steps) {
    const k = stateWord(x);
    counts[k] = (counts[k] ?? 0) + 1;
  }

  if (!plan)
    return (
      <T muted style={s.empty}>
        {t('Loading the plan…')}
      </T>
    );
  if (steps.length === 0)
    return (
      <T muted style={s.empty}>
        {t(
          'No tasks yet. People add plan steps on the desktop; delegated task states appear here.',
        )}
      </T>
    );
  return (
    <ScrollView style={s.scroll} contentContainerStyle={s.content}>
      <T muted mono style={s.counts}>
        {Object.entries(counts)
          .map(([k, n]) => `${n} ${k}`)
          .join(' · ')}
      </T>
      {columns.map((column, i) => (
        <View key={i} style={s.stage}>
          {columns.length > 1 && (
            <T style={s.stageLabel}>{i === 0 ? t('FIRST') : t('THEN · STAGE {n}', { n: i + 1 })}</T>
          )}
          {column.map((x) => {
            const state = x.runState ?? x.status;
            const color = runColor(state);
            return (
              <View
                key={x.id}
                style={[
                  s.task,
                  x.runState && x.runState !== 'done' && x.runState !== 'waiting'
                    ? { borderColor: color }
                    : null,
                  x.runState === 'cancelled' && { opacity: 0.6 },
                ]}
                accessible
                accessibilityLabel={`${x.title}, ${stateWord(x)}`}
              >
                <View style={s.taskHead}>
                  <View style={[s.chip, { borderColor: color }]}>
                    <T style={[s.chipText, { color }]}>{stateWord(x)}</T>
                  </View>
                  <View style={{ flex: 1 }} />
                  {x.spent > 0 && (
                    <T muted mono style={s.tiny}>
                      {usd(x.spent)}
                    </T>
                  )}
                </View>
                <T style={s.title}>{x.title}</T>
                <T muted style={s.small}>
                  {nameOf(x.ownerId)}
                </T>
                {x.dependsOn.length > 0 && (
                  <T muted style={s.small}>
                    {t('After {tasks}', { tasks: x.dependsOn.map(titleOf).join(', ') })}
                  </T>
                )}
                {x.acceptance && (
                  <T muted style={s.small}>
                    {t('Done means: {acceptance}', { acceptance: x.acceptance })}
                  </T>
                )}
                {x.runDetail && (
                  <T style={[s.small, { color: colors.fg2 }]} numberOfLines={4}>
                    {x.runDetail}
                  </T>
                )}
                {x.approval === 'pending' && (
                  <>
                    <T style={[s.small, { color: colors.warn }]}>
                      {x.approvalReason
                        ? t('Needs a yes: {reason}', { reason: x.approvalReason })
                        : t('Needs a yes')}
                    </T>
                    {canApprove && live && (
                      <View style={s.actions}>
                        <Act
                          small
                          title={t('Approve')}
                          onPress={() => act.answerTask(x.id, true)}
                        />
                        <Act
                          small
                          kind="secondary"
                          title={t('Reject')}
                          onPress={() => act.answerTask(x.id, false)}
                        />
                      </View>
                    )}
                  </>
                )}
                {x.approval && x.approval !== 'pending' && (
                  <T muted style={s.small}>
                    {x.approval === 'approved'
                      ? t('approved by {name}', { name: nameOf(x.approvedBy) })
                      : t('rejected by {name}', { name: nameOf(x.approvedBy) })}
                  </T>
                )}
              </View>
            );
          })}
        </View>
      ))}
    </ScrollView>
  );
}

const s = StyleSheet.create({
  scroll: { flex: 1 },
  content: { padding: 16, gap: 16 },
  empty: { padding: 24, textAlign: 'center', lineHeight: 21 },
  counts: { fontSize: 11.5 },
  stage: { gap: 8 },
  stageLabel: { color: colors.fg4, fontFamily: fonts.mono, fontSize: 10.5, letterSpacing: 0.8 },
  task: {
    gap: 5,
    padding: 12,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.line2,
    backgroundColor: colors.bg3,
  },
  taskHead: { flexDirection: 'row', alignItems: 'center' },
  chip: { paddingHorizontal: 7, paddingVertical: 1, borderRadius: 999, borderWidth: 1 },
  chipText: { fontFamily: fonts.mono, fontSize: 10.5 },
  title: { fontFamily: fonts.uiMedium, fontSize: 14.5, lineHeight: 20 },
  small: { fontSize: 12.5, lineHeight: 17 },
  tiny: { fontSize: 11 },
  actions: { flexDirection: 'row', gap: 8, marginTop: 4 },
});
