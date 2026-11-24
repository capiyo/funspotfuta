// use-channel-chat.tsx
//
// Chat state for a channel (+ optional fixture). Owns:
//   - message history (REST) merged with commentary (REST + WS)
//   - live chat via webSocketService ('chat.message')
//   - live match state, seeded from the fixture then driven by WS events
//   - live vote state + voters list
//   - typing indicator (incoming + outgoing `sendTyping`)
//   - optimistic send; tempId replaced when the server echoes it back
//   - optimistic image/video uploads ('uploading...' placeholder → media URL → WS send)
//   - markRead
//   - leaveChannelFixtureRoom on unmount
//
// Delivery itself lives in ./send-channel-message so other screens
// (e.g. the Arena match card comment box) send with the exact same payload.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { capCachedMessages, queryKeys } from '../queries/queryKeys';
import { webSocketService } from './websocket-service';
import {
    sendChannelMessage,
    type SendPayloadExtras,
} from './send-channel-messages';
import {
    type ChatMessage,
    chatMessageFromJson,
    chatMessageCommentary,
} from '../types/chat-message';

export type { SendPayloadExtras };

const API_BASE_URL = 'https://clash-api-m5mr.onrender.com/api';
const UPLOADING = 'uploading...';

// ── Params ──────────────────────────────────────────────────────────

interface MatchSeed {
    status?: string | null;
    homeScore?: number;
    awayScore?: number;
    timeElapsed?: number;
    isLive?: boolean;
}

interface Params {
    channelId: string | null;
    fixtureId?: string | null;
    userId?: string | null;
    username?: string | null;
    authToken?: string | null;
    /** Status of the fixture at open time; decides history vs live commentary. */
    fixtureStatus?: string | null;
    /** Initial match state taken from the fixture object. */
    seed?: MatchSeed | null;
}

// ── Public types ────────────────────────────────────────────────────

export interface Voter {
    userId: string;
    username: string;
    selection: string;
    isComrade: boolean;
    votedAt: Date;
}

const byTime = (a: ChatMessage, b: ChatMessage) =>
    a.timestamp.getTime() - b.timestamp.getTime() || a.seq - b.seq;

function toFrontendSelection(raw: string): string {
    if (raw === 'home') return 'home_team';
    if (raw === 'away') return 'away_team';
    return raw;
}

/**
 * The Flutter socket is a single connection subscribed to multiple rooms.
 * Every mounted hook receives the same event bus, so events with an explicit
 * room identity must be filtered before touching this conversation's state.
 * Older server payloads that omit a field remain compatible.
 */
function belongsToConversation(
    payload: Record<string, any>,
    channelId: string,
    fixtureId: string | null,
): boolean {
    // The socket is shared across every mounted room. Require an explicit
    // channel identity so one channel's chat/typing events cannot leak into another.
    const eventChannel = payload.channelId ?? payload.channel_id;
    if (eventChannel == null || String(eventChannel) !== channelId) return false;

    const eventFixture = payload.fixtureId ?? payload.fixture_id;
    if (fixtureId) {
        // Fixture conversations must never accept unscoped or other-fixture events.
        return eventFixture != null && String(eventFixture) === String(fixtureId);
    }

    // The channel-wide room accepts only channel-level messages.
    return eventFixture == null || String(eventFixture) === '';
}

/**
 * Commentary is always fixture-specific. Unlike ordinary channel messages,
 * a commentary event without a fixture identity must never enter a conversation:
 * the singleton socket broadcasts events to every mounted hook.
 */
function commentaryBelongsToFixture(
    envelope: Record<string, any>,
    entry: Record<string, any>,
    channelId: string,
    fixtureId: string | null,
): boolean {
    if (!fixtureId) return false;

    const nested = envelope.payload && typeof envelope.payload === 'object' && !Array.isArray(envelope.payload)
        ? envelope.payload as Record<string, any>
        : null;
    const candidates = [entry, nested, envelope].filter(
        (candidate): candidate is Record<string, any> => candidate != null,
    );

    let eventFixture: unknown;
    for (const candidate of candidates) {
        eventFixture = candidate.fixtureId ?? candidate.fixture_id;
        if (eventFixture != null) break;
    }
    if (eventFixture == null || String(eventFixture) !== String(fixtureId)) return false;

    for (const candidate of candidates) {
        const eventChannel = candidate.channelId ?? candidate.channel_id;
        if (eventChannel != null && String(eventChannel) !== channelId) return false;
    }
    return true;
}

// ── Hook ────────────────────────────────────────────────────────────

export function useChannelChat({
    channelId,
    fixtureId = null,
    userId,
    username,
    authToken,
    fixtureStatus = null,
    seed = null,
}: Params) {
    const queryClient = useQueryClient();
    const cachedVotes = fixtureId
        ? queryClient.getQueryData<{ homeVotes: number; awayVotes: number; drawVotes: number; userVoteSelection: string | null; voters: Voter[] }>(queryKeys.fixtureVotes(fixtureId, userId ?? 'anonymous'))
        : undefined;
    const messagesQueryKey = useMemo(() => queryKeys.chatMessages(fixtureId ?? 'overall', channelId ?? 'none', userId ?? undefined), [fixtureId, channelId, userId]);
    const messageCacheIdentity = `${channelId ?? ''}:${fixtureId ?? ''}:${userId ?? 'public'}`;
    const restoreMessages = (cached: ChatMessage[] | undefined): ChatMessage[] => capCachedMessages(
        (cached ?? []).map((message, index) => {
            const rawTimestamp = message.timestamp as unknown;
            const timestamp = rawTimestamp instanceof Date ? rawTimestamp : new Date(String(rawTimestamp ?? ''));
            return {
                ...message,
                timestamp: Number.isNaN(timestamp.getTime()) ? new Date(0) : timestamp,
                seq: Number.isFinite(message.seq) ? message.seq : index + 1,
            };
        }),
    );

    // ── Messages ────────────────────────────────────────────────
    const [messages, setMessages] = useState<ChatMessage[]>(() => restoreMessages(
        queryClient.getQueryData<ChatMessage[]>(messagesQueryKey),
    ));
    const messagesIdentityRef = useRef(messageCacheIdentity);
    const [connected, setConnected] = useState(false);
    const [loadingHistory, setLoadingHistory] = useState(false);
    const [uploadingImage, setUploadingImage] = useState(false);
    const [typingUsers, setTypingUsers] = useState<string[]>([]);

    // ── Live match state ────────────────────────────────────────
    const [matchStatus, setMatchStatus] = useState<string>(
        seed?.status ?? fixtureStatus ?? 'upcoming',
    );
    const [homeScore, setHomeScore] = useState(seed?.homeScore ?? 0);
    const [awayScore, setAwayScore] = useState(seed?.awayScore ?? 0);
    const [timeElapsed, setTimeElapsed] = useState(seed?.timeElapsed ?? 0);
    const [isLive, setIsLive] = useState(seed?.isLive ?? false);

    // ── Live vote state ─────────────────────────────────────────
    const [homeVotes, setHomeVotes] = useState(cachedVotes?.homeVotes ?? 0);
    const [awayVotes, setAwayVotes] = useState(cachedVotes?.awayVotes ?? 0);
    const [drawVotes, setDrawVotes] = useState(cachedVotes?.drawVotes ?? 0);
    const [userVoteSelection, setUserVoteSelection] = useState<string | null>(
        cachedVotes?.userVoteSelection ?? null,
    );
    const [voters, setVoters] = useState<Voter[]>(cachedVotes?.voters ?? []);

    // Vote identity and voter names survive navigation, backgrounding and cold starts.
    // Keep this snapshot separate from the periodically refreshed fixture payload.
    const voteCacheIdentity = `${fixtureId ?? ""}:${userId ?? "anonymous"}`;
    const persistedFixtureIdRef = useRef(voteCacheIdentity);
    useEffect(() => {
        if (persistedFixtureIdRef.current !== voteCacheIdentity) {
            persistedFixtureIdRef.current = voteCacheIdentity;
            return;
        }
        if (!fixtureId) return;
        queryClient.setQueryData(queryKeys.fixtureVotes(fixtureId, userId ?? 'anonymous'), {
            homeVotes,
            awayVotes,
            drawVotes,
            userVoteSelection,
            voters,
        });
    }, [queryClient, fixtureId, userId, voteCacheIdentity, homeVotes, awayVotes, drawVotes, userVoteSelection, voters]);

    // Restore the cached vote snapshot whenever the selected fixture changes.
    useEffect(() => {
        const snapshot = fixtureId
            ? queryClient.getQueryData<{ homeVotes: number; awayVotes: number; drawVotes: number; userVoteSelection: string | null; voters: Voter[] }>(queryKeys.fixtureVotes(fixtureId, userId ?? 'anonymous'))
            : undefined;
        setHomeVotes(snapshot?.homeVotes ?? 0);
        setAwayVotes(snapshot?.awayVotes ?? 0);
        setDrawVotes(snapshot?.drawVotes ?? 0);
        setUserVoteSelection(snapshot?.userVoteSelection ?? null);
        setVoters(snapshot?.voters ?? []);
    }, [queryClient, fixtureId, userId]);

    // ── Internals ───────────────────────────────────────────────
    const seqRef = useRef(0);
    const nextSeq = () => ++seqRef.current;

    const seenIdsRef = useRef<Set<string>>(new Set());
    const voteCountsFetchedRef = useRef<string | null>(null);

    // Mirror of `messages` so socket handlers never read a stale closure.
    const messagesRef = useRef<ChatMessage[]>(messages);
    messagesRef.current = messages;

    const typingStopRef = useRef<ReturnType<typeof setTimeout> | undefined>(
        undefined,
    );

    // ── Insert helpers ──────────────────────────────────────────
    const insertSorted = useCallback((msg: ChatMessage) => {
        setMessages((prev) => {
            if (seenIdsRef.current.has(msg.id)) return prev;
            seenIdsRef.current.add(msg.id);

            let lo = 0;
            let hi = prev.length;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                if (byTime(prev[mid], msg) <= 0) lo = mid + 1;
                else hi = mid;
            }
            const next = [...prev];
            next.splice(lo, 0, msg);
            return next;
        });
    }, []);

    const replaceById = useCallback(
        (tempId: string, patch: Partial<ChatMessage>) => {
            if (typeof patch.id === 'string' && patch.id) seenIdsRef.current.add(patch.id);
            setMessages((prev) =>
                prev.map((m) => (m.tempId === tempId ? { ...m, ...patch } : m)),
            );
        },
        [],
    );

    // ── Auth header helper ──────────────────────────────────────
    const authHeaders = useCallback(
        (extra?: Record<string, string>): Record<string, string> => ({
            'Content-Type': 'application/json',
            ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
            ...(extra ?? {}),
        }),
        [authToken],
    );

    // Persist a bounded snapshot and restore Date values after JSON hydration.
    // Skip the render immediately after a fixture/channel switch so old messages
    // cannot be written into the newly selected conversation's cache key.
    useEffect(() => {
        if (messagesIdentityRef.current !== messageCacheIdentity) return;
        queryClient.setQueryData<ChatMessage[]>(messagesQueryKey, capCachedMessages(messages));
    }, [queryClient, messagesQueryKey, messageCacheIdentity, messages]);

    // ── Seed match state when the fixture changes ───────────────
    useEffect(() => {
        if (!seed) return;
        setMatchStatus(seed.status ?? 'upcoming');
        setHomeScore(seed.homeScore ?? 0);
        setAwayScore(seed.awayScore ?? 0);
        setTimeElapsed(seed.timeElapsed ?? 0);
        setIsLive(seed.isLive ?? false);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [fixtureId]);

    // ── Message history (REST) — MERGES with anything already present ──
    useEffect(() => {
        if (!channelId) return;
        let cancelled = false;

        const cached = restoreMessages(queryClient.getQueryData<ChatMessage[]>(messagesQueryKey));
        messagesIdentityRef.current = messageCacheIdentity;
        seenIdsRef.current = new Set(cached.map((message) => message.id));
        seqRef.current = cached.reduce((max, message) => Math.max(max, message.seq), 0);
        setMessages(cached);
        setLoadingHistory(cached.length === 0);

        const url = fixtureId
            ? `${API_BASE_URL}/channels/${channelId}/messages?fixture_id=${fixtureId}&limit=100&_=${Date.now()}`
            : `${API_BASE_URL}/channels/${channelId}/messages?limit=100&_=${Date.now()}`;

        fetch(url, { headers: authHeaders({ 'Cache-Control': 'no-cache' }) })
            .then((r) => (r.ok ? r.json() : { messages: [] }))
            .then((data) => {
                if (cancelled) return;
                const raw: any[] = Array.isArray(data?.messages) ? data.messages : [];
                const scopedRaw = raw.filter((item) => {
                    if (!item || typeof item !== 'object') return false;
                    const itemFixture = item.fixtureId ?? item.fixture_id;
                    const username = String(item.username ?? item.sender_name ?? item.user_name ?? '');
                    const isCommentary = item.isCommentary === true
                        || item.is_commentary === true
                        || item.commentaryType != null
                        || item.commentary_type != null
                        || username.toLowerCase().includes('commentary');

                    // Commentary is never part of a channel-wide group chat.
                    if (!fixtureId) return !isCommentary;
                    // Reject explicitly cross-fixture history and commentary
                    // rows whose fixture cannot be proven from the API result.
                    if (itemFixture != null && String(itemFixture) !== String(fixtureId)) return false;
                    if (isCommentary && itemFixture == null) return false;
                    return true;
                });
                const parsed: ChatMessage[] = scopedRaw.map((item) => ({
                    ...chatMessageFromJson(item),
                    seq: nextSeq(),
                }));
                for (const m of parsed) seenIdsRef.current.add(m.id);

                setMessages((prev) => {
                    const byId = new Map<string, ChatMessage>();
                    for (const m of parsed) byId.set(m.id, m);
                    for (const m of prev) if (!byId.has(m.id)) byId.set(m.id, m);
                    return [...byId.values()].sort(byTime);
                });
            })
            .catch(() => {
                /* silent — empty list is fine */
            })
            .finally(() => {
                if (!cancelled) setLoadingHistory(false);
            });

        return () => {
            cancelled = true;
        };
    }, [channelId, fixtureId, authHeaders, queryClient, messagesQueryKey, messageCacheIdentity]);

    // ── Commentary bootstrap + live REST fallback ─────────────────
    // WebSocket events remain the low-latency path. Polling the fixture's
    // commentary endpoint keeps the open conversation current when a socket
    // event is missed, delayed, or the connection silently drops.
    useEffect(() => {
        if (!channelId || !fixtureId) return;
        let cancelled = false;
        let requestInFlight = false;

        const refreshCommentary = async () => {
            if (cancelled || requestInFlight) return;
            const status = (fixtureStatus ?? matchStatus).toLowerCase();
            const isHistory = status === 'completed' || status === 'finished';
            const url = isHistory
                ? `${API_BASE_URL}/games/history/${fixtureId}`
                : `${API_BASE_URL}/games/${fixtureId}/commentary/latest?limit=100&_=${Date.now()}`;

            requestInFlight = true;
            try {
                const response = await fetch(url, {
                    headers: authHeaders({ 'Cache-Control': 'no-cache' }),
                });
                if (!response.ok) return;
                const data: unknown = await response.json();
                if (cancelled || !data || typeof data !== 'object') return;
                const payload = data as Record<string, unknown>;
                const nested = payload.data && typeof payload.data === 'object'
                    ? payload.data as Record<string, unknown>
                    : null;
                const raw = (isHistory ? nested?.commentary : payload.commentary)
                    ?? nested?.commentary;
                if (!Array.isArray(raw)) return;

                for (const value of raw) {
                    if (!value || typeof value !== 'object') continue;
                    const entry = value as Record<string, unknown>;
                    const text = String(entry.text ?? '').trim();
                    if (!text) continue;
                    insertSorted(
                        chatMessageCommentary({
                            minute: Number(entry.minute ?? 0) || 0,
                            text,
                            type: String(entry.type ?? 'update'),
                            createdAt: parseCommentaryTimestamp(
                                entry.createdAt ?? entry.created_at ?? entry.timestamp,
                            ),
                            identity: commentaryIdentity(entry),
                            seq: nextSeq(),
                        }),
                    );
                }
            } catch {
                // Keep the last known commentary visible during transient outages.
            } finally {
                requestInFlight = false;
            }
        };

        void refreshCommentary();
        const interval = setInterval(() => { void refreshCommentary(); }, 12_000);
        return () => {
            cancelled = true;
            clearInterval(interval);
        };
    }, [channelId, fixtureId, fixtureStatus, matchStatus, authHeaders, insertSorted]);

    // ── Vote counts + voters ────────────────────────────────────
    const fetchVoteCounts = useCallback(async () => {
        if (!channelId || !fixtureId || !userId) return;
        try {
            const res = await fetch(
                `${API_BASE_URL}/channels/channel/${channelId}/fixtures/${fixtureId}/votes`,
                { headers: authHeaders() },
            );
            if (!res.ok) return;
            const data = await res.json();
            setHomeVotes(data?.home_votes ?? 0);
            setAwayVotes(data?.away_votes ?? 0);
            setDrawVotes(data?.draw_votes ?? 0);

            const rawUserVote = data?.user_vote?.toString();
            if (rawUserVote) {
                setUserVoteSelection(toFrontendSelection(rawUserVote));
            }
        } catch {
            /* silent */
        }
    }, [channelId, fixtureId, userId, authHeaders]);

    const fetchVoters = useCallback(async () => {
        if (!fixtureId || !userId) return;
        try {
            const res = await fetch(
                `${API_BASE_URL}/actions/vote/fixture/${fixtureId}/voters`,
                { headers: authHeaders() },
            );
            if (!res.ok) return;
            const data = await res.json();
            const list: any[] = Array.isArray(data?.voters) ? data.voters : [];
            const parsed: Voter[] = list
                .map(
                    (v): Voter => ({
                        userId: v.userId?.toString() ?? '',
                        username: v.userName?.toString() ?? 'Anonymous',
                        selection: v.selection?.toString() ?? '',
                        isComrade: v.isComrade === true,
                        votedAt: v.votedAt ? new Date(v.votedAt) : new Date(),
                    }),
                )
                .filter((v) => v.userId.length > 0 && v.selection.length > 0)
                .sort((a, b) => {
                    if (a.userId === userId) return -1;
                    if (b.userId === userId) return 1;
                    return a.username.localeCompare(b.username);
                });
            // Some API responses lag immediately after a successful vote. Merge
            // instead of replacing with an empty/stale list so the voter stack
            // never flashes away while the backend catches up.
            setVoters((previous) => {
                const merged = new Map(previous.map((v) => [v.userId, v]));
                for (const voter of parsed) merged.set(voter.userId, voter);
                return [...merged.values()].sort((a, b) => {
                    if (a.userId === userId) return -1;
                    if (b.userId === userId) return 1;
                    return a.username.localeCompare(b.username);
                });
            });
        } catch {
            /* silent */
        }
    }, [fixtureId, userId, authHeaders]);

    const recordUserVote = useCallback((selection: string) => {
        if (!fixtureId || !userId) return;
        const normalized = toFrontendSelection(selection);
        setUserVoteSelection(normalized);
        setVoters((previous) => {
            const existing = previous.find((v) => v.userId === userId);
            const mine: Voter = {
                userId,
                username: username ?? existing?.username ?? 'You',
                selection: normalized,
                isComrade: existing?.isComrade ?? false,
                votedAt: new Date(),
            };
            return [mine, ...previous.filter((v) => v.userId !== userId)];
        });
        queryClient.setQueryData<{
            homeVotes: number; awayVotes: number; drawVotes: number;
            userVoteSelection: string | null; voters: Voter[];
        }>(['fixtureVotes', fixtureId, userId], (previous) => {
            const existing = previous?.voters ?? [];
            const mine: Voter = {
                userId,
                username: username ?? existing.find((v) => v.userId === userId)?.username ?? 'You',
                selection: normalized,
                isComrade: existing.find((v) => v.userId === userId)?.isComrade ?? false,
                votedAt: new Date(),
            };
            return {
                homeVotes: previous?.homeVotes ?? 0,
                awayVotes: previous?.awayVotes ?? 0,
                drawVotes: previous?.drawVotes ?? 0,
                userVoteSelection: normalized,
                voters: [mine, ...existing.filter((v) => v.userId !== userId)],
            };
        });
    }, [fixtureId, userId, username, queryClient]);

    // Initial fetch (once per channel+fixture)
    useEffect(() => {
        if (!channelId || !fixtureId || !userId) return;
        const key = `${channelId}:${fixtureId}:${userId}`;
        // A confirmed local vote is persisted in the QueryClient cache. Do not
        // refetch vote counts/voters on every Messaging screen mount; socket
        // vote.update events and explicit user refreshes can reconcile it.
        const cached = queryClient.getQueryData<{ userVoteSelection: string | null; voters: Voter[] }>(
            queryKeys.fixtureVotes(fixtureId, userId),
        );
        if (cached?.userVoteSelection && cached.voters?.some((voter) => voter.userId === userId)) {
            voteCountsFetchedRef.current = key;
            return;
        }
        if (voteCountsFetchedRef.current === key) return;
        voteCountsFetchedRef.current = key;
        void (async () => {
            await fetchVoteCounts();
            await fetchVoters();
        })();
    }, [channelId, fixtureId, userId, queryClient, fetchVoteCounts, fetchVoters]);

    // ── Socket connect + subscriptions ──────────────────────────
    useEffect(() => {
        if (!channelId || !userId || !username) return;

        webSocketService.connect({
            userId,
            username,
            authToken: authToken ?? undefined,
            channelId,
            fixtureId,
        });

        // Catch-up unconditionally — if another screen already connected/joined,
        // 'connected' / 'room.joined' won't fire again.
        if (fixtureId) {
            webSocketService.send('get.commentary', { fixtureId });
            webSocketService.send('get.latest.comment', { fixtureId, channelId });
            webSocketService.requestCurrentMinute({ fixtureId, channelId });
        }

        const unsubStatus = webSocketService.onConnectionStatus(setConnected);

        // chat.message
        const onChatMessage = (payload: Record<string, any>) => {
            if (!belongsToConversation(payload, channelId, fixtureId)) return;

            const incomingTempId = (payload.tempId ?? payload.temp_id) as string | undefined;

            if (
                incomingTempId &&
                messagesRef.current.some((m) => m.tempId === incomingTempId)
            ) {
                const serverId =
                    payload.messageId ?? payload.message_id ?? payload.id ?? incomingTempId;
                seenIdsRef.current.add(serverId);
                replaceById(incomingTempId, {
                    id: serverId,
                    tempId: null,
                    isPending: false,
                    status: 'sent',
                });
                return;
            }

            const serverId = payload.messageId ?? payload.message_id ?? payload.id;
            if (serverId && seenIdsRef.current.has(String(serverId))) return;
            const senderId = payload.userId ?? payload.sender_id ?? payload.user_id;
            if (senderId && String(senderId) === userId) return;
            const parsed = chatMessageFromJson(payload);
            if (!parsed.id && serverId) parsed.id = String(serverId);
            insertSorted({ ...parsed, seq: nextSeq() });
        };

        // chat.message.deleted — remove the persisted message on every client in this room.
        const onChatMessageDeleted = (payload: Record<string, any>) => {
            if (!belongsToConversation(payload, channelId, fixtureId)) return;
            const deletedId = String(payload.messageId ?? payload.message_id ?? payload.id ?? '');
            if (!deletedId) return;
            seenIdsRef.current.delete(deletedId);
            setMessages((previous) => previous.filter((message) => message.id !== deletedId && message.tempId !== deletedId));
            queryClient.setQueryData<ChatMessage[]>(messagesQueryKey, (previous) =>
                (previous ?? []).filter((message) => message.id !== deletedId && message.tempId !== deletedId),
            );
        };
        webSocketService.on('chat.message.deleted', onChatMessageDeleted);

        // commentary.new
        const onCommentaryNew = (payload: Record<string, any>) => {
            const data = payload.payload && typeof payload.payload === 'object'
                ? payload.payload as Record<string, any>
                : payload;
            if (!commentaryBelongsToFixture(payload, data, channelId, fixtureId)) return;

            insertSorted(
                chatMessageCommentary({
                    minute: data.minute ?? 0,
                    text: data.text ?? '',
                    type: data.type ?? 'update',
                    createdAt: parseCommentaryTimestamp(data.createdAt ?? data.created_at ?? data.timestamp),
                    identity: commentaryIdentity(data),
                    seq: nextSeq(),
                }),
            );
        };

        // commentary.bulk — the envelope may carry fixture identity for all entries.
        const onCommentaryBulk = (payload: Record<string, any>) => {
            if (!fixtureId) return;
            const entries = payload.payload ?? payload.commentary ?? payload;
            if (!Array.isArray(entries)) return;
            for (const raw of entries) {
                if (!raw || typeof raw !== 'object') continue;
                if (!commentaryBelongsToFixture(payload, raw, channelId, fixtureId)) continue;
                insertSorted(
                    chatMessageCommentary({
                        minute: raw.minute ?? 0,
                        text: raw.text ?? '',
                        type: raw.type ?? 'update',
                        createdAt: parseCommentaryTimestamp(raw.createdAt ?? raw.created_at ?? raw.timestamp),
                        identity: commentaryIdentity(raw),
                        seq: nextSeq(),
                    }),
                );
            }
        };

        // typing — service sends 'userId', not 'fromUserId'
        const onTyping = (payload: Record<string, any>) => {
            if (!belongsToConversation(payload, channelId, fixtureId)) return;

            const fromUserId = (payload.userId ?? payload.fromUserId) as
                | string
                | undefined;
            if (!fromUserId || fromUserId === userId) return;
            const isTyping = payload.isTyping as boolean;
            const name = (payload.username as string) ?? 'Someone';
            setTypingUsers((prev) => {
                if (isTyping) return prev.includes(name) ? prev : [...prev, name];
                return prev.filter((u) => u !== name);
            });
        };

        // match.status
        const onMatchStatus = (payload: Record<string, any>) => {
            const id = payload.fixture_id?.toString();
            if (id && fixtureId && id !== fixtureId) return;
            const status = payload.status?.toString() ?? 'live';
            setMatchStatus(status);
            if (typeof payload.home_score === 'number')
                setHomeScore(payload.home_score);
            if (typeof payload.away_score === 'number')
                setAwayScore(payload.away_score);
            const t = payload.timeElapsed ?? payload.time_elapsed;
            if (typeof t === 'number') setTimeElapsed(t);
            setIsLive(status === 'live' || status === 'half_time');
        };

        // match.goal
        const onMatchGoal = (payload: Record<string, any>) => {
            const id = payload.fixture_id?.toString();
            if (id && fixtureId && id !== fixtureId) return;
            if (typeof payload.home_score === 'number')
                setHomeScore(payload.home_score);
            if (typeof payload.away_score === 'number')
                setAwayScore(payload.away_score);
            const t = payload.timeElapsed ?? payload.time_elapsed;
            if (typeof t === 'number') setTimeElapsed(t);
        };

        // match.ended
        const onMatchEnded = (payload: Record<string, any>) => {
            const id = payload.fixture_id?.toString();
            if (id && fixtureId && id !== fixtureId) return;
            setMatchStatus('completed');
            setIsLive(false);
        };

        // minute.update
        const onMinuteUpdate = (payload: Record<string, any>) => {
            const id = payload.fixture_id?.toString();
            if (id && fixtureId && id !== fixtureId) return;
            const minute = payload.minute;
            if (typeof minute === 'number') setTimeElapsed(minute);
            const status = payload.status?.toString();

            if (status === 'half_time') {
                setMatchStatus('half_time');
                setIsLive(true);
            } else if (status === 'full_time') {
                setMatchStatus('completed');
                setIsLive(false);
            } else if (status === 'live' || status === 'injury_time') {
                setMatchStatus('live');
                setIsLive(true);
            }

            if (status === 'half_time' || status === 'full_time') {
                insertSorted(
                    chatMessageCommentary({
                        minute: Math.floor(typeof minute === 'number' ? minute : 0),
                        text:
                            status === 'half_time' ? '🔄 Half Time' : '🏁 Full Time',
                        type: status,
                        createdAt: new Date(),
                        seq: nextSeq(),
                    }),
                );
            }
        };

        // Balance notifications are user-scoped. When the backend emits one,
        // mirror it into the persisted AppCache so the action modal and other
        // screens can reuse the latest known balance without polling.
        const onBalanceUpdate = (payload: Record<string, any>) => {
            const data = payload.payload && typeof payload.payload === 'object'
                ? payload.payload as Record<string, any>
                : payload;
            const eventUserId = data.userId ?? data.user_id ?? data.id;
            if (!userId || eventUserId == null || String(eventUserId) !== String(userId)) return;
            const rawBalance = data.balance ?? data.newBalance ?? data.new_balance ?? data.user?.balance;
            const balance = typeof rawBalance === 'number' ? rawBalance : Number(rawBalance);
            if (rawBalance == null || !Number.isFinite(balance) || balance < 0) return;
            queryClient.setQueryData(queryKeys.balance(userId), balance);
        };

        // vote.update
        const onVoteUpdate = (payload: Record<string, any>) => {
            const id = payload.fixture_id?.toString();
            if (id && fixtureId && id !== fixtureId) return;
            if (typeof payload.home_votes === 'number')
                setHomeVotes(payload.home_votes);
            if (typeof payload.away_votes === 'number')
                setAwayVotes(payload.away_votes);
            if (typeof payload.draw_votes === 'number')
                setDrawVotes(payload.draw_votes);
            const rawUserVote = payload.user_vote?.toString();
            if (rawUserVote) {
                setUserVoteSelection(toFrontendSelection(rawUserVote));
            }
            void fetchVoters();
        };

        // connected / room.joined — catch-up
        const onConnectedOrJoined = (payload: Record<string, any> = {}) => {
            // room.joined can acknowledge a different room on the shared socket.
            const acknowledgedRoom = payload.room_id ?? payload.roomId;
            const expectedRoom = fixtureId ? `${channelId}_${fixtureId}` : `${channelId}_overall`;
            if (acknowledgedRoom != null && String(acknowledgedRoom) !== expectedRoom) return;
            if (fixtureId) {
                webSocketService.send('get.commentary', { fixtureId });
                webSocketService.send('get.latest.comment', { fixtureId, channelId });
                webSocketService.requestCurrentMinute({ fixtureId, channelId });
            }
            const cached = queryClient.getQueryData<{ userVoteSelection: string | null }>(
                queryKeys.fixtureVotes(fixtureId ?? '', userId ?? 'anonymous'),
            );
            // Avoid a vote-count round trip every time the Messaging screen is
            // opened when a confirmed selection is already in persisted cache.
            if (!cached?.userVoteSelection) void fetchVoteCounts();
        };

        webSocketService.on('chat.message', onChatMessage);
        webSocketService.on('commentary.new', onCommentaryNew);
        webSocketService.on('commentary.bulk', onCommentaryBulk);
        webSocketService.on('typing', onTyping);
        webSocketService.on('match.status', onMatchStatus);
        webSocketService.on('match.goal', onMatchGoal);
        webSocketService.on('match.ended', onMatchEnded);
        webSocketService.on('minute.update', onMinuteUpdate);
        webSocketService.on('vote.update', onVoteUpdate);
        webSocketService.on('balance.update', onBalanceUpdate);
        webSocketService.on('balance.updated', onBalanceUpdate);
        webSocketService.on('user.balance.updated', onBalanceUpdate);
        webSocketService.on('connected', onConnectedOrJoined);
        webSocketService.on('room.joined', onConnectedOrJoined);

        return () => {
            unsubStatus();
            webSocketService.off('chat.message', onChatMessage);
            webSocketService.off('chat.message.deleted', onChatMessageDeleted);
            webSocketService.off('commentary.new', onCommentaryNew);
            webSocketService.off('commentary.bulk', onCommentaryBulk);
            webSocketService.off('typing', onTyping);
            webSocketService.off('match.status', onMatchStatus);
            webSocketService.off('match.goal', onMatchGoal);
            webSocketService.off('match.ended', onMatchEnded);
            webSocketService.off('minute.update', onMinuteUpdate);
            webSocketService.off('vote.update', onVoteUpdate);
            webSocketService.off('balance.update', onBalanceUpdate);
            webSocketService.off('balance.updated', onBalanceUpdate);
            webSocketService.off('user.balance.updated', onBalanceUpdate);
            webSocketService.off('connected', onConnectedOrJoined);
            webSocketService.off('room.joined', onConnectedOrJoined);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [channelId, fixtureId, userId, username, authToken]);

    // ── Leave room on unmount (additive) ────────────────────────
    useEffect(() => {
        if (!channelId || !userId || !username) return;
        const roomId = fixtureId ? `${channelId}_${fixtureId}` : `${channelId}_overall`;
        webSocketService.acquireRoom(roomId);
        return () => {
            webSocketService.releaseRoom(roomId);
        };
    }, [channelId, fixtureId, userId, username]);

    // ── Clear typing timer on unmount ───────────────────────────
    useEffect(() => {
        return () => {
            if (typingStopRef.current) clearTimeout(typingStopRef.current);
        };
    }, []);

    // ── Deliver (REST persistence, WebSocket live echo) ──────────
    // REST is authoritative for message creation and replies. The backend
    // broadcasts the saved message to the room for realtime subscribers.
    const deliver = useCallback(
        async (
            tempId: string,
            text: string,
            extras: SendPayloadExtras = {},
        ): Promise<boolean> => {
            if (!channelId || !userId || !username) return false;
            const reply = extras.replyTo;
            const payload = {
                user_id: userId,
                username,
                text,
                fixture_id: fixtureId ?? undefined,
                selection: userVoteSelection ?? undefined,
                temp_id: tempId,
                image_url: extras.imageUrl ?? undefined,
                video_url: extras.videoUrl ?? undefined,
                video_thumbnail_url: extras.videoThumbnailUrl ?? undefined,
                is_image: extras.isImage ?? false,
                is_video: extras.isVideo ?? false,
                reply_to_id: reply?.messageId ?? undefined,
                reply_to_text: reply?.text ?? undefined,
                reply_to_username: reply?.username ?? undefined,
                reply_to_selection: reply?.selection ?? undefined,
                mentioned_user_ids: extras.mentionedUserIds ?? [],
            };
            const messageUrl = `${API_BASE_URL}/channels/${encodeURIComponent(channelId)}/messages`;
            const requestInit: RequestInit = { method: 'POST', headers: authHeaders(), body: JSON.stringify(payload) };
            let response: Response;
            try {
                response = await fetch(messageUrl, requestInit);
            } catch (firstError) {
                // Retry with the same temp_id. The backend treats it as an
                // idempotency key, so a committed request with a lost response
                // is returned instead of being inserted twice.
                try { response = await fetch(messageUrl, requestInit); }
                catch { throw firstError; }
            }
            if (response.status >= 500) response = await fetch(messageUrl, requestInit);
            const result = await response.json().catch(() => ({}));
            if (!response.ok || result?.success === false) {
                throw new Error(result?.message ?? result?.error ?? `Message send failed (${response.status})`);
            }
            const saved = result?.data ?? result?.message ?? result;
            const parsed = chatMessageFromJson(saved);
            const serverId = String(saved?.message_id ?? saved?.messageId ?? parsed.id ?? '');
            if (serverId) {
                seenIdsRef.current.add(serverId);
                replaceById(tempId, { ...parsed, id: serverId, tempId: null, isPending: false, status: 'sent' });
            }
            return true;
        },
        [channelId, fixtureId, userId, username, authToken, userVoteSelection, authHeaders, replaceById],
    );

    // ── Send ────────────────────────────────────────────────────
    const send = useCallback(
        async (text: string, extras: SendPayloadExtras = {}) => {
            if (!channelId || !userId || !username) return;
            const trimmed = text.trim();
            if (!trimmed && !extras.imageUrl && !extras.videoUrl) return;

            const tempId = `temp_${Date.now()}_${userId}`;
            const optimistic: ChatMessage = {
                ...chatMessageFromJson({
                    messageId: tempId,
                    userId,
                    username,
                    text: trimmed,
                    message: trimmed,
                    sent_at: new Date().toISOString(),
                    isPending: true,
                    tempId,
                    reply_to: extras.replyTo,
                    imageUrl: extras.imageUrl ?? null,
                    videoUrl: extras.videoUrl ?? null,
                    videoThumbnailUrl: extras.videoThumbnailUrl ?? null,
                    isImage: extras.isImage ?? false,
                    isVideo: extras.isVideo ?? false,
                }),
                id: tempId,
                tempId,
                isPending: true,
                status: 'pending',
                seq: nextSeq(),
            };

            insertSorted(optimistic);

            try {
                const ok = await deliver(tempId, trimmed, extras);
                if (!ok) replaceById(tempId, { status: 'failed', isPending: false });
            } catch (error) {
                replaceById(tempId, { status: 'failed', isPending: false });
                throw error;
            }
        },
        [channelId, userId, username, deliver, insertSorted, replaceById],
    );

    // ── Send image (optimistic placeholder → upload → deliver) ──
    // The promise is not tied to the screen, so leaving the chat mid-upload
    // does not cancel it. (It is NOT a persistent queue: killing the app
    // mid-upload loses the image.)
    const sendImage = useCallback(
        async (
            asset: { uri: string; name?: string; type?: string; file?: Blob },
            caption?: string,
        ) => {
            if (!channelId || !userId || !username || !asset?.uri) return;

            const tempId = `temp_${Date.now()}_${userId}`;
            insertSorted({
                ...chatMessageFromJson({
                    messageId: tempId,
                    userId,
                    username,
                    text: caption ?? '',
                    message: caption ?? '',
                    sent_at: new Date().toISOString(),
                    imageUrl: UPLOADING,
                    isImage: true,
                }),
                id: tempId,
                tempId,
                isPending: true,
                status: 'pending',
                seq: nextSeq(),
            });

            setUploadingImage(true);
            try {
                const form = new FormData();
                const fileName = asset.name ?? `chat_image_${Date.now()}.jpg`;
                if (asset.file) {
                    // Browser File/Blob upload. A React Native { uri } descriptor
                    // is not a valid browser FormData file and becomes "[object Object]".
                    form.append('file', asset.file, fileName);
                } else {
                    // React Native FormData's native file descriptor convention.
                    form.append('file', {
                        uri: asset.uri,
                        name: fileName,
                        type: asset.type ?? 'image/jpeg',
                    } as unknown as Blob);
                }
                form.append('userId', userId);
                if (caption) form.append('caption', caption);

                // Match Flutter ApiService.uploadChatImage: /channels/media/upload,
                // multipart field "file" + "userId", response url/secure_url.
                const res = await fetch(`${API_BASE_URL}/channels/media/upload`, {
                    method: 'POST',
                    headers: authToken
                        ? { Authorization: `Bearer ${authToken}` }
                        : undefined,
                    body: form,
                });
                if (!res.ok) {
                    const detail = await res.text().catch(() => '');
                    throw new Error(`Upload failed (${res.status})${detail ? `: ${detail.slice(0, 240)}` : ''}`);
                }
                const data = await res.json();
                const imageUrl: string | undefined = data?.url ?? data?.secure_url ?? data?.image_url;
                if (!imageUrl) throw new Error('No image URL in response');

                replaceById(tempId, { imageUrl });
                const ok = await deliver(tempId, caption ?? '', {
                    imageUrl,
                    isImage: true,
                });
                if (!ok) throw new Error('Not connected to chat server');
            } catch (e) {
                replaceById(tempId, { status: 'failed', isPending: false });
                throw e; // lets the screen show a toast
            } finally {
                setUploadingImage(false);
            }
        },
        [channelId, fixtureId, userId, username, authToken, deliver, insertSorted, replaceById],
    );

    // ── Send video (optimistic placeholder → upload → deliver) ──
    const sendVideo = useCallback(
        async (
            asset: { uri: string; name?: string; type?: string; file?: Blob },
            caption?: string,
        ) => {
            if (!channelId || !userId || !username || !asset?.uri) return;
            const tempId = `temp_${Date.now()}_${userId}`;
            insertSorted({
                ...chatMessageFromJson({
                    messageId: tempId,
                    userId,
                    username,
                    text: caption ?? '',
                    message: caption ?? '',
                    sent_at: new Date().toISOString(),
                    videoUrl: UPLOADING,
                    isVideo: true,
                }),
                id: tempId,
                tempId,
                isPending: true,
                status: 'pending',
                seq: nextSeq(),
            });
            setUploadingImage(true);
            try {
                const form = new FormData();
                const fileName = asset.name ?? `chat_video_${Date.now()}.mp4`;
                if (asset.file) form.append('file', asset.file, fileName);
                else form.append('file', {
                    uri: asset.uri,
                    name: fileName,
                    type: asset.type ?? 'video/mp4',
                } as unknown as Blob);
                form.append('userId', userId);
                if (caption) form.append('caption', caption);
                const res = await fetch(`${API_BASE_URL}/channels/media/upload`, {
                    method: 'POST',
                    headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
                    body: form,
                });
                if (!res.ok) {
                    const detail = await res.text().catch(() => '');
                    throw new Error(`Video upload failed (${res.status})${detail ? `: ${detail.slice(0, 240)}` : ''}`);
                }
                const data = await res.json();
                const videoUrl: string | undefined = data?.video_url ?? data?.url ?? data?.secure_url;
                if (!videoUrl) throw new Error('No video URL in upload response');
                const videoThumbnailUrl: string | undefined = data?.thumbnail_url ?? data?.video_thumbnail_url;
                replaceById(tempId, { videoUrl, videoThumbnailUrl: videoThumbnailUrl ?? null });
                const ok = await deliver(tempId, caption ?? '', {
                    videoUrl,
                    videoThumbnailUrl,
                    isVideo: true,
                });
                if (!ok) throw new Error('Not connected to chat server');
            } catch (error) {
                replaceById(tempId, { status: 'failed', isPending: false });
                throw error;
            } finally {
                setUploadingImage(false);
            }
        },
        [channelId, userId, username, authToken, deliver, insertSorted, replaceById],
    );

    // ── Outgoing typing indicator ───────────────────────────────
    const sendTyping = useCallback(() => {
        if (!channelId || !username) return;
        webSocketService.sendTyping({
            channelId,
            fixtureId: fixtureId ?? undefined,
            isTyping: true,
            username,
        });
        if (typingStopRef.current) clearTimeout(typingStopRef.current);
        typingStopRef.current = setTimeout(() => {
            webSocketService.sendTyping({
                channelId,
                fixtureId: fixtureId ?? undefined,
                isTyping: false,
                username,
            });
        }, 2000);
    }, [channelId, fixtureId, username]);

    // ── Delete an owned channel message ─────────────────────────
    const deleteMessage = useCallback(async (messageId: string): Promise<boolean> => {
        if (!channelId || !userId || !messageId) return false;
        const target = messagesRef.current.find((message) => message.id === messageId);
        if (!target || target.userId !== userId || target.isCommentary) return false;
        // Do not hide a message that may still be in the outbound socket
        // queue: it could be delivered after the local row was removed.
        if (target.isPending || target.status === 'pending') return false;
        if (target.status === 'failed') {
            setMessages((previous) => previous.filter((message) => message.id !== messageId));
            return true;
        }
        try {
            const response = await fetch(
                `${API_BASE_URL}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`,
                { method: 'DELETE', headers: authHeaders(), body: JSON.stringify({ user_id: userId }) },
            );
            if (!response.ok) return false;
            const payload: unknown = await response.json().catch(() => null);
            if (!payload || typeof payload !== 'object' || (payload as { success?: unknown }).success !== true) return false;
            setMessages((previous) => previous.filter((message) => message.id !== messageId));
            queryClient.setQueryData<ChatMessage[]>(messagesQueryKey, (previous) =>
                (previous ?? []).filter((message) => message.id !== messageId),
            );
            return true;
        } catch (error) {
            console.warn('[useChannelChat] Message deletion failed:', error);
            return false;
        }
    }, [channelId, userId, authHeaders, queryClient, messagesQueryKey]);

    // ── markRead ────────────────────────────────────────────────
    const markRead = useCallback(async () => {
        if (!channelId || !userId) return;
        try {
            await fetch(
                `${API_BASE_URL}/channels/${channelId}/fixtures/${fixtureId ?? 'overall'}/read/${userId}`,
                { method: 'PUT', headers: authHeaders() },
            );
        } catch {
            /* silent */
        }
    }, [channelId, fixtureId, userId, authHeaders]);

    return {
        // messages
        messages,
        connected,
        loadingHistory,
        uploadingImage,
        typingUsers,
        send,
        sendImage,
        sendVideo,
        sendTyping,
        markRead,
        deleteMessage,

        // live match state
        matchStatus,
        homeScore,
        awayScore,
        timeElapsed,
        isLive,

        // live vote state
        homeVotes,
        awayVotes,
        drawVotes,
        userVoteSelection,
        voters,

        // imperative refetch
        refetchVoteCounts: fetchVoteCounts,
        refetchVoters: fetchVoters,
        recordUserVote,
    };
}

// ── Helpers ─────────────────────────────────────────────────────────

function commentaryIdentity(entry: Record<string, unknown>): string {
    const explicitId = entry.id ?? entry._id ?? entry.commentaryId ?? entry.commentary_id ?? entry.eventId ?? entry.event_id;
    if (explicitId != null && String(explicitId).trim()) return `server:${String(explicitId)}`;

    const rawTimestamp = entry.createdAt ?? entry.created_at ?? entry.timestamp;
    let timestampIdentity = '';
    if (typeof rawTimestamp === 'string' || typeof rawTimestamp === 'number') {
        const parsed = new Date(rawTimestamp).getTime();
        if (Number.isFinite(parsed)) timestampIdentity = String(parsed);
    } else if (rawTimestamp && typeof rawTimestamp === 'object') {
        const dateValue = (rawTimestamp as Record<string, unknown>).$date;
        const nestedValue = dateValue && typeof dateValue === 'object'
            ? (dateValue as Record<string, unknown>).$numberLong
            : dateValue;
        if (typeof nestedValue === 'string' || typeof nestedValue === 'number') {
            const parsed = new Date(typeof nestedValue === 'string' && /^\d+$/.test(nestedValue)
                ? Number(nestedValue)
                : nestedValue).getTime();
            if (Number.isFinite(parsed)) timestampIdentity = String(parsed);
        }
    }

    const minute = String(entry.minute ?? 0);
    const type = String(entry.type ?? 'update');
    const text = String(entry.text ?? '').trim();
    // A missing timestamp must not become Date.now(): that would assign a
    // different ID to the same event on every poll or screen mount.
    return timestampIdentity
        ? `time:${timestampIdentity}:${minute}:${type}:${text}`
        : `event:${minute}:${type}:${text}`;
}

function parseCommentaryTimestamp(raw: any): Date {
    if (raw == null) return new Date();
    if (typeof raw === 'string') {
        const d = new Date(raw);
        return Number.isNaN(d.getTime()) ? new Date() : d;
    }
    if (typeof raw === 'number') return new Date(raw);
    if (raw?.$date) {
        const d = raw.$date;
        if (typeof d === 'object' && d.$numberLong) {
            return new Date(parseInt(d.$numberLong, 10));
        }
        if (typeof d === 'string') {
            const parsed = new Date(d);
            return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
        }
    }
    return new Date();
}