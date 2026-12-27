import type { Project, Session } from '@kovan/shared';
import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Modal, Pressable, StyleSheet, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useActions } from '../lib/actions';
import { ApiError } from '../lib/api';
import { useDesktopOnline } from '../lib/desktop';
import { t, useLocale } from '../lib/i18n';
import { useLive } from '../lib/live';
import { useSession } from '../lib/session';
import { colors, fonts, radius, MAX_FONT_SCALE } from '../lib/theme';
import { ToastHost, useToast } from '../lib/toast';
import { Button, T } from './ui';
import { branchFor } from '../lib/board';

/**
 * Starts a session from the phone: its own branch (a worktree on the desktop, so nobody's
 * checkout changes), and optionally a first prompt for your agent, which your desktop runs.
 */
export function NewSession({ workspaceId, onClose }: { workspaceId: string; onClose(): void }) {
  useLocale();
  const { api } = useSession();
  const { show } = useToast();
  const act = useActions();
  const insets = useSafeAreaInsets();
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  // Tasks require projects: the picker preselects the workspace's default, never projectless.
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState('');
  useEffect(() => {
    let live = true;
    void api<{ projects: Project[] }>('GET', `/api/workspaces/${workspaceId}/projects`).then(
      (r) => {
        if (!live) return;
        setProjects(r.projects);
        setProjectId(r.projects.find((x) => x.isDefault)?.id ?? r.projects[0]?.id ?? '');
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [workspaceId]);
  // Your agent runs on your computer: without Kovan open there, only the session is made.
  const desktop = useDesktopOnline();
  const offline = desktop === false;
  const [busy, setBusy] = useState(false);
  const { board } = useLive();
  const branch = branchFor(
    title,
    (board.sessions[workspaceId] ?? []).map((x) => x.branch),
  );
  const start = async () => {
    if (!title.trim() || !branch) return;
    setBusy(true);
    try {
      const instructions = prompt.trim();
      let session: Session;
      const legacy = () =>
        api<{ session: Session }>('POST', `/api/workspaces/${workspaceId}/sessions`, {
          title: title.trim(),
          branch,
          projectId: projectId || null,
        }).then((r) => r.session);
      try {
        // Prefer an explicitly registered machine. Older desktops that only listen for desk
        // work may not have registered yet, so a machine-capacity refusal falls back below.
        session = instructions
          ? (
              await api<{ session: Session }>('POST', `/api/workspaces/${workspaceId}/sessions`, {
                title: title.trim(),
                branch,
                machine: 'auto',
                instructions,
                projectId: projectId || null,
              })
            ).session
          : await legacy();
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 409) throw error;
        session = await legacy();
      }
      onClose();
      router.push({ pathname: '/session/[id]', params: { id: session.id } });
      if (instructions && !session.machine && !offline) await act.prompt(session.id, instructions);
    } catch (e) {
      show(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal transparent animationType="slide" onRequestClose={onClose}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
        <Pressable
          style={s.backdrop}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={t('Close')}
        />
        <View style={[s.sheet, { paddingBottom: insets.bottom + 16 }]}>
          <T style={s.title}>{t('New session')}</T>
          {projects.length > 1 ? (
            <View style={s.projectRow}>
              {projects.map((proj) => (
                <Pressable
                  key={proj.id}
                  onPress={() => setProjectId(proj.id)}
                  accessibilityRole="button"
                  accessibilityLabel={proj.name}
                  style={[s.projectChip, proj.id === projectId && s.projectChipOn]}
                >
                  <T style={proj.id === projectId ? s.projectChipTextOn : s.projectChipText}>
                    {proj.name}
                  </T>
                </Pressable>
              ))}
            </View>
          ) : null}
          <TextInput
            maxFontSizeMultiplier={MAX_FONT_SCALE}
            value={title}
            onChangeText={setTitle}
            placeholder={t("What it's about, e.g. Stats helpers")}
            placeholderTextColor={colors.fg4}
            style={s.input}
            autoFocus
            accessibilityLabel={t('Session title')}
          />
          <T muted mono style={s.small}>
            {branch ? t('New branch {branch}', { branch }) : t('It gets its own branch')}
          </T>
          {offline ? (
            <T style={[s.small, s.warn]}>
              {t(
                "Kovan isn't open on your computer, so your agent can't start from here. You can still make the session for your team; open Kovan on your computer to put your agent to work in it.",
              )}
            </T>
          ) : (
            <>
              <TextInput
                maxFontSizeMultiplier={MAX_FONT_SCALE}
                value={prompt}
                onChangeText={setPrompt}
                multiline
                placeholder={t('First prompt for your agent (optional)')}
                placeholderTextColor={colors.fg4}
                style={[s.input, s.prompt]}
                accessibilityLabel={t('First prompt for your agent')}
              />
              <T muted style={s.small}>
                {t('Your computer opens the branch in its own copy and runs your agent there.')}
              </T>
            </>
          )}
          <Button
            title={offline ? t('Make the session') : t('Start')}
            busy={busy}
            disabled={!branch}
            onPress={start}
          />
          <Button title={t('Cancel')} kind="secondary" onPress={onClose} />
        </View>
      </KeyboardAvoidingView>
      <ToastHost />
    </Modal>
  );
}

const s = StyleSheet.create({
  projectRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  projectChip: {
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.line2,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  projectChipOn: { borderColor: colors.pop, backgroundColor: colors.pop },
  projectChipText: { color: colors.fg2, fontSize: 13 },
  projectChipTextOn: { color: colors.popfg, fontSize: 13, fontFamily: fonts.uiMedium },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)' },
  sheet: {
    gap: 10,
    padding: 16,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    borderWidth: 1,
    borderColor: colors.line2,
    backgroundColor: colors.bg3,
  },
  title: { fontFamily: fonts.uiBold, fontSize: 17 },
  warn: { color: colors.warn },
  input: {
    color: colors.fg,
    fontFamily: fonts.ui,
    fontSize: 15,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.line2,
    backgroundColor: colors.bg2,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  prompt: { minHeight: 80, textAlignVertical: 'top' },
  small: { fontSize: 12.5, lineHeight: 17 },
});
