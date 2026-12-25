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
const { useSupabaseAuthState } = require('./supabaseAuth');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY;
const SUPABASE_SESSION_ID = process.env.SUPABASE_SESSION_ID || 'bot_tahfidz';
const USE_SUPABASE = Boolean(SUPABASE_URL && SUPABASE_KEY);
const AUTH_MODE_LABEL = USE_SUPABASE ? 'Supabase' : 'Lokal (sesi_bot_tahfidz)';
const LOCAL_AUTH_DIR = 'sesi_bot_tahfidz';

const app = express();
const port = process.env.PORT || 3000;
let qrCodeData = '';
let isConnected = false;
let statusTerakhir = 'Sedang menyambungkan ke WhatsApp...';
let sock = null;
let isStarting = false;
let reconnectTimer = null;
let jadwalAktif = false;

app.get('/ping', (req, res) => {
    res.status(200).type('text/plain').send('OK');
});

app.get('/', (req, res) => {
    if (qrCodeData) {
        res.send(`
            <html lang="id">
            <head><meta http-equiv="refresh" content="20"></head>
            <body style="text-align:center; padding: 50px; font-family: Arial, sans-serif; background-color: #f0f2f5;">
                <h2 style="color: #075e54;">Tautkan Bot WhatsApp Tahfidz</h2>
                <p>Scan QR Code ini lewat WhatsApp &gt; Perangkat Tertaut</p>
                <div style="margin: 20px; padding: 20px; background: white; display: inline-block; border-radius: 10px; box-shadow: 0 4px 8px rgba(0,0,0,0.1);">
                    <img src="https://api.qrserver.com/v1/create-qr-code/?data=${encodeURIComponent(qrCodeData)}&size=300x300" alt="QR Code" />
                </div>
                <p style="color: #555; font-size: 13px;">Penyimpanan Sesi: <strong>${AUTH_MODE_LABEL}</strong></p>
            </body>
            </html>
        `);
    } else if (isConnected) {
        res.send(`
            <div style="text-align:center; font-family: Arial; padding:50px;">
                <h2 style="color: #2e7d32;">Alhamdulillah! Bot Aktif dan Jadwal Berjalan.</h2>
                <p style="color: #555; font-size: 14px;">Penyimpanan Sesi: <strong>${AUTH_MODE_LABEL}</strong></p>
                <br>
                <a href="/cek-id" style="padding: 10px 20px; background: #075e54; color: white; text-decoration: none; border-radius: 5px;">Cek Daftar ID Grup & Komunitas</a>
            </div>
        `);
    } else {
        res.send(`
            <html lang="id">
            <head><meta http-equiv="refresh" content="5"></head>
            <body style="text-align:center; font-family: Arial; padding:50px;">
                <h2 style="color: #d97706;">Bot Belum Terhubung</h2>
                <p>${statusTerakhir}</p>
                <p style="color: #555; font-size: 13px;">Penyimpanan Sesi: <strong>${AUTH_MODE_LABEL}</strong></p>
                <p style="color: #666; font-size: 14px;">Halaman ini akan memuat ulang otomatis setiap 5 detik...</p>
            </body>
            </html>
        `);
    }
});

app.get('/cek-id', async (req, res) => {
    if (!sock || !isConnected) return res.send('Bot belum terhubung ke WhatsApp, silakan scan QR dulu di halaman utama.');
    try {
        const groups = await sock.groupFetchAllParticipating();
        let html = '<h2 style="font-family: Arial;">Daftar ID Grup & Komunitas Asli:</h2><ul style="font-family: Arial; line-height: 1.8;">';
        for (const id in groups) {
            html += `<li><strong>${groups[id].subject}</strong> <br> ID: <code style="background:#eee; padding:2px 5px;">${id}</code></li>`;
        }
        html += '</ul>';
        res.send(html);
    } catch (error) {
        res.send('Gagal mengambil data grup: ' + error.message);
    }
});

app.listen(port, () => console.log(`Web server menyala di port ${port} | Auth: ${AUTH_MODE_LABEL}`));

// DAFTAR GRUP & STATUS YANG SUDAH MENGGUNAKAN ID ASLI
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
    '6285169705472@s.whatsapp.net',   // Nomor Pribadi Bapak
    'status@broadcast'                // Status WA
];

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
    if (typeof baileys.fetchLatestWaWebVersion === 'function') {
        try {
            const latest = await baileys.fetchLatestWaWebVersion({});
            if (latest?.version) {
                console.log('Menggunakan versi WhatsApp Web (WaWeb):', latest.version.join('.'));
                return latest.version;
            }
        } catch (err) {
            console.log('Gagal fetchLatestWaWebVersion, coba fallback:', err.message);
        }
    }

    try {
        const latest = await fetchLatestBaileysVersion();
        if (latest?.version) {
            console.log('Menggunakan versi WhatsApp Web (Baileys):', latest.version.join('.'));
            return latest.version;
        }
    } catch (err) {
        console.log('Gagal cek versi terbaru WA, pakai bawaan:', err.message);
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

        const currentSock = makeWASocket({
            ...(version ? { version } : {}),
            auth: state,
            printQRInTerminal: false,
            logger: pino({ level: 'silent' }),
            browser: ['Ubuntu', 'Chrome', '20.0.04'],
            markOnlineOnConnect: false,
            syncFullHistory: false
        });
        sock = currentSock;

        currentSock.ev.on('connection.update', async (update) => {
            if (currentSock !== sock) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                qrCodeData = qr;
                isConnected = false;
                statusTerakhir = 'QR Code siap di-scan.';
                console.log('QR Code baru tersedia di web!');
            }

            if (connection === 'close') {
                isConnected = false;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const alasan = lastDisconnect?.error?.message || 'Tidak diketahui';
                statusTerakhir = `Koneksi terputus (kode: ${statusCode || '-'}, alasan: ${alasan}). Menyambung ulang...`;
                console.log(`Koneksi terputus | Kode: ${statusCode} | Alasan: ${alasan}`);

                if (statusCode === DisconnectReason.loggedOut) {
                    console.log('Sesi logout (401). Menghapus sesi lama agar muncul QR baru...');
                    qrCodeData = '';
                    await clearState();
                    scheduleReconnect(3000);
                } else if (statusCode === DisconnectReason.connectionReplaced) {
                    console.log('Koneksi digantikan sesi lain (440). Menunggu 30 detik sebelum menyambung ulang...');
                    scheduleReconnect(30000);
                } else {
                    console.log('Menyambung ulang dalam 5 detik...');
                    scheduleReconnect(5000);
                }
            } else if (connection === 'open') {
                qrCodeData = '';
                isConnected = true;
                statusTerakhir = 'Terhubung ke WhatsApp.';
                console.log('Bot Terhubung ke WhatsApp!');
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

// Fungsi untuk mengirim pesan yang membedakan Status dan Chat Biasa
async function kirimPesanAman(target, teks) {
    try {
        if (!sock || !isConnected) {
            console.log(`[SKIP] Bot belum terhubung saat mengirim ke: ${target}`);
            return;
        }
        if (target === 'status@broadcast') {
            const statusJidList = ['6285169705472@s.whatsapp.net'];
            if (sock?.user?.id) {
                statusJidList.push(sock.user.id.split(':')[0] + '@s.whatsapp.net');
            }
            await sock.sendMessage('status@broadcast', { text: teks }, { statusJidList });
        } else {
            await sock.sendMessage(target, { text: teks });
        }
        console.log(`[SUKSES] Terkirim ke: ${target}`);
    } catch (err) {
        console.error(`[GAGAL] Target: ${target} | Alasan:`, err.message || err);
    }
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

        for (const target of daftarGrup) {
            await kirimPesanAman(target, pesanPagi);
            await jeda(3000);
        }
        console.log('Selesai kirim materi pagi!');
    }, { timezone: "Asia/Jakarta" });

    // JADWAL MALAM: 19:30 WIB
    cron.schedule('30 19 * * *', async () => {
        console.log('Menyiarkan quote malam...');
        const siap = await tungguKoneksiSiap();
        if (!siap) {
            return console.log('[GAGAL] Quote malam dilewati karena WhatsApp tidak terhubung.');
        }
        const isiQuote = ambilMateriSatuSatu('./quote_malam.json');
        if (!isiQuote) return console.log('Quote malam kosong.');
        const pesanMalam = `*Quote Malam Tahfidz:*\n\n${isiQuote}`;

        for (const target of daftarGrup) {
            await kirimPesanAman(target, pesanMalam);
            await jeda(3000);
        }
        console.log('Selesai kirim quote malam!');
    }, { timezone: "Asia/Jakarta" });
}

startBot();
