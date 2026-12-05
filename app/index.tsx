import { LinearGradient } from "expo-linear-gradient";
import * as Linking from "expo-linking";
import { router, useIsFocused, useLocalSearchParams } from "expo-router";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Platform, ScrollView, StyleSheet, useWindowDimensions, View } from "react-native";
import { ROOM_CODE_LENGTH } from "@shared/friendRoom";
import {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import FriendsMatchModal from "@/components/FriendsMatchModal";
import HomeHero from "@/components/HomeHero";
import HomeHowToPlayModal from "@/components/HomeHowToPlayModal";
import { HomePlayActions, HomeSecondaryActions } from "@/components/HomePrimaryActions";
import InviteMatchModal from "@/components/InviteMatchModal";
import { INVITE_MATCH_TIMEOUT_MS, inviteMatchProgress } from "@/lib/social/inviteMatchGuard";
import MatchmakingModal from "@/components/MatchmakingModal";
import { usePlayerIdentity } from "@/contexts/PlayerIdentityContext";
import { useSocial } from "@/contexts/SocialContext";
import { type MatchInfo, useGameWebSocket } from "@/contexts/WebSocketContext";
import { useScreenPadding } from "@/hooks/useScreenPadding";
import { describeGameCenterStatus } from "@/lib/social/friendsAvailability";
import { useThemeColors } from "@/hooks/useThemeColors";
import { useHomeShine } from "@/hooks/useHomeShine";
import { impactLight, impactMedium, notifySuccess } from "@/lib/platformFeedback";
import {
  parseFriendInviteCode,
  parseFriendInviteUrl,
} from "@/lib/friendInvite";

export default function HomeScreen() {
  const { inviteCode, useRoomCode } = useLocalSearchParams<{ inviteCode?: string; useRoomCode?: string }>();
  const isFocused = useIsFocused();
  const { height: windowHeight } = useWindowDimensions();
  const primaryActionsOffset = Math.min(36, Math.max(0, (windowHeight - 650) * 0.18));
  const insets = useSafeAreaInsets();
  const { isDark, colors } = useThemeColors();
  const { topPadding, bottomPadding } = useScreenPadding(insets);

  const buttonScale = useSharedValue(1);
  const searchPulse = useSharedValue(0.6);
  const navigatedRef = useRef(false);
  const [isFriendsModalOpen, setIsFriendsModalOpen] = useState(false);
  const [isHowToPlayOpen, setIsHowToPlayOpen] = useState(false);
  const [friendRoomInput, setFriendRoomInput] = useState("");
  const playerIdentity = usePlayerIdentity();
  const { acceptedRoom, consumeAcceptedRoom, clearRematchFriend, nameFor, availability } = useSocial();
  /** Set while joining the room reserved by an accepted friend invite. */
  const [inviteMatch, setInviteMatch] = useState<{ friendName: string; startedAt: number } | null>(null);
  const inviteMatchActiveRef = useRef(false);
  /** Why joining the invited match stopped; shown with a Close button. */
  const [inviteMatchFailureMessage, setInviteMatchFailureMessage] = useState<string | null>(null);

  const {
    setCallbacks,
    matchStatus,
    flowState,
    matchInfo,
    retryDelayMs,
    connect,
    disconnect,
    lastError,
    queuePosition,
    friendRoomStatus,
    friendRoomCode,
    friendRoomError,
    friendRoomExpiresAt,
    createFriendRoom,
    joinFriendRoom,
    leaveFriendRoom,
    clearFriendRoomError,
    requestGameState,
  } = useGameWebSocket();

  const isSearching = matchStatus === "queueing" || matchStatus === "matched";
  const { randomShineStyle, friendsShineStyle, canAnimate } = useHomeShine(isFocused);
  const isFriendFlowActive = friendRoomStatus !== "idle";
  const showFriendsModal = (isFriendsModalOpen || isFriendFlowActive) && !inviteMatch;

  const openMatch = useCallback(
    (info: MatchInfo) => {
      if (navigatedRef.current) return;
      navigatedRef.current = true;
      // A match not started from an invite forgets the last invite friend; its
      // results screen asks the server whether the new opponent is a friend.
      if (!inviteMatchActiveRef.current) clearRematchFriend();
      inviteMatchActiveRef.current = false;
      setInviteMatch(null);
      setInviteMatchFailureMessage(null);
      setIsFriendsModalOpen(false);
      setFriendRoomInput("");
      if (info.matchType === "friend") {
        requestGameState();
      }
      notifySuccess();
      router.push({
        pathname: "/game",
        params: {
          gameId: info.gameId,
          playerRole: info.playerRole,
          opponentName: info.opponentName,
          opponentPlayerId: info.opponentPlayerId,
        },
      });
    },
    [requestGameState, clearRematchFriend],
  );

  // Registered whenever home is in front; the game screen registers its own
  // while it is open and clears them when it closes.
  useEffect(() => {
    if (!isFocused) return;
    setCallbacks({
      onMatchFound: openMatch,
      onError: (message) => {
        console.warn("WebSocket error:", message);
      },
    });
  }, [isFocused, openMatch, setCallbacks]);

  useEffect(() => () => setCallbacks({}), [setCallbacks]);

  // A friend invite was accepted (here or by the friend): join the reserved room.
  useEffect(() => {
    if (!isFocused || !acceptedRoom) return;
    consumeAcceptedRoom();
    navigatedRef.current = false;
    setIsFriendsModalOpen(false);
    setFriendRoomInput("");
    clearFriendRoomError();
    setInviteMatchFailureMessage(null);
    inviteMatchActiveRef.current = true;
    setInviteMatch({ friendName: nameFor(acceptedRoom.playerId), startedAt: Date.now() });
    joinFriendRoom(acceptedRoom.roomCode);
  }, [isFocused, acceptedRoom, consumeAcceptedRoom, clearFriendRoomError, joinFriendRoom, nameFor]);

  // Never leave "Starting match" up forever: stop on a room error, a failed
  // connection, or when the match has not started in time.
  useEffect(() => {
    if (!inviteMatch || inviteMatchFailureMessage) return;
    const check = () => {
      const progress = inviteMatchProgress({
        flowState,
        roomStatus: friendRoomStatus,
        roomError: friendRoomError,
        elapsedMs: Date.now() - inviteMatch.startedAt,
      });
      if (progress.kind === "started") {
        // The server paired us but no match callback reached home (e.g. a
        // closing screen cleared it): open the game from the match details.
        if (matchInfo) openMatch(matchInfo);
        return true;
      }
      if (progress.kind === "failed") {
        leaveFriendRoom();
        setInviteMatchFailureMessage(progress.message);
        return true;
      }
      return false;
    };
    if (check()) return;
    const remainingMs = inviteMatch.startedAt + INVITE_MATCH_TIMEOUT_MS - Date.now();
    const timer = setTimeout(check, Math.max(0, remainingMs));
    return () => clearTimeout(timer);
  }, [
    inviteMatch,
    inviteMatchFailureMessage,
    friendRoomError,
    friendRoomStatus,
    flowState,
    matchInfo,
    leaveFriendRoom,
    openMatch,
  ]);

  const handleCancelInviteMatch = useCallback(() => {
    impactLight();
    setInviteMatchFailureMessage(null);
    leaveFriendRoom();
    clearFriendRoomError();
    inviteMatchActiveRef.current = false;
    setInviteMatch(null);
  }, [leaveFriendRoom, clearFriendRoomError]);

  const isErrorState =
    flowState === "error_recoverable" ||
    flowState === "error_backoff" ||
    flowState === "error_fatal";
  const showSearchModal = isSearching || isErrorState;

  const [backoffCountdown, setBackoffCountdown] = useState(0);

  useEffect(() => {
    if (flowState === "error_backoff" && retryDelayMs > 0) {
      setBackoffCountdown(Math.ceil(retryDelayMs / 1000));
      const interval = setInterval(() => {
        setBackoffCountdown((prev) => {
          if (prev <= 1) {
            clearInterval(interval);
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
      return () => clearInterval(interval);
    }

    setBackoffCountdown(0);
  }, [flowState, retryDelayMs]);

  useEffect(() => {
    if (isSearching && canAnimate) {
      searchPulse.value = withRepeat(
        withSequence(withTiming(1, { duration: 1000 }), withTiming(0.6, { duration: 1000 })),
        -1,
        true
      );
    } else {
      searchPulse.value = 0.6;
    }
    return () => cancelAnimation(searchPulse);
  }, [isSearching, canAnimate, searchPulse]);

  useEffect(() => {
    if (!canAnimate) buttonScale.set(1);
  }, [canAnimate, buttonScale]);

  const buttonAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: buttonScale.value }],
  }));

  const searchPulseStyle = useAnimatedStyle(() => ({
    opacity: searchPulse.value,
  }));

  const handlePressIn = () => {
    if (!canAnimate) return;
    buttonScale.set(withSpring(0.95));
  };

  const handlePressOut = () => {
    if (!canAnimate) return;
    buttonScale.set(withSpring(1));
  };

  const handleFindMatch = useCallback(() => {
    impactMedium();
    navigatedRef.current = false;
    setIsFriendsModalOpen(false);
    setFriendRoomInput("");
    clearFriendRoomError();
    connect();
  }, [clearFriendRoomError, connect]);

  const handleCancelSearch = useCallback(() => {
    impactLight();
    disconnect();
  }, [disconnect]);

  const handleOpenFriends = useCallback(() => {
    impactLight();
    if (isSearching || isErrorState) {
      disconnect();
    }
    clearFriendRoomError();
    setIsFriendsModalOpen(true);
  }, [isSearching, isErrorState, disconnect, clearFriendRoomError]);

  const handleCreateFriendRoom = useCallback(() => {
    impactMedium();
    setIsFriendsModalOpen(true);
    const started = createFriendRoom();
    if (!started) {
      return;
    }
  }, [createFriendRoom]);

  const handleJoinFriendRoom = useCallback(() => {
    impactMedium();
    setIsFriendsModalOpen(true);
    const started = joinFriendRoom(friendRoomInput);
    if (!started) {
      return;
    }
  }, [friendRoomInput, joinFriendRoom]);

  const handleCloseFriendsModal = useCallback(() => {
    impactLight();
    leaveFriendRoom();
    clearFriendRoomError();
    setIsFriendsModalOpen(false);
    setFriendRoomInput("");
  }, [leaveFriendRoom, clearFriendRoomError]);

  const handleOpenFriendList = useCallback(() => {
    impactLight();
    setIsFriendsModalOpen(false);
    setFriendRoomInput("");
    clearFriendRoomError();
    router.push("/friend-list");
  }, [clearFriendRoomError]);

  const handleOpenSettings = useCallback(() => {
    impactLight();
    router.push("/settings");
  }, []);

  const handleOpenHowToPlay = useCallback(() => {
    impactLight();
    setIsHowToPlayOpen(true);
  }, []);

  const handleCloseHowToPlay = useCallback(() => {
    setIsHowToPlayOpen(false);
  }, []);

  const handleFriendRoomInput = useCallback(
    (value: string) => {
      const next = value
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "")
        .slice(0, ROOM_CODE_LENGTH);
      if (friendRoomError) {
        clearFriendRoomError();
      }
      setFriendRoomInput(next);
    },
    [friendRoomError, clearFriendRoomError],
  );

  const handleIncomingInvite = useCallback(
    (url: string) => {
      const roomCode = parseFriendInviteUrl(url);
      if (!roomCode) return;

      setFriendRoomInput(roomCode);
      clearFriendRoomError();
      setIsFriendsModalOpen(true);
    },
    [clearFriendRoomError],
  );

  const handleIncomingInviteCode = useCallback(
    (rawCode: unknown) => {
      const roomCode = parseFriendInviteCode(rawCode);
      if (!roomCode) return;

      setFriendRoomInput(roomCode);
      clearFriendRoomError();
      setIsFriendsModalOpen(true);
    },
    [clearFriendRoomError],
  );

  useEffect(() => {
    let mounted = true;

    Linking.getInitialURL()
      .then((url) => {
        if (mounted && url) {
          handleIncomingInvite(url);
        }
      })
      .catch(() => {
        // Ignore malformed or unavailable initial deep-link data.
      });

    const subscription = Linking.addEventListener("url", ({ url }) => {
      handleIncomingInvite(url);
    });

    return () => {
      mounted = false;
      subscription.remove();
    };
  }, [handleIncomingInvite]);

  useEffect(() => {
    handleIncomingInviteCode(inviteCode);
  }, [handleIncomingInviteCode, inviteCode]);

  // The Friends screen's "use a room code" fallback.
  useEffect(() => {
    if (useRoomCode !== "1") return;
    router.setParams({ useRoomCode: undefined });
    clearFriendRoomError();
    setIsFriendsModalOpen(true);
  }, [useRoomCode, clearFriendRoomError]);

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}> 
      <LinearGradient
        colors={
          isDark
            ? ["#1a1a2e", "#2d2d4a", "#1a1a2e"]
            : ["#f8f9ff", "#e8e9ff", "#f8f9ff"]
        }
        style={StyleSheet.absoluteFill}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 1 }}
      />

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[
          styles.content,
          { paddingTop: topPadding + 8, paddingBottom: bottomPadding + 20 },
        ]}
        showsVerticalScrollIndicator={false}
        bounces={false}
      >
        <HomeHero
          colors={colors}
          playerName={playerIdentity.displayName}
          onOpenSettings={handleOpenSettings}
        />

        <View
          style={[
            styles.primaryActionsArea,
            windowHeight < 650 && styles.primaryActionsAreaCompact,
            { transform: [{ translateY: -primaryActionsOffset }] },
          ]}
        >
          <HomePlayActions
            colors={colors}
            randomShineStyle={randomShineStyle}
            friendsShineStyle={friendsShineStyle}
            buttonAnimatedStyle={buttonAnimatedStyle}
            isSearching={isSearching}
            onOpenHowToPlay={handleOpenHowToPlay}
            onOpenFriends={handleOpenFriends}
            onFindMatch={handleFindMatch}
            onPressIn={handlePressIn}
            onPressOut={handlePressOut}
          />
        </View>
        <HomeSecondaryActions
          colors={colors}
          onOpenGallery={() => {
            impactLight();
            router.push("/gallery");
          }}
        />
      </ScrollView>

      {isFocused && (
        <HomeHowToPlayModal visible={isHowToPlayOpen} onClose={handleCloseHowToPlay} />
      )}

      {isFocused && (
        <MatchmakingModal
          visible={showSearchModal}
          colors={colors}
          flowState={flowState}
          lastErrorMessage={lastError?.message}
          backoffCountdown={backoffCountdown}
          queuePosition={queuePosition}
          searchPulseStyle={searchPulseStyle}
          onCancel={handleCancelSearch}
          onRetry={() => {
            disconnect();
            setTimeout(() => handleFindMatch(), 100);
          }}
        />
      )}

      {isFocused && (
        <InviteMatchModal
          visible={inviteMatch !== null}
          colors={colors}
          friendName={inviteMatch?.friendName ?? "your friend"}
          error={inviteMatch ? inviteMatchFailureMessage : null}
          onCancel={handleCancelInviteMatch}
        />
      )}

      {isFocused && (
        <FriendsMatchModal
          visible={showFriendsModal}
          colors={colors}
          status={friendRoomStatus}
          roomCode={friendRoomCode}
          roomError={friendRoomError}
          roomExpiresAt={friendRoomExpiresAt}
          roomInput={friendRoomInput}
          onRoomInputChange={handleFriendRoomInput}
          onCreateRoom={handleCreateFriendRoom}
          onJoinRoom={handleJoinFriendRoom}
          onClose={handleCloseFriendsModal}
          gameCenter={
            Platform.OS === "ios"
              ? {
                  status: describeGameCenterStatus(availability, playerIdentity.displayName).label,
                  onPress: handleOpenFriendList,
                }
              : undefined
          }
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scroll: {
    flex: 1,
  },
  content: {
    flexGrow: 1,
    paddingHorizontal: 24,
  },
  primaryActionsArea: {
    flexGrow: 1,
    justifyContent: "center",
    paddingVertical: 16,
  },
  primaryActionsAreaCompact: {
    paddingVertical: 4,
  },
});
