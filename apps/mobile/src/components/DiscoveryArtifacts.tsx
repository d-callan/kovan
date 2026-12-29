import type {
  DiscoveryDecision,
  DiscoveryExperimentProposal,
  DiscoveryQuestion,
} from '@kovan/shared';
import { useState, type ReactNode } from 'react';
import { StyleSheet, TextInput, View } from 'react-native';
import { t } from '../lib/i18n';
import { useSession } from '../lib/session';
import { colors, radius } from '../lib/theme';
import { Button, T } from './ui';

type CreateKind = 'question' | 'decision' | 'proposal';

type ResolutionTarget = {
  kind: 'question' | 'decision' | 'proposal';
  id: string;
  title: string;
  action: 'answer' | 'decide' | 'reject' | 'supersede' | 'accept' | 'complete' | 'abandon';
};

function artifactStatus(status: string): string {
  switch (status) {
    case 'open':
      return t('open');
    case 'answered':
      return t('answered');
    case 'abandoned':
      return t('abandoned');
    case 'proposed':
      return t('proposed');
    case 'decided':
      return t('decided');
    case 'rejected':
      return t('rejected');
    case 'superseded':
      return t('superseded');
    case 'accepted':
      return t('accepted');
    case 'completed':
      return t('completed');
    default:
      return status;
  }
}

function actionLabel(action: ResolutionTarget['action']): string {
  switch (action) {
    case 'answer':
      return t('Answer');
    case 'decide':
      return t('Decide');
    case 'reject':
      return t('Reject');
    case 'supersede':
      return t('Supersede');
    case 'accept':
      return t('Accept');
    case 'complete':
      return t('Complete');
    case 'abandon':
      return t('Abandon');
  }
}

function Card({
  title,
  addLabel,
  onAdd,
  children,
}: {
  title: string;
  addLabel?: string;
  onAdd?: () => void;
  children: ReactNode;
}) {
  return (
    <View style={styles.card}>
      <View style={styles.cardHead}>
        <T style={styles.cardTitle}>{title}</T>
        {onAdd && addLabel ? (
          <Button small kind="secondary" title={addLabel} onPress={onAdd} />
        ) : null}
      </View>
      {children}
    </View>
  );
}

function Creator({
  discoveryId,
  kind,
  onCancel,
  onCreated,
}: {
  discoveryId: string;
  kind: CreateKind;
  onCancel(): void;
  onCreated(): void;
}) {
  const { api } = useSession();
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [hypothesis, setHypothesis] = useState('');
  const [method, setMethod] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    const trimmed = title.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      const path =
        kind === 'question'
          ? 'questions'
          : kind === 'decision'
            ? 'decisions'
            : 'experiment-proposals';
      const payload =
        kind === 'proposal'
          ? {
              title: trimmed,
              hypothesis: hypothesis.trim(),
              method: method.trim(),
            }
          : { title: trimmed, body: body.trim() };
      await api('POST', `/api/discoveries/${discoveryId}/${path}`, payload);
      onCreated();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.creator}>
      <TextInput
        style={styles.titleInput}
        placeholder={
          kind === 'question'
            ? t('What do we need to know?')
            : kind === 'decision'
              ? t('What are we deciding?')
              : t('What experiment should we run?')
        }
        placeholderTextColor={colors.fg3}
        value={title}
        onChangeText={setTitle}
        maxLength={160}
        autoFocus
      />
      {kind === 'proposal' ? (
        <>
          <TextInput
            style={styles.bodyInput}
            placeholder={t('What result would support or refute the hypothesis?')}
            placeholderTextColor={colors.fg3}
            value={hypothesis}
            onChangeText={setHypothesis}
            maxLength={8000}
            multiline
          />
          <TextInput
            style={styles.bodyInput}
            placeholder={t('How should the experiment be run?')}
            placeholderTextColor={colors.fg3}
            value={method}
            onChangeText={setMethod}
            maxLength={8000}
            multiline
          />
        </>
      ) : (
        <TextInput
          style={styles.bodyInput}
          placeholder={t('Context, evidence, or tradeoffs')}
          placeholderTextColor={colors.fg3}
          value={body}
          onChangeText={setBody}
          maxLength={8000}
          multiline
        />
      )}
      {error ? <T style={styles.error}>{error}</T> : null}
      <View style={styles.actions}>
        <Button
          small
          busy={busy}
          disabled={!title.trim()}
          title={t('Create')}
          onPress={() => void create()}
        />
        <Button small kind="secondary" title={t('Cancel')} onPress={onCancel} />
      </View>
    </View>
  );
}

/** Structured research artifacts for a discovery: small durable commitments, not chat debris. */
export function DiscoveryArtifacts({
  discoveryId,
  active,
  questions,
  decisions,
  proposals,
  onChanged,
}: {
  discoveryId: string;
  active: boolean;
  questions: DiscoveryQuestion[];
  decisions: DiscoveryDecision[];
  proposals: DiscoveryExperimentProposal[];
  onChanged(): void;
}) {
  const { api } = useSession();
  const [creating, setCreating] = useState<CreateKind | null>(null);
  const [target, setTarget] = useState<ResolutionTarget | null>(null);
  const [resolution, setResolution] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const startResolution = (next: ResolutionTarget) => {
    setTarget(next);
    setResolution('');
    setError(null);
  };

  const submitResolution = async () => {
    const text = resolution.trim();
    if (!target || !text || pending) return;
    setPending(`${target.kind}:${target.id}:${target.action}`);
    setError(null);
    try {
      const path =
        target.kind === 'question'
          ? `/api/discovery-questions/${target.id}/answer`
          : target.kind === 'decision'
            ? `/api/discovery-decisions/${target.id}/${target.action}`
            : `/api/discovery-experiment-proposals/${target.id}/${target.action}`;
      await api('POST', path, target.kind === 'question' ? { answer: text } : { resolution: text });
      setTarget(null);
      setResolution('');
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(null);
    }
  };

  const questionTransition = async (id: string, action: 'abandon' | 'reopen') => {
    if (pending) return;
    setPending(`question:${id}:${action}`);
    setError(null);
    try {
      await api('POST', `/api/discovery-questions/${id}/${action}`, {});
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(null);
    }
  };

  const editorFor = (kind: ResolutionTarget['kind'], id: string) => {
    if (!target || target.kind !== kind || target.id !== id) return null;
    const busy = pending === `${target.kind}:${target.id}:${target.action}`;
    return (
      <View style={styles.resolutionEditor}>
        <T muted style={styles.actionPrompt}>
          {actionLabel(target.action)} · {target.title}
        </T>
        <TextInput
          style={styles.bodyInput}
          placeholder={t('Write the outcome or rationale')}
          placeholderTextColor={colors.fg3}
          value={resolution}
          onChangeText={setResolution}
          maxLength={8000}
          multiline
          autoFocus
        />
        <View style={styles.actions}>
          <Button
            small
            busy={busy}
            disabled={!resolution.trim()}
            title={actionLabel(target.action)}
            onPress={() => void submitResolution()}
          />
          <Button small kind="secondary" title={t('Cancel')} onPress={() => setTarget(null)} />
        </View>
      </View>
    );
  };

  const resolutionButton = (next: ResolutionTarget) => (
    <Button
      key={`${next.kind}:${next.id}:${next.action}`}
      small
      kind="secondary"
      title={actionLabel(next.action)}
      onPress={() => startResolution(next)}
    />
  );

  return (
    <>
      <Card
        title={t('Research questions')}
        addLabel={active ? t('Add question') : undefined}
        onAdd={active ? () => setCreating(creating === 'question' ? null : 'question') : undefined}
      >
        {creating === 'question' ? (
          <Creator
            discoveryId={discoveryId}
            kind="question"
            onCancel={() => setCreating(null)}
            onCreated={() => {
              setCreating(null);
              onChanged();
            }}
          />
        ) : null}
        {questions.length === 0 ? (
          <T muted style={styles.empty}>
            {t('None yet.')}
          </T>
        ) : null}
        {questions.map((question) => (
          <View key={question.id} style={styles.artifact}>
            <T style={styles.artifactTitle}>
              {question.title}{' '}
              <T muted style={styles.status}>
                ({artifactStatus(question.status)})
              </T>
            </T>
            {question.body ? (
              <T muted style={styles.artifactText}>
                {question.body}
              </T>
            ) : null}
            {question.answer ? (
              <T selectable style={styles.artifactText}>
                {question.answer}
              </T>
            ) : null}
            {active ? (
              <View style={styles.actionRow}>
                {question.status !== 'abandoned'
                  ? resolutionButton({
                      kind: 'question',
                      id: question.id,
                      title: question.title,
                      action: 'answer',
                    })
                  : null}
                {question.status !== 'abandoned' ? (
                  <Button
                    small
                    kind="secondary"
                    busy={pending === `question:${question.id}:abandon`}
                    title={t('Abandon')}
                    onPress={() => void questionTransition(question.id, 'abandon')}
                  />
                ) : (
                  <Button
                    small
                    kind="secondary"
                    busy={pending === `question:${question.id}:reopen`}
                    title={t('Reopen')}
                    onPress={() => void questionTransition(question.id, 'reopen')}
                  />
                )}
              </View>
            ) : null}
            {editorFor('question', question.id)}
          </View>
        ))}
      </Card>

      <Card
        title={t('Decisions')}
        addLabel={active ? t('Add decision') : undefined}
        onAdd={active ? () => setCreating(creating === 'decision' ? null : 'decision') : undefined}
      >
        {creating === 'decision' ? (
          <Creator
            discoveryId={discoveryId}
            kind="decision"
            onCancel={() => setCreating(null)}
            onCreated={() => {
              setCreating(null);
              onChanged();
            }}
          />
        ) : null}
        {decisions.length === 0 ? (
          <T muted style={styles.empty}>
            {t('None yet.')}
          </T>
        ) : null}
        {decisions.map((decision) => (
          <View key={decision.id} style={styles.artifact}>
            <T style={styles.artifactTitle}>
              {decision.title}{' '}
              <T muted style={styles.status}>
                ({artifactStatus(decision.status)})
              </T>
            </T>
            {decision.body ? (
              <T muted style={styles.artifactText}>
                {decision.body}
              </T>
            ) : null}
            {decision.outcome ? (
              <T selectable style={styles.artifactText}>
                {t('Outcome')}: {decision.outcome}
              </T>
            ) : null}
            {decision.supersededReason ? (
              <T muted style={styles.artifactText}>
                {t('Superseded because')}: {decision.supersededReason}
              </T>
            ) : null}
            {active ? (
              <View style={styles.actionRow}>
                {decision.status === 'proposed'
                  ? resolutionButton({
                      kind: 'decision',
                      id: decision.id,
                      title: decision.title,
                      action: 'decide',
                    })
                  : null}
                {decision.status === 'proposed'
                  ? resolutionButton({
                      kind: 'decision',
                      id: decision.id,
                      title: decision.title,
                      action: 'reject',
                    })
                  : null}
                {decision.status === 'decided'
                  ? resolutionButton({
                      kind: 'decision',
                      id: decision.id,
                      title: decision.title,
                      action: 'supersede',
                    })
                  : null}
              </View>
            ) : null}
            {editorFor('decision', decision.id)}
          </View>
        ))}
      </Card>

      <Card
        title={t('Experiment proposals')}
        addLabel={active ? t('Propose experiment') : undefined}
        onAdd={active ? () => setCreating(creating === 'proposal' ? null : 'proposal') : undefined}
      >
        {creating === 'proposal' ? (
          <Creator
            discoveryId={discoveryId}
            kind="proposal"
            onCancel={() => setCreating(null)}
            onCreated={() => {
              setCreating(null);
              onChanged();
            }}
          />
        ) : null}
        {proposals.length === 0 ? (
          <T muted style={styles.empty}>
            {t('None yet.')}
          </T>
        ) : null}
        {proposals.map((proposal) => (
          <View key={proposal.id} style={styles.artifact}>
            <T style={styles.artifactTitle}>
              {proposal.title}{' '}
              <T muted style={styles.status}>
                ({artifactStatus(proposal.status)})
              </T>
            </T>
            {proposal.hypothesis ? (
              <T muted style={styles.artifactText}>
                {t('Hypothesis')}: {proposal.hypothesis}
              </T>
            ) : null}
            {proposal.method ? (
              <T muted style={styles.artifactText}>
                {t('Method')}: {proposal.method}
              </T>
            ) : null}
            {proposal.review ? (
              <T selectable style={styles.artifactText}>
                {t('Review')}: {proposal.review}
              </T>
            ) : null}
            {proposal.outcome ? (
              <T selectable style={styles.artifactText}>
                {t('Outcome')}: {proposal.outcome}
              </T>
            ) : null}
            {active ? (
              <View style={styles.actionRow}>
                {proposal.status === 'proposed'
                  ? resolutionButton({
                      kind: 'proposal',
                      id: proposal.id,
                      title: proposal.title,
                      action: 'accept',
                    })
                  : null}
                {proposal.status === 'proposed'
                  ? resolutionButton({
                      kind: 'proposal',
                      id: proposal.id,
                      title: proposal.title,
                      action: 'reject',
                    })
                  : null}
                {proposal.status === 'accepted'
                  ? resolutionButton({
                      kind: 'proposal',
                      id: proposal.id,
                      title: proposal.title,
                      action: 'complete',
                    })
                  : null}
                {proposal.status === 'proposed' || proposal.status === 'accepted'
                  ? resolutionButton({
                      kind: 'proposal',
                      id: proposal.id,
                      title: proposal.title,
                      action: 'abandon',
                    })
                  : null}
              </View>
            ) : null}
            {editorFor('proposal', proposal.id)}
          </View>
        ))}
      </Card>
      {error ? <T style={styles.error}>{error}</T> : null}
    </>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.bg3,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.line,
    padding: 12,
    gap: 9,
  },
  cardHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  cardTitle: { fontSize: 14, fontWeight: '600' },
  creator: { gap: 8, paddingBottom: 4 },
  titleInput: {
    color: colors.fg,
    fontSize: 15,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  bodyInput: {
    color: colors.fg,
    minHeight: 54,
    maxHeight: 140,
    textAlignVertical: 'top',
    fontSize: 13.5,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.line,
    borderRadius: radius.md,
    padding: 8,
  },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  actionRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  artifact: { gap: 4, paddingTop: 2 },
  artifactTitle: { fontSize: 13.5, fontWeight: '600' },
  artifactText: { fontSize: 12.5, lineHeight: 17 },
  status: { fontSize: 12, fontWeight: '400' },
  empty: { fontSize: 12.5 },
  resolutionEditor: { gap: 7, paddingTop: 3 },
  actionPrompt: { fontSize: 12 },
  error: { color: colors.danger },
});
