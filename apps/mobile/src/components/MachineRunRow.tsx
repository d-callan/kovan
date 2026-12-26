import type { Machine, Session } from '@kovan/shared';
import { Cpu } from 'lucide-react-native';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useActions } from '../lib/actions';
import { t, useLocale } from '../lib/i18n';
import { machineRunStatus } from '../lib/machineRun';
import { useSession } from '../lib/session';
import { colors, radius } from '../lib/theme';
import { Button, T } from './ui';

const TEXT: Record<string, string> = {
  waiting: 'Waiting for the machine connector',
  failed: 'Machine run failed',
  cancelled: 'Machine run cancelled',
  succeeded: 'Machine run completed',
  queued_offline: 'Queued: the machine is offline and picks this up when it wakes',
  offline: 'Machine offline: it may have crashed or gone to sleep',
  cancelling: 'Cancelling…',
  stalled: 'The machine is online but the work is stuck',
  claimed: 'Claimed by the machine connector',
  running: 'Running on the machine',
  starting: 'Waiting for the machine connector',
};

/**
 * The session's machine run on the phone: what it is doing, and the owner's recovery when it
 * is stuck — retry in place, move to another machine, or cancel. Moving lists the owner's
 * machines; an offline one queues the work until it wakes.
 */
export function MachineRunRow({ session }: { session: Session }) {
  useLocale();
  const { api } = useSession();
  const act = useActions();
  const status = machineRunStatus(session);
  const [moving, setMoving] = useState(false);
  const [machines, setMachines] = useState<Machine[] | null>(null);
  useEffect(() => {
    if (!moving || machines !== null) return;
    void api<{ machines: Machine[] }>('GET', `/api/workspaces/${session.workspaceId}/machines`)
      .then((r) => setMachines(r.machines.filter((m) => m.id !== session.machine?.id)))
      .catch(() => setMachines([]));
  }, [moving, machines, api, session.workspaceId, session.machine?.id]);
  if (!status) return null;
  const bad = status.text === 'failed' || status.text === 'stalled' || status.text === 'offline';
  return (
    <View style={s.box}>
      <View style={s.line}>
        <Cpu size={12} color={bad ? colors.warn : colors.fg3} />
        <T muted mono style={s.tiny}>
          {session.machine!.name}
        </T>
        <T
          style={[s.tiny, { color: bad ? colors.warn : colors.fg3, flexShrink: 1 }]}
          numberOfLines={2}
        >
          {t(TEXT[status.text] ?? 'Waiting for the machine connector')}
        </T>
      </View>
      {status.error && status.text !== 'cancelled' && (
        <T style={[s.tiny, { color: colors.warn }]} numberOfLines={2}>
          {status.error}
        </T>
      )}
      {(status.canRetry || status.canCancel) && (
        <View style={s.actions}>
          {status.canRetry && (
            <Button
              small
              kind="secondary"
              title={t('Retry')}
              onPress={() => void act.machineRetry(session.id)}
            />
          )}
          {status.canRetry && (
            <Button
              small
              kind="secondary"
              title={moving ? t('Cancel') : t('Move')}
              onPress={() => {
                setMoving(!moving);
                setMachines(null);
              }}
            />
          )}
          {status.canCancel && (
            <Button
              small
              kind="danger"
              title={t('Stop the run')}
              onPress={() => void act.machineCancel(session.id)}
            />
          )}
        </View>
      )}
      {moving && (
        <View style={s.moves}>
          {machines === null ? (
            <T muted style={s.tiny}>
              {t('Loading your machines…')}
            </T>
          ) : machines.length === 0 ? (
            <T muted style={s.tiny}>
              {t('No other machine of yours is here.')}
            </T>
          ) : (
            machines.map((m) => (
              <Pressable
                key={m.id}
                accessibilityRole="button"
                accessibilityLabel={t('Move to {machine}', { machine: m.name })}
                style={s.move}
                onPress={() => {
                  setMoving(false);
                  void act.machineReassign(session.id, m.id);
                }}
              >
                <T style={s.small}>
                  {m.name}
                  {m.online ? '' : t(' (offline, queues)')}
                </T>
              </Pressable>
            ))
          )}
        </View>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  box: {
    gap: 6,
    marginTop: 6,
    paddingTop: 6,
    borderTopWidth: 1,
    borderTopColor: colors.line,
  },
  line: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  tiny: { fontSize: 11 },
  small: { fontSize: 13 },
  actions: { flexDirection: 'row', gap: 8 },
  moves: { gap: 4 },
  move: {
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderColor: colors.line,
    borderRadius: radius.md,
  },
});
