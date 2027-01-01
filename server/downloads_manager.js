// HomeBot Cinema Downloads Manager
const fs = require('fs');
const path = require('path');
const { isInsideRoots } = require('./media_paths');
const TransmissionClient = require('./transmission');

const VIDEO_EXTENSIONS = ['.mp4', '.mkv', '.webm', '.avi', '.mov', '.m4v'];
const REMUX_HEADROOM = 5 * 1024 ** 3; // left free on the drive after a conversion

const isVideo = (name) => VIDEO_EXTENSIONS.includes(path.extname(name).toLowerCase());

// the faststart copy made beside an MKV/AVI
const mp4Beside = (file) => (/\.(mkv|avi)$/i.test(file) ? file.replace(/\.(mkv|avi)$/i, '.mp4') : null);

// every path that belongs to a torrent: its files, and the MP4 copies made from them
function ownPaths(torrent) {
    const own = new Set();
    for (const f of torrent.files || []) {
        const file = path.join(torrent.downloadDir, f.name);
        own.add(file);
        if (mp4Beside(file)) own.add(mp4Beside(file));
    }
    return own;
}

// is any of its video (failing that, any file at all) still on disk, finished or partial?
function hasData(torrent) {
    const files = torrent.files || [];
    if (!files.length) return true; // no file list: nothing to judge by
    const videos = files.filter((f) => isVideo(f.name));
    return (videos.length ? videos : files).some((f) => {
        const file = path.join(torrent.downloadDir, f.name);
        return fs.existsSync(file) || fs.existsSync(`${file}.part`) || (!!mp4Beside(file) && fs.existsSync(mp4Beside(file)));
    });
}

class DownloadsManager {
    constructor(dataPath = path.resolve(__dirname, '../data')) {
        this.dataPath = dataPath;
        this.downloadsFile = path.join(dataPath, 'downloads.json');
        this.monitoredFile = path.join(dataPath, 'monitored_series.json');
        this.moviesDir = process.env.LIBRARY_MOVIES_DIR || '/Movies';
        this.tvDir = process.env.LIBRARY_TV_DIR || '/TV';
        this.transmission = new TransmissionClient();

        // Ensure data path exists
        if (!fs.existsSync(this.dataPath)) {
            fs.mkdirSync(this.dataPath, { recursive: true });
        }

        this.downloads = this.loadDownloads();
        this.monitored = this.loadMonitored();
    }

    loadDownloads() {
        if (fs.existsSync(this.downloadsFile)) {
            try {
                return JSON.parse(fs.readFileSync(this.downloadsFile, 'utf8'));
            } catch (e) {
                console.error('[DownloadsManager] Error reading downloads.json:', e);
            }
        }
        return {};
    }

    saveDownloads() {
        try {
            const tmpFile = `${this.downloadsFile}.tmp`;
            fs.writeFileSync(tmpFile, JSON.stringify(this.downloads, null, 2), 'utf8');
            fs.renameSync(tmpFile, this.downloadsFile);
        } catch (e) {
            console.error('[DownloadsManager] Error saving downloads.json:', e);
        }
    }

    /** Library files were moved ([{ from, to }]): finished downloads keep pointing at their file. */
    filesMoved(moves) {
        const to = new Map(moves.map((m) => [m.from, m.to]));
        let changed = false;
        for (const item of Object.values(this.downloads)) {
            const next = item && item.filePath ? to.get(item.filePath) : null;
            if (!next) continue;
            item.filePath = next;
            item.downloadDir = path.dirname(next); // listDownloads() expects the file inside this folder
            changed = true;
        }
        if (changed) this.saveDownloads();
    }

    loadMonitored() {
        if (fs.existsSync(this.monitoredFile)) {
            try {
                return JSON.parse(fs.readFileSync(this.monitoredFile, 'utf8'));
            } catch (e) {
                console.error('[DownloadsManager] Error reading monitored_series.json:', e);
            }
        }
        return {};
    }

    saveMonitored() {
        try {
            const tmpFile = `${this.monitoredFile}.tmp`;
            fs.writeFileSync(tmpFile, JSON.stringify(this.monitored, null, 2), 'utf8');
            fs.renameSync(tmpFile, this.monitoredFile);
        } catch (e) {
            console.error('[DownloadsManager] Error saving monitored_series.json:', e);
        }
    }

    // A torrent's main video (`files` = its file list) or, for local discovery (`files` = null), the biggest video in a folder.
    findMainVideoFile(baseDir, files) {
        const videoExtensions = VIDEO_EXTENSIONS;

        if (Array.isArray(files)) {
            // Only its own files. Never fall back to the folder: it is shared with other downloads (all of /Movies for a
            // movie), and before a magnet has its file list that would be somebody else's video.
            const sorted = [...files].sort((a, b) => (b.length || 0) - (a.length || 0));
            for (const file of sorted) {
                if (!isVideo(file.name)) continue;
                const fullPath = path.join(baseDir, file.name);
                if (fs.existsSync(fullPath)) return fullPath;
                if (mp4Beside(fullPath) && fs.existsSync(mp4Beside(fullPath))) return mp4Beside(fullPath);
            }
            return null;
        }

        // If baseDir itself is a file
        if (fs.existsSync(baseDir)) {
            const stat = fs.statSync(baseDir);
            if (stat.isFile()) return baseDir;
            if (stat.isDirectory()) {
                const entries = fs.readdirSync(baseDir, { recursive: true });
                let largestFile = null;
                let largestSize = 0;
                for (const entry of entries) {
                    const entryPath = path.join(baseDir, entry);
                    try {
                        const s = fs.statSync(entryPath);
                        if (s.isFile() && videoExtensions.includes(path.extname(entry).toLowerCase())) {
                            if (s.size > largestSize) {
                                largestSize = s.size;
                                largestFile = entryPath;
                            }
                        }
                    } catch (_) {}
                }
                return largestFile;
            }
        }
        return null;
    }

    // Add a new download task
    async addDownload({ magnet, mediaId, imdbId, tmdbId, title, showTitle, type = 'movie', season, episode, poster, year, downloadDir: requestedDir, isPack, sourceIndexer }) {
        if (!magnet) {
            throw new Error('Magnet or torrent URL is required');
        }

        let downloadDir = '/downloads/complete';
        if (requestedDir && typeof requestedDir === 'string' && requestedDir.startsWith('/')) {
            const normDir = path.posix.normalize(requestedDir).replace(/\/+$/, '');
            // checked before anything is created: the nearest folder that exists (links resolved) must be inside the roots
            let existing = normDir || '/';
            while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
            if (isInsideRoots(existing)) {
                try {
                    fs.mkdirSync(normDir, { recursive: true });
                } catch (_) {}
                if (isInsideRoots(normDir)) downloadDir = normDir;
            }
        } else if (type === 'movie' && fs.existsSync(this.moviesDir)) {
            downloadDir = this.moviesDir;
        } else if (type === 'series' && fs.existsSync(this.tvDir)) {
            // one folder per show: <tvDir>/<Show>/Season NN (not one folder per episode)
            const safeTitle = (showTitle || title || 'Show').replace(/[^a-zA-Z0-9 ._-]/g, '').trim() || 'Show';
            const seasonFolder = `Season ${String(season || 1).padStart(2, '0')}`;
            downloadDir = path.join(this.tvDir, safeTitle, seasonFolder);
            try {
                fs.mkdirSync(downloadDir, { recursive: true });
            } catch (_) {}
        }

        const add = () => this.transmission.addTorrent({ filename: magnet, downloadDir });
        let tResult = await add();
        if (tResult.duplicate) {
            // Transmission keeps a finished torrent whose files were deleted, and would download nothing
            const old = (await this.transmission.getTorrents().catch(() => [])).find((t) => t.hashString === tResult.hashString);
            if (old && old.percentDone >= 1 && !hasData(old)) {
                await this.transmission.removeTorrent(old.hashString, false);
                tResult = await add();
            }
        }

        const torrentId = tResult.id;
        const hashString = tResult.hashString;
        const recordId = `dl_${hashString || Date.now()}`;

        const record = {
            id: recordId,
            torrentId,
            hashString,
            mediaId: mediaId || (type === 'series' && season != null && episode != null ? `${imdbId}:${season}:${episode}` : imdbId),
            imdbId: imdbId || null,
            tmdbId: tmdbId || null,
            title: title || tResult.name || 'Unknown Media',
            showTitle: showTitle || null,
            type,
            season: season != null ? Number(season) : null,
            episode: episode != null ? Number(episode) : null,
            isPack: Boolean(isPack),
            sourceIndexer: sourceIndexer || null,
            poster: poster || null,
            year: year || null,
            downloadDir,
            status: 'downloading',
            progress: 0,
            rateDownload: 0,
            rateUpload: 0,
            totalSize: 0,
            eta: -1,
            filePath: null,
            addedAt: new Date().toISOString(),
            completedAt: null
        };

        this.downloads[recordId] = record;
        this.saveDownloads();

        console.log(`[DownloadsManager] Added download: "${record.title}" (ID: ${recordId}, Torrent: ${torrentId})`);
        return record;
    }

    // List all downloads and synchronize with Transmission
    async listDownloads() {
        let activeTorrents = [];
        let reachable = true;
        try {
            activeTorrents = await this.transmission.getTorrents();
        } catch (e) {
            console.warn('[DownloadsManager] Transmission RPC unavailable:', e.message);
            reachable = false;
        }

        const torrentsMap = new Map();
        for (const t of activeTorrents) {
            torrentsMap.set(t.id, t);
            if (t.hashString) torrentsMap.set(t.hashString, t);
        }

        let hasChanges = false;
        const activeList = [];
        const completedList = [];
        const missingList = [];

        for (const id of Object.keys(this.downloads)) {
            const item = this.downloads[id];
            // by hash: Transmission hands out its numeric ids afresh after a restart, so an old id can name another torrent
            // movedOut: the file was organized out of the torrent's folder, so the torrent says nothing about it any more
            const live = item.movedOut ? null : torrentsMap.get(item.hashString || item.torrentId);

            if (live) {
                item.progress = live.percentDone != null ? Number(live.percentDone) : item.progress;
                item.rateDownload = live.rateDownload || 0;
                item.rateUpload = live.rateUpload || 0;
                item.totalSize = live.totalSize || item.totalSize;
                item.eta = live.eta >= 0 ? live.eta : -1;
                item.torrentId = live.id;

                // Status mapping: 0=Stopped, 4=Downloading, 6=Seeding
                if (live.status === 0) {
                    item.status = live.percentDone >= 1 ? 'completed' : 'paused';
                } else if (live.percentDone >= 1 || live.isFinished || live.status === 6) {
                    item.status = 'completed';
                    if (!item.completedAt) item.completedAt = new Date().toISOString();
                } else {
                    item.status = 'downloading';
                }

                // drop a stored path that is not one of this torrent's files (it may be another download's video)
                if (item.filePath && Array.isArray(live.files) && !ownPaths(live).has(item.filePath)) {
                    item.filePath = null;
                    item.repaired = true; // repairing an old record must not start a conversion by itself
                    hasChanges = true;
                }
                if (item.hashString && live.downloadDir && item.downloadDir !== live.downloadDir) {
                    item.downloadDir = live.downloadDir;
                    hasChanges = true;
                }

                // Check for file path
                if (!item.filePath || !fs.existsSync(item.filePath)) {
                    const resolved = this.findMainVideoFile(live.downloadDir, live.files || []);
                    if (resolved) {
                        item.filePath = resolved;
                        hasChanges = true;
                    }
                }

                // If completed and MP4 exists or needs remux
                if (item.status === 'completed' && item.filePath) {
                    const ext = path.extname(item.filePath).toLowerCase();
                    if (ext === '.mkv' || ext === '.avi') {
                        const mp4Path = item.filePath.replace(/\.(mkv|avi)$/i, '.mp4');
                        if (fs.existsSync(mp4Path)) {
                            item.filePath = mp4Path;
                            hasChanges = true;
                        } else if (!item.repaired) {
                            this.remuxToFaststartMp4(item.filePath);
                        }
                    }
                }
                // Transmission still says 100% after the files are deleted
                if (live.percentDone >= 1 && !hasData(live)) item.status = 'missing';
            } else if (reachable) {
                // not in Transmission anymore: the file must be in the folder this download was saved to
                if (item.filePath && item.downloadDir && !item.filePath.startsWith(path.join(item.downloadDir, path.sep))) {
                    item.filePath = null;
                    hasChanges = true;
                }
                if (item.filePath && fs.existsSync(item.filePath)) {
                    item.status = 'completed';
                    item.progress = 1;
                } else {
                    item.status = 'missing';
                }
            }

            if (item.status === 'missing') {
                missingList.push(item);
            } else if (item.status === 'completed') {
                completedList.push(item);
            } else {
                activeList.push(item);
            }
        }

        if (hasChanges) {
            this.saveDownloads();
        }

        // Also discover any pre-existing files in /Movies and /TV not tracked yet
        const localDiscovered = this.discoverLocalLibrary();

        // Disk stats
        const disk = this.getDiskStats();

        return {
            active: activeList,
            completed: completedList,
            missing: missingList, // the files are gone: neither running nor on the server
            localDiscovered,
            disk
        };
    }

    // Discover existing movies and TV shows from host volumes
    discoverLocalLibrary() {
        const discovered = [];
        const videoExtensions = ['.mp4', '.mkv', '.webm'];

        // 1. Scan movies dir
        if (fs.existsSync(this.moviesDir)) {
            try {
                const items = fs.readdirSync(this.moviesDir);
                for (const item of items) {
                    if (item.startsWith('.')) continue;
                    const itemPath = path.join(this.moviesDir, item);
                    const stat = fs.statSync(itemPath);
                    if (stat.isFile() && videoExtensions.includes(path.extname(item).toLowerCase())) {
                        discovered.push({
                            id: `local_mov_${Buffer.from(item).toString('hex').slice(0, 16)}`,
                            title: item.replace(/\.[^/.]+$/, '').replace(/[._]/g, ' '),
                            type: 'movie',
                            filePath: itemPath,
                            size: stat.size,
                            modifiedAt: stat.mtime.toISOString()
                        });
                    } else if (stat.isDirectory()) {
                        const mainVideo = this.findMainVideoFile(itemPath, null);
                        if (mainVideo) {
                            const vStat = fs.statSync(mainVideo);
                            discovered.push({
                                id: `local_mov_${Buffer.from(item).toString('hex').slice(0, 16)}`,
                                title: item.replace(/[._]/g, ' '),
                                type: 'movie',
                                filePath: mainVideo,
                                size: vStat.size,
                                modifiedAt: vStat.mtime.toISOString()
                            });
                        }
                    }
                }
            } catch (e) {
                console.error('[DownloadsManager] Scan /Movies error:', e);
            }
        }

        // 2. Scan TV dir
        if (fs.existsSync(this.tvDir)) {
            try {
                const shows = fs.readdirSync(this.tvDir);
                for (const show of shows) {
                    if (show.startsWith('.')) continue;
                    const showPath = path.join(this.tvDir, show);
                    const stat = fs.statSync(showPath);
                    if (stat.isDirectory()) {
                        const videoFiles = [];
                        const walk = (dir) => {
                            const entries = fs.readdirSync(dir);
                            for (const entry of entries) {
                                if (entry.startsWith('.')) continue;
                                const entryPath = path.join(dir, entry);
                                const s = fs.statSync(entryPath);
                                if (s.isDirectory()) walk(entryPath);
                                else if (s.isFile() && videoExtensions.includes(path.extname(entry).toLowerCase())) {
                                    videoFiles.push({ path: entryPath, name: entry, size: s.size });
                                }
                            }
                        };
                        try { walk(showPath); } catch (_) {}
                        
                        if (videoFiles.length > 0) {
                            discovered.push({
                                id: `local_tv_${Buffer.from(show).toString('hex').slice(0, 16)}`,
                                title: show.replace(/[._]/g, ' '),
                                type: 'series',
                                episodeCount: videoFiles.length,
                                episodes: videoFiles.map(v => ({
                                    name: v.name,
                                    filePath: v.path,
                                    size: v.size
                                }))
                            });
                        }
                    }
                }
            } catch (e) {
                console.error('[DownloadsManager] Scan /TV error:', e);
            }
        }

        return discovered;
    }

    // Get disk statistics
    getDiskStats() {
        try {
            // Using statfsSync if available in Node 19+
            if (fs.statfsSync) {
                const stats = fs.statfsSync(fs.existsSync('/Movies') ? '/Movies' : '/downloads');
                const total = stats.blocks * stats.bsize;
                const free = stats.bavail * stats.bsize;
                const used = total - free;
                return {
                    totalBytes: total,
                    freeBytes: free,
                    usedBytes: used,
                    totalGB: Math.round(total / (1024 * 1024 * 1024)),
                    freeGB: Math.round(free / (1024 * 1024 * 1024)),
                    usedGB: Math.round(used / (1024 * 1024 * 1024)),
                    percentUsed: Math.round((used / total) * 100)
                };
            }
        } catch (_) {}

        return {
            totalBytes: 1000 * 1024 * 1024 * 1024,
            freeBytes: 175 * 1024 * 1024 * 1024,
            usedBytes: 825 * 1024 * 1024 * 1024,
            totalGB: 1000,
            freeGB: 175,
            usedGB: 825,
            percentUsed: 82
        };
    }

    // Check media status by mediaId
    async checkMedia(mediaId) {
        if (!mediaId) return { downloaded: false };

        await this.listDownloads();

        for (const item of Object.values(this.downloads)) {
            if ((item.mediaId === mediaId || item.imdbId === mediaId) && item.status !== 'missing') {
                return {
                    downloaded: item.status === 'completed',
                    status: item.status,
                    progress: item.progress,
                    rateDownload: item.rateDownload,
                    eta: item.eta,
                    id: item.id,
                    streamUrl: item.status === 'completed' ? `/api/downloads/stream/${item.id}` : null,
                    title: item.title
                };
            }
        }

        return { downloaded: false };
    }

    // Perform an action: pause, resume, delete
    async actionDownload(id, action, deleteLocalData = false) {
        const item = this.downloads[id];
        if (!item) throw new Error(`Download ${id} not found`);

        const torrent = item.hashString || item.torrentId;
        if (action === 'pause') {
            await this.transmission.stopTorrents(torrent);
            item.status = 'paused';
            this.saveDownloads();
        } else if (action === 'resume') {
            await this.transmission.startTorrents(torrent);
            item.status = 'downloading';
            this.saveDownloads();
        } else if (action === 'delete') {
            // settle which file is this download's own while Transmission can still list its files
            let owned = null;
            if (deleteLocalData) {
                const live = (await this.transmission.getTorrents().catch(() => [])).find((t) => (item.hashString ? t.hashString === item.hashString : t.id === item.torrentId));
                if (live && item.filePath && ownPaths(live).has(item.filePath)) owned = item.filePath;
                else if (item.filePath) console.warn(`[DownloadsManager] kept a file that could not be matched to "${item.title}"`);
            }
            if (item.torrentId) {
                try {
                    await this.transmission.removeTorrent(torrent, deleteLocalData);
                } catch (e) {
                    console.warn('[DownloadsManager] Remove from transmission failed:', e.message);
                }
            }
            if (owned && isInsideRoots(owned) && fs.existsSync(owned)) {
                try {
                    fs.unlinkSync(owned);
                } catch (e) {
                    console.warn('[DownloadsManager] File deletion failed:', e.message);
                }
            }
            delete this.downloads[id];
            this.saveDownloads();
        }

        return { success: true, id, action };
    }

    // Remux MKV to faststart MP4 in background for instant web range streaming
    freeBytes(dir) {
        try {
            const s = fs.statfsSync(dir);
            return s.bavail * s.bsize;
        } catch (_) {
            return Infinity; // cannot tell: do not block
        }
    }

    remuxToFaststartMp4(filePath) {
        if (!filePath || !fs.existsSync(filePath)) return;
        const ext = path.extname(filePath).toLowerCase();
        if (ext !== '.mkv' && ext !== '.avi') return;
        const mp4Path = filePath.replace(/\.(mkv|avi)$/i, '.mp4');
        if (fs.existsSync(mp4Path)) return;
        if (!this.remuxingJobs) this.remuxingJobs = new Set();
        if (this.remuxingJobs.has(filePath)) return;
        if (this.freeBytes(path.dirname(filePath)) < fs.statSync(filePath).size + REMUX_HEADROOM) return;

        this.remuxingJobs.add(filePath);
        console.log(`[DownloadsManager] Background remuxing to faststart MP4: ${path.basename(filePath)}`);
        const { spawn, execFile } = require('child_process');
        const tmpMp4 = `${mp4Path}.tmp.mp4`;
        // the video codec first: Safari plays HEVC in MP4 only when it is tagged hvc1 (a copy from MKV is tagged hev1)
        execFile('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', filePath],
            { timeout: 60000 }, (_err, out) => this._remux(filePath, mp4Path, tmpMp4, String(out || '').trim().split('\n')[0], spawn));
    }

    _remux(filePath, mp4Path, tmpMp4, videoCodec, spawn) {
        const proc = spawn('ffmpeg', DownloadsManager.remuxArgs(filePath, tmpMp4, videoCodec));
        proc.on('error', () => { this.remuxingJobs.delete(filePath); });

        proc.on('close', (code) => {
            this.remuxingJobs.delete(filePath);
            if (code === 0 && fs.existsSync(tmpMp4)) {
                try {
                    fs.renameSync(tmpMp4, mp4Path);
                    console.log(`[DownloadsManager] Successfully created faststart MP4: ${path.basename(mp4Path)}`);
                    let updated = false;
                    for (const item of Object.values(this.downloads)) {
                        if (item.filePath === filePath) {
                            item.filePath = mp4Path;
                            updated = true;
                        }
                    }
                    if (updated) this.saveDownloads();
                } catch (e) {
                    console.error('[DownloadsManager] Failed to rename remuxed MP4:', e);
                }
            } else {
                console.warn(`[DownloadsManager] Remux failed for ${path.basename(filePath)} (code ${code})`);
                try { fs.unlinkSync(tmpMp4); } catch (_) {}
            }
        });
    }

    /** ffmpeg arguments for the background remux: video copied (HEVC tagged hvc1), first audio track as stereo AAC. */
    static remuxArgs(filePath, tmpMp4, videoCodec) {
        return [
            '-y',
            '-i', filePath,
            '-map', '0:v:0',
            '-map', '0:a:0?',
            '-sn',
            '-c:v', 'copy',
            ...(videoCodec === 'hevc' ? ['-tag:v', 'hvc1'] : []),
            '-c:a', 'aac',
            '-ac', '2',
            '-b:a', '192k',
            '-movflags', '+faststart',
            tmpMp4
        ];
    }

    resolveMediaPath(idOrFilePath) {
        let targetPath = null;

        if (this.downloads[idOrFilePath]) {
            targetPath = this.downloads[idOrFilePath].filePath;
        } else if (fs.existsSync(idOrFilePath)) {
            targetPath = idOrFilePath;
        } else {
            // 1. Try base64 decoded path
            try {
                const decoded = Buffer.from(idOrFilePath, 'base64').toString('utf8');
                if (fs.existsSync(decoded)) targetPath = decoded;
            } catch (_) {}

            // 2. Try matching discovered items
            if (!targetPath) {
                const discovered = this.discoverLocalLibrary();
                for (const d of discovered) {
                    if (d.id === idOrFilePath) {
                        targetPath = d.filePath;
                        break;
                    }
                    if (Array.isArray(d.episodes)) {
                        for (const ep of d.episodes) {
                            const epId = `local_ep_${Buffer.from(ep.filePath).toString('hex').slice(0, 16)}`;
                            if (epId === idOrFilePath || ep.filePath === idOrFilePath) {
                                targetPath = ep.filePath;
                                break;
                            }
                        }
                    }
                    if (targetPath) break;
                }
            }
        }

        return targetPath;
    }

    // Range-capable HTTP media streaming with automatic MP4 optimization
    streamMedia(req, res, idOrFilePath) {
        let targetPath = this.resolveMediaPath(idOrFilePath);

        // The id may be an absolute path or base64 path: never serve anything outside the media roots
        // (otherwise any login could read data/cinema.db, stream_secret.key, /proc/self/environ, ...).
        if (targetPath && !isInsideRoots(targetPath)) {
            console.warn('[DownloadsManager] refused to stream a path outside the media roots');
            return res.status(404).json({ error: 'Media file not found on disk' });
        }

        if (!targetPath || !fs.existsSync(targetPath)) {
            return res.status(404).json({ error: 'Media file not found on disk' });
        }

        // direct=1 (the desktop player, mpv): it plays the original file as stored, with every track. Skip the
        // MKV/AVI -> MP4 sibling swap and the background faststart remux, which only exist to make browsers
        // happy (the remux writes a new multi-GB file next to the original). Everything else is unchanged.
        const direct = req.query.direct === '1';

        // If target is MKV/AVI, check if an MP4 counterpart already exists on disk
        const initialExt = path.extname(targetPath).toLowerCase();
        if (!direct && (initialExt === '.mkv' || initialExt === '.avi')) {
            const mp4Candidate = targetPath.replace(/\.(mkv|avi)$/i, '.mp4');
            if (fs.existsSync(mp4Candidate)) {
                targetPath = mp4Candidate;
            } else {
                this.remuxToFaststartMp4(targetPath);
            }
        }

        const stat = fs.statSync(targetPath);
        const fileSize = stat.size;
        const ext = path.extname(targetPath).toLowerCase();
        const isMkv = ext === '.mkv' || ext === '.avi';
        const isDownload = req.query.download === '1' || req.query.dl === '1' || req.query.raw === '1';
        const forceRaw = req.query.raw === '1' || direct; // never live-remux a direct request
        const filename = path.basename(targetPath);
        const disposition = isDownload ? `attachment; filename="${encodeURIComponent(filename)}"` : `inline; filename="${encodeURIComponent(filename)}"`;

        let mimeType = 'video/mp4';
        if (ext === '.mkv') mimeType = 'video/x-matroska';
        else if (ext === '.webm') mimeType = 'video/webm';
        else if (ext === '.avi') mimeType = 'video/x-msvideo';
        else if (ext === '.mov') mimeType = 'video/quicktime';

        if (req.method === 'OPTIONS') {
            res.writeHead(200, {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
                'Access-Control-Allow-Headers': 'Range, Content-Type, Accept, Origin',
                'Access-Control-Max-Age': '86400'
            });
            return res.end();
        }

        if (req.method === 'HEAD') {
            res.writeHead(200, {
                'Content-Type': isMkv && !forceRaw ? 'video/mp4' : mimeType,
                'Content-Length': fileSize,
                'Accept-Ranges': 'bytes',
                'Content-Disposition': disposition,
                'Cache-Control': 'private, no-store',
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
                'Access-Control-Allow-Headers': 'Range, Content-Type, Accept, Origin',
                'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, Content-Type, Content-Disposition'
            });
            return res.end();
        }

        // 1. If MKV/AVI and not downloading raw, live remux on-the-fly to MP4
        if (isMkv && !isDownload && !forceRaw) {
            const { spawn } = require('child_process');
            const startSec = parseFloat(req.query.t || req.query.start || '0');
            console.log(`[StreamMedia] Live remuxing to fragmented MP4: ${path.basename(targetPath)} (start: ${startSec}s)`);

            const ffmpegArgs = ['-hide_banner', '-loglevel', 'error'];
            if (startSec > 0) {
                ffmpegArgs.push('-ss', String(startSec));
            }
            ffmpegArgs.push(
                '-i', targetPath,
                '-map', '0:v:0',
                '-map', '0:a:0?',
                '-sn',
                '-c:v', 'copy',
                '-c:a', 'aac',
                '-ac', '2',
                '-b:a', '192k',
                '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
                '-f', 'mp4',
                'pipe:1'
            );

            res.writeHead(200, {
                'Content-Type': 'video/mp4',
                'Content-Disposition': disposition,
                'Cache-Control': 'private, no-store',
                'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, Content-Type, Content-Disposition'
            });

            const ffmpegProc = spawn('ffmpeg', ffmpegArgs);
            ffmpegProc.stdout.pipe(res);

            ffmpegProc.stderr.on('data', (data) => {
                console.warn('[FFmpeg stderr]:', data.toString());
            });

            req.on('close', () => {
                try { ffmpegProc.kill('SIGKILL'); } catch (_) {}
            });
            return;
        }

        // 2. Direct Range Streaming (for MP4/WebM or explicit downloads)
        const range = req.headers.range;
        const m = range ? /^bytes=(\d*)-(\d*)$/.exec(String(range).trim()) : null;

        if (m && (m[1] !== '' || m[2] !== '')) {
            let start;
            let end;
            if (m[1] === '') {
                const suffix = Number(m[2]);
                if (!Number.isFinite(suffix) || suffix <= 0) {
                    res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
                    return;
                }
                start = Math.max(0, fileSize - suffix);
                end = fileSize - 1;
            } else {
                start = Number(m[1]);
                end = m[2] === '' ? fileSize - 1 : Math.min(Number(m[2]), fileSize - 1);
            }

            if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= fileSize || fileSize === 0) {
                res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
                return;
            }

            const chunksize = (end - start) + 1;
            const fileStream = fs.createReadStream(targetPath, { start, end });
            fileStream.on('error', () => res.destroy());

            const headers = {
                'Content-Range': `bytes ${start}-${end}/${fileSize}`,
                'Accept-Ranges': 'bytes',
                'Content-Length': chunksize,
                'Content-Type': mimeType,
                'Content-Disposition': disposition,
                'Cache-Control': 'private, no-store',
                'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, Content-Type, Content-Disposition'
            };

            res.writeHead(206, headers);
            fileStream.pipe(res);

            req.on('close', () => {
                fileStream.destroy();
            });
        } else {
            const headers = {
                'Content-Length': fileSize,
                'Content-Type': mimeType,
                'Accept-Ranges': 'bytes',
                'Content-Disposition': disposition,
                'Cache-Control': 'private, no-store',
                'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, Content-Type, Content-Disposition'
            };
            res.writeHead(200, headers);
            const fullStream = fs.createReadStream(targetPath);
            fullStream.on('error', () => res.destroy());
            req.on('close', () => fullStream.destroy());
            fullStream.pipe(res);
        }
    }
}

module.exports = DownloadsManager;
