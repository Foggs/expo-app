# SketchDuel

## Overview

SketchDuel is a turn-based multiplayer drawing game built with Expo React Native for the frontend and an Express backend. Players take turns drawing on a shared canvas in real-time, competing across iOS, Android, and web platforms. The project aims to provide an engaging and accessible drawing game experience with a focus on real-time interaction and competitive play.

## User Preferences

Preferred communication style: Simple, everyday language.

## System Architecture

### Frontend
- **Framework**: Expo SDK with React Native
- **Navigation**: Expo Router with file-based routing
- **State Management**: React Query for server state, GoF State Pattern machines for game flow (MatchFlowMachine, TurnFlowMachine), React hooks for local state
- **UI/UX**: React Native core components with custom styling, Reanimated for animations, shared constants for theming (Colors). WCAG AA contrast, accessibility labels, roles, and live regions are implemented.
- **Design Pattern**: Component-based architecture and GoF State Pattern for game lifecycle.
- **Shared Components**: `BaseModal` for consistent modal UI, `platformFeedback` helpers for cross-platform haptics. Game UI components (`GameHeader`, `GameToolbar`, `GameTurnIndicator`, `DrawingThumbnail`) are wrapped with `React.memo`. Theme colors accessed via `useThemeColors` hook (not raw `useColorScheme`).

### Backend
- **Framework**: Express running on Node.js
- **API Structure**: REST API with `/api` prefix
- **Storage Pattern**: Interface-based abstraction (`IStorage`) with an in-memory implementation (`MemStorage`) designed for swappable database integration
- **CORS**: Dynamic origin handling for Replit domains and localhost.

### Data Layer
- **ORM**: Drizzle ORM with PostgreSQL dialect
- **Schema**: Defined in `shared/schema.ts` with Zod validation
- **Migrations**: Managed by `drizzle-kit`
- **Models**: Users and GalleryDrawings tables.

### Cross-Platform
- Platform-specific code handling for web vs. native, safe area insets, and conditional haptic feedback.

### Build System
- **Development**: Concurrent Expo and Express servers.
- **Production**: Custom build script for static export and `esbuild` for server bundling.
- **Environment**: Replit environment variables for domain configuration.

### WebSocket Architecture
- **Server**: `ws` library on Express HTTP server (port 5000, path `/ws`).
- **Security**: Origin validation, Zod message validation, rate limiting, heartbeat, max message size, SVG path sanitization, color hex validation.
- **Match Hub**: `server/matchHub.ts` owns the matchmaking queue, friend rooms and active games (with their per-room and per-game locks) as one instance created by `setupWebSocket`; storage, clock and sending are injected. `server/websocket.ts` only handles the socket (origin, size and rate limits, heartbeat, authentication) and routes messages to the match hub and friend hub. Closing the server disposes both hubs. Fast race tests: `server/__tests__/match-hub.test.ts`.
- **Matchmaking**: Queue-based with automatic pairing and timeout protection.
- **Game Rooms**: Server-authoritative state, turn validation, opponent disconnect detection.
- **Live Drawing Sync**: Real-time stroke broadcasting with throttling and guaranteed stroke delivery.
- **Friends & Invites**: `server/friendHub.ts` keeps each session's Game Center friend IDs in memory, pushes mutual-only presence (online / in a game / Do Not Disturb / offline), applies each account's saved visibility (Visible, Appear Offline, Do Not Disturb; stored on `player_accounts`, enforced on the server), hides blocked pairs, and runs direct invites (30 s expiry, rate limits). Accepting reserves a private friend room for the two accounts. The app uses a separate foreground-only socket (`contexts/SocialContext.tsx`), a Friends screen (`app/friend-list.tsx`) and a global invite banner. See `docs/game-center.md`.
- **Protocol**: Every socket message (both directions, game and friends sockets) is defined once as Zod schemas in `shared/protocol.ts`, with types derived from them. It has no database imports because the app bundles it.
- **Client Connection**: Shared WebSocket via `WebSocketContext` with client-side Zod validation, send guards, and reconnection logic.
- **Friend Rooms (app)**: `lib/network/friendRoomSession.ts` is a React-free module owning the friend-room lifecycle: hosting a code, getting it back after a dropped connection, releasing a held code on leave, and joining an accepted invite's room with its "Starting match" timeout. `WebSocketContext` only connects it to the socket, match flow and clock. Decisions use the server's room error codes, never message text. Tests: `lib/network/__tests__/friendRoomSession.test.ts`.

### Game Features
- **Drawing Canvas**: `react-native-svg` with PanResponder for input, 12 colors, 5 brush sizes, eraser, undo, clear. Drawings accumulate across rounds, with previous rounds forming a non-editable background layer.
- **Game Timer**: 2-minute countdown per turn with auto-submit and visual state indicators.
- **State Machines**: Core `createMachine` factory with FIFO dispatch. `MatchFlowMachine` handles match lifecycle, `TurnFlowMachine` manages turn states. After a player submits a turn, `SUBMIT_SEND_OK` is dispatched to advance TurnFlow from `submitting_turn` → `awaiting_server_ack`. The `submitting_turn` state also handles `SERVER_GAME_STATE_ACK` and `SERVER_TURN_CHANGED` as safety-net transitions.
- **Results Screen**: Displays game stats, round-by-round cumulative drawing thumbnails, and an option to save to gallery. `GameStore` persists drawings across screens.
- **Gallery Feature**: Dedicated screen to view, save, and delete drawings from a PostgreSQL table.
- **Get Ready Modal**: 10-second countdown before a player's turn with haptic feedback and accessibility features.
- **Haptic Feedback**: Implemented for key game events (turn start, timer warnings, submits, match found, countdown ticks).

### Security
- **Helmet**: Full CSP.
- **Rate Limiting**: On API and WebSocket endpoints.
- **Body Size Limits**: Configured for JSON bodies and content-length checks.
- **Input Validation**: Zod schemas for all WebSocket messages and gallery submissions, SVG path sanitization, hex color validation.
- **Gallery Ownership**: Drawings are owned by the saving player's key (Game Center account or device); legacy rows are matched by a hash of the stored device token.
- **Player Identity**: iOS signs into Game Center automatically (`modules/game-center` native module, `contexts/PlayerIdentityContext.tsx`). The server verifies Apple's identity proof (`server/gameCenterVerifier.ts`) and links the device key to the account, so blocks, reports, matchmaking and gallery ownership follow the player across iPhones. Devices without Game Center keep their device identity. See `docs/game-center.md`.
- **Moderation Alerts**: `server/moderationAlerts.ts` owns report alerts end to end: the signed webhook sender (config passed in; `readModerationWebhookConfig` reads the env), claiming attempts, retry delays, the attempt limit (`MODERATION_ALERT_MAX_ATTEMPTS`, also passed to the storage claim query), resuming after restart, and moderator retries. Routes and `server/index.ts` share one instance. Tests inject in-memory storage and a fake sender (`moderation-notification-retry.test.ts`). See `docs/content-moderation.md`.
- **CORS & WebSocket Origin**: Dynamic and secure origin validation.
- **Game Abandonment**: Database status updates for disconnected players.
- **Matchmaking Timeout**: Accurate tracking of queue wait time.
- **Memory Leak Prevention**: Guards on timers and machine state cleanups. `useGameTimer` calls `onTimeUp` synchronously to avoid cleanup race conditions.

### SEO & Landing Page
- Landing page with Open Graph, Twitter cards, and JSON-LD structured data.
- Deep linking support for `sketchduel://` scheme.
- Mobile Web App meta tags for enhanced mobile experience.

## External Dependencies

### Database
- PostgreSQL (via `DATABASE_URL`)
- Drizzle ORM

### Third-Party Services
- Expo Services (Font loading, splash screen, secure storage, haptics)
- Google Fonts (`@expo-google-fonts/inter`)

### Key Runtime Libraries
- `expo-router`
- `react-native-reanimated`
- `react-native-gesture-handler`
- `react-native-safe-area-context`
- `expo-linear-gradient`
- `@tanstack/react-query`