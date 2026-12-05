export interface SdpTuningOptions {
  opusBitrateKbps: number;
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

export function hasActiveMediaSection(sdp: string | null | undefined): boolean {
  if (!sdp) return false;
  return /^m=(?:audio|video|application)\s+\S+/m.test(sdp);
}

/**
 * Оптимизирует локальный/удаленный SDP (видео-пайплайн полностью на Rust + DataChannel):
 * - Opus 64–128 kbps, 10ms фрейминг, FEC для речи + 192 kbps stereo для аудио стрима игры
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
    return section;
  });

  return tuned.join("\r\n");
}
