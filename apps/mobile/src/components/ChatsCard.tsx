// components/MatchCard.tsx
//
// Same design as HistoryCard, row for row:
//
//   league / channel (white)                          date  <- or LiveBadge
//   [icon] one random comment / live commentary
//   Winner: Home   |   Vote recorded
//   (A) Kim      (B) Otieno
//   Vote  heart  comment  | Add a comment… | Arsenal 2 : 1 Chelsea
//   ^ one line, flush with the card floor; "vs" instead of the score
//     before kickoff
//
// TAP MODEL:
//   - Vote / Results button  → vote modal (only vote entry)
//   - Like button            → like handler
//   - Home vs Away caption   → MatchDetailsModal (onOpenLineups)
//   - Comment box            → real, login-gated; on a match that isn't
//                              finished you must have voted first
//   - EVERYTHING ELSE        → open Chat
//
// STRUCTURE PRESERVED: same props, same callbacks, same login gates.
// `channel` is optional; when given, a small avatar + channel name replaces
// the league label in the top-left. Without it the card shows the league.

import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import {
  Activity,
  Check,
  Heart,
  Lock,
  MessageCircle,
  Pointer,
  Radio,
  Vote,
} from 'lucide-react-native';
import {
  Fixture,
  type Poke,
  getOpenPokes,
  getFixtureUnreadCount,
  webSocketService,
  mergeOpenPokes,
  queryKeys,
  webSocketService,
  hasScores,
  getFormattedMinuteDisplay,
  resolveFixtureIsLive,
  useFixtureLiveUpdates,
  scoreDisplay,
  winner as fixtureWinner,
  outcomeColor,
  FAN_SPACING,
} from '@funspot/core';
import { TeamCrest } from '@/components/TeamCrest';
import { useAuth } from '@/lib/auth/auth-context';
import { useLoginModal } from '../modals/Login-modal-context';
import { useFanColors } from '@/theme/use-fan-colors';
import { fanText as baseFanText } from '@/theme/use-fan-typography';
import { ICON, PRESSED_OPACITY } from '@/theme/layout';
import { FeedItem } from './ui/FeedItem';
import { LiveBadge } from './ui/LiveBadge';
import { ActionButton } from './ui/ActionButton';
import { Input } from './ui/input';
import { VoterList } from './ui/Voterstack';

// How far the footer is pulled down to reach the card floor (cancels
// FeedItem's bottom padding). Raise it if there is still a gap.
const FOOTER_BLEED = 12;

// Match the mobile-web ChatsCard typography at a 390px viewport.
// Web uses DM Sans for normal text and Saira Condensed only for score text;
// baseFanText resolves those same bundled font families for React Native.
const MATCH_FONT_SIZE = {
  body: 14,
  caption: 12,
  tag: 12,
  button: 12,
  competition: 14,
  title: 15,
  microLabel: 12,
} as const;

function fanText(
  role: Parameters<typeof baseFanText>[0],
  colors: Parameters<typeof baseFanText>[1],
  colorOverride?: string,
) {
  const base = baseFanText(role, colors, colorOverride);
  const fontSize = (role in MATCH_FONT_SIZE
    ? MATCH_FONT_SIZE[role as keyof typeof MATCH_FONT_SIZE]
    : base.fontSize) ?? 14;
  return {
    ...base,
    fontSize,
    lineHeight: Math.round(fontSize * 1.25),
  };
}

const COMMENT_STYLE_COLOR = (colors: ReturnType<typeof useFanColors>) =>
  colors.textSecondary;

const EMPTY_VOTE_PROMPTS = [
  'Be the first to call it',
  'Who takes this one?',
  'Make your prediction',
  'No calls yet, go first',
  'Where do you stand?',
  'Pick your winner',
  'Be the first to pick',
];

export interface ChannelHeaderData {
  id?: string;
  name: string;
  imageUrl?: string | null;
  leaderName?: string | null;
  leaderPoints?: number | null;
  unreadCount?: number;
  memberCount?: number;
}

export interface LatestComment {
  username: string;
  comment: string;
}

export interface LiveCommentaryEntry {
  text: string;
  minute: number;
  timestamp?: string;
}

function kickoffLabel(dateString: string): string {
  const d = new Date(dateString);
  if (Number.isNaN(d.getTime())) return 'TBD';
  const mins = Math.round((d.getTime() - Date.now()) / 60000);
  if (mins > 0 && mins < 60) return `in ${mins}m`;
  if (mins >= 60 && mins < 24 * 60) return `in ${Math.round(mins / 60)}h`;
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function normalizePick(selection: string): string {
  return selection.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function pickKind(selection: string): 'home' | 'away' | 'unknown' {
  const value = normalizePick(selection);
  if (['home_team', 'home', 'hometeam', '1', 'team1', 'home_side'].includes(value) || /(^|\W)home(\W|$)/.test(value)) return 'home';
  if (['away_team', 'away', 'awayteam', '2', 'team2', 'away_side'].includes(value) || /(^|\W)away(\W|$)/.test(value)) return 'away';
  return 'unknown';
}

export function MatchCard({
  fixture,
  channel,
  channelId,
  comments,
  latestComment,
  liveCommentary,
  commentsCount,
  likesCount = 0,
  liked = false,
  onOpenVoteModal,
  onOpenPokeModal,
  onOpenPossessionModal,
  onOpenResults,
  onChatClick,
  onChannelPress,
  onChannelLongPress,
  onWeeklyLeaderboardPress,
  onLike,
  onSubmitComment,
  onOpenLineups,
}: {
  fixture: Fixture;
  channel?: ChannelHeaderData;
  channelId?: string;
  comments?: LatestComment[];
  latestComment?: LatestComment;
  liveCommentary?: LiveCommentaryEntry;
  commentsCount?: number;
  likesCount?: number;
  liked?: boolean;
  onOpen?: (fixture: Fixture) => void;
  onOpenVoteModal?: (fixture: Fixture) => void;
  onOpenPokeModal?: (fixture: Fixture) => void;
  onOpenPossessionModal?: (fixture: Fixture) => void;
  onOpenResults?: (fixture: Fixture) => void;
  onChatClick?: (fixture: Fixture) => void;
  onChannelPress?: () => void;
  onChannelLongPress?: () => void;
  onWeeklyLeaderboardPress?: () => void;
  onLike?: (fixture: Fixture) => void;
  onSubmitComment?: (fixture: Fixture, text: string) => void;
  onOpenLineups?: (fixture: Fixture) => void;
}) {
  const colors = useFanColors();
  const { userId, username, isLoggedIn, authToken } = useAuth();
  const fixtureId = String(fixture.matchId || fixture.id || '');
  const { data: fixtureUnreadCount = 0 } = useQuery({
    queryKey: queryKeys.fixtureUnreadCount(channelId ?? '', fixtureId, userId ?? ''),
    queryFn: () => getFixtureUnreadCount(channelId!, fixtureId, userId!, authToken ?? undefined),
    enabled: Boolean(isLoggedIn && userId && channelId && fixtureId),
    staleTime: 15_000,
    refetchInterval: 15_000,
    refetchOnWindowFocus: true,
  });
  const { requireLogin } = useLoginModal();
  const [draft, setDraft] = useState('');
  const [openPokes, setOpenPokes] = useState<Poke[]>([]);
  const pokeCacheKeyRef = useRef('');
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!isLoggedIn || !userId || !channelId || !fixtureId) return;
    const key = queryKeys.fixtureUnreadCount(channelId, fixtureId, userId);
    const unsubscribe = webSocketService.on('chat.message', (event) => {
      const payload = event.payload && typeof event.payload === 'object'
        ? event.payload as Record<string, unknown>
        : event;
      const eventChannelId = String(payload.channel_id ?? payload.channelId ?? '');
      const eventFixtureId = String(payload.fixture_id ?? payload.fixtureId ?? '');
      const senderId = String(payload.sender_id ?? payload.user_id ?? '');
      if (eventChannelId !== channelId || eventFixtureId !== fixtureId || senderId === userId) return;
      queryClient.setQueryData<number>(key, (current) => Math.max(0, (current ?? 0) + 1));
      const senderName = String(payload.sender_name ?? payload.username ?? 'Fan');
      const messageText = payload.is_image === true
        ? '📷 Image'
        : payload.is_video === true
          ? '🎥 Video'
          : String(payload.text ?? payload.message_preview ?? '').trim();
      setLatestMessagePreview(messageText ? `${senderName}: ${messageText}` : `${senderName} sent a message`);
      setLatestMessageAt(new Date().toISOString());
      void queryClient.invalidateQueries({ queryKey: key });
    });
    return unsubscribe;
  }, [channelId, fixtureId, isLoggedIn, queryClient, userId]);
  const live = useFixtureLiveUpdates({
    channelId,
    fixtureId: String(fixture.matchId || fixture.id),
    userId,
    username,
    authToken,
    seed: fixture,
  });
  const liveFixture: Fixture = {
    ...fixture,
    status: live.status,
    isLive: live.isLive,
    // Live score and clock are socket-owned; persisted fixture snapshots
    // must never be used as a fallback for these fields.
    homeScore: live.homeScore,
    awayScore: live.awayScore,
    timeElapsed: live.timeElapsed,
  };
  const displayedLiveCommentary = live.commentary ?? liveCommentary;
  useEffect(() => {
    let active = true;
    const fixtureId = String(fixture.matchId || fixture.id);
    if (!channelId || !fixtureId) {
      // Channel data can be temporarily unavailable during startup or a carousel
      // transition. Do not erase a previously hydrated poke list for that gap.
      return () => { active = false; };
    }
    const cacheKey = queryKeys.openPokes(fixtureId, channelId);
    // Hydrate the visible list first; never make the UI wait for HTTP.
    const cached = queryClient.getQueryData<Poke[]>(cacheKey);
    const cacheIdentity = JSON.stringify(cacheKey);
    if (pokeCacheKeyRef.current !== cacheIdentity) {
      // Do not leak one fixture/channel's pokes into another card, but do not
      // clear the same card merely because its effect re-runs during a status
      // or authentication transition.
      pokeCacheKeyRef.current = cacheIdentity;
      setOpenPokes(cached ?? []);
    } else if (cached) {
      // An empty cached list is meaningful (for example, the final open poke
      // was just matched); reflect it instead of keeping stale local rows.
      setOpenPokes(cached);
    }

    // Subscribe to shared cache updates from poke actions/screens. ChatsScreen
    // invalidates openPokes when the user scrolls back to the top.
    let refresh = () => {};
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (!active) return;
      const latest = queryClient.getQueryData<Poke[]>(cacheKey);
      if (latest) setOpenPokes(latest);
      // Only this card's cache invalidation should trigger its HTTP request.
      // Matching just the first key segment made every card refetch for every
      // other fixture, creating a burst of racing requests and stale responses.
      if (event.type === 'updated' && event.action.type === 'invalidate') {
        const eventKey = event.query.queryKey;
        if (eventKey[0] === cacheKey[0]
          && eventKey[1] === cacheKey[1]
          && eventKey[2] === cacheKey[2]
          && (eventKey[3] ?? 'main_fixture') === (cacheKey[3] ?? 'main_fixture')) {
          refresh();
        }
      }
    });

    refresh = () => {
      // Keep the last-known list for live fixtures; don't request a list that
      // may be empty after the fixture has moved into play.
      if (resolveFixtureIsLive(liveFixture.status, liveFixture.isLive, fixture.date)) return;
      void getOpenPokes(fixtureId, authToken || undefined, channelId)
        .then((items) => {
          if (!active) return;
          const next = items
            .filter((item) => item.status.trim().toLowerCase() === 'open')
            .sort((a, b) => (Date.parse(b.createdAt ?? '') || 0) - (Date.parse(a.createdAt ?? '') || 0));
          const previous = queryClient.getQueryData<Poke[]>(cacheKey) ?? [];
          // GET may be partial while writes propagate; keep cached rows until
          // the server can return the complete list.
          const stable = mergeOpenPokes(previous, next);
          queryClient.setQueryData<Poke[]>(cacheKey, stable);
          setOpenPokes(stable);
        })
        .catch(() => {
          // HTTP/network errors must leave the last successful cache/UI intact.
        });
    };
    void refresh();
    const interval = setInterval(refresh, 2 * 60 * 1000);
    return () => { active = false; unsubscribe(); clearInterval(interval); };
  }, [authToken, channelId, fixture.id, fixture.matchId, liveFixture.isLive, liveFixture.status, queryClient]);
  const longChannelPressFired = useRef(false);
  const [latestMessageAt, setLatestMessageAt] = useState<string | null>(null);
  const [latestMessagePreview, setLatestMessagePreview] = useState<string | null>(null);
  useEffect(() => {
    if (!isLoggedIn || !userId || !channelId || !fixtureId) return;
    const key = queryKeys.fixtureUnreadCount(channelId, fixtureId, userId);
    const unsubscribe = webSocketService.on('chat.message', (event) => {
      const payload = event.payload && typeof event.payload === 'object'
        ? event.payload as Record<string, unknown>
        : event;
      const eventChannelId = String(payload.channel_id ?? payload.channelId ?? '');
      const eventFixtureId = String(payload.fixture_id ?? payload.fixtureId ?? '');
      const senderId = String(payload.sender_id ?? payload.user_id ?? '');
      if (eventChannelId !== channelId || eventFixtureId !== fixtureId || senderId === userId) return;
      queryClient.setQueryData<number>(key, (current) => Math.max(0, (current ?? 0) + 1));
      const senderName = String(payload.sender_name ?? payload.username ?? 'Fan');
      const messageText = payload.is_image === true
        ? '📷 Image'
        : payload.is_video === true
          ? '🎥 Video'
          : String(payload.text ?? payload.message_preview ?? '').trim();
      setLatestMessagePreview(messageText ? `${senderName}: ${messageText}` : `${senderName} sent a message`);
      setLatestMessageAt(new Date().toISOString());
      void queryClient.invalidateQueries({ queryKey: key });
    });
    return unsubscribe;
  }, [channelId, fixtureId, isLoggedIn, queryClient, userId]);
  useEffect(() => {
    let active = true;
    const resolvedFixtureId = String(fixture.matchId || fixture.id || '');
    setLatestMessageAt(null);
    setLatestMessagePreview(null);
    if (!channelId || !resolvedFixtureId || !userId || !authToken) {
      return () => { active = false; };
    }
    const refreshChatMeta = async () => {
      const base = 'https://clash-api-m5mr.onrender.com/api/channels/' +
        encodeURIComponent(channelId) + '/fixtures/' + encodeURIComponent(resolvedFixtureId);
      try {
        const response = await fetch(base + '/comments/latest', {
          headers: { Authorization: 'Bearer ' + authToken, 'Cache-Control': 'no-cache' },
        });
        if (!active || !response.ok) return;
        const data = await response.json();
        const latest = data?.latest_comment;
        if (!latest || typeof latest !== 'object') return;
        const rawTimestamp = latest.timestamp;
        const timestamp = typeof rawTimestamp === 'string'
          ? rawTimestamp
          : typeof rawTimestamp?.$date === 'string'
            ? rawTimestamp.$date
            : typeof rawTimestamp?.$date?.$numberLong === 'string'
              ? new Date(Number(rawTimestamp.$date.$numberLong)).toISOString()
              : null;
        if (active && timestamp && !Number.isNaN(Date.parse(timestamp))) setLatestMessageAt(timestamp);
        const sender = typeof latest.username === 'string' ? latest.username.trim() : '';
        const message = typeof latest.comment === 'string' ? latest.comment.trim() : '';
        if (active && (sender || message)) setLatestMessagePreview([sender, message].filter(Boolean).join(': '));
      } catch {
        // Retain the last known preview when the connection is unavailable.
      }
    };
    void refreshChatMeta();
    const interval = setInterval(() => { void refreshChatMeta(); }, 30000);
    return () => { active = false; clearInterval(interval); };
  }, [channelId, fixture.matchId, fixture.id, userId, authToken]);
  const latestMessageTimeLabel = latestMessageAt
    ? new Date(latestMessageAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : null;

  const [failedUri, setFailedUri] = useState<string | null>(null);

  // Random pick, fixed for this card's lifetime.
  const [seed] = useState(() => Math.random());
  const pool = comments?.length
    ? comments
    : latestComment
      ? [latestComment]
      : [];
  const preview = pool.length ? pool[Math.floor(seed * pool.length)] : null;

  const [emptyPrompt] = useState(
    () =>
      EMPTY_VOTE_PROMPTS[Math.floor(Math.random() * EMPTY_VOTE_PROMPTS.length)],
  );

  const rawFixtureStatus = (liveFixture.status ?? '').toLowerCase();
  const isLive = resolveFixtureIsLive(rawFixtureStatus, liveFixture.isLive, fixture.date);
  const fixtureStatus = !isLive && resolveFixtureIsLive(rawFixtureStatus, true) ? 'soon' : rawFixtureStatus;
  const matchMinute = getFormattedMinuteDisplay(liveFixture);
  const isHalfTime = fixtureStatus === 'half_time';
  const isCompleted =
    fixtureStatus === 'completed' || fixtureStatus === 'finished';
  const fixtureStatusLabel =
    fixtureStatus === 'soon'
      ? 'SOON'
      : isCompleted
        ? 'FT'
        : kickoffLabel(fixture.date);
  const voters = fixture.voters ?? [];
  const hasVoted = voters.some((v) => v.userId === userId);


  const voterItems = useMemo(
    () =>
      voters.slice(0, 3).map((v) => {
        const kind = pickKind(v.selection);
        return {
          id: v.userId,
          name: v.userName,
          uri: v.uri ?? null,
          team:
            kind === 'home'
              ? fixture.homeTeam
              : kind === 'away'
                ? fixture.awayTeam
                : 'Vote recorded',
          color: kind === 'unknown' ? colors.textTertiary : outcomeColor(kind, colors),
        };
      }),
    [voters, fixture.homeTeam, fixture.awayTeam, colors],
  );

  const pokeItems = useMemo(() => openPokes.map((poke) => ({
    id: `poke:${poke.id || [poke.matchId, poke.userId, poke.selection, poke.amount, poke.createdAt ?? ''].join(':')}`,
    name: poke.userName || 'Fan',
    uri: null,
    team: poke.selection === 'home' ? fixture.homeTeam : fixture.awayTeam,
    color: outcomeColor(poke.selection === 'home' ? 'home' : 'away', colors),
  })), [openPokes, fixture.homeTeam, fixture.awayTeam, colors]);
  // Pokes take priority. If fewer than three are open, fill the strip with
  // voters, excluding anyone already represented by an open poke.
  const priorityItems = useMemo(() => {
    const selectedPokes = pokeItems.slice(0, 3);
    const pokeUserIds = new Set(openPokes.slice(0, 3).map((poke) => poke.userId));
    return [...selectedPokes, ...voterItems.filter((voter) => !pokeUserIds.has(voter.id))]
      .slice(0, 3);
  }, [pokeItems, openPokes, voterItems]);
  const fixtureLabel = `${fixture.homeTeam} vs ${fixture.awayTeam}`;
  // Teams with the score between them, or "vs" before kickoff.
  const captionLabel = `${fixture.homeTeam} ${hasScores(liveFixture) ? scoreDisplay(liveFixture) : 'vs'
    } ${fixture.awayTeam}`;
  const canComment = !!isLoggedIn && (isCompleted || hasVoted);

  function handleChat() {
    if (!isLoggedIn) return requireLogin(handleChat);
    onChatClick?.(fixture);
  }

  function handleVote() {
    if (isLive) return;
    if (!isLoggedIn) return requireLogin(handleVote);
    if (isCompleted) onOpenResults?.(fixture);
    else onOpenVoteModal?.(fixture);
  }

  function handleLike() {
    if (!isLoggedIn) return requireLogin(handleLike);
    onLike?.(fixture);
  }

  function handleLineups() {
    if (!isLoggedIn) return requireLogin(handleLineups);
    onOpenLineups?.(fixture);
  }

  function handleSubmit() {
    if (!isLoggedIn) return requireLogin(handleSubmit);
    const text = draft.trim();
    if (!text || !canComment) return;
    onSubmitComment?.(fixture, text);
    setDraft('');
  }

  const isTyping = draft.trim().length > 0;

  const placeholder = !isLoggedIn
    ? 'Log in to comment'
    : canComment
      ? 'Add a comment…'
      : 'Vote to comment';

  return (
    <FeedItem colors={colors} onPress={handleChat}>
      <View pointerEvents="box-none">
        {/* Meta: league or channel on the left, date / live on the right */}
        <View style={styles.metaRow}>
          {channel ? (
            <Pressable
              style={[styles.channelLabel, styles.grow]}
              onPress={() => {
                if (longChannelPressFired.current) { longChannelPressFired.current = false; return; }
                onChannelPress?.();
              }}
              onLongPress={() => { longChannelPressFired.current = true; onChannelLongPress?.(); }}
              delayLongPress={450}
              accessibilityRole="button"
              accessibilityLabel={`Open ${channel.name} leaderboard; long press for chat`}
            >
              <View
                style={[
                  styles.channelAvatar,
                  {
                    backgroundColor: colors.surfaceSunken,
                    borderColor: colors.border,
                  },
                ]}
              >
                {channel.imageUrl && failedUri !== channel.imageUrl ? (
                  <Image
                    source={{ uri: channel.imageUrl }}
                    style={styles.channelAvatarImage}
                    resizeMode="cover"
                    onError={() => setFailedUri(channel.imageUrl ?? null)}
                  />
                ) : (
                  <Text style={fanText('tag', colors, colors.primary)}>
                    {(channel.name || '?').charAt(0).toUpperCase()}
                  </Text>
                )}
              </View>
              <Text
                style={[
                  fanText('competition', colors, colors.textPrimary),
                  styles.channelName,
                  styles.grow,
                ]}
                numberOfLines={1}
              >
                {channel.name}
              </Text>
              {fixtureUnreadCount > 0 && (
                <View
                  accessibilityLabel={`${fixtureUnreadCount} unread messages`}
                  style={{ minWidth: 18, height: 18, marginLeft: 6, paddingHorizontal: 5, borderRadius: 9, backgroundColor: '#25D366', alignItems: 'center', justifyContent: 'center' }}
                >
                  <Text style={{ color: '#fff', fontSize: 10, fontWeight: '700', fontVariant: ['tabular-nums'] }}>
                    {fixtureUnreadCount}
                  </Text>
                </View>
              )}
            </Pressable>
          ) : (
            <Text
              style={[fanText('competition', colors, colors.textPrimary), styles.grow]}
              numberOfLines={1}
            >
              {fixture.league || 'Unknown league'}
            </Text>
          )}
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, flexShrink: 0 }}>
            {!!latestMessageTimeLabel && (
              <Text accessibilityLabel={`Last message sent at ${latestMessageTimeLabel}`} style={fanText('tag', colors, colors.textSecondary)}>
                {latestMessageTimeLabel}
              </Text>
            )}
            {isLive ? (
              <View style={styles.liveTimeRow}>
                <LiveBadge colors={colors} />
                {!!matchMinute && (
                  <Text accessibilityLabel={`Match time ${matchMinute}`} style={[fanText('tag', colors, colors.textSecondary), styles.matchMinute]}>
                    {matchMinute}
                  </Text>
                )}
              </View>
            ) : isHalfTime && matchMinute ? (
              <Text style={[fanText('tag', colors, colors.textSecondary), styles.matchMinute]}>{matchMinute}</Text>
            ) : (
              <Text style={fanText('tag', colors, colors.textTertiary)}>{fixtureStatusLabel}</Text>
            )}
          </View>
        </View>
        {channel && ((channel.memberCount ?? 0) > 0 || channel.leaderName) && (
          <Pressable
            style={styles.weeklyLeader}
            onPress={onWeeklyLeaderboardPress}
            accessibilityRole="button"
            accessibilityLabel={`Open weekly leaderboard for ${channel.name}`}
          >
            <Text style={[styles.weeklyLeaderName, { color: colors.textSecondary }]} numberOfLines={1}>{channel.memberCount ? `${channel.memberCount.toLocaleString()} members` : 'Community'}{channel.leaderName ? ` · Leader: ${channel.leaderName}` : ''}</Text>
            {channel.leaderName && <Text style={[styles.weeklyLeaderPoints, { color: colors.primary }]}>{(channel.leaderPoints ?? 0).toLocaleString()} pts</Text>}
          </Pressable>
        )}

        {/* Competition / tournament type, e.g. Premier League or Serie A */}
        <Text
          style={[fanText('tag', colors, colors.textTertiary), styles.leagueName]}
          numberOfLines={1}
        >
          {fixture.league || 'Unknown league'}
        </Text>

        {/* Comment preview / live commentary */}
        <View style={[styles.lineRow, styles.previewRow]} pointerEvents="none">
          {isLive && displayedLiveCommentary ? (
            <>
              <Radio size={ICON.sm} color={colors.live} />
              <Text
                style={[
                  fanText('caption', colors, COMMENT_STYLE_COLOR(colors)),
                  styles.grow,
                ]}
                numberOfLines={1}
              >
                {displayedLiveCommentary.text}
              </Text>
              <Text style={fanText('tag', colors, colors.textTertiary)}>
                {Math.floor(displayedLiveCommentary.minute)}&apos;
              </Text>
            </>
          ) : (
            <>
              <MessageCircle size={ICON.sm} color={colors.textTertiary} />
              <Text
                style={[
                  fanText('caption', colors, COMMENT_STYLE_COLOR(colors)),
                  styles.grow,
                ]}
                numberOfLines={1}
              >
                {latestMessagePreview || (preview
                  ? `${preview.username}: ${preview.comment}`
                  : 'Be the first to comment on this match')}
              </Text>
            </>
          )}
        </View>

        {/* Result / vote state */}
        {isCompleted ? (
          <View style={styles.resultRow} pointerEvents="none">
            <Text style={fanText('caption', colors, COMMENT_STYLE_COLOR(colors))}>
              Winner: {fixtureWinner(fixture)}
            </Text>
          </View>
        ) : hasVoted ? (
          <View style={[styles.lineRow, styles.resultRow]} pointerEvents="none">
            <Check size={ICON.sm} color={colors.primary} />
            <Text
              style={fanText('caption', colors, COMMENT_STYLE_COLOR(colors))}
            >
              Vote recorded
            </Text>
          </View>
        ) : null}

        {/* Voter stack */}
        <View style={styles.stackRow}>
          <VoterList
            colors={colors}
            voters={priorityItems}
            emptyLabel={isCompleted ? 'No votes were cast' : emptyPrompt}
          />
        </View>

        {/* Footer top row: comment input left, fixture teams right. */}
        <View style={styles.bottomRow}>
          <View style={styles.footerTopRow}>
            <View style={styles.inputCell}>
              {!isLoggedIn ? (
                <Pressable
                  onPress={handleSubmit}
                  accessibilityRole="button"
                  accessibilityLabel="Log in to comment"
                  hitSlop={8}
                  style={({ pressed }) => [styles.guestCommentPrompt, pressed && { opacity: PRESSED_OPACITY }]}
                >
                  <Text numberOfLines={1} style={fanText('caption', colors, colors.textSecondary)}>Log in to comment</Text>
                </Pressable>
              ) : (
                <>
                  {!canComment && <Lock size={ICON.sm} color={colors.textTertiary} />}
                  <Input
                    style={[styles.grow, styles.noBorderInput, fanText('caption', colors, colors.textSecondary)]}
                    colors={colors}
                    variant="inline"
                    value={draft}
                    onChangeText={setDraft}
                    editable={canComment}
                    placeholder={placeholder}
                    onSubmitEditing={handleSubmit}
                    returnKeyType="send"
                    accessibilityLabel={placeholder}
                  />
                  {isTyping && <Pressable onPress={handleSubmit} disabled={!canComment} accessibilityRole="button" accessibilityLabel="Send comment" style={({ pressed }) => ({ paddingHorizontal: 0, paddingVertical: 2, backgroundColor: 'transparent', opacity: pressed ? PRESSED_OPACITY : 1 })}><Text style={fanText('tag', colors, canComment ? colors.primary : colors.textTertiary)}>Send</Text></Pressable>}
                </>
              )}
            </View>
            <Pressable
              onPress={handleLineups}
              hitSlop={8}
              style={({ pressed }) => [styles.caption, pressed && { opacity: PRESSED_OPACITY }]}
              accessibilityRole="link"
              accessibilityLabel={`Open match details: ${fixtureLabel}`}
            >
              <View style={styles.teamMatchup}>
                <TeamCrest name={fixture.homeTeam} fixture={fixture as unknown as Record<string, unknown>} side="home" size={16} />
                <Text style={[fanText('tag', colors, colors.textPrimary), styles.teamName]} numberOfLines={2}>{fixture.homeTeam}</Text>
                <Text style={fanText('tag', colors, colors.textTertiary)}>{hasScores(liveFixture) ? scoreDisplay(liveFixture) : 'vs'}</Text>
                <Text style={[fanText('tag', colors, colors.textPrimary), styles.teamName]} numberOfLines={2}>{fixture.awayTeam}</Text>
                <TeamCrest name={fixture.awayTeam} fixture={fixture as unknown as Record<string, unknown>} side="away" size={16} />
              </View>
            </Pressable>
          </View>
          <View style={styles.actions}>
            <View style={styles.actionSlot}><ActionButton icon={Vote} label={isLive ? 'Live' : isCompleted ? 'Results' : 'Vote'} count={fixture.votes} colors={colors} onPress={handleVote} /></View>
            <View style={styles.actionSlot}>
              <Pressable disabled={isLive} onPress={() => { if (isLive) return; if (!isLoggedIn) return requireLogin(() => onOpenPokeModal?.(fixture)); onOpenPokeModal?.(fixture); }} hitSlop={8} accessibilityRole="button" accessibilityLabel={isLive ? "Poking unavailable for live matches" : "Poke on this match"} accessibilityState={{ disabled: isLive }} style={({ pressed }) => [styles.pokeButton, isLive && { opacity: 0.45 }, pressed && !isLive && { opacity: PRESSED_OPACITY }]}>
                <View style={[styles.pokeCircle, { backgroundColor: colors.primaryDim }]}><Pointer size={ICON.sm} color={colors.primary} /></View>
                <Text style={fanText('tag', colors, colors.primary)}>Poke</Text>
              </Pressable>
            </View>
            <View style={[styles.actionSlot, { zIndex: 3, elevation: 3 }]} pointerEvents="box-none"><Pressable onPress={(event) => { event.stopPropagation(); if (!isLoggedIn) return requireLogin(() => onOpenPossessionModal?.(fixture)); onOpenPossessionModal?.(fixture); }} hitSlop={8} accessibilityRole="button" accessibilityLabel="Open possession market" style={({ pressed }) => [styles.pokeButton, { zIndex: 3, elevation: 3 }, pressed && { opacity: PRESSED_OPACITY }]}><View style={[styles.pokeCircle, { backgroundColor: "transparent" }]}><Activity size={ICON.sm} color={colors.primary} /></View></Pressable></View>
            <View style={styles.actionSlot}><ActionButton icon={Heart} label={liked ? 'Unlike' : 'Like'} count={likesCount} active={liked} activeColor={colors.away} colors={colors} onPress={handleLike} /></View>
            <View style={styles.actionSlot}><ActionButton icon={MessageCircle} label="Comments" count={commentsCount ?? pool.length} colors={colors} onPress={handleChat} /></View>
          </View>
        </View>
      </View>
    </FeedItem>
  );
}

const styles = StyleSheet.create({
  liveTimeRow: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  matchMinute: { fontVariant: ['tabular-nums'], flexShrink: 0 },
  grow: { flex: 1 },
  // Vertical rhythm between the card's sections.
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 16,
  },
  previewRow: { marginBottom: 0 },
  leagueName: { marginTop: 2, marginBottom: 0, fontSize: 11, lineHeight: 14 },
  resultRow: { marginTop: 10 },
  stackRow: { marginTop: 14 },
  weeklyLeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingVertical: 3, paddingHorizontal: 0, zIndex: 3 },
  weeklyLeaderName: { fontSize: 11, fontWeight: '600', flex: 1 },
  weeklyLeaderPoints: { fontSize: 11, fontWeight: '800' },
  channelLabel: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: FAN_SPACING.sm,
  },
  channelAvatar: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  channelAvatarImage: { width: '100%', height: '100%' },
  channelName: { fontWeight: 'normal' },
  lineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: FAN_SPACING.sm,
  },
  // Slightly taller footer: input + teams on row one, four equal actions on row two.
  bottomRow: {
    flexDirection: 'column',
    alignItems: 'stretch',
    gap: FAN_SPACING.sm,
    marginTop: 20,
    marginBottom: -FOOTER_BLEED + 4,
  },
  footerTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: FAN_SPACING.sm,
    width: '100%',
    minWidth: 0,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    width: '100%',
    gap: 0,
    minHeight: 32,
  },
  actionSlot: {
    flex: 1,
    minWidth: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inputCell: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: FAN_SPACING.sm,
  },
  guestCommentPrompt: {
    flex: 1,
    minWidth: 0,
    justifyContent: 'center',
    alignSelf: 'stretch',
    paddingVertical: 4,
  },
  pokeButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 28,
  },
  pokeCircle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  teamMatchup: {
    flexDirection: 'row',
    minWidth: 0,
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 4,
    maxWidth: '100%',
  },
  teamLogo: {
    width: 16,
    height: 16,
    flexShrink: 0,
    borderRadius: 8,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  teamLogoImage: { width: '100%', height: '100%' },
  teamFallback: { fontSize: 9, fontWeight: '700' },
  teamName: { flexShrink: 1, minWidth: 0, maxWidth: 74 },
  caption: {
    flexShrink: 0,
    flex: 0.95,
    minWidth: 0,
    maxWidth: '48%',
    minHeight: 32,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  // No line under the input — it fades into the card background.
  noBorderInput: {
    borderWidth: 0,
    borderBottomWidth: 0,
    borderColor: 'transparent',
    backgroundColor: 'transparent',
  },
});