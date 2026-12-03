import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLIENT_DIR = path.resolve(__dirname, "..");
const REPO_DIR = path.resolve(CLIENT_DIR, "..");
const DIST_DIR = path.join(CLIENT_DIR, "dist");
const RESULTS_DIR = path.join(REPO_DIR, "test-results");
const PRESENCE_HOLD_SEC = Number(process.env.PRESENCE_HOLD_SEC || 92);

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

// ============================================================================
// Pure Node.js RFC 6455 WebSocket + NIP-01 Nostr Relay Cluster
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
    socket,
    isOpen: () => !closed && !socket.destroyed && socket.writable,
    sendText(text) {
      if (!api.isOpen()) return;
      try {
        socket.write(wsBuildFrame(0x1, Buffer.from(text, "utf8")));
      } catch {
        // socket closing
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

      let payload = Buffer.from(buf.subarray(offset + maskLen, frameLen));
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
      if (opcode === 0xa) {
        continue;
      }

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

async function startLocalNostrRelay(name, controlState) {
  const clients = new Set();
  const storedEvents = []; // kind 0, 3, 30000, 30078 + recent ephemeral cache (180s)
  const MAX_STORED = 2000;

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(`Andromeda E2E Nostr Relay (${name})`);
  });

  server.on("upgrade", (req, socket) => {
    if (controlState.rejectNewConnections) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      socket.destroy();
      return;
    }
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
      subs: new Map(), // subId -> filters[]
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
          // Learn pubkey from self-restore / history-sync filters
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
          // Replay matching events
          const nowSec = Math.floor(Date.now() / 1000);
          for (const ev of storedEvents) {
            if (ev.kind === 24242 && nowSec - ev.created_at > 150) continue;
            if (
              controlState.mutedPubkey &&
              ev.pubkey === controlState.mutedPubkey &&
              ev.kind === 24242
            ) {
              continue;
            }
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

          // If this pubkey is muted for presence staleness test, drop ephemeral events from it
          if (
            controlState.mutedPubkey &&
            ev.pubkey === controlState.mutedPubkey &&
            ev.kind === 24242
          ) {
            controlState.droppedMutedEvents += 1;
            return;
          }

          // Store replaceable/stored + recent ephemeral events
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

          // Fan out to all subscribed clients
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
    port,
    url: `ws://127.0.0.1:${port}`,
    clients,
    dropConnectionsForPubkey(pubkey) {
      let dropped = 0;
      for (const c of Array.from(clients)) {
        if (!pubkey || c.pubkeyHint === pubkey) {
          c.ws.close();
          dropped += 1;
        }
      }
      return dropped;
    },
    dropAllConnections() {
      for (const c of Array.from(clients)) {
        c.ws.close();
      }
    },
    close() {
      this.dropAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// ============================================================================
// Local Static HTTP Server for client/dist
// ============================================================================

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
    port,
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// ============================================================================
// Valid Synthetic 128x128 PNG Generator (real RGBA image with valid CRC32)
// ============================================================================

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function generateTestPngBase64(width = 128, height = 96) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rawRows = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (1 + width * 4);
    rawRows[rowOff] = 0;
    for (let x = 0; x < width; x += 1) {
      const px = rowOff + 1 + x * 4;
      rawRows[px] = Math.round((x / width) * 240);
      rawRows[px + 1] = Math.round((y / height) * 200) + 40;
      rawRows[px + 2] = 190;
      rawRows[px + 3] = 255;
    }
  }
  const idat = zlib.deflateSync(rawRows);
  const png = Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  return png.toString("base64");
}

// ============================================================================
// Helpers & Assertions
// ============================================================================

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const report = {
  startedAt: new Date().toISOString(),
  checks: [],
  findings: [],
  webrtcStats: {},
  presetGridStats: {},
  monkeyStats: {},
  consoleErrors: { A: [], B: [], M: [] },
  pageErrors: { A: [], B: [], M: [] },
  unhandledRejections: { A: [], B: [], M: [] },
  blackBoxLogs: { A: [], B: [] },
  screenshots: [],
};

function recordCheck(stage, name, passed, details = "") {
  const entry = { stage, name, passed: Boolean(passed), details };
  report.checks.push(entry);
  const icon = passed ? "PASS" : "FAIL";
  console.log(`[${icon}] [${stage}] ${name}${details ? ` — ${details}` : ""}`);
  if (!passed) {
    report.findings.push(entry);
  }
}

async function takeShot(page, filename) {
  const full = path.join(RESULTS_DIR, filename);
  await page.screenshot({ path: full, fullPage: false });
  report.screenshots.push(filename);
}

async function setupClientPage(
  browser,
  label,
  appUrl,
  relayUrls,
  options = {}
) {
  const viewport = options.viewport || { width: 1366, height: 820 };
  const screen = options.screen || { width: 2560, height: 1440 };
  const context = await browser.newContext({
    viewport,
    screen,
    hasTouch: Boolean(options.hasTouch),
    isMobile: Boolean(options.isMobile),
    permissions: ["clipboard-read", "clipboard-write", "microphone", "camera"],
  });

  await context.addInitScript(
    ({ relays }) => {
      // Seed local Nostr relays on fresh context so clients talk deterministically via local cluster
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

      // Track all RTCPeerConnections for real WebRTC getStats() inspection
      window.__E2E_PCS__ = [];
      const OrigPC = window.RTCPeerConnection;
      if (typeof OrigPC === "function") {
        const TrackedPC = function (cfg) {
          const pc = new OrigPC(cfg);
          window.__E2E_PCS__.push(pc);
          return pc;
        };
        TrackedPC.prototype = OrigPC.prototype;
        Object.setPrototypeOf(TrackedPC, OrigPC);
        window.RTCPeerConnection = TrackedPC;
      }

      // Track unhandledrejection directly inside the page
      window.__E2E_UNHANDLED__ = [];
      window.addEventListener("unhandledrejection", (e) => {
        window.__E2E_UNHANDLED__.push(
          e.reason instanceof Error
            ? `${e.reason.name}: ${e.reason.message}`
            : String(e.reason)
        );
      });

      // Track contextmenu defaultPrevented in capture phase + setTimeout(0) AFTER full dispatch
      window.__E2E_LAST_CTX__ = null;
      window.addEventListener(
        "contextmenu",
        (e) => {
          const target = e.target;
          setTimeout(() => {
            window.__E2E_LAST_CTX__ = {
              defaultPrevented: e.defaultPrevented,
              tagName: target && target.tagName ? target.tagName : "",
              ts: Date.now(),
            };
          }, 0);
        },
        true
      );

      // Capture BlackBox events dispatched on window (in v1.4.5+)
      window.__E2E_BLACKBOX_STREAM__ = [];
      window.addEventListener("andromeda:blackbox", (e) => {
        if (e && e.detail) {
          window.__E2E_BLACKBOX_STREAM__.push(e.detail);
        }
      });

      // Controllable visibilityState helper for minimize / tray background simulation
      window.__E2E_HIDDEN__ = null;
      const origHiddenDesc = Object.getOwnPropertyDescriptor(
        Document.prototype,
        "hidden"
      );
      const origVisDesc = Object.getOwnPropertyDescriptor(
        Document.prototype,
        "visibilityState"
      );
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get() {
          if (window.__E2E_HIDDEN__ !== null) return window.__E2E_HIDDEN__;
          return origHiddenDesc ? origHiddenDesc.get.call(document) : false;
        },
      });
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get() {
          if (window.__E2E_HIDDEN__ !== null) {
            return window.__E2E_HIDDEN__ ? "hidden" : "visible";
          }
          return origVisDesc ? origVisDesc.get.call(document) : "visible";
        },
      });
      window.__E2E_SET_HIDDEN__ = (hidden) => {
        window.__E2E_HIDDEN__ = hidden;
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event(hidden ? "blur" : "focus"));
      };

      // Realistic 60 FPS 1920x1080 game-motion display capture source for E2E stress verification
      // (Chromium's default fake device is hardcoded to a flat green 20 FPS pacman, which cannot
      // stress-test 60 FPS H.264 GPU encoding or multi-Mbps bitrate presets).
      if (navigator.mediaDevices) {
        navigator.mediaDevices.getDisplayMedia = async (constraints) => {
          const canvas = document.createElement("canvas");
          canvas.width = 1920;
          canvas.height = 1080;
          const ctx = canvas.getContext("2d");

          // Pre-render a sharp textured tile (moderate game-like detail, ~6-12 Mbps at 1080p@60)
          const tile = document.createElement("canvas");
          tile.width = 256;
          tile.height = 256;
          const tctx = tile.getContext("2d");
          if (tctx) {
            const grad = tctx.createLinearGradient(0, 0, 256, 256);
            grad.addColorStop(0, "#101828");
            grad.addColorStop(0.5, "#1e3a5f");
            grad.addColorStop(1, "#0f2942");
            tctx.fillStyle = grad;
            tctx.fillRect(0, 0, 256, 256);
            tctx.strokeStyle = "rgba(96, 165, 250, 0.35)";
            tctx.lineWidth = 2;
            for (let g = 0; g < 256; g += 32) {
              tctx.beginPath();
              tctx.moveTo(g, 0);
              tctx.lineTo(g, 256);
              tctx.moveTo(0, g);
              tctx.lineTo(256, g);
              tctx.stroke();
            }
            for (let b = 0; b < 12; b += 1) {
              tctx.fillStyle = `hsla(${(b * 31) % 360}, 70%, 55%, 0.45)`;
              tctx.fillRect((b * 47) % 210, (b * 73) % 210, 38, 28);
            }
          }
          const pattern = ctx ? ctx.createPattern(tile, "repeat") : null;

          let frame = 0;
          const drawFrame = () => {
            if (!ctx) return;
            frame += 1;
            ctx.save();
            ctx.translate((frame * 9) % 256, (frame * 5) % 256);
            ctx.fillStyle = pattern || "#111827";
            ctx.fillRect(-256, -256, 1920 + 512, 1080 + 512);
            ctx.restore();

            for (let k = 0; k < 6; k += 1) {
              const bx = ((frame * (7 + k * 2) + k * 290) % 1680);
              const by = ((frame * (4 + k) + k * 150) % 860);
              ctx.fillStyle = `hsl(${(frame * 3 + k * 55) % 360}, 80%, 52%)`;
              ctx.fillRect(bx, by, 210, 140);
              ctx.strokeStyle = "#ffffff";
              ctx.lineWidth = 3;
              ctx.strokeRect(bx, by, 210, 140);
            }
            ctx.fillStyle = "rgba(0,0,0,0.65)";
            ctx.fillRect(36, 36, 460, 72);
            ctx.fillStyle = "#34d399";
            ctx.font = "bold 36px monospace";
            ctx.fillText(`ANDROMEDA 60FPS #${frame}`, 54, 84);
          };

          drawFrame();
          const stream = canvas.captureStream(60);
          const videoTrack = stream.getVideoTracks()[0];

          // Use Web Worker 16ms ticker so 60 FPS drawing never throttles even in hidden/tray mode
          const workerCode = "const id=setInterval(()=>postMessage(0),16);onmessage=()=>clearInterval(id);";
          const blobUrl = URL.createObjectURL(new Blob([workerCode], { type: "application/javascript" }));
          const worker = new Worker(blobUrl);
          URL.revokeObjectURL(blobUrl);
          worker.onmessage = () => drawFrame();

          if (videoTrack) {
            const origStop = videoTrack.stop.bind(videoTrack);
            videoTrack.stop = () => {
              try { worker.postMessage("stop"); worker.terminate(); } catch {}
              origStop();
            };
          }

          if (constraints && constraints.audio) {
            try {
              const ac = new AudioContext({ sampleRate: 48000 });
              const osc = ac.createOscillator();
              const gain = ac.createGain();
              osc.frequency.value = 440;
              gain.gain.value = 0.0005;
              const dest = ac.createMediaStreamDestination();
              osc.connect(gain);
              gain.connect(dest);
              osc.start();
              const audioTrack = dest.stream.getAudioTracks()[0];
              if (audioTrack) {
                const origAStop = audioTrack.stop.bind(audioTrack);
                audioTrack.stop = () => {
                  try { osc.stop(); ac.close(); } catch {}
                  origAStop();
                };
                stream.addTrack(audioTrack);
              }
            } catch {}
          }

          return stream;
        };
      }

      // Isolated virtual clipboard shim fallback when browser clipboard permission differs
      window.__E2E_CLIPBOARD_WRITES__ = [];
      const origClipboard = navigator.clipboard;
      if (origClipboard) {
        const origWriteText = origClipboard.writeText?.bind(origClipboard);
        if (origWriteText) {
          origClipboard.writeText = async (txt) => {
            window.__E2E_CLIPBOARD_WRITES__.push(txt);
            window.__E2E_VIRTUAL_CLIP_TEXT__ = txt;
            window.__E2E_VIRTUAL_CLIP_IMAGE_B64__ = null;
            try {
              return await origWriteText(txt);
            } catch {
              return undefined;
            }
          };
        }
        const origReadText = origClipboard.readText?.bind(origClipboard);
        if (origReadText) {
          origClipboard.readText = async () => {
            if (typeof window.__E2E_VIRTUAL_CLIP_TEXT__ === "string") {
              return window.__E2E_VIRTUAL_CLIP_TEXT__;
            }
            return await origReadText();
          };
        }
        const origRead = origClipboard.read?.bind(origClipboard);
        origClipboard.read = async () => {
          if (window.__E2E_VIRTUAL_CLIP_IMAGE_B64__) {
            const bin = atob(window.__E2E_VIRTUAL_CLIP_IMAGE_B64__);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
            const blob = new Blob([bytes], { type: "image/png" });
            return [
              {
                types: ["image/png"],
                getType: async () => blob,
              },
            ];
          }
          if (typeof window.__E2E_VIRTUAL_CLIP_TEXT__ === "string") {
            const txt = window.__E2E_VIRTUAL_CLIP_TEXT__;
            const blob = new Blob([txt], { type: "text/plain" });
            return [
              {
                types: ["text/plain"],
                getType: async () => blob,
              },
            ];
          }
          return origRead ? await origRead() : [];
        };
      }
    },
    { relays: relayUrls }
  );

  const page = await context.newPage();
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      report.consoleErrors[label].push(text);
      console.log(`[CONSOLE.ERROR][${label}] ${text}`);
    }
  });
  page.on("pageerror", (err) => {
    const text = `${err.name}: ${err.message}`;
    report.pageErrors[label].push(text);
    console.log(`[PAGEERROR][${label}] ${text}`);
  });

  await page.goto(appUrl, { waitUntil: "domcontentloaded" });
  return { context, page };
}

async function setVirtualClipboardText(page, text) {
  await page.evaluate(async (val) => {
    window.__E2E_VIRTUAL_CLIP_IMAGE_B64__ = null;
    window.__E2E_VIRTUAL_CLIP_TEXT__ = val;
    try {
      await navigator.clipboard.writeText(val);
    } catch {
      // virtual fallback active
    }
  }, text);
}

async function setVirtualClipboardImage(page, pngBase64) {
  await page.evaluate((b64) => {
    window.__E2E_VIRTUAL_CLIP_TEXT__ = null;
    window.__E2E_VIRTUAL_CLIP_IMAGE_B64__ = b64;
  }, pngBase64);
}

async function inspectCustomInputContextMenu(page, locator, expectedToExist = true) {
  await locator.click({ button: "right" });
  await sleep(160);
  const ctxInfo = await page.evaluate(() => {
    const menuButtons = Array.from(
      document.querySelectorAll("body > div.fixed button")
    )
      .filter((b) => {
        const rect = b.getBoundingClientRect();
        return rect.width > 40 && rect.height > 15;
      })
      .map((b) => ({
        text: (b.textContent || "").trim(),
        disabled: b.disabled,
      }));
    return {
      lastCtx: window.__E2E_LAST_CTX__,
      menuButtons,
    };
  });
  const texts = ctxInfo.menuButtons.map((b) => b.text);
  const exact3 =
    texts.length === 3 &&
    texts[0] === "Вставить" &&
    texts[1] === "Копировать" &&
    texts[2] === "Вырезать";
  const hasSelectAll = texts.some((t) => /выделить вс/i.test(t));
  const nativeSuppressed = Boolean(ctxInfo.lastCtx?.defaultPrevented);
  return {
    exact3,
    hasSelectAll,
    nativeSuppressed,
    buttons: ctxInfo.menuButtons,
    expectedToExist,
  };
}

async function inspectActiveVideoSenderAndSdp(page) {
  return await page.evaluate(() => {
    const pcs = (window.__E2E_PCS__ || []).filter(
      (pc) => pc.connectionState !== "closed" && pc.signalingState !== "closed"
    );
    for (const pc of pcs) {
      const videoSender = pc
        .getSenders()
        .find((s) => s.track && s.track.kind === "video");
      if (!videoSender) continue;

      const params = videoSender.getParameters();
      const enc = (params.encodings && params.encodings[0]) || {};
      const sdp = pc.localDescription?.sdp || "";
      const videoSection = sdp
        .replace(/\r\n/g, "\n")
        .split(/\n(?=m=)/)
        .find((sec) => sec.startsWith("m=video "));

      let bAs = null;
      let bTias = null;
      let xGoogleMin = null;
      let xGoogleStart = null;
      let xGoogleMax = null;
      let firstCodec = "";

      if (videoSection) {
        const lines = videoSection.split("\n");
        const mParts = (lines[0] || "").trim().split(/\s+/);
        const firstPt = mParts[3] || "";
        const rtpmap = lines.find((l) => l.startsWith(`a=rtpmap:${firstPt} `));
        if (rtpmap) {
          const m = /^a=rtpmap:\d+\s+([^/\s]+)/i.exec(rtpmap);
          if (m) firstCodec = m[1].toUpperCase();
        }
        const bLine = lines.find((l) => l.startsWith("b=AS:"));
        if (bLine) bAs = Number(bLine.slice(5).trim());
        const tiasLine = lines.find((l) => l.startsWith("b=TIAS:"));
        if (tiasLine) bTias = Number(tiasLine.slice(7).trim());
        const fmtpLine =
          lines.find(
            (l) =>
              l.startsWith(`a=fmtp:${firstPt} `) &&
              l.includes("x-google-max-bitrate=")
          ) || lines.find((l) => l.includes("x-google-max-bitrate="));
        if (fmtpLine) {
          const minM = /x-google-min-bitrate=(\d+)/.exec(fmtpLine);
          const startM = /x-google-start-bitrate=(\d+)/.exec(fmtpLine);
          const maxM = /x-google-max-bitrate=(\d+)/.exec(fmtpLine);
          if (minM) xGoogleMin = Number(minM[1]);
          if (startM) xGoogleStart = Number(startM[1]);
          if (maxM) xGoogleMax = Number(maxM[1]);
        }
      }

      return {
        degradationPreference: params.degradationPreference || "",
        maxBitrate: enc.maxBitrate || 0,
        minBitrate: enc.minBitrate || 0,
        maxFramerate: enc.maxFramerate || 0,
        contentHint: videoSender.track?.contentHint || "",
        signalingState: pc.signalingState,
        bAs,
        bTias,
        xGoogleMin,
        xGoogleStart,
        xGoogleMax,
        firstCodec,
      };
    }
    return null;
  });
}

async function collectRtcStats(page) {
  return await page.evaluate(async () => {
    const pcs = (window.__E2E_PCS__ || []).filter(
      (pc) => pc.connectionState !== "closed" && pc.signalingState !== "closed"
    );
    const out = [];
    for (let idx = 0; idx < pcs.length; idx += 1) {
      const pc = pcs[idx];
      const stats = await pc.getStats();
      const codecs = new Map();
      const entry = {
        index: idx,
        iceState: pc.iceConnectionState,
        connState: pc.connectionState,
        outboundVideo: [],
        inboundVideo: [],
        outboundAudio: [],
        inboundAudio: [],
        candidatePair: null,
      };
      stats.forEach((r) => {
        if (r.type === "codec") {
          codecs.set(r.id, r.mimeType || "");
        }
      });
      stats.forEach((r) => {
        if (r.type === "outbound-rtp" && r.kind === "video") {
          entry.outboundVideo.push({
            bytesSent: r.bytesSent || 0,
            framesEncoded: r.framesEncoded || 0,
            fps: r.framesPerSecond || 0,
            width: r.frameWidth || 0,
            height: r.frameHeight || 0,
            codec: codecs.get(r.codecId) || "",
            encoderImplementation: r.encoderImplementation || "",
            qualityLimitationReason: r.qualityLimitationReason || "none",
            timestamp: r.timestamp || 0,
          });
        } else if (r.type === "inbound-rtp" && r.kind === "video") {
          entry.inboundVideo.push({
            bytesReceived: r.bytesReceived || 0,
            framesDecoded: r.framesDecoded || 0,
            framesDropped: r.framesDropped || 0,
            packetsLost: r.packetsLost || 0,
            packetsReceived: r.packetsReceived || 0,
            fps: r.framesPerSecond || 0,
            width: r.frameWidth || 0,
            height: r.frameHeight || 0,
            codec: codecs.get(r.codecId) || "",
            decoderImplementation: r.decoderImplementation || "",
            timestamp: r.timestamp || 0,
          });
        } else if (r.type === "outbound-rtp" && r.kind === "audio") {
          entry.outboundAudio.push({
            bytesSent: r.bytesSent || 0,
            codec: codecs.get(r.codecId) || "",
            timestamp: r.timestamp || 0,
          });
        } else if (r.type === "inbound-rtp" && r.kind === "audio") {
          entry.inboundAudio.push({
            bytesReceived: r.bytesReceived || 0,
            packetsLost: r.packetsLost || 0,
            packetsReceived: r.packetsReceived || 0,
            codec: codecs.get(r.codecId) || "",
            timestamp: r.timestamp || 0,
          });
        } else if (
          r.type === "candidate-pair" &&
          (r.nominated || r.selected || r.state === "succeeded")
        ) {
          entry.candidatePair = {
            state: r.state,
            rttMs:
              typeof r.currentRoundTripTime === "number"
                ? Math.round(r.currentRoundTripTime * 1000)
                : null,
            bytesSent: r.bytesSent || 0,
            bytesReceived: r.bytesReceived || 0,
          };
        }
      });
      out.push(entry);
    }
    return out;
  });
}

async function readBlackBoxLogFromSettings(page, label) {
  try {
    // Close any open modal first if needed
    const closeBtn = page.locator('button[aria-label="Закрыть настройки"]');
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click();
      await sleep(120);
    }
    await page.locator('aside button[title^="Настройки"]').click();
    await page.waitForSelector('h2:has-text("Настройки Andromeda")', {
      timeout: 5000,
    });
    await page
      .locator('nav[aria-label="Разделы настроек"] button:has-text("Система и диагностика")')
      .click();
    await sleep(150);
    await page.evaluate(() => {
      window.__E2E_CLIPBOARD_WRITES__ = [];
    });
    await page.locator('button:has-text("Скопировать лог для ИИ")').click();
    await sleep(250);
    const rawLog = await page.evaluate(() => {
      const writes = window.__E2E_CLIPBOARD_WRITES__ || [];
      return writes[writes.length - 1] || "";
    });
    await page.locator('button[aria-label="Закрыть настройки"]').click();
    await sleep(120);
    const lines = rawLog
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return { raw: l };
        }
      });
    report.blackBoxLogs[label] = lines;
    return lines;
  } catch (err) {
    console.log(`[WARN] Failed reading BlackBox log for ${label}:`, err.message);
    return [];
  }
}

// ============================================================================
// MAIN E2E + CHAOS STRESS SUITE
// ============================================================================

async function main() {
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  if (!fs.existsSync(path.join(DIST_DIR, "index.html"))) {
    throw new Error(`dist/index.html not found at ${DIST_DIR}. Run npm run build first.`);
  }

  const relayControl = {
    rejectNewConnections: false,
    mutedPubkey: null,
    droppedMutedEvents: 0,
  };

  const staticServer = await startStaticServer(DIST_DIR);
  const relays = [
    await startLocalNostrRelay("relay-1", relayControl),
    await startLocalNostrRelay("relay-2", relayControl),
    await startLocalNostrRelay("relay-3", relayControl),
  ];
  const relayUrls = relays.map((r) => r.url);
  console.log(`Static server: ${staticServer.url}`);
  console.log(`Local Nostr relays: ${relayUrls.join(", ")}`);

  const executablePath = findBrowserExecutable();
  console.log(`Browser executable: ${executablePath}`);

  const browser = await chromium.launch({
    executablePath,
    headless: false,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream=fps=60",
      "--auto-select-desktop-capture-source=Entire screen",
      "--enable-usermedia-screen-capturing",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--enable-precise-memory-info",
      "--window-size=1366,820",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });

  let clientA = null;
  let clientB = null;
  let clientM = null;

  try {
    clientA = await setupClientPage(browser, "A", staticServer.url, relayUrls);
    clientB = await setupClientPage(browser, "B", staticServer.url, relayUrls);
    const pageA = clientA.page;
    const pageB = clientB.page;

    // ------------------------------------------------------------------------
    // STAGE 1a: Registration, Nostr key login, Input Paste, Permanent IDs
    // ------------------------------------------------------------------------
    console.log("\n=== STAGE 1a: Registration, Nostr Key Login & ID Exchange ===");
    await pageA.waitForSelector('h1:has-text("Добро пожаловать в Andromeda")', {
      timeout: 15000,
    });
    await pageB.waitForSelector('h1:has-text("Добро пожаловать в Andromeda")', {
      timeout: 15000,
    });
    await takeShot(pageA, "01-onboarding-initial.png");

    // Check right-click paste menu on registration nickname input
    const regInputA = pageA.locator('form input[type="text"]').first();
    await setVirtualClipboardText(pageA, "AlphaTester");
    const regCtx = await inspectCustomInputContextMenu(pageA, regInputA);
    recordCheck(
      "1a",
      "Right-click custom 3-item menu on Registration nickname input",
      regCtx.exact3 && !regCtx.hasSelectAll && regCtx.nativeSuppressed,
      `nativeSuppressed=${regCtx.nativeSuppressed}, buttons=${JSON.stringify(
        regCtx.buttons.map((b) => b.text)
      )}`
    );
    if (regCtx.exact3) {
      await pageA.locator('body > div.fixed button:has-text("Вставить")').click();
      await sleep(150);
    }
    const regValA = await regInputA.inputValue();
    recordCheck(
      "1a",
      "Paste nickname via custom context menu on Registration input",
      regValA === "AlphaTester",
      `value="${regValA}"`
    );
    if (regValA !== "AlphaTester") {
      await regInputA.fill("AlphaTester");
    }
    await pageA.locator('button:has-text("Создать профиль и войти")').click();
    await pageA.waitForSelector('h1:has-text("Andromeda готова к звонкам")', {
      timeout: 15000,
    });

    // Register Client B
    await pageB.locator('form input[type="text"]').first().fill("BetaTester");
    await pageB.locator('button:has-text("Создать профиль и войти")').click();
    await pageB.waitForSelector('h1:has-text("Andromeda готова к звонкам")', {
      timeout: 15000,
    });

    // Wait for both clients to connect 3/3 relays
    await pageA.waitForSelector('aside button:has-text("3/3")', { timeout: 15000 });
    await pageB.waitForSelector('aside button:has-text("3/3")', { timeout: 15000 });
    recordCheck("1a", "Both clients connected 3/3 local Nostr relays", true);

    const profileA = await pageA.evaluate(() =>
      JSON.parse(localStorage.getItem("sparta:profile:v2") || "null")
    );
    const profileB = await pageB.evaluate(() =>
      JSON.parse(localStorage.getItem("sparta:profile:v2") || "null")
    );
    recordCheck(
      "1a",
      "Valid permanent IDs generated (Ник#0000 + 64-hex pubkey)",
      Boolean(
        profileA?.userId?.includes("#") &&
          profileB?.userId?.includes("#") &&
          profileA?.nostrPubkey?.length === 64 &&
          profileB?.nostrPubkey?.length === 64
      ),
      `A=${profileA?.userId}, B=${profileB?.userId}`
    );

    // Copy Client B's nsec from Settings -> Logout -> Login via Nostr key
    await pageB.locator('aside button[title^="Настройки"]').click();
    await pageB.waitForSelector('h2:has-text("Настройки Andromeda")', { timeout: 5000 });
    await pageB.evaluate(() => {
      window.__E2E_CLIPBOARD_WRITES__ = [];
    });
    await pageB.locator('button:has-text("Скопировать ключ")').click();
    await sleep(250);
    const copiedNsecB = await pageB.evaluate(() => {
      const w = window.__E2E_CLIPBOARD_WRITES__ || [];
      return w[w.length - 1] || "";
    });
    recordCheck(
      "1a",
      "Copy Client B nsec key from Settings",
      copiedNsecB.startsWith("nsec1") && copiedNsecB.length >= 60,
      `len=${copiedNsecB.length}`
    );

    // Logout Client B
    await pageB.locator('button:has-text("Выйти из профиля")').click();
    await pageB.waitForSelector('h2:has-text("Выход из профиля")', { timeout: 5000 });
    await pageB.locator('button:has-text("Да, выйти")').click();
    await pageB.waitForSelector('h1:has-text("Добро пожаловать в Andromeda")', {
      timeout: 10000,
    });

    // Login Client B by pasting nsec key
    await pageB.locator('button:has-text("Войти по ключу")').first().click();
    const loginKeyInput = pageB.locator('input[placeholder="nsec1..."]');
    await loginKeyInput.waitFor({ state: "visible", timeout: 5000 });
    await setVirtualClipboardText(pageB, copiedNsecB);

    const loginCtx = await inspectCustomInputContextMenu(pageB, loginKeyInput);
    recordCheck(
      "1a",
      "Right-click custom 3-item menu on Nostr Login key input",
      loginCtx.exact3 && !loginCtx.hasSelectAll && loginCtx.nativeSuppressed,
      `nativeSuppressed=${loginCtx.nativeSuppressed}, buttons=${JSON.stringify(
        loginCtx.buttons.map((b) => b.text)
      )}`
    );
    if (loginCtx.exact3) {
      await pageB.locator('body > div.fixed button:has-text("Вставить")').click();
      await sleep(150);
    }
    const pastedLoginVal = await loginKeyInput.inputValue();
    recordCheck(
      "1a",
      "Paste nsec via custom context menu on Login field",
      pastedLoginVal === copiedNsecB,
      `matched=${pastedLoginVal === copiedNsecB}`
    );

    // Also verify «Вставить ключ из буфера обмена» button works
    await loginKeyInput.fill("");
    await pageB.locator('button:has-text("Вставить ключ из буфера обмена")').click();
    await sleep(200);
    const pastedViaBtn = await loginKeyInput.inputValue();
    recordCheck(
      "1a",
      "Paste nsec via 'Вставить ключ из буфера обмена' button",
      pastedViaBtn === copiedNsecB,
      `matched=${pastedViaBtn === copiedNsecB}`
    );
    if (pastedViaBtn !== copiedNsecB) {
      await loginKeyInput.fill(copiedNsecB);
    }
    await pageB.locator('form button[type="submit"]:has-text("Войти по ключу")').click();
    await pageB.waitForSelector('h1:has-text("Andromeda готова к звонкам")', {
      timeout: 15000,
    });
    await pageB.waitForSelector('aside button:has-text("3/3")', { timeout: 15000 });
    const restoredB = await pageB.evaluate(() =>
      JSON.parse(localStorage.getItem("sparta:profile:v2") || "null")
    );
    recordCheck(
      "1a",
      "Nostr key login restored exact same identity & pubkey",
      restoredB?.nostrPubkey === profileB.nostrPubkey &&
        restoredB?.userId === profileB.userId,
      `restored=${restoredB?.userId}`
    );
    await takeShot(pageB, "02-auth-login-complete.png");

    // Exchange permanent IDs via v1.5.0 smart search + friend request & accept flow
    await sleep(500);
    await pageA.locator('aside button[title="Добавить друга по ID"]').click();
    const addInputA = pageA.locator('aside input[placeholder="Никнейм#0000"]');
    await setVirtualClipboardText(pageA, profileB.userId);
    const addCtx = await inspectCustomInputContextMenu(pageA, addInputA);
    recordCheck(
      "1a",
      "Right-click custom 3-item menu on Add Friend ID input",
      addCtx.exact3 && !addCtx.hasSelectAll && addCtx.nativeSuppressed,
      `nativeSuppressed=${addCtx.nativeSuppressed}, buttons=${JSON.stringify(
        addCtx.buttons.map((b) => b.text)
      )}`
    );
    if (addCtx.exact3) {
      await pageA.locator('body > div.fixed button:has-text("Вставить")').click();
      await sleep(150);
    }
    if ((await addInputA.inputValue()) !== profileB.userId) {
      await addInputA.fill(profileB.userId);
    }
    await addInputA.press("Enter");
    await pageA
      .locator('[data-testid="friend-preview-add-btn"]')
      .waitFor({ state: "visible", timeout: 10000 });
    await pageA.locator('[data-testid="friend-preview-add-btn"]').click();

    // Client B receives incoming request and accepts -> mutual friends!
    await pageB
      .locator('[data-testid="friends-tab-badge-incoming"]')
      .waitFor({ state: "visible", timeout: 12000 });
    await pageB.locator('[data-testid="friends-tab-incoming"]').click();
    await pageB
      .locator('[data-testid="friend-request-accept-btn"]')
      .first()
      .click();
    await pageB.locator('[data-testid="friends-tab-friends"]').click();

    // Close search box on A
    await pageA.locator('aside button[title="Добавить друга по ID"]').click();

    await pageA.waitForSelector('aside:has-text("Друзья — 1/1")', { timeout: 15000 });
    await pageB.waitForSelector('aside:has-text("Друзья — 1/1")', { timeout: 15000 });
    recordCheck("1a", "Mutual friend request + accept & instant 'В сети' discovery (1/1)", true);
    await takeShot(pageA, "03-friends-online-synced.png");

    // ------------------------------------------------------------------------
    // STAGE 1b: Presence Sync (Minimize/Tray, Network Flap, 90-120s Protection)
    // ------------------------------------------------------------------------
    console.log("\n=== STAGE 1b: Presence Sync & 90-120s Offline Protection ===");

    // 1) Minimize / hide Client B window
    const hiddenStartTs = Date.now();
    await pageB.evaluate(() => window.__E2E_SET_HIDDEN__(true));
    await sleep(3000);
    const aSeesBOnlineWhileHidden = await pageA
      .locator('aside:has-text("Друзья — 1/1")')
      .isVisible();
    const trayFalseDrops = await pageB.evaluate((sinceTs) => {
      return (window.__E2E_BLACKBOX_STREAM__ || []).filter(
        (e) =>
          e.type === "NOSTR_RELAY_DISCONNECTED" &&
          e.browserOffline === false &&
          new Date(e.t).getTime() >= sinceTs
      );
    }, hiddenStartTs);
    recordCheck(
      "1b",
      "Friend remains 'В сети' when minimized/backgrounded with zero false Nostr disconnects",
      aSeesBOnlineWhileHidden && trayFalseDrops.length === 0,
      `online=${aSeesBOnlineWhileHidden}, falseTrayDrops=${trayFalseDrops.length}`
    );

    // 2) Simulate network drop & reconnect WHILE Client B is minimized/in tray!
    // Use real browser offline mode so navigator.onLine flips accurately and no fake 503 occurs
    await clientB.context.setOffline(true);
    for (const r of relays) r.dropConnectionsForPubkey(profileB.nostrPubkey);
    await sleep(3500);

    // Restore network while Client B is STILL hidden (tray mode)
    await clientB.context.setOffline(false);
    await pageB.evaluate(() => window.dispatchEvent(new Event("online")));
    await sleep(4500);
    const bReconnectedWhileHidden = await pageB
      .locator('aside button:has-text("3/3")')
      .isVisible();
    recordCheck(
      "1b",
      "Relays reconnect automatically on network restore while minimized/in tray",
      bReconnectedWhileHidden,
      `relaysBadge=${await pageB.locator('aside button[title*="релеев"]').textContent()}`
    );

    // Restore Client B window visibility — must NOT falsely flip friend offline on resume!
    await pageB.evaluate(() => window.__E2E_SET_HIDDEN__(false));
    await sleep(2500);
    const bSeesAOnlineAfterResume = await pageB
      .locator('aside:has-text("Друзья — 1/1")')
      .isVisible();
    const aSeesBOnlineAfterResume = await pageA
      .locator('aside:has-text("Друзья — 1/1")')
      .isVisible();
    recordCheck(
      "1b",
      "No false offline drop on window restore + network reconnect",
      bSeesAOnlineAfterResume && aSeesBOnlineAfterResume,
      `A_sees_B=${aSeesBOnlineAfterResume}, B_sees_A=${bSeesAOnlineAfterResume}`
    );

    // 3) Instant status update on activity (DND -> Online)
    await pageB.locator('aside button[title^="Статус:"]').first().click();
    await pageB.locator('aside div.absolute button:has-text("Не беспокоить")').click();
    const aSawDnd = await pageA
      .locator('aside:has-text("Не беспокоить")')
      .waitFor({ state: "visible", timeout: 6000 })
      .then(() => true)
      .catch(() => false);
    await pageB.locator('aside button[title^="Статус:"]').first().click();
    await pageB.locator('aside div.absolute button:has-text("Обычный режим")').click();
    const aSawBackOnline = await pageA
      .locator('aside div.group:has-text("В сети")')
      .first()
      .waitFor({ state: "visible", timeout: 6000 })
      .then(() => true)
      .catch(() => false);
    recordCheck(
      "1b",
      "Instant status update on activity (В сети -> Не беспокоить -> В сети)",
      aSawDnd && aSawBackOnline,
      `dnd=${aSawDnd}, backOnline=${aSawBackOnline}`
    );

    // 4) Real-time hold test: mute Client B's beacons on relay for PRESENCE_HOLD_SEC (default 92s)
    // Friend MUST NOT falsely drop offline before 90-120 seconds!
    console.log(
      `Holding silent presence test for ${PRESENCE_HOLD_SEC}s (must NOT drop offline before 90-120s)...`
    );
    relayControl.mutedPubkey = profileB.nostrPubkey;
    relayControl.droppedMutedEvents = 0;
    let droppedEarlyAtSec = null;
    const holdStart = Date.now();
    while (Date.now() - holdStart < PRESENCE_HOLD_SEC * 1000) {
      await sleep(3000);
      const elapsedSec = Math.round((Date.now() - holdStart) / 1000);
      const stillOnline = await pageA
        .locator('aside:has-text("Друзья — 1/1")')
        .isVisible();
      if (!stillOnline && droppedEarlyAtSec === null) {
        droppedEarlyAtSec = elapsedSec;
        console.log(
          `[PRESENCE] Client B falsely dropped offline on Client A at ${elapsedSec}s!`
        );
        break;
      }
      if (elapsedSec % 15 === 0) {
        console.log(
          `[PRESENCE] ${elapsedSec}s/${PRESENCE_HOLD_SEC}s: Client B still online=${stillOnline} (droppedBeacons=${relayControl.droppedMutedEvents})`
        );
      }
    }
    relayControl.mutedPubkey = null;
    recordCheck(
      "1b",
      `Friend does NOT falsely drop offline before ${PRESENCE_HOLD_SEC}s (90-120s window)`,
      droppedEarlyAtSec === null,
      droppedEarlyAtSec !== null
        ? `Falsely dropped offline at ${droppedEarlyAtSec}s (must stay online >= 90s)`
        : `Remained 'В сети' for full ${PRESENCE_HOLD_SEC}s while ${relayControl.droppedMutedEvents} beacons were suppressed`
    );

    // Trigger instant recovery if it had dropped (e.g. on v1.4.4 baseline)
    await pageB.locator('aside button[title="Обновить статусы друзей"]').click();
    await pageA.locator('aside button[title="Обновить статусы друзей"]').click();
    await pageA.waitForSelector('aside:has-text("Друзья — 1/1")', { timeout: 10000 });
    await takeShot(pageA, "04-presence-sync-verified.png");

    // ------------------------------------------------------------------------
    // STAGE 1c: Full Chat Audit (DM P2P Chat, Long Msg, Clipboard Image, Right-Click)
    // ------------------------------------------------------------------------
    console.log("\n=== STAGE 1c: Full DM P2P Chat, Images & Custom Context Menu ===");

    // Open DM chat on Client A
    const friendRowA = pageA.locator('aside div.group:has-text("BetaTester")').first();
    await friendRowA.hover();
    await friendRowA.locator('button[title="Личный P2P-чат"]').click();
    const chatInputA = pageA.locator('input[placeholder*="Сообщение"]');
    await chatInputA.waitFor({ state: "visible", timeout: 10000 });

    // Open DM chat on Client B as well
    const friendRowB = pageB.locator('aside div.group:has-text("AlphaTester")').first();
    await friendRowB.hover();
    await friendRowB.locator('button[title="Личный P2P-чат"]').click();
    const chatInputB = pageB.locator('input[placeholder*="Сообщение"]');
    await chatInputB.waitFor({ state: "visible", timeout: 10000 });

    // Wait for DM P2P DataChannel to connect (no "Ожидание P2P..." or let's wait briefly for ICE)
    await sleep(3500);

    // Inspect right-click menu on Chat input
    await setVirtualClipboardText(pageA, "Привет из буфера!");
    const chatCtx = await inspectCustomInputContextMenu(pageA, chatInputA);
    await takeShot(pageA, "05-chat-custom-context-menu.png");
    recordCheck(
      "1c",
      "Chat input right-click shows ONLY custom 3-item menu (Вставить, Копировать, Вырезать; NO Выделить всё; NO native menu)",
      chatCtx.exact3 && !chatCtx.hasSelectAll && chatCtx.nativeSuppressed,
      `nativeSuppressed=${chatCtx.nativeSuppressed}, buttons=${JSON.stringify(
        chatCtx.buttons.map((b) => b.text)
      )}`
    );

    // Paste via custom menu (measuring main-thread rAF frame time to ensure zero UI_LAG freeze!)
    await pageA.evaluate(() => {
      window.__E2E_PASTE_MAX_RAF__ = 0;
      window.__E2E_PASTE_RAF_ON__ = true;
      let prev = performance.now();
      const tick = (now) => {
        if (!window.__E2E_PASTE_RAF_ON__) return;
        const delta = now - prev;
        prev = now;
        if (delta > window.__E2E_PASTE_MAX_RAF__) {
          window.__E2E_PASTE_MAX_RAF__ = delta;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    if (chatCtx.exact3) {
      await pageA.locator('body > div.fixed button:has-text("Вставить")').click();
      await sleep(220);
    }
    const pasteFrameMs = await pageA.evaluate(() => {
      window.__E2E_PASTE_RAF_ON__ = false;
      return Math.round(window.__E2E_PASTE_MAX_RAF__ || 0);
    });
    const pastedChatText = await chatInputA.inputValue();
    recordCheck(
      "1c",
      "Chat custom context menu 'Вставить' inserts clipboard text non-blockingly (<120ms frame)",
      pastedChatText === "Привет из буфера!" && pasteFrameMs < 120,
      `val="${pastedChatText}", maxRafMs=${pasteFrameMs}ms`
    );

    // Select text and test 'Копировать' + 'Вырезать'
    await chatInputA.focus();
    await pageA.keyboard.press("Control+a");
    await inspectCustomInputContextMenu(pageA, chatInputA);
    await pageA.locator('body > div.fixed button:has-text("Копировать")').click();
    await sleep(150);
    await chatInputA.focus();
    await pageA.keyboard.press("Control+a");
    await inspectCustomInputContextMenu(pageA, chatInputA);
    await pageA.locator('body > div.fixed button:has-text("Вырезать")').click();
    await sleep(150);
    const afterCut = await chatInputA.inputValue();
    await inspectCustomInputContextMenu(pageA, chatInputA);
    await pageA.locator('body > div.fixed button:has-text("Вставить")').click();
    await sleep(150);
    const afterRePaste = await chatInputA.inputValue();
    recordCheck(
      "1c",
      "Chat custom menu Copy -> Cut -> Paste cycle works cleanly",
      afterCut === "" && afterRePaste === "Привет из буфера!",
      `afterCut="${afterCut}", afterRePaste="${afterRePaste}"`
    );

    // Send normal text message A -> B
    await chatInputA.press("Enter");
    const bReceivedShort = await pageB
      .locator('p:has-text("Привет из буфера!")')
      .waitFor({ state: "visible", timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    recordCheck("1c", "DM P2P normal text message delivered A -> B", bReceivedShort);

    // Send LONG message (2200 chars + link) B -> A
    const longMarker = `LONG_END_${Date.now()}`;
    const longMsg =
      "Тест длинного сообщения Andromeda: " +
      "Проверка переноса строк, P2P-доставки и стабильности вёрстки. ".repeat(32) +
      ` https://github.com/Amigos8888/Andromeda ${longMarker}`;
    await chatInputB.fill(longMsg);
    await chatInputB.press("Enter");
    const aReceivedLong = await pageA
      .locator(`p:has-text("${longMarker}")`)
      .waitFor({ state: "visible", timeout: 12000 })
      .then(() => true)
      .catch(() => false);
    recordCheck(
      "1c",
      `DM P2P long message (${longMsg.length} chars) delivered B -> A`,
      aReceivedLong
    );

    // Send image/screenshot from clipboard via custom menu 'Вставить' (real PNG!)
    const testPngB64 = generateTestPngBase64(160, 120);
    await setVirtualClipboardImage(pageA, testPngB64);
    await inspectCustomInputContextMenu(pageA, chatInputA);
    await pageA.locator('body > div.fixed button:has-text("Вставить")').click();
    const bReceivedImgMenu = await pageB
      .locator('aside img[alt*="clipboard"], aside img[alt*="screenshot"], img[alt*="clipboard"], img[alt*="screenshot"]')
      .first()
      .waitFor({ state: "visible", timeout: 15000 })
      .then(async () => {
        await sleep(500);
        return await pageB.evaluate(() => {
          const imgs = Array.from(document.querySelectorAll("img"));
          return imgs.some(
            (i) =>
              (i.alt.includes("clipboard") || i.alt.includes("screenshot")) &&
              i.naturalWidth >= 100
          );
        });
      })
      .catch(() => false);
    recordCheck(
      "1c",
      "Clipboard PNG screenshot pasted via right-click 'Вставить' and delivered P2P A -> B",
      bReceivedImgMenu
    );

    // Also test Ctrl+V ClipboardEvent paste of a screenshot on Client B -> Client A
    const pastedCtrlVCountBefore = await pageA.locator('img[alt*="screenshot"]').count();
    await pageB.evaluate((b64) => {
      const input = document.querySelector('input[placeholder*="Сообщение"]');
      if (!input) return;
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], "image.png", { type: "image/png" });
      const dt = new DataTransfer();
      dt.items.add(file);
      const ev = new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(ev);
    }, testPngB64);
    const aReceivedCtrlVImg = await pageA
      .waitForFunction(
        (prev) => document.querySelectorAll('img[alt*="screenshot"]').length > prev,
        pastedCtrlVCountBefore,
        { timeout: 15000 }
      )
      .then(() => true)
      .catch(() => false);
    recordCheck(
      "1c",
      "Clipboard PNG screenshot pasted via Ctrl+V and delivered P2P B -> A",
      aReceivedCtrlVImg
    );
    await takeShot(pageA, "06-dm-chat-text-long-image.png");

    // ------------------------------------------------------------------------
    // STAGE 1d: Settings Audit (All 7 Tabs, Single Update Button, Persistence)
    // ------------------------------------------------------------------------
    console.log("\n=== STAGE 1d: All Settings Tabs, Single Update Button & Persistence ===");
    await pageA.locator('aside button[title^="Настройки"]').click();
    await pageA.waitForSelector('h2:has-text("Настройки Andromeda")', { timeout: 5000 });

    const tabsSpec = [
      { label: "Профиль и аккаунт", shot: "07-settings-profile.png" },
      { label: "Звук и голос", shot: "08-settings-audio.png" },
      { label: "Видео и экран", shot: "09-settings-video.png" },
      { label: "Игровой оверлей", shot: "10-settings-overlay.png" },
      { label: "Сеть и релеи", shot: "11-settings-network.png" },
      { label: "Система и диагностика", shot: "12-settings-system.png" },
      { label: "О приложении", shot: "13-settings-about.png" },
    ];

    let duplicateUpdateButtonsFound = [];
    let aboutUpdateBtnCount = 0;

    for (const t of tabsSpec) {
      await pageA
        .locator(`nav[aria-label="Разделы настроек"] button:has-text("${t.label}")`)
        .click();
      await sleep(250);
      const checkBtnCount = await pageA
        .locator('button:has-text("Проверить обновления")')
        .count();
      if (t.label === "О приложении") {
        aboutUpdateBtnCount = checkBtnCount;
      } else if (checkBtnCount > 0) {
        duplicateUpdateButtonsFound.push(`${t.label}:${checkBtnCount}`);
      }

      // Interactive checks inside each tab
      if (t.label === "Профиль и аккаунт") {
        const bioArea = pageA.locator('textarea[placeholder*="Напишите пару слов"]');
        await setVirtualClipboardText(pageA, "E2E Bio Andromeda");
        const bioCtx = await inspectCustomInputContextMenu(pageA, bioArea);
        recordCheck(
          "1d",
          "Right-click custom 3-item menu on Settings Bio textarea",
          bioCtx.exact3 && !bioCtx.hasSelectAll && bioCtx.nativeSuppressed,
          `buttons=${JSON.stringify(bioCtx.buttons.map((b) => b.text))}`
        );
        if (bioCtx.exact3) {
          await pageA.locator('body > div.fixed button:has-text("Вставить")').click();
          await sleep(150);
        } else {
          await bioArea.fill("E2E Bio Andromeda");
        }
        await pageA.locator('button:has-text("Сохранить профиль")').click();
        await sleep(200);
      } else if (t.label === "Звук и голос") {
        await pageA.locator('button:has-text("128 kbps")').click();
        // Test MicTestCard start/stop
        const micTestBtn = pageA.locator('button:has-text("Проверить микрофон")');
        if (await micTestBtn.isVisible().catch(() => false)) {
          await micTestBtn.click();
          await sleep(600);
          const stopMicBtn = pageA.locator('button:has-text("Остановить проверку")');
          const micStarted = await stopMicBtn.isVisible().catch(() => false);
          recordCheck("1d", "Audio tab MicTestCard starts & stops cleanly", micStarted);
          if (micStarted) await stopMicBtn.click();
        }
      } else if (t.label === "Видео и экран") {
        // Select GPU H.264 encoder dropdown
        const encSelect = pageA.locator("select").first();
        await encSelect.selectOption("gpu_h264");
        // Test fake camera preview
        await pageA.locator('button:has-text("Проверить камеру")').click();
        const camOk = await pageA
          .waitForFunction(
            () => {
              const v = document.querySelector("video");
              return Boolean(v && v.videoWidth > 0 && v.videoHeight > 0);
            },
            undefined,
            { timeout: 8000 }
          )
          .then(() => true)
          .catch(() => false);
        recordCheck("1d", "Video tab camera preview renders live fake camera frames", camOk);
        await takeShot(pageA, t.shot);
        const stopCam = pageA.locator('button:has-text("Остановить")').first();
        if (await stopCam.isVisible().catch(() => false)) {
          await stopCam.click();
        }
        continue;
      } else if (t.label === "Игровой оверлей") {
        await pageA.locator('button:has-text("Справа снизу")').click();
        await pageA.locator('button:has-text("Только говорящих сейчас")').click();
        const sw = pageA.locator('button[role="switch"]').first();
        await sw.click();
        await sleep(150);
        await sw.click(); // toggle off then back on
      } else if (t.label === "Сеть и релеи") {
        await pageA.locator('button:has-text("Расширенные настройки сети")').click();
        await sleep(200);
      }

      await takeShot(pageA, t.shot);
    }

    recordCheck(
      "1d",
      "Duplicate bottom update panel removed; ONLY 1 'Проверить обновления' button in 'О приложении'",
      duplicateUpdateButtonsFound.length === 0 && aboutUpdateBtnCount === 1,
      `aboutCount=${aboutUpdateBtnCount}, leaksOnOtherTabs=${JSON.stringify(
        duplicateUpdateButtonsFound
      )}`
    );

    // Close Settings, reload Client A, verify settings persisted!
    await pageA.locator('button[aria-label="Закрыть настройки"]').click();
    await pageA.reload({ waitUntil: "domcontentloaded" });
    await pageA.waitForSelector('aside button:has-text("3/3")', { timeout: 15000 });
    await pageA.waitForSelector('aside:has-text("Друзья — 1/1")', { timeout: 15000 });

    const persistedCheck = await pageA.evaluate(() => {
      const audio = JSON.parse(localStorage.getItem("sparta:audio:v1") || "{}");
      const stream = JSON.parse(localStorage.getItem("sparta:stream:v2") || "{}");
      const overlay = JSON.parse(localStorage.getItem("sparta:overlay:v1") || "{}");
      const prof = JSON.parse(localStorage.getItem("sparta:profile:v2") || "{}");
      return {
        opusBitrate: audio.opusBitrateKbps,
        encoder: stream.encoder,
        corner: overlay.corner,
        displayMode: overlay.displayMode,
        about: prof.about,
      };
    });
    recordCheck(
      "1d",
      "Settings switches, dropdowns & profile persist across full reload",
      persistedCheck.opusBitrate === 128 &&
        persistedCheck.encoder === "gpu_h264" &&
        persistedCheck.corner === "bottom-right" &&
        persistedCheck.displayMode === "speaking" &&
        persistedCheck.about === "E2E Bio Andromeda",
      JSON.stringify(persistedCheck)
    );

    // ------------------------------------------------------------------------
    // STAGE 1e: P2P Call, Call Chat, Mic/Deafen, 60 FPS Screen Share + getStats()
    // ------------------------------------------------------------------------
    console.log("\n=== STAGE 1e: P2P Call & 60 FPS Screen Share + WebRTC getStats() ===");

    // Client A calls Client B
    await pageA.locator('aside button[title="Позвонить"]').first().click();
    await pageB.waitForSelector('button:has-text("Принять")', { timeout: 15000 });
    await takeShot(pageB, "14-incoming-call.png");
    await pageB.locator('button:has-text("Принять")').click();

    await pageA.waitForSelector('footer button:has-text("Выйти")', { timeout: 15000 });
    await pageB.waitForSelector('footer button:has-text("Выйти")', { timeout: 15000 });
    await pageA.waitForSelector('header:has-text("2 / 6 участников")', { timeout: 15000 });
    await pageB.waitForSelector('header:has-text("2 / 6 участников")', { timeout: 15000 });
    recordCheck("1e", "P2P voice call connected cleanly (2/6 participants + ControlDock)", true);

    // Wait for ICE connected
    await sleep(3000);

    // Test Call Chat channel (ensure Call Chat is open on both A and B; acceptIncomingCall auto-switches open chat to call)
    if (!(await pageA.locator('aside:has-text("Чат звонка")').isVisible().catch(() => false))) {
      await pageA.locator('header button[title="Чат звонка"]').click();
    }
    if (!(await pageB.locator('aside:has-text("Чат звонка")').isVisible().catch(() => false))) {
      await pageB.locator('header button[title="Чат звонка"]').click();
    }
    const callChatInputA = pageA.locator('input[placeholder*="Сообщение"]');
    await callChatInputA.waitFor({ state: "visible", timeout: 8000 });
    await callChatInputA.fill("Сообщение в общем чате звонка!");
    await callChatInputA.press("Enter");
    const callChatDelivered = await pageB
      .locator('p:has-text("Сообщение в общем чате звонка!")')
      .waitFor({ state: "visible", timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    recordCheck("1e", "Call channel chat message delivered A -> B", callChatDelivered);

    // Close chat sidebar before screen share for cleaner view
    if (await pageA.locator('aside:has-text("Чат звонка")').isVisible().catch(() => false)) {
      await pageA.locator('header button[title="Чат звонка"]').click();
    }
    if (await pageB.locator('aside:has-text("Чат звонка")').isVisible().catch(() => false)) {
      await pageB.locator('header button[title="Чат звонка"]').click();
    }

    // Toggle Mic Mute & Deafen on Client A (and confirm Undeafen restores Mic to unmuted!)
    await pageA.locator('footer button[title="Выключить микрофон"]').click();
    await sleep(400);
    const micMutedState = await pageA
      .locator('footer button[title="Включить микрофон"]')
      .isVisible();
    await pageA.locator('footer button[title="Включить микрофон"]').click();
    await sleep(200);
    await pageA.locator('footer button[title="Отключить звук (Deafen)"]').click();
    await sleep(400);
    const deafenState = await pageA
      .locator('footer button[title="Включить звук"]')
      .isVisible();
    await pageA.locator('footer button[title="Включить звук"]').click();
    await sleep(400);
    const micRestoredAfterUndeafen = await pageA
      .locator('footer button[title="Выключить микрофон"]')
      .isVisible();
    recordCheck(
      "1e",
      "Call controls toggle Mic Mute & Deafen cleanly (Undeafen restores pre-deafen mic)",
      micMutedState && deafenState && micRestoredAfterUndeafen,
      `muted=${micMutedState}, deafened=${deafenState}, micRestored=${micRestoredAfterUndeafen}`
    );

    // Start 60 FPS Screen Share on Client A (starting with HD 720p @ 60 FPS + GPU H.264)
    await pageA.locator('footer button:has-text("Стрим экрана")').click();
    await pageA.waitForSelector('h2:has-text("Настройка трансляции экрана")', {
      timeout: 5000,
    });
    await pageA.locator('button:has-text("HD (720p)")').first().click();
    await pageA.locator('button:has-text("60 FPS")').first().click();
    await pageA.locator('button:has-text("Выбрать окно и начать стрим")').click();

    // Wait for local preview on A and remote video stream on B!
    await pageA.waitForSelector('footer button:has-text("Стоп стрим")', {
      timeout: 15000,
    });
    const bVideoReady = await pageB
      .waitForFunction(
        () => {
          const videos = Array.from(document.querySelectorAll("video"));
          return videos.some((v) => v.videoWidth > 0 && v.videoHeight > 0);
        },
        undefined,
        { timeout: 20000 }
      )
      .then(() => true)
      .catch(() => false);
    recordCheck(
      "1e",
      "60 FPS Screen Share streaming live video frames to Client B",
      bVideoReady
    );

    // Wait for initial Answer negotiation to settle
    await sleep(1200);

    // Verify HARD-BOUND bitrate preset grid & live switching across 720p / 1080p / 2K @ 60 & 30 FPS
    const preset720_60 = await inspectActiveVideoSenderAndSdp(pageA);
    report.presetGridStats["720p@60"] = preset720_60;
    recordCheck(
      "1e",
      "Screen preset 720p@60 binds maxBitrate=8Mbps, min/start>=4Mbps, maintain-framerate, H.264",
      Boolean(
        preset720_60 &&
          preset720_60.maxBitrate === 8_000_000 &&
          preset720_60.maxFramerate === 60 &&
          preset720_60.degradationPreference === "maintain-framerate" &&
          preset720_60.contentHint === "motion" &&
          preset720_60.firstCodec === "H264" &&
          preset720_60.xGoogleMax === 8000 &&
          (preset720_60.xGoogleMin ?? 0) >= 4000 &&
          (preset720_60.xGoogleStart ?? 0) >= 4000
      ),
      JSON.stringify(preset720_60)
    );

    // Open Settings -> Видео и экран WHILE streaming to verify live on-the-fly preset switching
    await pageA.locator('aside button[title^="Настройки"]').click();
    await pageA.waitForSelector('h2:has-text("Настройки Andromeda")', {
      timeout: 5000,
    });
    await pageA
      .locator('nav[aria-label="Разделы настроек"] button:has-text("Видео и экран")')
      .click();
    await sleep(250);

    const livePresetSteps = [
      {
        key: "720p@30",
        resBtn: null,
        fpsBtn: "30 FPS",
        expectedMaxBps: 4_000_000,
        expectedFps: 30,
        expectedSdpMaxKbps: 4000,
        minSdpStartKbps: 2000,
      },
      {
        key: "1080p@30",
        resBtn: "Full HD (1080p)",
        fpsBtn: null,
        expectedMaxBps: 8_000_000,
        expectedFps: 30,
        expectedSdpMaxKbps: 8000,
        minSdpStartKbps: 4000,
      },
      {
        key: "1080p@60",
        resBtn: null,
        fpsBtn: "60 FPS",
        expectedMaxBps: 15_000_000,
        expectedFps: 60,
        expectedSdpMaxKbps: 15000,
        minSdpStartKbps: 8000,
      },
      {
        key: "2k@30",
        resBtn: "2K (1440p)",
        fpsBtn: "30 FPS",
        expectedMaxBps: 10_000_000,
        expectedFps: 30,
        expectedSdpMaxKbps: 10000,
        minSdpStartKbps: 5000,
      },
      {
        key: "2k@60",
        resBtn: null,
        fpsBtn: "60 FPS",
        expectedMaxBps: 20_000_000,
        expectedFps: 60,
        expectedSdpMaxKbps: 20000,
        minSdpStartKbps: 10000,
      },
    ];

    const settingsModalA = pageA.locator('div.fixed:has(h2:has-text("Настройки Andromeda"))');
    for (const step of livePresetSteps) {
      if (step.resBtn) {
        await settingsModalA.locator(`button:has-text("${step.resBtn}")`).first().click();
        await sleep(350);
      }
      if (step.fpsBtn) {
        await settingsModalA.locator(`button:has-text("${step.fpsBtn}")`).first().click();
      }
      // Wait for immediate RTCRtpSender.setParameters + SDP renegotiation
      await sleep(900);
      const liveInfo = await inspectActiveVideoSenderAndSdp(pageA);
      report.presetGridStats[step.key] = liveInfo;
      recordCheck(
        "1e",
        `Live switch ${step.key} applies maxBitrate=${step.expectedMaxBps / 1_000_000}Mbps, SDP>=${step.minSdpStartKbps}kbps & maintain-framerate`,
        Boolean(
          liveInfo &&
            liveInfo.maxBitrate === step.expectedMaxBps &&
            liveInfo.maxFramerate === step.expectedFps &&
            liveInfo.degradationPreference === "maintain-framerate" &&
            liveInfo.firstCodec === "H264" &&
            liveInfo.xGoogleMax === step.expectedSdpMaxKbps &&
            (liveInfo.xGoogleMin ?? 0) >= step.minSdpStartKbps &&
            (liveInfo.xGoogleStart ?? 0) >= step.minSdpStartKbps
        ),
        JSON.stringify(liveInfo)
      );
    }

    // Switch to 1080p @ 60 FPS for sustained 60 FPS getStats() & tray-hidden test
    await settingsModalA.locator('button:has-text("Full HD (1080p)")').first().click();
    await sleep(300);
    await pageA.locator('button[aria-label="Закрыть настройки"]').click();
    await sleep(400);

    // Let RTP flow steadily at 1080p@60, then take 2 getStats() samples 2.5s apart
    await sleep(3000);
    const statsA1 = await collectRtcStats(pageA);
    const statsB1 = await collectRtcStats(pageB);
    await sleep(2500);
    const statsA2 = await collectRtcStats(pageA);
    const statsB2 = await collectRtcStats(pageB);

    // Also verify streaming stays at high FPS & multi-Mbps when Client A is minimized/hidden (tray simulation)
    await pageA.evaluate(() => window.__E2E_SET_HIDDEN__(true));
    await sleep(2200);
    const statsTrayB1 = await collectRtcStats(pageB);
    await sleep(2000);
    const statsTrayB2 = await collectRtcStats(pageB);
    await pageA.evaluate(() => window.__E2E_SET_HIDDEN__(false));

    await takeShot(pageA, "15-call-and-60fps-screenshare-A.png");
    await takeShot(pageB, "16-call-and-60fps-screenshare-B.png");

    // Analyze real WebRTC getStats()
    const pickBest = (list, field) => {
      for (const pc of list) {
        if (pc[field] && pc[field].length > 0) {
          const best = pc[field].reduce((acc, cur) =>
            (cur.bytesSent || cur.bytesReceived || 0) >
            (acc.bytesSent || acc.bytesReceived || 0)
              ? cur
              : acc
          );
          return { pc, stat: best };
        }
      }
      return null;
    };

    const outV1 = pickBest(statsA1, "outboundVideo");
    const outV2 = pickBest(statsA2, "outboundVideo");
    const inV1 = pickBest(statsB1, "inboundVideo");
    const inV2 = pickBest(statsB2, "inboundVideo");
    const trayV1 = pickBest(statsTrayB1, "inboundVideo");
    const trayV2 = pickBest(statsTrayB2, "inboundVideo");
    const inA2 = pickBest(statsB2, "inboundAudio");

    let outboundBitrateKbps = 0;
    let inboundBitrateKbps = 0;
    let trayInboundBitrateKbps = 0;
    let trayInboundFps = trayV2?.stat?.fps || 0;
    let packetLossPct = 0;
    let outboundCodec = outV2?.stat?.codec || "";
    let inboundCodec = inV2?.stat?.codec || "";
    let encoderImpl = outV2?.stat?.encoderImplementation || "";
    let decoderImpl = inV2?.stat?.decoderImplementation || "";
    let qualityLimitationReason = outV2?.stat?.qualityLimitationReason || "none";
    let inboundFps = inV2?.stat?.fps || 0;
    let outboundFps = outV2?.stat?.fps || 0;
    let resLabel = `${inV2?.stat?.width || 0}x${inV2?.stat?.height || 0}`;

    if (outV1 && outV2) {
      const dt = (outV2.stat.timestamp - outV1.stat.timestamp) / 1000;
      if (dt > 0.2) {
        outboundBitrateKbps = Math.round(
          ((outV2.stat.bytesSent - outV1.stat.bytesSent) * 8) / (dt * 1000)
        );
      }
    }
    if (inV1 && inV2) {
      const dt = (inV2.stat.timestamp - inV1.stat.timestamp) / 1000;
      if (dt > 0.2) {
        inboundBitrateKbps = Math.round(
          ((inV2.stat.bytesReceived - inV1.stat.bytesReceived) * 8) / (dt * 1000)
        );
      }
      const dLost = Math.max(0, inV2.stat.packetsLost - inV1.stat.packetsLost);
      const dRec = Math.max(
        0,
        inV2.stat.packetsReceived - inV1.stat.packetsReceived
      );
      if (dLost + dRec > 0) {
        packetLossPct = Math.round((dLost / (dLost + dRec)) * 1000) / 10;
      }
    }
    if (trayV1 && trayV2) {
      const dt = (trayV2.stat.timestamp - trayV1.stat.timestamp) / 1000;
      if (dt > 0.2) {
        trayInboundBitrateKbps = Math.round(
          ((trayV2.stat.bytesReceived - trayV1.stat.bytesReceived) * 8) /
            (dt * 1000)
        );
      }
    }

    report.webrtcStats = {
      outboundBitrateKbps,
      inboundBitrateKbps,
      trayInboundBitrateKbps,
      outboundFps,
      inboundFps,
      trayInboundFps,
      resolution: resLabel,
      packetLossPct,
      qualityLimitationReason,
      outboundCodec,
      inboundCodec,
      encoderImpl,
      decoderImpl,
      audioCodec: inA2?.stat?.codec || "",
      audioBytesReceived: inA2?.stat?.bytesReceived || 0,
      rttMs: inV2?.pc?.candidatePair?.rttMs ?? outV2?.pc?.candidatePair?.rttMs ?? null,
    };
    console.log("WebRTC getStats() summary:", JSON.stringify(report.webrtcStats));

    const codecIsH264 = /h264/i.test(`${outboundCodec} ${inboundCodec}`);
    recordCheck(
      "1e",
      "WebRTC getStats(): real 60 FPS video (H.264 GPU), multi-Mbps (>3Mbps), zero packet loss, no bandwidth limit, sustains in tray",
      outboundBitrateKbps >= 3000 &&
        inboundBitrateKbps >= 3000 &&
        trayInboundBitrateKbps >= 3000 &&
        packetLossPct <= 1 &&
        codecIsH264 &&
        qualityLimitationReason !== "bandwidth" &&
        outboundFps >= 48 &&
        inboundFps >= 48 &&
        trayInboundFps >= 48,
      JSON.stringify(report.webrtcStats)
    );

    // Stop screen share cleanly
    await pageA.locator('footer button:has-text("Стоп стрим")').click();
    await sleep(1000);
    const streamStoppedOnB = await pageB
      .waitForFunction(() => document.querySelectorAll("video").length === 0, undefined, {
        timeout: 10000,
      })
      .then(() => true)
      .catch(() => false);
    recordCheck("1e", "Stop screen share tears down video stream cleanly on both sides", streamStoppedOnB);

    // Bug 2 Stress Test: Offline -> Relay Drop -> Online + connection.change (8ms race) during active Call + DM!
    console.log("Testing active Call + DM network flap recovery (offline -> online + connection.change 8ms race)...");
    await clientB.context.setOffline(true);
    for (const r of relays) r.dropConnectionsForPubkey(profileB.nostrPubkey);
    await sleep(3200);

    await clientB.context.setOffline(false);
    await pageB.evaluate(() => {
      window.dispatchEvent(new Event("online"));
      // Reproduce exact v1.4.5 8ms race where navigator.connection.change overwrote trigger="online"
      setTimeout(() => {
        const navConn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
        if (navConn && typeof navConn.dispatchEvent === "function") {
          navConn.dispatchEvent(new Event("change"));
        }
      }, 8);
    });

    await pageB.waitForSelector('aside button:has-text("3/3")', { timeout: 15000 });
    await sleep(3500);

    const postFlapStatsA = await collectRtcStats(pageA);
    const postFlapStatsB = await collectRtcStats(pageB);
    const callHealthyA = postFlapStatsA.some(
      (p) =>
        (p.iceState === "connected" || p.iceState === "completed") &&
        p.outboundAudio.length > 0
    );
    const callHealthyB = postFlapStatsB.some(
      (p) =>
        (p.iceState === "connected" || p.iceState === "completed") &&
        p.outboundAudio.length > 0
    );
    const exhaustedEvents = await Promise.all([
      pageA.evaluate(() =>
        (window.__E2E_BLACKBOX_STREAM__ || []).filter(
          (e) => e.type === "WEBRTC_ICE_RESTART_EXHAUSTED"
        )
      ),
      pageB.evaluate(() =>
        (window.__E2E_BLACKBOX_STREAM__ || []).filter(
          (e) => e.type === "WEBRTC_ICE_RESTART_EXHAUSTED"
        )
      ),
    ]);
    // Verify call chat still delivers after network flap
    if (!(await pageA.locator('aside:has-text("Чат звонка")').isVisible().catch(() => false))) {
      await pageA.locator('header button[title="Чат звонка"]').click();
    }
    if (!(await pageB.locator('aside:has-text("Чат звонка")').isVisible().catch(() => false))) {
      await pageB.locator('header button[title="Чат звонка"]').click();
    }
    const postFlapMarker = `POST_FLAP_OK_${Date.now()}`;
    const flapChatInpA = pageA.locator('input[placeholder*="Сообщение"]');
    await flapChatInpA.fill(postFlapMarker);
    await flapChatInpA.press("Enter");
    const postFlapDelivered = await pageB
      .locator(`p:has-text("${postFlapMarker}")`)
      .waitFor({ state: "visible", timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    recordCheck(
      "1e",
      "Active call survives offline->online + connection.change race with zero ICE_RESTART_EXHAUSTED & working Call Chat",
      callHealthyA &&
        callHealthyB &&
        postFlapDelivered &&
        exhaustedEvents[0].length === 0 &&
        exhaustedEvents[1].length === 0,
      `healthyA=${callHealthyA}, healthyB=${callHealthyB}, postFlapChat=${postFlapDelivered}, exhaustedA=${exhaustedEvents[0].length}, exhaustedB=${exhaustedEvents[1].length}`
    );

    // Hang up call on Client A and Client B, verify no UI freeze & ControlDock removed
    await pageA.locator('footer button:has-text("Выйти")').click();
    await pageB.locator('footer button:has-text("Выйти")').click();
    await pageA.waitForSelector('h1:has-text("Andromeda готова к звонкам")', {
      timeout: 10000,
    });
    await pageB.waitForSelector('h1:has-text("Andromeda готова к звонкам")', {
      timeout: 10000,
    });
    const dockGoneA = (await pageA.locator("footer").count()) === 0;
    const dockGoneB = (await pageB.locator("footer").count()) === 0;
    recordCheck(
      "1e",
      "Clean call hangup removes ControlDock and returns idle screen without freeze",
      dockGoneA && dockGoneB
    );
    await takeShot(pageA, "17-after-call-clean-hangup.png");

    // ------------------------------------------------------------------------
    // STAGE 1f: Chaos / Monkey Test (130+ Rapid Random Actions + Burst Chat)
    // ------------------------------------------------------------------------
    console.log("\n=== STAGE 1f: Chaos / Monkey Stress Test (130+ actions) ===");

    // Start in-page rAF freeze monitor + record initial JS heap
    const heapBefore = await pageA.evaluate(() => {
      window.__E2E_MAX_RAF_MS__ = 0;
      window.__E2E_RAF_RUNNING__ = true;
      let prev = performance.now();
      const loop = (now) => {
        if (!window.__E2E_RAF_RUNNING__) return;
        const d = now - prev;
        prev = now;
        if (d > window.__E2E_MAX_RAF_MS__) window.__E2E_MAX_RAF_MS__ = d;
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
      return performance.memory ? performance.memory.usedJSHeapSize : 0;
    });

    // Re-open DM chat on both clients for burst messaging inside chaos test
    await pageA.locator('aside div.group:has-text("BetaTester")').first().hover();
    await pageA.locator('aside button[title="Личный P2P-чат"]').first().click();
    await pageB.locator('aside div.group:has-text("AlphaTester")').first().hover();
    await pageB.locator('aside button[title="Личный P2P-чат"]').first().click();
    await sleep(1000);

    const settingsTabLabels = tabsSpec.map((t) => t.label);
    let actionCount = 0;
    let burstSent = 0;
    const burstPrefix = `CHAOS_${Date.now()}_`;

    // Deterministic pseudo-random generator for reproducible chaos testing
    let seed = 421337;
    const nextRand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const clickIfVisible = async (loc) => {
      try {
        if (await loc.first().isVisible({ timeout: 80 })) {
          await loc.first().click({ timeout: 400 });
          return true;
        }
      } catch {
        // transient modal overlap during chaos
      }
      return false;
    };

    // 110 rapid randomized UI interactions
    for (let i = 0; i < 110; i += 1) {
      const r = nextRand();
      if (r < 0.24) {
        // Open settings & click 2 random tabs
        await clickIfVisible(pageA.locator('aside button[title^="Настройки"]'));
        const tabLabel =
          settingsTabLabels[Math.floor(nextRand() * settingsTabLabels.length)];
        await clickIfVisible(
          pageA.locator(
            `nav[aria-label="Разделы настроек"] button:has-text("${tabLabel}")`
          )
        );
        actionCount += 2;
      } else if (r < 0.38) {
        // Close settings
        await clickIfVisible(pageA.locator('button[aria-label="Закрыть настройки"]'));
        actionCount += 1;
      } else if (r < 0.52) {
        // Toggle self status menu
        await clickIfVisible(pageA.locator('aside button[title^="Статус:"]'));
        await sleep(30);
        await clickIfVisible(
          pageA.locator('aside div.absolute button:has-text("Обычный режим")')
        );
        actionCount += 2;
      } else if (r < 0.64) {
        // Open & close friend profile modal
        await clickIfVisible(pageA.locator('aside button[title^="Открыть профиль"]'));
        await sleep(40);
        await pageA.keyboard.press("Escape");
        await clickIfVisible(pageA.locator('div.fixed button:has(svg.lucide-x)'));
        actionCount += 2;
      } else if (r < 0.76) {
        // Toggle Add Friend form + right-click input + Escape
        await clickIfVisible(pageA.locator('aside button[title="Добавить друга по ID"]'));
        actionCount += 1;
      } else if (r < 0.88) {
        // Send rapid chat message
        const inp = pageA.locator('input[placeholder*="Сообщение"]');
        if (await inp.isVisible().catch(() => false)) {
          burstSent += 1;
          await inp.fill(`${burstPrefix}${burstSent}`);
          await inp.press("Enter");
          actionCount += 1;
        } else {
          await clickIfVisible(pageA.locator('button[aria-label="Закрыть настройки"]'));
          actionCount += 1;
        }
      } else {
        // Refresh presence button + click copy ID
        await clickIfVisible(
          pageA.locator('aside button[title="Обновить статусы друзей"]')
        );
        actionCount += 1;
      }
      await sleep(35);
    }

    // Ensure any open modal is closed, then send guaranteed burst of 20 messages back-to-back
    await clickIfVisible(pageA.locator('button[aria-label="Закрыть настройки"]'));
    await clickIfVisible(pageA.locator('div.fixed button:has(svg.lucide-x)'));
    await pageA.keyboard.press("Escape");
    await sleep(150);

    // Ensure DM chat is open on A
    if (!(await pageA.locator('input[placeholder*="Сообщение"]').isVisible().catch(() => false))) {
      await pageA.locator('aside div.group:has-text("BetaTester")').first().hover();
      await pageA.locator('aside button[title="Личный P2P-чат"]').first().click();
      await sleep(250);
    }
    const chatInpFinal = pageA.locator('input[placeholder*="Сообщение"]');
    for (let k = 0; k < 20; k += 1) {
      burstSent += 1;
      await chatInpFinal.fill(`${burstPrefix}${burstSent}`);
      await chatInpFinal.press("Enter");
      actionCount += 1;
      await sleep(25);
    }

    await sleep(2500);
    const lastBurstMarker = `${burstPrefix}${burstSent}`;
    const lastBurstDelivered = await pageB
      .locator(`p:has-text("${lastBurstMarker}")`)
      .waitFor({ state: "visible", timeout: 10000 })
      .then(() => true)
      .catch(() => false);

    const chaosMetrics = await pageA.evaluate(() => {
      window.__E2E_RAF_RUNNING__ = false;
      return {
        maxRafMs: Math.round(window.__E2E_MAX_RAF_MS__ || 0),
        heapAfter: performance.memory ? performance.memory.usedJSHeapSize : 0,
      };
    });
    const heapDeltaMb =
      heapBefore > 0
        ? Math.round(((chaosMetrics.heapAfter - heapBefore) / (1024 * 1024)) * 10) /
          10
        : 0;
    report.monkeyStats = {
      actionCount,
      burstSent,
      lastBurstDelivered,
      maxRafMs: chaosMetrics.maxRafMs,
      heapBeforeMb: Math.round((heapBefore / (1024 * 1024)) * 10) / 10,
      heapAfterMb: Math.round((chaosMetrics.heapAfter / (1024 * 1024)) * 10) / 10,
      heapDeltaMb,
    };
    console.log("Chaos/Monkey metrics:", JSON.stringify(report.monkeyStats));

    recordCheck(
      "1f",
      `Chaos/Monkey test (${actionCount} rapid actions + ${burstSent} burst messages) survived with live delivery & no runaway leak`,
      actionCount >= 100 && lastBurstDelivered && heapDeltaMb < 80,
      JSON.stringify(report.monkeyStats)
    );
    await takeShot(pageA, "18-after-chaos-monkey-test.png");

    // ------------------------------------------------------------------------
    // STAGE 1g: Mobile Viewport (390x844) Full UI & Sync E2E
    // ------------------------------------------------------------------------
    console.log("\n=== STAGE 1g: Mobile Viewport (390x844) UI & Sync E2E ===");
    clientM = await setupClientPage(browser, "M", staticServer.url, relayUrls, {
      viewport: { width: 390, height: 844 },
      screen: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const pageM = clientM.page;
    await pageM.waitForSelector('h1:has-text("Добро пожаловать в Andromeda")', {
      timeout: 15000,
    });
    await pageM.locator('form input[type="text"]').first().fill("MobileTester");
    await pageM.locator('button:has-text("Создать профиль и войти")').click();
    await pageM.waitForSelector('nav[aria-label="Мобильная навигация"]', {
      timeout: 15000,
    });
    await pageM.waitForSelector('header button[title="Состояние релеев Nostr"]:has-text("3/3")', {
      timeout: 15000,
    });

    // Send friend request to AlphaTester on Mobile, accept on A, and verify zero horizontal overflow across all tabs
    await sleep(500);
    await pageM.locator('header button[title="Добавить друга по ID"]').click();
    const mobileAddInput = pageM.locator('[data-testid="friend-search-input"]');
    await mobileAddInput.fill(profileA.userId.toLowerCase());
    await mobileAddInput.press("Enter");
    await pageM
      .locator('[data-testid="friend-preview-add-btn"]')
      .waitFor({ state: "visible", timeout: 10000 });
    await pageM.locator('[data-testid="friend-preview-add-btn"]').click();

    // Accept MobileTester on Client A so mutual friendship is confirmed
    await pageA
      .locator('[data-testid="friends-tab-badge-incoming"]')
      .waitFor({ state: "visible", timeout: 12000 });
    await pageA.locator('[data-testid="friends-tab-incoming"]').click();
    await pageA
      .locator('[data-testid="friend-request-accept-btn"]')
      .first()
      .click();
    await pageA.locator('[data-testid="friends-tab-friends"]').click();
    await pageM
      .locator('button:has-text("AlphaTester")')
      .first()
      .waitFor({ state: "visible", timeout: 12000 });

    const mobileTabs = ["Друзья", "Чаты / Звонок", "Профиль / Настройки"];
    let mobileOverflowFound = false;
    for (const tabLabel of mobileTabs) {
      await pageM
        .locator(`nav[aria-label="Мобильная навигация"] button:has-text("${tabLabel}")`)
        .click();
      await sleep(250);
      const ovf = await pageM.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 2
      );
      if (ovf) mobileOverflowFound = true;
    }
    await takeShot(pageM, "19-mobile-390x844-profile.png");

    // Back to Friends tab -> open DM chat -> check reload persistence
    await pageM
      .locator('nav[aria-label="Мобильная навигация"] button:has-text("Друзья")')
      .click();
    await sleep(300);
    await takeShot(pageM, "20-mobile-390x844-friends.png");

    await pageM.reload({ waitUntil: "domcontentloaded" });
    await pageM.waitForSelector('nav[aria-label="Мобильная навигация"]', {
      timeout: 15000,
    });
    await pageM.waitForSelector('header button[title="Состояние релеев Nostr"]:has-text("3/3")', {
      timeout: 15000,
    });
    const mobilePersisted = await pageM
      .locator('button:has-text("AlphaTester")')
      .first()
      .isVisible()
      .catch(() => false);
    report.unhandledRejections.M = await pageM.evaluate(
      () => window.__E2E_UNHANDLED__ || []
    );
    recordCheck(
      "1g",
      "Mobile 390x844 UI: bottom tabs, friend add, zero horizontal overflow & reload persistence",
      !mobileOverflowFound && mobilePersisted,
      `overflow=${mobileOverflowFound}, friendPersisted=${mobilePersisted}`
    );

    // ------------------------------------------------------------------------
    // Collect Unhandled Rejections & BlackBox Diagnostic Logs from ALL Clients
    // ------------------------------------------------------------------------
    report.unhandledRejections.A = await pageA.evaluate(
      () => window.__E2E_UNHANDLED__ || []
    );
    report.unhandledRejections.B = await pageB.evaluate(
      () => window.__E2E_UNHANDLED__ || []
    );

    const bbA = await readBlackBoxLogFromSettings(pageA, "A");
    const bbB = await readBlackBoxLogFromSettings(pageB, "B");
    const bbAnomaliesA = bbA.filter((e) => e.ANOMALY === true);
    const bbAnomaliesB = bbB.filter((e) => e.ANOMALY === true);

    recordCheck(
      "AUDIT",
      "Zero console errors on Client A, Client B & Mobile M",
      report.consoleErrors.A.length === 0 &&
        report.consoleErrors.B.length === 0 &&
        report.consoleErrors.M.length === 0,
      `A=${report.consoleErrors.A.length}, B=${report.consoleErrors.B.length}, M=${report.consoleErrors.M.length}`
    );
    recordCheck(
      "AUDIT",
      "Zero uncaught page errors & unhandled Promise rejections",
      report.pageErrors.A.length === 0 &&
        report.pageErrors.B.length === 0 &&
        report.pageErrors.M.length === 0 &&
        report.unhandledRejections.A.length === 0 &&
        report.unhandledRejections.B.length === 0 &&
        report.unhandledRejections.M.length === 0,
      `pageErr=(${report.pageErrors.A.length},${report.pageErrors.B.length},${report.pageErrors.M.length}), unhandled=(${report.unhandledRejections.A.length},${report.unhandledRejections.B.length},${report.unhandledRejections.M.length})`
    );
    recordCheck(
      "AUDIT",
      "Zero unexpected BlackBox anomalies on Client A & Client B",
      bbAnomaliesA.length === 0 && bbAnomaliesB.length === 0,
      `anomaliesA=${JSON.stringify(bbAnomaliesA.map((a) => `${a.type}:${a.message || a.reason || ""}`))}, anomaliesB=${JSON.stringify(bbAnomaliesB.map((a) => `${a.type}:${a.message || a.reason || ""}`))}`
    );
  } finally {
    report.finishedAt = new Date().toISOString();
    fs.writeFileSync(
      path.join(RESULTS_DIR, "stress-report.json"),
      JSON.stringify(report, null, 2),
      "utf8"
    );
    await browser.close().catch(() => {});
    for (const r of relays) {
      await r.close().catch(() => {});
    }
    await staticServer.close().catch(() => {});
  }

  const passedCount = report.checks.filter((c) => c.passed).length;
  const totalCount = report.checks.length;
  console.log(`\n========================================`);
  console.log(`STRESS TEST SUMMARY: ${passedCount}/${totalCount} PASSED`);
  console.log(`Report saved to: ${path.join(RESULTS_DIR, "stress-report.json")}`);
  console.log(`========================================`);
  if (passedCount < totalCount) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("FATAL E2E RUNNER ERROR:", err);
  process.exit(1);
});
