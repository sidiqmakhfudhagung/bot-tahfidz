process.on('unhandledRejection', (reason) => {
    console.error('[UNHANDLED REJECTION]', reason);
});

process.on('uncaughtException', (err) => {
    console.error('[UNCAUGHT EXCEPTION]', err);
});

const baileys = require('@whiskeysockets/baileys');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion
} = baileys;
const express = require('express');
const pino = require('pino');
const cron = require('node-cron');
const fs = require('fs');
const QRCode = require('qrcode');
const { useSupabaseAuthState } = require('./supabaseAuth');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY;
const SUPABASE_SESSION_ID = process.env.SUPABASE_SESSION_ID || 'bot_tahfidz';
const USE_SUPABASE = Boolean(SUPABASE_URL && SUPABASE_KEY);
const AUTH_MODE_LABEL = USE_SUPABASE ? 'Supabase' : 'Lokal (sesi_bot_tahfidz)';
const LOCAL_AUTH_DIR = 'sesi_bot_tahfidz';
const SALURAN_INVITE_CODE = process.env.SALURAN_INVITE_CODE || '0029Vatbsqp7j6g5UpMDTQ3v';
let saluranJid = process.env.SALURAN_JID || '';
let saluranNama = '';

const app = express();
const port = process.env.PORT || 3000;
let qrCodeData = '';
let qrDataUrl = '';
let qrUpdatedAt = 0;
let isConnected = false;
let statusTerakhir = 'Sedang menyambungkan ke WhatsApp...';
let sock = null;
let isStarting = false;
let reconnectTimer = null;
let jadwalAktif = false;

// Version tracking to eliminate the WhatsApp 405 stale-CDN flip-flop loop
let cachedGoodVersion = null;
let lastUsedVersion = null;
const rejectedVersions = new Set();

function noCache(res) {
    res.set({
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0',
        'Surrogate-Control': 'no-store'
    });
}

function clearQrState() {
    qrCodeData = '';
    qrDataUrl = '';
    qrUpdatedAt = 0;
}

function compareVersions(a, b) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const diff = (a[i] || 0) - (b[i] || 0);
        if (diff !== 0) return diff;
    }
    return 0;
}

app.get('/ping', (req, res) => {
    noCache(res);
    res.status(200).type('text/plain').send('OK');
});

app.get('/qr-status', (req, res) => {
    noCache(res);
    const qrAgeSec = qrUpdatedAt ? Math.max(0, Math.floor((Date.now() - qrUpdatedAt) / 1000)) : null;
    res.json({
        isConnected,
        hasQr: Boolean(qrDataUrl),
        qrDataUrl,
        qrAgeSec,
        statusTerakhir,
        authMode: AUTH_MODE_LABEL,
        saluranJid,
        saluranNama
    });
});

app.post('/reset-qr', (req, res) => {
    noCache(res);
    if (isConnected) {
        return res.json({ ok: true, message: 'Bot sudah terhubung.' });
    }
    clearQrState();
    isConnected = false;
    statusTerakhir = 'Meminta QR Code baru...';
    if (sock) {
        try {
            sock.ev.removeAllListeners();
            sock.end?.(new Error('Manual QR reset'));
        } catch (err) {
            console.error('Gagal menutup socket lama saat reset QR:', err.message);
        }
        sock = null;
    }
    scheduleReconnect(500);
    res.json({ ok: true, message: 'Sedang membuat QR Code baru...' });
});

app.get('/', (req, res) => {
    noCache(res);
    res.send(`<!DOCTYPE html>
<html lang="id">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Bot WhatsApp Tahfidz</title>
    <style>
        body { text-align: center; padding: 40px 20px; font-family: Arial, sans-serif; background: #f0f2f5; margin: 0; }
        .card { max-width: 420px; margin: 0 auto; padding: 28px; background: #fff; border-radius: 12px; box-shadow: 0 4px 12px rgba(0,0,0,0.08); }
        h2 { margin-top: 0; }
        .green { color: #2e7d32; }
        .teal { color: #075e54; }
        .amber { color: #d97706; }
        .qr-box { margin: 16px auto; padding: 12px; background: #fff; border: 1px solid #e5e7eb; display: inline-block; border-radius: 10px; }
        .qr-box img { width: 280px; height: 280px; display: block; }
        .btn { display: inline-block; padding: 10px 20px; background: #075e54; color: #fff; text-decoration: none; border-radius: 6px; border: none; font-size: 14px; cursor: pointer; margin-top: 10px; }
        .btn:hover { background: #064e46; }
        .btn-outline { background: #fff; color: #075e54; border: 1px solid #075e54; }
        .meta { color: #555; font-size: 13px; margin-top: 12px; }
        .age { font-size: 13px; color: #374151; margin-top: 6px; }
    </style>
</head>
<body>
    <div class="card" id="app">
        <h2 class="amber">Memuat status bot...</h2>
        <p class="meta">Penyimpanan Sesi: <strong>${AUTH_MODE_LABEL}</strong></p>
    </div>
    <script>
        let lastQr = '';
        async function refreshStatus() {
            try {
                const res = await fetch('/qr-status', { cache: 'no-store' });
                const data = await res.json();
                const el = document.getElementById('app');

                if (data.isConnected) {
                    lastQr = '';
                    const saluranInfo = data.saluranJid
                        ? '<p class="meta">Saluran WA: <strong>' + (data.saluranNama || 'Terhubung') + '</strong><br><code>' + data.saluranJid + '</code></p>'
                        : '<p class="meta">Saluran WA: belum terdeteksi</p>';
                    el.innerHTML =
                        '<h2 class="green">Alhamdulillah! Bot Aktif dan Jadwal Berjalan.</h2>' +
                        '<p class="meta">Penyimpanan Sesi: <strong>' + data.authMode + '</strong></p>' +
                        saluranInfo +
                        '<a class="btn" href="/cek-id">Cek Daftar ID Grup &amp; Komunitas</a>';
                    return;
                }

                if (data.hasQr && data.qrDataUrl) {
                    const ageText = data.qrAgeSec !== null ? 'Umur QR: ' + data.qrAgeSec + ' detik (auto-update setiap 2 detik)' : '';
                    if (lastQr !== data.qrDataUrl) {
                        lastQr = data.qrDataUrl;
                        el.innerHTML =
                            '<h2 class="teal">Tautkan Bot WhatsApp Tahfidz</h2>' +
                            '<p>Scan QR Code ini lewat <strong>WhatsApp &gt; Perangkat Tertaut</strong></p>' +
                            '<div class="qr-box"><img id="qr-img" src="' + data.qrDataUrl + '" alt="QR Code" /></div>' +
                            '<p class="age" id="qr-age">' + ageText + '</p>' +
                            '<button class="btn btn-outline" onclick="mintaQrBaru()">Minta QR Baru</button>' +
                            '<p class="meta">Penyimpanan Sesi: <strong>' + data.authMode + '</strong></p>';
                    } else {
                        const ageEl = document.getElementById('qr-age');
                        if (ageEl) ageEl.textContent = ageText;
                    }
                    return;
                }

                lastQr = '';
                el.innerHTML =
                    '<h2 class="amber">Bot Belum Terhubung</h2>' +
                    '<p>' + data.statusTerakhir + '</p>' +
                    '<button class="btn btn-outline" onclick="mintaQrBaru()">Minta QR Baru</button>' +
                    '<p class="meta">Penyimpanan Sesi: <strong>' + data.authMode + '</strong></p>' +
                    '<p class="meta">Status diperbarui otomatis setiap 2 detik...</p>';
            } catch (e) {
                console.error(e);
            }
        }

        async function mintaQrBaru() {
            try {
                lastQr = '';
                await fetch('/reset-qr', { method: 'POST', cache: 'no-store' });
                setTimeout(refreshStatus, 800);
            } catch (e) {
                console.error(e);
            }
        }

        refreshStatus();
        setInterval(refreshStatus, 2000);
    </script>
</body>
</html>`);
});

app.get('/cek-id', async (req, res) => {
    noCache(res);
    if (!sock || !isConnected) return res.send('Bot belum terhubung ke WhatsApp, silakan scan QR dulu di halaman utama.');
    try {
        const groups = await sock.groupFetchAllParticipating();
        let html = '<h2 style="font-family: Arial;">Daftar ID Grup & Komunitas Asli:</h2><ul style="font-family: Arial; line-height: 1.8;">';
        for (const id in groups) {
            html += `<li><strong>${groups[id].subject}</strong> <br> ID: <code style="background:#eee; padding:2px 5px;">${id}</code></li>`;
        }
        html += '</ul>';
        const idSaluran = await resolveSaluranJid();
        html += '<h3 style="font-family: Arial;">Saluran WhatsApp:</h3>';
        if (idSaluran) {
            html += `<p style="font-family: Arial;"><strong>${saluranNama || '(tanpa nama)'}</strong><br>ID: <code style="background:#eee; padding:2px 5px;">${idSaluran}</code></p>`;
        } else {
            html += '<p style="font-family: Arial; color: #b45309;">Belum terdeteksi.</p>';
        }
        res.send(html);
    } catch (error) {
        res.send('Gagal mengambil data grup: ' + error.message);
    }
});

app.listen(port, () => console.log(`Web server menyala di port ${port} | Auth: ${AUTH_MODE_LABEL}`));

// DAFTAR GRUP & NOMOR PRIBADI (Saluran WA ditambahkan otomatis lewat resolveSaluranJid)
const daftarGrup = [
    '120363321025180915@g.us',        // Official Motivasi Tahfidz Qur'an
    '6285643845104-1587311543@g.us',  // Grup ID (dari web)
    '120363164769501166@g.us',        // Tahfidz dan Tahsin Online Akhwat
    '120363163623228409@g.us',        // Tahfidz dan Tahsin Online Ikhwan
    '62881023405935-1598531632@g.us', // Kelas Tahsin Online Akhwat Gratis
    '62881023405935-1601532896@g.us', // Kelas Tahfidz & Tahsin Tilawah 30 Juz Online Gratis
    '120363085718653344@g.us',        // Motivasi Tahfidz Quran Ikhwan
    '120363044211428304@g.us',        // Motivasi Tahfidz Qur'an Akhwat
    '120363324492590636@g.us',        // Official Motivasi Tahfidz Qur'an (2)
    '6285169705472@s.whatsapp.net'    // Nomor Pribadi Bapak
];

async function resolveSaluranJid() {
    if (saluranJid && saluranJid.endsWith('@newsletter')) {
        return saluranJid;
    }
    if (!sock || !isConnected || !SALURAN_INVITE_CODE) {
        return '';
    }
    try {
        const meta = await sock.newsletterMetadata('invite', SALURAN_INVITE_CODE);
        const id = meta?.id || '';
        if (id && id.endsWith('@newsletter')) {
            saluranJid = id;
            saluranNama = meta?.thread_metadata?.name?.text || meta?.name || '';
            console.log(`[SALURAN] Terdeteksi: ${saluranNama || '(tanpa nama)'} | ID: ${saluranJid}`);
            return saluranJid;
        }
        console.log('[SALURAN] Metadata saluran tidak mengembalikan ID @newsletter.');
        return '';
    } catch (err) {
        console.error('[SALURAN] Gagal mengambil metadata saluran:', err.message || err);
        return '';
    }
}

const jeda = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function hitungSelisihHariJakarta(tanggalMulaiStr, dateObj = new Date()) {
    const hariIniStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(dateObj);
    const [my, mm, md] = tanggalMulaiStr.split('-').map(Number);
    const [hy, hm, hd] = hariIniStr.split('-').map(Number);
    const mulaiUtc = Date.UTC(my, mm - 1, md);
    const hariIniUtc = Date.UTC(hy, hm - 1, hd);
    const selisihHari = Math.floor((hariIniUtc - mulaiUtc) / 86400000);
    return selisihHari < 0 ? 0 : selisihHari;
}

function ambilMateriSatuSatu(filePath) {
    try {
        if (!fs.existsSync(filePath)) return null;
        const raw = fs.readFileSync(filePath, 'utf8');
        const data = JSON.parse(raw);

        if (Array.isArray(data)) {
            if (data.length === 0) return null;
            const selisihHari = hitungSelisihHariJakarta('2026-11-09');
            const index = selisihHari % data.length;
            const item = data[index];
            if (typeof item === 'string') return item;
            if (typeof item === 'object') {
                return item.materi || item.quote || item.teks || item.isi || JSON.stringify(item, null, 2);
            }
            return String(item);
        }
        return typeof data === 'string' ? data : JSON.stringify(data, null, 2);
    } catch (err) {
        console.error(`Gagal membaca ${filePath}:`, err.message);
        return null;
    }
}

function scheduleReconnect(delayMs) {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
    }
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startBot();
    }, delayMs);
}

async function ambilVersiWaTerbaru() {
    if (cachedGoodVersion && !rejectedVersions.has(cachedGoodVersion.join('.'))) {
        console.log('Menggunakan versi WhatsApp Web (cached):', cachedGoodVersion.join('.'));
        return cachedGoodVersion;
    }

    const candidates = [];

    if (typeof baileys.fetchLatestWaWebVersion === 'function') {
        try {
            const latest = await baileys.fetchLatestWaWebVersion({});
            if (latest?.version) candidates.push({ source: 'WaWeb', version: latest.version });
        } catch (err) {
            console.log('Gagal fetchLatestWaWebVersion:', err.message);
        }
    }

    try {
        const latest = await fetchLatestBaileysVersion();
        if (latest?.version) candidates.push({ source: 'Baileys', version: latest.version });
    } catch (err) {
        console.log('Gagal fetchLatestBaileysVersion:', err.message);
    }

    // Filter out versions that already failed with 405, then pick the highest version
    const allowed = candidates.filter(c => !rejectedVersions.has(c.version.join('.')));
    const pool = allowed.length > 0 ? allowed : candidates;

    if (pool.length > 0) {
        pool.sort((a, b) => compareVersions(b.version, a.version));
        const chosen = pool[0];
        // If even the highest returned version was already rejected with 405, fall back to known recent good version
        if (rejectedVersions.has(chosen.version.join('.')) && !rejectedVersions.has('2.3000.1060778891')) {
            const fallback = [2, 3000, 1060778891];
            console.log('Versi dari CDN sudah ditolak 405, pakai fallback:', fallback.join('.'));
            return fallback;
        }
        console.log(`Menggunakan versi WhatsApp Web (${chosen.source}):`, chosen.version.join('.'));
        return chosen.version;
    }

    return undefined;
}

async function startBot() {
    if (isStarting) return;
    isStarting = true;

    try {
        if (sock) {
            try {
                sock.ev.removeAllListeners();
            } catch (err) {
                console.error('Gagal membersihkan listener socket lama:', err.message);
            }
            sock = null;
        }

        let state;
        let saveCreds;
        let clearState;

        if (USE_SUPABASE) {
            const supabaseAuth = await useSupabaseAuthState(SUPABASE_URL, SUPABASE_KEY, SUPABASE_SESSION_ID);
            state = supabaseAuth.state;
            saveCreds = supabaseAuth.saveCreds;
            clearState = supabaseAuth.clearState;
        } else {
            const localAuth = await useMultiFileAuthState(LOCAL_AUTH_DIR);
            state = localAuth.state;
            saveCreds = localAuth.saveCreds;
            clearState = async () => {
                fs.rmSync(LOCAL_AUTH_DIR, { recursive: true, force: true });
            };
        }

        const version = await ambilVersiWaTerbaru();
        lastUsedVersion = version;

        const browserConfig = baileys.Browsers?.ubuntu
            ? baileys.Browsers.ubuntu('Chrome')
            : ['Ubuntu', 'Chrome', '20.0.04'];

        const currentSock = makeWASocket({
            ...(version ? { version } : {}),
            auth: state,
            printQRInTerminal: false,
            logger: pino({ level: 'silent' }),
            browser: browserConfig,
            markOnlineOnConnect: false,
            syncFullHistory: false,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 30000
        });
        sock = currentSock;

        currentSock.ev.on('connection.update', async (update) => {
            if (currentSock !== sock) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                if (lastUsedVersion) {
                    cachedGoodVersion = lastUsedVersion;
                }
                qrCodeData = qr;
                isConnected = false;
                try {
                    qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
                    qrUpdatedAt = Date.now();
                    statusTerakhir = 'QR Code siap di-scan.';
                    console.log('QR Code baru tersedia di web!');
                } catch (err) {
                    console.error('Gagal membuat gambar QR:', err.message);
                }
            }

            if (connection === 'close') {
                isConnected = false;
                clearQrState();
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const alasan = lastDisconnect?.error?.message || 'Tidak diketahui';
                statusTerakhir = `Koneksi terputus (kode: ${statusCode || '-'}, alasan: ${alasan}). Menyambung ulang...`;
                console.log(`Koneksi terputus | Kode: ${statusCode} | Alasan: ${alasan}`);

                if (statusCode === DisconnectReason.loggedOut) {
                    console.log('Sesi logout (401). Menghapus sesi lama agar muncul QR baru...');
                    await clearState();
                    scheduleReconnect(3000);
                } else if (statusCode === DisconnectReason.connectionReplaced) {
                    console.log('Koneksi digantikan sesi lain (440). Menunggu 30 detik sebelum menyambung ulang...');
                    scheduleReconnect(30000);
                } else if (statusCode === 405) {
                    if (lastUsedVersion) {
                        const rejectedKey = lastUsedVersion.join('.');
                        rejectedVersions.add(rejectedKey);
                        console.log(`Versi ${rejectedKey} ditolak (405), dimasukkan ke daftar skip.`);
                    }
                    cachedGoodVersion = null;
                    console.log('Mencoba versi WhatsApp Web lain dalam 2 detik...');
                    scheduleReconnect(2000);
                } else {
                    console.log('Menyambung ulang dalam 5 detik...');
                    scheduleReconnect(5000);
                }
            } else if (connection === 'open') {
                if (lastUsedVersion) {
                    cachedGoodVersion = lastUsedVersion;
                }
                clearQrState();
                isConnected = true;
                statusTerakhir = 'Terhubung ke WhatsApp.';
                console.log('Bot Terhubung ke WhatsApp!');
                resolveSaluranJid().catch(() => {});
                if (!jadwalAktif) {
                    console.log('Menyiapkan alarm jadwal otomatis...');
                    mulaiJadwal();
                    jadwalAktif = true;
                }
            }
        });

        currentSock.ev.on('creds.update', saveCreds);
    } catch (err) {
        isConnected = false;
        clearQrState();
        statusTerakhir = `Gagal inisialisasi bot: ${err.message}. Mencoba lagi dalam 10 detik...`;
        console.error('[START BOT ERROR]', err.message || err);
        scheduleReconnect(10000);
    } finally {
        isStarting = false;
    }
}

async function tungguKoneksiSiap(maxWaitMs = 120000) {
    const batas = Date.now() + maxWaitMs;
    while (Date.now() < batas) {
        if (isConnected && sock) return true;
        console.log('Menunggu koneksi WhatsApp siap...');
        await jeda(5000);
    }
    return isConnected && Boolean(sock);
}

// Fungsi untuk mengirim pesan ke grup, nomor pribadi, dan Saluran WA (@newsletter)
async function kirimPesanAman(target, teks) {
    try {
        if (!sock || !isConnected) {
            console.log(`[SKIP] Bot belum terhubung saat mengirim ke: ${target}`);
            return;
        }
        await sock.sendMessage(target, { text: teks });
        console.log(`[SUKSES] Terkirim ke: ${target}`);
    } catch (err) {
        console.error(`[GAGAL] Target: ${target} | Alasan:`, err.message || err);
    }
}

async function kumpulkanTargetPengiriman() {
    const targets = [...daftarGrup];
    const idSaluran = await resolveSaluranJid();
    if (idSaluran && !targets.includes(idSaluran)) {
        targets.push(idSaluran);
    }
    return targets;
}

function mulaiJadwal() {
    // JADWAL PAGI: 05:30 WIB
    cron.schedule('30 5 * * *', async () => {
        console.log('Menyiarkan materi pagi...');
        const siap = await tungguKoneksiSiap();
        if (!siap) {
            return console.log('[GAGAL] Materi pagi dilewati karena WhatsApp tidak terhubung.');
        }
        const isiMateri = ambilMateriSatuSatu('./materi_pagi.json');
        if (!isiMateri) return console.log('Materi pagi kosong.');
        const pesanPagi = `*Bismillah, Materi Pagi Tahfidz:*\n\n${isiMateri}`;
        const targets = await kumpulkanTargetPengiriman();

        for (const target of targets) {
            await kirimPesanAman(target, pesanPagi);
            await jeda(3000);
        }
        console.log('Selesai kirim materi pagi!');
    }, { timezone: "Asia/Jakarta" });

    // JADWAL MALAM: 19:30 WIB
    cron.schedule('30 19 * * *', async () => {
        console.log('Menyiarkan refleksi malam...');
        const siap = await tungguKoneksiSiap();
        if (!siap) {
            return console.log('[GAGAL] Refleksi malam dilewati karena WhatsApp tidak terhubung.');
        }
        const isiQuote = ambilMateriSatuSatu('./quote_malam.json');
        if (!isiQuote) return console.log('Refleksi malam kosong.');
        const pesanMalam = `*Refleksi Malam Tahfidz:*\n\n${isiQuote}`;
        const targets = await kumpulkanTargetPengiriman();

        for (const target of targets) {
            await kirimPesanAman(target, pesanMalam);
            await jeda(3000);
        }
        console.log('Selesai kirim refleksi malam!');
    }, { timezone: "Asia/Jakarta" });
}

startBot();
