import type { ExperimentAgentRequestInboxItem } from '@kovan/shared';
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
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api<{ requests: ExperimentAgentRequestInboxItem[] }>(
        'GET',
        '/api/me/experiment-agent-requests',
      );
      setRequests(res.requests);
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
        if (message.type === 'experiment.changed' && message.artifact === 'agent-requests')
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

  if (requests.length === 0 && !error) return null;

  return (
    <View style={styles.wrap}>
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
              'Approving lets your agent work in that experiment on your machine. You do not get access to the rest of the experiment.',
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
