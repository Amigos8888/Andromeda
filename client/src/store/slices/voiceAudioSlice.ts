import { blackBox } from "../../features/diagnostics/blackBox";
import { setPttConfig, updateCallRuntimeState } from "../../services/tauriBridge";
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
  sameId,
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

  setFriendVolume: (userId, volume) => {
    const key = normKey(userId);
    const clamped = Math.max(0, Math.min(200, Math.round(volume)));
    audioEngine.setPeerVolume(userId, clamped);

    const nextPeerVolumes = {
      ...get().peerVolumes,
      [key]: clamped,
    };
    writeStorage(STORAGE_KEYS.peerVolumes, nextPeerVolumes);

    const hasFriend = get().friends.some((f) => sameId(f.userId, userId));
    if (hasFriend) {
      const nextFriends = get().friends.map((f) =>
        sameId(f.userId, userId) ? { ...f, volume: clamped } : f
      );
      writeStorage(STORAGE_KEYS.friends, nextFriends);
      set({ peerVolumes: nextPeerVolumes, friends: nextFriends });
    } else {
      set({ peerVolumes: nextPeerVolumes });
    }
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

    if (restartMic && get().activeRoomId) {
      try {
        await meshManager.restartMicrophoneWithSettings(next);
      } catch (err) {
        blackBox.logUiActionError("voice_apply_mic_settings", err);
        get().pushToast("Не удалось применить настройки микрофона", "error");
      }
    } else {
      meshManager.updateSettings(next, get().networkSettings);
    }
  },

  setStreamVolume: (volume) => {
    const clamped = Math.max(0, Math.min(200, Math.round(volume)));
    audioEngine.setStreamVolume(clamped);
    writeStorage(STORAGE_KEYS.streamVolume, clamped);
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
});
