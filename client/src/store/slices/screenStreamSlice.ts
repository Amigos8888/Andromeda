import { blackBox } from "../../features/diagnostics/blackBox";
import { setScreenSharePriority } from "../../services/tauriBridge";
import type { StreamQualityConfig } from "../../types/app";
import { meshManager } from "../../webrtc/meshManager";
import {
  getResolutionLabel,
  getSourceDimensionsFromConfig,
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
  streamErrorBanner: null,

  setStreamConfig: (patch) => {
    const prev = get().streamConfig;
    const rawMerged = { ...prev, ...patch };
    const sourceSize = getSourceDimensionsFromConfig(rawMerged);
    const merged = sanitizeStreamConfig(rawMerged, sourceSize);
    const next: StreamQualityConfig =
      (patch.fps !== undefined || patch.resolution !== undefined) &&
      patch.bitrateMbps === undefined
        ? {
            ...merged,
            bitrateMbps: getTargetBitrateMbps(
              merged.resolution,
              merged.fps,
              sourceSize
            ),
          }
        : merged;
    writeStorage(STORAGE_KEYS.stream, next);
    meshManager.setStreamQualityConfig(next);
    set({ streamConfig: next });
  },

  updateLiveStreamConfig: async (patch) => {
    const prev = get().streamConfig;
    const rawMerged = { ...prev, ...patch };
    const sourceSize = getSourceDimensionsFromConfig(rawMerged);
    const merged = sanitizeStreamConfig(rawMerged, sourceSize);
    const next: StreamQualityConfig =
      (patch.fps !== undefined || patch.resolution !== undefined) &&
      patch.bitrateMbps === undefined
        ? {
            ...merged,
            bitrateMbps: getTargetBitrateMbps(
              merged.resolution,
              merged.fps,
              sourceSize
            ),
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
    const roomBefore = get().activeRoomId;
    if (!roomBefore) return;
    screenShareStartInFlight = true;
    const safeConfig = sanitizeStreamConfig(config);
    get().setStreamConfig(safeConfig);
    try {
      const { stream, audioFallback, encoderName } =
        await meshManager.startScreenShare(safeConfig);
      // Защита от гонки: пользователь мог выйти из звонка пока стартовал нативный энкодер (Audit 6.2)
      if (!get().activeRoomId || get().activeRoomId !== roomBefore) {
        meshManager.stopScreenShare();
        void setScreenSharePriority(false);
        return;
      }
      void setScreenSharePriority(true);
      set({
        localScreenStream: stream,
        focusedStreamPeerId: "__self__",
        streamViewerVisible: true,
        streamConfigOpen: false,
        streamErrorBanner: null,
      });

      broadcastMediaStateToRoom(get());

      if (audioFallback) {
        get().pushToast(
          `Стрим запущен (${encoderName}), системный звук недоступен для выбранного источника`,
          "info"
        );
      } else {
        get().pushToast(
          `Стрим запущен (${encoderName}): ${getResolutionLabel(safeConfig.resolution)} @ ${safeConfig.fps} FPS (${safeConfig.bitrateMbps} Мбит/с)`,
          "success"
        );
      }
    } catch (err) {
      void setScreenSharePriority(false);
      const errText = err instanceof Error ? err.message : String(err);
      blackBox.logRustCapture("ERROR", `Failed to start stream: ${errText}`);
      set({
        streamErrorBanner:
          errText || "Не удалось запустить захват экрана — проверьте выбранный источник",
      });
      get().pushToast(
        errText || "Не удалось запустить нативный захват экрана",
        "error"
      );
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

  setStreamErrorBanner: (message) => set({ streamErrorBanner: message }),
});
