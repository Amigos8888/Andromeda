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
// RFC 6455 Local Nostr Relay (supports replaceable 0/3 & parameterized 30000-39999)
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
    res.end(`Andromeda Friends E2E Relay (${name})`);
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

    const clientCtx = { ws: null, subs: new Map(), pubkeyHint: null };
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

          // Replaceable events (kind 0, kind 3)
          if (ev.kind === 0 || ev.kind === 3) {
            for (let i = storedEvents.length - 1; i >= 0; i -= 1) {
              if (
                storedEvents[i].kind === ev.kind &&
                storedEvents[i].pubkey === ev.pubkey &&
                ev.created_at >= storedEvents[i].created_at
              ) {
                storedEvents.splice(i, 1);
              }
            }
          }
          // Parameterized replaceable events (NIP-01 kind 30000..39999 by kind+pubkey+d-tag)
          if (ev.kind >= 30000 && ev.kind < 40000) {
            const dTag = (ev.tags || []).find((t) => t[0] === "d")?.[1] ?? "";
            let dominated = false;
            for (let i = storedEvents.length - 1; i >= 0; i -= 1) {
              const old = storedEvents[i];
              if (old.kind === ev.kind && old.pubkey === ev.pubkey) {
                const oldD = (old.tags || []).find((t) => t[0] === "d")?.[1] ?? "";
                if (oldD === dTag) {
                  if (ev.created_at >= old.created_at) {
                    storedEvents.splice(i, 1);
                  } else {
                    dominated = true;
                  }
                }
              }
            }
            if (dominated) return;
          }

          storedEvents.push(ev);
          if (storedEvents.length > MAX_STORED) {
            storedEvents.splice(0, storedEvents.length - MAX_STORED);
          }

          for (const other of clients) {
            if (!other.ws.isOpen()) continue;
            for (const [subId, filters] of other.subs.entries()) {
              if (filters.some((f) => matchesNostrFilter(ev, f))) {
                other.ws.sendText(JSON.stringify(["EVENT", subId, ev]));
                break;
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
  const port = server.address().port;
  return {
    name,
    url: `ws://127.0.0.1:${port}`,
    dropConnectionsForPubkey(pubkey) {
      for (const c of Array.from(clients)) {
        if (!pubkey || c.pubkeyHint === pubkey) {
          c.ws.close();
        }
      }
    },
    close() {
      for (const c of Array.from(clients)) c.ws.close();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
};

async function startStaticServer(rootDir) {
  const server = http.createServer((req, res) => {
    const cleanUrl = (req.url || "/").split("?")[0];
    let relPath = cleanUrl === "/" ? "index.html" : cleanUrl.replace(/^\/+/, "");
    let fullPath = path.join(rootDir, relPath);
    if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      fullPath = path.join(rootDir, "index.html");
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    fs.createReadStream(fullPath).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// ============================================================================
// Test Runner Helpers
// ============================================================================

const report = {
  startedAt: new Date().toISOString(),
  checks: [],
  findings: [],
  consoleErrors: {},
  pageErrors: {},
  unhandledRejections: {},
};

function recordCheck(stage, name, passed, details = "") {
  const entry = { stage, name, passed: Boolean(passed), details };
  report.checks.push(entry);
  const tag = passed ? "PASS" : "FAIL";
  console.log(`[${tag}] [${stage}] ${name}${details ? ` — ${details}` : ""}`);
  if (!passed) report.findings.push(entry);
}

async function createClient(browser, label, appUrl, relayUrls, opts = {}) {
  report.consoleErrors[label] = [];
  report.pageErrors[label] = [];
  report.unhandledRejections[label] = [];

  const viewport = opts.viewport || { width: 1366, height: 820 };
  const context = await browser.newContext({
    viewport,
    screen: viewport,
    hasTouch: Boolean(opts.isMobile),
    isMobile: Boolean(opts.isMobile),
    ...(opts.isMobile
      ? {
          userAgent:
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
        }
      : {}),
    permissions: ["clipboard-read", "clipboard-write"],
  });

  await context.addInitScript(
    ({ relays, seedFriends, seedProfile }) => {
      if (!localStorage.getItem("sparta:network:v2")) {
        localStorage.setItem(
          "sparta:network:v2",
          JSON.stringify({
            relays,
            turnEnabled: false,
            turnUrls:
              "turn:standard.relay.metered.ca:80, turns:standard.relay.metered.ca:443?transport=tcp",
            turnUsername: "162a94bdeef2d2fea750a067",
            turnCredential: "eIlaKVtLBOCkjaW9",
            forceRelay: false,
          })
        );
      }
      if (seedProfile && !localStorage.getItem("sparta:profile:v2")) {
        localStorage.setItem("sparta:profile:v2", JSON.stringify(seedProfile));
      }
      if (seedFriends && !localStorage.getItem("sparta:friends:v2")) {
        localStorage.setItem("sparta:friends:v2", JSON.stringify(seedFriends));
      }
      window.__E2E_UNHANDLED__ = [];
      window.addEventListener("unhandledrejection", (e) => {
        window.__E2E_UNHANDLED__.push(
          e.reason instanceof Error
            ? `${e.reason.name}: ${e.reason.message}`
            : String(e.reason)
        );
      });
      window.__E2E_BLACKBOX_STREAM__ = [];
      window.addEventListener("andromeda:blackbox", (e) => {
        if (e?.detail) window.__E2E_BLACKBOX_STREAM__.push(e.detail);
      });
    },
    {
      relays: relayUrls,
      seedFriends: opts.seedFriends || null,
      seedProfile: opts.seedProfile || null,
    }
  );

  const page = await context.newPage();

  // Default updater route mock (overridable per test) so background 3s check never hits real GitHub
  await page.route("https://github.com/Amigos8888/Andromeda/**", async (route) => {
    const url = route.request().url();
    if (url.includes("latest.json")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: JSON.stringify({
          version: "1.0.0",
          notes: "Актуальная версия Andromeda",
          platforms: {
            "windows-x86_64": {
              url: "https://github.com/Amigos8888/Andromeda/releases/download/v1.0.0/Andromeda-v1.0.0-setup.exe",
              signature: "sig",
            },
            "android-aarch64": {
              version: "1.0.0",
              url: "https://github.com/Amigos8888/Andromeda/releases/download/v1.0.0/Andromeda-v1.0.0.apk",
              signature: "android-apk-v1.0.0",
              size: 12345678,
            },
          },
        }),
      });
      return;
    }
    await route.fulfill({ status: 200, body: "ok" });
  });
  await page.route("https://api.github.com/**", async (route) => {
    // Force HTTP 403 on api.github.com globally to prove zero dependency on rate-limited GitHub API!
    await route.fulfill({
      status: 403,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ message: "API rate limit exceeded" }),
    });
  });

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const txt = msg.text();
      report.consoleErrors[label].push(txt);
      console.log(`[CONSOLE.ERROR][${label}] ${txt}`);
    }
  });
  page.on("pageerror", (err) => {
    const txt = `${err.name}: ${err.message}`;
    report.pageErrors[label].push(txt);
    console.log(`[PAGEERROR][${label}] ${txt}`);
  });

  await page.goto(appUrl, { waitUntil: "domcontentloaded" });
  return { context, page, label };
}

async function registerUser(page, nickname, isMobile = false) {
  await page.waitForSelector('h1:has-text("Добро пожаловать в Andromeda")', {
    timeout: 15000,
  });
  await page.locator('form input[type="text"]').first().fill(nickname);
  await page.locator('button:has-text("Создать профиль и войти")').click();
  if (isMobile) {
    await page.waitForSelector('nav[aria-label="Мобильная навигация"]', {
      timeout: 15000,
    });
    await page.waitForSelector(
      'header button[title="Состояние релеев Nostr"]:has-text("3/3")',
      { timeout: 15000 }
    );
  } else {
    await page.waitForSelector('h1:has-text("Andromeda готова к звонкам")', {
      timeout: 15000,
    });
    await page.waitForSelector('aside button:has-text("3/3")', {
      timeout: 15000,
    });
  }
  // Wait briefly for directory record publication to propagate across relays
  await sleep(450);
  return page.evaluate(() =>
    JSON.parse(localStorage.getItem("sparta:profile:v2") || "null")
  );
}

async function ensureSearchOpen(page, isMobile = false) {
  const input = page.locator('[data-testid="friend-search-input"]');
  if (await input.isVisible().catch(() => false)) {
    return input;
  }
  const btn = isMobile
    ? page.locator('header button[title="Добавить друга по ID"]')
    : page.locator('aside button[title="Добавить друга по ID"]');
  await btn.click();
  await input.waitFor({ state: "visible", timeout: 5000 });
  return input;
}

async function main() {
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  if (!fs.existsSync(path.join(DIST_DIR, "index.html"))) {
    throw new Error(`dist/index.html not found at ${DIST_DIR}. Run npm run build first.`);
  }

  const staticServer = await startStaticServer(DIST_DIR);
  const relays = [
    await startLocalNostrRelay("fr-relay-1"),
    await startLocalNostrRelay("fr-relay-2"),
    await startLocalNostrRelay("fr-relay-3"),
  ];
  const relayUrls = relays.map((r) => r.url);
  const executablePath = findBrowserExecutable();

  const browser = await chromium.launch({
    executablePath,
    headless: false,
    args: [
      "--use-fake-ui-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--window-size=1366,820",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });

  const clients = [];

  try {
    // ------------------------------------------------------------------------
    // 1. Legacy v1.4.6 backward compatibility check
    // ------------------------------------------------------------------------
    console.log("\n=== 1. Backward Compatibility (v1.4.6 friends preserved) ===");
    const legacyFriend = {
      userId: "OldBuddy#4242",
      nickname: "OldBuddy",
      avatarColor: "#10b981",
      nostrPubkey: "a".repeat(64),
      status: "offline",
      roomId: null,
      known: true,
      lastSeenAt: null,
      volume: 100,
    };
    const legacyClient = await createClient(browser, "LEGACY", staticServer.url, relayUrls, {
      seedFriends: [legacyFriend],
    });
    clients.push(legacyClient);
    await registerUser(legacyClient.page, "LegacyOwner");
    const legacyVisible = await legacyClient.page
      .locator('aside:has-text("OldBuddy")')
      .isVisible();
    recordCheck(
      "COMPAT",
      "Existing v1.4.6 friends automatically preserved after upgrade to v1.5.0",
      legacyVisible
    );

    // ------------------------------------------------------------------------
    // 2. Register Main PC Clients A, B, C and Mobile Client D (390x844)
    // ------------------------------------------------------------------------
    console.log("\n=== 2. Smart Search, Anti-Ghost & Case-Insensitive Lookup ===");
    const clientA = await createClient(browser, "A", staticServer.url, relayUrls);
    const clientB = await createClient(browser, "B", staticServer.url, relayUrls);
    clients.push(clientA, clientB);
    const pageA = clientA.page;
    const pageB = clientB.page;

    const profileA = await registerUser(pageA, "RustemPc");
    const profileB = await registerUser(pageB, "ElenaUser");

    // 2a. Input without #digits -> "Такого пользователя не существует", 0 ghosts
    const searchA = await ensureSearchOpen(pageA);
    await searchA.fill("ElenaUser");
    await searchA.press("Enter");
    const noDigitsErr = await pageA
      .locator('[data-testid="friend-search-error"]:has-text("Такого пользователя не существует")')
      .waitFor({ state: "visible", timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    const noGhostFriends1 = await pageA.evaluate(
      () => JSON.parse(localStorage.getItem("sparta:friends:v2") || "[]").length === 0
    );
    recordCheck(
      "SEARCH",
      "Callsign without #digits blocked with exact 'Такого пользователя не существует' and 0 ghosts",
      noDigitsErr && noGhostFriends1
    );

    // 2b. Typo / nonexistent user on relays -> "Такого пользователя не существует", 0 ghosts
    await searchA.fill("GhostTypo#9999");
    await searchA.press("Enter");
    const typoErr = await pageA
      .locator('[data-testid="friend-search-error"]:has-text("Такого пользователя не существует")')
      .waitFor({ state: "visible", timeout: 8000 })
      .then(() => true)
      .catch(() => false);
    const noGhostFriends2 = await pageA.evaluate(
      () => JSON.parse(localStorage.getItem("sparta:friends:v2") || "[]").length === 0
    );
    recordCheck(
      "SEARCH",
      "Nonexistent callsign with typo blocked with 'Такого пользователя не существует' and 0 ghosts",
      typoErr && noGhostFriends2
    );

    // 2c. Self-request blocked
    await searchA.fill(`  ${profileA.userId.toLowerCase()}  `);
    await searchA.press("Enter");
    const selfErr = await pageA
      .locator('[data-testid="friend-search-error"]:has-text("Нельзя отправить заявку самому себе")')
      .waitFor({ state: "visible", timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    recordCheck("SEARCH", "Self friend request blocked", selfErr);

    // 2d. Direct hex pubkey lookup works
    await searchA.fill(profileB.nostrPubkey);
    const hexPreview = await pageA
      .locator(`[data-testid="friend-preview-userid"]:has-text("${profileB.userId}")`)
      .waitFor({ state: "visible", timeout: 8000 })
      .then(() => true)
      .catch(() => false);
    recordCheck(
      "SEARCH",
      "Direct 64-hex pubkey lookup resolves exact canonical profile preview",
      hexPreview,
      `expected=${profileB.userId}`
    );

    // 2e. Case-insensitive + whitespace trimmed callsign lookup shows preview card + active button
    await searchA.fill(`   ${profileB.userId.toLowerCase()}   `);
    const caseInsensitivePreview = await pageA
      .locator(`[data-testid="friend-preview-userid"]:has-text("${profileB.userId}")`)
      .waitFor({ state: "visible", timeout: 8000 })
      .then(() => true)
      .catch(() => false);
    const addBtnVisible = await pageA
      .locator('[data-testid="friend-preview-add-btn"]:has-text("Добавить в друзья")')
      .isVisible();
    recordCheck(
      "SEARCH",
      "Case-insensitive & trimmed callsign search shows mini preview card with exact Ник#цифры and 'Добавить в друзья'",
      caseInsensitivePreview && addBtnVisible,
      `query="${profileB.userId.toLowerCase()}", canonical="${profileB.userId}"`
    );

    // ------------------------------------------------------------------------
    // 3. Send Request -> Duplicate Guard -> Outgoing Tab -> Cancel Request
    // ------------------------------------------------------------------------
    console.log("\n=== 3. Outgoing Request, Duplicate Protection & Cancel ===");
    const addBtnA = pageA.locator('[data-testid="friend-preview-add-btn"]');
    // Rapid double-click test (duplicate protection)
    await Promise.all([
      addBtnA.click(),
      addBtnA.click().catch(() => {}),
    ]);

    const lockedPending = await pageA
      .locator('[data-testid="friend-preview-pending"]:has-text("Запрос отправлен")')
      .waitFor({ state: "visible", timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    const notInFriendsYet = await pageA.evaluate(
      () => JSON.parse(localStorage.getItem("sparta:friends:v2") || "[]").length === 0
    );
    await pageA.locator('[data-testid="friends-tab-outgoing"]').click();
    const outgoingCount1 = await pageA
      .locator('[data-testid="friend-request-card-outgoing"]')
      .count();
    const outgoingHasStatus = await pageA
      .locator('[data-testid="friend-request-card-outgoing"]:has-text("Запрос отправлен")')
      .isVisible();

    // Verify B sees incoming badge = 1
    const bIncomingBadge1 = await pageB
      .locator('[data-testid="friends-tab-badge-incoming"]:has-text("1")')
      .waitFor({ state: "visible", timeout: 10000 })
      .then(() => true)
      .catch(() => false);

    recordCheck(
      "OUTGOING",
      "Request sent -> duplicate guard locks button, appears in Outgoing (not Friends), B receives incoming badge 1",
      lockedPending && notInFriendsYet && outgoingCount1 === 1 && outgoingHasStatus && bIncomingBadge1,
      `locked=${lockedPending}, notInFriends=${notInFriendsYet}, outCount=${outgoingCount1}, bBadge=${bIncomingBadge1}`
    );

    // Cancel outgoing request on A -> disappears on BOTH A and B
    await pageA.locator('[data-testid="friend-request-cancel-btn"]').first().click();
    await pageA
      .locator('[data-testid="friend-requests-empty-outgoing"]')
      .waitFor({ state: "visible", timeout: 6000 });
    await pageB.locator('[data-testid="friends-tab-incoming"]').click();
    const bClearedAfterCancel = await pageB
      .locator('[data-testid="friend-requests-empty-incoming"]')
      .waitFor({ state: "visible", timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    recordCheck(
      "OUTGOING",
      "Cancel outgoing request clears request on both sender and recipient in real time",
      bClearedAfterCancel
    );

    // ------------------------------------------------------------------------
    // 4. Send -> Reject -> Unlock Re-send -> Accept -> Mutual Friends
    // ------------------------------------------------------------------------
    console.log("\n=== 4. Reject -> Re-send -> Accept -> Mutual Friends ===");
    // Re-send from preview (it should be unlocked after cancel!)
    await pageA.locator('[data-testid="friend-preview-add-btn"]').click();
    await pageB
      .locator('[data-testid="friend-request-card-incoming"]')
      .waitFor({ state: "visible", timeout: 10000 });
    await pageB.locator('[data-testid="friend-request-reject-btn"]').first().click();

    // B should have 0 friends & empty incoming; A should unlock 'Добавить в друзья' again!
    const bEmptyAfterReject = await pageB
      .locator('[data-testid="friend-requests-empty-incoming"]')
      .waitFor({ state: "visible", timeout: 6000 })
      .then(() => true)
      .catch(() => false);
    const aUnlockedAfterReject = await pageA
      .locator('[data-testid="friend-preview-add-btn"]:has-text("Добавить в друзья")')
      .waitFor({ state: "visible", timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    const bothStillZeroFriends =
      (await pageA.evaluate(() => JSON.parse(localStorage.getItem("sparta:friends:v2") || "[]").length)) === 0 &&
      (await pageB.evaluate(() => JSON.parse(localStorage.getItem("sparta:friends:v2") || "[]").length)) === 0;
    recordCheck(
      "REJECT",
      "Reject clears incoming, keeps 0 friends, and unlocks 'Добавить в друзья' on sender for re-sending",
      bEmptyAfterReject && aUnlockedAfterReject && bothStillZeroFriends
    );

    // Re-send request A -> B, then B Accepts!
    await pageA.locator('[data-testid="friend-preview-add-btn"]').click();
    await pageB
      .locator('[data-testid="friend-request-card-incoming"]')
      .waitFor({ state: "visible", timeout: 10000 });
    await pageB.locator('[data-testid="friend-request-accept-btn"]').first().click();

    await pageA.locator('[data-testid="friends-tab-friends"]').click();
    await pageB.locator('[data-testid="friends-tab-friends"]').click();

    const aHasB = await pageA
      .locator('aside:has-text("Друзья — 1/1")')
      .waitFor({ state: "visible", timeout: 12000 })
      .then(() => true)
      .catch(() => false);
    const bHasA = await pageB
      .locator('aside:has-text("Друзья — 1/1")')
      .waitFor({ state: "visible", timeout: 12000 })
      .then(() => true)
      .catch(() => false);
    recordCheck(
      "ACCEPT",
      "Accept mutually & automatically adds both users to main Friends list (1/1)",
      aHasB && bHasA,
      `aHasB=${aHasB}, bHasA=${bHasA}`
    );

    // ------------------------------------------------------------------------
    // 5. Cross-Device Sync (PC + Mobile 390x844 on SAME account) + Mobile UI
    // ------------------------------------------------------------------------
    console.log("\n=== 5. Cross-Device Sync (PC + Android 390x844) & Mobile Layout ===");
    const clientAMobile = await createClient(
      browser,
      "A_MOBILE",
      staticServer.url,
      relayUrls,
      {
        viewport: { width: 390, height: 844 },
        isMobile: true,
        seedProfile: profileA,
      }
    );
    clients.push(clientAMobile);
    const pageAM = clientAMobile.page;
    await pageAM.waitForSelector('nav[aria-label="Мобильная навигация"]', {
      timeout: 15000,
    });
    await pageAM.waitForSelector(
      'header button[title="Состояние релеев Nostr"]:has-text("3/3")',
      { timeout: 15000 }
    );

    // Mobile device with same key automatically syncs ElenaUser from relays!
    const mobileSyncedB = await pageAM
      .locator('button:has-text("ElenaUser")')
      .first()
      .waitFor({ state: "visible", timeout: 12000 })
      .then(() => true)
      .catch(() => false);
    recordCheck(
      "SYNC",
      "Mobile 390x844 device on same account automatically pulls synced friends from Nostr relays on startup",
      mobileSyncedB
    );

    // Register Client C (Mobile 390x844) and send friend request C -> A
    const clientC = await createClient(browser, "C_MOBILE", staticServer.url, relayUrls, {
      viewport: { width: 390, height: 844 },
      isMobile: true,
    });
    clients.push(clientC);
    const pageC = clientC.page;
    const profileC = await registerUser(pageC, "MobileGamma", true);

    // Test ghost error on Mobile 390x844 too
    const searchC = await ensureSearchOpen(pageC, true);
    await searchC.fill("NoTagMobile");
    await searchC.press("Enter");
    const mobileNoTagErr = await pageC
      .locator('[data-testid="friend-search-error"]:has-text("Такого пользователя не существует")')
      .waitFor({ state: "visible", timeout: 5000 })
      .then(() => true)
      .catch(() => false);

    // Search RustemPc in UPPERCASE on Mobile -> preview -> send request
    await searchC.fill(` ${profileA.userId.toUpperCase()} `);
    await pageC
      .locator(`[data-testid="friend-preview-userid"]:has-text("${profileA.userId}")`)
      .waitFor({ state: "visible", timeout: 8000 });
    await pageC.locator('[data-testid="friend-preview-add-btn"]').click();

    // Verify BOTH A (PC) AND A_MOBILE (390x844) receive incoming badge 1 in real time!
    const aPcSawC = await pageA
      .locator('[data-testid="friends-tab-badge-incoming"]:has-text("1")')
      .waitFor({ state: "visible", timeout: 12000 })
      .then(() => true)
      .catch(() => false);
    const aMobSawC = await pageAM
      .locator('[data-testid="friends-tab-badge-incoming"]:has-text("1")')
      .waitFor({ state: "visible", timeout: 12000 })
      .then(() => true)
      .catch(() => false);

    // Check Mobile 390x844 layout: zero horizontal overflow and zero overlapping tabs/buttons!
    await pageAM.locator('[data-testid="friends-tab-incoming"]').click();
    await pageAM
      .locator('[data-testid="friend-request-card-incoming"]')
      .waitFor({ state: "visible", timeout: 5000 });
    const mobileLayoutCheck = await pageAM.evaluate(() => {
      const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
      const tabs = Array.from(
        document.querySelectorAll('[data-testid="friends-section-tabs"] button')
      ).map((b) => b.getBoundingClientRect());
      let tabOverlap = false;
      for (let i = 0; i < tabs.length - 1; i += 1) {
        if (tabs[i].right > tabs[i + 1].left + 1) tabOverlap = true;
      }
      const acceptRect = document
        .querySelector('[data-testid="friend-request-accept-btn"]')
        ?.getBoundingClientRect();
      const rejectRect = document
        .querySelector('[data-testid="friend-request-reject-btn"]')
        ?.getBoundingClientRect();
      const btnOverlap = Boolean(
        acceptRect && rejectRect && acceptRect.right > rejectRect.left + 1
      );
      return { overflow, tabOverlap, btnOverlap, tabCount: tabs.length };
    });

    recordCheck(
      "MOBILE_UI",
      "Mobile 390x844: anti-ghost, real-time cross-device incoming badge on PC+Android, 0 overflow & 0 overlap",
      mobileNoTagErr &&
        aPcSawC &&
        aMobSawC &&
        !mobileLayoutCheck.overflow &&
        !mobileLayoutCheck.tabOverlap &&
        !mobileLayoutCheck.btnOverlap,
      JSON.stringify({ mobileNoTagErr, aPcSawC, aMobSawC, ...mobileLayoutCheck })
    );

    // Accept C on A_MOBILE -> A (PC) reactively adds MobileGamma to Friends WITHOUT reload!
    await pageAM.locator('[data-testid="friend-request-accept-btn"]').first().click();
    const aPcSyncedAccept = await pageA
      .locator('aside:has-text("MobileGamma")')
      .waitFor({ state: "visible", timeout: 12000 })
      .then(() => true)
      .catch(() => false);
    const cGotA = await pageC
      .locator('button:has-text("RustemPc")')
      .first()
      .waitFor({ state: "visible", timeout: 12000 })
      .then(() => true)
      .catch(() => false);
    recordCheck(
      "SYNC",
      "Accepting request on Android immediately updates PC & sender in real time without restart",
      aPcSyncedAccept && cGotA,
      `aPcSynced=${aPcSyncedAccept}, cGotA=${cGotA}`
    );

    // ------------------------------------------------------------------------
    // 6. Counter-Request (Встречная заявка) Auto-Confirmation
    // ------------------------------------------------------------------------
    console.log("\n=== 6. Counter-Request Auto-Confirmation (A->B + B->A) ===");
    const clientD = await createClient(browser, "D", staticServer.url, relayUrls);
    clients.push(clientD);
    const pageD = clientD.page;
    const profileD = await registerUser(pageD, "DeltaCounter");

    // D sends request to B
    const searchD = await ensureSearchOpen(pageD);
    await searchD.fill(profileB.userId.toLowerCase());
    await pageD
      .locator(`[data-testid="friend-preview-userid"]:has-text("${profileB.userId}")`)
      .waitFor({ state: "visible", timeout: 8000 });
    await pageD.locator('[data-testid="friend-preview-add-btn"]').click();
    // Wait for B to receive D's incoming request
    await pageB
      .locator('[data-testid="friends-tab-badge-incoming"]:has-text("1")')
      .waitFor({ state: "visible", timeout: 12000 });

    // Instead of clicking Accept in Incoming, B searches for D and clicks "Добавить в друзья" (counter-request!)
    const searchB = await ensureSearchOpen(pageB);
    await searchB.fill(profileD.userId.toUpperCase());
    await pageB
      .locator(`[data-testid="friend-preview-userid"]:has-text("${profileD.userId}")`)
      .waitFor({ state: "visible", timeout: 8000 });
    await pageB.locator('[data-testid="friend-preview-add-btn"]').click();

    await pageD.locator('[data-testid="friends-tab-friends"]').click();
    const bAutoFriendedD = await pageB
      .locator('aside:has-text("DeltaCounter")')
      .waitFor({ state: "visible", timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    const dAutoFriendedB = await pageD
      .locator('aside:has-text("ElenaUser")')
      .waitFor({ state: "visible", timeout: 12000 })
      .then(() => true)
      .catch(() => false);
    const noDupIncomingB =
      (await pageB.locator('[data-testid="friends-tab-badge-incoming"]').count()) === 0;
    const noDupOutgoingD =
      (await pageD.locator('[data-testid="friends-tab-badge-outgoing"]').count()) === 0;
    recordCheck(
      "COUNTER",
      "Counter-request automatically confirms mutual friendship on both sides with zero duplicate requests",
      bAutoFriendedD && dAutoFriendedB && noDupIncomingB && noDupOutgoingD,
      `bHasD=${bAutoFriendedD}, dHasB=${dAutoFriendedB}, noDupInB=${noDupIncomingB}, noDupOutD=${noDupOutgoingD}`
    );

    // ------------------------------------------------------------------------
    // 7. Mutual Unfriend (Cross-User & Cross-Device) + Offline Resilience + Reload
    // ------------------------------------------------------------------------
    console.log("\n=== 7. Mutual Unfriend, Offline Sync & Reload Persistence ===");
    // Close search box on A so friend row is easy to target, then unfriend ElenaUser
    const rowBOnA = pageA.locator('aside div.group:has-text("ElenaUser")').first();
    await rowBOnA.hover();
    await rowBOnA.locator('button[title="Удалить из списка"]').click();

    // Verify ElenaUser removed on A (PC), A_MOBILE (Android), AND RustemPc removed on B!
    await pageAM.locator('[data-testid="friends-tab-friends"]').click();
    const removedOnA = await pageA
      .waitForFunction(
        () =>
          !JSON.parse(localStorage.getItem("sparta:friends:v2") || "[]").some(
            (f) => f.nickname === "ElenaUser"
          ),
        undefined,
        { timeout: 8000 }
      )
      .then(() => true)
      .catch(() => false);
    const removedOnAMobile = await pageAM
      .waitForFunction(
        () =>
          !JSON.parse(localStorage.getItem("sparta:friends:v2") || "[]").some(
            (f) => f.nickname === "ElenaUser"
          ),
        undefined,
        { timeout: 12000 }
      )
      .then(() => true)
      .catch(() => false);
    const removedOnB = await pageB
      .waitForFunction(
        () =>
          !JSON.parse(localStorage.getItem("sparta:friends:v2") || "[]").some(
            (f) => f.nickname === "RustemPc"
          ),
        undefined,
        { timeout: 12000 }
      )
      .then(() => true)
      .catch(() => false);
    recordCheck(
      "UNFRIEND",
      "Unfriend breaks friendship mutually across A (PC), A (Android 390x844), and B",
      removedOnA && removedOnAMobile && removedOnB,
      `A=${removedOnA}, AM=${removedOnAMobile}, B=${removedOnB}`
    );

    // Re-send request A -> B after unfriend!
    const searchA2 = await ensureSearchOpen(pageA);
    await searchA2.fill(profileB.userId);
    await pageA
      .locator('[data-testid="friend-preview-add-btn"]:has-text("Добавить в друзья")')
      .waitFor({ state: "visible", timeout: 10000 });
    await pageA.locator('[data-testid="friend-preview-add-btn"]').click();

    await pageB
      .locator('[data-testid="friends-tab-badge-incoming"]:has-text("1")')
      .waitFor({ state: "visible", timeout: 12000 });
    await pageB.locator('[data-testid="friends-tab-incoming"]').click();
    await pageB
      .locator('[data-testid="friend-request-card-incoming"]:has-text("RustemPc")')
      .waitFor({ state: "visible", timeout: 6000 });

    // Offline Resilience: put Client B offline, Accept request while offline -> bring B back online -> A sees B in Friends!
    await clientB.context.setOffline(true);
    for (const r of relays) r.dropConnectionsForPubkey(profileB.nostrPubkey);
    await sleep(600);
    await pageB.locator('[data-testid="friend-request-accept-btn"]').first().click();
    const bQueuedOfflineLocal = await pageB.evaluate(() => {
      const friends = JSON.parse(localStorage.getItem("sparta:friends:v2") || "[]");
      const queued = JSON.parse(
        localStorage.getItem("sparta:pendingFriendActions:v1") || "[]"
      );
      return friends.some((f) => f.nickname === "RustemPc") && queued.length >= 1;
    });
    // Restore network on B
    await clientB.context.setOffline(false);
    await pageB.evaluate(() => window.dispatchEvent(new Event("online")));
    await pageB.waitForSelector('aside button:has-text("3/3")', { timeout: 15000 });

    const aSyncedAfterBReconnect = await pageA
      .waitForFunction(
        () =>
          JSON.parse(localStorage.getItem("sparta:friends:v2") || "[]").some(
            (f) => f.nickname === "ElenaUser"
          ),
        undefined,
        { timeout: 15000 }
      )
      .then(() => true)
      .catch(() => false);
    recordCheck(
      "OFFLINE",
      "Offline accept does not freeze UI, queues action, and syncs automatically to peer upon reconnect",
      bQueuedOfflineLocal && aSyncedAfterBReconnect,
      `queuedOffline=${bQueuedOfflineLocal}, syncedToA=${aSyncedAfterBReconnect}`
    );

    // Reload persistence on BOTH PC (A) and Mobile (A_MOBILE)
    await pageA.reload({ waitUntil: "domcontentloaded" });
    await pageA.waitForSelector('aside button:has-text("3/3")', { timeout: 15000 });
    await pageAM.reload({ waitUntil: "domcontentloaded" });
    await pageAM.waitForSelector('nav[aria-label="Мобильная навигация"]', { timeout: 15000 });
    await sleep(1000);

    const aPersistedCount = await pageA.evaluate(
      () => JSON.parse(localStorage.getItem("sparta:friends:v2") || "[]").length
    );
    const amPersistedCount = await pageAM.evaluate(
      () => JSON.parse(localStorage.getItem("sparta:friends:v2") || "[]").length
    );
    recordCheck(
      "PERSIST",
      "Friends & request state persist cleanly after full reload on PC and Mobile 390x844",
      aPersistedCount === 2 && amPersistedCount === 2,
      `pcFriends=${aPersistedCount}, mobileFriends=${amPersistedCount}`
    );

    // ------------------------------------------------------------------------
    // 8. Updater Check (Zero HTTP 403 on Desktop & Mobile, Manifest + Redirect)
    // ------------------------------------------------------------------------
    console.log("\n=== 8. Updater Check Without HTTP 403 (Desktop + Mobile) ===");
    let api403HitsDesktop = 0;
    await pageA.unroute("https://github.com/Amigos8888/Andromeda/**");
    await pageA.unroute("https://api.github.com/**");
    await pageA.route("https://api.github.com/**", async (route) => {
      api403HitsDesktop += 1;
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: JSON.stringify({ message: "API rate limit exceeded" }),
      });
    });
    await pageA.route("https://github.com/Amigos8888/Andromeda/**", async (route) => {
      const url = route.request().url();
      if (url.includes("latest.json")) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: { "access-control-allow-origin": "*" },
          body: JSON.stringify({
            version: "9.9.9",
            notes: "✨ Что нового\n• Тестовое обновление без лимитов GitHub API",
            platforms: {
              "windows-x86_64": {
                url: "https://github.com/Amigos8888/Andromeda/releases/download/v9.9.9/Andromeda-v9.9.9-setup.exe",
                signature: "sig-999",
              },
              "android-aarch64": {
                version: "9.9.9",
                url: "https://github.com/Amigos8888/Andromeda/releases/download/v9.9.9/Andromeda-v9.9.9.apk",
                signature: "android-apk-v9.9.9",
                size: 20480000,
              },
            },
          }),
        });
        return;
      }
      await route.fulfill({ status: 404, body: "not found" });
    });

    await pageA.locator('aside button[title^="Настройки"]').click();
    await pageA
      .locator('nav[aria-label="Разделы настроек"] button:has-text("О приложении")')
      .click();
    await pageA.locator('button:has-text("Проверить обновления")').click();

    const desktopModalShown = await pageA
      .locator('h2:has-text("Что нового в Andromeda")')
      .waitFor({ state: "visible", timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    const desktopHas999 = await pageA
      .locator('h2:has-text("v9.9.9")')
      .isVisible()
      .catch(() => false);
    const desktopHas403Text = await pageA
      .locator("text=403")
      .isVisible()
      .catch(() => false);
    await pageA.evaluate(() => {
      window.__E2E_DESKTOP_URL__ = null;
      window.open = (url) => {
        window.__E2E_DESKTOP_URL__ = String(url || "");
        return null;
      };
    });
    await pageA.locator('button:has-text("Скачать обновление")').click();
    const desktopDownloadUrl = await pageA.evaluate(() => window.__E2E_DESKTOP_URL__);
    const desktopDirectExeOk =
      desktopDownloadUrl ===
      "https://github.com/Amigos8888/Andromeda/releases/download/v9.9.9/Andromeda-v9.9.9-setup.exe";

    recordCheck(
      "UPDATER",
      "Desktop 'Проверить обновления' resolves v9.9.9 via static latest.json with direct setup.exe URL, 0 api.github.com hits, and 0 HTTP 403",
      desktopModalShown &&
        desktopHas999 &&
        !desktopHas403Text &&
        api403HitsDesktop === 0 &&
        desktopDirectExeOk,
      `modal=${desktopModalShown}, v999=${desktopHas999}, has403=${desktopHas403Text}, apiHits=${api403HitsDesktop}, url=${desktopDownloadUrl}`
    );

    // Mobile 390x844: test DIRECT REDIRECT fallback `/releases/latest` -> `/releases/tag/v9.9.8`
    // while `latest.json` fails AND `api.github.com` returns HTTP 403!
    let mobileRedirectUsed = false;
    let mobileApiHits = 0;
    await pageAM.unroute("https://github.com/Amigos8888/Andromeda/**");
    await pageAM.unroute("https://api.github.com/**");
    await pageAM.route("https://api.github.com/**", async (route) => {
      mobileApiHits += 1;
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: JSON.stringify({ message: "API rate limit exceeded" }),
      });
    });
    await pageAM.route("https://github.com/Amigos8888/Andromeda/**", async (route) => {
      if (route.request().method() === "OPTIONS") {
        await route.fulfill({
          status: 204,
          headers: {
            "access-control-allow-origin": "*",
            "access-control-allow-headers": "*",
            "access-control-allow-methods": "GET, HEAD, OPTIONS",
          },
          body: "",
        });
        return;
      }
      const url = route.request().url();
      if (url.includes("latest.json")) {
        // Пустой/устаревший ответ манифеста — проверяем переход на прямой редирект /releases/latest
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: { "access-control-allow-origin": "*" },
          body: "{}",
        });
        return;
      }
      if (url.includes("/releases/latest")) {
        mobileRedirectUsed = true;
        // Эмулируем ответ конечного редиректа с заголовком Location -> /releases/tag/v9.9.8
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          headers: {
            "access-control-allow-origin": "*",
            "access-control-expose-headers": "location",
            location: "https://github.com/Amigos8888/Andromeda/releases/tag/v9.9.8",
          },
          body: "<html><body>Release v9.9.8</body></html>",
        });
        return;
      }
      await route.fulfill({ status: 404, body: "" });
    });

    await pageAM
      .locator('nav[aria-label="Мобильная навигация"] button:has-text("Профиль / Настройки")')
      .click();
    await pageAM
      .locator('button:has-text("О приложении")')
      .first()
      .click();
    await pageAM.locator('button:has-text("Проверить обновления")').click();

    const mobileModalShown = await pageAM
      .locator('h2:has-text("v9.9.8")')
      .waitFor({ state: "visible", timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    const mobileHas403Text = await pageAM
      .locator("text=403")
      .isVisible()
      .catch(() => false);
    await pageAM.evaluate(() => {
      window.__E2E_APK_INSTALL__ = null;
      window.__ANDROMEDA_ANDROID__ = {
        downloadAndInstallApk(url, version) {
          window.__E2E_APK_INSTALL__ = { url: String(url || ""), version: String(version || "") };
          return true;
        },
      };
    });
    await pageAM.locator('button:has-text("Установить сейчас")').click();
    const mobileApkInstall = await pageAM.evaluate(() => window.__E2E_APK_INSTALL__);
    const mobileDirectApkOk =
      mobileApkInstall?.url ===
        "https://github.com/Amigos8888/Andromeda/releases/download/v9.9.8/Andromeda-v9.9.8.apk" &&
      mobileApkInstall?.version === "9.9.8";
    recordCheck(
      "UPDATER",
      "Mobile 390x844 'Проверить обновления' resolves v9.9.8 via /releases/latest redirect with direct .apk URL even when latest.json fails and api.github.com returns 403",
      mobileModalShown &&
        mobileRedirectUsed &&
        !mobileHas403Text &&
        mobileApiHits === 0 &&
        mobileDirectApkOk,
      `modal=${mobileModalShown}, redirectUsed=${mobileRedirectUsed}, has403=${mobileHas403Text}, apiHits=${mobileApiHits}, apkUrl=${mobileApkInstall?.url}`
    );

    // ------------------------------------------------------------------------
    // 9. Audit console, pageerror, unhandledrejection, BlackBox anomalies
    // ------------------------------------------------------------------------
    let totalConsoleErrors = 0;
    let totalPageErrors = 0;
    let totalUnhandled = 0;
    let totalAnomalies = 0;
    const anomalyDetails = [];

    for (const c of clients) {
      const unhandled = await c.page
        .evaluate(() => window.__E2E_UNHANDLED__ || [])
        .catch(() => []);
      report.unhandledRejections[c.label] = unhandled;
      const bb = await c.page
        .evaluate(() => window.__E2E_BLACKBOX_STREAM__ || [])
        .catch(() => []);
      const anomalies = bb.filter((e) => e.ANOMALY === true);
      totalConsoleErrors += report.consoleErrors[c.label].length;
      totalPageErrors += report.pageErrors[c.label].length;
      totalUnhandled += unhandled.length;
      totalAnomalies += anomalies.length;
      if (anomalies.length > 0) {
        anomalyDetails.push(
          `${c.label}:${anomalies.map((a) => `${a.type}(${JSON.stringify(a.data || {})})`).join(",")}`
        );
      }
    }

    recordCheck(
      "AUDIT",
      "Zero console errors, page errors, unhandled rejections, and BlackBox anomalies across all clients",
      totalConsoleErrors === 0 &&
        totalPageErrors === 0 &&
        totalUnhandled === 0 &&
        totalAnomalies === 0,
      `console=${totalConsoleErrors}, pageErr=${totalPageErrors}, unhandled=${totalUnhandled}, anomalies=${totalAnomalies} ${anomalyDetails.join(";")}`
    );
  } finally {
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(
      path.join(RESULTS_DIR, "friends-updater-report.json"),
      JSON.stringify(report, null, 2),
      "utf8"
    );
    await browser.close().catch(() => {});
    for (const r of relays) await r.close().catch(() => {});
    await staticServer.close().catch(() => {});
  }

  const passed = report.checks.filter((c) => c.passed).length;
  const total = report.checks.length;
  console.log(`\n========================================`);
  console.log(`FRIENDS & UPDATER E2E SUMMARY: ${passed}/${total} PASSED`);
  console.log(`========================================`);
  if (passed < total) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("FATAL FRIENDS E2E ERROR:", err);
  process.exit(1);
});
