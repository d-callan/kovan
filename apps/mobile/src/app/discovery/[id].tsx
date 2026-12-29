import type {
  Discovery,
  DiscoveryAgentRequest,
  DiscoveryDecision,
  DiscoveryExperimentProposal,
  DiscoveryExperimentRun,
  DiscoveryFileSync,
  DiscoveryMessage,
  DiscoveryNote,
  DiscoveryParticipant,
  DiscoveryQuestion,
} from '@kovan/shared';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import {
  FlatList,
  KeyboardAvoidingView,
  Platform,
  RefreshControl,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { Button, Chip, ConnectionBar, T } from '../../components/ui';
import { t, useLocale } from '../../lib/i18n';
import { useLive } from '../../lib/live';
import { useSession } from '../../lib/session';
import { colors, radius } from '../../lib/theme';

interface HomeResponse {
  discovery: Discovery;
  participants: DiscoveryParticipant[];
  messages: DiscoveryMessage[];
  note: DiscoveryNote;
  questions: DiscoveryQuestion[];
  decisions: DiscoveryDecision[];
  experimentProposals: DiscoveryExperimentProposal[];
  fileSync: DiscoveryFileSync | null;
  agentRequests: DiscoveryAgentRequest[];
  experimentRuns: DiscoveryExperimentRun[];
}

function statusText(status: Discovery['status']): string {
  if (status === 'active') return t('active');
  if (status === 'abandoned') return t('abandoned');
  return t('graduated');
}

function runStatusText(status: DiscoveryExperimentRun['status']): string {
  if (status === 'queued') return t('queued');
  if (status === 'claimed') return t('claimed');
  if (status === 'running') return t('running');
  if (status === 'succeeded') return t('succeeded');
  if (status === 'failed') return t('failed');
  return t('cancelled');
}

function syncText(fileSync: DiscoveryFileSync | null): string | null {
  if (!fileSync) return null;
  if (fileSync.status === 'error')
    return t('Brainwaves sync error: {error}', { error: fileSync.error ?? '' });
  if (fileSync.status === 'pending') return t('Brainwaves sync pending');
  return null;
}

/** One discovery's mobile home: conversation, shared notes, and the evidence accumulating around an idea. */
export default function DiscoveryScreen() {
  useLocale();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { api } = useSession();
  const { connection, listen } = useLive();
  const [discovery, setDiscovery] = useState<Discovery | null>(null);
  const [participants, setParticipants] = useState<DiscoveryParticipant[]>([]);
  const [note, setNote] = useState<DiscoveryNote | null>(null);
  const [questions, setQuestions] = useState<DiscoveryQuestion[]>([]);
  const [decisions, setDecisions] = useState<DiscoveryDecision[]>([]);
  const [proposals, setProposals] = useState<DiscoveryExperimentProposal[]>([]);
  const [runs, setRuns] = useState<DiscoveryExperimentRun[]>([]);
  const [fileSync, setFileSync] = useState<DiscoveryFileSync | null>(null);
  const [requests, setRequests] = useState<DiscoveryAgentRequest[]>([]);
  const [messages, setMessages] = useState<DiscoveryMessage[]>([]);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteDraft, setNoteDraft] = useState<string | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [noteBusy, setNoteBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [draft, setDraft] = useState('');
  const [posting, setPosting] = useState(false);

  const load = useCallback(async () => {
    try {
      const home = await api<HomeResponse>('GET', `/api/discoveries/${id}/home`);
      setDiscovery(home.discovery);
      setParticipants(home.participants);
      setMessages(home.messages);
      setNote(home.note);
      setQuestions(home.questions);
      setDecisions(home.decisions);
      setProposals(home.experimentProposals);
      setRuns(home.experimentRuns);
      setFileSync(home.fileSync);
      setRequests(home.agentRequests);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [api, id]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(
    () =>
      listen((message) => {
        if (message.type === 'discovery.changed' && message.discoveryId === id) {
          void load();
          return;
        }
        if (message.type !== 'discovery.message' || message.message.discoveryId !== id) return;
        setMessages((current) =>
          current.some((item) => item.id === message.message.id)
            ? current
            : [...current, message.message],
        );
      }),
    [listen, id, load],
  );

  const answer = async (requestId: string, approve: boolean) => {
    try {
      await api('POST', `/api/discovery-agent-requests/${requestId}/answer`, { approve });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const saveNote = async () => {
    if (!note || noteDraft === null || noteBusy) return;
    setNoteBusy(true);
    setNoteError(null);
    try {
      const res = await api<{ note: DiscoveryNote }>('PUT', `/api/discoveries/${id}/note`, {
        baseRevision: note.revision,
        body: noteDraft,
      });
      setNote(res.note);
      setNoteDraft(null);
    } catch (e) {
      setNoteError(e instanceof Error ? e.message : String(e));
    } finally {
      setNoteBusy(false);
    }
  };

  const post = async () => {
    const body = draft.trim();
    if (!body || posting) return;
    setPosting(true);
    try {
      await api('POST', `/api/discoveries/${id}/messages`, { body });
      setDraft('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPosting(false);
    }
  };

  const active = discovery?.status === 'active';
  const sync = syncText(fileSync);

  return (
    <>
      <Stack.Screen options={{ title: discovery?.title ?? t('Discovery') }} />
      <ConnectionBar state={connection} />
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <FlatList
          data={messages}
          keyExtractor={(item) => item.id}
          refreshControl={
            <RefreshControl
              tintColor={colors.fg3}
              refreshing={refreshing}
              onRefresh={() => {
                setRefreshing(true);
                void load().finally(() => setRefreshing(false));
              }}
            />
          }
          contentContainerStyle={styles.list}
          ListHeaderComponent={
            <View style={styles.header}>
              {discovery ? (
                <View style={styles.identity}>
                  <Chip color={discovery.status === 'active' ? colors.ok : colors.fg3}>
                    {statusText(discovery.status)}
                  </Chip>
                  <T muted style={styles.participants}>
                    {participants.length === 1
                      ? t('{n} named participant', { n: participants.length })
                      : t('{n} named participants', { n: participants.length })}
                  </T>
                </View>
              ) : null}
              {discovery?.summary ? (
                <T muted style={styles.summary}>
                  {discovery.summary}
                </T>
              ) : null}
              {discovery?.graduatedProjectId ? (
                <Button
                  small
                  kind="secondary"
                  title={t('Open graduated project')}
                  onPress={() =>
                    router.push({
                      pathname: '/project/[id]',
                      params: { id: discovery.graduatedProjectId! },
                    })
                  }
                />
              ) : null}
              {sync ? (
                <T style={fileSync?.status === 'error' ? styles.error : styles.pending}>{sync}</T>
              ) : null}
              {requests.map((request) => (
                <View key={request.id} style={styles.card}>
                  <T style={styles.cardTitle}>
                    {request.mine
                      ? t('{name} asks to borrow {agent}', {
                          name: request.requesterName,
                          agent: request.agentName,
                        })
                      : request.status === 'pending'
                        ? t('Waiting for the owner of {agent} to approve your request', {
                            agent: request.agentName,
                          })
                        : t('{agent}: {status}', {
                            agent: request.agentName,
                            status: request.status,
                          })}
                  </T>
                  {request.mine && request.status === 'pending' ? (
                    <View style={styles.actions}>
                      <Button
                        small
                        title={t('Approve')}
                        onPress={() => void answer(request.id, true)}
                      />
                      <Button
                        small
                        kind="secondary"
                        title={t('Decline')}
                        onPress={() => void answer(request.id, false)}
                      />
                    </View>
                  ) : null}
                </View>
              ))}
              {note ? (
                <View style={styles.card}>
                  <View style={styles.cardHead}>
                    <T style={styles.cardTitle}>
                      {t('Note')}
                      {note.revision > 0 ? ` · ${t('Revision {n}', { n: note.revision })}` : ''}
                    </T>
                    {active ? (
                      <Button
                        small
                        kind="secondary"
                        title={
                          noteDraft !== null
                            ? t('Cancel')
                            : noteOpen
                              ? t('Hide')
                              : note.body
                                ? t('Read')
                                : t('Write the note')
                        }
                        onPress={() => {
                          if (noteDraft !== null) setNoteDraft(null);
                          else if (note.body) setNoteOpen(!noteOpen);
                          else setNoteDraft(note.body);
                        }}
                      />
                    ) : note.body ? (
                      <Button
                        small
                        kind="secondary"
                        title={noteOpen ? t('Hide') : t('Read')}
                        onPress={() => setNoteOpen(!noteOpen)}
                      />
                    ) : null}
                  </View>
                  {noteDraft !== null ? (
                    <View>
                      <TextInput
                        style={styles.noteInput}
                        value={noteDraft}
                        onChangeText={setNoteDraft}
                        multiline
                        maxLength={200000}
                        autoFocus
                      />
                      {noteError ? <T style={styles.error}>{noteError}</T> : null}
                      <View style={styles.actions}>
                        <Button
                          small
                          busy={noteBusy}
                          title={t('Save revision')}
                          onPress={() => void saveNote()}
                        />
                        <T muted style={styles.smallMuted}>
                          {t('Based on revision {n}', { n: note.revision })}
                        </T>
                      </View>
                    </View>
                  ) : noteOpen && note.body ? (
                    <View>
                      <T selectable style={styles.noteBody}>
                        {note.body}
                      </T>
                      {active ? (
                        <Button
                          small
                          kind="secondary"
                          title={t('Edit note')}
                          onPress={() => setNoteDraft(note.body)}
                        />
                      ) : null}
                    </View>
                  ) : null}
                </View>
              ) : null}
              {questions.length ? (
                <View style={styles.card}>
                  <T style={styles.cardTitle}>{t('Research questions')}</T>
                  {questions.map((question) => (
                    <View key={question.id} style={styles.artifact}>
                      <T style={styles.artifactTitle}>
                        {question.title}{' '}
                        <T muted style={styles.artifactStatus}>
                          ({question.status})
                        </T>
                      </T>
                      {question.answer ? (
                        <T muted style={styles.artifactText}>
                          {question.answer}
                        </T>
                      ) : null}
                    </View>
                  ))}
                </View>
              ) : null}
              {decisions.length ? (
                <View style={styles.card}>
                  <T style={styles.cardTitle}>{t('Decisions')}</T>
                  {decisions.map((decision) => (
                    <View key={decision.id} style={styles.artifact}>
                      <T style={styles.artifactTitle}>
                        {decision.title}{' '}
                        <T muted style={styles.artifactStatus}>
                          ({decision.status})
                        </T>
                      </T>
                      {decision.outcome ? (
                        <T muted style={styles.artifactText}>
                          {decision.outcome}
                        </T>
                      ) : null}
                    </View>
                  ))}
                </View>
              ) : null}
              {proposals.length ? (
                <View style={styles.card}>
                  <T style={styles.cardTitle}>{t('Experiment proposals')}</T>
                  {proposals.map((proposal) => (
                    <View key={proposal.id} style={styles.artifact}>
                      <T style={styles.artifactTitle}>
                        {proposal.title}{' '}
                        <T muted style={styles.artifactStatus}>
                          ({proposal.status})
                        </T>
                      </T>
                      {proposal.hypothesis ? (
                        <T muted style={styles.artifactText}>
                          {proposal.hypothesis}
                        </T>
                      ) : null}
                    </View>
                  ))}
                </View>
              ) : null}
              {runs.length ? (
                <View style={styles.card}>
                  <T style={styles.cardTitle}>{t('Experiment runs')}</T>
                  {runs.slice(0, 5).map((run) => (
                    <T key={run.id} muted style={styles.artifactText}>
                      {run.command} · {runStatusText(run.status)}
                      {run.exitCode !== null
                        ? ` · ${t('exit {code}', { code: run.exitCode })}`
                        : ''}
                    </T>
                  ))}
                </View>
              ) : null}
              {error ? <T style={styles.error}>{error}</T> : null}
              {messages.length === 0 && !error ? (
                <T muted style={styles.empty}>
                  {t('Nothing said yet. What is this idea trying to find out?')}
                </T>
              ) : null}
            </View>
          }
          renderItem={({ item }) => (
            <View style={styles.message}>
              <T muted style={styles.meta}>
                {item.name} · {new Date(item.createdAt).toLocaleString()}
              </T>
              <T selectable style={styles.body}>
                {item.body}
              </T>
            </View>
          )}
        />
        {active ? (
          <View style={styles.composer}>
            <TextInput
              style={styles.input}
              placeholder={t('Discuss the idea, evidence, or next experiment…')}
              placeholderTextColor={colors.fg3}
              value={draft}
              onChangeText={setDraft}
              multiline
              maxLength={10000}
            />
            <Button
              busy={posting}
              title={t('Post')}
              onPress={() => void post()}
              disabled={posting || !draft.trim()}
            />
          </View>
        ) : null}
      </KeyboardAvoidingView>
    </>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  list: { padding: 16, gap: 10 },
  header: { gap: 10 },
  identity: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  participants: { fontSize: 13 },
  summary: { lineHeight: 20 },
  pending: { color: colors.warn, fontSize: 13 },
  card: {
    backgroundColor: colors.bg3,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.line,
    padding: 12,
    gap: 8,
  },
  cardHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  cardTitle: { fontSize: 14, fontWeight: '600' },
  noteBody: { fontSize: 14, lineHeight: 20, marginBottom: 8 },
  noteInput: {
    color: colors.fg,
    minHeight: 150,
    maxHeight: 320,
    textAlignVertical: 'top',
    fontSize: 13,
  },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 4 },
  smallMuted: { fontSize: 12 },
  artifact: { gap: 2 },
  artifactTitle: { fontSize: 13.5, fontWeight: '600' },
  artifactStatus: { fontSize: 12, fontWeight: '400' },
  artifactText: { fontSize: 12.5, lineHeight: 17 },
  empty: { marginTop: 8 },
  error: { color: colors.danger },
  message: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
    paddingBottom: 10,
  },
  meta: { fontSize: 12, marginBottom: 3 },
  body: { fontSize: 15 },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    padding: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.line,
  },
  input: {
    flex: 1,
    color: colors.fg,
    maxHeight: 110,
    paddingVertical: 6,
  },
});
