import { blackBox } from "../../features/diagnostics/blackBox";
import { setScreenSharePriority } from "../../services/tauriBridge";
import type { StreamQualityConfig } from "../../types/app";
import { meshManager } from "../../webrtc/meshManager";
import {
  getResolutionLabel,
  getTargetBitrateMbps,
  sanitizeStreamConfig,
} from "../../webrtc/screenCapture";
import {
  broadcastMediaStateToRoom,
  initialStream,
  normKey,
  STORAGE_KEYS,
  writeStorage,
} from "./storeShared";
import type { AppSliceCreator, ScreenStreamSlice } from "./types";

let screenShareStartInFlight = false;

export const createScreenStreamSlice: AppSliceCreator<ScreenStreamSlice> = (
  set,
  get
) => ({
  streamConfig: initialStream,
  localScreenStream: null,
  remoteScreens: {},
  focusedStreamPeerId: null,
  streamViewerVisible: true,
  streamConfigOpen: false,

  setStreamConfig: (patch) => {
    const prev = get().streamConfig;
    const merged = sanitizeStreamConfig({ ...prev, ...patch });
    const next: StreamQualityConfig =
      (patch.fps !== undefined || patch.resolution !== undefined) &&
      patch.bitrateMbps === undefined
        ? {
            ...merged,
            bitrateMbps: getTargetBitrateMbps(merged.resolution, merged.fps),
          }
        : merged;
    writeStorage(STORAGE_KEYS.stream, next);
    meshManager.setStreamQualityConfig(next);
    set({ streamConfig: next });
  },

  updateLiveStreamConfig: async (patch) => {
    const prev = get().streamConfig;
    const merged = sanitizeStreamConfig({ ...prev, ...patch });
    const next: StreamQualityConfig =
      (patch.fps !== undefined || patch.resolution !== undefined) &&
      patch.bitrateMbps === undefined
        ? {
            ...merged,
            bitrateMbps: getTargetBitrateMbps(merged.resolution, merged.fps),
          }
        : merged;
    writeStorage(STORAGE_KEYS.stream, next);
    meshManager.setStreamQualityConfig(next);
    set({ streamConfig: next });
    if (get().localScreenStream) {
      await meshManager.updateActiveScreenShareConfig(next);
      get().pushToast(
        `Стрим обновлён на лету: ${getResolutionLabel(next.resolution)} · ${next.fps} FPS · ${next.bitrateMbps} Мбит/с`,
        "info"
      );
    }
  },

  startScreenShare: async (config) => {
    if (screenShareStartInFlight) return;
    screenShareStartInFlight = true;
    const safeConfig = sanitizeStreamConfig(config);
    get().setStreamConfig(safeConfig);
    try {
      const { stream, audioFallback } =
        await meshManager.startScreenShare(safeConfig);
      void setScreenSharePriority(true);
      set({
        localScreenStream: stream,
        focusedStreamPeerId: "__self__",
        streamViewerVisible: true,
        streamConfigOpen: false,
      });

      broadcastMediaStateToRoom(get());

      if (audioFallback) {
        get().pushToast(
          "Системный звук недоступен для выбранного окна/устройства — стрим запущен без звука",
          "info"
        );
      } else {
        get().pushToast(
          `Стрим запущен: ${getResolutionLabel(safeConfig.resolution)} @ ${safeConfig.fps} FPS (${safeConfig.bitrateMbps} Мбит/с)`,
          "success"
        );
      }
    } catch (err) {
      void setScreenSharePriority(false);
      const msg =
        err instanceof Error && err.name === "NotAllowedError"
          ? "Выбор окна отменен"
          : "Не удалось запустить захват экрана";
      if (!(err instanceof Error && err.name === "NotAllowedError")) {
        blackBox.logError(
          "SCREEN_SHARE_START_ERROR",
          err instanceof Error ? err.message : String(err)
        );
      }
      get().pushToast(msg, "info");
    } finally {
      screenShareStartInFlight = false;
    }
  },

  stopScreenShare: () => {
    meshManager.stopScreenShare();
    void setScreenSharePriority(false);
    set((prev) => {
      const remainingRemote = Object.keys(prev.remoteScreens)[0] ?? null;
      return {
        localScreenStream: null,
        focusedStreamPeerId:
          prev.focusedStreamPeerId === "__self__"
            ? remainingRemote
            : prev.focusedStreamPeerId,
      };
    });

    broadcastMediaStateToRoom(get());
  },

  setFocusedStreamPeerId: (peerId) => {
    set({ focusedStreamPeerId: peerId });
  },

  openStreamViewer: (peerId) => {
    const key = peerId === "__self__" ? "__self__" : normKey(peerId);
    set({
      focusedStreamPeerId: key,
      streamViewerVisible: true,
    });
  },

  setStreamViewerVisible: (visible) => {
    set({ streamViewerVisible: visible });
  },

  setStreamConfigOpen: (open) => set({ streamConfigOpen: open }),
});
