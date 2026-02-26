/**
 * 配置管理模块 - 读写持久化配置
 */
class Config {
    constructor() {
        this.STORAGE_KEY = 'eaglesync_config';
        this._defaults = {
            githubToken: '',
            repoUrl: '',
            gitPath: '',
            syncDir: '',
            conflictStrategy: 'local',
            autoSyncEnabled: false,
            autoSyncInterval: 30,
            // 超时配置（单位：秒）
            timeoutDefault: 60,          // 普通 git 命令默认超时
            timeoutNetwork: 600,          // 网络操作（clone/pull/push）超时，默认10分钟
            timeoutFetch: 120,            // fetch 操作超时
            timeoutLsRemote: 60           // ls-remote / ls-tree 超时
        };

        // 超时值下限（秒），防止用户设置过小
        this.TIMEOUT_MIN = {
            timeoutDefault: 15,
            timeoutNetwork: 60,
            timeoutFetch: 30,
            timeoutLsRemote: 15
        };
    }

    /**
     * 读取所有配置
     */
    getAll() {
        try {
            const raw = localStorage.getItem(this.STORAGE_KEY);
            if (raw) {
                return { ...this._defaults, ...JSON.parse(raw) };
            }
        } catch (e) {
            console.error('Config read error:', e);
        }
        return { ...this._defaults };
    }

    /**
     * 获取单项配置
     */
    get(key) {
        return this.getAll()[key];
    }

    /**
     * 保存配置
     */
    save(data) {
        try {
            const current = this.getAll();
            const merged = { ...current, ...data };
            localStorage.setItem(this.STORAGE_KEY, JSON.stringify(merged));
            return true;
        } catch (e) {
            console.error('Config save error:', e);
            return false;
        }
    }

    /**
     * 校验配置完整性
     */
    validate() {
        const cfg = this.getAll();
        const errors = [];
        if (!cfg.githubToken) errors.push('未配置 GitHub Token');
        if (!cfg.repoUrl) errors.push('未配置仓库地址');
        if (cfg.repoUrl && !cfg.repoUrl.match(/^https:\/\/github\.com\/.+\/.+/)) {
            errors.push('仓库地址格式不正确');
        }
        return { valid: errors.length === 0, errors };
    }

    /**
     * 检测 Token 类型
     * @returns {'classic'|'fine-grained'|'unknown'}
     */
    getTokenType() {
        const token = this.get('githubToken') || '';
        if (token.startsWith('ghp_')) return 'classic';
        if (token.startsWith('github_pat_')) return 'fine-grained';
        return 'unknown';
    }

    /**
     * 生成带 Token 的仓库地址
     * Classic PAT 和 Fine-grained Token 均使用 x-access-token 格式
     */
    getRepoUrlWithToken() {
        const cfg = this.getAll();
        if (!cfg.githubToken || !cfg.repoUrl) return null;
        // 统一使用 x-access-token 格式，GitHub 对两种 Token 均支持此格式
        return cfg.repoUrl.replace('https://', `https://x-access-token:${cfg.githubToken}@`);
    }

    /**
     * 获取超时配置（返回毫秒值）
     * @param {'default'|'network'|'fetch'|'lsRemote'} type
     * @returns {number} 超时时间(ms)
     */
    getTimeout(type = 'default') {
        const keyMap = {
            'default': 'timeoutDefault',
            'network': 'timeoutNetwork',
            'fetch': 'timeoutFetch',
            'lsRemote': 'timeoutLsRemote'
        };
        const key = keyMap[type] || 'timeoutDefault';
        const cfg = this.getAll();
        const seconds = Math.max(cfg[key] || this._defaults[key], this.TIMEOUT_MIN[key] || 15);
        return seconds * 1000;
    }

    /**
     * 获取 Git 同步仓库路径
     */
    getSyncRepoPath() {
        const cfg = this.getAll();
        if (cfg.syncDir) return cfg.syncDir;
        // 默认：直接使用 Eagle 库路径本身作为 Git 仓库
        // 这样 git pull 直接覆盖 Eagle 库文件，无需中间拷贝
        try {
            return eagle.library.path;
        } catch (e) {
            return '';
        }
    }

    /**
     * 获取 git 可执行文件路径
     */
    getGitPath() {
        return this.get('gitPath') || 'git';
    }
}

window.config = new Config();
