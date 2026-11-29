import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { FAN_SPACING, FAN_RADIUS, getAllFixtures, type Fixture } from '@funspot/core';
import { useAuth } from '@/lib/auth/auth-context';
import { useToast } from '@/lib/toast/toast-context';
import { useFanColors } from '@/theme/use-fan-colors';
import { NotificationService, type StoredNotification } from '@/lib/api/notification-service';

type FanColors = ReturnType<typeof useFanColors>;
interface NotificationPreferences { vote_alerts: boolean; like_alerts: boolean; comment_alerts: boolean; message_alerts: boolean; mention_alerts: boolean; reply_alerts: boolean; reaction_alerts: boolean; push_enabled: boolean; show_preview: boolean; sound_enabled: boolean }
interface UnreadSummary { notifications: number; comments: number }
const LABELS: Record<keyof NotificationPreferences, string> = {
  vote_alerts: 'Vote alerts', like_alerts: 'Like alerts', comment_alerts: 'Comment alerts',
  message_alerts: 'Chat messages', mention_alerts: 'Mentions', reply_alerts: 'Replies',
  reaction_alerts: 'Reactions', push_enabled: 'Push notifications', show_preview: 'Show push message previews',
  sound_enabled: 'Notification sounds',
};

export default function NotificationsModal({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const colors = useFanColors();
  const { userId, authToken } = useAuth();
  const toast = useToast();
  const dialogRef = useRef<HTMLDivElement>(null);
  const [summary, setSummary] = useState<UnreadSummary | null>(null);
  const [activity, setActivity] = useState<Array<{ fixtureId: string; title: string; preview: string; count: number; time: number }>>([]);
  const [inbox, setInbox] = useState<StoredNotification[]>([]);
  const [prefs, setPrefs] = useState<NotificationPreferences | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!visible) return;
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.querySelector<HTMLElement>('button')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
      if (event.key !== 'Tab' || !dialogRef.current) return;
      const items = Array.from(dialogRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [href]'));
      if (!items.length) return;
      if (event.shiftKey && document.activeElement === items[0]) { event.preventDefault(); items[items.length - 1].focus(); }
      else if (!event.shiftKey && document.activeElement === items[items.length - 1]) { event.preventDefault(); items[0].focus(); }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => { document.removeEventListener('keydown', onKeyDown); previous?.focus(); };
  }, [visible, onClose]);

  useEffect(() => {
    if (!visible || !userId) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const [counts, p, unread, fixtures, notifications] = await Promise.all([
          NotificationService.loadInitialBadgeCounts(),
          NotificationService.getNotificationPreferences(userId, authToken ?? undefined),
          NotificationService.getAllUnreadFixturesWithDetails(),
          getAllFixtures().catch((): Fixture[] => []),
          NotificationService.getUserNotifications(userId, authToken ?? undefined),
        ]);
        const rows = Object.entries(unread).map(([fixtureId, details]) => {
          const fixture = fixtures.find((item) => String(item.matchId ?? item.id) === fixtureId);
          const latest = details.latest_notification ?? {};
          return {
            fixtureId,
            title: fixture ? `${fixture.homeTeam} vs ${fixture.awayTeam}` : 'Match conversation',
            preview: String(latest.message ?? latest.text ?? latest.type ?? 'New match activity').replace(/[._-]+/g, ' '),
            count: Number(details.notification_count ?? details.count ?? 0),
            time: Number(details.last_notification_time ?? 0),
          };
        }).sort((a, b) => b.time - a.time);
        setActivity(rows);
        setInbox(notifications);
        if (cancelled) return;
        setSummary({ notifications: counts.unread_notifications, comments: counts.unread_comments });
        setPrefs(p);
        setItems(inbox);
      } catch {
        if (!cancelled) setSummary({ notifications: 0, comments: 0 });
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [authToken, visible, userId]);

  useEffect(() => {
    if (!visible) return;
    const unsubscribe = NotificationService.onNotification(() => {
      void Promise.all([
        NotificationService.loadInitialBadgeCounts(),
        NotificationService.getAllUnreadFixturesWithDetails(),
        userId ? NotificationService.getUserNotifications(userId, authToken ?? undefined) : Promise.resolve([]),
      ]).then(([counts, unread, notifications]) => {
        setInbox(notifications);
        setSummary({
          notifications: counts.unread_notifications,
          comments: counts.unread_comments,
        });
        setActivity((current) => {
          const byId = new Map(current.map((item) => [item.fixtureId, item]));
          return Object.entries(unread).map(([fixtureId, details]) => ({
            ...(byId.get(fixtureId) ?? { fixtureId, title: 'Match conversation', preview: 'New match activity' }),
            count: Number(details.notification_count ?? details.count ?? 0),
            time: Number(details.last_notification_time ?? 0),
          })).sort((a, b) => b.time - a.time);
        });
      });
    });
    return unsubscribe;
  }, [authToken, userId, visible]);

  async function toggle(key: keyof NotificationPreferences) {
    if (!prefs || !userId || saving) return;
    const previous = prefs;
    const next = { ...prefs, [key]: !prefs[key] };
    setPrefs(next);
    setSaving(true);
    try {
      const ok = await NotificationService.updateNotificationPreferences({
        userId, voteAlerts: next.vote_alerts, likeAlerts: next.like_alerts,
        commentAlerts: next.comment_alerts, messageAlerts: next.message_alerts,
        mentionAlerts: next.mention_alerts, replyAlerts: next.reply_alerts,
        reactionAlerts: next.reaction_alerts, pushEnabled: next.push_enabled,
        showPreview: next.show_preview, soundEnabled: next.sound_enabled,
        authToken: authToken ?? undefined,
      });
      if (!ok) { setPrefs(previous); toast.showError('Failed to save preference'); }
    } catch {
      setPrefs(previous); toast.showError('Failed to save preference');
    } finally { setSaving(false); }
  }

  if (!visible) return null;
  const panel: React.CSSProperties = {
    maxHeight: '80vh', marginBottom: 8, borderRadius: FAN_RADIUS.xl,
    background: colors.background, overflow: 'hidden', color: colors.textPrimary,
  };
  return createPortal(
    <div className="fixed inset-0 z-[900] flex items-end justify-center bg-black/50" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <section ref={dialogRef} role="dialog" aria-modal="true" aria-label="Notifications" className="mb-2 w-[calc(100%-16px)] max-w-xl overflow-hidden rounded-3xl" style={panel}>
        <div className="flex justify-center pb-2 pt-4"><div className="h-[3px] w-8 rounded-full" style={{ background: colors.border }} /></div>
        <header className="flex items-center justify-between px-5 py-3">
          <h2 className="text-[15px] font-bold">Notifications</h2>
          <button type="button" onClick={onClose} aria-label="Close notifications" className="rounded-full p-2" style={{ background: 'transparent' }}><X size={14} color={colors.textSecondary} /></button>
        </header>
        {loading ? <div className="py-10 text-center" role="status" style={{ color: colors.primary }}>Loading…</div> :
          <div className="no-scrollbar overflow-y-auto px-5 pb-8" style={{ maxHeight: 'calc(80vh - 72px)' }}>
            {summary && <div className="mb-4 flex gap-3">
              {[{ label: 'Unread notifications', value: summary.notifications }, { label: 'Unread comments', value: summary.comments }].map((item) =>
                <div key={item.label} className="flex flex-1 flex-col items-center rounded-2xl p-3" style={{ gap: FAN_SPACING.xs }}>
                  <strong className="text-xl font-extrabold">{item.value}</strong><span className="text-[10px]" style={{ color: colors.textTertiary }}>{item.label}</span>
                </div>)}
            </div>}
            {inbox.length > 0 && <section className="mb-5">
              <div className="mb-2 flex items-center justify-between">
                <h3 className="text-[13px] font-extrabold">Inbox</h3>
                {inbox.some((item) => item.is_read !== true) && <button type="button" className="text-[11px] font-semibold" style={{ color: '#25D366' }} onClick={async () => {
                  if (!userId) return;
                  const marked = await NotificationService.markAsRead({ userId, authToken: authToken ?? undefined });
                  if (!marked) return;
                  await NotificationService.reconcileFromServer({ userId, authToken: authToken ?? undefined });
                  const counts = await NotificationService.loadInitialBadgeCounts();
                  setSummary({ notifications: counts.unread_notifications, comments: counts.unread_comments });
                  setInbox((current) => current.map((item) => ({ ...item, is_read: true })));
                }}>Mark all read</button>}
              </div>
              <div className="space-y-1">
                {inbox.slice(0, 50).map((item, index) => {
                  const rawId = item.id ?? (typeof item._id === 'string' ? item._id : item._id?.$oid);
                  const id = String(rawId ?? '');
                  const data = item.data && typeof item.data === 'object' ? item.data as Record<string, unknown> : {};
                  const unread = item.is_read !== true;
                  return <button key={id || index} type="button" className="block w-full rounded-xl px-3 py-3 text-left" style={{ background: unread ? `${colors.primary}12` : 'transparent' }} onClick={async () => {
                    if (!userId) return;
                    if (!id) return;
                    const marked = await NotificationService.markAsRead({ userId, authToken: authToken ?? undefined, notificationIds: [id] });
                    if (!marked) return;
                    await NotificationService.reconcileFromServer({ userId, authToken: authToken ?? undefined });
                    const counts = await NotificationService.loadInitialBadgeCounts();
                    setSummary({ notifications: counts.unread_notifications, comments: counts.unread_comments });
                    setInbox((current) => current.map((entry) => entry === item ? { ...entry, is_read: true } : entry));
                    if (typeof data.url === 'string') {
                      try {
                        const destination = new URL(data.url, window.location.origin);
                        if (destination.origin === window.location.origin) {
                          window.location.assign(destination.pathname + destination.search + destination.hash);
                        }
                      } catch {
                        // Ignore malformed or off-site notification destinations.
                      }
                    } else if (typeof data.channel_id === 'string' || typeof data.channelId === 'string') {
                      const channelId = typeof data.channel_id === 'string' ? data.channel_id : data.channelId as string;
                      const fixtureId = typeof data.fixture_id === 'string' ? data.fixture_id : typeof data.fixtureId === 'string' ? data.fixtureId : undefined;
                      const fixture = fixtureId ? `?fixtureId=${encodeURIComponent(fixtureId)}` : '';
                      window.location.assign(`/messages/${encodeURIComponent(channelId)}${fixture}`);
                    }
                  }}>
                    <span className="flex items-center gap-2 text-[12px] font-semibold">{item.title || 'Funspot notification'}{unread && <span className="h-2 w-2 rounded-full" style={{ background: '#25D366' }} />}</span>
                    {item.body && <span className="mt-1 block text-[11px]" style={{ color: colors.textSecondary }}>{item.body}</span>}
                  </button>;
                })}
              </div>
            </section>}
            {activity.length > 0 && <section className="mb-5">
              <h3 className="mb-2 text-[13px] font-extrabold">Recent activity</h3>
              <div className="space-y-1">
                {activity.map((item) => <button
                  key={item.fixtureId}
                  type="button"
                  onClick={() => {
                    void NotificationService.clearUnreadForFixture(item.fixtureId).then(async () => {
                      const counts = await NotificationService.loadInitialBadgeCounts();
                      setSummary({ notifications: counts.unread_notifications, comments: counts.unread_comments });
                    });
                    setActivity((current) => current.filter((row) => row.fixtureId !== item.fixtureId));
                  }}
                  className="flex w-full items-center gap-3 rounded-2xl px-2 py-3 text-left transition-colors"
                  style={{ background: 'transparent' }}
                >
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-lg" style={{ background: colors.primaryDim }}>⚽</span>
                  <span className="min-w-0 flex-1">
                    <strong className="block truncate text-[13px]">{item.title}</strong>
                    <span className="mt-1 block truncate text-[11px]" style={{ color: colors.textTertiary }}>{item.preview}</span>
                  </span>
                  {item.count > 0 && <span className="flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[10px] font-extrabold" style={{ background: colors.primary, color: colors.textInverse }}>{item.count}</span>}
                </button>)}
              </div>
            </section>}
            {prefs && <div className="overflow-hidden rounded-2xl">
              {(Object.keys(LABELS) as (keyof NotificationPreferences)[]).map((key, i) =>
                <div key={key} className="flex items-center justify-between px-4 py-3.5" style={{ borderTop: i ? `1px solid ${colors.border}` : undefined }}>
                  <span className="text-[13px]">{LABELS[key]}</span>
                  <button type="button" role="switch" aria-checked={prefs[key]} aria-label={LABELS[key]} disabled={saving} onClick={() => void toggle(key)}
                    className="relative h-6 w-11 rounded-full p-0.5 disabled:opacity-60" style={{ background: prefs[key] ? colors.primary : colors.surfaceSunken }}>
                    <span className="block h-5 w-5 rounded-full bg-white transition-transform" style={{ transform: prefs[key] ? 'translateX(20px)' : 'translateX(0)' }} />
                  </button>
                </div>)}
            </div>}
          </div>}
      </section>
    </div>, document.body);
}
