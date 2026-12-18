import { LinearGradient } from "expo-linear-gradient";
import { router, useLocalSearchParams, usePreventRemove } from "expo-router";
import React, { useEffect, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import {
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSpring,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import ResultsActionButtons from "@/components/ResultsActionButtons";
import ResultsPlayersInfo from "@/components/ResultsPlayersInfo";
import ResultsRoundGallery from "@/components/ResultsRoundGallery";
import ResultsStatsCard from "@/components/ResultsStatsCard";
import ContentSafetyActions from "@/components/ContentSafetyActions";
import { useSocial } from "@/contexts/SocialContext";
import { resultsMayClose } from "@/lib/social/resultsNavigation";
import { useScreenPadding } from "@/hooks/useScreenPadding";
import { useThemeColors } from "@/hooks/useThemeColors";
import {
  clearRoundDrawings,
  getRoundDrawings,
} from "@/lib/gameStore";
import type { RoundDrawing } from "@/lib/gameStore";
import { impactLight, impactMedium, notifySuccess } from "@/lib/platformFeedback";
import { showPlatformAlert } from "@/lib/platformDialogs";
import { apiRequest } from "@/lib/query-client";
import { getSessionToken } from "@/lib/sessionToken";

export default function ResultsScreen() {
  const params = useLocalSearchParams<{
    opponentName?: string | string[];
    gameId?: string | string[];
    opponentPlayerId?: string | string[];
  }>();
  const opponentName = Array.isArray(params.opponentName) ? params.opponentName[0] : params.opponentName;
  const gameId = Array.isArray(params.gameId) ? params.gameId[0] : params.gameId;
  const opponentPlayerId = Array.isArray(params.opponentPlayerId)
    ? params.opponentPlayerId[0]
    : params.opponentPlayerId;
  const social = useSocial();
  const rematchFriend = social.rematchFriend;
  const rematchState = !rematchFriend
    ? null
    : social.outgoing?.playerId === rematchFriend
      ? "waiting"
      : social.sending === rematchFriend
        ? "sending"
        : social.statuses[rematchFriend] === "online" && social.connected && !social.outgoing && !social.sending
          ? "ready"
          : "unavailable";
  // A regular match against a friend: ask the server whether the opponent is
  // a visible mutual friend. Asked again after the friends list reloads or a
  // friend comes online, since either can change the answer.
  const { findRematchFriend, loaded: friendsLoaded, connected: friendsConnected } = social;
  const activeFriendsKey = Object.keys(social.statuses)
    .filter((playerId) => social.statuses[playerId] !== "offline")
    .sort()
    .join("\n");
  useEffect(() => {
    if (rematchFriend || !opponentPlayerId || !friendsLoaded || !friendsConnected) return;
    findRematchFriend(opponentPlayerId);
  }, [rematchFriend, opponentPlayerId, friendsLoaded, friendsConnected, activeFriendsKey, findRematchFriend]);

  const insets = useSafeAreaInsets();
  const { isDark, colors } = useThemeColors();
  const { topPadding, bottomPadding } = useScreenPadding(insets);

  const [drawings, setDrawings] = useState<RoundDrawing[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [isSaved, setIsSaved] = useState(false);
  const [preventBack, setPreventBack] = useState(true);

  const cardScale = useSharedValue(0.8);
  const cardOpacity = useSharedValue(0);

  usePreventRemove(preventBack, ({ data, repeat }) => {
    // Never pop back into a completed game. Intentional replacements (Home,
    // Play Again, or the empty-results redirect) may leave, and so may an
    // accepted invite, which returns to home to start its match.
    if (resultsMayClose({ actionType: data.action.type, inviteAccepted: social.acceptedRoom !== null })) {
      setPreventBack(false);
      repeat();
    }
  });

  useEffect(() => {
    const saved = getRoundDrawings();
    if (saved.length === 0 && !opponentName) {
      router.replace("/");
      return;
    }
    setDrawings(saved);
    cardScale.value = withDelay(200, withSpring(1, { damping: 12 }));
    cardOpacity.value = withDelay(200, withSpring(1));

    return () => {
      clearRoundDrawings();
    };
  }, [cardScale, cardOpacity, opponentName]);

  const cardStyle = useAnimatedStyle(() => ({
    transform: [{ scale: cardScale.value }],
    opacity: cardOpacity.value,
  }));

  const handlePlayAgain = () => {
    impactMedium();
    router.replace("/");
  };

  const handleHome = () => {
    impactLight();
    router.replace("/");
  };

  const handleSaveToGallery = async () => {
    if (isSaving || isSaved) return;
    setIsSaving(true);
    impactMedium();

    try {
      if (drawings.length === 0) {
        showPlatformAlert("No Drawings", "There are no drawings to save.", undefined, "No drawings to save.");
        setIsSaving(false);
        return;
      }

      const lastDrawing = drawings.reduce((a, b) => (a.round >= b.round ? a : b), drawings[0]);
      const token = await getSessionToken();
      await apiRequest("POST", "/api/gallery", {
        playerName: "You",
        opponentName: opponentName ?? "Opponent",
        strokes: lastDrawing.strokes,
        roundCount: Math.max(...drawings.map((d) => d.round)),
        sessionToken: token,
      });

      setIsSaved(true);
      notifySuccess();
    } catch {
      showPlatformAlert(
        "Error",
        "Failed to save drawing. Please try again.",
        undefined,
        "Failed to save drawing. Please try again."
      );
    } finally {
      setIsSaving(false);
    }
  };

  const roundNumbers = [...new Set(drawings.map((d) => d.round))].sort((a, b) => a - b);

  const playerRole =
    drawings.find((d) => d.playerRole === "player1" || d.playerRole === "player2")
      ?.playerRole ?? "player1";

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
        style={styles.scrollView}
        contentContainerStyle={[
          styles.content,
          { paddingTop: topPadding + 20, paddingBottom: bottomPadding + 20 },
        ]}
      >
        <View style={styles.header}>
          <Text
            style={[styles.title, { color: colors.text }]}
            accessibilityRole="header"
            accessibilityLiveRegion="polite"
          >
            Game Complete!
          </Text>
          <Text style={[styles.subtitle, { color: colors.textSecondary }]}>Great match!</Text>
        </View>

        <ResultsStatsCard colors={colors} cardStyle={cardStyle} />

        <ResultsRoundGallery
          colors={colors}
          roundNumbers={roundNumbers}
          drawings={drawings}
          playerRole={playerRole}
          opponentName={opponentName}
        />

        <ContentSafetyActions
          colors={colors}
          gameId={gameId}
          opponentPlayerId={opponentPlayerId}
        />

        <ResultsPlayersInfo colors={colors} opponentName={opponentName} />

        <ResultsActionButtons
          colors={colors}
          drawingsLength={drawings.length}
          isSaving={isSaving}
          isSaved={isSaved}
          onSaveToGallery={handleSaveToGallery}
          onPlayAgain={handlePlayAgain}
          onHome={handleHome}
          onViewGallery={() => router.push("/gallery")}
          rematch={
            rematchFriend && rematchState
              ? {
                  friendName: social.nameFor(rematchFriend),
                  state: rematchState,
                  onPress: () => {
                    impactMedium();
                    social.inviteFriend(rematchFriend);
                  },
                  onCancel: () => {
                    impactLight();
                    social.cancelInvite();
                  },
                }
              : undefined
          }
        />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollView: {
    flex: 1,
  },
  content: {
    paddingHorizontal: 24,
  },
  header: {
    alignItems: "center",
    gap: 8,
    marginBottom: 24,
  },
  title: {
    fontSize: 32,
    fontFamily: "Inter_700Bold",
  },
  subtitle: {
    fontSize: 16,
    fontFamily: "Inter_400Regular",
  },
});
