import { blackBox } from "../features/diagnostics/blackBox";
import type { ChatMessage } from "../types/app";

export const FILE_CHUNK_SIZE = 16_384; // 16 КБ — безопасно для всех SCTP-стеков WebRTC
export const MAX_P2P_FILE_BYTES = 256 * 1024 * 1024; // 256 МБ напрямую P2P
const HIGH_WATER_MARK = 1_048_576; // 1 МБ буфер backpressure
const LOW_WATER_MARK = 262_144; // 256 КБ
const FILE_ID_HEADER_BYTES = 36; // UUID v4 (36 ASCII-байт)
const BINARY_HEADER_BYTES = FILE_ID_HEADER_BYTES + 4; // 36 + uint32 chunkIndex

export type DataChannelControlPacket =
  | {
      kind: "chat_text";
      id: string;
      channel: "call" | "dm";
      text: string;
      senderName: string;
      senderColor: string;
      timestamp: number;
    }
  | {
      kind: "file_meta";
      id: string;
      fileId: string;
      channel: "call" | "dm";
      name: string;
      mimeType: string;
      size: number;
      totalChunks: number;
      senderName: string;
      senderColor: string;
      timestamp: number;
    }
  | {
      kind: "file_done";
      fileId: string;
    }
  | {
      kind: "stream_meta";
      screenStreamId: string | null;
      hasAudio: boolean;
    };

export interface DataChannelEvents {
  onChatMessage: (peerId: string, message: ChatMessage) => void;
  onFileProgress: (
    channelKey: string,
    fileId: string,
    progress: number,
    status: "sending" | "receiving" | "completed" | "failed",
    objectUrl?: string
  ) => void;
  onStreamMeta: (
    peerId: string,
    screenStreamId: string | null,
    hasAudio: boolean
  ) => void;
}

interface IncomingFileAssembly {
  fileId: string;
  channelKey: string;
  name: string;
  mimeType: string;
  totalChunks: number;
  receivedCount: number;
  chunks: Array<Uint8Array | undefined>;
  lastReportedProgress: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function buildChunkFrame(
  fileId: string,
  chunkIndex: number,
  payload: Uint8Array
): ArrayBuffer {
  const frame = new Uint8Array(BINARY_HEADER_BYTES + payload.byteLength);
  const idBytes = textEncoder.encode(fileId.padEnd(FILE_ID_HEADER_BYTES, " "));
  frame.set(idBytes.subarray(0, FILE_ID_HEADER_BYTES), 0);

  const view = new DataView(frame.buffer);
  view.setUint32(FILE_ID_HEADER_BYTES, chunkIndex, false);
  frame.set(payload, BINARY_HEADER_BYTES);
  return frame.buffer;
}

function parseChunkFrame(
  buffer: ArrayBuffer
): { fileId: string; chunkIndex: number; payload: Uint8Array } | null {
  if (buffer.byteLength < BINARY_HEADER_BYTES) return null;
  const bytes = new Uint8Array(buffer);
  const fileId = textDecoder
    .decode(bytes.subarray(0, FILE_ID_HEADER_BYTES))
    .trim();
  const view = new DataView(buffer);
  const chunkIndex = view.getUint32(FILE_ID_HEADER_BYTES, false);
  const payload = bytes.slice(BINARY_HEADER_BYTES);
  return { fileId, chunkIndex, payload };
}

function waitForBufferDrain(dc: RTCDataChannel): Promise<void> {
  if (dc.readyState !== "open") {
    return Promise.reject(new Error("DataChannel закрыт"));
  }
  if (dc.bufferedAmount <= HIGH_WATER_MARK) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      dc.removeEventListener("bufferedamountlow", onLow);
      dc.removeEventListener("close", onClose);
      dc.removeEventListener("error", onClose);
    };
    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error("DataChannel прерван при отправке файла"));
    };
    dc.addEventListener("bufferedamountlow", onLow);
    dc.addEventListener("close", onClose);
    dc.addEventListener("error", onClose);
  });
}

/**
 * Управляет надежным P2P-обменом текста, скриншотов (Ctrl+V) и файлов напрямую поверх WebRTC DataChannel.
 */
export class P2PDataChannelSession {
  private readonly peerId: string;
  private readonly channel: RTCDataChannel;
  private readonly events: DataChannelEvents;
  private readonly incomingFiles = new Map<string, IncomingFileAssembly>();
  private readonly handleChannelAbort = () => {
    this.failPendingIncomingFiles();
  };

  constructor(
    peerId: string,
    channel: RTCDataChannel,
    events: DataChannelEvents
  ) {
    this.peerId = peerId;
    this.channel = channel;
    this.events = events;

    this.channel.binaryType = "arraybuffer";
    this.channel.bufferedAmountLowThreshold = LOW_WATER_MARK;
    this.channel.onmessage = (event) => {
      this.handleIncomingData(event.data);
    };
    this.channel.addEventListener("close", this.handleChannelAbort);
    this.channel.addEventListener("error", this.handleChannelAbort);
  }

  public isOpen(): boolean {
    return this.channel.readyState === "open";
  }

  public sendControl(packet: DataChannelControlPacket): boolean {
    if (this.channel.readyState !== "open") return false;
    try {
      this.channel.send(JSON.stringify(packet));
      return true;
    } catch (err) {
      blackBox.logUiActionError("p2p_datachannel_send_control", err, {
        kind: packet.kind,
      });
      return false;
    }
  }

  public sendTextMessage(params: {
    id: string;
    channel: "call" | "dm";
    text: string;
    senderName: string;
    senderColor: string;
    timestamp: number;
  }): boolean {
    return this.sendControl({
      kind: "chat_text",
      ...params,
    });
  }

  public sendStreamMeta(
    screenStreamId: string | null,
    hasAudio: boolean
  ): boolean {
    return this.sendControl({
      kind: "stream_meta",
      screenStreamId,
      hasAudio,
    });
  }

  /**
   * Отправляет файл или скриншот по чанкам 16 КБ с контролем обратного давления (backpressure).
   */
  public async sendFile(params: {
    messageId: string;
    fileId: string;
    channel: "call" | "dm";
    file: File;
    senderName: string;
    senderColor: string;
    timestamp: number;
    onProgress?: (percent: number) => void;
  }): Promise<void> {
    if (this.channel.readyState !== "open") {
      throw new Error("P2P канал не открыт");
    }
    if (params.file.size > MAX_P2P_FILE_BYTES) {
      throw new Error("Максимальный размер файла — 256 МБ");
    }

    const totalChunks = Math.max(
      1,
      Math.ceil(params.file.size / FILE_CHUNK_SIZE)
    );

    const metaSent = this.sendControl({
      kind: "file_meta",
      id: params.messageId,
      fileId: params.fileId,
      channel: params.channel,
      name: params.file.name || "screenshot.png",
      mimeType: params.file.type || "application/octet-stream",
      size: params.file.size,
      totalChunks,
      senderName: params.senderName,
      senderColor: params.senderColor,
      timestamp: params.timestamp,
    });

    if (!metaSent) {
      throw new Error("Не удалось отправить метаданные файла");
    }

    const buffer = await params.file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let lastReported = 0;

    for (let idx = 0; idx < totalChunks; idx += 1) {
      await waitForBufferDrain(this.channel);
      const start = idx * FILE_CHUNK_SIZE;
      const end = Math.min(bytes.byteLength, start + FILE_CHUNK_SIZE);
      const slice = bytes.subarray(start, end);
      const frame = buildChunkFrame(params.fileId, idx, slice);
      this.channel.send(frame);

      const percent = Math.round(((idx + 1) / totalChunks) * 100);
      if (percent === 100 || percent - lastReported >= 5) {
        lastReported = percent;
        params.onProgress?.(percent);
      }
    }

    this.sendControl({ kind: "file_done", fileId: params.fileId });
  }

  public dispose(): void {
    this.channel.removeEventListener("close", this.handleChannelAbort);
    this.channel.removeEventListener("error", this.handleChannelAbort);
    this.incomingFiles.clear();
    this.channel.onmessage = null;
  }

  private failPendingIncomingFiles(): void {
    if (this.incomingFiles.size === 0) return;
    const pending = Array.from(this.incomingFiles.values());
    this.incomingFiles.clear();
    for (const assembly of pending) {
      this.events.onFileProgress(
        assembly.channelKey,
        assembly.fileId,
        0,
        "failed"
      );
    }
  }

  private handleIncomingData(data: unknown): void {
    if (typeof data === "string") {
      this.handleControlPacket(data);
      return;
    }

    if (data instanceof ArrayBuffer) {
      this.handleBinaryChunk(data);
      return;
    }

    if (data instanceof Blob) {
      void data.arrayBuffer().then((buf) => this.handleBinaryChunk(buf));
    }
  }

  private handleControlPacket(raw: string): void {
    let packet: DataChannelControlPacket;
    try {
      packet = JSON.parse(raw) as DataChannelControlPacket;
    } catch (err) {
      blackBox.logUiActionError("p2p_datachannel_parse_control", err);
      return;
    }

    switch (packet.kind) {
      case "chat_text": {
        const channelKey = packet.channel === "call" ? "call" : this.peerId;
        this.events.onChatMessage(this.peerId, {
          id: packet.id,
          channelKey,
          senderId: this.peerId,
          senderName: packet.senderName,
          senderColor: packet.senderColor,
          text: packet.text,
          timestamp: packet.timestamp,
        });
        return;
      }

      case "file_meta": {
        if (packet.size > MAX_P2P_FILE_BYTES || packet.totalChunks <= 0) {
          return;
        }
        const channelKey = packet.channel === "call" ? "call" : this.peerId;
        this.incomingFiles.set(packet.fileId, {
          fileId: packet.fileId,
          channelKey,
          name: packet.name,
          mimeType: packet.mimeType,
          totalChunks: packet.totalChunks,
          receivedCount: 0,
          chunks: new Array<Uint8Array | undefined>(packet.totalChunks),
          lastReportedProgress: 0,
        });

        this.events.onChatMessage(this.peerId, {
          id: packet.id,
          channelKey,
          senderId: this.peerId,
          senderName: packet.senderName,
          senderColor: packet.senderColor,
          text: "",
          timestamp: packet.timestamp,
          attachment: {
            fileId: packet.fileId,
            name: packet.name,
            mimeType: packet.mimeType,
            size: packet.size,
            progress: 0,
            status: "receiving",
          },
        });
        return;
      }

      case "file_done": {
        const assembly = this.incomingFiles.get(packet.fileId);
        if (!assembly) return;
        this.finalizeIncomingFile(assembly);
        return;
      }

      case "stream_meta": {
        this.events.onStreamMeta(
          this.peerId,
          packet.screenStreamId,
          packet.hasAudio
        );
        return;
      }
    }
  }

  private handleBinaryChunk(buffer: ArrayBuffer): void {
    const parsed = parseChunkFrame(buffer);
    if (!parsed) return;

    const assembly = this.incomingFiles.get(parsed.fileId);
    if (!assembly) return;

    if (
      parsed.chunkIndex < assembly.totalChunks &&
      assembly.chunks[parsed.chunkIndex] === undefined
    ) {
      assembly.chunks[parsed.chunkIndex] = parsed.payload;
      assembly.receivedCount += 1;

      const percent = Math.round(
        (assembly.receivedCount / assembly.totalChunks) * 100
      );
      if (percent - assembly.lastReportedProgress >= 5 || percent === 100) {
        assembly.lastReportedProgress = percent;
        this.events.onFileProgress(
          assembly.channelKey,
          assembly.fileId,
          percent,
          "receiving"
        );
      }

      if (assembly.receivedCount >= assembly.totalChunks) {
        this.finalizeIncomingFile(assembly);
      }
    }
  }

  private finalizeIncomingFile(assembly: IncomingFileAssembly): void {
    if (!this.incomingFiles.has(assembly.fileId)) return;
    this.incomingFiles.delete(assembly.fileId);

    const parts: BlobPart[] = [];
    for (let i = 0; i < assembly.totalChunks; i += 1) {
      const part = assembly.chunks[i];
      if (!part) {
        this.events.onFileProgress(
          assembly.channelKey,
          assembly.fileId,
          0,
          "failed"
        );
        return;
      }
      // Копируем в стандартный ArrayBuffer для строгой совместимости с BlobPart
      const copy = new Uint8Array(part.byteLength);
      copy.set(part);
      parts.push(copy.buffer);
    }

    const blob = new Blob(parts, { type: assembly.mimeType });
    const objectUrl = URL.createObjectURL(blob);
    this.events.onFileProgress(
      assembly.channelKey,
      assembly.fileId,
      100,
      "completed",
      objectUrl
    );
  }
}
