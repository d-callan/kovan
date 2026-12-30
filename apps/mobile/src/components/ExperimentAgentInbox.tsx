import type {
  ExperimentAgentExecutionInboxItem,
  ExperimentAgentRequestInboxItem,
} from '@kovan/shared';
import { useCallback, useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { t } from '../lib/i18n';
import { useLive } from '../lib/live';
import { useSession } from '../lib/session';
import { colors, radius } from '../lib/theme';
import { Button, T } from './ui';

/** Pending requests to lend this person's AI teammates to experiments they cannot necessarily read. */
export function ExperimentAgentInbox() {
  const { api } = useSession();
  const { listen, connection } = useLive();
  const [requests, setRequests] = useState<ExperimentAgentRequestInboxItem[]>([]);
  const [executions, setExecutions] = useState<ExperimentAgentExecutionInboxItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [res, active] = await Promise.all([
        api<{ requests: ExperimentAgentRequestInboxItem[] }>(
          'GET',
          '/api/me/experiment-agent-requests',
        ),
        api<{ executions: ExperimentAgentExecutionInboxItem[] }>(
          'GET',
          '/api/me/experiment-agent-executions',
        ),
      ]);
      setRequests(res.requests);
      setExecutions(active.executions);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load, connection]);

  useEffect(
    () =>
      listen((message) => {
        if (
          message.type === 'experiment.changed' &&
          (message.artifact === 'agent-requests' || message.artifact === 'execution')
        )
          void load();
      }),
    [listen, load],
  );

  const answer = async (request: ExperimentAgentRequestInboxItem, approve: boolean) => {
    if (busy) return;
    setBusy(request.id);
    try {
      await api('POST', `/api/experiment-agent-requests/${request.id}/answer`, { approve });
      setRequests((current) => current.filter((item) => item.id !== request.id));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const stop = async (execution: ExperimentAgentExecutionInboxItem) => {
    const key = `${execution.experimentId}:${execution.agentUserId}`;
    if (busy) return;
    setBusy(key);
    try {
      await api(
        'POST',
        `/api/experiments/${execution.experimentId}/executions/${execution.agentUserId}/cancel`,
        {},
      );
      setExecutions((current) =>
        current.filter(
          (item) =>
            !(
              item.experimentId === execution.experimentId &&
              item.agentUserId === execution.agentUserId
            ),
        ),
      );
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  if (requests.length === 0 && executions.length === 0 && !error) return null;

  return (
    <View style={styles.wrap}>
      {executions.map((execution) => {
        const key = `${execution.experimentId}:${execution.agentUserId}`;
        return (
          <View key={key} style={styles.card}>
            <T style={styles.title}>
              {t('{agent} is running on your machine', { agent: execution.agentName })}
            </T>
            <T muted style={styles.meta}>
              {t('Experiment: {title}', { title: execution.experimentTitle })} ·{' '}
              {execution.machineName} · {t(execution.state)}
            </T>
            <View style={styles.actions}>
              <Button
                small
                kind="secondary"
                busy={busy === key}
                title={t('Stop lending')}
                onPress={() => void stop(execution)}
              />
            </View>
          </View>
        );
      })}
      {requests.map((request) => (
        <View key={request.id} style={styles.card}>
          <T style={styles.title}>
            {t('{name} asks to borrow {agent}', {
              name: request.requesterName,
              agent: request.agentName,
            })}
          </T>
          <T muted style={styles.meta}>
            {t('Experiment: {title}', { title: request.experimentTitle })}
          </T>
          <T muted style={styles.mention} numberOfLines={4}>
            {request.mentionText}
          </T>
          <T muted style={styles.notice}>
            {t(
              'Approving this request lets your agent use experiment context and work in its directory on your machine. You do not get access to the rest of the experiment, and you can stop lending while it is active.',
            )}
          </T>
          <View style={styles.actions}>
            <Button
              small
              busy={busy === request.id}
              title={t('Approve')}
              onPress={() => void answer(request, true)}
            />
            <Button
              small
              kind="secondary"
              busy={busy === request.id}
              title={t('Decline')}
              onPress={() => void answer(request, false)}
            />
          </View>
        </View>
      ))}
      {error ? <T style={styles.error}>{error}</T> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 10 },
  card: {
    gap: 8,
    padding: 12,
    borderRadius: radius.lg,
    backgroundColor: colors.bg3,
    borderWidth: 1,
    borderColor: colors.warn,
  },
  title: { fontSize: 15, lineHeight: 20 },
  meta: { fontSize: 12.5 },
  mention: { fontSize: 13, lineHeight: 18 },
  notice: { fontSize: 12, lineHeight: 17 },
  actions: { flexDirection: 'row', gap: 8 },
  error: { color: colors.danger, fontSize: 13 },
});
