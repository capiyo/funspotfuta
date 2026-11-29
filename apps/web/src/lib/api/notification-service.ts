// apps/mobile/src/lib/api/notification-service.ts
//
// RN port of funspot/lib/services/notification_service.dart — same method
// names, same storage keys, same stream event shapes.
//
// Backed by mobileStorage (MMKV via @/lib/storage/mobile-storage) instead
// of SharedPreferences. mobileStorage.getItem is sync (or returns a
// Promise resolving to a string) — every call site awaits, which is a no-op
// for MMKV and correct if the async AsyncStorage fallback is ever swapped in.
//
// The three StreamControllers from the Dart source are replaced with simple
// listener-registry arrays + emit helpers. RN has no built-in broadcast
// stream equivalent, and this keeps the API identical to the Dart version:
//   notificationStream  → onNotification(cb): unsubscribe
//   badgeStream         → onBadge(cb): unsubscribe
//   joinRequestStream   → onJoinRequest(cb): unsubscribe
//
// _handleBadgeUpdate is called from pushToStream, not from FCM directly —
// same as the Flutter version. Nothing here registers an FCM handler; the
// caller (auth-context or a bootstrap file) receives the message from
// @react-native-firebase/messaging and passes it to pushToStream().

import { getToken, onMessage } from 'firebase/messaging';
import { firebaseApp, getFirebaseMessaging } from '../firebase';
import { secureBrowserNotificationStorage } from '../query-persistence';

// Keep the same async-compatible storage contract as mobile. Private
// snapshots use encrypted IndexedDB; when it is unavailable, stay in memory
// rather than falling back to plaintext browser storage.
const notificationMemoryFallback = new Map<string, string>();
const mobileStorage = {
  async getItem(key: string): Promise<string | null> {
    try {
      const value = await secureBrowserNotificationStorage.getItem(key);
      if (value !== null) {
        notificationMemoryFallback.delete(key);
        return value;
      }
    } catch {
      // Continue with the volatile current-session copy.
    }
    return notificationMemoryFallback.get(key) ?? null;
  },
  async setItem(key: string, value: string): Promise<void> {
    try {
      await secureBrowserNotificationStorage.setItem(key, value);
      notificationMemoryFallback.delete(key);
    } catch {
      notificationMemoryFallback.set(key, value);
    }
  },
  async removeItem(key: string): Promise<void> {
    notificationMemoryFallback.delete(key);
    try {
      await secureBrowserNotificationStorage.removeItem(key);
    } catch {
      // The volatile copy is still cleared; no plaintext fallback is used.
    }
  },
};

const registeredFcmTokenKeys = new Set<string>();
const pendingFcmTokenRegistrations = new Map<string, Promise<boolean>>();

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || 'https://clash-api-m5mr.onrender.com/api').replace(/\/$/, '');

const NOTIFICATION_REQUEST_TIMEOUT_MS = 10_000;

async function fetchWithTimeout(url: string, init: NonNullable<Parameters<typeof fetch>[1]>) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), NOTIFICATION_REQUEST_TIMEOUT_MS);
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    } finally {
        clearTimeout(timeout);
    }
}

// ─── Storage keys (exact match to the Dart source) ─────────────────
const K_UNREAD_NOTIFICATIONS = 'unread_notifications';
const K_UNREAD_COUNT = 'unread_notification_count';
const K_UNREAD_COMMENT_COUNT = 'unread_comment_count';
const K_PENDING_JOIN_REQUESTS = 'pending_join_requests';
const K_PROCESSED_NOTIFICATION_IDS = 'processed_notification_ids';
const pendingNotificationIds = new Set<string>();

// Reconciliation is tied to the authenticated account. A response started by a
// previous session must not overwrite badges after logout or account switching.
let activeNotificationUserId: string | null = null;
let notificationSessionVersion = 0;

function setActiveNotificationUser(userId: string | null): void {
    const nextUserId = userId?.trim() || null;
    if (activeNotificationUserId === nextUserId) return;
    activeNotificationUserId = nextUserId;
    notificationSessionVersion += 1;
}


// ─── Listener registries (replace the three StreamControllers) ─────
type Listener = (event: Record<string, any>) => void;

const _notificationListeners = new Set<Listener>();
const _badgeListeners = new Set<Listener>();
const _joinRequestListeners = new Set<Listener>();

function emitNotification(event: Record<string, any>) {
    for (const cb of Array.from(_notificationListeners)) {
        try { cb(event); } catch (e) { console.warn('notification listener error', e); }
    }
}
function emitBadge(event: Record<string, any>) {
    for (const cb of Array.from(_badgeListeners)) {
        try { cb(event); } catch (e) { console.warn('badge listener error', e); }
    }
}
function emitJoinRequest(event: Record<string, any>) {
    for (const cb of Array.from(_joinRequestListeners)) {
        try { cb(event); } catch (e) { console.warn('join-request listener error', e); }
    }
}

// ─── storage helpers (async wrappers around mobileStorage) ─────────
async function readString(key: string): Promise<string | null> {
    try {
        const v = await mobileStorage.getItem(key);
        return v ?? null;
    } catch {
        return null;
    }
}
async function writeString(key: string, value: string): Promise<void> {
    try {
        await mobileStorage.setItem(key, value);
    } catch (e) {
        console.warn('mobileStorage.setItem failed', key, e);
    }
}
async function removeKey(key: string): Promise<void> {
    try {
        await mobileStorage.removeItem(key);
    } catch (e) {
        console.warn('mobileStorage.removeItem failed', key, e);
    }
}
async function readInt(key: string, fallback = 0): Promise<number> {
    const raw = await readString(key);
    if (raw == null) return fallback;
    const n = parseInt(raw, 10);
    return Number.isNaN(n) ? fallback : n;
}
async function writeInt(key: string, value: number): Promise<void> {
    await writeString(key, String(value));
}

// ═══════════════════════════════════════════════════════════════════
//  PUBLIC API
// ═══════════════════════════════════════════════════════════════════

export interface StoredNotification {
    id?: string;
    _id?: string | { $oid?: string };
    notification_type?: string;
    title?: string;
    body?: string;
    data?: unknown;
    is_read?: boolean;
}

export const NotificationService = {
    async clearLocalNotificationState(): Promise<void> {
        notificationMemoryFallback.clear();
        await Promise.all([
            removeKey(K_UNREAD_NOTIFICATIONS),
            removeKey(K_UNREAD_COUNT),
            removeKey(K_UNREAD_COMMENT_COUNT),
            removeKey(K_PENDING_JOIN_REQUESTS),
            removeKey(K_PROCESSED_NOTIFICATION_IDS),
        ]);
    },

    setActiveUser(userId: string | null): void {
        setActiveNotificationUser(userId);
    },

    // ─── Stream subscription helpers ────────────────────────────────
    onNotification(cb: Listener): () => void {
        _notificationListeners.add(cb);
        return () => _notificationListeners.delete(cb);
    },
    onBadge(cb: Listener): () => void {
        _badgeListeners.add(cb);
        return () => _badgeListeners.delete(cb);
    },
    onJoinRequest(cb: Listener): () => void {
        _joinRequestListeners.add(cb);
        return () => _joinRequestListeners.delete(cb);
    },

    // ─── pushToStream (called by the FCM handler) ───────────────────
    async pushToStream(payload: Record<string, any>): Promise<void> {
        if (await this._isDuplicatePush(payload)) return;
        emitNotification(payload);
        await this._handleBadgeUpdate(payload);
    },

    async _isDuplicatePush(payload: Record<string, any>): Promise<boolean> {
        const rawData = payload.data && typeof payload.data === 'object' ? payload.data : payload;
        const nested = typeof rawData.data === 'string' ? (() => {
            try {
                const parsed: unknown = JSON.parse(rawData.data);
                return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
            } catch {
                return {};
            }
        })() : {};
        const data = { ...rawData, ...nested };
        const messageId = [payload.messageId, payload.message_id, data.notification_id, data.event_id]
            .find((value): value is string => typeof value === 'string' && value.length > 0);
        if (!messageId) return false;
        if (pendingNotificationIds.has(messageId)) return true;
        pendingNotificationIds.add(messageId);
        try {
            const raw = await readString(K_PROCESSED_NOTIFICATION_IDS);
            let ids: string[] = [];
            if (raw) {
                try {
                    const parsed: unknown = JSON.parse(raw);
                    if (Array.isArray(parsed)) ids = parsed.filter((value): value is string => typeof value === 'string');
                } catch {
                    ids = [];
                }
            }
            if (ids.includes(messageId)) return true;
            ids.push(messageId);
            if (ids.length > 500) ids = ids.slice(-500);
            await writeString(K_PROCESSED_NOTIFICATION_IDS, JSON.stringify(ids));
            return false;
        } finally {
            pendingNotificationIds.delete(messageId);
        }
    },

    // ─── _handleBadgeUpdate ─────────────────────────────────────────
    async _handleBadgeUpdate(payload: Record<string, any>): Promise<void> {
        try {
            const rawData =
                (payload['data'] as Record<string, any> | undefined) ?? payload;

            let data: Record<string, any> = rawData;
            const nested = rawData['data'];
            if (typeof nested === 'string' && nested.length > 0) {
                try {
                    const decoded = JSON.parse(nested);
                    if (decoded && typeof decoded === 'object') {
                        data = { ...rawData, ...decoded };
                    }
                } catch (e) {
                    console.warn('[NotificationService] ⚠️ nested data decode failed', e);
                }
            }

            const notificationType =
                (data['notificationType'] as string | undefined) ??
                (data['type'] as string | undefined);
            const fixtureId = data['fixture_id'] as string | undefined;

            if (!notificationType) {
                console.warn('[NotificationService] ⚠️ Missing notificationType');
                return;
            }

            // ── join_request ────────────────────────────────────────────
            if (notificationType === 'join_request') {
                const channelId = data['channel_id'] as string | undefined;
                const channelName = data['channel_name'] as string | undefined;
                const userId = data['user_id'] as string | undefined;
                const username = data['username'] as string | undefined;
                const requestId = data['request_id'] as string | undefined;

                console.log(
                    `[NotificationService] 📥 Join request from ${username} for channel ${channelName}`,
                );

                await this._savePendingJoinRequest({
                    channelId: channelId ?? '',
                    channelName: channelName ?? 'Unknown Channel',
                    userId: userId ?? '',
                    username: username ?? 'Unknown User',
                    requestId: requestId ?? '',
                    timestamp: Date.now(),
                });

                emitJoinRequest({
                    type: 'join_request',
                    channel_id: channelId,
                    channel_name: channelName,
                    user_id: userId,
                    username,
                    request_id: requestId,
                    timestamp: Date.now(),
                });

                const newCount = await this._incrementUnreadCount();
                emitBadge({
                    type: 'notification_badge_update',
                    join_request: true,
                    total_unread_notifications: newCount,
                });
                return;
            }

            // ── join_approved ───────────────────────────────────────────
            if (notificationType === 'join_approved') {
                const channelId = data['channel_id'] as string | undefined;
                const channelName = data['channel_name'] as string | undefined;
                const action = data['action'] as string | undefined;

                console.log(`[NotificationService] ✅ Join approved for channel ${channelName}`);

                if (channelId) await this._removePendingJoinRequest(channelId);

                emitBadge({
                    type: 'join_approved',
                    channel_id: channelId,
                    channel_name: channelName,
                    action,
                    timestamp: Date.now(),
                });
                emitNotification({
                    type: 'join_approved',
                    title: '✅ Request Approved!',
                    body: `You have been added to "${channelName}" 🎉`,
                    data,
                    timestamp: new Date().toISOString(),
                });
                return;
            }

            // ── join_rejected ───────────────────────────────────────────
            if (notificationType === 'join_rejected') {
                const channelId = data['channel_id'] as string | undefined;
                const channelName = data['channel_name'] as string | undefined;

                console.log(`[NotificationService] ❌ Join rejected for channel ${channelName}`);

                if (channelId) await this._removePendingJoinRequest(channelId);

                emitBadge({
                    type: 'join_rejected',
                    channel_id: channelId,
                    channel_name: channelName,
                    timestamp: Date.now(),
                });
                emitNotification({
                    type: 'join_rejected',
                    title: '❌ Request Declined',
                    body: `Your request to join "${channelName}" was declined`,
                    data,
                    timestamp: new Date().toISOString(),
                });
                return;
            }

            // ── Rust dot-separated vote/pledge/bet types ────────────────
            if (
                notificationType === 'vote.cast' ||
                notificationType === 'pledge.create' ||
                notificationType === 'bet.matched' ||
                notificationType === 'bet.settled' ||
                notificationType === 'poke.create' ||
                notificationType === 'poke.matched' ||
                notificationType === 'poke.settled' ||
                notificationType === 'chat.message'
            ) {
                if (!fixtureId) {
                    console.warn(`[NotificationService] ⚠️ Missing fixture_id for ${notificationType}`);
                    return;
                }
                await this._saveUnreadNotification(fixtureId, notificationType, data);
                const newCommentCount = await this._incrementUnreadCommentCount();
                emitBadge({
                    type: 'comment_badge_update',
                    fixture_id: fixtureId,
                    has_unread: true,
                    total_unread_comments: newCommentCount,
                    notification_type: notificationType,
                    timestamp: Date.now(),
                });
                return;
            }

            // ── vote_supporter / vote_rival / fixture_comment ───────────
            const isVote =
                notificationType === 'vote_supporter' ||
                notificationType === 'vote_rival';
            const isComment =
                notificationType === 'fixture_comment' ||
                notificationType === 'fixture_comment_push';

            if (isVote || isComment) {
                if (!fixtureId) {
                    console.warn('[NotificationService] ⚠️ Missing fixture_id for vote/comment notification');
                    return;
                }
                await this._saveUnreadNotification(fixtureId, notificationType, data);
                const newCommentCount = await this._incrementUnreadCommentCount();
                emitBadge({
                    type: 'comment_badge_update',
                    fixture_id: fixtureId,
                    has_unread: true,
                    total_unread_comments: newCommentCount,
                    notification_type: notificationType,
                    timestamp: Date.now(),
                });
            }

            // ── comrade_added ───────────────────────────────────────────
            if (notificationType === 'comrade_added') {
                const newCount = await this._incrementUnreadCount();
                emitBadge({
                    type: 'notification_badge_update',
                    comrade_added: true,
                    total_unread_notifications: newCount,
                });
            }

            // ── like / post_comment ─────────────────────────────────────
            if (notificationType === 'like' || notificationType === 'post_comment') {
                const newCount = await this._incrementUnreadCount();
                emitBadge({
                    type: 'notification_badge_update',
                    notification_type: notificationType,
                    total_unread_notifications: newCount,
                });
            }
        } catch (e) {
            console.warn('[NotificationService] ❌ Badge update error:', e);
        }
    },

    // ─── reconcileFromServer ────────────────────────────────────────
    async reconcileFromServer(opts: {
        userId: string;
        authToken?: string;
        adminChannelIds?: string[];
    }): Promise<void> {
        const { userId, authToken, adminChannelIds = [] } = opts;
        const sessionVersion = notificationSessionVersion;
        if (activeNotificationUserId !== userId) return;
        try {
            console.log(`[NotificationService] 🔄 Reconciling with server for ${userId}`);

            const headers: Record<string, string> = {
                'Content-Type': 'application/json',
            };
            if (authToken) headers['Authorization'] = `Bearer ${authToken}`;

            const [unreadSummary, truePendingCount] = await Promise.all([
                this._fetchUnreadSummary(userId, headers),
                this._fetchTruePendingJoinCount(adminChannelIds, headers),
            ]);

            // Both requests may complete after a logout or account switch.
            if (sessionVersion !== notificationSessionVersion || activeNotificationUserId !== userId) return;

            if (unreadSummary) {
                await writeInt(K_UNREAD_COUNT, unreadSummary.notifications ?? 0);
                await writeInt(K_UNREAD_COMMENT_COUNT, unreadSummary.comments ?? 0);
                if (sessionVersion !== notificationSessionVersion || activeNotificationUserId !== userId) return;
                emitBadge({
                    type: 'notification_badge_update',
                    total_unread_notifications: unreadSummary.notifications ?? 0,
                });
                emitBadge({
                    type: 'comment_badge_update',
                    total_unread_comments: unreadSummary.comments ?? 0,
                });
                console.log(
                    `[NotificationService] ✅ Reconciled: notifications=${unreadSummary.notifications}, comments=${unreadSummary.comments}`,
                );
            } else {
                console.log('[NotificationService] ⏭️ Skipped notification reconcile');
            }

            if (truePendingCount != null) {
                emitBadge({
                    type: 'pending_join_count_sync',
                    total_pending_joins: truePendingCount,
                });
                console.log(`[NotificationService] ✅ Reconciled pending joins: ${truePendingCount}`);
            }
        } catch (e) {
            console.warn('[NotificationService] ❌ reconcileFromServer error:', e);
        }
    },

    async _fetchUnreadSummary(
        userId: string,
        headers: Record<string, string>,
    ): Promise<{ notifications: number; comments: number } | null> {
        try {
            const res = await fetch(
                `${API_BASE_URL}/notifications/unread-summary/${userId}`,
                { headers },
            );
            if (res.status === 200) {
                const data = await res.json();
                return {
                    notifications: Number(data?.notifications ?? 0),
                    comments: Number(data?.comments ?? 0),
                };
            }
            console.warn(`[NotificationService] ⚠️ unread-summary failed: ${res.status}`);
            return null;
        } catch (e) {
            console.warn('[NotificationService] ❌ _fetchUnreadSummary error:', e);
            return null;
        }
    },

    async _fetchTruePendingJoinCount(
        adminChannelIds: string[],
        headers: Record<string, string>,
    ): Promise<number | null> {
        if (adminChannelIds.length === 0) return 0;
        try {
            let total = 0;
            for (const channelId of adminChannelIds) {
                const res = await fetch(
                    `${API_BASE_URL}/channels/${channelId}/pending-requests`,
                    { headers },
                );
                if (res.status === 200) {
                    const data = await res.json();
                    const requests = Array.isArray(data?.pending_requests)
                        ? data.pending_requests
                        : [];
                    total += requests.length;
                }
            }
            return total;
        } catch (e) {
            console.warn('[NotificationService] ❌ _fetchTruePendingJoinCount error:', e);
            return null;
        }
    },

    // ─── Pending join requests ──────────────────────────────────────
    async _savePendingJoinRequest(args: {
        channelId: string;
        channelName: string;
        userId: string;
        username: string;
        requestId: string;
        timestamp: number;
    }): Promise<void> {
        try {
            const raw = await readString(K_PENDING_JOIN_REQUESTS);
            const pendingRequests: any[] = raw ? JSON.parse(raw) : [];

            const exists = pendingRequests.some(
                (r) => r.channel_id === args.channelId && r.user_id === args.userId,
            );
            if (exists) return;

            pendingRequests.push({
                channel_id: args.channelId,
                channel_name: args.channelName,
                user_id: args.userId,
                username: args.username,
                request_id: args.requestId,
                timestamp: args.timestamp,
                status: 'pending',
            });
            await writeString(K_PENDING_JOIN_REQUESTS, JSON.stringify(pendingRequests));
            console.log(
                `[NotificationService] 💾 Saved pending join request for ${args.username} -> ${args.channelName}`,
            );
        } catch (e) {
            console.warn('[NotificationService] ❌ Save pending request error:', e);
        }
    },

    async getPendingJoinRequests(): Promise<Record<string, unknown>[]> {
        try {
            const raw = await readString(K_PENDING_JOIN_REQUESTS);
            if (!raw) return [];
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
        } catch (e) {
            console.warn('[NotificationService] ❌ Get pending requests error:', e);
            return [];
        }
    },

    async getPendingRequestsForChannel(channelId: string): Promise<Record<string, unknown>[]> {
        const all = await this.getPendingJoinRequests();
        return all.filter((r) => r.channel_id === channelId);
    },

    async _removePendingJoinRequest(channelId: string): Promise<void> {
        try {
            const raw = await readString(K_PENDING_JOIN_REQUESTS);
            if (!raw) return;
            const pending: any[] = JSON.parse(raw);
            const next = pending.filter((r) => r.channel_id !== channelId);
            await writeString(K_PENDING_JOIN_REQUESTS, JSON.stringify(next));
            console.log(`[NotificationService] 🗑️ Removed pending request for channel ${channelId}`);
        } catch (e) {
            console.warn('[NotificationService] ❌ Remove pending request error:', e);
        }
    },

    async removePendingRequestById(requestId: string): Promise<void> {
        try {
            const raw = await readString(K_PENDING_JOIN_REQUESTS);
            if (!raw) return;
            const pending: any[] = JSON.parse(raw);
            const next = pending.filter((r) => r.request_id !== requestId);
            await writeString(K_PENDING_JOIN_REQUESTS, JSON.stringify(next));
            console.log(`[NotificationService] 🗑️ Removed pending request ${requestId}`);
        } catch (e) {
            console.warn('[NotificationService] ❌ Remove pending request error:', e);
        }
    },

    async hasPendingRequest(args: {
        channelId: string;
        userId: string;
    }): Promise<boolean> {
        const requests = await this.getPendingJoinRequests();
        return requests.some(
            (r) => r.channel_id === args.channelId && r.user_id === args.userId,
        );
    },

    async clearAllPendingRequests(): Promise<void> {
        try {
            await removeKey(K_PENDING_JOIN_REQUESTS);
            console.log('[NotificationService] 🗑️ Cleared all pending requests');
        } catch (e) {
            console.warn('[NotificationService] ❌ Clear pending requests error:', e);
        }
    },

    // ─── Unread notification storage ────────────────────────────────
    async _saveUnreadNotification(
        fixtureId: string,
        notificationType: string,
        data: Record<string, any>,
    ): Promise<void> {
        try {
            const raw = await readString(K_UNREAD_NOTIFICATIONS);
            const unreadMap: Record<string, any> = raw ? JSON.parse(raw) : {};

            if (!unreadMap[fixtureId]) {
                unreadMap[fixtureId] = {
                    has_unread: true,
                    types: [],
                    last_notification_time: Date.now(),
                    notification_data: [],
                };
            }

            const fixtureData = unreadMap[fixtureId];
            fixtureData.has_unread = true;
            const previousCount = typeof fixtureData.unread_count === 'number'
                ? fixtureData.unread_count
                : Array.isArray(fixtureData.notification_data)
                    ? fixtureData.notification_data.length
                    : 0;
            fixtureData.unread_count = Math.max(0, Math.trunc(previousCount)) + 1;
            const types: string[] = Array.isArray(fixtureData.types)
                ? fixtureData.types
                : [];
            if (!types.includes(notificationType)) types.push(notificationType);
            fixtureData.types = types;

            fixtureData.last_notification_time = Date.now();

            let notifications: any[] = Array.isArray(fixtureData.notification_data)
                ? fixtureData.notification_data
                : [];
            notifications.unshift({
                type: notificationType,
                title: data?.title ?? '',
                body: data?.body ?? '',
                timestamp: Date.now(),
                data,
            });
            if (notifications.length > 10) notifications = notifications.slice(0, 10);
            fixtureData.notification_data = notifications;

            await writeString(K_UNREAD_NOTIFICATIONS, JSON.stringify(unreadMap));
        } catch (e) {
            console.warn('[NotificationService] ❌ Save unread error:', e);
        }
    },

    async hasUnreadForFixture(fixtureId: string): Promise<boolean> {
        try {
            const raw = await readString(K_UNREAD_NOTIFICATIONS);
            if (!raw) return false;
            const map = JSON.parse(raw);
            return map?.[fixtureId]?.has_unread === true;
        } catch {
            return false;
        }
    },

    async getUnreadCountForFixture(fixtureId: string): Promise<number> {
        try {
            const raw = await readString(K_UNREAD_NOTIFICATIONS);
            if (!raw) return 0;
            const map = JSON.parse(raw);
            const data = map?.[fixtureId];
            if (data?.has_unread !== true) return 0;
            const list = Array.isArray(data.notification_data)
                ? data.notification_data
                : [];
            const unreadCount = Number(data.unread_count);
            return Number.isFinite(unreadCount) && unreadCount >= 0
                ? Math.trunc(unreadCount)
                : list.length;
        } catch {
            return 0;
        }
    },

    async getAllUnreadData(): Promise<Record<string, Record<string, any>>> {
        try {
            const raw = await readString(K_UNREAD_NOTIFICATIONS);
            if (!raw) return {};
            const map = JSON.parse(raw);
            const result: Record<string, Record<string, any>> = {};
            for (const [fixtureId, data] of Object.entries<any>(map)) {
                if (data?.has_unread === true) {
                    const list = Array.isArray(data.notification_data)
                        ? data.notification_data
                        : [];
                    const unreadCount = Number(data.unread_count);
                    result[fixtureId] = {
                        count: Number.isFinite(unreadCount) && unreadCount >= 0
                            ? Math.trunc(unreadCount)
                            : list.length,
                        has_unread: true,
                        types: data.types ?? [],
                        last_notification_time: data.last_notification_time,
                        latest_notification: list.length > 0 ? list[0] : null,
                    };
                }
            }
            console.log(`[NotificationService] 📊 Loaded unread data for ${Object.keys(result).length} fixtures`);
            return result;
        } catch (e) {
            console.warn('[NotificationService] ❌ getAllUnreadData error:', e);
            return {};
        }
    },

    async getAllUnreadFixtures(): Promise<string[]> {
        try {
            const raw = await readString(K_UNREAD_NOTIFICATIONS);
            if (!raw) return [];
            const map = JSON.parse(raw);
            const result: string[] = [];
            for (const [fixtureId, data] of Object.entries<any>(map)) {
                if (data?.has_unread === true) result.push(fixtureId);
            }
            return result;
        } catch {
            return [];
        }
    },

    async getAllUnreadFixturesWithDetails(): Promise<Record<string, any>> {
        try {
            const raw = await readString(K_UNREAD_NOTIFICATIONS);
            if (!raw) return {};
            const map = JSON.parse(raw);
            const result: Record<string, any> = {};
            for (const [fixtureId, data] of Object.entries<any>(map)) {
                if (data?.has_unread === true) {
                    const list = Array.isArray(data.notification_data)
                        ? data.notification_data
                        : [];
                    result[fixtureId] = {
                        has_unread: true,
                        types: data.types ?? [],
                        last_notification_time: data.last_notification_time,
                        latest_notification: list.length > 0 ? list[0] : null,
                        notification_count: list.length,
                    };
                }
            }
            return result;
        } catch {
            return {};
        }
    },

    async markFixtureAsRead(fixtureId: string): Promise<void> {
        try {
            const raw = await readString(K_UNREAD_NOTIFICATIONS);
            if (!raw) return;
            const map = JSON.parse(raw);
            if (!map[fixtureId]) return;

            const fixtureData = map[fixtureId];
            const storedCount = Number(fixtureData.unread_count);
            const count = Number.isFinite(storedCount) && storedCount >= 0
                ? Math.trunc(storedCount)
                : Array.isArray(fixtureData.notification_data)
                    ? fixtureData.notification_data.length
                    : 0;

            fixtureData.has_unread = false;
            fixtureData.unread_count = 0;
            fixtureData.types = [];
            fixtureData.notification_data = [];
            await writeString(K_UNREAD_NOTIFICATIONS, JSON.stringify(map));

            const currentTotal = await readInt(K_UNREAD_COMMENT_COUNT, 0);
            const nextTotal = Math.max(0, currentTotal - count);
            await writeInt(K_UNREAD_COMMENT_COUNT, nextTotal);
            emitBadge({
                type: 'comment_badge_cleared',
                fixture_id: fixtureId,
                total_unread_comments: nextTotal,
            });
            console.log(`[NotificationService] ✅ Marked fixture ${fixtureId} as read (cleared ${count})`);
        } catch (e) {
            console.warn('[NotificationService] ❌ Mark read error:', e);
        }
    },

    async markAllCommentsAsRead(): Promise<void> {
        try {
            await removeKey(K_UNREAD_NOTIFICATIONS);
            await writeInt(K_UNREAD_COMMENT_COUNT, 0);
            emitBadge({ type: 'comment_badge_cleared_all', total_unread_comments: 0 });
            console.log('[NotificationService] ✅ Marked all comment notifications as read');
        } catch (e) {
            console.warn('[NotificationService] ❌ Mark all comments read error:', e);
        }
    },

    async markAllNotificationsAsRead(): Promise<void> {
        try {
            await writeInt(K_UNREAD_COUNT, 0);
            emitBadge({ type: 'notification_badge_cleared_all', total_unread_notifications: 0 });
            console.log('[NotificationService] ✅ Marked all notifications as read');
        } catch (e) {
            console.warn('[NotificationService] ❌ Mark all notifications read error:', e);
        }
    },

    async _getUnreadCommentCount(): Promise<number> {
        return readInt(K_UNREAD_COMMENT_COUNT, 0);
    },
    async getTotalUnreadCommentCount(): Promise<number> {
        return this._getUnreadCommentCount();
    },
    async _getUnreadCount(): Promise<number> {
        return readInt(K_UNREAD_COUNT, 0);
    },
    async getTotalUnreadNotificationCount(): Promise<number> {
        return this._getUnreadCount();
    },

    async _incrementUnreadCommentCount(): Promise<number> {
        const current = await readInt(K_UNREAD_COMMENT_COUNT, 0);
        const next = current + 1;
        await writeInt(K_UNREAD_COMMENT_COUNT, next);
        return next;
    },
    async _decrementUnreadCommentCount(): Promise<number> {
        const current = await readInt(K_UNREAD_COMMENT_COUNT, 0);
        const next = current > 0 ? current - 1 : 0;
        await writeInt(K_UNREAD_COMMENT_COUNT, next);
        return next;
    },
    async _incrementUnreadCount(): Promise<number> {
        const current = await readInt(K_UNREAD_COUNT, 0);
        const next = current + 1;
        await writeInt(K_UNREAD_COUNT, next);
        return next;
    },
    async _decrementUnreadCount(): Promise<number> {
        const current = await readInt(K_UNREAD_COUNT, 0);
        const next = current > 0 ? current - 1 : 0;
        await writeInt(K_UNREAD_COUNT, next);
        return next;
    },

    async markFixtureAsUnread(
        fixtureId: string,
        notificationType: string,
        data: Record<string, any>,
    ): Promise<void> {
        await this._saveUnreadNotification(fixtureId, notificationType, data);
        await this._incrementUnreadCommentCount();
    },

    async clearUnreadForFixture(fixtureId: string): Promise<void> {
        try {
            const raw = await readString(K_UNREAD_NOTIFICATIONS);
            if (!raw) return;
            const map = JSON.parse(raw);
            if (!map[fixtureId]) return;
            const count = typeof map[fixtureId].unread_count === 'number'
                ? Math.max(0, Math.trunc(map[fixtureId].unread_count))
                : Array.isArray(map[fixtureId].notification_data)
                    ? map[fixtureId].notification_data.length
                    : 0;
            delete map[fixtureId];
            await writeString(K_UNREAD_NOTIFICATIONS, JSON.stringify(map));
            const totalUnread = await readInt(K_UNREAD_COMMENT_COUNT, 0);
            await writeInt(K_UNREAD_COMMENT_COUNT, Math.max(0, totalUnread - count));
            console.log(`[NotificationService] ✅ Cleared all unread for fixture ${fixtureId}`);
        } catch (e) {
            console.warn('[NotificationService] ❌ Clear unread error:', e);
        }
    },

    // ─── Token registration ─────────────────────────────────────────
    async registerToken(args: {
        userId: string;
        fcmToken: string;
        platform: string;
        authToken?: string;
    }): Promise<boolean> {
        const { userId, fcmToken, platform, authToken } = args;
        const key = `${userId}:${fcmToken}`;
        if (activeNotificationUserId !== userId) return false;
        if (registeredFcmTokenKeys.has(key)) return true;
        const pending = pendingFcmTokenRegistrations.get(key);
        if (pending) return pending;

        const registration = (async () => {
            try {
                const response = await fetchWithTimeout(`${API_BASE_URL}/notifications/register-token`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
                    },
                    body: JSON.stringify({ user_id: userId, fcm_token: fcmToken, platform }),
                });
                if (!response.ok) return false;
                const result: unknown = await response.json();
                const success = Boolean(result && typeof result === 'object'
                    && (result as { success?: unknown }).success === true);
                if (success && activeNotificationUserId === userId) {
                    registeredFcmTokenKeys.add(key);
                    return true;
                }
                if (success) {
                    // A request may finish after logout/account switching. Remove
                    // the old owner's row without touching a new account's token.
                    await fetchWithTimeout(`${API_BASE_URL}/notifications/unregister-token`, {
                        method: 'DELETE',
                        headers: {
                            'Content-Type': 'application/json',
                            ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
                        },
                        body: JSON.stringify({ user_id: userId, fcm_token: fcmToken }),
                    }).catch(() => undefined);
                }
                return false;
            } catch (error) {
                console.warn('[NotificationService] Token registration failed', error);
                return false;
            }
        })();
        pendingFcmTokenRegistrations.set(key, registration);
        try {
            return await registration;
        } finally {
            pendingFcmTokenRegistrations.delete(key);
        }
    },

    async unregisterToken(args: {
        userId: string;
        fcmToken: string;
        authToken?: string;
    }): Promise<void> {
        const key = `${args.userId}:${args.fcmToken}`;
        try {
            // If registration is still in flight, let it settle before DELETE;
            // otherwise its late success could resurrect a token after logout.
            const pending = pendingFcmTokenRegistrations.get(key);
            if (pending) await pending.catch(() => false);
            await fetchWithTimeout(`${API_BASE_URL}/notifications/unregister-token`, {
                method: 'DELETE',
                headers: {
                    'Content-Type': 'application/json',
                    ...(args.authToken ? { Authorization: `Bearer ${args.authToken}` } : {}),
                },
                body: JSON.stringify({ user_id: args.userId, fcm_token: args.fcmToken }),
            });
        } catch (error) {
            console.warn('[NotificationService] Token unregistration skipped', error);
        } finally {
            // Force a future authenticated session to verify registration again,
            // even when the network failed during logout.
            registeredFcmTokenKeys.delete(key);
        }
    },

    // ─── sendNotification ───────────────────────────────────────────
    async sendNotification(args: {
        userId: string;
        notificationType: string;
        title: string;
        body: string;
        data: Record<string, any>;
    }): Promise<boolean> {
        const { userId, notificationType, title, body, data } = args;
        try {
            console.log(`[NotificationService] 📤 Sending "${notificationType}" to ${userId}`);
            const res = await fetch(`${API_BASE_URL}/notifications/send`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    user_id: userId,
                    notification_type: notificationType,
                    title,
                    body,
                    data,
                }),
            });
            return res.status === 200;
        } catch (e) {
            console.warn('[NotificationService] ❌ sendNotification error:', e);
            return false;
        }
    },

    // Durable server inbox: push delivery is best-effort; this endpoint
    // provides the persisted notification history across devices.
    async getUserNotifications(userId: string, authToken?: string): Promise<StoredNotification[]> {
        try {
            const response = await fetchWithTimeout(
                `${API_BASE_URL}/notifications/user/${encodeURIComponent(userId)}`,
                {
                    method: 'GET',
                    headers: {
                        'Content-Type': 'application/json',
                        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
                    },
                },
            );
            if (!response.ok) return [];
            const payload: unknown = await response.json();
            if (!Array.isArray(payload)) return [];
            return payload.filter((item): item is StoredNotification =>
                item !== null && typeof item === 'object'
            );
        } catch (error) {
            console.warn('[NotificationService] Inbox fetch failed:', error);
            return [];
        }
    },

    // ─── markAsRead (server sync) ───────────────────────────────────
    async markAsRead(args: {
        userId: string;
        authToken?: string;
        notificationIds?: string[];
        fixtureId?: string;
        channelId?: string;
    }): Promise<boolean> {
        try {
            const body: Record<string, any> = { user_id: args.userId };
            if (args.notificationIds) body.notification_ids = args.notificationIds;
            if (args.fixtureId) body.fixture_id = args.fixtureId;
            if (args.channelId) body.channel_id = args.channelId;
            const response = await fetch(`${API_BASE_URL}/notifications/mark-read`, {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/json',
                    ...(args.authToken ? { Authorization: `Bearer ${args.authToken}` } : {}),
                },
                body: JSON.stringify(body),
            });
            if (!response.ok) {
                console.warn('[NotificationService] markAsRead failed:', response.status);
                return false;
            }
            return true;
        } catch (e) {
            console.warn('[NotificationService] ❌ markAsRead error:', e);
            return false;
        }
    },

    // ─── comrade notifications ──────────────────────────────────────
    handleComradeNotification(data: Record<string, any>): void {
        const type = data?.type ?? '';
        if (type !== 'comrade_added') return;

        const username = data?.username ?? 'Someone';
        emitNotification({
            type: 'comrade_added',
            title: 'New Comrade! 🎉',
            body: `${username} added you as a comrade`,
            data,
            timestamp: new Date().toISOString(),
        });
        void this._incrementUnreadCount().then((newCount) => {
            emitBadge({
                type: 'notification_badge_update',
                comrade_added: true,
                total_unread_notifications: newCount,
            });
        });
    },

    async notifyComradeAdded(args: {
        userId: string;
        comradeUsername: string;
        authToken: string;
    }): Promise<boolean> {
        return this.sendNotification({
            userId: args.userId,
            notificationType: 'comrade_added',
            title: 'New Comrade! 🎉',
            body: `${args.comradeUsername} added you as a comrade`,
            data: {
                type: 'comrade_added',
                timestamp: new Date().toISOString(),
            },
        });
    },

    // ─── preferences ────────────────────────────────────────────────
    async getNotificationPreferences(
        userId: string,
        authToken?: string,
    ): Promise<{ vote_alerts: boolean; like_alerts: boolean; comment_alerts: boolean; message_alerts: boolean; mention_alerts: boolean; reply_alerts: boolean; reaction_alerts: boolean; push_enabled: boolean; show_preview: boolean; sound_enabled: boolean }> {
        const defaults = {
            vote_alerts: true,
            like_alerts: true,
            comment_alerts: true,
            message_alerts: true,
            mention_alerts: true,
            reply_alerts: true,
            reaction_alerts: true,
            push_enabled: true,
            show_preview: true,
            sound_enabled: true,
        };
        try {
            const res = await fetch(
                `${API_BASE_URL}/notifications/preferences/${userId}`,
                { headers: authToken ? { Authorization: `Bearer ${authToken}` } : {} },
            );
            if (res.status === 200) {
                const data = await res.json();
                return {
                    vote_alerts: data?.vote_alerts ?? true,
                    like_alerts: data?.like_alerts ?? true,
                    comment_alerts: data?.comment_alerts ?? true,
                    message_alerts: data?.message_alerts ?? true,
                    mention_alerts: data?.mention_alerts ?? true,
                    reply_alerts: data?.reply_alerts ?? true,
                    reaction_alerts: data?.reaction_alerts ?? true,
                    push_enabled: data?.push_enabled ?? true,
                    show_preview: data?.show_preview ?? true,
                    sound_enabled: data?.sound_enabled ?? true,
                };
            }
        } catch (e) {
            console.warn('[NotificationService] ❌ getPreferences error:', e);
        }
        return defaults;
    },

    async updateNotificationPreferences(args: {
        userId: string;
        voteAlerts: boolean;
        likeAlerts: boolean;
        commentAlerts: boolean;
        messageAlerts?: boolean;
        mentionAlerts?: boolean;
        replyAlerts?: boolean;
        reactionAlerts?: boolean;
        pushEnabled?: boolean;
        showPreview?: boolean;
        soundEnabled?: boolean;
        authToken?: string;
    }): Promise<boolean> {
        const { userId, voteAlerts, likeAlerts, commentAlerts, messageAlerts = true, mentionAlerts = true, replyAlerts = true, reactionAlerts = true, pushEnabled = true, showPreview = true, soundEnabled = true, authToken } = args;
        try {
            const res = await fetch(`${API_BASE_URL}/notifications/preferences`, {
                method: 'PUT',
                headers: {
                    'Content-Type': 'application/json',
                    ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
                },
                body: JSON.stringify({
                    user_id: userId,
                    vote_alerts: voteAlerts,
                    like_alerts: likeAlerts,
                    comment_alerts: commentAlerts,
                    ...(args.messageAlerts !== undefined ? { message_alerts: args.messageAlerts } : {}),
                    ...(args.mentionAlerts !== undefined ? { mention_alerts: args.mentionAlerts } : {}),
                    ...(args.replyAlerts !== undefined ? { reply_alerts: args.replyAlerts } : {}),
                    ...(args.reactionAlerts !== undefined ? { reaction_alerts: args.reactionAlerts } : {}),
                    ...(args.pushEnabled !== undefined ? { push_enabled: args.pushEnabled } : {}),
                    ...(args.showPreview !== undefined ? { show_preview: args.showPreview } : {}),
                    ...(args.soundEnabled !== undefined ? { sound_enabled: args.soundEnabled } : {}),
                }),
            });
            return res.status === 200;
        } catch (e) {
            console.warn('[NotificationService] ❌ updatePreferences error:', e);
            return false;
        }
    },

    // ─── initial badge counts ───────────────────────────────────────
    async loadInitialBadgeCounts(): Promise<{ unread_comments: number; unread_notifications: number }> {
        const unread_comments = await readInt(K_UNREAD_COMMENT_COUNT, 0);
        const unread_notifications = await readInt(K_UNREAD_COUNT, 0);
        return { unread_comments, unread_notifications };
    },

    async getTotalUnreadCount(): Promise<number> {
        return this._getUnreadCount();
    },

    // ─── permission status ──────────────────────────────────────────
    // Dart returns 'granted' | 'denied' | 'default' on web, 'unsupported'
    // elsewhere. On RN the equivalent is a native module call
    // (@react-native-firebase/messaging's requestPermission / hasPermission).
    // Not ported here — the caller handles permission prompts directly.
    getPermissionStatus(): 'unsupported' {
        return 'unsupported';
    },

    // ─── cleanup ────────────────────────────────────────────────────
    dispose(): void {
        _notificationListeners.clear();
        _badgeListeners.clear();
        _joinRequestListeners.clear();
    },
};

export default NotificationService;

// Web FCM permission/token and foreground message helpers.
export type ForegroundNotice = { title: string; body: string; messageId?: string; data?: Record<string, string> };

export async function requestWebPushToken(): Promise<string | null> {
  if (!('Notification' in window) || !('serviceWorker' in navigator) || !firebaseApp) return null;
  if (Notification.permission === 'denied') return null;
  const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (permission !== 'granted') return null;
  const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY as string | undefined;
  if (!vapidKey) throw new Error('VITE_FIREBASE_VAPID_KEY is not configured');
  const messaging = await getFirebaseMessaging();
  if (!messaging) return null;
  const registration = await navigator.serviceWorker.register('/firebase-messaging-sw.js');
  return getToken(messaging, { vapidKey, serviceWorkerRegistration: registration });
}

export async function getExistingWebPushToken(): Promise<string | null> {
  if (typeof window === 'undefined' || !('Notification' in window) || !('serviceWorker' in navigator)
    || Notification.permission !== 'granted' || !firebaseApp) return null;
  const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY as string | undefined;
  if (!vapidKey) return null;
  const registration = await navigator.serviceWorker.getRegistration('/');
  if (!registration) return null;
  const messaging = await getFirebaseMessaging();
  if (!messaging) return null;
  try {
    return await getToken(messaging, { vapidKey, serviceWorkerRegistration: registration });
  } catch {
    return null;
  }
}

export async function listenForForegroundMessages(onNotice: (notice: ForegroundNotice) => void) {
  const messaging = await getFirebaseMessaging();
  if (!messaging) return () => undefined;
  return onMessage(messaging, (payload) => onNotice({
    messageId: payload.messageId,
    title: payload.notification?.title ?? 'Funspot',
    body: payload.notification?.body ?? '',
    data: payload.data as Record<string, string> | undefined,
  }));
}
