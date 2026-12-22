import express from 'express';
import cors from "cors";
import axios from 'axios';
import yts from 'yt-search';
import youtubeDl from 'youtube-dl-exec';
import fs from 'fs';
import path from 'path';
import os from 'os';
import multer from 'multer';
import PQueue from 'p-queue';
import { buildCacheKey, configs, extractYouTubeId, getCachedEntry, getTelegramFileStreamUrl, saveToTelegramCache, upload_file } from './functions.js';

const app = express();
app.use(express.json());
app.use(cors());

const _upload = multer({ dest: os.tmpdir() });
const _queue = new PQueue({ concurrency: configs.max_process_limit || 1 });

app.get('/api', (_, res) => res.json({ message: "API is up and running!" }));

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
    const data = { mode: 'download', type, query, media, title: '', thumbnail: '', mimetype: '', size: 0, url: '', expires: Date.now(), cached: false };
    let temp = '', file_name = '';

    try {
        if (!query) throw new Error('Query parameter is required', { cause: 400 });
        if (type !== 'yt') throw new Error('Unsupported download type', { cause: 400 });

        let video_id = extractYouTubeId(query) || '';
        const result = await _queue.add(async () => {
            let url = query;
            if (!video_id) {
                const response = await yts(query);
                const video = response.videos[0];
                if (!video) throw new Error('No media found!', { cause: 404 });
                video_id = video.videoId;
                url = video.url;
                data.title = video.title;
                data.thumbnail = video.thumbnail || '';
            }
            const cache_key = buildCacheKey(video_id, media);
            const cached = await getCachedEntry(cache_key);
            if (cached) return { ...data, title: cached.title, thumbnail: cached.thumbnail, mimetype: cached.mimetype, size: cached.size, url: `${req.protocol}://${req.get('host')}/api/dl/${encodeURIComponent(cached.file_id)}`, expires: Infinity, cached: true };
            const output_base = path.join(os.tmpdir(), `${Date.now()}_${(data.title || query).replace(/[^a-zA-Z0-9]/g, '_')}`);
            const cookies = path.join(process.cwd(), 'cookies.txt');
            await youtubeDl.exec(url, {
                output: `${output_base}.%(ext)s`,
                format: media === 'audio' ? 'bestaudio/best' : 'bestvideo*[height<=720]+bestaudio/best[height<=720]',
                cookies: fs.existsSync(cookies) ? cookies : undefined,
                jsRuntimes: 'node',
                ...(media === 'audio' ? { extractAudio: true, audioFormat: 'mp3' } : { mergeOutputFormat: 'mp4' }),
            });
            const files = fs.readdirSync(os.tmpdir()).filter(f => f.startsWith(path.basename(output_base)));
            if (!files.length) throw new Error('Downloaded file not found', { cause: 500 });
            temp = path.join(os.tmpdir(), files[0] || '');
            file_name = path.basename(temp);
            data.mimetype = media === 'audio' ? 'audio/mpeg' : 'video/mp4';

            if (!temp || !fs.existsSync(temp)) throw new Error('Failed to prepare media file', { cause: 500 });
            const stats = fs.statSync(temp);
            data.size = stats.size;
            const buffer = fs.readFileSync(temp);
            const entry = await saveToTelegramCache(cache_key, buffer, file_name, { title: data.title || video_id!, thumbnail: data.thumbnail, mimetype: data.mimetype, media });
            if (entry && data.size <= 20 * 1024 * 1024) {
                const base_url = `${req.protocol}://${req.get('host')}`;
                data.url = `${base_url}/api/dl/${encodeURIComponent(entry.file_id)}`;
                data.expires = Infinity;
            } else {
                const uploaded = await upload_file(buffer, file_name, data.mimetype);
                data.url = uploaded.url;
                data.expires = uploaded.expires;
            }
            return data;
        });

        res.json({ ...result });
    } catch (error: any) {
        console.error(error);
        if (!res.headersSent) {
            res.status(error.cause || 500).json({ error: error.message || 'Internal Server Error' });
        }
    } finally {
        if (temp && fs.existsSync(temp)) fs.unlinkSync(temp);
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
            const buffer = fs.readFileSync(file.path);
            const file_name = `${Date.now()}_${file.originalname || 'upload'}`;
            data.mimetype = file.mimetype || 'application/octet-stream';
            const uploaded = await upload_file(buffer, file_name, data.mimetype);
            data.url = uploaded.url;
            data.expires = uploaded.expires;
        } else throw new Error('Unsupported upload type', { cause: 400 });
        res.json({ ...data });
    } catch (error: any) {
        console.error(error);
        res.status(error.cause || 500).json({ error: error.message || 'Internal Server Error' });
    } finally {
        if (file && fs.existsSync(file.path)) fs.unlinkSync(file.path);
    }
});

app.get('/api/dl/:fileId', async (req, res) => {
    try {
        const tg_url = await getTelegramFileStreamUrl(req.params.fileId);
        const upstream = await axios.get(tg_url, { responseType: 'stream' });
        const ext = path.extname(new URL(tg_url).pathname).toLowerCase();
        const mimeMap: Record<string, string> = {
            '.mp3': 'audio/mpeg',
            '.m4a': 'audio/mp4',
            '.ogg': 'audio/ogg; codecs=opus',
            '.mp4': 'video/mp4',
        };
        const content_type = mimeMap[ext] || (upstream.headers['content-type'] ? String(upstream.headers['content-type']) : 'application/octet-stream');
        const content_length = upstream.headers['content-length'];
        res.setHeader('Content-Type', content_type);
        res.setHeader('Accept-Ranges', 'bytes');
        if (content_length) res.setHeader('Content-Length', String(content_length));
        upstream.data.pipe(res);
    } catch (error: any) {
        console.error('Telegram proxy error:', error.message);
        res.status(404).json({ error: 'Cached file unavailable' });
    }
});

export default app;

const PORT = process.env.PORT || configs.port;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));