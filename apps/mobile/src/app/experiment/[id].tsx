import type {
  Experiment,
  ExperimentAgentRequest,
  ExperimentExecutionStatus,
  ExperimentMessage,
  ExperimentParticipant,
  ExperimentRepositoryView,
} from '@kovan/shared';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import {
  FlatList,
  Linking,
  KeyboardAvoidingView,
  Platform,
  RefreshControl,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { Button, Chip, ConnectionBar, T } from '../../components/ui';
import { t, useLocale } from '../../lib/i18n';
import { useLive, useReloadOnReconnect } from '../../lib/live';
import { useSession } from '../../lib/session';
import { colors, radius } from '../../lib/theme';

interface HomeResponse {
  experiment: Experiment;
  participants: ExperimentParticipant[];
  messages: ExperimentMessage[];
  agentRequests: ExperimentAgentRequest[];
  execution: ExperimentExecutionStatus;
  repository: ExperimentRepositoryView | null;
}

/** One free-form experiment: durable conversation plus the directory people and agents shape however they need. */
export default function ExperimentScreen() {
  useLocale();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { api, user } = useSession();
  const { connection, listen } = useLive();
  const [experiment, setExperiment] = useState<Experiment | null>(null);
  const [participants, setParticipants] = useState<ExperimentParticipant[]>([]);
  const [messages, setMessages] = useState<ExperimentMessage[]>([]);
  const [requests, setRequests] = useState<ExperimentAgentRequest[]>([]);
  const [execution, setExecution] = useState<ExperimentExecutionStatus | null>(null);
  const [repository, setRepository] = useState<ExperimentRepositoryView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [draft, setDraft] = useState('');
  const [posting, setPosting] = useState(false);
  const [lifecycleBusy, setLifecycleBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const home = await api<HomeResponse>('GET', `/api/experiments/${id}/home`);
      setExperiment(home.experiment);
      setParticipants(home.participants);
      setMessages(home.messages);
      setRequests(home.agentRequests);
      setExecution(home.execution);
      setRepository(home.repository);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [api, id]);

  useEffect(() => {
    void load();
  }, [load]);

  useReloadOnReconnect(connection, load);

  useEffect(
    () =>
      listen((message) => {
        if (message.type === 'experiment.changed' && message.experimentId === id) void load();
        if (
          message.type === 'experiment.message' &&
          message.message.experimentId === id &&
          message.message.userId !== user?.id
        )
          setMessages((current) =>
            current.some((existing) => existing.id === message.message.id)
              ? current
              : [...current, message.message],
          );
      }),
    [user?.id, id, listen, load],
  );

  const post = async () => {
    const body = draft.trim();
    if (!body || posting) return;
    setPosting(true);
    try {
      const res = await api<{ message: ExperimentMessage }>(
        'POST',
        `/api/experiments/${id}/messages`,
        { body },
      );
      setMessages((current) => [...current, res.message]);
      setDraft('');
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPosting(false);
    }
  };

  const answer = async (requestId: string, approve: boolean) => {
    try {
      await api('POST', `/api/experiment-agent-requests/${requestId}/answer`, { approve });
      setError(null);
      void load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const cancelExecution = async (agentUserId: string) => {
    try {
      await api('POST', `/api/experiments/${id}/executions/${agentUserId}/cancel`, {});
      setError(null);
      void load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const setArchived = async (archived: boolean) => {
    if (lifecycleBusy) return;
    setLifecycleBusy(true);
    try {
      await api('POST', `/api/experiments/${id}/${archived ? 'archive' : 'reopen'}`, {});
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLifecycleBusy(false);
    }
  };

  const active = experiment?.status === 'active';
  const participantNames = participants
    .filter((person) => person.role === 'owner' || person.role === 'participant')
    .map((person) => person.name)
    .join(', ');

  return (
    <>
      <Stack.Screen options={{ title: experiment?.title ?? t('Experiment') }} />
      <ConnectionBar state={connection} />
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <FlatList
          data={messages}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.list}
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
          ListHeaderComponent={
            <View style={styles.header}>
              {experiment ? (
                <View style={styles.card}>
                  <View style={styles.cardHead}>
                    <Chip color={active ? colors.ok : colors.fg3}>
                      {active ? t('active') : t('archived')}
                    </Chip>
                    {experiment.canManage ? (
                      <Button
                        small
                        kind="secondary"
                        busy={lifecycleBusy}
                        title={active ? t('Archive') : t('Reopen')}
                        onPress={() => void setArchived(active)}
                      />
                    ) : null}
                  </View>
                  {experiment.summary ? (
                    <T muted style={styles.summary}>
                      {experiment.summary}
                    </T>
                  ) : null}
                  <T muted mono style={styles.directory}>
                    {experiment.directory}
                  </T>
                  <T muted mono style={styles.directory}>
                    {t('Branch')}: experiment/{experiment.directory}
                  </T>
                  {repository ? (
                    <View style={styles.actions}>
                      {repository.branchUrl ? (
                        <Button
                          small
                          kind="secondary"
                          title={t('Inspect branch')}
                          onPress={() => void Linking.openURL(repository.branchUrl!)}
                        />
                      ) : null}
                      {repository.compareUrl ? (
                        <Button
                          small
                          kind="secondary"
                          title={t('Compare or merge')}
                          onPress={() => void Linking.openURL(repository.compareUrl!)}
                        />
                      ) : null}
                    </View>
                  ) : null}
                  {participantNames ? (
                    <T muted style={styles.participants}>
                      {participantNames}
                    </T>
                  ) : null}
                  <T muted style={styles.explain}>
                    {t(
                      'This directory is free-form. Agents can write notes, scripts, data, and results there and run them. Kovan publishes the experiment branch when an agent finishes; failed publication is reported in the conversation.',
                    )}
                  </T>
                </View>
              ) : null}
              {execution && execution.agents.length > 0 ? (
                <View style={styles.card}>
                  <T style={styles.cardTitle}>{t('Agent execution')}</T>
                  {execution.agents.map((agent) => (
                    <View key={agent.agentUserId} style={styles.executionRow}>
                      <T style={styles.executionTitle}>
                        {agent.agentName} · {t(agent.state)}
                        {agent.queuedMentions > 0
                          ? ` · ${t('{count} queued', { count: agent.queuedMentions })}`
                          : ''}
                      </T>
                      <T muted style={styles.smallMuted}>
                        {[
                          agent.machineName,
                          agent.lastRunStatus ? t(agent.lastRunStatus) : null,
                          agent.publication.state === 'published'
                            ? t('branch published')
                            : agent.publication.state === 'failed'
                              ? t('publication failed')
                              : null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </T>
                      {agent.lastError ? (
                        <T muted style={styles.smallMuted}>
                          {agent.lastError}
                        </T>
                      ) : null}
                      {agent.publication.state === 'failed' && agent.publication.error ? (
                        <T muted style={styles.smallMuted}>
                          {agent.publication.error}
                        </T>
                      ) : null}
                      {experiment?.canManage && agent.state !== 'idle' ? (
                        <View style={styles.actions}>
                          <Button
                            small
                            kind="secondary"
                            title={t('Stop agent')}
                            onPress={() => void cancelExecution(agent.agentUserId)}
                          />
                        </View>
                      ) : null}
                    </View>
                  ))}
                </View>
              ) : null}
              {requests.map((request) => (
                <View key={request.id} style={styles.card}>
                  <T style={styles.cardTitle}>
                    {request.mine
                      ? t('{name} asked to borrow {agent}', {
                          name: request.requesterName,
                          agent: request.agentName,
                        })
                      : t('Waiting for {agent}’s owner', { agent: request.agentName })}
                  </T>
                  <T muted style={styles.smallMuted}>
                    {request.status === 'pending'
                      ? t('pending')
                      : request.status === 'approved'
                        ? t('approved')
                        : t('declined')}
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
              {error ? <T style={styles.error}>{error}</T> : null}
              {messages.length === 0 && !error ? (
                <T muted style={styles.empty}>
                  {t('Nothing said yet. What are you trying to learn or build here?')}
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
              placeholder={t('Discuss the idea, or ask an agent for feedback, files, or a run…')}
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
  summary: { lineHeight: 20 },
  directory: { fontSize: 12 },
  participants: { fontSize: 13 },
  explain: { fontSize: 13, lineHeight: 19 },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 4 },
  smallMuted: { fontSize: 12 },
  executionRow: { marginTop: 8, gap: 2 },
  executionTitle: { fontSize: 13, fontWeight: '600' },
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
