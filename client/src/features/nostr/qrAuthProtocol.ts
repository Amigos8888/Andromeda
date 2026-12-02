import * as nip44 from "nostr-tools/nip44";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  verifyEvent,
  type Event as NostrEvent,
} from "nostr-tools/pure";
import { hexToBytes } from "nostr-tools/utils";
import { DEFAULT_NOSTR_RELAYS } from "../../types/app";
import { encodeNsec, parseSecretKeyInput } from "../../utils/identity";

const QR_AUTH_EVENT_KIND = 24242;
const QR_AUTH_TAG = "andromeda-qr-auth";
const QR_AUTH_URI_PREFIX = "andromeda://auth?pk=";
const QR_AUTH_MAX_AGE_MS = 120_000;

interface QrAuthEnvelope {
  type: "andromeda_qr_auth";
  nsec: string;
  ts: number;
}

export function buildPcAuthQrUri(ephemeralPubkey: string): string {
  return `${QR_AUTH_URI_PREFIX}${ephemeralPubkey.trim().toLowerCase()}`;
}

export function parsePcAuthQrUri(raw: string): string | null {
  const cleaned = raw.trim();
  const lower = cleaned.toLowerCase();
  if (!lower.startsWith(QR_AUTH_URI_PREFIX)) {
    return null;
  }
  const queryPart = cleaned.slice(QR_AUTH_URI_PREFIX.length);
  const pk = (queryPart.split(/[&#\s]/)[0] ?? "").trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(pk) ? pk : null;
}

export interface EphemeralQrAuthSession {
  ephemeralPubkey: string;
  qrUri: string;
  dispose: () => void;
}

/**
 * Создаёт одноразовую сессию QR-авторизации на ПК:
 * генерирует временную пару ключей secp256k1, подписывается в Nostr-релеях на
 * зашифрованный NIP-44 ответ от авторизованного телефона и передаёт полученный nsec.
 */
export function createEphemeralQrAuthSession(
  relaysInput: string[],
  callbacks: {
    onAuthorized: (nsec: string) => void;
    onRelayCountChange?: (connected: number, total: number) => void;
    onError?: (message: string) => void;
  }
): EphemeralQrAuthSession {
  const secretKey = generateSecretKey();
  const ephemeralPubkey = getPublicKey(secretKey);
  const qrUri = buildPcAuthQrUri(ephemeralPubkey);

  const relays =
    relaysInput.length > 0 ? [...new Set(relaysInput)] : [...DEFAULT_NOSTR_RELAYS];
  const sockets = new Set<WebSocket>();
  const connectedUrls = new Set<string>();
  const seenEventIds = new Set<string>();
  const subId = `andromeda-qr-${ephemeralPubkey.slice(0, 10)}`;
  let disposed = false;

  const emitRelayCount = () => {
    if (!disposed) {
      callbacks.onRelayCountChange?.(connectedUrls.size, relays.length);
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const ws of sockets) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(["CLOSE", subId]));
        }
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close(1000, "QR auth ended");
      } catch {
        // Игнорируем ошибку закрытия
      }
    }
    sockets.clear();
    connectedUrls.clear();
  };

  for (const url of relays) {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      continue;
    }
    sockets.add(ws);

    ws.onopen = () => {
      if (disposed) {
        ws.close();
        return;
      }
      connectedUrls.add(url);
      emitRelayCount();
      try {
        ws.send(
          JSON.stringify([
            "REQ",
            subId,
            {
              kinds: [QR_AUTH_EVENT_KIND],
              "#p": [ephemeralPubkey],
              "#t": [QR_AUTH_TAG],
              since: Math.floor(Date.now() / 1000) - 90,
            },
          ])
        );
      } catch {
        // Игнорируем сбой отправки
      }
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (disposed || typeof ev.data !== "string") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!Array.isArray(parsed) || parsed[0] !== "EVENT" || parsed.length < 3) {
        return;
      }
      const event = parsed[2] as NostrEvent;
      if (!event || typeof event.id !== "string" || seenEventIds.has(event.id)) {
        return;
      }
      seenEventIds.add(event.id);
      if (event.kind !== QR_AUTH_EVENT_KIND) return;
      if (!verifyEvent(event)) return;

      try {
        const convKey = nip44.getConversationKey(secretKey, event.pubkey);
        const plaintext = nip44.decrypt(event.content, convKey);
        const payload = JSON.parse(plaintext) as Partial<QrAuthEnvelope>;
        if (
          payload.type !== "andromeda_qr_auth" ||
          typeof payload.nsec !== "string"
        ) {
          return;
        }
        if (
          typeof payload.ts === "number" &&
          Math.abs(Date.now() - payload.ts) > QR_AUTH_MAX_AGE_MS
        ) {
          return;
        }
        // Валидируем полученный ключ перед авторизацией
        parseSecretKeyInput(payload.nsec);
        dispose();
        callbacks.onAuthorized(payload.nsec);
      } catch {
        // Игнорируем чужие или повреждённые события
      }
    };

    ws.onerror = () => {
      // Обрабатывается в onclose
    };

    ws.onclose = () => {
      connectedUrls.delete(url);
      sockets.delete(ws);
      emitRelayCount();
    };
  }

  emitRelayCount();
  return { ephemeralPubkey, qrUri, dispose };
}

/**
 * Шифрует текущий ключ аккаунта (nsec) стандартом NIP-44 для одноразового ключа ПК
 * и публикует эфемерное событие kind: 24242 в Nostr-релеи.
 */
export async function sendSecretKeyToPcViaNostr(
  ephemeralPubkey: string,
  secretKeyHex: string,
  relaysInput: string[]
): Promise<void> {
  const targetPk = ephemeralPubkey.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(targetPk)) {
    throw new Error("Некорректный QR-код входа на ПК");
  }

  const secretKeyBytes = hexToBytes(secretKeyHex);
  const nsec = encodeNsec(secretKeyHex);
  const payload: QrAuthEnvelope = {
    type: "andromeda_qr_auth",
    nsec,
    ts: Date.now(),
  };

  const convKey = nip44.getConversationKey(secretKeyBytes, targetPk);
  const ciphertext = nip44.encrypt(JSON.stringify(payload), convKey);

  const event = finalizeEvent(
    {
      kind: QR_AUTH_EVENT_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ["p", targetPk],
        ["t", QR_AUTH_TAG],
      ],
      content: ciphertext,
    },
    secretKeyBytes
  );

  const relays =
    relaysInput.length > 0 ? [...new Set(relaysInput)] : [...DEFAULT_NOSTR_RELAYS];
  const frame = JSON.stringify(["EVENT", event]);

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let ackCount = 0;
    let sentCount = 0;
    let remaining = relays.length;
    const sockets: WebSocket[] = [];

    const cleanup = () => {
      for (const ws of sockets) {
        try {
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          ws.close(1000, "QR auth sent");
        } catch {
          // Игнорируем
        }
      }
      sockets.length = 0;
    };

    const finishSuccess = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      window.clearTimeout(graceTimer);
      // Даём 350 мс остальным релеям доотправить фрейм перед закрытием
      window.setTimeout(cleanup, 350);
      resolve();
    };

    const finishError = (msg: string) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      window.clearTimeout(graceTimer);
      cleanup();
      reject(new Error(msg));
    };

    let graceTimer = 0;
    const timeoutId = window.setTimeout(() => {
      if (ackCount > 0 || sentCount > 0) {
        finishSuccess();
      } else {
        finishError("Не удалось подключиться к релеям Nostr. Проверьте интернет.");
      }
    }, 9_000);

    for (const url of relays) {
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        remaining -= 1;
        continue;
      }
      sockets.push(ws);

      ws.onopen = () => {
        if (settled) return;
        try {
          ws.send(frame);
          sentCount += 1;
          if (sentCount === 1 && !graceTimer) {
            // Если релей не шлёт OK на ephemeral kind: 24242, считаем доставку успешной после короткой паузы
            graceTimer = window.setTimeout(() => {
              if (!settled && (ackCount > 0 || sentCount > 0)) {
                finishSuccess();
              }
            }, 1_400);
          }
        } catch {
          // Игнорируем
        }
      };

      ws.onmessage = (ev: MessageEvent) => {
        if (settled || typeof ev.data !== "string") return;
        try {
          const msg = JSON.parse(ev.data) as unknown;
          if (
            Array.isArray(msg) &&
            msg[0] === "OK" &&
            msg[1] === event.id &&
            msg[2] === true
          ) {
            ackCount += 1;
            if (ackCount >= 2) {
              finishSuccess();
            }
          }
        } catch {
          // Игнорируем
        }
      };

      ws.onerror = () => {
        // Закроется через onclose
      };

      ws.onclose = () => {
        remaining -= 1;
        if (remaining <= 0 && !settled) {
          if (ackCount > 0 || sentCount > 0) {
            finishSuccess();
          } else {
            finishError("Не удалось отправить ключ на ПК через релеи Nostr");
          }
        }
      };
    }

    if (remaining <= 0) {
      finishError("Нет доступных релеев Nostr");
    }
  });
}
