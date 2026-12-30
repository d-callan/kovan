import type { Experiment, OrgSettings } from '@kovan/shared';
import { canAdministerOrg, isFullOrgRole } from '@kovan/shared';
import { Link, router, Stack, useLocalSearchParams } from 'expo-router';
import { ChevronRight, Lightbulb } from 'lucide-react-native';
import { useCallback, useEffect, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, TextInput, View } from 'react-native';
import { Button, Chip, ConnectionBar, T } from '../../../components/ui';
import { t, useLocale } from '../../../lib/i18n';
import { useLive, useReloadOnReconnect } from '../../../lib/live';
import { useSession } from '../../../lib/session';
import { colors, radius } from '../../../lib/theme';

function statusText(status: Experiment['status']): string {
  return status === 'active' ? t('active') : t('archived');
}

/** The organization-level shelf of ideas that are not implementation projects yet. */
export default function ExperimentsScreen() {
  useLocale();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { api } = useSession();
  const { board, connection, listen } = useLive();
  const [org, setOrg] = useState<OrgSettings | null>(null);
  const [experiments, setExperiments] = useState<Experiment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [busy, setBusy] = useState(false);
  const [configuring, setConfiguring] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [orgRes, experimentRes] = await Promise.all([
        api<{ org: OrgSettings }>('GET', `/api/orgs/${id}`),
        api<{ experiments: Experiment[] }>('GET', `/api/orgs/${id}/experiments`),
      ]);
      setOrg(orgRes.org);
      setExperiments(experimentRes.experiments);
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
        if (message.type === 'experiment.changed') void load();
      }),
    [listen, load],
  );

  const create = async () => {
    const trimmed = title.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const res = await api<{ experiment: Experiment }>('POST', `/api/orgs/${id}/experiments`, {
        title: trimmed,
        summary: summary.trim(),
      });
      setTitle('');
      setSummary('');
      setCreating(false);
      router.push({ pathname: '/experiment/[id]', params: { id: res.experiment.id } });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const configureExperiments = async (workspaceId: string) => {
    if (configuring) return;
    setConfiguring(workspaceId);
    try {
      const res = await api<{ org: OrgSettings }>('PATCH', `/api/orgs/${id}`, {
        experimentsWorkspaceId: workspaceId,
      });
      setOrg(res.org);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setConfiguring(null);
    }
  };

  const repoCandidates = board.workspaces.filter((w) => w.orgId === id && w.repoUrl);
  const experimentsRepo = board.workspaces.find((w) => w.id === org?.experimentsWorkspaceId);

  return (
    <>
      <Stack.Screen
        options={{
          title: org?.name ? t('{name}: experiments', { name: org.name }) : t('Experiments'),
        }}
      />
      <ConnectionBar state={connection} />
      <FlatList
        style={styles.list}
        contentContainerStyle={styles.content}
        data={experiments ?? []}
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
        ListHeaderComponent={
          <View style={styles.head}>
            <T muted style={styles.intro}>
              {t('Experiments are free-form spaces for trying ideas before they become projects.')}
            </T>
            {org && !org.experimentsWorkspaceId ? (
              <View style={styles.card}>
                <T style={styles.cardTitle}>{t('Choose an experiments repository')}</T>
                <T muted style={styles.cardText}>
                  {t(
                    'Experiment directories live there on experiment branches. People and agents can shape each directory freely.',
                  )}
                </T>
                {canAdministerOrg(org.role) ? (
                  repoCandidates.length ? (
                    repoCandidates.map((workspace) => (
                      <Button
                        key={workspace.id}
                        small
                        kind="secondary"
                        busy={configuring === workspace.id}
                        title={t('Use {name}', { name: workspace.name })}
                        onPress={() => void configureExperiments(workspace.id)}
                      />
                    ))
                  ) : (
                    <T muted style={styles.cardText}>
                      {t(
                        'No repository-backed workspace in this organization is visible on this phone.',
                      )}
                    </T>
                  )
                ) : (
                  <T muted style={styles.cardText}>
                    {t('Ask an organization owner or admin to choose an experiments repository.')}
                  </T>
                )}
              </View>
            ) : null}
            {org?.experimentsWorkspaceId && isFullOrgRole(org.role) ? (
              creating ? (
                <View style={styles.card}>
                  <TextInput
                    style={styles.titleInput}
                    placeholder={t('What are you trying to learn?')}
                    placeholderTextColor={colors.fg3}
                    value={title}
                    onChangeText={setTitle}
                    maxLength={120}
                    autoFocus
                  />
                  <TextInput
                    style={styles.summaryInput}
                    placeholder={t(
                      'Why does this idea matter? What evidence would change your mind?',
                    )}
                    placeholderTextColor={colors.fg3}
                    value={summary}
                    onChangeText={setSummary}
                    maxLength={4000}
                    multiline
                  />
                  <View style={styles.actions}>
                    <Button
                      small
                      busy={busy}
                      disabled={!title.trim()}
                      title={t('Create')}
                      onPress={() => void create()}
                    />
                    <Button
                      small
                      kind="secondary"
                      title={t('Cancel')}
                      onPress={() => {
                        setCreating(false);
                        setTitle('');
                        setSummary('');
                      }}
                    />
                  </View>
                </View>
              ) : (
                <Button
                  small
                  kind="secondary"
                  title={t('New experiment')}
                  onPress={() => setCreating(true)}
                />
              )
            ) : null}
            {experimentsRepo ? (
              <T muted mono style={styles.repo}>
                {t('Experiments repository')}: {experimentsRepo.repoUrl}
              </T>
            ) : null}
            {error ? <T style={styles.error}>{error}</T> : null}
          </View>
        }
        ListEmptyComponent={
          experiments ? (
            <View style={styles.empty}>
              <Lightbulb size={34} color={colors.fg4} />
              <T style={styles.emptyTitle}>{t('No experiments yet')}</T>
              <T muted style={styles.emptyText}>
                {t(
                  'Start one when an idea needs discussion, notes, scripts, or agent help before it deserves a project.',
                )}
              </T>
            </View>
          ) : null
        }
        renderItem={({ item }) => (
          <Link href={`/experiment/${item.id}`} asChild>
            <Pressable
              style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.bg4 }]}
              accessibilityRole="button"
              accessibilityLabel={`${item.title}, ${statusText(item.status)}`}
            >
              <View style={styles.rowBody}>
                <View style={styles.rowTop}>
                  <T style={styles.name} numberOfLines={1}>
                    {item.title}
                  </T>
                  <Chip color={item.status === 'active' ? colors.ok : colors.fg3}>
                    {statusText(item.status)}
                  </Chip>
                </View>
                {item.summary ? (
                  <T muted numberOfLines={2} style={styles.summary}>
                    {item.summary}
                  </T>
                ) : null}
                <T muted mono numberOfLines={1} style={styles.directory}>
                  {item.directory}
                </T>
              </View>
              <ChevronRight size={16} color={colors.fg4} />
            </Pressable>
          </Link>
        )}
      />
    </>
  );
}

const styles = StyleSheet.create({
  list: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, gap: 10 },
  head: { gap: 10 },
  intro: { lineHeight: 20 },
  card: {
    gap: 9,
    padding: 12,
    borderRadius: radius.lg,
    backgroundColor: colors.bg3,
    borderWidth: 1,
    borderColor: colors.line,
  },
  cardTitle: { fontSize: 15, fontWeight: '600' },
  cardText: { lineHeight: 20 },
  titleInput: {
    color: colors.fg,
    fontSize: 16,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.line,
  },
  summaryInput: {
    color: colors.fg,
    minHeight: 76,
    textAlignVertical: 'top',
    fontSize: 14,
  },
  actions: { flexDirection: 'row', gap: 10 },
  repo: { fontSize: 12 },
  error: { color: colors.danger },
  empty: { alignItems: 'center', gap: 10, paddingVertical: 56, paddingHorizontal: 24 },
  emptyTitle: { fontSize: 16 },
  emptyText: { textAlign: 'center', lineHeight: 21 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 13,
    borderRadius: radius.lg,
    backgroundColor: colors.bg3,
    borderWidth: 1,
    borderColor: colors.line,
  },
  rowBody: { flex: 1, gap: 4 },
  rowTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  name: { flex: 1, fontSize: 15, fontWeight: '600' },
  summary: { fontSize: 13, lineHeight: 18 },
  directory: { fontSize: 11.5 },
});
