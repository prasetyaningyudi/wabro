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

// ── log koneksi ─────────────────────────────────────────────────────────────
// Setiap putus/buka dicatat agar penyebab "logout sendiri" bisa dipastikan
// (kode 401/403/440/500 dsb) tanpa menebak-nebak.
const CONN_LOG_PATH = `${config.dataDir}/wa-connection.log`;
const CONN_LOG_MAX_BYTES = 1024 * 1024;

function logConn(event, detail = {}) {
  const line = [
    new Date().toISOString(),
    event,
    detail.code != null ? `code=${detail.code}` : null,
    detail.kind ? `kind=${detail.kind}` : null,
    detail.attempts != null ? `attempts=${detail.attempts}` : null,
    detail.delayMs != null ? `delay=${detail.delayMs}ms` : null,
    detail.message ? String(detail.message).replace(/\s+/g, ' ') : null
  ]
    .filter(Boolean)
    .join(' | ');
  console.log(`[wa-conn] ${line}`);
  try {
    if (fs.existsSync(CONN_LOG_PATH) && fs.statSync(CONN_LOG_PATH).size > CONN_LOG_MAX_BYTES) {
      fs.renameSync(CONN_LOG_PATH, `${CONN_LOG_PATH}.old`);
    }
    fs.appendFileSync(CONN_LOG_PATH, `${line}\n`);
  } catch {
    // log tidak boleh pernah menjatuhkan koneksi
  }
}

// ── amankan creds.json ──────────────────────────────────────────────────────
// writeData Baileys non-atomik; proses mati saat menulis bisa membuat
// creds.json korup → Baileys diam-diam bikin kredensial baru → dianggap logout.
const CREDS_PATH = `${config.waAuthDir}/creds.json`;
const CREDS_BACKUP_PATH = `${config.waAuthDir}/creds.json.bak`;
let lastCredsBackupAt = 0;

function readCredsJson(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && data.me ? data : null;
  } catch {
    return null;
  }
}

// dipanggil SEBELUM useMultiFileAuthState: creds korup/hilang → pulihkan dari backup
function restoreCredsIfNeeded() {
  if (readCredsJson(CREDS_PATH)) return;
  if (!readCredsJson(CREDS_BACKUP_PATH)) return;
  try {
    fs.writeFileSync(CREDS_PATH, fs.readFileSync(CREDS_BACKUP_PATH)); // salin byte apa adanya
    logConn('creds-restored', { message: 'creds.json korup/hilang, dipulihkan dari backup' });
  } catch (err) {
    logConn('creds-restore-failed', { message: err?.message || err });
  }
}

// salinan atomik (tmp → rename) sesudah saveCreds sukses; throttle 5 detik
function backupCreds() {
  const now = Date.now();
  if (now - lastCredsBackupAt < 5000) return;
  lastCredsBackupAt = now;
  try {
    const raw = fs.readFileSync(CREDS_PATH);
    JSON.parse(raw.toString('utf8')); // hanya backup jika isi valid
    const tmp = `${CREDS_BACKUP_PATH}.tmp`;
    fs.writeFileSync(tmp, raw);
    fs.renameSync(tmp, CREDS_BACKUP_PATH);
  } catch {
    // backup sekunder, kegagalannya tidak mengganggu koneksi
  }
}

// ── klasifikasi kode putus ──────────────────────────────────────────────────
// wipe langsung: sesi sudah pasti mati dari sisi server
const WIPE_NOW_CODES = new Set([
  DisconnectReason.loggedOut, // 401
  DisconnectReason.multideviceMismatch // 411
]);
// wipe hanya kalau terus gagal: masih dicoba ulang dulu dengan creds lama,
// supaya jaringan blip / putus sementara tidak membakar sesi yang masih sehat
const WIPE_AFTER_STREAK_CODES = new Set([
  DisconnectReason.forbidden, // 403
  DisconnectReason.connectionReplaced, // 440
  DisconnectReason.badSession // 500
]);
const FATAL_STREAK_LIMIT = 3;

function classifyClose(code, error) {
  if (WIPE_NOW_CODES.has(code)) return 'wipe';
  if (code === DisconnectReason.badSession && /^WebSocket Error/i.test(error?.message || '')) {
    // 500 juga dipakai Baileys sebagai default error WebSocket generik (jaringan)
    return 'retry';
  }
  if (WIPE_AFTER_STREAK_CODES.has(code)) return 'retry-then-wipe';
  return 'retry';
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
    this.fatalStreak = 0;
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
    logConn('start', { attempts: this.restartAttempts });

    try {
      // pastikan tidak ada socket lama sebelum membuat yang baru
      const old = this.sock;
      if (old) {
        this.sock = null;
        this.destroySock(old);
      }

      restoreCredsIfNeeded();

      let { state, saveCreds } = await useMultiFileAuthState(config.waAuthDir);

      // creds.json sempat tertulis ulang setelah wipe → hapus lagi, paksa jalur QR
      if (this.expectFresh && state.creds.me) {
        this.wipeAuth();
        ({ state, saveCreds } = await useMultiFileAuthState(config.waAuthDir));
      }
      this.expectFresh = false;
      this.wiping = false;

      // seed backup sekali saat boot, untuk jaga-jaga sebelum creds.update pertama
      if (state.creds.me) backupCreds();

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
        saveCreds()
          .then(() => backupCreds())
          .catch(() => {});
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
          const wasQr = this.status === 'qr';
          this.restartAttempts = 0;
          this.fatalStreak = 0;
          this.qr = dataUrl;
          this.setStatus('qr');
          if (!wasQr) logConn('qr-ready', { message: 'menunggu scan' });
        }

        if (connection === 'open') {
          this.restartAttempts = 0;
          this.fatalStreak = 0;
          this.me = sock.user
            ? { id: sock.user.id?.split(':')[0] || '', name: sock.user.name || '' }
            : null;
          this.setStatus('connected');
          logConn('open', { message: this.me ? `${this.me.id} ${this.me.name}`.trim() : '' });
        }

        if (connection === 'close') {
          this.sock = null;
          const err = lastDisconnect?.error;
          const code = err?.output?.statusCode;
          const kind = classifyClose(code, err);

          logConn('close', {
            code,
            kind,
            attempts: this.restartAttempts,
            message: err?.message || ''
          });

          if (this.stopped) {
            this.me = null;
            this.qr = null;
            this.setStatus('disconnected');
            return;
          }

          // 405 = versi WA Web kedaluwarsa → ambil versi terbaru untuk percobaan berikutnya
          if (code === 405) invalidateWaVersion();

          if (kind === 'wipe') {
            // sesi sudah tidak berlaku → hapus, mulai segar supaya QR pairing muncul
            logConn('wipe', { code, message: 'kode fatal, sesi dihapus' });
            this.me = null;
            this.qr = null;
            this.wipeAuth();
            this.restartAttempts = 0;
            this.fatalStreak = 0;
            this.setStatus('connecting');
            this.scheduleRestart(0);
            return;
          }

          this.restartAttempts += 1;
          if (kind === 'retry-then-wipe') this.fatalStreak += 1;

          if (this.fatalStreak >= FATAL_STREAK_LIMIT) {
            // menolak terus dengan creds lama (403/440/500) → sesi memang bermasalah
            logConn('wipe', { code, message: `ditolak ${this.fatalStreak}x berturut-turut, sesi dihapus` });
            this.me = null;
            this.qr = null;
            this.wipeAuth();
            this.restartAttempts = 0;
            this.fatalStreak = 0;
            this.setStatus('connecting');
            this.scheduleRestart(0);
            return;
          }

          if (this.restartAttempts >= MAX_RESTART_ATTEMPTS) {
            // gagal terus-menerus: berhenti dulu (sesi TIDAK dihapus), coba lagi pelan tiap 60 detik
            this.restartAttempts = 0;
            this.setStatus('disconnected');
            logConn('slow-retry', { code, delayMs: SLOW_RETRY_MS });
            this.scheduleRestart(SLOW_RETRY_MS);
            return;
          }

          const delay = Math.min(30000, 1000 * 2 ** Math.min(this.restartAttempts, 5));
          logConn('retry', { code, delayMs: delay, attempts: this.restartAttempts });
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
      logConn('start-error', { message: err?.message || err, attempts: this.restartAttempts });
      waEvents.emit('error', err);
      // selalu jadwalkan ulang: server tidak boleh pernah diam di "Terputus" tanpa QR
      if (!this.stopped) {
        this.restartAttempts += 1;
        if (this.restartAttempts >= MAX_RESTART_ATTEMPTS) {
          this.restartAttempts = 0;
          this.setStatus('disconnected');
          logConn('slow-retry', { delayMs: SLOW_RETRY_MS, message: 'gagal start berulang' });
          this.scheduleRestart(SLOW_RETRY_MS);
        } else {
          const delay = Math.min(30000, 1000 * 2 ** Math.min(this.restartAttempts, 5));
          this.setStatus('connecting');
          logConn('retry', { delayMs: delay, attempts: this.restartAttempts, message: 'ulang setelah start gagal' });
          this.scheduleRestart(delay);
        }
      } else {
        this.setStatus('disconnected');
      }
    } finally {
      this.starting = false;
    }
  }

  // dipakai tombol "Muat ulang QR": selalu bikin socket baru TANPA menghapus sesi.
  // Sesi hanya dihapus lewat resetSession() (tombol "Reset sesi") atau jalur fatal.
  async restart() {
    if (this.status === 'connected') return this.snapshot();
    this.cancelReconnect();
    this.restartAttempts = 0;
    this.fatalStreak = 0;
    this.setStatus('disconnected');
    logConn('manual-restart', { message: 'tanpa wipe' });
    await this.start();
    return this.snapshot();
  }

  // hapus sesi total lalu mulai segar → QR pairing baru
  async resetSession() {
    this.cancelReconnect();
    this.restartAttempts = 0;
    this.fatalStreak = 0;
    logConn('manual-reset', { message: 'wipe sesi oleh user' });
    const sock = this.sock;
    this.sock = null;
    if (sock) this.destroySock(sock); // lepas listener dulu agar close event tidak memicu jalur fatal
    this.wipeAuth();
    this.me = null;
    this.qr = null;
    this.setStatus('disconnected');
    await this.start();
    return this.snapshot();
  }

  async logout() {
    logConn('manual-logout', { message: 'dipanggil dari panel' });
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
