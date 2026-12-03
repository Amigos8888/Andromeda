import { create } from "zustand";
import { createAuthProfileSlice } from "./slices/authProfileSlice";
import { createCallWebRtcSlice } from "./slices/callWebRtcSlice";
import { createChatHistorySlice } from "./slices/chatHistorySlice";
import { createFriendsPresenceSlice } from "./slices/friendsPresenceSlice";
import { createScreenStreamSlice } from "./slices/screenStreamSlice";
import { createSettingsUiSlice } from "./slices/settingsUiSlice";
import { registerStoreSubscribe } from "./slices/storeShared";
import type { AppStoreState, ToastNotice } from "./slices/types";
import { createVoiceAudioSlice } from "./slices/voiceAudioSlice";

export type { AppStoreState, ToastNotice };

export const useAppStore = create<AppStoreState>()((...args) => ({
  ...createAuthProfileSlice(...args),
  ...createFriendsPresenceSlice(...args),
  ...createVoiceAudioSlice(...args),
  ...createCallWebRtcSlice(...args),
  ...createScreenStreamSlice(...args),
  ...createChatHistorySlice(...args),
  ...createSettingsUiSlice(...args),
}));

registerStoreSubscribe((listener) => useAppStore.subscribe(listener));

if (import.meta.env.DEV && typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>).__ANDROMEDA_STORE__ =
    useAppStore;
}
