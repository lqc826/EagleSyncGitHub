/**
 * Git 操作封装模块 - 通过 child_process 调用系统 git
 */
class GitManager {
    constructor(config, logger) {
        this.config = config;
        this.logger = logger;
        this._execFile = require('child_process').execFile;
        this._path = require('path');
        this._fs = require('fs');
    }

    /**
     * 执行 git 命令
     */
    _exec(args, options = {}) {
        const gitPath = this.config.getGitPath();
        const repoPath = this.config.getSyncRepoPath();
        const timeout = options.timeout || this.config.getTimeout('default');
        const cwd = options.cwd || repoPath;

        return new Promise((resolve, reject) => {
            const env = { ...process.env };
            // 禁止 git 弹出凭据助手，避免与 URL 内嵌 Token 冲突
            env.GIT_TERMINAL_PROMPT = '0';
            env.GIT_ASKPASS = '';
            env.GCM_INTERACTIVE = 'never';

            // 对需要认证的命令，临时禁用 credential helper
            let finalArgs = [...args];
            const authCommands = ['clone', 'push', 'pull', 'fetch'];
            if (authCommands.includes(args[0])) {
                finalArgs = ['-c', 'credential.helper=', ...args];
            }

            this._execFile(gitPath, finalArgs, { cwd, timeout, env, maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) => {
                if (err) {
                    const msg = stderr || err.message;
                    reject(new Error(`git ${args[0]} 失败: ${msg.trim()}`));
                } else {
                    resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
                }
            });
        });
    }

    /**
     * 检测 git 是否可用
     */
    async isGitAvailable() {
        try {
            const { stdout } = await this._exec(['--version'], { cwd: process.cwd() });
            this.logger.info(`检测到 ${stdout}`);
            return true;
        } catch (e) {
            this.logger.error('未检测到 Git，请确保已安装 Git 并添加到 PATH');
            return false;
        }
    }

    /**
     * 验证 Token 和仓库连通性
     * 通过 git ls-remote 测试认证，不会写入任何数据
     * @returns {{ ok: boolean, error: string|null, detail: string|null }}
     */
    async verifyConnection() {
        const remoteUrl = this.config.getRepoUrlWithToken();
        if (!remoteUrl) {
            return { ok: false, error: '配置不完整', detail: '缺少 Token 或仓库地址' };
        }

        // 构造不含 Token 的 URL 用于安全日志输出
        const safeUrl = this.config.get('repoUrl') || remoteUrl.replace(/x-access-token:[^@]+@/, 'x-access-token:***@');
        this.logger.info(`正在验证连接: ${safeUrl}`);

        try {
            // 不使用 --exit-code，避免空仓库返回 exit 2 被当错误
            await this._exec(
                ['-c', 'credential.helper=', 'ls-remote', remoteUrl],
                { cwd: process.cwd(), timeout: this.config.getTimeout('lsRemote') }
            );
            return { ok: true, error: null, detail: null };
        } catch (e) {
            const msg = (e.message || '').toLowerCase();
            const tokenType = this.config.getTokenType();

            // 输出完整错误供调试（隐藏 Token）
            const safeMsg = (e.message || '').replace(/ghp_[a-zA-Z0-9]+/g, 'ghp_***').replace(/github_pat_[a-zA-Z0-9_]+/g, 'github_pat_***');
            this.logger.error(`验证详情: ${safeMsg}`);

            // 认证失败
            if (msg.includes('403') || msg.includes('authentication failed') || msg.includes('could not read username') || msg.includes('invalid credentials') || msg.includes('bad credentials')) {
                if (tokenType === 'fine-grained') {
                    return {
                        ok: false,
                        error: '认证失败(403)',
                        detail: 'Fine-grained Token 需要：\n' +
                               '1. 在 Permissions > Repository permissions 中添加 Contents 权限并设为 Read and write\n' +
                               '2. 在 Repository access 中选择目标仓库\n' +
                               '3. 确认 Token 未过期'
                    };
                } else {
                    return {
                        ok: false,
                        error: '认证失败(403)',
                        detail: 'Classic Token (ghp_) 需要：\n' +
                               '1. 勾选完整的 repo scope 权限\n' +
                               '2. 确认 Token 未过期\n' +
                               '3. 确认你有该仓库的写入权限'
                    };
                }
            }

            // 仓库不存在（404）
            if (msg.includes('not found') || msg.includes('repository') && msg.includes('not exist') || msg.includes('404')) {
                return {
                    ok: false,
                    error: '仓库不存在',
                    detail: '请检查仓库地址是否正确，确认仓库已在 GitHub 上创建'
                };
            }

            // 网络错误
            if (msg.includes('could not resolve host') || msg.includes('unable to access') || msg.includes('timed out') || msg.includes('network')) {
                return {
                    ok: false,
                    error: '网络错误',
                    detail: '无法连接到 GitHub，请检查网络连接或代理设置'
                };
            }

            // 空仓库（ls-remote 对空仓库返回空输出但 exit 0，不会到这里；
            // 但如果用了 --exit-code 会返回 exit 2）
            if (msg.includes('exit code 2') || msg.includes('does not appear to be')) {
                return { ok: true, error: null, detail: '仓库为空（首次使用）' };
            }

            // Windows 系统 credential manager 干扰
            if (msg.includes('credential') || msg.includes('manager') || msg.includes('wincred')) {
                return {
                    ok: false,
                    error: '凭据管理器冲突',
                    detail: '系统凭据管理器可能缓存了旧的认证信息。\n请尝试：\n1. 打开 Windows 凭据管理器，删除 github.com 相关条目\n2. 或在命令行运行: git credential-manager reject host=github.com'
                };
            }

            return {
                ok: false,
                error: '连接失败',
                detail: safeMsg.substring(0, 300)
            };
        }
    }

    /**
     * 初始化仓库（clone 或 init）
     */
    async initRepo() {
        const repoPath = this.config.getSyncRepoPath();
        const gitDir = this._path.join(repoPath, '.git');

        if (this._fs.existsSync(gitDir)) {
            this.logger.info('Git 仓库已存在，跳过初始化');
            // 更新 remote URL（确保不含 Token）
            await this._updateRemote();
            return;
        }

        const remoteUrl = this._getAuthRepoUrl();
        if (!remoteUrl) {
            throw new Error('无法生成仓库地址，请检查配置');
        }


        // 确保父目录存在
        const parentDir = this._path.dirname(repoPath);
        if (!this._fs.existsSync(parentDir)) {
            this._fs.mkdirSync(parentDir, { recursive: true });
        }

        this.logger.info('正在克隆远程仓库...');
        try {
            await this._execWithRetry(['clone', remoteUrl, repoPath], {
                cwd: parentDir,
                timeout: this.config.getTimeout('network')
            });
            this.logger.success('仓库克隆完成');
        } catch (e) {
            // 403 = Token 权限不足或格式问题
            if (e.message.includes('403') || e.message.includes('Write access') || e.message.includes('Authentication failed')) {
                const tokenType = this.config.getTokenType();
                this.logger.error('认证失败(403)，请检查：');
                if (tokenType === 'fine-grained') {
                    this.logger.error('你使用的是 Fine-grained Token，请确保：');
                    this.logger.error('1. Permissions > Repository permissions > Contents 设为 Read and write');
                    this.logger.error('2. Repository access 中已选择目标仓库');
                    this.logger.error('3. Token 未过期');
                } else {
                    this.logger.error('1. Token 是否有 repo 权限（勾选了完整 repo scope）');
                    this.logger.error('2. Token 是否过期');
                    this.logger.error('3. 仓库地址是否正确，且你有该仓库的写入权限');
                }
                throw new Error('GitHub 认证失败(403)，请检查 Token 权限和仓库地址');
            }
            // clone 失败，尝试 init + remote add（空仓库或 404）
            if (e.message.includes('empty') || e.message.includes('not found') || e.message.includes('128')) {
                this.logger.warn('远程仓库为空或不存在，尝试初始化本地仓库');
                if (!this._fs.existsSync(repoPath)) {
                    this._fs.mkdirSync(repoPath, { recursive: true });
                }
                await this._exec(['init']);
                await this._exec(['remote', 'add', 'origin', this._getCleanRepoUrl() || remoteUrl]);

                // 创建初始结构
                await this._createRepoStructure();
                this.logger.success('本地仓库初始化完成');
            } else {
                throw e;
            }
        }
    }

    _getCleanRepoUrl() {
        return this.config.get('repoUrl') || '';
    }

    _getAuthRepoUrl() {
        return this.config.getRepoUrlWithToken();
    }

    /**
     * 创建仓库初始目录结构
     */
    async _createRepoStructure() {

        const repoPath = this.config.getSyncRepoPath();
        const fs = this._fs;
        const path = this._path;

        // 创建与 Eagle 库一致的 images 目录
        const imagesDir = path.join(repoPath, 'images');
        if (!fs.existsSync(imagesDir)) fs.mkdirSync(imagesDir, { recursive: true });

        // .gitignore — 当仓库就是 Eagle 库本身时，需要忽略非同步内容
        const gitignorePath = path.join(repoPath, '.gitignore');
        const ensureIgnoreRule = (content, rule) => {
            const normalized = content.replace(/\r\n/g, '\n');
            const hasRule = normalized.split('\n').some(line => line.trim() === rule);
            if (hasRule) return content;
            const suffix = content.endsWith('\n') ? '' : '\n';
            return content + suffix + rule + '\n';
        };
        if (!fs.existsSync(gitignorePath)) {
            const ignoreRules = [
                '# OS',
                '.DS_Store',
                'Thumbs.db',
                'desktop.ini',
                '',
                '# Eagle 非同步内容',
                'backup/',
                'GithubSync/',
                '',
                '# Git 内部',
                '.sync_state.json',
                ''
            ].join('\n');
            fs.writeFileSync(gitignorePath, ignoreRules);
        } else {
            try {
                const existing = fs.readFileSync(gitignorePath, 'utf-8');
                let next = existing;
                next = ensureIgnoreRule(next, 'backup/');
                fs.writeFileSync(gitignorePath, next);
            } catch (e) {
                // ignore
            }
        }


        // .gitattributes — 声明二进制文件，防止 Git 做 diff/换行符转换
        const gitattrsPath = path.join(repoPath, '.gitattributes');
        if (!fs.existsSync(gitattrsPath)) {
            const binaryExts = [
                '*.jpg', '*.jpeg', '*.png', '*.gif', '*.bmp', '*.webp', '*.svg', '*.ico', '*.tiff', '*.tif',
                '*.psd', '*.ai', '*.eps', '*.sketch', '*.fig',
                '*.mp4', '*.avi', '*.mov', '*.wmv', '*.flv', '*.mkv', '*.webm',
                '*.mp3', '*.wav', '*.flac', '*.aac', '*.ogg',
                '*.zip', '*.rar', '*.7z', '*.tar', '*.gz',
                '*.pdf', '*.ttf', '*.otf', '*.woff', '*.woff2',
                '*.obj', '*.fbx', '*.blend', '*.3ds', '*.stl',
            ];
            const content = '# Auto-generated by GithubSync - declare binary files\n' +

                binaryExts.map(ext => `${ext} binary`).join('\n') + '\n';
            fs.writeFileSync(gitattrsPath, content);
        }

        // 初始同步状态
        const statePath = path.join(repoPath, '.sync_state.json');
        if (!fs.existsSync(statePath)) {
            const state = {
                version: 2,
                lastSyncTime: null,
                libraryPath: '',
                items: {},
                rootFiles: {}
            };
            fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
        }

        // 初始提交
        await this._exec(['add', '.']);
        try {
            await this._exec(['commit', '-m', 'Initial commit: setup sync repo structure']);
        } catch (e) {
            // 可能没有文件需要提交
        }
    }

    /**
     * 更新 remote URL（每次操作前调用，确保 token 最新）
     */
    async _updateRemote() {
        const remoteUrl = this.config.getRepoUrlWithToken();
        if (!remoteUrl) return;
        try {
            await this._exec(['remote', 'set-url', 'origin', remoteUrl]);
        } catch (e) {
            // remote 不存在时添加
            try {
                await this._exec(['remote', 'add', 'origin', remoteUrl]);
            } catch (e2) {
                // 忽略
            }
        }
    }

    /**
     * 带重试的命令执行（用于网络操作）
     * @param {string[]} args git 参数
     * @param {object} options 选项
     * @param {number} [maxRetries=3] 最大重试次数
     * @param {number} [retryDelay=3000] 重试间隔(ms)
     */
    async _execWithRetry(args, options = {}, maxRetries = 3, retryDelay = 5000) {
        let lastErr;
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                return await this._exec(args, options);
            } catch (e) {
                lastErr = e;
                const msg = (e.message || '').toLowerCase();
                // 只对网络类错误重试，认证/权限错误不重试
                const isNetworkError = msg.includes('timed out') || msg.includes('unable to access') ||
                    msg.includes('could not resolve') || msg.includes('connection') ||
                    msg.includes('network') || msg.includes('ssl') || msg.includes('reset by peer') ||
                    msg.includes('unexpected disconnect') || msg.includes('early eof');
                if (!isNetworkError || attempt === maxRetries) {
                    throw e;
                }
                this.logger.warn(`网络错误，${retryDelay / 1000}s 后重试 (${attempt}/${maxRetries}): ${e.message}`);
                await new Promise(r => setTimeout(r, retryDelay));
                retryDelay = Math.min(retryDelay * 1.5, 30000); // 递增延迟，最多 30s
            }
        }
        throw lastErr;
    }

    /**
     * 仅获取远程最新（不合并）
     */
    async fetch() {
        const authUrl = this._getAuthRepoUrl();
        if (!authUrl) throw new Error('无法生成仓库地址，请检查配置');
        await this._updateRemote();
        this.logger.info('正在获取远程最新状态...');
        const { stdout } = await this._execWithRetry(['fetch', authUrl], { timeout: this.config.getTimeout('fetch') });
        return stdout;
    }

    /**
     * 拉取远程更新
     */
    async pull() {

        const authUrl = this._getAuthRepoUrl();
        if (!authUrl) throw new Error('无法生成仓库地址，请检查配置');
        await this._updateRemote();
        this.logger.info('正在拉取远程更新...');
        try {
            const { stdout } = await this._execWithRetry(['pull', authUrl, 'main', '--rebase'], { timeout: this.config.getTimeout('network') });
            this.logger.info(stdout || '拉取完成');
            return stdout;
        } catch (e) {
            // 尝试 master 分支
            if (e.message.includes('main')) {
                try {
                    const { stdout } = await this._execWithRetry(['pull', authUrl, 'master', '--rebase'], { timeout: this.config.getTimeout('network') });
                    this.logger.info(stdout || '拉取完成');
                    return stdout;
                } catch (e2) {
                    throw e2;
                }
            }
            // 如果是首次 push，远程没有分支
            if (e.message.includes("couldn't find remote ref")) {
                this.logger.warn('远程仓库尚无分支，跳过拉取');
                return '';
            }
            throw e;
        }
    }


    /**
     * 暂存所有变更
     */
    async add(files = '.') {
        const target = Array.isArray(files) ? files : [files];
        await this._exec(['add', ...target]);
    }

    /**
     * 提交
     */
    async commit(message) {
        try {
            const { stdout } = await this._exec(['commit', '-m', message]);
            this.logger.info(stdout);
            return true;
        } catch (e) {
            if (e.message.includes('nothing to commit')) {
                this.logger.info('没有需要提交的变更');
                return false;
            }
            throw e;
        }
    }

    /**
     * 推送
     */
    async push() {
        await this._updateRemote();
        this.logger.info('正在推送到远程仓库...');
        await this._execWithRetry(['push', '-u', 'origin', 'HEAD:main'], { timeout: this.config.getTimeout('network') });
        this.logger.success('推送完成');
    }

    /**
     * 强制推送（覆盖远端）
     */
    async pushForce() {
        const authUrl = this._getAuthRepoUrl();
        if (!authUrl) throw new Error('无法生成仓库地址，请检查配置');
        await this._updateRemote();
        try {
            await this.fetch();
        } catch (e) {
            this.logger.warn(`推送前 fetch 失败: ${e.message}`);
        }
        this.logger.warn('正在强制推送（覆盖远端）...');
        try {
            await this._execWithRetry(['push', '--force-with-lease', '-u', authUrl, 'HEAD:main'], { timeout: this.config.getTimeout('network') });
        } catch (e) {
            const msg = (e.message || '').toLowerCase();
            const isStale = msg.includes('stale info') || msg.includes('rejected');
            if (!isStale) throw e;
            this.logger.warn('远端更新导致 lease 失效，改用强制推送覆盖...');
            await this._execWithRetry(['push', '--force', '-u', authUrl, 'HEAD:main'], { timeout: this.config.getTimeout('network') });
        }
        this.logger.success('强制推送完成');
    }



    /**
     * 获取状态
     */
    async status() {
        const { stdout } = await this._exec(['status', '--porcelain']);
        return stdout;
    }

    /**
     * 垃圾回收
     */
    async gc() {
        this.logger.info('正在执行 Git 垃圾回收...');
        await this._exec(['gc', '--prune=now'], { timeout: this.config.getTimeout('default') });
        this.logger.success('垃圾回收完成');
    }

    /**
     * 获取最后一次提交信息
     */
    async lastCommit() {
        try {
            const { stdout } = await this._exec(['log', '-1', '--pretty=format:%H|%s|%ci']);
            if (!stdout) return null;
            const [hash, message, date] = stdout.split('|');
            return { hash, message, date };
        } catch (e) {
            return null;
        }
    }

    /**
     * 获取仓库中已有的文件列表
     */
    async listFiles(subdir = '') {
        try {
            const args = ['ls-files'];
            if (subdir) args.push(subdir);
            const { stdout } = await this._exec(args);
            return stdout ? stdout.split('\n').filter(Boolean) : [];
        } catch (e) {
            return [];
        }
    }
}

window.GitManager = GitManager;
