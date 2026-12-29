import type { Discovery, OrgSettings } from '@kovan/shared';
import { canAdministerOrg, isFullOrgRole } from '@kovan/shared';
import { Link, router, Stack, useLocalSearchParams } from 'expo-router';
import { ChevronRight, Lightbulb } from 'lucide-react-native';
import { useCallback, useEffect, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, TextInput, View } from 'react-native';
import { Button, Chip, ConnectionBar, T } from '../../../components/ui';
import { t, useLocale } from '../../../lib/i18n';
import { useLive } from '../../../lib/live';
import { useSession } from '../../../lib/session';
import { colors, radius } from '../../../lib/theme';

function statusText(status: Discovery['status']): string {
  if (status === 'active') return t('active');
  if (status === 'abandoned') return t('abandoned');
  return t('graduated');
}

/** The organization-level shelf of ideas that are not implementation projects yet. */
export default function DiscoveriesScreen() {
  useLocale();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { api } = useSession();
  const { board, connection, listen } = useLive();
  const [org, setOrg] = useState<OrgSettings | null>(null);
  const [discoveries, setDiscoveries] = useState<Discovery[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [busy, setBusy] = useState(false);
  const [configuring, setConfiguring] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [orgRes, discoveryRes] = await Promise.all([
        api<{ org: OrgSettings }>('GET', `/api/orgs/${id}`),
        api<{ discoveries: Discovery[] }>('GET', `/api/orgs/${id}/discoveries`),
      ]);
      setOrg(orgRes.org);
      setDiscoveries(discoveryRes.discoveries);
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
        if (message.type === 'discovery.changed') void load();
      }),
    [listen, load],
  );

  const create = async () => {
    const trimmed = title.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const res = await api<{ discovery: Discovery }>('POST', `/api/orgs/${id}/discoveries`, {
        title: trimmed,
        summary: summary.trim(),
      });
      setTitle('');
      setSummary('');
      setCreating(false);
      router.push({ pathname: '/discovery/[id]', params: { id: res.discovery.id } });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const configureBrainwaves = async (workspaceId: string) => {
    if (configuring) return;
    setConfiguring(workspaceId);
    try {
      const res = await api<{ org: OrgSettings }>('PATCH', `/api/orgs/${id}`, {
        brainwavesWorkspaceId: workspaceId,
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
  const brainwaves = board.workspaces.find((w) => w.id === org?.brainwavesWorkspaceId);

  return (
    <>
      <Stack.Screen
        options={{
          title: org?.name ? t('{name}: discoveries', { name: org.name }) : t('Discoveries'),
        }}
      />
      <ConnectionBar state={connection} />
      <FlatList
        style={styles.list}
        contentContainerStyle={styles.content}
        data={discoveries ?? []}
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
              {t('Discoveries are where ideas gather evidence before they become projects.')}
            </T>
            {org && !org.brainwavesWorkspaceId ? (
              <View style={styles.card}>
                <T style={styles.cardTitle}>{t('Choose a brainwaves repository')}</T>
                <T muted style={styles.cardText}>
                  {t('Discovery notes, decisions, and experiment evidence are mirrored there.')}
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
                        onPress={() => void configureBrainwaves(workspace.id)}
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
                    {t('Ask an organization owner or admin to choose a brainwaves repository.')}
                  </T>
                )}
              </View>
            ) : null}
            {org?.brainwavesWorkspaceId && isFullOrgRole(org.role) ? (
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
                  title={t('New discovery')}
                  onPress={() => setCreating(true)}
                />
              )
            ) : null}
            {brainwaves ? (
              <T muted mono style={styles.repo}>
                {t('Brainwaves repository')}: {brainwaves.repoUrl}
              </T>
            ) : null}
            {error ? <T style={styles.error}>{error}</T> : null}
          </View>
        }
        ListEmptyComponent={
          discoveries ? (
            <View style={styles.empty}>
              <Lightbulb size={34} color={colors.fg4} />
              <T style={styles.emptyTitle}>{t('No discoveries yet')}</T>
              <T muted style={styles.emptyText}>
                {t(
                  'Start one when an idea needs discussion and evidence before it deserves a repository.',
                )}
              </T>
            </View>
          ) : null
        }
        renderItem={({ item }) => (
          <Link href={`/discovery/${item.id}`} asChild>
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
