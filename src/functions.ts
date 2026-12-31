import axios from 'axios';
import fs from 'fs';
import https from 'https';

export const configs = {
    max_process_limit: 1,
    max_upload_size: 104857600,
    port: 8080,
    max_tg_upload_size: 52428800,
    max_tg_download_size: 20971520,
    tg_api: `https://api.telegram.org/bot${process.env.TG_BOT_TOKEN!}`,
    tg_file_api: `https://api.telegram.org/file/bot${process.env.TG_BOT_TOKEN!}`
};

export interface MediaInfo {
    mimetype: string;
    size: number;
    message: number;
    file_id?: string;
}

export interface CacheEntry {
    title: string;
    thumbnail: string;
    audio?: MediaInfo;
    video?: MediaInfo;
    cached_at: number;
}

let pinned_id: number | null = null;
let index: Record<string, CacheEntry> = {};
let loaded = false;

export async function load_cache() {
    if (!process.env.TG_BOT_TOKEN || !process.env.TG_CHANNEL_ID) return;
    try {
        const { data } = await axios.get(`${configs.tg_api}/getChat`, {
            params: { chat_id: process.env.TG_CHANNEL_ID }
        });
        const pinned = data.result?.pinned_message;
        if (!pinned || !pinned.document) {
            return console.warn('No pinned cache.json document found in Telegram channel.');
        }
        pinned_id = pinned.message_id;
        const file_info = await axios.get(`${configs.tg_api}/getFile`, {
            params: { file_id: pinned.document.file_id }
        });
        const file_path = file_info.data.result?.file_path;
        if (!file_path) return;
        const response = await axios.get(`${configs.tg_file_api}/${file_path}`);
        index = typeof response.data === 'object' && response.data !== null ? response.data : {};
        loaded = true;
        console.log(`Loaded ${Object.keys(index).length} cached items from Telegram.`);
    } catch (err: any) {
        console.error('Failed to load Telegram cache cache.json:', err.message);
    }
}

async function sync_configs() {
    if (!pinned_id) return;
    try {
        const buffer = Buffer.from(JSON.stringify(index, null, 2), 'utf-8');
        const blob = new Blob([buffer], { type: 'application/json' });
        const form = new FormData();
        form.append('chat_id', process.env.TG_CHANNEL_ID!);
        form.append('message_id', String(pinned_id));
        form.append(
            'media',
            JSON.stringify({
                type: 'document',
                media: 'attach://config_file',
                caption: `Cache index (${Object.keys(index).length} items) • Updated ${new Date().toISOString()}`,
            })
        );
        form.append('config_file', blob, 'cache.json');
        await axios.post(`${configs.tg_api}/editMessageMedia`, form);
    } catch (error: any) {
        console.error('Failed to update pinned cache.json:', error.response?.data || error.message);
    }
}

export async function cached_entry(key: string): Promise<CacheEntry | null> {
    if (!loaded) await load_cache();
    return index[key] || null;
}

export async function save_cache(
    key: string,
    file_path: string,
    file_name: string,
    meta: { title: string; thumbnail: string; mimetype: string; media: 'video' | 'audio' }
): Promise<CacheEntry | null> {
    if (!process.env.TG_BOT_TOKEN || !process.env.TG_CHANNEL_ID) return null;
    if (!fs.existsSync(file_path)) return null;
    const buffer = fs.readFileSync(file_path);
    if (buffer.length > configs.max_tg_upload_size) return null;

    try {
        const blob = new Blob([buffer], { type: meta.mimetype });
        const form = new FormData();
        form.append('chat_id', process.env.TG_CHANNEL_ID);
        form.append('caption', meta.title);
        const endpoint = meta.media === 'audio' ? 'sendAudio' : 'sendVideo';
        form.append(meta.media, blob, file_name);

        const { data } = await axios.post(`${configs.tg_api}/${endpoint}`, form, {
            maxContentLength: Infinity,
            maxBodyLength: Infinity,
            timeout: 180_000,
            httpsAgent: new https.Agent({ family: 4 }),
        });

        const msg = data.result;
        const file_id = meta.media === 'audio' ? msg.audio?.file_id : msg.video?.file_id;
        if (!file_id) return null;

        const existing = index[key];
        const entry: CacheEntry = {
            ...existing,
            title: meta.title || existing?.title || key,
            thumbnail: meta.thumbnail || existing?.thumbnail || '',
            [meta.media]: {
                mimetype: meta.mimetype,
                size: buffer.length,
                message: msg.message_id,
                file_id,
            },
            cached_at: Date.now(),
        };

        index[key] = entry;
        await sync_configs();
        return entry;
    } catch (err: any) {
        console.error(`Telegram cache upload failed (${key}):`, err.code || err.message);
        return null;
    }
}