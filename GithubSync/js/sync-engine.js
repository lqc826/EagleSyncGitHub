/**
 * 同步引擎 - 核心同步逻辑
 * 严格保持 Eagle 库原始目录结构，不做任何重命名或路径转换
 *
 * Eagle 库结构：
 *   images/
 *     <itemId>.info/
 *       <原始文件名>.ext   (如 3df6cd3a6352dec58d7414629f2b8a46.jpg)
 *       metadata.json
 *   actions.json
 *   metadata.json
 *   tags.json
 *   mtime.json
 *   saved-filters.json
 */
class SyncEngine {
    constructor(gitManager, eagleApi, config, logger) {
        this.git = gitManager;
        this.eagle = eagleApi;
        this.config = config;
        this.logger = logger;
        this._fs = require('fs');
        this._fsPromises = require('fs').promises;
        this._path = require('path');
        this._crypto = require('crypto');
        this._busy = false;
        this._onProgress = null;
    }

    onProgress(cb) { this._onProgress = cb; }

    _progress(action, percent, message) {
        if (this._onProgress) this._onProgress({ action, percent, message });
    }

    get isBusy() { return this._busy; }

    // ==================== 工具方法 ====================

    /**
     * 计算文件 SHA256 哈希
     */
    async _fileHash(filePath) {
        return new Promise((resolve, reject) => {
            const hash = this._crypto.createHash('sha256');
            const stream = this._fs.createReadStream(filePath);
            stream.on('data', d => hash.update(d));
            stream.on('end', () => resolve(hash.digest('hex')));
            stream.on('error', reject);
        });
    }

    /**
     * 需要忽略的文件夹名称
     */
    static get IGNORED_DIRS() { return ['backup']; }

    /**
     * 检查路径中是否包含需要忽略的文件夹
     */
    _shouldIgnoreDir(name) {
        return SyncEngine.IGNORED_DIRS.includes(name.toLowerCase());
    }



    /**
     * 递归复制目录（保持原始结构，不做任何重命名，忽略 backup 文件夹）
     * 直接覆盖目标文件，不创建额外目录层级
     */
    async _copyDir(src, dest) {
        if (!this._fs.existsSync(dest)) {
            this._fs.mkdirSync(dest, { recursive: true });
        }
        const entries = await this._fsPromises.readdir(src, { withFileTypes: true });
        for (const entry of entries) {
            // 忽略 backup 文件夹
            if (entry.isDirectory() && this._shouldIgnoreDir(entry.name)) {
                continue;
            }
            const srcPath = this._path.join(src, entry.name);
            const destPath = this._path.join(dest, entry.name);
            if (entry.isDirectory()) {
                await this._copyDir(srcPath, destPath);
            } else {
                // 直接覆盖目标文件，保持原文件名和路径不变
                await this._fsPromises.copyFile(srcPath, destPath);
            }
        }
    }

    /**
     * 精确同步目录：复制源到目标，并删除目标中源不存在的文件（忽略 backup 文件夹）
     * 确保目标目录与源目录结构完全一致
     */
    async _syncDir(src, dest) {
        if (!this._fs.existsSync(dest)) {
            this._fs.mkdirSync(dest, { recursive: true });
        }

        const srcEntries = await this._fsPromises.readdir(src, { withFileTypes: true });
        const srcNames = new Set(srcEntries.map(e => e.name));

        // 1. 删除目标中源不存在的文件/目录（忽略 backup）
        if (this._fs.existsSync(dest)) {
            const destEntries = await this._fsPromises.readdir(dest, { withFileTypes: true });
            for (const entry of destEntries) {
                if (entry.isDirectory() && this._shouldIgnoreDir(entry.name)) continue;
                if (!srcNames.has(entry.name)) {
                    const destPath = this._path.join(dest, entry.name);
                    await this._fsPromises.rm(destPath, { recursive: true, force: true });
                }
            }
        }

        // 2. 复制源到目标
        for (const entry of srcEntries) {
            if (entry.isDirectory() && this._shouldIgnoreDir(entry.name)) continue;
            const srcPath = this._path.join(src, entry.name);
            const destPath = this._path.join(dest, entry.name);
            if (entry.isDirectory()) {
                await this._syncDir(srcPath, destPath);
            } else {
                await this._fsPromises.copyFile(srcPath, destPath);
            }
        }
    }

    /**
     * 计算目录总大小（字节），用于大文件检测（忽略 backup 文件夹）
     */
    _getDirSize(dirPath) {
        let totalSize = 0;
        try {
            const entries = this._fs.readdirSync(dirPath);
            for (const name of entries) {
                if (this._shouldIgnoreDir(name)) continue;
                const fp = this._path.join(dirPath, name);
                const stat = this._fs.statSync(fp);
                if (stat.isFile()) {
                    totalSize += stat.size;
                } else if (stat.isDirectory()) {
                    totalSize += this._getDirSize(fp);
                }
            }
        } catch (e) { /* ignore */ }
        return totalSize;
    }

    /**
     * GitHub 单文件大小限制（100MB）
     */
    static get FILE_SIZE_LIMIT() { return 100 * 1024 * 1024; }

    /**
     * 检查目录中是否有超过 GitHub 限制的大文件（忽略 backup 文件夹）
     * @returns {string[]} 超限文件名列表
     */
    _findOversizedFiles(dirPath) {
        const oversized = [];
        try {
            const entries = this._fs.readdirSync(dirPath);
            for (const name of entries) {
                if (this._shouldIgnoreDir(name)) continue;
                const fp = this._path.join(dirPath, name);
                const stat = this._fs.statSync(fp);
                if (stat.isFile() && stat.size > SyncEngine.FILE_SIZE_LIMIT) {
                    oversized.push({ name, size: stat.size });
                }
            }
        } catch (e) { /* ignore */ }
        return oversized;
    }

    /**
     * 计算目录内容的哈希（用于变更检测，忽略 backup 文件夹）
     * 只使用文件名+文件大小，不使用 mtime（copyFile 不保留 mtime 会导致误判）
     */
    _dirContentHash(dirPath) {
        try {
            const entries = this._fs.readdirSync(dirPath);
            const parts = [];
            for (const name of entries.sort()) {
                if (this._shouldIgnoreDir(name)) continue;
                const fp = this._path.join(dirPath, name);
                const stat = this._fs.statSync(fp);
                if (stat.isFile()) {
                    parts.push(`${name}:${stat.size}`);
                }
            }
            return this._crypto.createHash('md5').update(parts.join('|')).digest('hex');
        } catch (e) {
            return '';
        }
    }

    /**
     * 获取 Eagle 库路径
     */
    _getLibraryPath() {
        return this.eagle.getLibraryPath();
    }

    /**
     * Eagle 库的 images 目录
     */
    _getImagesPath() {
        return this._path.join(this._getLibraryPath(), 'images');
    }

    /**
     * 判断仓库路径是否就是 Eagle 库本身（直接模式）
     * 在直接模式下，git 直接管理 Eagle 库，无需文件拷贝
     */
    _isDirectMode() {
        const repoPath = this._path.resolve(this.config.getSyncRepoPath());
        const libPath = this._path.resolve(this._getLibraryPath());
        return repoPath === libPath;
    }

    /**
     * 重新构建同步状态（以本地库为准）
     */
    async _rebuildStateFromLocal() {
        const state = this._readState();
        const prevItems = state.items || {};
        const newItems = {};
        let added = 0, modified = 0, deleted = 0;

        const imagesPath = this._getImagesPath();
        const infoDirs = this._fs.existsSync(imagesPath)
            ? this._fs.readdirSync(imagesPath).filter(n => n.endsWith('.info') && !this._shouldIgnoreDir(n))
            : [];

        for (const dirName of infoDirs) {
            const itemId = dirName.replace('.info', '');
            const dirPath = this._path.join(imagesPath, dirName);
            const contentHash = this._dirContentHash(dirPath);
            newItems[itemId] = { dirName, contentHash, syncedAt: Date.now() };
            if (!prevItems[itemId]) {
                added++;
            } else if (prevItems[itemId].contentHash !== contentHash) {
                modified++;
            }
        }

        for (const id of Object.keys(prevItems)) {
            if (!newItems[id]) deleted++;
        }

        // 根目录 JSON 哈希
        const rootJsonFiles = ['actions.json', 'metadata.json', 'tags.json', 'mtime.json', 'saved-filters.json'];
        if (!state.rootFiles) state.rootFiles = {};
        for (const jsonFile of rootJsonFiles) {
            const filePath = this._path.join(this._getLibraryPath(), jsonFile);
            if (this._fs.existsSync(filePath)) {
                try {
                    state.rootFiles[jsonFile] = await this._fileHash(filePath);
                } catch (e) { /* ignore */ }
            } else if (state.rootFiles[jsonFile]) {
                delete state.rootFiles[jsonFile];
            }
        }

        state.items = newItems;
        state.deletedItems = {};
        this._writeState(state);
        return { added, modified, deleted };
    }

    // ==================== 同步状态文件 ====================

    _readState() {
        const statePath = this._path.join(this.config.getSyncRepoPath(), '.sync_state.json');
        try {
            if (this._fs.existsSync(statePath)) {
                return JSON.parse(this._fs.readFileSync(statePath, 'utf-8'));
            }
        } catch (e) {
            this.logger.warn('同步状态文件读取失败，将重建');
        }
        return { version: 2, lastSyncTime: null, libraryPath: '', items: {}, rootFiles: {} };
    }

    _writeState(state) {
        const statePath = this._path.join(this.config.getSyncRepoPath(), '.sync_state.json');
        state.lastSyncTime = new Date().toISOString();
        state.libraryPath = this._getLibraryPath();
        this._fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
    }

    // ==================== 上传 ====================

    /**
     * 上传（公开接口）：带 _busy 锁保护
     */
    async upload() {
        if (this._busy) throw new Error('操作进行中，请稍候');
        this._busy = true;
        try {
            return await this._doForcePush();
        } finally {
            this._busy = false;
        }
    }



    /**
     * 以云为主同步（公开接口）：云端全量覆盖本地
     */
    async cloudSync() {
        if (this._busy) throw new Error('操作进行中，请稍候');
        this._busy = true;
        try {
            return await this._doCloudSync();
        } finally {
            this._busy = false;
        }
    }

    /**
     * 安全拉取（公开接口）：获取云端更新但保留本地未上传内容
     */
    async safePull() {
        if (this._busy) throw new Error('操作进行中，请稍候');
        this._busy = true;
        try {
            return await this._doSafePull();
        } finally {
            this._busy = false;
        }
    }



    /**
     * 覆盖推送（内部实现）：以本地库为准，全量覆盖远端
     */
    async _doForcePush() {
        this._progress('upload', 0, '准备本地为主同步...');
        this.logger.info('========== 开始本地为主同步 ==========');

        const directMode = this._isDirectMode();
        const repoPath = this.config.getSyncRepoPath();
        const libraryPath = this._getLibraryPath();

        // 1. 初始化仓库
        this._progress('upload', 5, '检查仓库...');
        await this.git.initRepo();

        // 2. 独立仓库模式：将仓库内容完全同步为本地库
        if (!directMode) {
            this._progress('upload', 15, '同步本地库到仓库...');
            const repoImagesDir = this._path.join(repoPath, 'images');
            const localImagesDir = this._getImagesPath();

            if (this._fs.existsSync(localImagesDir)) {
                await this._syncDir(localImagesDir, repoImagesDir);
            } else if (this._fs.existsSync(repoImagesDir)) {
                await this._fsPromises.rm(repoImagesDir, { recursive: true, force: true });
            }

            // 根目录 JSON 文件同步（不存在则删除仓库对应文件）
            const rootJsonFiles = ['actions.json', 'metadata.json', 'tags.json', 'mtime.json', 'saved-filters.json'];
            for (const jsonFile of rootJsonFiles) {
                const srcFile = this._path.join(libraryPath, jsonFile);
                const destFile = this._path.join(repoPath, jsonFile);
                if (this._fs.existsSync(srcFile)) {
                    try { await this._fsPromises.copyFile(srcFile, destFile); } catch (e) { /* ignore */ }
                } else if (this._fs.existsSync(destFile)) {
                    try { await this._fsPromises.rm(destFile, { force: true }); } catch (e) { /* ignore */ }
                }
            }
        }

        // 3. 重建状态（以本地为准）
        this._progress('upload', 55, '重建同步状态...');
        const stats = await this._rebuildStateFromLocal();

        // 4. 提交并强制推送
        this._progress('upload', 75, '提交变更...');
        await this.git.add(['-A']);

        const msg = `Local Sync: +${stats.added} ~${stats.modified} -${stats.deleted} [${new Date().toISOString()}]`;
        const committed = await this.git.commit(msg);

        if (committed) {
            this._progress('upload', 90, '推送到 GitHub...');
            await this.git.pushForce();
        }

        this._progress('upload', 100, '本地为主同步完成');
        this.logger.success(`本地为主同步完成！新增 ${stats.added}，修改 ${stats.modified}，删除 ${stats.deleted}`);
        return stats;
    }

    async _getRemoteFileList() {
        let remoteRef = null;
        let remoteFiles = [];
        try {
            const { stdout } = await this.git._exec(['ls-tree', '-r', '--name-only', 'origin/main'], { timeout: this.config.getTimeout('lsRemote') });
            remoteRef = 'origin/main';
            remoteFiles = stdout ? stdout.split('\n').filter(Boolean) : [];
        } catch (e) {
            try {
                const { stdout } = await this.git._exec(['ls-tree', '-r', '--name-only', 'origin/master'], { timeout: this.config.getTimeout('lsRemote') });
                remoteRef = 'origin/master';
                remoteFiles = stdout ? stdout.split('\n').filter(Boolean) : [];
            } catch (e2) {
                this.logger.warn('无法获取远程文件列表');
            }
        }
        return { remoteRef, remoteFiles };
    }

    async _getLocalDirtyState() {
        const state = this._readState();
        if (!state.items) state.items = {};
        if (!state.rootFiles) state.rootFiles = {};

        const imagesPath = this._getImagesPath();
        const localInfoDirs = this._fs.existsSync(imagesPath)
            ? this._fs.readdirSync(imagesPath).filter(n => n.endsWith('.info') && !this._shouldIgnoreDir(n))
            : [];

        const dirtyItems = new Set();
        for (const dirName of localInfoDirs) {
            const itemId = dirName.replace('.info', '');
            const dirPath = this._path.join(imagesPath, dirName);
            const currentHash = this._dirContentHash(dirPath);
            const prevHash = state.items[itemId]?.contentHash;
            if (!prevHash || prevHash !== currentHash) {
                dirtyItems.add(itemId);
            }
        }

        const rootJsonFiles = ['actions.json', 'metadata.json', 'tags.json', 'mtime.json', 'saved-filters.json'];
        const dirtyRootFiles = new Set();
        for (const jsonFile of rootJsonFiles) {
            const filePath = this._path.join(this._getLibraryPath(), jsonFile);
            if (this._fs.existsSync(filePath)) {
                try {
                    const currentHash = await this._fileHash(filePath);
                    const prevHash = state.rootFiles[jsonFile];
                    if (prevHash && prevHash !== currentHash) {
                        dirtyRootFiles.add(jsonFile);
                    }
                } catch (e) { /* ignore */ }
            } else if (state.rootFiles[jsonFile]) {
                // 本地删除也视为未上传变更
                dirtyRootFiles.add(jsonFile);
            }
        }

        return { state, dirtyItems, dirtyRootFiles, localInfoDirs };
    }

    async _safeCheckoutFromRemote(remoteRef, remoteFiles, dirtyItems, dirtyRootFiles) {
        if (!remoteRef || remoteFiles.length === 0) return 0;

        const shouldIgnorePath = (filePath) => {
            const parts = filePath.split('/');
            return parts.some(p => this._shouldIgnoreDir(p));
        };

        const safeDirs = new Set();
        const safeRootFiles = new Set();
        for (const file of remoteFiles) {
            if (shouldIgnorePath(file)) continue;
            const parts = file.split('/');
            if (parts.length === 1) {
                if (!dirtyRootFiles.has(file)) {
                    safeRootFiles.add(file);
                }
                continue;
            }
            if (parts[0] === 'images' && parts[1] && parts[1].endsWith('.info')) {
                const itemId = parts[1].replace('.info', '');
                if (!dirtyItems.has(itemId)) {
                    safeDirs.add(`images/${parts[1]}`);
                }
            }
        }

        const checkoutTargets = [...safeRootFiles, ...safeDirs];
        if (checkoutTargets.length === 0) return 0;

        const chunkSize = 50;
        for (let i = 0; i < checkoutTargets.length; i += chunkSize) {
            const chunk = checkoutTargets.slice(i, i + chunkSize);
            await this.git._exec(['checkout', remoteRef, '--', ...chunk], { timeout: this.config.getTimeout('network') });
        }
        return checkoutTargets.length;
    }

    async _scanLocalAndUpdateState() {
        const imagesPath = this._getImagesPath();
        if (!this._fs.existsSync(imagesPath)) {
            const state = this._readState();
            state.items = {};
            this._writeState(state);
            return { imported: 0, updated: 0 };
        }

        const infoDirs = this._fs.readdirSync(imagesPath)
            .filter(name => name.endsWith('.info') && !this._shouldIgnoreDir(name));

        const state = this._readState();
        if (!state.items) state.items = {};

        let updated = 0;
        let imported = 0;
        for (const dirName of infoDirs) {
            const itemId = dirName.replace('.info', '');
            const dirPath = this._path.join(imagesPath, dirName);
            const currentHash = this._dirContentHash(dirPath);
            const prevHash = state.items[itemId]?.contentHash;

            if (!prevHash) {
                imported++;
            } else if (prevHash !== currentHash) {
                updated++;
            }

            state.items[itemId] = {
                dirName: dirName,
                contentHash: currentHash,
                syncedAt: Date.now()
            };
        }

        // 更新根目录 JSON 文件哈希
        const libraryPath = this._getLibraryPath();
        const rootJsonFiles = ['actions.json', 'metadata.json', 'tags.json', 'mtime.json', 'saved-filters.json'];
        if (!state.rootFiles) state.rootFiles = {};
        for (const jsonFile of rootJsonFiles) {
            const filePath = this._path.join(libraryPath, jsonFile);
            if (this._fs.existsSync(filePath)) {
                try {
                    state.rootFiles[jsonFile] = await this._fileHash(filePath);
                } catch (e) { /* ignore */ }
            }
        }

        this._writeState(state);
        return { imported, updated };
    }

    async _doSafePull() {
        this._progress('pull', 0, '准备云端刷新...');
        this.logger.info('========== 开始云端刷新 ==========');

        const directMode = this._isDirectMode();
        this._progress('pull', 5, '检查仓库...');
        await this.git.initRepo();

        // 仅 fetch 获取远端最新
        try {
            await this.git.fetch();
        } catch (e) {
            this.logger.warn(`fetch 远程失败: ${e.message}`);
        }

        const { remoteRef, remoteFiles } = await this._getRemoteFileList();

        if (!remoteRef) {
            this._progress('pull', 100, '无远端数据');
            return { imported: 0, updated: 0 };
        }

        const { dirtyItems, dirtyRootFiles } = await this._getLocalDirtyState();

        if (directMode) {
            this._progress('pull', 25, '安全覆盖远端更新...');
            try {
                await this._safeCheckoutFromRemote(remoteRef, remoteFiles, dirtyItems, dirtyRootFiles);
            } catch (e) {
                this.logger.warn(`安全拉取失败: ${e.message}`);
            }
        } else {
            // 独立仓库：先更新仓库，再安全复制到本地
            try {
                await this.git.pull();
            } catch (e) {
                this.logger.warn(`拉取提示: ${e.message}`);
            }

            const repoPath = this.config.getSyncRepoPath();
            const repoImagesDir = this._path.join(repoPath, 'images');
            const libraryPath = this._getLibraryPath();
            const localImagesDir = this._getImagesPath();

            // 同步根目录 JSON（本地有未上传则跳过）
            const rootJsonFiles = ['actions.json', 'metadata.json', 'tags.json', 'mtime.json', 'saved-filters.json'];
            for (const jsonFile of rootJsonFiles) {
                if (dirtyRootFiles.has(jsonFile)) continue;
                const srcFile = this._path.join(repoPath, jsonFile);
                const destFile = this._path.join(libraryPath, jsonFile);
                if (this._fs.existsSync(srcFile)) {
                    try { await this._fsPromises.copyFile(srcFile, destFile); } catch (e) { /* ignore */ }
                }
            }

            // 同步图片目录（本地有未上传则跳过）
            if (this._fs.existsSync(repoImagesDir)) {
                const repoInfoDirs = this._fs.readdirSync(repoImagesDir)
                    .filter(name => name.endsWith('.info') && !this._shouldIgnoreDir(name));

                for (const dirName of repoInfoDirs) {
                    const itemId = dirName.replace('.info', '');
                    if (dirtyItems.has(itemId)) continue;
                    const repoDir = this._path.join(repoImagesDir, dirName);
                    const localDir = this._path.join(localImagesDir, dirName);
                    try {
                        await this._syncDir(repoDir, localDir);
                    } catch (e) { /* ignore */ }
                }
            }
        }

        this._progress('pull', 70, '更新同步状态...');
        const result = await this._scanLocalAndUpdateState();
        this._progress('pull', 100, '云端刷新完成');
        return result;
    }

    async _doCloudSync() {
        this._progress('pull', 0, '准备云为主同步...');
        this.logger.info('========== 开始云为主同步 ==========');

        const directMode = this._isDirectMode();
        const repoPath = this.config.getSyncRepoPath();
        const libraryPath = this._getLibraryPath();

        this._progress('pull', 5, '检查仓库...');
        await this.git.initRepo();

        if (directMode) {
            try {
                await this.git.fetch();
                const { remoteRef } = await this._getRemoteFileList();

                if (remoteRef) {
                    await this.git._exec(['reset', '--hard', remoteRef], { timeout: this.config.getTimeout('network') });
                    await this.git._exec(['clean', '-fd'], { timeout: this.config.getTimeout('default') });
                } else {
                    this.logger.warn('未检测到远端分支，跳过覆盖');
                }
            } catch (e) {
                this.logger.warn(`云为主同步失败: ${e.message}`);
            }
        } else {
            try {
                await this.git.pull();
            } catch (e) {
                this.logger.warn(`拉取提示: ${e.message}`);
            }


            const repoImagesDir = this._path.join(repoPath, 'images');
            const localImagesDir = this._getImagesPath();

            if (this._fs.existsSync(repoImagesDir)) {
                await this._syncDir(repoImagesDir, localImagesDir);
            } else if (this._fs.existsSync(localImagesDir)) {
                await this._fsPromises.rm(localImagesDir, { recursive: true, force: true });
            }

            // 根目录 JSON 文件同步（不存在则删除本地对应文件）
            const rootJsonFiles = ['actions.json', 'metadata.json', 'tags.json', 'mtime.json', 'saved-filters.json'];
            for (const jsonFile of rootJsonFiles) {
                const srcFile = this._path.join(repoPath, jsonFile);
                const destFile = this._path.join(libraryPath, jsonFile);
                if (this._fs.existsSync(srcFile)) {
                    try { await this._fsPromises.copyFile(srcFile, destFile); } catch (e) { /* ignore */ }
                } else if (this._fs.existsSync(destFile)) {
                    try { await this._fsPromises.rm(destFile, { force: true }); } catch (e) { /* ignore */ }
                }
            }
        }

        this._progress('pull', 70, '更新同步状态...');
        const result = await this._scanLocalAndUpdateState();
        this._progress('pull', 100, '云为主同步完成');
        return result;
    }

    // ==================== 拉取 ====================

    /**
     * 拉取（公开接口）：带 _busy 锁保护
     */
    async pull() {
        if (this._busy) throw new Error('操作进行中，请稍候');
        this._busy = true;
        try {
            return await this._doCloudSync();
        } finally {
            this._busy = false;
        }
    }





    // ==================== 差异检测 ====================

    /**
     * 获取本地与云端的差异统计（轻量级，不做任何文件复制）
     * 
     * @returns {{ localTotal, cloudTotal, localOnly, cloudOnly, modified, deleted }}
     */
    getDiffStats() {
        const fs = this._fs;
        const path = this._path;

        const result = { localTotal: 0, cloudTotal: 0, localOnly: 0, cloudOnly: 0, modified: 0, deleted: 0 };

        try {
            const imagesPath = this._getImagesPath();
            const localInfoDirs = fs.existsSync(imagesPath)
                ? fs.readdirSync(imagesPath).filter(n => n.endsWith('.info') && !this._shouldIgnoreDir(n))
                : [];
            result.localTotal = localInfoDirs.length;
            const localSet = new Set(localInfoDirs);

            const state = this._readState();
            const stateItems = state.items || {};

            if (this._isDirectMode()) {
                const syncedIds = new Set(Object.keys(stateItems));
                result.cloudTotal = syncedIds.size;

                for (const d of localInfoDirs) {
                    const itemId = d.replace('.info', '');
                    if (!syncedIds.has(itemId)) result.localOnly++;
                }

                for (const id of syncedIds) {
                    const dirName = stateItems[id]?.dirName || `${id}.info`;
                    if (!localSet.has(dirName)) result.cloudOnly++;
                }

                // 检测云端已删除（state中标记为deleted的）
                const deletedItems = state.deletedItems || {};
                result.deleted = Object.keys(deletedItems).length;

                const syncedLocalDirs = localInfoDirs.filter(d => {
                    const itemId = d.replace('.info', '');
                    return syncedIds.has(itemId);
                });

                const MAX_CHECK = 50;
                const toCheck = syncedLocalDirs.length <= MAX_CHECK
                    ? syncedLocalDirs
                    : syncedLocalDirs.filter((_, i) => i % Math.ceil(syncedLocalDirs.length / MAX_CHECK) === 0);

                let checkedModified = 0;
                for (const d of toCheck) {
                    const itemId = d.replace('.info', '');
                    const stateHash = stateItems[itemId]?.contentHash;
                    if (stateHash) {
                        const localHash = this._dirContentHash(path.join(imagesPath, d));
                        if (localHash !== stateHash) checkedModified++;
                    }
                }

                if (syncedLocalDirs.length > MAX_CHECK && toCheck.length > 0) {
                    result.modified = Math.round(checkedModified * (syncedLocalDirs.length / toCheck.length));
                } else {
                    result.modified = checkedModified;
                }

            } else {
                const repoPath = this.config.getSyncRepoPath();
                const repoImagesDir = path.join(repoPath, 'images');
                const repoInfoDirs = fs.existsSync(repoImagesDir)
                    ? fs.readdirSync(repoImagesDir).filter(n => n.endsWith('.info') && !this._shouldIgnoreDir(n))
                    : [];
                result.cloudTotal = repoInfoDirs.length;
                const repoSet = new Set(repoInfoDirs);

                for (const d of localInfoDirs) {
                    if (!repoSet.has(d)) result.localOnly++;
                }
                for (const d of repoInfoDirs) {
                    if (!localSet.has(d)) result.cloudOnly++;
                }

                // 检测云端已删除
                const deletedItems = state.deletedItems || {};
                result.deleted = Object.keys(deletedItems).length;

                const commonDirs = localInfoDirs.filter(d => repoSet.has(d));
                const MAX_CHECK = 50;
                const toCheck = commonDirs.length <= MAX_CHECK
                    ? commonDirs
                    : commonDirs.filter((_, i) => i % Math.ceil(commonDirs.length / MAX_CHECK) === 0);

                let checkedModified = 0;
                for (const d of toCheck) {
                    const itemId = d.replace('.info', '');
                    const stateHash = stateItems[itemId]?.contentHash;
                    if (stateHash) {
                        const localHash = this._dirContentHash(path.join(imagesPath, d));
                        if (localHash !== stateHash) checkedModified++;
                    }
                }

                if (commonDirs.length > MAX_CHECK && toCheck.length > 0) {
                    result.modified = Math.round(checkedModified * (commonDirs.length / toCheck.length));
                } else {
                    result.modified = checkedModified;
                }
            }
        } catch (e) {
            // 静默处理，返回默认值
        }

        return result;
    }

    /**
     * 获取详细差异列表（包括每个文件的具体状态）
     * 用于刷新按钮点击后展示差异详情
     * @param {boolean} fetchRemote 是否先拉取远程更新
     * @returns {Promise<{stats, details: Array<{id, dirName, status, info}>}>}
     */
    async getDetailedDiffStats(fetchRemote = false) {
        const fs = this._fs;
        const path = this._path;

        if (fetchRemote) {
            try {
                await this.git.initRepo();
                // 使用 git fetch 获取远程最新状态，不合并
                try {
                    await this.git.fetch();
                } catch (e) {
                    this.logger.warn(`fetch 远程提示: ${e.message}`);
                }

            } catch (e) {
                this.logger.warn(`初始化仓库失败: ${e.message}`);
            }
        }

        const details = [];
        const imagesPath = this._getImagesPath();
        const localInfoDirs = fs.existsSync(imagesPath)
            ? fs.readdirSync(imagesPath).filter(n => n.endsWith('.info') && !this._shouldIgnoreDir(n))
            : [];
        const localSet = new Set(localInfoDirs);

        const state = this._readState();
        const stateItems = state.items || {};
        const deletedItems = state.deletedItems || {};

        let localOnly = 0, cloudOnly = 0, modified = 0, deleted = 0;

        if (this._isDirectMode()) {
            const syncedIds = new Set(Object.keys(stateItems));

            // 本地新增（本地有、state 中没有）
            for (const d of localInfoDirs) {
                const itemId = d.replace('.info', '');
                if (!syncedIds.has(itemId)) {
                    localOnly++;
                    details.push({ id: itemId, dirName: d, status: 'local_only', info: '本地新增，待上传' });
                }
            }

            // 云端有本地没有（state 有、本地没有）
            for (const id of syncedIds) {
                const dirName = stateItems[id]?.dirName || `${id}.info`;
                if (!localSet.has(dirName)) {
                    cloudOnly++;
                    details.push({ id, dirName, status: 'cloud_only', info: '云端存在，本地缺失' });
                }
            }

            // 已修改检测（全量检查用于详细列表）
            for (const d of localInfoDirs) {
                const itemId = d.replace('.info', '');
                if (syncedIds.has(itemId)) {
                    const stateHash = stateItems[itemId]?.contentHash;
                    if (stateHash) {
                        const localHash = this._dirContentHash(path.join(imagesPath, d));
                        if (localHash !== stateHash) {
                            modified++;
                            details.push({ id: itemId, dirName: d, status: 'modified', info: '内容已修改，待同步' });
                        }
                    }
                }
            }

            // 云端已删除的文件
            for (const [id, info] of Object.entries(deletedItems)) {
                deleted++;
                const dirName = info.dirName || `${id}.info`;
                details.push({ id, dirName, status: 'remote_deleted', info: `云端已删除 (${info.deletedAt ? new Date(info.deletedAt).toLocaleString('zh-CN') : '未知时间'})` });
            }

        } else {
            const repoPath = this.config.getSyncRepoPath();
            const repoImagesDir = path.join(repoPath, 'images');
            const repoInfoDirs = fs.existsSync(repoImagesDir)
                ? fs.readdirSync(repoImagesDir).filter(n => n.endsWith('.info') && !this._shouldIgnoreDir(n))
                : [];
            const repoSet = new Set(repoInfoDirs);

            for (const d of localInfoDirs) {
                if (!repoSet.has(d)) {
                    const itemId = d.replace('.info', '');
                    localOnly++;
                    details.push({ id: itemId, dirName: d, status: 'local_only', info: '本地新增，待上传' });
                }
            }

            for (const d of repoInfoDirs) {
                if (!localSet.has(d)) {
                    const itemId = d.replace('.info', '');
                    cloudOnly++;
                    details.push({ id: itemId, dirName: d, status: 'cloud_only', info: '云端存在，本地缺失' });
                }
            }

            const commonDirs = localInfoDirs.filter(d => repoSet.has(d));
            for (const d of commonDirs) {
                const itemId = d.replace('.info', '');
                const localHash = this._dirContentHash(path.join(imagesPath, d));
                const repoHash = this._dirContentHash(path.join(repoImagesDir, d));
                if (localHash !== repoHash) {
                    modified++;
                    details.push({ id: itemId, dirName: d, status: 'modified', info: '内容已修改，待同步' });
                }
            }

            for (const [id, info] of Object.entries(deletedItems)) {
                deleted++;
                const dirName = info.dirName || `${id}.info`;
                details.push({ id, dirName, status: 'remote_deleted', info: `云端已删除 (${info.deletedAt ? new Date(info.deletedAt).toLocaleString('zh-CN') : '未知时间'})` });
            }
        }

        const stats = {
            localTotal: localInfoDirs.length,
            cloudTotal: this._isDirectMode() ? Object.keys(stateItems).length : 0,
            localOnly, cloudOnly, modified, deleted
        };

        return { stats, details };
    }

    /**
     * 深度刷新：先 fetch 远程，对比 git diff 检测云端删除，更新 state
     * @returns {Promise<{stats, details}>}
     */
    async refreshDiff() {
        this.logger.info('========== 刷新差异对比 ==========');

        try {
            await this.git.initRepo();
        } catch (e) {
            this.logger.warn(`仓库初始化失败: ${e.message}`);
            return this.getDetailedDiffStats(false);
        }

        // fetch 远程最新
        try {
            await this.git.fetch();
            this.logger.info('已获取远程最新状态');
        } catch (e) {
            this.logger.warn(`fetch 远程失败: ${e.message}`);
        }


        // 检测云端删除：对比 HEAD 与 FETCH_HEAD
        const state = this._readState();
        if (!state.deletedItems) state.deletedItems = {};

        try {
            // 获取远程分支的文件列表
            let remoteFiles = [];
            try {
                const { stdout } = await this.git._exec(['ls-tree', '-r', '--name-only', 'origin/main'], { timeout: this.config.getTimeout('lsRemote') });
                remoteFiles = stdout ? stdout.split('\n').filter(Boolean) : [];
            } catch (e) {
                try {
                    const { stdout } = await this.git._exec(['ls-tree', '-r', '--name-only', 'origin/master'], { timeout: this.config.getTimeout('lsRemote') });
                    remoteFiles = stdout ? stdout.split('\n').filter(Boolean) : [];
                } catch (e2) {
                    this.logger.warn('无法获取远程文件列表');
                }
            }

            if (remoteFiles.length > 0) {
                // 提取远程 images 目录下的 .info 文件夹名
                const remoteInfoDirs = new Set();
                for (const f of remoteFiles) {
                    const match = f.match(/^images\/([^/]+\.info)\//);
                    if (match) remoteInfoDirs.add(match[1]);
                }

                // 检测 state 中有但远程没有的 = 云端已删除
                const stateItems = state.items || {};
                const newDeleted = {};
                for (const [id, item] of Object.entries(stateItems)) {
                    const dirName = item.dirName || `${id}.info`;
                    if (!remoteInfoDirs.has(dirName)) {
                        // 这个素材在云端已经被删除了
                        if (!state.deletedItems[id]) {
                            newDeleted[id] = true;
                            state.deletedItems[id] = {
                                dirName,
                                deletedAt: Date.now(),
                                contentHash: item.contentHash
                            };
                            this.logger.warn(`检测到云端已删除: ${dirName}`);
                        }
                    }
                }

                // 检测云端恢复（之前标记为已删除，但现在远程又有了）
                for (const [id, info] of Object.entries(state.deletedItems)) {
                    const dirName = info.dirName || `${id}.info`;
                    if (remoteInfoDirs.has(dirName)) {
                        this.logger.info(`云端已恢复: ${dirName}`);
                        delete state.deletedItems[id];
                    }
                }

                if (Object.keys(newDeleted).length > 0) {
                    this.logger.warn(`共检测到 ${Object.keys(newDeleted).length} 个素材在云端被删除`);
                }
            }
        } catch (e) {
            this.logger.warn(`检测云端删除状态失败: ${e.message}`);
        }

        this._writeState(state);

        return this.getDetailedDiffStats(false);
    }

    // ==================== 清理 ====================

    async cleanup() {
        if (this._busy) throw new Error('操作进行中，请稍候');
        this._busy = true;

        try {
            this.logger.info('========== 开始清理 ==========');
            this._progress('cleanup', 0, '准备清理...');

            const repoPath = this.config.getSyncRepoPath();
            if (!this._fs.existsSync(repoPath)) {
                this.logger.info('同步仓库不存在，无需清理');
                this._progress('cleanup', 100, '无需清理');
                return { removedFiles: 0, freedBytes: 0 };
            }

            // 0. 解除锁定 / 恢复中断状态（对齐 SVN cleanup 的效果）
            this._progress('cleanup', 5, '解除锁定/恢复中断状态...');
            await this._cleanupGitState();

            // 1. 获取 Eagle 库当前的 .info 文件夹列表（忽略 backup）
            this._progress('cleanup', 10, '扫描 Eagle 素材...');
            const imagesPath = this._getImagesPath();
            const localInfoDirs = new Set(
                this._fs.existsSync(imagesPath)
                    ? this._fs.readdirSync(imagesPath)
                        .filter(name => name.endsWith('.info') && !this._shouldIgnoreDir(name))
                    : []
            );

            // 2. 扫描仓库中的 images 目录，查找本地已不存在的 .info 文件夹（忽略 backup）
            this._progress('cleanup', 30, '检测孤立文件...');
            const repoImagesDir = this._path.join(repoPath, 'images');
            let removedFiles = 0;
            let freedBytes = 0;

            if (this._fs.existsSync(repoImagesDir)) {
                const repoInfoDirs = this._fs.readdirSync(repoImagesDir)
                    .filter(name => name.endsWith('.info') && !this._shouldIgnoreDir(name));

                for (const dirName of repoInfoDirs) {
                    if (!localInfoDirs.has(dirName)) {
                        const dirPath = this._path.join(repoImagesDir, dirName);
                        try {
                            // 计算大小
                            const files = this._fs.readdirSync(dirPath);
                            for (const f of files) {
                                const fp = this._path.join(dirPath, f);
                                const stat = this._fs.statSync(fp);
                                freedBytes += stat.size;
                            }
                            await this._fsPromises.rm(dirPath, { recursive: true, force: true });
                            removedFiles++;
                        } catch (e) { /* ignore */ }
                    }
                }
            }

            this.logger.info(`清理了 ${removedFiles} 个孤立素材文件夹`);

            // 3. 更新同步状态
            this._progress('cleanup', 50, '更新同步状态...');
            const state = this._readState();
            const stateIds = Object.keys(state.items);
            for (const id of stateIds) {
                const dirName = state.items[id]?.dirName || `${id}.info`;
                if (!localInfoDirs.has(dirName)) {
                    delete state.items[id];
                }
            }
            this._writeState(state);

            // 4. 提交删除
            this._progress('cleanup', 60, '提交变更...');
            try {
                await this.git.add('.');
                await this.git.commit(`Cleanup: removed ${removedFiles} orphaned items`);
                await this.git.push();
            } catch (e) {
                this.logger.warn(`提交清理变更时出错: ${e.message}`);
            }

            // 5. Git GC
            this._progress('cleanup', 80, '优化仓库...');
            try {
                await this.git.gc();
            } catch (e) {
                this.logger.warn(`Git GC 出错: ${e.message}`);
            }

            const freedMB = (freedBytes / 1024 / 1024).toFixed(2);
            this._progress('cleanup', 100, '清理完成');
            this.logger.success(`清理完成！移除 ${removedFiles} 个素材文件夹，释放 ${freedMB} MB`);

            return { removedFiles, freedBytes };

        } finally {
            this._busy = false;
        }
    }
}

window.SyncEngine = SyncEngine;
