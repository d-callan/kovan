import type { Project, ProjectAgentRequest, ProjectMessage, ProjectPlan } from '@kovan/shared';
import { Stack, useLocalSearchParams } from 'expo-router';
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
import { Button, ConnectionBar, T } from '../../components/ui';
import { t, useLocale } from '../../lib/i18n';
import { useLive } from '../../lib/live';
import { useSession } from '../../lib/session';
import { colors } from '../../lib/theme';

interface HomeResponse {
  project: Project;
  messages: ProjectMessage[];
  plan: ProjectPlan;
}

/** A project's home on the phone: what it is and its durable conversation, read and posted live. */
export default function ProjectScreen() {
  useLocale();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { api, user } = useSession();
  const { connection, listen } = useLive();
  const [project, setProject] = useState<Project | null>(null);
  const [plan, setPlan] = useState<ProjectPlan | null>(null);
  const [requests, setRequests] = useState<ProjectAgentRequest[]>([]);
  const [planOpen, setPlanOpen] = useState(false);
  const [planDraft, setPlanDraft] = useState<string | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [planBusy, setPlanBusy] = useState(false);
  const [messages, setMessages] = useState<ProjectMessage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [draft, setDraft] = useState('');
  const [posting, setPosting] = useState(false);

  const load = useCallback(async () => {
    try {
      const [home, reqs] = await Promise.all([
        api<HomeResponse>('GET', `/api/projects/${id}/home`),
        api<{ requests: ProjectAgentRequest[] }>('GET', `/api/projects/${id}/agent-requests`),
      ]);
      setRequests(reqs.requests);
      setProject(home.project);
      setPlan(home.plan);
      setMessages(home.messages);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [api, id]);

  useEffect(() => {
    void load();
  }, [load]);

  // Live conversation: messages for this project append as they arrive.
  useEffect(
    () =>
      listen((message) => {
        if (message.type === 'project.agent-request' && message.projectId === id) {
          void load();
          return;
        }
        if (message.type === 'project.plan' && message.projectId === id) {
          void load();
          return;
        }
        if (message.type !== 'project.message' || message.message.projectId !== id) return;
        setMessages((current) =>
          current.some((m) => m.id === message.message.id)
            ? current
            : [...current, message.message],
        );
      }),
    [listen, id, load],
  );

  const answer = async (requestId: string, approve: boolean) => {
    try {
      await api('POST', `/api/agent-requests/${requestId}/answer`, { approve });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const savePlan = async () => {
    if (!plan || planDraft === null || planBusy) return;
    setPlanBusy(true);
    setPlanError(null);
    try {
      const res = await api<{ plan: ProjectPlan }>('PUT', `/api/projects/${id}/plan`, {
        baseRevision: plan.revision,
        body: planDraft,
      });
      setPlan(res.plan);
      setPlanDraft(null);
    } catch (e) {
      setPlanError(e instanceof Error ? e.message : String(e));
    } finally {
      setPlanBusy(false);
    }
  };

  const post = async () => {
    const body = draft.trim();
    if (!body || posting) return;
    setPosting(true);
    try {
      await api('POST', `/api/projects/${id}/messages`, { body });
      setDraft('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPosting(false);
    }
  };

  return (
    <>
      <Stack.Screen options={{ title: project?.name ?? t('Project') }} />
      <ConnectionBar state={connection} />
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <FlatList
          data={messages}
          keyExtractor={(m) => m.id}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => {
                setRefreshing(true);
                void load().finally(() => setRefreshing(false));
              }}
            />
          }
          contentContainerStyle={styles.list}
          ListHeaderComponent={
            <View>
              {project?.summary ? (
                <T muted style={styles.summary}>
                  {project.summary}
                </T>
              ) : null}
              {requests.map((r) => (
                <View key={r.id} style={styles.planCard}>
                  <T style={styles.planTitle}>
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
                  </T>
                  {r.mine && r.status === 'pending' && (
                    <View style={styles.planActions}>
                      <Button small title={t('Approve')} onPress={() => void answer(r.id, true)} />
                      <Button
                        small
                        kind="secondary"
                        title={t('Decline')}
                        onPress={() => void answer(r.id, false)}
                      />
                    </View>
                  )}
                </View>
              ))}
              {plan && (
                <View style={styles.planCard}>
                  <View style={styles.planHead}>
                    <T style={styles.planTitle}>
                      {t('Plan')}
                      {plan.revision > 0 ? ` · ${t('Revision {n}', { n: plan.revision })}` : ''}
                    </T>
                    <Button
                      small
                      kind="secondary"
                      title={
                        planDraft !== null
                          ? t('Cancel')
                          : planOpen
                            ? t('Hide')
                            : plan.body
                              ? t('Read')
                              : t('Write the plan')
                      }
                      onPress={() => {
                        if (planDraft !== null) setPlanDraft(null);
                        else if (plan.body) setPlanOpen(!planOpen);
                        else setPlanDraft(plan.body);
                      }}
                    />
                  </View>
                  {planDraft !== null ? (
                    <View>
                      <TextInput
                        style={styles.planInput}
                        value={planDraft}
                        onChangeText={setPlanDraft}
                        multiline
                        maxLength={200000}
                        autoFocus
                      />
                      {planError ? <T style={styles.error}>{planError}</T> : null}
                      <View style={styles.planActions}>
                        <Button
                          small
                          title={planBusy ? t('Saving…') : t('Save revision')}
                          onPress={() => void savePlan()}
                          disabled={planBusy}
                        />
                        <T muted style={styles.planBase}>
                          {t('Based on revision {n}', { n: plan.revision })}
                        </T>
                      </View>
                    </View>
                  ) : planOpen && plan.body ? (
                    <View>
                      <T selectable style={styles.planBody}>
                        {plan.body}
                      </T>
                      <Button
                        small
                        kind="secondary"
                        title={t('Edit plan')}
                        onPress={() => setPlanDraft(plan.body)}
                      />
                    </View>
                  ) : null}
                </View>
              )}
              {error ? <T style={styles.error}>{error}</T> : null}
              {messages.length === 0 && !error ? (
                <T muted style={styles.empty}>
                  {t('Nothing said yet. What is this project trying to find out?')}
                </T>
              ) : null}
            </View>
          }
          renderItem={({ item }) => (
            <View style={[styles.message, item.userId === user?.id && styles.own]}>
              <T muted style={styles.meta}>
                {item.name} · {new Date(item.createdAt).toLocaleString()}
              </T>
              <T selectable style={styles.body}>
                {item.body}
              </T>
            </View>
          )}
        />
        <View style={styles.composer}>
          <TextInput
            style={styles.input}
            placeholder={t('Discuss the idea, the plan, what to build first…')}
            placeholderTextColor={colors.fg3}
            value={draft}
            onChangeText={setDraft}
            multiline
            maxLength={10000}
          />
          <Button
            title={posting ? t('Posting…') : t('Post')}
            onPress={() => void post()}
            disabled={posting || !draft.trim()}
          />
        </View>
      </KeyboardAvoidingView>
    </>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  list: { padding: 16, gap: 10 },
  summary: { marginBottom: 10 },
  empty: { marginTop: 12 },
  error: { color: colors.danger, marginVertical: 8 },
  message: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
    paddingBottom: 10,
  },
  own: {},
  meta: { fontSize: 12, marginBottom: 3 },
  body: { fontSize: 15 },
  planCard: {
    backgroundColor: colors.bg3,
    borderRadius: 10,
    padding: 12,
    gap: 8,
    marginBottom: 10,
  },
  planHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  planTitle: { fontSize: 14, fontWeight: '600' },
  planBody: { fontSize: 14, lineHeight: 20, marginBottom: 8 },
  planInput: {
    color: colors.fg,
    minHeight: 160,
    maxHeight: 320,
    textAlignVertical: 'top',
    fontSize: 13,
  },
  planActions: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 8 },
  planBase: { fontSize: 12 },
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
