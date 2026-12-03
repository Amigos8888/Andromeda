import type { StreamEncoderPreference } from "../types/app";

export interface SdpTuningOptions {
  opusBitrateKbps: number;
  videoMaxBitrateMbps: number;
  videoMinBitrateMbps?: number;
  videoStartBitrateMbps?: number;
  preferHardwareVideoCodecs: boolean;
  videoEncoderPreference?: StreamEncoderPreference;
  /** Если true (мы зритель, принимающий чужой стрим), не занижаем потолок приёма ниже 25 Мбит/с */
  keepHighReceiveCeiling?: boolean;
}

interface CodecInfo {
  pt: string;
  name: string;
  fmtp: string;
  rtxPt?: string;
}

function splitSdpSections(sdp: string): string[] {
  const normalized = sdp.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const sections: string[][] = [[]];

  for (const line of lines) {
    if (line.startsWith("m=")) {
      sections.push([line]);
    } else {
      const current = sections[sections.length - 1];
      if (current) {
        current.push(line);
      }
    }
  }

  return sections.map((sec) => sec.join("\r\n"));
}

function tuneAudioSection(
  section: string,
  bitrateKbps: number,
  isGameAudio: boolean
): string {
  const lines = section.split("\r\n");
  let opusPt: string | null = null;

  for (const line of lines) {
    const match = /^a=rtpmap:(\d+)\s+opus\/48000/i.exec(line);
    if (match && match[1]) {
      opusPt = match[1];
      break;
    }
  }

  if (!opusPt) {
    return section;
  }

  const targetBps = isGameAudio
    ? 192_000
    : Math.max(32_000, Math.min(160_000, Math.round(bitrateKbps * 1_000)));

  const desiredParams: Record<string, string> = {
    minptime: "10",
    useinbandfec: "1",
    usedtx: isGameAudio ? "0" : "1",
    cbr: "0",
    stereo: isGameAudio ? "1" : "0",
    "sprop-stereo": isGameAudio ? "1" : "0",
    maxaveragebitrate: String(targetBps),
  };

  const fmtpPrefix = `a=fmtp:${opusPt} `;
  let foundFmtp = false;

  const updated = lines.map((line) => {
    if (!line.startsWith(fmtpPrefix)) {
      return line;
    }
    foundFmtp = true;
    const rawParams = line.slice(fmtpPrefix.length).split(";");
    const paramMap = new Map<string, string>();
    for (const pair of rawParams) {
      const trimmed = pair.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq > 0) {
        paramMap.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
      }
    }
    for (const [k, v] of Object.entries(desiredParams)) {
      paramMap.set(k, v);
    }
    const merged = Array.from(paramMap.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join(";");
    return `${fmtpPrefix}${merged}`;
  });

  if (!foundFmtp) {
    const rtpmapIndex = updated.findIndex((l) =>
      l.startsWith(`a=rtpmap:${opusPt} `)
    );
    const merged = Object.entries(desiredParams)
      .map(([k, v]) => `${k}=${v}`)
      .join(";");
    if (rtpmapIndex >= 0) {
      updated.splice(rtpmapIndex + 1, 0, `${fmtpPrefix}${merged}`);
    }
  }

  return updated.join("\r\n");
}

function codecHardwarePriority(
  codec: CodecInfo,
  encoder: StreamEncoderPreference = "auto"
): number {
  const upper = codec.name.toUpperCase();
  const h264Rank = codec.fmtp.includes("profile-level-id=640")
    ? 0
    : codec.fmtp.includes("profile-level-id=42e0")
      ? 1
      : 2;

  if (encoder === "gpu_h264") {
    if (upper === "H264") return h264Rank;
    if (upper === "AV1" || upper === "AV1X") return 10;
    if (upper === "VP9") return 11;
    if (upper === "VP8") return 12;
    return 50;
  }

  if (encoder === "gpu_av1_vp9") {
    if (upper === "AV1" || upper === "AV1X") return 0;
    if (upper === "VP9") return 1;
    if (upper === "H264") return 10 + h264Rank;
    if (upper === "VP8") return 15;
    return 50;
  }

  if (encoder === "cpu_vp8") {
    if (upper === "VP8") return 0;
    if (upper === "VP9") return 10;
    if (upper === "H264") return 11 + h264Rank;
    if (upper === "AV1" || upper === "AV1X") return 15;
    return 50;
  }

  // auto: H264 -> AV1 -> VP9 -> VP8
  if (upper === "H264") return h264Rank;
  if (upper === "AV1" || upper === "AV1X") return 4;
  if (upper === "VP9") return 5;
  if (upper === "VP8") return 6;
  if (upper === "H265" || upper === "HEVC") return 7;
  return 50;
}

function tuneVideoSection(
  section: string,
  maxBitrateMbps: number,
  preferHardwareCodecs: boolean,
  encoder: StreamEncoderPreference = "auto",
  minBitrateMbps?: number,
  startBitrateMbps?: number,
  keepHighReceiveCeiling = false
): string {
  const lines = section.split("\r\n");
  const mLine = lines[0];
  if (!mLine || !mLine.startsWith("m=video ")) {
    return section;
  }

  const mParts = mLine.split(" ");
  if (mParts.length < 4) {
    return section;
  }

  const headerParts = mParts.slice(0, 3);
  const originalPayloadTypes = mParts.slice(3);

  const rtpmapByPt = new Map<string, string>();
  const fmtpByPt = new Map<string, string>();

  for (const line of lines) {
    const rtpMatch = /^a=rtpmap:(\d+)\s+([^/\s]+)/i.exec(line);
    if (rtpMatch && rtpMatch[1] && rtpMatch[2]) {
      rtpmapByPt.set(rtpMatch[1], rtpMatch[2]);
    }
    const fmtpMatch = /^a=fmtp:(\d+)\s+(.+)$/i.exec(line);
    if (fmtpMatch && fmtpMatch[1] && fmtpMatch[2]) {
      fmtpByPt.set(fmtpMatch[1], fmtpMatch[2]);
    }
  }

  // Привязываем RTX (retransmission) payload types к их основным видеокодекам
  const rtxByPrimaryPt = new Map<string, string>();
  const rtxSet = new Set<string>();
  for (const [pt, name] of rtpmapByPt.entries()) {
    if (name.toLowerCase() === "rtx") {
      const fmtp = fmtpByPt.get(pt) ?? "";
      const aptMatch = /apt=(\d+)/i.exec(fmtp);
      if (aptMatch && aptMatch[1]) {
        rtxByPrimaryPt.set(aptMatch[1], pt);
        rtxSet.add(pt);
      }
    }
  }

  let orderedPayloadTypes = originalPayloadTypes;
  let primaryVideoPt: string | null = null;

  if (preferHardwareCodecs) {
    const primaryCodecs: CodecInfo[] = [];
    const auxiliaryPts: string[] = [];

    for (const pt of originalPayloadTypes) {
      if (rtxSet.has(pt)) continue;
      const name = rtpmapByPt.get(pt) ?? "";
      const upper = name.toUpperCase();
      if (
        upper === "RED" ||
        upper === "ULPFEC" ||
        upper === "FLEXFEC-03" ||
        !name
      ) {
        auxiliaryPts.push(pt);
      } else {
        primaryCodecs.push({
          pt,
          name,
          fmtp: fmtpByPt.get(pt) ?? "",
          rtxPt: rtxByPrimaryPt.get(pt),
        });
      }
    }

    primaryCodecs.sort(
      (a, b) =>
        codecHardwarePriority(a, encoder) - codecHardwarePriority(b, encoder)
    );

    const rebuilt: string[] = [];
    for (const codec of primaryCodecs) {
      rebuilt.push(codec.pt);
      if (codec.rtxPt) {
        rebuilt.push(codec.rtxPt);
      }
    }
    for (const aux of auxiliaryPts) {
      rebuilt.push(aux);
      const auxRtx = rtxByPrimaryPt.get(aux);
      if (auxRtx) {
        rebuilt.push(auxRtx);
      }
    }
    // Гарантируем 100% сохранность всех исходных payload types (включая RTX для RED/FEC),
    // иначе Chromium отклонит setLocalDescription с «Failed to parse codecs correctly».
    for (const pt of originalPayloadTypes) {
      if (!rebuilt.includes(pt)) {
        rebuilt.push(pt);
      }
    }

    if (rebuilt.length > 0) {
      orderedPayloadTypes = rebuilt;
      primaryVideoPt = primaryCodecs[0]?.pt ?? null;
    }
  }

  // Если мы зритель (keepHighReceiveCeiling), не ограничиваем отправителя своим локальным пресетом
  // (например, если зритель выбрал 720p, а друг стримит 2K@60 20 Mbps).
  // Для отправителя (offer + remote answer) жёстко фиксируем точную сетку выбранного пресета.
  const requestedMaxKbps = Math.max(
    2_000,
    Math.min(35_000, Math.round(maxBitrateMbps * 1_000))
  );
  const maxKbps = keepHighReceiveCeiling
    ? Math.max(25_000, requestedMaxKbps)
    : requestedMaxKbps;
  const minKbps = Math.min(
    maxKbps,
    Math.max(1_000, Math.round((minBitrateMbps ?? 4.0) * 1_000))
  );
  const startKbps = Math.min(
    maxKbps,
    Math.max(minKbps, Math.round((startBitrateMbps ?? minKbps / 1_000) * 1_000))
  );

  const updatedLines = [...lines];
  updatedLines[0] = [...headerParts, ...orderedPayloadTypes].join(" ");

  // Выставляем потолок битрейта b=AS и b=TIAS для видеосекции, удаляя старые значения
  const filteredLines = updatedLines.filter(
    (line) => !line.startsWith("b=AS:") && !line.startsWith("b=TIAS:")
  );
  const cLineIdx = filteredLines.findIndex((l) => l.startsWith("c="));
  const insertAt = cLineIdx >= 0 ? cLineIdx + 1 : 1;
  filteredLines.splice(
    insertAt,
    0,
    `b=AS:${maxKbps}`,
    `b=TIAS:${maxKbps * 1_000}`
  );

  // Прописываем подсказки начального/минимального/максимального битрейта на ВСЕ основные видеокодеки
  // (все профили H264, AV1, VP9, VP8), чтобы любой согласованный профиль стартовал без провала FPS
  const targetVideoPts: string[] = [];
  for (const pt of orderedPayloadTypes) {
    if (rtxSet.has(pt)) continue;
    const upper = (rtpmapByPt.get(pt) ?? "").toUpperCase();
    if (
      upper === "H264" ||
      upper === "AV1" ||
      upper === "AV1X" ||
      upper === "VP9" ||
      upper === "VP8" ||
      upper === "H265" ||
      upper === "HEVC"
    ) {
      targetVideoPts.push(pt);
    }
  }
  if (targetVideoPts.length === 0 && primaryVideoPt) {
    targetVideoPts.push(primaryVideoPt);
  }

  const bitrateHints = `x-google-min-bitrate=${minKbps};x-google-start-bitrate=${startKbps};x-google-max-bitrate=${maxKbps}`;
  for (const videoPt of targetVideoPts) {
    const fmtpPrefix = `a=fmtp:${videoPt} `;
    const idx = filteredLines.findIndex((l) => l.startsWith(fmtpPrefix));
    if (idx >= 0) {
      const existing = filteredLines[idx] ?? "";
      const stripped = existing
        .slice(fmtpPrefix.length)
        .split(";")
        .map((p) => p.trim())
        .filter(
          (p) =>
            p.length > 0 &&
            !p.startsWith("x-google-min-bitrate=") &&
            !p.startsWith("x-google-start-bitrate=") &&
            !p.startsWith("x-google-max-bitrate=")
        );
      filteredLines[idx] =
        stripped.length > 0
          ? `${fmtpPrefix}${stripped.join(";")};${bitrateHints}`
          : `${fmtpPrefix}${bitrateHints}`;
    } else {
      const rtpIdx = filteredLines.findIndex((l) =>
        l.startsWith(`a=rtpmap:${videoPt} `)
      );
      if (rtpIdx >= 0) {
        filteredLines.splice(rtpIdx + 1, 0, `${fmtpPrefix}${bitrateHints}`);
      }
    }
  }

  return filteredLines.join("\r\n");
}

/**
 * Оптимизирует локальный/удаленный SDP:
 * - Opus 64–128 kbps, 10ms фрейминг, FEC для речи + 192 kbps stereo для аудио стрима игры
 * - Приоритет аппаратных видеокодеков (H264 NVENC/QSV/AMF, H265/HEVC, AV1) и высокий стартовый битрейт для 2K/4K 60–120 FPS
 */
export function tuneSdpForSparta(sdp: string, options: SdpTuningOptions): string {
  const sections = splitSdpSections(sdp);
  let audioSectionCount = 0;

  const tuned = sections.map((section) => {
    if (section.startsWith("m=audio ")) {
      const isGameAudio = audioSectionCount > 0;
      audioSectionCount += 1;
      return tuneAudioSection(section, options.opusBitrateKbps, isGameAudio);
    }
    if (section.startsWith("m=video ")) {
      return tuneVideoSection(
        section,
        options.videoMaxBitrateMbps,
        options.preferHardwareVideoCodecs,
        options.videoEncoderPreference ?? "auto",
        options.videoMinBitrateMbps,
        options.videoStartBitrateMbps,
        Boolean(options.keepHighReceiveCeiling)
      );
    }
    return section;
  });

  return tuned.join("\r\n");
}
