/**
 * 日志模块 - 提供分级日志系统
 */
class Logger {
    constructor() {
        this._callbacks = [];
    }

    /**
     * 注册 UI 回调
     */
    onLog(callback) {
        this._callbacks.push(callback);
    }

    /**
     * 写入日志
     */
    _log(level, message) {
        const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        const entry = { time, level, message };
        console.log(`[${time}] [${level.toUpperCase()}] ${message}`);
        this._callbacks.forEach(cb => {
            try { cb(entry); } catch (e) { console.error('Logger callback error:', e); }
        });
    }

    info(msg)    { this._log('info', msg); }
    warn(msg)    { this._log('warn', msg); }
    error(msg)   { this._log('error', msg); }
    success(msg) { this._log('success', msg); }
}

// 全局单例
window.logger = new Logger();
