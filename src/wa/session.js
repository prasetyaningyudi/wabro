import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import makeWASocket, {
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  Browsers,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { config } from '../config.js';

const logger = pino({ level: 'silent' });

export const waEvents = new EventEmitter();
waEvents.setMaxListeners(100);
// listener default: EventEmitter 'error' tanpa listener akan MELEMPAR error (bisa crash proses)
waEvents.on('error', (err) => console.error('waEvents:', err?.message || err));

const sentMessages = new Map();
const SENT_MESSAGES_LIMIT = 5000;
const SEND_TIMEOUT_MS = Number(process.env.WA_SEND_TIMEOUT_MS) || 60000;
const MAX_RESTART_ATTEMPTS = Number(process.env.WA_MAX_RESTART_ATTEMPTS) || 10;
const SLOW_RETRY_MS = 60000;

// versi WA Web yang terbukti bisa pairing (fallback kalau fetch gagal);
// versi bawaan Baileys yang sudah kedaluwarsa membuat server WA menolak dengan 405
const FALLBACK_WA_VERSION = [2, 3000, 1056633114];
const VERSION_TTL_MS = 6 * 60 * 60 * 1000;
let versionCache = { version: null, at: 0 };

async function resolveWaVersion() {
  if (versionCache.version && Date.now() - versionCache.at < VERSION_TTL_MS) {
    return versionCache.version;
  }
  let version = null;
  try {
    const latest = await fetchLatestWaWebVersion();
    if (latest.isLatest) version = latest.version;
  } catch { /* lanjut ke fallback */ }
  if (!version) {
    try {
      const fromRepo = await fetchLatestBaileysVersion();
      if (fromRepo.isLatest) version = fromRepo.version;
    } catch { /* lanjut ke fallback */ }
  }
  if (!version) version = FALLBACK_WA_VERSION;
  versionCache = { version, at: Date.now() };
  return version;
}

function invalidateWaVersion() {
  versionCache = { version: null, at: 0 };
}

// kode putus yang menandakan sesi/akun sudah tidak berlaku → harus pairing ulang (QR baru)
const FATAL_DISCONNECT_CODES = new Set([
  DisconnectReason.loggedOut, // 401
  DisconnectReason.forbidden, // 403
  DisconnectReason.multideviceMismatch, // 411
  DisconnectReason.connectionReplaced, // 440
  DisconnectReason.badSession // 500
]);

function isFatalClose(code, error) {
  if (code === DisconnectReason.badSession) {
    // 500 juga dipakai Baileys sebagai default error WebSocket generik
    // (kode jaringan acak) → hanya fatal jika memang dari server, bukan error WS
    return !/^WebSocket Error/i.test(error?.message || '');
  }
  return FATAL_DISCONNECT_CODES.has(code);
}

function rememberMessage(id, message) {
  if (!id || !message) return;
  if (sentMessages.size >= SENT_MESSAGES_LIMIT) {
    const oldest = sentMessages.keys().next().value;
    sentMessages.delete(oldest);
  }
  sentMessages.set(id, message);
}

class WaSession extends EventEmitter {
  constructor() {
    super();
    this.sock = null;
    this.status = 'disconnected';
    this.qr = null;
    this.me = null;
    this.starting = false;
    this.stopped = false;
    this.restartAttempts = 0;
    this.reconnectTimer = null;
    this.wiping = false;
    this.expectFresh = false;
    this._queue = Promise.resolve();
  }

  snapshot() {
    return { status: this.status, qr: this.qr, me: this.me };
  }

  setStatus(status, extra = {}) {
    this.status = status;
    if (!('qr' in extra)) this.qr = status === 'qr' ? this.qr : null;
    const snap = { ...this.snapshot(), ...extra };
    waEvents.emit('status', snap);
    this.emit('status', snap);
  }

  wipeAuth() {
    // blokir saveCreds dari socket lama agar creds.json tidak "hidup lagi" setelah dihapus
    this.wiping = true;
    this.expectFresh = true;
    fs.rmSync(config.waAuthDir, { recursive: true, force: true });
    fs.mkdirSync(config.waAuthDir, { recursive: true });
  }

  cancelReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  scheduleRestart(delay) {
    this.cancelReconnect();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // lewati jika sudah ada socket aktif (mis. user sudah restart manual)
      if (!this.stopped && !this.sock && !this.starting) this.start().catch(() => {});
    }, delay);
  }

  destroySock(sock) {
    if (!sock) return;
    try { sock.ev.removeAllListeners('connection.update'); } catch { /* abaikan */ }
    try { sock.ev.removeAllListeners('creds.update'); } catch { /* abaikan */ }
    try { sock.end(); } catch { /* abaikan */ }
    try { sock.ws?.close(); } catch { /* abaikan */ }
  }

  start() {
    // serialkan start agar tidak pernah ada dua socket hidup bersamaan
    this._queue = this._queue.catch(() => {}).then(() => this._doStart());
    return this._queue;
  }

  async _doStart() {
    if (this.starting || this.status === 'connected') return;
    this.starting = true;
    this.stopped = false;

    try {
      // pastikan tidak ada socket lama sebelum membuat yang baru
      const old = this.sock;
      if (old) {
        this.sock = null;
        this.destroySock(old);
      }

      let { state, saveCreds } = await useMultiFileAuthState(config.waAuthDir);

      // creds.json sempat tertulis ulang setelah wipe → hapus lagi, paksa jalur QR
      if (this.expectFresh && state.creds.me) {
        this.wipeAuth();
        ({ state, saveCreds } = await useMultiFileAuthState(config.waAuthDir));
      }
      this.expectFresh = false;
      this.wiping = false;

      const version = await resolveWaVersion();

      const sock = makeWASocket({
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        logger,
        browser: Browsers.ubuntu('Chrome'),
        version,
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: false,
        getMessage: async (key) => sentMessages.get(key.id) || undefined
      });
      this.sock = sock;
      this.setStatus('connecting');

      sock.ev.on('creds.update', () => {
        // abaikan jika sudah ada socket lain, atau sedang wipe auth
        if (this.wiping || this.sock !== sock) return;
        saveCreds().catch(() => {});
      });

      sock.ev.on('connection.update', async (update) => {
        // abaikan event dari socket yang sudah bukan milik aktif
        if (this.sock !== sock) return;
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          let dataUrl = null;
          try {
            dataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
          } catch {
            dataUrl = null;
          }
          if (this.sock !== sock) return; // socket berganti saat proses async
          this.restartAttempts = 0;
          this.qr = dataUrl;
          this.setStatus('qr');
        }

        if (connection === 'open') {
          this.restartAttempts = 0;
          this.me = sock.user
            ? { id: sock.user.id?.split(':')[0] || '', name: sock.user.name || '' }
            : null;
          this.setStatus('connected');
        }

        if (connection === 'close') {
          this.sock = null;
          const err = lastDisconnect?.error;
          const code = err?.output?.statusCode;

          if (this.stopped) {
            this.me = null;
            this.qr = null;
            this.setStatus('disconnected');
            return;
          }

          // 405 = versi WA Web kedaluwarsa → ambil versi terbaru untuk percobaan berikutnya
          if (code === 405) invalidateWaVersion();

          if (isFatalClose(code, err)) {
            // sesi sudah tidak berlaku → hapus, mulai segar supaya QR pairing muncul
            this.me = null;
            this.qr = null;
            this.wipeAuth();
            this.restartAttempts = 0;
            this.setStatus('connecting');
            this.scheduleRestart(0);
            return;
          }

          this.restartAttempts += 1;
          if (this.restartAttempts >= MAX_RESTART_ATTEMPTS) {
            // gagal terus-menerus: berhenti dulu (sesi TIDAK dihapus), coba lagi pelan tiap 60 detik
            this.restartAttempts = 0;
            this.setStatus('disconnected');
            this.scheduleRestart(SLOW_RETRY_MS);
            return;
          }

          const delay = Math.min(30000, 1000 * 2 ** Math.min(this.restartAttempts, 5));
          this.setStatus('connecting');
          this.scheduleRestart(delay);
        }
      });

      sock.ev.on('messages.update', (updates) => {
        for (const update of updates) {
          const status = update.update?.status;
          if (status == null || !update.key?.id) continue;
          waEvents.emit('message-status', {
            id: update.key.id,
            jid: update.key.remoteJid,
            status
          });
        }
      });
    } catch (err) {
      this.setStatus('disconnected');
      waEvents.emit('error', err);
    } finally {
      this.starting = false;
    }
  }

  // dipakai tombol "Muat ulang QR": selalu bikin socket baru;
  // hapus sesi (wipe) hanya jika sudah gagal berkali-kali / menyerah — supaya
  // sesi sehat tidak hilang cuma karena jaringan sedang blip
  async restart() {
    if (this.status === 'connected') return this.snapshot();
    this.cancelReconnect();
    const shouldWipe = this.status === 'disconnected' || this.restartAttempts >= 3;
    if (shouldWipe) {
      this.wipeAuth();
      this.me = null;
      this.qr = null;
    }
    this.restartAttempts = 0;
    this.setStatus('disconnected');
    await this.start();
    return this.snapshot();
  }

  async logout() {
    this.stopped = true;
    this.cancelReconnect();
    const sock = this.sock;
    this.sock = null;
    if (sock) {
      try {
        await sock.logout();
      } catch {
        // logout gagal diabaikan, auth tetap dihapus
      }
      this.destroySock(sock);
    }
    this.me = null;
    this.qr = null;
    this.wipeAuth();
    this.setStatus('disconnected');
    this.stopped = false;
  }

  async send(jid, content) {
    if (!this.sock || this.status !== 'connected') throw new Error('WhatsApp belum terhubung');
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout ${SEND_TIMEOUT_MS}ms mengirim pesan`)), SEND_TIMEOUT_MS);
    });
    const sending = this.sock.sendMessage(jid, content);
    try {
      const res = await Promise.race([sending, timeout]);
      if (res?.key?.id) rememberMessage(res.key.id, res.message);
      return res;
    } finally {
      clearTimeout(timer);
      sending.then(() => {}, () => {}); // kalah race: penyelesaian telat tidak boleh jadi unhandled rejection
    }
  }
}

export const waSession = new WaSession();
