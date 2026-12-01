import { DurableObject } from "cloudflare:workers";
import {
  CALL_INVITE_TTL_MS,
  MAX_ROOM_PARTICIPANTS,
  isValidUserId,
  parseClientMessage,
  sanitizeAvatarColor,
  sanitizeNickname,
  type ClientMessage,
  type PeerPresence,
  type PeerProfile,
  type RoomParticipant,
  type ServerMessage,
  type SessionAttachment,
} from "./protocol";

export interface Env {
  SIGNALING_HUB: DurableObjectNamespace;
  APP_ENV?: string;
  SPARTA_SERVER_KEY?: string;
  CF_TURN_TOKEN_ID?: string;
  CF_TURN_API_TOKEN?: string;
}

type UserRow = {
  user_id: string;
  nickname: string;
  avatar_color: string;
  token_hash: string;
  last_seen_at: number;
};

type SubscriberRow = {
  subscriber_id: string;
};

type RoomMemberRow = {
  user_id: string;
  joined_at: number;
};

type InviteRow = {
  room_id: string;
  target_id: string;
  inviter_id: string;
  expires_at: number;
};

type MinExpiryRow = {
  min_expires: number | null;
};

function userTag(userId: string): string {
  return `u:${userId}`;
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function readAttachment(ws: WebSocket): SessionAttachment | null {
  try {
    const data = ws.deserializeAttachment() as SessionAttachment | null;
    if (!data || typeof data.userId !== "string") {
      return null;
    }
    return data;
  } catch {
    return null;
  }
}

function toPeerProfile(att: SessionAttachment): PeerProfile {
  return {
    userId: att.userId,
    nickname: att.nickname,
    avatarColor: att.avatarColor,
  };
}

export class SignalingHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    // Инициализация SQLite-схемы (персистентна между гибернациями Durable Object)
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS users (
          user_id TEXT PRIMARY KEY,
          nickname TEXT NOT NULL,
          avatar_color TEXT NOT NULL,
          token_hash TEXT NOT NULL,
          last_seen_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS subscriptions (
          subscriber_id TEXT NOT NULL,
          target_id TEXT NOT NULL,
          PRIMARY KEY (subscriber_id, target_id)
        );
        CREATE INDEX IF NOT EXISTS idx_subscriptions_target
          ON subscriptions (target_id);

        CREATE TABLE IF NOT EXISTS rooms (
          room_id TEXT PRIMARY KEY,
          created_by TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS room_members (
          room_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          joined_at INTEGER NOT NULL,
          PRIMARY KEY (room_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS idx_room_members_user
          ON room_members (user_id);

        CREATE TABLE IF NOT EXISTS room_invites (
          room_id TEXT NOT NULL,
          target_id TEXT NOT NULL,
          inviter_id TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          PRIMARY KEY (room_id, target_id)
        );
        CREATE INDEX IF NOT EXISTS idx_room_invites_target
          ON room_invites (target_id);
      `);
    });

    // Edge-level ping/pong без пробуждения Durable Object из гибернации (0 CPU, 0 биллинга)
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong")
    );
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const url = new URL(request.url);
    const rawUserId = url.searchParams.get("userId")?.trim() ?? "";
    const token = url.searchParams.get("token")?.trim() ?? "";

    if (!isValidUserId(rawUserId)) {
      return Response.json(
        {
          code: "INVALID_USER_ID",
          message: "ID должен быть в формате Ник#1234",
        },
        { status: 400 }
      );
    }

    if (token.length < 16 || token.length > 128) {
      return Response.json(
        {
          code: "INVALID_TOKEN",
          message: "Отсутствует или поврежден локальный токен авторизации",
        },
        { status: 400 }
      );
    }

    // Опциональная защита личного сервера паролем компании друзей
    const requiredServerKey = this.env.SPARTA_SERVER_KEY?.trim();
    if (requiredServerKey) {
      const providedKey = url.searchParams.get("serverKey")?.trim() ?? "";
      if (providedKey !== requiredServerKey) {
        return Response.json(
          {
            code: "INVALID_SERVER_KEY",
            message: "Неверный ключ доступа к серверу Sparta",
          },
          { status: 401 }
        );
      }
    }

    const nickname = sanitizeNickname(
      url.searchParams.get("nickname"),
      rawUserId
    );
    const avatarColor = sanitizeAvatarColor(
      url.searchParams.get("avatarColor")
    );
    const tokenHash = await sha256Hex(token);
    const now = Date.now();

    // Проверка владения ID без сложной регистрации
    const existingRows = this.ctx.storage.sql
      .exec<UserRow>(
        `SELECT user_id, nickname, avatar_color, token_hash, last_seen_at
         FROM users WHERE user_id = ?`,
        rawUserId
      )
      .toArray();

    const existingUser = existingRows[0];
    if (existingUser && existingUser.token_hash !== tokenHash) {
      return Response.json(
        {
          code: "ID_ALREADY_TAKEN",
          message:
            "Этот ID уже занят другим пользователем. Сгенерируйте новый тег.",
        },
        { status: 403 }
      );
    }

    this.ctx.storage.sql.exec(
      `INSERT INTO users (user_id, nickname, avatar_color, token_hash, last_seen_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         nickname = excluded.nickname,
         avatar_color = excluded.avatar_color,
         last_seen_at = excluded.last_seen_at`,
      rawUserId,
      nickname,
      avatarColor,
      tokenHash,
      now
    );

    // Если у пользователя осталась старая сессия (например, при переключении Wi-Fi), мягко закрываем её
    const staleSockets = this.ctx.getWebSockets(userTag(rawUserId));
    if (staleSockets.length > 0) {
      this.leaveCurrentRoom(rawUserId, undefined, false);
      for (const oldWs of staleSockets) {
        try {
          oldWs.close(4001, "Replaced by newer session");
        } catch {
          // Сокет уже закрывается
        }
      }
    }

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [userTag(rawUserId)]);

    const attachment: SessionAttachment = {
      userId: rawUserId,
      nickname,
      avatarColor,
      status: "online",
      roomId: null,
      muted: false,
      deafened: false,
      screenSharing: false,
      connectedAt: now,
    };
    server.serializeAttachment(attachment);

    this.send(server, {
      type: "welcome",
      self: attachment,
      maxRoomParticipants: MAX_ROOM_PARTICIPANTS,
      serverTime: now,
    });

    // Уведомляем всех онлайн-друзей, что пользователь появился в сети
    this.broadcastPresenceToSubscribers(rawUserId);

    // Если во время переподключения ему уже звонят — сразу доставляем активное приглашение
    this.deliverPendingInvitesToUser(rawUserId, server);

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  async webSocketMessage(
    ws: WebSocket,
    rawMessage: string | ArrayBuffer
  ): Promise<void> {
    if (typeof rawMessage !== "string") {
      this.sendError(ws, "UNSUPPORTED_BINARY", "Ожидается JSON-сообщение");
      return;
    }

    if (rawMessage === "ping") {
      try {
        ws.send("pong");
      } catch {
        // Игнорируем ошибку отправки при обрыве
      }
      return;
    }

    const attachment = readAttachment(ws);
    if (!attachment) {
      try {
        ws.close(4002, "Missing session state");
      } catch {
        // Игнорируем
      }
      return;
    }

    const message = parseClientMessage(rawMessage);
    if (!message) {
      this.sendError(ws, "INVALID_MESSAGE", "Некорректный формат сообщения");
      return;
    }

    this.handleClientMessage(ws, attachment, message);
  }

  async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean
  ): Promise<void> {
    this.handleDisconnect(ws);
    try {
      ws.close(code, reason);
    } catch {
      // Сокет уже закрыт
    }
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.handleDisconnect(ws);
  }

  // Таймер истечения неподтвержденных входящих звонков (45 сек)
  async alarm(): Promise<void> {
    const now = Date.now();
    const expired = this.ctx.storage.sql
      .exec<InviteRow>(
        `SELECT room_id, target_id, inviter_id, expires_at
         FROM room_invites WHERE expires_at <= ?`,
        now
      )
      .toArray();

    if (expired.length > 0) {
      this.ctx.storage.sql.exec(
        `DELETE FROM room_invites WHERE expires_at <= ?`,
        now
      );

      for (const invite of expired) {
        // Сообщаем участникам комнаты, что абонент не ответил
        this.broadcastToRoom(invite.room_id, {
          type: "call_declined",
          roomId: invite.room_id,
          targetId: invite.target_id,
          reason: "timeout",
        });

        // Снимаем окно входящего звонка у вызываемого
        const targetWs = this.getActiveSocket(invite.target_id);
        if (targetWs) {
          this.send(targetWs, {
            type: "call_cancelled",
            roomId: invite.room_id,
            fromUserId: invite.inviter_id,
          });
        }
      }
    }

    await this.scheduleNextInviteAlarm();
  }

  private handleClientMessage(
    ws: WebSocket,
    att: SessionAttachment,
    msg: ClientMessage
  ): void {
    switch (msg.type) {
      case "heartbeat": {
        this.send(ws, { type: "heartbeat_ack", serverTime: Date.now() });
        return;
      }

      case "sync_friends": {
        this.ctx.storage.sql.exec(
          `DELETE FROM subscriptions WHERE subscriber_id = ?`,
          att.userId
        );

        const friends: PeerPresence[] = [];
        for (const targetId of msg.friendIds) {
          if (targetId === att.userId) continue;
          this.ctx.storage.sql.exec(
            `INSERT OR IGNORE INTO subscriptions (subscriber_id, target_id)
             VALUES (?, ?)`,
            att.userId,
            targetId
          );
          friends.push(this.buildPeerPresence(targetId));
        }

        this.send(ws, { type: "presence_snapshot", friends });
        return;
      }

      case "friend_add": {
        if (msg.targetId === att.userId) {
          this.sendError(ws, "SELF_FRIEND", "Нельзя добавить самого себя");
          return;
        }

        this.ctx.storage.sql.exec(
          `INSERT OR IGNORE INTO subscriptions (subscriber_id, target_id)
           VALUES (?, ?)`,
          att.userId,
          msg.targetId
        );

        const presence = this.buildPeerPresence(msg.targetId);
        this.send(ws, { type: "friend_added", peer: presence });

        // Если друг в сети — отправляем уведомление, что его добавили
        const targetWs = this.getActiveSocket(msg.targetId);
        if (targetWs) {
          this.send(targetWs, {
            type: "friend_added_by",
            from: toPeerProfile(att),
          });
        }
        return;
      }

      case "friend_remove": {
        this.ctx.storage.sql.exec(
          `DELETE FROM subscriptions WHERE subscriber_id = ? AND target_id = ?`,
          att.userId,
          msg.targetId
        );
        return;
      }

      case "profile_update": {
        const nextAtt: SessionAttachment = {
          ...att,
          nickname: msg.nickname,
          avatarColor: msg.avatarColor,
          status:
            att.roomId !== null
              ? "in_call"
              : msg.status ?? (att.status === "dnd" ? "dnd" : "online"),
        };
        ws.serializeAttachment(nextAtt);

        this.ctx.storage.sql.exec(
          `UPDATE users SET nickname = ?, avatar_color = ?, last_seen_at = ?
           WHERE user_id = ?`,
          nextAtt.nickname,
          nextAtt.avatarColor,
          Date.now(),
          nextAtt.userId
        );

        this.broadcastPresenceToSubscribers(nextAtt.userId);
        return;
      }

      case "call_initiate": {
        const targets = msg.targetIds.filter((id) => id !== att.userId);
        if (targets.length === 0) {
          this.sendError(ws, "NO_TARGETS", "Укажите хотя бы одного друга");
          return;
        }

        // Если пользователь уже в другом звонке — корректно выходим из старой комнаты
        if (att.roomId) {
          this.leaveCurrentRoom(att.userId, ws, false);
        }

        const roomId = crypto.randomUUID();
        const now = Date.now();

        this.ctx.storage.sql.exec(
          `INSERT INTO rooms (room_id, created_by, created_at) VALUES (?, ?, ?)`,
          roomId,
          att.userId,
          now
        );
        this.ctx.storage.sql.exec(
          `INSERT INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)`,
          roomId,
          att.userId,
          now
        );

        const updatedAtt: SessionAttachment = {
          ...att,
          status: "in_call",
          roomId,
          screenSharing: false,
        };
        ws.serializeAttachment(updatedAtt);
        this.broadcastPresenceToSubscribers(updatedAtt.userId);

        const pendingTargets: string[] = [];
        for (const targetId of targets) {
          const inviteStatus = this.invitePeerToRoom(
            roomId,
            updatedAtt,
            targetId
          );
          if (inviteStatus === "ringing") {
            pendingTargets.push(targetId);
          }
          this.send(ws, {
            type: "call_ringing",
            roomId,
            targetId,
            status: inviteStatus,
          });
        }

        const participants = this.getLiveRoomParticipants(roomId);
        this.send(ws, {
          type: "room_joined",
          roomId,
          participants,
          pendingTargets,
        });
        return;
      }

      case "call_invite": {
        if (att.roomId !== msg.roomId) {
          this.sendError(ws, "NOT_IN_ROOM", "Вы не состоите в этой комнате");
          return;
        }
        if (msg.targetId === att.userId) {
          this.sendError(ws, "SELF_INVITE", "Нельзя пригласить самого себя");
          return;
        }

        const currentMembers = this.getLiveRoomParticipants(msg.roomId);
        if (currentMembers.length >= MAX_ROOM_PARTICIPANTS) {
          this.sendError(
            ws,
            "ROOM_FULL",
            `Достигнут лимит комнаты (${MAX_ROOM_PARTICIPANTS} участников)`
          );
          return;
        }

        const inviteStatus = this.invitePeerToRoom(
          msg.roomId,
          att,
          msg.targetId
        );
        this.broadcastToRoom(msg.roomId, {
          type: "call_ringing",
          roomId: msg.roomId,
          targetId: msg.targetId,
          status: inviteStatus,
        });
        return;
      }

      case "call_accept": {
        const now = Date.now();
        const inviteRows = this.ctx.storage.sql
          .exec<InviteRow>(
            `SELECT room_id, target_id, inviter_id, expires_at
             FROM room_invites
             WHERE room_id = ? AND target_id = ?`,
            msg.roomId,
            att.userId
          )
          .toArray();

        const invite = inviteRows[0];
        if (!invite || invite.expires_at < now) {
          this.ctx.storage.sql.exec(
            `DELETE FROM room_invites WHERE room_id = ? AND target_id = ?`,
            msg.roomId,
            att.userId
          );
          this.sendError(
            ws,
            "INVITE_EXPIRED",
            "Приглашение в звонок уже недействительно"
          );
          return;
        }

        const existingParticipants = this.getLiveRoomParticipants(msg.roomId);
        if (existingParticipants.length === 0) {
          this.cleanupRoom(msg.roomId);
          this.sendError(ws, "ROOM_CLOSED", "Звонок уже завершен");
          return;
        }

        if (existingParticipants.length >= MAX_ROOM_PARTICIPANTS) {
          this.sendError(
            ws,
            "ROOM_FULL",
            `В комнате уже максимум участников (${MAX_ROOM_PARTICIPANTS})`
          );
          return;
        }

        // Если принимающий уже в другой комнате — выходим из неё
        if (att.roomId && att.roomId !== msg.roomId) {
          this.leaveCurrentRoom(att.userId, ws, false);
        }

        this.ctx.storage.sql.exec(
          `DELETE FROM room_invites WHERE room_id = ? AND target_id = ?`,
          msg.roomId,
          att.userId
        );
        this.ctx.storage.sql.exec(
          `INSERT OR REPLACE INTO room_members (room_id, user_id, joined_at)
           VALUES (?, ?, ?)`,
          msg.roomId,
          att.userId,
          now
        );

        const updatedAtt: SessionAttachment = {
          ...att,
          status: "in_call",
          roomId: msg.roomId,
          screenSharing: false,
        };
        ws.serializeAttachment(updatedAtt);
        this.broadcastPresenceToSubscribers(updatedAtt.userId);

        const joinedPeer: RoomParticipant = {
          userId: updatedAtt.userId,
          nickname: updatedAtt.nickname,
          avatarColor: updatedAtt.avatarColor,
          muted: updatedAtt.muted,
          deafened: updatedAtt.deafened,
          screenSharing: updatedAtt.screenSharing,
          joinedAt: now,
        };

        // Сообщаем существующим участникам о новом пире (запуск WebRTC Mesh)
        this.broadcastToRoom(
          msg.roomId,
          {
            type: "room_peer_joined",
            roomId: msg.roomId,
            peer: joinedPeer,
          },
          updatedAtt.userId
        );

        const allParticipants = this.getLiveRoomParticipants(msg.roomId);
        const pendingTargets = this.getPendingInviteTargets(msg.roomId);
        this.send(ws, {
          type: "room_joined",
          roomId: msg.roomId,
          participants: allParticipants,
          pendingTargets,
        });
        return;
      }

      case "call_decline": {
        this.ctx.storage.sql.exec(
          `DELETE FROM room_invites WHERE room_id = ? AND target_id = ?`,
          msg.roomId,
          att.userId
        );

        this.broadcastToRoom(msg.roomId, {
          type: "call_declined",
          roomId: msg.roomId,
          targetId: att.userId,
          reason: msg.reason ?? "declined",
        });
        return;
      }

      case "call_cancel": {
        if (att.roomId !== msg.roomId) {
          return;
        }

        if (msg.targetId) {
          this.ctx.storage.sql.exec(
            `DELETE FROM room_invites WHERE room_id = ? AND target_id = ?`,
            msg.roomId,
            msg.targetId
          );
          const targetWs = this.getActiveSocket(msg.targetId);
          if (targetWs) {
            this.send(targetWs, {
              type: "call_cancelled",
              roomId: msg.roomId,
              fromUserId: att.userId,
            });
          }
        } else {
          const pending = this.ctx.storage.sql
            .exec<InviteRow>(
              `SELECT room_id, target_id, inviter_id, expires_at
               FROM room_invites WHERE room_id = ?`,
              msg.roomId
            )
            .toArray();
          this.ctx.storage.sql.exec(
            `DELETE FROM room_invites WHERE room_id = ?`,
            msg.roomId
          );
          for (const inv of pending) {
            const targetWs = this.getActiveSocket(inv.target_id);
            if (targetWs) {
              this.send(targetWs, {
                type: "call_cancelled",
                roomId: msg.roomId,
                fromUserId: att.userId,
              });
            }
          }
        }
        return;
      }

      case "room_leave": {
        if (att.roomId === msg.roomId) {
          this.leaveCurrentRoom(att.userId, ws, true);
        }
        return;
      }

      case "media_state_update": {
        const updatedAtt: SessionAttachment = {
          ...att,
          muted: msg.muted,
          deafened: msg.deafened,
          screenSharing: msg.screenSharing,
        };
        ws.serializeAttachment(updatedAtt);

        if (updatedAtt.roomId) {
          this.broadcastToRoom(
            updatedAtt.roomId,
            {
              type: "peer_media_state",
              roomId: updatedAtt.roomId,
              userId: updatedAtt.userId,
              muted: updatedAtt.muted,
              deafened: updatedAtt.deafened,
              screenSharing: updatedAtt.screenSharing,
            },
            updatedAtt.userId
          );
        }
        return;
      }

      case "rtc_offer": {
        this.relayWebRtcSignal(ws, att, msg.scope, msg.roomId, msg.targetId, {
          type: "rtc_offer",
          scope: msg.scope,
          roomId: msg.roomId,
          fromId: att.userId,
          sdp: msg.sdp,
        });
        return;
      }

      case "rtc_answer": {
        this.relayWebRtcSignal(ws, att, msg.scope, msg.roomId, msg.targetId, {
          type: "rtc_answer",
          scope: msg.scope,
          roomId: msg.roomId,
          fromId: att.userId,
          sdp: msg.sdp,
        });
        return;
      }

      case "rtc_ice": {
        this.relayWebRtcSignal(ws, att, msg.scope, msg.roomId, msg.targetId, {
          type: "rtc_ice",
          scope: msg.scope,
          roomId: msg.roomId,
          fromId: att.userId,
          candidate: msg.candidate,
        });
        return;
      }

      case "dm_peer_request": {
        if (msg.targetId === att.userId) return;
        const targetWs = this.getActiveSocket(msg.targetId);
        if (!targetWs) {
          this.sendError(
            ws,
            "PEER_OFFLINE",
            `Пользователь ${msg.targetId} сейчас не в сети`
          );
          return;
        }
        this.send(targetWs, {
          type: "dm_peer_request",
          from: toPeerProfile(att),
        });
        return;
      }
    }
  }

  private relayWebRtcSignal(
    senderWs: WebSocket,
    senderAtt: SessionAttachment,
    scope: "call" | "dm",
    roomId: string | undefined,
    targetId: string,
    outbound: ServerMessage
  ): void {
    if (targetId === senderAtt.userId) return;

    if (scope === "call") {
      if (!roomId || senderAtt.roomId !== roomId) {
        this.sendError(
          senderWs,
          "SIGNAL_ROOM_MISMATCH",
          "Нельзя отправлять WebRTC-сигнал вне активной комнаты"
        );
        return;
      }

      const targetMember = this.ctx.storage.sql
        .exec<RoomMemberRow>(
          `SELECT user_id, joined_at FROM room_members
           WHERE room_id = ? AND user_id = ?`,
          roomId,
          targetId
        )
        .toArray();

      if (targetMember.length === 0) {
        return;
      }
    }

    const targetWs = this.getActiveSocket(targetId);
    if (!targetWs) {
      if (scope === "dm") {
        this.sendError(
          senderWs,
          "PEER_OFFLINE",
          `Пользователь ${targetId} сейчас не в сети`
        );
      }
      return;
    }

    this.send(targetWs, outbound);
  }

  private invitePeerToRoom(
    roomId: string,
    inviter: SessionAttachment,
    targetId: string
  ): "ringing" | "offline" | "busy" | "already_in_room" {
    const targetWs = this.getActiveSocket(targetId);
    if (!targetWs) {
      return "offline";
    }

    const targetAtt = readAttachment(targetWs);
    if (!targetAtt) {
      return "offline";
    }

    if (targetAtt.roomId === roomId) {
      return "already_in_room";
    }

    if (targetAtt.status === "dnd") {
      return "busy";
    }

    const expiresAt = Date.now() + CALL_INVITE_TTL_MS;
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO room_invites (room_id, target_id, inviter_id, expires_at)
       VALUES (?, ?, ?, ?)`,
      roomId,
      targetId,
      inviter.userId,
      expiresAt
    );

    const participants = this.getLiveRoomParticipants(roomId);
    this.send(targetWs, {
      type: "call_incoming",
      roomId,
      from: toPeerProfile(inviter),
      participants,
      expiresAt,
    });

    // Асинхронно планируем Durable Object Alarm для автоматического тайм-аута звонка
    this.ctx.waitUntil(this.scheduleNextInviteAlarm());
    return "ringing";
  }

  private deliverPendingInvitesToUser(userId: string, ws: WebSocket): void {
    const now = Date.now();
    const invites = this.ctx.storage.sql
      .exec<InviteRow>(
        `SELECT room_id, target_id, inviter_id, expires_at
         FROM room_invites
         WHERE target_id = ? AND expires_at > ?`,
        userId,
        now
      )
      .toArray();

    for (const inv of invites) {
      const participants = this.getLiveRoomParticipants(inv.room_id);
      if (participants.length === 0) {
        this.cleanupRoom(inv.room_id);
        continue;
      }

      const inviterPeer =
        participants.find((p) => p.userId === inv.inviter_id) ?? participants[0];
      if (!inviterPeer) continue;

      this.send(ws, {
        type: "call_incoming",
        roomId: inv.room_id,
        from: {
          userId: inviterPeer.userId,
          nickname: inviterPeer.nickname,
          avatarColor: inviterPeer.avatarColor,
        },
        participants,
        expiresAt: inv.expires_at,
      });
    }
  }

  private handleDisconnect(ws: WebSocket): void {
    const att = readAttachment(ws);
    if (!att) return;

    // Если уже открыта новая замещающая сессия этого же пользователя — не трогаем его статус
    const remainingSockets = this.ctx
      .getWebSockets(userTag(att.userId))
      .filter((socket) => socket !== ws);

    if (remainingSockets.length > 0) {
      return;
    }

    this.ctx.storage.sql.exec(
      `UPDATE users SET last_seen_at = ? WHERE user_id = ?`,
      Date.now(),
      att.userId
    );

    this.leaveCurrentRoom(att.userId, undefined, false);
    this.broadcastPresenceToSubscribers(att.userId, ws);
  }

  private leaveCurrentRoom(
    userId: string,
    activeWs?: WebSocket,
    broadcastPresence = true
  ): void {
    const memberRooms = this.ctx.storage.sql
      .exec<{ room_id: string }>(
        `SELECT room_id FROM room_members WHERE user_id = ?`,
        userId
      )
      .toArray();

    if (activeWs) {
      const att = readAttachment(activeWs);
      if (att && att.roomId !== null) {
        const nextAtt: SessionAttachment = {
          ...att,
          roomId: null,
          status: "online",
          screenSharing: false,
        };
        activeWs.serializeAttachment(nextAtt);
      }
    }

    for (const { room_id: roomId } of memberRooms) {
      this.ctx.storage.sql.exec(
        `DELETE FROM room_members WHERE room_id = ? AND user_id = ?`,
        roomId,
        userId
      );

      this.broadcastToRoom(
        roomId,
        {
          type: "room_peer_left",
          roomId,
          userId,
        },
        userId
      );

      const remaining = this.getLiveRoomParticipants(roomId);
      if (remaining.length === 0) {
        // Если комната опустела — отменяем все висящие звонки и удаляем комнату
        const pending = this.ctx.storage.sql
          .exec<InviteRow>(
            `SELECT room_id, target_id, inviter_id, expires_at
             FROM room_invites WHERE room_id = ?`,
            roomId
          )
          .toArray();

        for (const inv of pending) {
          const targetWs = this.getActiveSocket(inv.target_id);
          if (targetWs) {
            this.send(targetWs, {
              type: "call_cancelled",
              roomId,
              fromUserId: userId,
            });
          }
        }

        this.cleanupRoom(roomId);
      }
    }

    if (broadcastPresence) {
      this.broadcastPresenceToSubscribers(userId);
    }
  }

  private cleanupRoom(roomId: string): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM room_invites WHERE room_id = ?`,
      roomId
    );
    this.ctx.storage.sql.exec(
      `DELETE FROM room_members WHERE room_id = ?`,
      roomId
    );
    this.ctx.storage.sql.exec(`DELETE FROM rooms WHERE room_id = ?`, roomId);
  }

  private getLiveRoomParticipants(roomId: string): RoomParticipant[] {
    const rows = this.ctx.storage.sql
      .exec<RoomMemberRow>(
        `SELECT user_id, joined_at FROM room_members
         WHERE room_id = ? ORDER BY joined_at ASC`,
        roomId
      )
      .toArray();

    const participants: RoomParticipant[] = [];
    for (const row of rows) {
      const ws = this.getActiveSocket(row.user_id);
      const att = ws ? readAttachment(ws) : null;
      if (!att) {
        // Ленивая очистка мертвых участников после нештатного обрыва сети
        this.ctx.storage.sql.exec(
          `DELETE FROM room_members WHERE room_id = ? AND user_id = ?`,
          roomId,
          row.user_id
        );
        continue;
      }

      participants.push({
        userId: att.userId,
        nickname: att.nickname,
        avatarColor: att.avatarColor,
        muted: att.muted,
        deafened: att.deafened,
        screenSharing: att.screenSharing,
        joinedAt: row.joined_at,
      });
    }

    return participants;
  }

  private getPendingInviteTargets(roomId: string): string[] {
    const rows = this.ctx.storage.sql
      .exec<{ target_id: string }>(
        `SELECT target_id FROM room_invites
         WHERE room_id = ? AND expires_at > ?`,
        roomId,
        Date.now()
      )
      .toArray();

    return rows.map((r) => r.target_id);
  }

  private buildPeerPresence(
    userId: string,
    excludingWs?: WebSocket
  ): PeerPresence {
    const activeWs = this.getActiveSocket(userId, excludingWs);
    const activeAtt = activeWs ? readAttachment(activeWs) : null;

    if (activeAtt) {
      return {
        userId: activeAtt.userId,
        nickname: activeAtt.nickname,
        avatarColor: activeAtt.avatarColor,
        status: activeAtt.status,
        roomId: activeAtt.roomId,
        known: true,
        lastSeenAt: Date.now(),
      };
    }

    const stored = this.ctx.storage.sql
      .exec<UserRow>(
        `SELECT user_id, nickname, avatar_color, token_hash, last_seen_at
         FROM users WHERE user_id = ?`,
        userId
      )
      .toArray()[0];

    if (stored) {
      return {
        userId: stored.user_id,
        nickname: stored.nickname,
        avatarColor: stored.avatar_color,
        status: "offline",
        roomId: null,
        known: true,
        lastSeenAt: stored.last_seen_at,
      };
    }

    return {
      userId,
      nickname: sanitizeNickname(undefined, userId),
      avatarColor: "#64748b",
      status: "offline",
      roomId: null,
      known: false,
      lastSeenAt: null,
    };
  }

  private broadcastPresenceToSubscribers(
    targetUserId: string,
    excludingWs?: WebSocket
  ): void {
    const peer = this.buildPeerPresence(targetUserId, excludingWs);
    const subscribers = this.ctx.storage.sql
      .exec<SubscriberRow>(
        `SELECT subscriber_id FROM subscriptions WHERE target_id = ?`,
        targetUserId
      )
      .toArray();

    if (subscribers.length === 0) return;

    const payload = JSON.stringify({
      type: "presence_update",
      peer,
    } satisfies ServerMessage);

    for (const { subscriber_id: subId } of subscribers) {
      const subWs = this.getActiveSocket(subId);
      if (subWs) {
        this.sendRaw(subWs, payload);
      }
    }
  }

  private broadcastToRoom(
    roomId: string,
    message: ServerMessage,
    excludeUserId?: string
  ): void {
    const members = this.ctx.storage.sql
      .exec<RoomMemberRow>(
        `SELECT user_id, joined_at FROM room_members WHERE room_id = ?`,
        roomId
      )
      .toArray();

    if (members.length === 0) return;

    const payload = JSON.stringify(message);
    for (const member of members) {
      if (excludeUserId && member.user_id === excludeUserId) continue;
      const memberWs = this.getActiveSocket(member.user_id);
      if (memberWs) {
        this.sendRaw(memberWs, payload);
      }
    }
  }

  private getActiveSocket(
    userId: string,
    excludingWs?: WebSocket
  ): WebSocket | null {
    const sockets = this.ctx.getWebSockets(userTag(userId));
    let newest: WebSocket | null = null;
    let newestTime = -1;

    for (const socket of sockets) {
      if (excludingWs && socket === excludingWs) continue;
      const att = readAttachment(socket);
      const ts = att?.connectedAt ?? 0;
      if (ts >= newestTime) {
        newest = socket;
        newestTime = ts;
      }
    }

    return newest;
  }

  private async scheduleNextInviteAlarm(): Promise<void> {
    const row = this.ctx.storage.sql
      .exec<MinExpiryRow>(
        `SELECT MIN(expires_at) AS min_expires FROM room_invites`
      )
      .toArray()[0];

    if (row && typeof row.min_expires === "number") {
      await this.ctx.storage.setAlarm(Math.max(row.min_expires, Date.now() + 250));
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  private send(ws: WebSocket, message: ServerMessage): void {
    this.sendRaw(ws, JSON.stringify(message));
  }

  private sendRaw(ws: WebSocket, serialized: string): void {
    try {
      ws.send(serialized);
    } catch {
      // Сокет закрыт — webSocketClose выполнит полную очистку
    }
  }

  private sendError(ws: WebSocket, code: string, message: string): void {
    this.send(ws, { type: "error", code, message });
  }
}
