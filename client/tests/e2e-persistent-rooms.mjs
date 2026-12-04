import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLIENT_DIR = path.resolve(__dirname, "..");
const REPO_DIR = path.resolve(CLIENT_DIR, "..");
const DIST_DIR = path.join(CLIENT_DIR, "dist");
const RESULTS_DIR = path.join(REPO_DIR, "test-results");

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
];

function findBrowserExecutable() {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("No Chromium/Chrome/Edge executable found on system");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============================================================================
// Pure Node.js RFC 6455 Local Nostr Relay
// ============================================================================

function wsBuildFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function createWsConnection(socket, onMessage, onClose) {
  let buf = Buffer.alloc(0);
  let closed = false;
  let fragOpcode = 0;
  let fragChunks = [];

  const api = {
    isOpen: () => !closed && !socket.destroyed && socket.writable,
    sendText(text) {
      if (!api.isOpen()) return;
      try {
        socket.write(wsBuildFrame(0x1, Buffer.from(text, "utf8")));
      } catch {
        // closing
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        socket.write(wsBuildFrame(0x8, Buffer.alloc(0)));
      } catch {
        // ignore
      }
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      onClose();
    },
  };

  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        payloadLen = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = masked ? 4 : 0;
      const frameLen = offset + maskLen + payloadLen;
      if (buf.length < frameLen) return;

      const payload = Buffer.from(buf.subarray(offset + maskLen, frameLen));
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= mask[i & 3];
        }
      }
      buf = buf.subarray(frameLen);

      if (opcode === 0x8) {
        api.close();
        return;
      }
      if (opcode === 0x9) {
        if (api.isOpen()) {
          try {
            socket.write(wsBuildFrame(0xa, payload));
          } catch {
            // ignore
          }
        }
        continue;
      }
      if (opcode === 0xa) continue;

      if (opcode === 0x0) {
        fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragChunks);
          const op = fragOpcode;
          fragOpcode = 0;
          fragChunks = [];
          if (op === 0x1) onMessage(full.toString("utf8"));
        }
      } else if (!fin) {
        fragOpcode = opcode;
        fragChunks = [payload];
      } else if (opcode === 0x1) {
        onMessage(payload.toString("utf8"));
      }
    }
  });

  const handleEnd = () => {
    if (!closed) {
      closed = true;
      onClose();
    }
  };
  socket.on("close", handleEnd);
  socket.on("error", handleEnd);
  return api;
}

function matchesNostrFilter(ev, filter) {
  if (!filter || typeof filter !== "object") return true;
  if (Array.isArray(filter.ids) && !filter.ids.includes(ev.id)) return false;
  if (Array.isArray(filter.authors) && !filter.authors.includes(ev.pubkey)) {
    return false;
  }
  if (Array.isArray(filter.kinds) && !filter.kinds.includes(ev.kind)) {
    return false;
  }
  if (typeof filter.since === "number" && ev.created_at < filter.since) {
    return false;
  }
  if (typeof filter.until === "number" && ev.created_at > filter.until) {
    return false;
  }
  const tags = Array.isArray(ev.tags) ? ev.tags : [];
  for (const [key, vals] of Object.entries(filter)) {
    if (key.startsWith("#") && key.length === 2 && Array.isArray(vals)) {
      const tagName = key.slice(1);
      const matched = tags.some(
        (t) => Array.isArray(t) && t[0] === tagName && vals.includes(t[1])
      );
      if (!matched) return false;
    }
  }
  return true;
}

async function startLocalNostrRelay(name) {
  const clients = new Set();
  const storedEvents = [];
  const MAX_STORED = 2000;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(`Andromeda Persistent Rooms E2E Relay (${name})`);
  });

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    const clientCtx = {
      ws: null,
      subs: new Map(),
      pubkeyHint: null,
    };

    const ws = createWsConnection(
      socket,
      (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (!Array.isArray(msg) || msg.length < 2) return;
        const cmd = msg[0];

        if (cmd === "REQ") {
          const subId = String(msg[1]);
          const filters = msg.slice(2);
          clientCtx.subs.set(subId, filters);
          for (const f of filters) {
            if (
              (subId === "sparta-self-restore" ||
                subId === "sparta-history-sync") &&
              Array.isArray(f?.authors) &&
              f.authors.length === 1
            ) {
              clientCtx.pubkeyHint = f.authors[0];
            }
          }
          const nowSec = Math.floor(Date.now() / 1000);
          for (const ev of storedEvents) {
            if (ev.kind === 24242 && nowSec - ev.created_at > 150) continue;
            if (filters.some((f) => matchesNostrFilter(ev, f))) {
              ws.sendText(JSON.stringify(["EVENT", subId, ev]));
            }
          }
          ws.sendText(JSON.stringify(["EOSE", subId]));
        } else if (cmd === "CLOSE") {
          clientCtx.subs.delete(String(msg[1]));
        } else if (cmd === "EVENT") {
          const ev = msg[1];
          if (!ev || typeof ev !== "object" || !ev.id) return;
          if (ev.pubkey && !clientCtx.pubkeyHint) {
            clientCtx.pubkeyHint = ev.pubkey;
          }
          ws.sendText(JSON.stringify(["OK", ev.id, true, ""]));

          if (ev.kind === 0 || ev.kind === 3) {
            for (let i = storedEvents.length - 1; i >= 0; i -= 1) {
              if (
                storedEvents[i].kind === ev.kind &&
                storedEvents[i].pubkey === ev.pubkey
              ) {
                storedEvents.splice(i, 1);
              }
            }
          } else if (ev.kind >= 30000 && ev.kind < 40000) {
            const dTag = (ev.tags || []).find((t) => t[0] === "d")?.[1] ?? "";
            for (let i = storedEvents.length - 1; i >= 0; i -= 1) {
              const prevD =
                (storedEvents[i].tags || []).find((t) => t[0] === "d")?.[1] ?? "";
              if (
                storedEvents[i].kind === ev.kind &&
                storedEvents[i].pubkey === ev.pubkey &&
                prevD === dTag
              ) {
                storedEvents.splice(i, 1);
              }
            }
          }
          storedEvents.push(ev);
          if (storedEvents.length > MAX_STORED) {
            storedEvents.splice(0, storedEvents.length - MAX_STORED);
          }

          for (const c of clients) {
            if (!c.ws.isOpen()) continue;
            for (const [subId, filters] of c.subs.entries()) {
              if (filters.some((f) => matchesNostrFilter(ev, f))) {
                c.ws.sendText(JSON.stringify(["EVENT", subId, ev]));
              }
            }
          }
        }
      },
      () => {
        clients.delete(clientCtx);
      }
    );

    clientCtx.ws = ws;
    clients.add(clientCtx);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `ws://127.0.0.1:${port}`,
    dropConnectionsForPubkey(pk) {
      for (const c of Array.from(clients)) {
        if (!pk || c.pubkeyHint === pk) {
          c.ws.close();
        }
      }
    },
    close: () =>
      new Promise((resolve) => {
        for (const c of Array.from(clients)) c.ws.close();
        server.close(() => resolve());
      }),
  };
}

const MIME_MAP = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".wasm": "application/wasm",
};

async function startStaticServer(rootDir) {
  const server = http.createServer((req, res) => {
    const cleanUrl = (req.url || "/").split("?")[0];
    let filePath = path.join(rootDir, cleanUrl === "/" ? "index.html" : cleanUrl);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(rootDir, "index.html");
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_MAP[ext] || "application/octet-stream",
    });
    fs.createReadStream(filePath).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// ============================================================================
// Test Runner
// ============================================================================

const checks = [];
function recordCheck(stage, name, passed, details = "") {
  checks.push({ stage, name, passed: Boolean(passed), details });
  console.log(
    `[${passed ? "PASS" : "FAIL"}] [${stage}] ${name}${details ? ` — ${details}` : ""}`
  );
}

async function createClient(browser, appUrl, relayUrls, label, roomTimings) {
  const context = await browser.newContext({
    viewport: { width: 1366, height: 820 },
    permissions: ["clipboard-read", "clipboard-write", "microphone", "camera"],
  });

  await context.addInitScript(
    ({ relays, timings }) => {
      window.__ANDROMEDA_ROOM_TIMINGS__ = timings;

      if (!localStorage.getItem("sparta:network:v2")) {
        localStorage.setItem(
          "sparta:network:v2",
          JSON.stringify({
            relays,
            turnEnabled: true,
            turnUrls:
              "turn:standard.relay.metered.ca:80, turn:standard.relay.metered.ca:80?transport=tcp, turn:standard.relay.metered.ca:443, turns:standard.relay.metered.ca:443?transport=tcp",
            turnUsername: "162a94bdeef2d2fea750a067",
            turnCredential: "eIlaKVtLBOCkjaW9",
            forceRelay: false,
          })
        );
      }

      window.__E2E_PC_CONFIGS__ = [];
      window.__E2E_PCS__ = [];
      const OrigPC = window.RTCPeerConnection;
      if (typeof OrigPC === "function") {
        const TrackedPC = function (cfg) {
          const pc = new OrigPC(cfg);
          window.__E2E_PCS__.push(pc);
          window.__E2E_PC_CONFIGS__.push({
            ts: Date.now(),
            iceServers: cfg?.iceServers || [],
            iceTransportPolicy: cfg?.iceTransportPolicy || "all",
          });
          return pc;
        };
        TrackedPC.prototype = OrigPC.prototype;
        Object.setPrototypeOf(TrackedPC, OrigPC);
        window.RTCPeerConnection = TrackedPC;
      }

      window.__E2E_BLACKBOX_STREAM__ = [];
      window.addEventListener("andromeda:blackbox", (e) => {
        if (e && e.detail) window.__E2E_BLACKBOX_STREAM__.push(e.detail);
      });

      window.__E2E_UNHANDLED__ = [];
      window.addEventListener("unhandledrejection", (e) => {
        window.__E2E_UNHANDLED__.push(
          e.reason instanceof Error ? e.reason.message : String(e.reason)
        );
      });
    },
    { relays: relayUrls, timings: roomTimings }
  );

  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err.message || String(err));
  });

  await page.goto(appUrl, { waitUntil: "domcontentloaded" });
  return { context, page, label, consoleErrors, pageErrors };
}

async function onboardUser(page, nickname) {
  await page.waitForSelector('input[placeholder=""]', { timeout: 10000 });
  await page.locator('input[placeholder=""]').first().fill(nickname);
  await page.locator('button[type="submit"]:has-text("Создать профиль и войти")').click();
  await page.waitForSelector('h1:has-text("Andromeda готова к звонкам")', {
    timeout: 15000,
  });
  await page.waitForSelector('aside [data-testid="relays-status-badge"]:has-text("2/2")', {
    timeout: 15000,
  });
  return page.evaluate(() =>
    JSON.parse(localStorage.getItem("sparta:profile:v2") || "{}")
  );
}

async function makeMutualFriends(page1, profile1, page2, profile2) {
  await page1.locator('aside button[title="Добавить друга по ID"]').click();
  await page1.locator('[data-testid="friend-search-input"]').fill(profile2.userId);
  await page1.locator('[data-testid="friend-search-submit"]').click();
  await page1.locator('[data-testid="friend-preview-add-btn"]').waitFor({
    state: "visible",
    timeout: 10000,
  });
  await page1.locator('[data-testid="friend-preview-add-btn"]').click();
  await sleep(400);
  await page1.locator('aside button[title="Добавить друга по ID"]').click();

  await page2.locator('aside button:has-text("Заявки")').click();
  await page2
    .locator('aside button:has-text("Принять")')
    .first()
    .waitFor({ state: "visible", timeout: 10000 });
  await page2.locator('aside button:has-text("Принять")').first().click();
  await page2.locator('aside button:has-text("Друзья")').first().click();
  await sleep(700);
}

async function getBlackBoxMessages(page) {
  return page.evaluate(() =>
    (window.__E2E_BLACKBOX_STREAM__ || []).map((e) => ({
      tag: e.tag,
      level: e.level,
      message: String(e.message || ""),
    }))
  );
}

async function main() {
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const staticServer = await startStaticServer(DIST_DIR);
  const relays = [
    await startLocalNostrRelay("R1"),
    await startLocalNostrRelay("R2"),
  ];
  const relayUrls = relays.map((r) => r.url);

  // Ускоренные тайминги только для E2E-стенда (в Tauri production жёстко 180с / 20с)
  const roomTimings = {
    soloTimeoutMs: 4_500,
    heartbeatIntervalMs: 1_200,
    peerHeartbeatTimeoutMs: 6_500,
    peerHardTimeoutMs: 8_000,
  };

  const browser = await chromium.launch({
    executablePath: findBrowserExecutable(),
    headless: true,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      "--no-sandbox",
    ],
  });

  try {
    console.log("=== Persistent Rooms E2E (v3.0.0) ===");
    const clientA = await createClient(browser, staticServer.url, relayUrls, "A", roomTimings);
    const clientB = await createClient(browser, staticServer.url, relayUrls, "B", roomTimings);
    const clientC = await createClient(browser, staticServer.url, relayUrls, "C", roomTimings);

    const profileA = await onboardUser(clientA.page, "AlphaRoom");
    const profileB = await onboardUser(clientB.page, "BetaRoom");
    const profileC = await onboardUser(clientC.page, "GammaRoom");

    await makeMutualFriends(clientA.page, profileA, clientB.page, profileB);
    await makeMutualFriends(clientA.page, profileA, clientC.page, profileC);

    await clientA.page.waitForSelector('aside:has-text("Друзья — 2/2")', { timeout: 15000 });
    await clientB.page.waitForSelector('aside:has-text("Друзья — 1/1")', { timeout: 15000 });
    await clientC.page.waitForSelector('aside:has-text("Друзья — 1/1")', { timeout: 15000 });

    // ------------------------------------------------------------------
    // 1. Alpha creates persistent room and Beta accepts
    // ------------------------------------------------------------------
    await clientA.page.locator('aside div.group:has-text("BetaRoom") button[title="Позвонить"]').click();
    await clientB.page.waitForSelector('button:has-text("Принять")', { timeout: 15000 });
    await clientB.page.locator('button:has-text("Принять")').click();

    await clientA.page.waitForSelector('header:has-text("2 / 6 участников")', { timeout: 15000 });
    await clientB.page.waitForSelector('header:has-text("2 / 6 участников")', { timeout: 15000 });
    await sleep(1500);

    // ------------------------------------------------------------------
    // 2. Gamma (outside room) sees ONLY single "Подключиться" button & joins -> 3/6!
    // ------------------------------------------------------------------
    await clientC.page.waitForSelector('[data-testid="join-room-btn"]:has-text("Подключиться")', {
      timeout: 10000,
    });
    const gammaHasReturnBtn =
      (await clientC.page.locator('button:has-text("Вернуться в разговор")').count()) > 0;
    const gammaCardJoinCount = await clientC.page
      .locator('[data-testid="active-room-card"] button:has-text("Подключиться")')
      .count();
    recordCheck(
      "ROOMS-1",
      "Outside user sees strictly one 'Подключиться' button per active room and zero 'Вернуться в разговор' buttons",
      gammaCardJoinCount === 1 && !gammaHasReturnBtn,
      `cardJoinBtns=${gammaCardJoinCount}, returnBtns=${gammaHasReturnBtn}`
    );

    await clientC.page.locator('[data-testid="join-room-btn"]').first().click();
    await clientA.page.waitForSelector('header:has-text("3 / 6 участников")', { timeout: 15000 });
    await clientB.page.waitForSelector('header:has-text("3 / 6 участников")', { timeout: 15000 });
    await clientC.page.waitForSelector('header:has-text("3 / 6 участников")', { timeout: 15000 });
    recordCheck("ROOMS-2", "3rd participant joins active persistent room via single 'Подключиться' (3/6)", true);

    // ------------------------------------------------------------------
    // 3. Beta & Gamma leave locally -> room stays open for Alpha, solo timer starts!
    // ------------------------------------------------------------------
    await clientC.page.locator('footer button:has-text("Выйти")').click();
    await clientC.page.waitForSelector('h1:has-text("Andromeda готова к звонкам")', { timeout: 10000 });
    await clientA.page.waitForSelector('header:has-text("2 / 6 участников")', { timeout: 10000 });
    // With 2 participants left, solo timer must NOT start
    const soloBadgeWith2 = await clientA.page
      .locator('[data-testid="solo-timeout-badge"]')
      .isVisible()
      .catch(() => false);
    recordCheck("ROOMS-3", "Local leave by 3rd peer keeps room open (2/6) without starting solo timer", !soloBadgeWith2);

    const pcCountBeforeLeaveB = await clientB.page.evaluate(() => window.__E2E_PCS__.length);
    await clientB.page.locator('footer button:has-text("Выйти")').click();
    await clientB.page.waitForSelector('h1:has-text("Andromeda готова к звонкам")', { timeout: 10000 });
    const dockGoneB = (await clientB.page.locator("footer").count()) === 0;

    await clientA.page.waitForSelector('header:has-text("1 / 6 участников")', { timeout: 10000 });
    const soloBadgeVisibleA = await clientA.page
      .locator('[data-testid="solo-timeout-badge"]')
      .waitFor({ state: "visible", timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    recordCheck(
      "ROOMS-4",
      "Local leave by 2nd peer frees B cleanly while A stays in room (1/6) with active solo timer",
      dockGoneB && soloBadgeVisibleA,
      `dockGoneB=${dockGoneB}, soloBadgeA=${soloBadgeVisibleA}`
    );

    // ------------------------------------------------------------------
    // 4. Beta rejoins via single "Подключиться" -> fresh RTCPeerConnection + Metered TURN + cancels A's solo timer!
    // ------------------------------------------------------------------
    await clientB.page.waitForSelector('[data-testid="join-room-btn"]:has-text("Подключиться")', {
      timeout: 10000,
    });
    const betaSidebarJoinCount = await clientB.page
      .locator('[data-testid="sidebar-join-room-btn"]')
      .count();
    await clientB.page.locator('[data-testid="join-room-btn"]').first().click();

    await clientA.page.waitForSelector('header:has-text("2 / 6 участников")', { timeout: 10000 });
    await clientB.page.waitForSelector('header:has-text("2 / 6 участников")', { timeout: 10000 });
    await sleep(1200);

    const soloBadgeGoneAfterRejoin = !(await clientA.page
      .locator('[data-testid="solo-timeout-badge"]')
      .isVisible()
      .catch(() => false));

    const pcVerifyB = await clientB.page.evaluate((prevCount) => {
      const pcs = window.__E2E_PCS__ || [];
      const cfgs = window.__E2E_PC_CONFIGS__ || [];
      const latestCfg = cfgs[cfgs.length - 1];
      const hasMeteredTurn = JSON.stringify(latestCfg?.iceServers || []).includes(
        "standard.relay.metered.ca"
      );
      const latestPc = pcs[pcs.length - 1];
      return {
        createdFreshPc: pcs.length > prevCount,
        hasMeteredTurn,
        iceState: latestPc?.iceConnectionState || "none",
      };
    }, pcCountBeforeLeaveB);

    // Confirm Call Chat delivers cleanly over fresh RTCPeerConnection after rejoin
    if (!(await clientA.page.locator('aside:has-text("Чат звонка")').isVisible().catch(() => false))) {
      await clientA.page.locator('header button[title="Чат звонка"]').click();
    }
    if (!(await clientB.page.locator('aside:has-text("Чат звонка")').isVisible().catch(() => false))) {
      await clientB.page.locator('header button[title="Чат звонка"]').click();
    }
    const rejoinMsg = `REJOIN_OK_${Date.now()}`;
    await clientB.page.locator('input[placeholder*="Сообщение"]').fill(rejoinMsg);
    await clientB.page.locator('input[placeholder*="Сообщение"]').press("Enter");
    const rejoinMsgDelivered = await clientA.page
      .locator(`p:has-text("${rejoinMsg}")`)
      .waitFor({ state: "visible", timeout: 10000 })
      .then(() => true)
      .catch(() => false);

    recordCheck(
      "ROOMS-5",
      "Clean rejoin creates fresh RTCPeerConnection with Metered TURN, cancels solo timer & delivers Call Chat",
      betaSidebarJoinCount === 1 &&
        soloBadgeGoneAfterRejoin &&
        pcVerifyB.createdFreshPc &&
        pcVerifyB.hasMeteredTurn &&
        rejoinMsgDelivered,
      JSON.stringify({ betaSidebarJoinCount, soloBadgeGoneAfterRejoin, ...pcVerifyB, rejoinMsgDelivered })
    );

    // ------------------------------------------------------------------
    // 5. Ghost session cleanup: Beta drops without room_leave, reloads & rejoins -> 0 duplicates!
    // ------------------------------------------------------------------
    // Disable beforeunload room_leave on B to simulate an abrupt process crash / ghost session
    await clientB.page.evaluate(() => {
      const origSend = WebSocket.prototype.send;
      WebSocket.prototype.send = function () {};
      window.__RESTORE_WS__ = origSend;
    });
    await clientB.page.reload({ waitUntil: "domcontentloaded" });
    await clientB.page.waitForSelector('aside [data-testid="relays-status-badge"]:has-text("2/2")', {
      timeout: 15000,
    });
    await clientB.page.waitForSelector('[data-testid="join-room-btn"]:has-text("Подключиться")', {
      timeout: 10000,
    });
    await clientB.page.locator('[data-testid="join-room-btn"]').first().click();
    await clientB.page.waitForSelector('header:has-text("2 / 6 участников")', { timeout: 10000 });
    await sleep(1500);

    const stillTwoParticipantsA = await clientA.page
      .locator('header:has-text("2 / 6 участников")')
      .isVisible()
      .catch(() => false);
    const ghostCleanedLogged = await clientA.page.evaluate(() => {
      const logs = (window.__E2E_BLACKBOX_STREAM__ || []).map((e) => String(e.message || ""));
      return logs.some(
        (m) => m.includes("user_rejoined") && m.includes("ghostCleaned=true")
      );
    });
    // Also verify fresh DataChannel works post-ghost-replacement
    if (!(await clientB.page.locator('aside:has-text("Чат звонка")').isVisible().catch(() => false))) {
      await clientB.page.locator('header button[title="Чат звонка"]').click();
    }
    const postGhostMsg = `POST_GHOST_OK_${Date.now()}`;
    await clientB.page.locator('input[placeholder*="Сообщение"]').fill(postGhostMsg);
    await clientB.page.locator('input[placeholder*="Сообщение"]').press("Enter");
    const postGhostDelivered = await clientA.page
      .locator(`p:has-text("${postGhostMsg}")`)
      .waitFor({ state: "visible", timeout: 10000 })
      .then(() => true)
      .catch(() => false);

    recordCheck(
      "ROOMS-6",
      "Ghost session deduplication replaces stale peer on abrupt rejoin without duplicate participants",
      stillTwoParticipantsA && ghostCleanedLogged && postGhostDelivered,
      JSON.stringify({ stillTwoParticipantsA, ghostCleanedLogged, postGhostDelivered })
    );

    // ------------------------------------------------------------------
    // 6. Heartbeat detects network drop -> starts solo timer -> solo_timeout closes room with exact toast!
    // ------------------------------------------------------------------
    await clientB.context.setOffline(true);
    for (const r of relays) r.dropConnectionsForPubkey(profileB.nostrPubkey);

    // Alpha's heartbeat watchdog (~6.5s..8s) evicts B -> solo timer starts -> expires (~4.5s) -> idle + exact toast
    const soloClosedToIdle = await clientA.page
      .locator('h1:has-text("Andromeda готова к звонкам")')
      .waitFor({ state: "visible", timeout: 24000 })
      .then(() => true)
      .catch(() => false);
    const exactSoloToast = await clientA.page
      .locator('text="Разговор завершён, так как в комнате никого не осталось"')
      .isVisible()
      .catch(() => false);
    const dockGoneAfterSoloTimeout = (await clientA.page.locator("footer").count()) === 0;
    recordCheck(
      "ROOMS-7",
      "Heartbeat detects dropped peer and solo_timeout closes room to idle with exact Russian notice",
      soloClosedToIdle && exactSoloToast && dockGoneAfterSoloTimeout,
      `idle=${soloClosedToIdle}, exactToast=${exactSoloToast}, dockGone=${dockGoneAfterSoloTimeout}`
    );

    await clientB.context.setOffline(false);

    // ------------------------------------------------------------------
    // 7. Instant cleanup when 0 participants remain (creator leaves solo room -> no stray solo_timeout!)
    // ------------------------------------------------------------------
    const logsBeforeEmpty = (await getBlackBoxMessages(clientA.page)).filter((e) =>
      e.message.includes("room_closed_solo_timeout")
    ).length;
    await clientA.page.locator('aside div.group:has-text("GammaRoom") button[title="Позвонить"]').click();
    await clientA.page.waitForSelector('footer button:has-text("Выйти")', { timeout: 10000 });
    await sleep(300);
    await clientA.page.locator('footer button:has-text("Выйти")').click();
    await clientA.page.waitForSelector('h1:has-text("Andromeda готова к звонкам")', { timeout: 10000 });
    // Wait longer than soloTimeoutMs (4.5s) to prove timer was cancelled immediately when room reached 0 users
    await sleep(5200);
    const logsAfterEmpty = (await getBlackBoxMessages(clientA.page)).filter((e) =>
      e.message.includes("room_closed_solo_timeout")
    ).length;
    recordCheck(
      "ROOMS-8",
      "Leaving solo room (0 participants) clears room & solo timer immediately without stray timeout",
      logsAfterEmpty === logsBeforeEmpty,
      `before=${logsBeforeEmpty}, after=${logsAfterEmpty}`
    );

    // ------------------------------------------------------------------
    // 8. Black Box v2 diagnostic events & zero errors audit
    // ------------------------------------------------------------------
    const allLogsA = await getBlackBoxMessages(clientA.page);
    const allLogsB = await getBlackBoxMessages(clientB.page);
    const combinedMessages = [...allLogsA, ...allLogsB].map((e) => e.message);
    const requiredEvents = [
      "room_created",
      "user_left",
      "solo_timer_started",
      "solo_timer_cancelled",
      "user_rejoined",
      "room_closed_solo_timeout",
    ];
    const missingEvents = requiredEvents.filter(
      (ev) => !combinedMessages.some((m) => m.includes(ev))
    );
    recordCheck(
      "BLACKBOX",
      "All 6 persistent room diagnostic events recorded in Black Box v2",
      missingEvents.length === 0,
      `missing=${JSON.stringify(missingEvents)}`
    );

    const bbErrors = [...allLogsA, ...allLogsB].filter((e) => e.level === "ERROR");
    const unhandled = [
      ...(await clientA.page.evaluate(() => window.__E2E_UNHANDLED__ || [])),
      ...(await clientB.page.evaluate(() => window.__E2E_UNHANDLED__ || [])),
      ...(await clientC.page.evaluate(() => window.__E2E_UNHANDLED__ || [])),
    ];
    recordCheck(
      "AUDIT",
      "Zero console errors, page errors, unhandled rejections, and Black Box ERROR entries",
      clientA.consoleErrors.length === 0 &&
        clientB.consoleErrors.length === 0 &&
        clientC.consoleErrors.length === 0 &&
        clientA.pageErrors.length === 0 &&
        clientB.pageErrors.length === 0 &&
        clientC.pageErrors.length === 0 &&
        unhandled.length === 0 &&
        bbErrors.length === 0,
      JSON.stringify({
        consoleErrors: [clientA.consoleErrors, clientB.consoleErrors, clientC.consoleErrors],
        pageErrors: [clientA.pageErrors, clientB.pageErrors, clientC.pageErrors],
        unhandled,
        bbErrors,
      })
    );
  } finally {
    await browser.close().catch(() => {});
    for (const r of relays) await r.close().catch(() => {});
    await staticServer.close().catch(() => {});
  }

  const passed = checks.filter((c) => c.passed).length;
  console.log(`\n========================================`);
  console.log(`PERSISTENT ROOMS E2E SUMMARY: ${passed}/${checks.length} PASSED`);
  console.log(`========================================`);
  if (passed < checks.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Fatal E2E error:", err);
  process.exitCode = 1;
});
