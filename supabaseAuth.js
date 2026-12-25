const { createClient } = require('@supabase/supabase-js');
const { initAuthCreds, BufferJSON, proto } = require('@whiskeysockets/baileys');

const TABLE_NAME = 'baileys_auth';
const CHUNK_SIZE = 100;

function makeKey(type, id) {
    return `${type}:${id}`;
}

function serialize(data) {
    return JSON.stringify(data, BufferJSON.replacer);
}

function deserialize(raw) {
    if (raw === null || raw === undefined) return null;
    const str = typeof raw === 'string' ? raw : JSON.stringify(raw);
    return JSON.parse(str, BufferJSON.reviver);
}

function chunkArray(items, size) {
    const chunks = [];
    for (let i = 0; i < items.length; i += size) {
        chunks.push(items.slice(i, i + size));
    }
    return chunks;
}

async function useSupabaseAuthState(supabaseUrl, supabaseKey, sessionId = 'bot_tahfidz') {
    const supabase = createClient(supabaseUrl, supabaseKey, {
        auth: {
            persistSession: false,
            autoRefreshToken: false
        }
    });

    const cache = new Map();

    // Load creds from Supabase (throw on DB error so caller retries instead of overwriting existing session)
    const { data: credsRow, error: credsError } = await supabase
        .from(TABLE_NAME)
        .select('value')
        .eq('session_id', sessionId)
        .eq('key', 'creds')
        .maybeSingle();

    if (credsError) {
        throw new Error(`Gagal memuat sesi dari Supabase: ${credsError.message}`);
    }

    let creds;
    if (credsRow && credsRow.value) {
        creds = deserialize(credsRow.value);
        console.log('[AUTH] Sesi WhatsApp berhasil dimuat dari Supabase.');
    } else {
        creds = initAuthCreds();
        console.log('[AUTH] Belum ada sesi di Supabase, membuat sesi baru...');
    }

    async function saveCreds() {
        try {
            const { error } = await supabase
                .from(TABLE_NAME)
                .upsert(
                    {
                        session_id: sessionId,
                        key: 'creds',
                        value: serialize(creds),
                        updated_at: new Date().toISOString()
                    },
                    { onConflict: 'session_id,key' }
                );
            if (error) {
                console.error('[AUTH] Gagal menyimpan creds ke Supabase:', error.message);
            }
        } catch (err) {
            console.error('[AUTH] Error menyimpan creds ke Supabase:', err.message || err);
        }
    }

    async function clearState() {
        cache.clear();
        try {
            const { error } = await supabase
                .from(TABLE_NAME)
                .delete()
                .eq('session_id', sessionId);
            if (error) {
                console.error('[AUTH] Gagal menghapus sesi dari Supabase:', error.message);
            } else {
                console.log('[AUTH] Sesi lama di Supabase berhasil dihapus.');
            }
        } catch (err) {
            console.error('[AUTH] Error menghapus sesi dari Supabase:', err.message || err);
        }
    }

    const keys = {
        get: async (type, ids) => {
            const result = {};
            const missingIds = [];
            const missingDbKeys = [];

            for (const id of ids) {
                const dbKey = makeKey(type, id);
                if (cache.has(dbKey)) {
                    const cached = cache.get(dbKey);
                    if (cached !== null && cached !== undefined) {
                        result[id] = cached;
                    }
                } else {
                    missingIds.push(id);
                    missingDbKeys.push(dbKey);
                }
            }

            if (missingDbKeys.length > 0) {
                try {
                    const fetched = new Map();
                    for (const keyChunk of chunkArray(missingDbKeys, CHUNK_SIZE)) {
                        const { data, error } = await supabase
                            .from(TABLE_NAME)
                            .select('key, value')
                            .eq('session_id', sessionId)
                            .in('key', keyChunk);

                        if (error) {
                            console.error(`[AUTH] Gagal membaca keys (${type}) dari Supabase:`, error.message);
                            continue;
                        }

                        if (Array.isArray(data)) {
                            for (const row of data) {
                                fetched.set(row.key, row.value);
                            }
                        }
                    }

                    for (const id of missingIds) {
                        const dbKey = makeKey(type, id);
                        let value = null;
                        if (fetched.has(dbKey)) {
                            value = deserialize(fetched.get(dbKey));
                            if (type === 'app-state-sync-key' && value) {
                                value = proto.Message.AppStateSyncKeyData.fromObject(value);
                            }
                        }
                        cache.set(dbKey, value);
                        if (value !== null && value !== undefined) {
                            result[id] = value;
                        }
                    }
                } catch (err) {
                    console.error(`[AUTH] Error membaca keys (${type}) dari Supabase:`, err.message || err);
                }
            }

            return result;
        },

        set: async (data) => {
            const toUpsert = [];
            const toDelete = [];
            const now = new Date().toISOString();

            for (const category of Object.keys(data)) {
                const entries = data[category];
                if (!entries) continue;

                for (const id of Object.keys(entries)) {
                    const value = entries[id];
                    const dbKey = makeKey(category, id);

                    if (value !== null && value !== undefined) {
                        cache.set(dbKey, value);
                        toUpsert.push({
                            session_id: sessionId,
                            key: dbKey,
                            value: serialize(value),
                            updated_at: now
                        });
                    } else {
                        cache.delete(dbKey);
                        toDelete.push(dbKey);
                    }
                }
            }

            try {
                for (const chunk of chunkArray(toUpsert, CHUNK_SIZE)) {
                    const { error } = await supabase
                        .from(TABLE_NAME)
                        .upsert(chunk, { onConflict: 'session_id,key' });
                    if (error) {
                        console.error('[AUTH] Gagal upsert keys ke Supabase:', error.message);
                    }
                }

                for (const chunk of chunkArray(toDelete, CHUNK_SIZE)) {
                    const { error } = await supabase
                        .from(TABLE_NAME)
                        .delete()
                        .eq('session_id', sessionId)
                        .in('key', chunk);
                    if (error) {
                        console.error('[AUTH] Gagal hapus keys di Supabase:', error.message);
                    }
                }
            } catch (err) {
                console.error('[AUTH] Error menyimpan keys ke Supabase:', err.message || err);
            }
        }
    };

    return {
        state: { creds, keys },
        saveCreds,
        clearState
    };
}

module.exports = { useSupabaseAuthState };
