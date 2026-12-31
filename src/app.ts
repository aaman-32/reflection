import express from 'express';
import cors from 'cors';
import axios from 'axios';
import yts from 'yt-search';
import youtubeDl from 'youtube-dl-exec';
import fs from 'fs';
import path from 'path';
import os from 'os';
import multer from 'multer';
import PQueue from 'p-queue';
import { cached_entry, configs, save_cache } from './functions.js';

const app = express();
app.use(express.json());
app.use(cors());

const _upload = multer({ dest: os.tmpdir() });
const _queue = new PQueue({ concurrency: configs.max_process_limit || 1 });

app.get('/api', (_, res) => res.json({ message: 'API is up and running!' }));

app.get('/api/dl/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { type = 'int', media = 'audio' } = req.query as { type?: 'int' | 'ext'; media?: 'audio' | 'video' };

        if (type === 'int') {
            const files = fs.readdirSync(os.tmpdir()).filter(f => f.startsWith(path.basename(id)));
            const file_path = path.join(os.tmpdir(), files[0] || '');
            if (!files[0] || !fs.existsSync(file_path)) throw new Error('File not found or has expired.', { cause: 404 });
            const stats = fs.statSync(file_path);
            res.sendFile(file_path, { headers: { 'Content-Type': media === 'audio' ? 'audio/mpeg' : 'video/mp4', 'Content-Length': stats.size } });
        } else {
            let file_id = id;
            const entry = await cached_entry(id);
            if (entry?.[media]) {
                if (entry[media]!.file_id) file_id = entry[media]!.file_id!;
                else {
                    const fwd = await axios.post(`${configs.tg_api}/forwardMessage`, {
                        chat_id: process.env.TG_CHANNEL_ID,
                        from_chat_id: process.env.TG_CHANNEL_ID,
                        message_id: entry[media]!.message,
                        disable_notification: true
                    });
                    const fwd_msg = fwd.data.result;
                    file_id = media === 'audio' ? fwd_msg.audio?.file_id : fwd_msg.video?.file_id;
                    axios.post(`${configs.tg_api}/deleteMessage`, { chat_id: process.env.TG_CHANNEL_ID, message_id: fwd_msg.message_id }).catch(() => { });
                }
            }
            if (!file_id) throw new Error('Could not resolve Telegram file_id', { cause: 404 });
            const { data } = await axios.get(`${configs.tg_api}/getFile`, { params: { file_id } });
            const filePath = data.result?.file_path;
            if (!filePath) throw new Error('Telegram getFile did not return a file_path', { cause: 502 });
            const url = `${configs.tg_file_api}/${filePath}`;
            const upstream = await axios.get(url, { responseType: 'stream' });
            const ext = path.extname(new URL(url).pathname).toLowerCase();
            const mime_map: Record<string, string> = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg; codecs=opus', '.mp4': 'video/mp4' };
            const content_type = mime_map[ext] || (upstream.headers['content-type'] ? String(upstream.headers['content-type']) : 'application/octet-stream');
            const content_length = upstream.headers['content-length'];
            res.setHeader('Content-Type', content_type);
            res.setHeader('Accept-Ranges', 'bytes');
            if (content_length) res.setHeader('Content-Length', String(content_length));
            upstream.data.pipe(res);
        }
    } catch (error: any) {
        console.error('Dl error:', error.message);
        res.status(error.cause || 500).json({ error: error.message || 'Internal Server Error' });
    }
});

app.get('/api/search/:type', async (req, res) => {
    const { type } = req.params;
    const { query } = req.query as { query?: string };
    const data = { mode: 'search', type, query, results: [] as any[], length: 0 };
    try {
        if (!query) throw new Error('Query parameter is required', { cause: 400 });
        if (type === 'music') {
            const response = await axios.get(`https://api.deezer.com/search?q=${encodeURIComponent(query)}`);
            if (!response.data) throw new Error('No music found', { cause: 404 });
            const list = response.data.data.map((itm: any) => ({ id: itm.id, title: itm.title, preview: itm.preview, thumbnail: itm.album.cover_big, artist: itm.artist.name, album: itm.album.title }));
            data.results = list;
            data.length = list.length;
        } else if (type === 'yt') {
            const search = await yts(query);
            if (!search || !search.videos.length) throw new Error('No media found!', { cause: 404 });
            const list = search.videos.map((itm: any) => ({ id: itm.videoId, title: itm.title, author: itm.author.name, url: itm.url, thumbnail: itm.thumbnail, description: itm.description }));
            data.results = list;
            data.length = list.length;
        } else if (type === 'movie') {
            const response = await axios.get(`https://api.themoviedb.org/3/search/movie`, { params: { api_key: process.env.TMDB_API_KEY, query } });
            if (!response.data) throw new Error('No movies found', { cause: 404 });
            const list = response.data.results.map((movie: any) => ({ id: movie.id, title: movie.title, overview: movie.overview, release_date: movie.release_date, rating: movie.vote_average, poster: movie.poster_path ? `https://image.tmdb.org/t/p/w500${movie.poster_path}` : null }));
            data.results = list;
            data.length = list.length;
        } else throw new Error('Invalid type parameter', { cause: 400 });
        res.json({ ...data });
    } catch (error: any) {
        console.error(error);
        res.status(error.cause || 500).json({ error: error.message || 'Internal Server Error' });
    }
});

app.get('/api/download/:type', async (req, res) => {
    const { type } = req.params;
    const { query, media = 'video' } = req.query as { query?: string; media?: 'video' | 'audio' };
    const data = { id: '', mode: 'download', type, query, media, title: '', thumbnail: '', mimetype: '', size: 0, url: '', expires: Date.now(), cached: false };
    let temp = '', file_name = '';
    try {
        if (!query) throw new Error('Query parameter is required', { cause: 400 });
        if (type !== 'yt') throw new Error('Unsupported download type', { cause: 400 });
        data.id = query.match(/(?:https?:\/\/)?(?:youtu\.be\/|(?:www\.|m\.)?youtube\.com\/(?:watch\?v=|v\/|embed\/|shorts\/)?)([a-zA-Z0-9_-]{11})/i)?.[1] || '';
        const result = await _queue.add(async () => {
            let url = query;
            if (!data.id) {
                const response = await yts(query);
                const video = response.videos[0];
                if (!video) throw new Error('No media found!', { cause: 404 });
                data.id = video.videoId;
                url = video.url;
                data.title = video.title;
                data.thumbnail = video.thumbnail || '';
            }
            const cache_key = `${type}:${data.id}`;
            const base = `${req.protocol}://${req.get('host')}/api/dl`;
            const cached = await cached_entry(cache_key);
            const cachedMedia = cached?.[media];
            if (cached && cachedMedia) {
                return { ...data, title: cached.title, thumbnail: cached.thumbnail, mimetype: cachedMedia.mimetype, size: cachedMedia.size, url: `${base}/${encodeURIComponent(cache_key)}?type=ext&media=${media}`, expires: Infinity, cached: true };
            }
            const output_base = path.join(os.tmpdir(), `${Date.now()}_${(data.title || query).replace(/[^a-zA-Z0-9]/g, '_')}`);
            const cookies = path.join(process.cwd(), 'cookies.txt');
            await youtubeDl.exec(url, {
                output: `${output_base}.%(ext)s`,
                format: media === 'audio' ? 'bestaudio/best' : 'bestvideo*[height<=720]+bestaudio/best[height<=720]',
                cookies: fs.existsSync(cookies) ? cookies : undefined,
                jsRuntimes: 'node',
                ...(media === 'audio' ? { extractAudio: true, audioFormat: 'mp3' } : { mergeOutputFormat: 'mp4' })
            });
            const files = fs.readdirSync(os.tmpdir()).filter(f => f.startsWith(path.basename(output_base)));
            temp = path.join(os.tmpdir(), files[0] || '');
            file_name = path.basename(temp);
            data.mimetype = media === 'audio' ? 'audio/mpeg' : 'video/mp4';
            if (!files[0] || !fs.existsSync(temp)) throw new Error('Failed to prepare media file', { cause: 500 });
            const stats = fs.statSync(temp);
            data.size = stats.size;
            const entry = await save_cache(cache_key, temp, file_name, { title: data.title || data.id, thumbnail: data.thumbnail, mimetype: data.mimetype, media });
            if (entry && data.size <= (configs.max_tg_download_size || 20 * 1024 * 1024)) {
                data.url = `${base}/${encodeURIComponent(cache_key)}?type=ext&media=${media}`;
                data.expires = Infinity;
            } else {
                data.url = `${base}/${file_name.split('.')[0]}?type=int&media=${media}`;
                data.expires = Date.now() + 1000 * 60 * 60 * 15;
            }
            return data;
        });
        res.json({ ...result });
    } catch (error: any) {
        console.error(error);
        if (!res.headersSent) {
            res.status(error.cause || 500).json({ error: error.message || 'Internal Server Error' });
        }
    }
});

app.post('/api/upload/:type', _upload.single('image'), async (req, res) => {
    const { type } = req.params;
    const file = req.file;
    const data = { mode: 'upload', mimetype: '', url: '', size: 0, expires: Infinity };
    try {
        if (!file) throw new Error('No file uploaded', { cause: 400 });
        const stats = fs.statSync(file.path);
        data.size = stats.size;
        if (type === 'image') {
            if (!process.env.IMGBB_API_KEY) throw new Error('Required environment variable is missing.', { cause: 500 });
            const base64 = fs.readFileSync(file.path, { encoding: 'base64' });
            const params = new URLSearchParams();
            params.append('image', base64);
            const response = await axios.post(`https://api.imgbb.com/1/upload?key=${process.env.IMGBB_API_KEY}`, params);
            const img = response.data.data;
            data.mimetype = img.image.mime;
            data.url = img.display_url;
        } else if (type === 'file') {
            const file_name = `${Date.now()}_${file.originalname || 'upload'}`;
            const dest_path = path.join(os.tmpdir(), file_name);
            fs.renameSync(file.path, dest_path);
            data.mimetype = file.mimetype || 'application/octet-stream';
            const base = `${req.protocol}://${req.get('host')}/api/dl`;
            data.url = `${base}/${file_name.split('.')[0]}?type=int`;
            data.expires = Date.now() + 1000 * 60 * 60 * 15;
        } else {
            throw new Error('Unsupported upload type', { cause: 400 });
        }
        res.json({ ...data });
    } catch (error: any) {
        console.error(error);
        res.status(error.cause || 500).json({ error: error.message || 'Internal Server Error' });
    }
});

export default app;

const PORT = process.env.PORT || configs.port;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));