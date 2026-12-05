import { blackBox } from "../../features/diagnostics/blackBox";
import {
  setGlobalHotkeysConfig,
  setPttConfig,
  updateCallRuntimeState,
} from "../../services/tauriBridge";
import type { AudioSettings } from "../../types/app";
import { soundFX } from "../../utils/sounds";
import { audioEngine } from "../../webrtc/audioEngine";
import { meshManager } from "../../webrtc/meshManager";
import {
  broadcastMediaStateToRoom,
  initialAudio,
  initialStreamVolume,
  isPlainObject,
  normKey,
  readStorageArray,
  readStorageObject,
  STORAGE_KEYS,
  writeStorage,
} from "./storeShared";
import type { AppSliceCreator, VoiceAudioSlice } from "./types";

function buildInitialPeerVolumes(): Record<string, number> {
  const storedPeerVolumes = readStorageObject<Record<string, unknown>>(
    STORAGE_KEYS.peerVolumes,
    {}
  );
  const initialPeerVolumes: Record<string, number> = {};
  for (const [k, v] of Object.entries(storedPeerVolumes)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      initialPeerVolumes[normKey(k)] = Math.max(0, Math.min(200, Math.round(v)));
    }
  }
  const rawFriends = readStorageArray<unknown>(
    STORAGE_KEYS.friends,
    readStorageArray<unknown>(STORAGE_KEYS.legacyFriends, [])
  );
  for (const raw of rawFriends) {
    if (!isPlainObject(raw) || typeof raw.userId !== "string" || !raw.userId.trim()) {
      continue;
    }
    const k = normKey(raw.userId);
    if (initialPeerVolumes[k] === undefined) {
      initialPeerVolumes[k] =
        typeof raw.volume === "number" && Number.isFinite(raw.volume)
          ? Math.max(0, Math.min(200, Math.round(raw.volume)))
          : 100;
    }
  }
  return initialPeerVolumes;
}

const initialPeerVolumes = buildInitialPeerVolumes();
let mutedBeforeDeafen = false;
const VOLUME_STORAGE_DEBOUNCE_MS = 600;
let peerVolumesStorageTimer: number | null = null;
let pendingPeerVolumesSnapshot: Record<string, number> | null = null;
let streamVolumeStorageTimer: number | null = null;
let pendingStreamVolumeSnapshot: number | null = null;

function schedulePersistPeerVolumesStorage(
  volumes: Record<string, number>
): void {
  pendingPeerVolumesSnapshot = volumes;
  if (peerVolumesStorageTimer !== null) {
    window.clearTimeout(peerVolumesStorageTimer);
  }
  peerVolumesStorageTimer = window.setTimeout(() => {
    peerVolumesStorageTimer = null;
    if (pendingPeerVolumesSnapshot !== null) {
      writeStorage(STORAGE_KEYS.peerVolumes, pendingPeerVolumesSnapshot);
      pendingPeerVolumesSnapshot = null;
    }
  }, VOLUME_STORAGE_DEBOUNCE_MS);
}

function schedulePersistStreamVolumeStorage(volume: number): void {
  pendingStreamVolumeSnapshot = volume;
  if (streamVolumeStorageTimer !== null) {
    window.clearTimeout(streamVolumeStorageTimer);
  }
  streamVolumeStorageTimer = window.setTimeout(() => {
    streamVolumeStorageTimer = null;
    if (pendingStreamVolumeSnapshot !== null) {
      writeStorage(STORAGE_KEYS.streamVolume, pendingStreamVolumeSnapshot);
      pendingStreamVolumeSnapshot = null;
    }
  }, VOLUME_STORAGE_DEBOUNCE_MS);
}

export function flushPendingVolumeStorage(): void {
  if (peerVolumesStorageTimer !== null) {
    window.clearTimeout(peerVolumesStorageTimer);
    peerVolumesStorageTimer = null;
  }
  if (pendingPeerVolumesSnapshot !== null) {
    writeStorage(STORAGE_KEYS.peerVolumes, pendingPeerVolumesSnapshot);
    pendingPeerVolumesSnapshot = null;
  }
  if (streamVolumeStorageTimer !== null) {
    window.clearTimeout(streamVolumeStorageTimer);
    streamVolumeStorageTimer = null;
  }
  if (pendingStreamVolumeSnapshot !== null) {
    writeStorage(STORAGE_KEYS.streamVolume, pendingStreamVolumeSnapshot);
    pendingStreamVolumeSnapshot = null;
  }
}

export const createVoiceAudioSlice: AppSliceCreator<VoiceAudioSlice> = (
  set,
  get
) => ({
  audioSettings: initialAudio,
  streamVolume: initialStreamVolume,
  muted: false,
  deafened: false,
  pttHeld: false,
  speakingPeers: {},
  peerVolumes: initialPeerVolumes,
  capturingPttKey: false,
  capturingHotkeyTarget: null,
  uipiBlocked: false,
  micErrorBanner: null,

  setFriendVolume: (userId, volume) => {
    const key = normKey(userId);
    const clamped = Math.max(0, Math.min(200, Math.round(volume)));
    audioEngine.setPeerVolume(userId, clamped);

    const prevVolumes = get().peerVolumes;
    if (prevVolumes[key] === clamped) return;

    const nextPeerVolumes = {
      ...prevVolumes,
      [key]: clamped,
    };
    schedulePersistPeerVolumesStorage(nextPeerVolumes);
    set({ peerVolumes: nextPeerVolumes });
  },

  updateAudioSettings: async (patch, restartMic = false) => {
    const next: AudioSettings = {
      ...get().audioSettings,
      ...patch,
    };
    writeStorage(STORAGE_KEYS.audio, next);
    set({ audioSettings: next });

    if (
      patch.uiSoundsVolume !== undefined ||
      patch.uiSoundsMuted !== undefined
    ) {
      soundFX.setUiSoundSettings(next.uiSoundsVolume, next.uiSoundsMuted);
    }
    if (
      patch.inputDeviceId !== undefined ||
      patch.outputDeviceId !== undefined ||
      patch.noiseSuppression !== undefined
    ) {
      blackBox.logVoice(
        "INFO",
        `Audio settings changed: input=${next.inputDeviceId} | output=${next.outputDeviceId} | rnnoise=${next.noiseSuppression}`
      );
    }

    if (patch.outputDeviceId !== undefined) {
      soundFX.setOutputDevice(next.outputDeviceId);
    }

    if (patch.pttEnabled !== undefined || patch.pttVkCode !== undefined) {
      await setPttConfig(next.pttEnabled, next.pttVkCode);
      if (!next.pttEnabled) {
        set({ pttHeld: false });
      }
    }

    if (
      patch.muteHotkeyVk !== undefined ||
      patch.muteHotkeyMods !== undefined ||
      patch.deafenHotkeyVk !== undefined ||
      patch.deafenHotkeyMods !== undefined
    ) {
      await setGlobalHotkeysConfig(
        next.muteHotkeyVk,
        next.muteHotkeyMods,
        next.deafenHotkeyVk,
        next.deafenHotkeyMods
      );
    }

    if (restartMic && get().activeRoomId) {
      try {
        await meshManager.restartMicrophoneWithSettings(next);
        if (get().micErrorBanner) {
          set({ micErrorBanner: null });
        }
      } catch (err) {
        blackBox.logUiActionError("voice_apply_mic_settings", err);
        set({
          micErrorBanner:
            "Микрофон недоступен или занят другим приложением — проверьте настройки звука",
        });
        get().pushToast("Не удалось применить настройки микрофона", "error");
      }
    } else {
      meshManager.updateSettings(next, get().networkSettings);
    }
  },

  setStreamVolume: (volume) => {
    const clamped = Math.max(0, Math.min(200, Math.round(volume)));
    audioEngine.setStreamVolume(clamped);
    if (get().streamVolume === clamped) return;
    schedulePersistStreamVolumeStorage(clamped);
    set({ streamVolume: clamped });
  },

  toggleMute: () => {
    const nextMuted = !get().muted;
    const nextDeafened = nextMuted ? get().deafened : false;
    if (!nextDeafened) {
      mutedBeforeDeafen = false;
    }
    set({ muted: nextMuted, deafened: nextDeafened });

    audioEngine.setMuted(nextMuted);
    if (!nextDeafened) {
      audioEngine.setDeafened(false);
      soundFX.setDeafened(false);
    }
    soundFX.playMuteToggle(nextMuted);
    void updateCallRuntimeState(
      Boolean(get().activeRoomId),
      nextMuted,
      nextDeafened
    );

    broadcastMediaStateToRoom(get());
  },

  toggleDeafen: () => {
    const nextDeafened = !get().deafened;
    let nextMuted: boolean;
    if (nextDeafened) {
      mutedBeforeDeafen = get().muted;
      nextMuted = true;
    } else {
      nextMuted = mutedBeforeDeafen;
      mutedBeforeDeafen = false;
    }
    set({ deafened: nextDeafened, muted: nextMuted });

    audioEngine.setDeafened(nextDeafened);
    audioEngine.setMuted(nextMuted);
    soundFX.setDeafened(nextDeafened);
    if (!nextDeafened) {
      soundFX.playMuteToggle(false);
    }
    void updateCallRuntimeState(
      Boolean(get().activeRoomId),
      nextMuted,
      nextDeafened
    );

    broadcastMediaStateToRoom(get());
  },

  setCapturingPttKey: (capturing) => set({ capturingPttKey: capturing }),

  setCapturingHotkeyTarget: (target) => set({ capturingHotkeyTarget: target }),

  clearGlobalHotkey: async (target) => {
    if (target === "mute") {
      await get().updateAudioSettings({
        muteHotkeyVk: 0,
        muteHotkeyMods: 0,
        muteHotkeyLabel: "",
      });
    } else {
      await get().updateAudioSettings({
        deafenHotkeyVk: 0,
        deafenHotkeyMods: 0,
        deafenHotkeyLabel: "",
      });
    }
  },

  setMicErrorBanner: (message) => set({ micErrorBanner: message }),
});
