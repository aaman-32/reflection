import axios from 'axios';
import fs from 'fs';
import path from 'path';


export const configs: {
    max_process_limit?: number;
    max_upload_size?: number;
    max_tg_upload_size?: number;
    max_tg_download_size?: number;
    port?: number;
} = fs.existsSync(path.join(process.cwd(), 'configs.json')) ? JSON.parse(fs.readFileSync(path.join(process.cwd(), 'configs.json'), 'utf-8')) : { max_process_limit: 1, max_upload_size: 104857600, port: 8080, max_tg_upload_size: 52428800, max_tg_download_size: 20971520 };

export function extractYouTubeId(input: string) {
    const match = input.match(
        /(?:https?:\/\/)?(?:youtu\.be\/|(?:www\.|m\.)?youtube\.com\/(?:watch\?v=|v\/|embed\/|shorts\/)?)([a-zA-Z0-9_-]{11})/i
    );
    return match ? match[1] : null;
}

export async function upload_file(buffer: Buffer<ArrayBuffer>, file_name: string, content = 'application/octet-stream') {
    let result = { url: '', expires: 0 };
    try {
        if (buffer.length > (configs.max_upload_size || 104857600)) throw new Error(`File size exceeds the maximum limit of ${(configs.max_upload_size || 104857600) / (1024 * 1024)} MB.`);
        const blob = new Blob([buffer], { type: content });
        try {
            const form = new FormData();
            form.append('reqtype', 'fileupload');
            form.append('time', '1h');
            form.append('fileToUpload', blob, file_name);
            const response = await axios.post('https://litterbox.catbox.moe/resources/internals/api.php', form, {
                maxContentLength: Infinity,
                maxBodyLength: Infinity,
            });
            result.url = response.data;
            result.expires = Date.now() + (1000 * 60 * 60);
        } catch (error: any) { console.error("Failed to upload to Litterbox:", error.message) };
        if (!result.url) {
            try {
                const form = new FormData();
                form.append('file', blob, file_name);
                const response = await axios.post('https://tmpfiles.org/api/v1/upload', form, {
                    maxContentLength: Infinity,
                    maxBodyLength: Infinity,
                });
                const data = response.data;
                if (!data.data?.url) throw new Error('Upload failed');
                const text = await (await fetch(data.data.url)).text();
                const match = text.match(/https:\/\/tmpfiles\.org\/dl\/[^\s"']+/);
                result.url = match ? match[0] : '';
                result.expires = Date.now() + (1000 * 60 * 60);
            } catch (error: any) { console.error("Failed to upload to Tmpfiles:", error.message) }
        }
        if (!result.url) throw new Error('No data received from upload APIs');
        return result;
    } catch (error) {
        console.error("Failed to upload file:", error);
        throw error;
    }
}

const TG_API = `https://api.telegram.org/bot${process.env.TG_BOT_TOKEN!}`;
const TG_FILE_API = `https://api.telegram.org/file/bot${process.env.TG_BOT_TOKEN!}`;


export interface CacheEntry {
    file_id: string;
    message_id: number;
    title: string;
    thumbnail: string;
    mimetype: string;
    size: number;
    media: 'video' | 'audio';
    cached_at: number;
}

type CacheIndex = Record<string, CacheEntry>;

let pinnedMessageId: number | null = null;
let cacheIndex: CacheIndex = {};
let cacheLoaded = false;

export async function loadTelegramCache() {
    if (!process.env.TG_BOT_TOKEN! || !process.env.TG_CHANNEL_ID!) return;
    try {
        const { data } = await axios.get(`${TG_API}/getChat`, {
            params: { chat_id: process.env.TG_CHANNEL_ID! },
        });
        const pinned = data.result?.pinned_message;
        if (!pinned || !pinned.document) {
            console.warn('No pinned cache.json document found in Telegram channel.');
            return;
        }
        pinnedMessageId = pinned.message_id;

        const fileInfo = await axios.get(`${TG_API}/getFile`, {
            params: { file_id: pinned.document.file_id },
        });
        const filePath = fileInfo.data.result?.file_path;
        if (!filePath) return;

        const jsonRes = await axios.get(`${TG_FILE_API}/${filePath}`);
        cacheIndex = typeof jsonRes.data === 'object' && jsonRes.data !== null ? jsonRes.data : {};
        cacheLoaded = true;
        console.log(`Loaded ${Object.keys(cacheIndex).length} cached items from Telegram.`);
    } catch (err: any) {
        console.error('Failed to load Telegram cache cache.json:', err.message);
    }
}

async function syncConfigToTelegram(): Promise<void> {
    if (!pinnedMessageId) return;
    try {
        const jsonBuffer = Buffer.from(JSON.stringify(cacheIndex, null, 2), 'utf-8');
        const blob = new Blob([jsonBuffer], { type: 'application/json' });

        const form = new FormData();
        form.append('chat_id', process.env.TG_CHANNEL_ID!);
        form.append('message_id', String(pinnedMessageId));
        form.append(
            'media',
            JSON.stringify({
                type: 'document',
                media: 'attach://config_file',
                caption: `Cache index (${Object.keys(cacheIndex).length} items) • Updated ${new Date().toISOString()}`,
            })
        );
        form.append('config_file', blob, 'cache.json');

        await axios.post(`${TG_API}/editMessageMedia`, form);
    } catch (err: any) {
        console.error('Failed to update pinned cache.json:', err.response?.data || err.message);
    }
}

export function buildCacheKey(videoId: string, media: 'video' | 'audio'): string {
    return `yt:${videoId}:${media}`;
}

export async function getCachedEntry(key: string): Promise<CacheEntry | null> {
    if (!cacheLoaded) await loadTelegramCache();
    return cacheIndex[key] || null;
}

export async function saveToTelegramCache(
    key: string,
    buffer: Buffer<ArrayBuffer>,
    fileName: string,
    meta: { title: string; thumbnail: string; mimetype: string; media: 'video' | 'audio' }
): Promise<CacheEntry | null> {
    if (!process.env.TG_BOT_TOKEN || !process.env.TG_CHANNEL_ID) return null;
    if (buffer.length > (configs.max_tg_upload_size || 52428800)) return null;

    try {
        const blob = new Blob([buffer], { type: meta.mimetype });
        const form = new FormData();
        form.append('chat_id', process.env.TG_CHANNEL_ID);
        form.append('caption', `${meta.title}\n#${meta.media} #${key.replace(/[^a-zA-Z0-9_]/g, '_')}`);

        const endpoint = meta.media === 'audio' ? 'sendAudio' : 'sendVideo';
        const fieldName = meta.media === 'audio' ? 'audio' : 'video';
        form.append(fieldName, blob, fileName);

        const { data } = await axios.post(`${TG_API}/${endpoint}`, form, {
            maxContentLength: Infinity,
            maxBodyLength: Infinity,
            timeout: 60_000,
        });

        const msg = data.result;
        const fileId = meta.media === 'audio' ? msg.audio?.file_id : msg.video?.file_id;
        if (!fileId) return null;

        const entry: CacheEntry = {
            file_id: fileId,
            message_id: msg.message_id,
            title: meta.title,
            thumbnail: meta.thumbnail,
            mimetype: meta.mimetype,
            size: buffer.length,
            media: meta.media,
            cached_at: Date.now(),
        };

        cacheIndex[key] = entry;
        await syncConfigToTelegram();
        return entry;
    } catch (err: any) {
        console.error(`Telegram cache upload failed (${key}):`, err.code || err.message);
        return null;
    }
}
export async function getTelegramFileStreamUrl(fileId: string): Promise<string> {
    const { data } = await axios.get(`${TG_API}/getFile`, { params: { file_id: fileId } });
    const filePath = data.result?.file_path;
    if (!filePath) throw new Error('Telegram getFile did not return a file_path');
    return `${TG_FILE_API}/${filePath}`;
}