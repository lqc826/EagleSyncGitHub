/**
 * 自动同步调度器 - 按用户设定的间隔自动执行上传同步
 */
class AutoSync {
    constructor(config, logger) {
        this.config = config;
        this.logger = logger;
        this._syncEngine = null;
        this._timer = null;
        this._countdownTimer = null;
        this._nextSyncTime = null;
        this._paused = false;
        this._syncing = false;
        this._onStateChange = null;
        this._onCountdown = null;
        this._onSyncComplete = null;
        this._pausedRemaining = 0;
    }

    /**
     * 绑定 SyncEngine（延迟注入，避免循环依赖）
     */
    bindSyncEngine(syncEngine) {
        this._syncEngine = syncEngine;
    }

    /**
     * 注册状态变化回调 cb({ running, paused, syncing, intervalMinutes })
     */
    onStateChange(cb) {
        this._onStateChange = cb;
    }

    /**
     * 注册倒计时回调 cb({ remainingMs, totalMs, displayText })
     */
    onCountdown(cb) {
        this._onCountdown = cb;
    }

    /**
     * 注册同步完成回调 cb({ action, result, error })
     */
    onSyncComplete(cb) {
        this._onSyncComplete = cb;
    }

    /**
     * 通知状态变化
     */
    _notifyState() {
        if (this._onStateChange) {
            this._onStateChange({
                running: this._timer !== null || this._syncing,
                paused: this._paused,
                syncing: this._syncing,
                intervalMinutes: this.config.get('autoSyncInterval') || 30
            });
        }
    }

    /**
     * 通知倒计时
     */
    _notifyCountdown() {
        if (!this._onCountdown) return;
        if (this._paused) {
            this._onCountdown({
                remainingMs: this._pausedRemaining,
                totalMs: (this.config.get('autoSyncInterval') || 30) * 60 * 1000,
                displayText: this._formatTime(this._pausedRemaining)
            });
            return;
        }
        if (!this._nextSyncTime) {
            this._onCountdown({ remainingMs: 0, totalMs: 0, displayText: '--:--' });
            return;
        }
        const remaining = Math.max(0, this._nextSyncTime - Date.now());
        const total = (this.config.get('autoSyncInterval') || 30) * 60 * 1000;
        this._onCountdown({
            remainingMs: remaining,
            totalMs: total,
            displayText: this._formatTime(remaining)
        });
    }

    /**
     * 格式化剩余时间
     */
    _formatTime(ms) {
        if (ms <= 0) return '00:00';
        const totalSeconds = Math.ceil(ms / 1000);
        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = totalSeconds % 60;
        if (hours > 0) {
            return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
        }
        return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
    }

    /**
     * 启动自动同步
     */
    start() {
        if (!this.config.get('autoSyncEnabled')) return;
        if (!this._syncEngine) {
            this.logger.error('自动同步引擎未绑定');
            return;
        }

        const validation = this.config.validate();
        if (!validation.valid) {
            this.logger.warn('配置不完整，无法启动自动同步');
            return;
        }

        this.stop();
        this._paused = false;
        const intervalMin = this.config.get('autoSyncInterval') || 30;
        const intervalMs = intervalMin * 60 * 1000;

        this.logger.info(`自动同步已启动，间隔 ${intervalMin} 分钟`);
        this._scheduleNext(intervalMs);
        this._startCountdown();
        this._notifyState();
    }

    /**
     * 停止自动同步
     */
    stop() {
        if (this._timer) {
            clearTimeout(this._timer);
            this._timer = null;
        }
        this._stopCountdown();
        this._nextSyncTime = null;
        this._paused = false;
        this._pausedRemaining = 0;
        this._notifyState();
        this._notifyCountdown();
    }

    /**
     * 暂停自动同步
     */
    pause() {
        if (this._paused || !this._timer) return;
        // 记录剩余时间
        this._pausedRemaining = Math.max(0, this._nextSyncTime - Date.now());
        clearTimeout(this._timer);
        this._timer = null;
        this._stopCountdown();
        this._paused = true;
        this.logger.info('自动同步已暂停');
        this._notifyState();
        this._notifyCountdown();
    }

    /**
     * 恢复自动同步
     */
    resume() {
        if (!this._paused) return;
        this._paused = false;
        const remaining = this._pausedRemaining > 0 ? this._pausedRemaining : (this.config.get('autoSyncInterval') || 30) * 60 * 1000;
        this._scheduleNext(remaining);
        this._startCountdown();
        this.logger.info('自动同步已恢复');
        this._notifyState();
    }

    /**
     * 切换暂停/恢复
     */
    togglePause() {
        if (this._paused) {
            this.resume();
        } else {
            this.pause();
        }
    }

    /**
     * 调度下一次同步
     */
    _scheduleNext(delayMs) {
        this._nextSyncTime = Date.now() + delayMs;
        this._timer = setTimeout(() => this._executeSyncCycle(), delayMs);
    }

    /**
     * 执行一次同步周期
     */
    async _executeSyncCycle() {
        if (this._syncing) return;
        this._syncing = true;
        this._notifyState();

        try {
            this.logger.info('========== 自动同步触发 ==========');
            const result = await this._syncEngine.upload();
            this.logger.success('自动同步完成');
            if (this._onSyncComplete) this._onSyncComplete({ action: 'upload', result, error: null });
        } catch (e) {
            this.logger.error(`自动同步失败: ${e.message}`);
            if (this._onSyncComplete) this._onSyncComplete({ action: 'upload', result: null, error: e });
        } finally {
            this._syncing = false;
        }

        // 如果仍然启用，继续调度下一次
        if (this.config.get('autoSyncEnabled') && !this._paused) {
            const intervalMs = (this.config.get('autoSyncInterval') || 30) * 60 * 1000;
            this._scheduleNext(intervalMs);
            this._startCountdown();
        }
        this._notifyState();
    }

    /**
     * 启动倒计时 UI 更新
     */
    _startCountdown() {
        this._stopCountdown();
        this._countdownTimer = setInterval(() => {
            this._notifyCountdown();
        }, 1000);
        this._notifyCountdown();
    }

    /**
     * 停止倒计时
     */
    _stopCountdown() {
        if (this._countdownTimer) {
            clearInterval(this._countdownTimer);
            this._countdownTimer = null;
        }
    }

    /**
     * 当前是否正在运行
     */
    get isRunning() {
        return this._timer !== null || this._syncing;
    }

    /**
     * 当前是否暂停
     */
    get isPaused() {
        return this._paused;
    }

    /**
     * 当间隔设置变化时，重新调度
     */
    updateInterval(minutes) {
        this.config.save({ autoSyncInterval: minutes });
        if (this.isRunning && !this._paused) {
            this.stop();
            this.config.save({ autoSyncEnabled: true });
            this.start();
        }
    }

    /**
     * 销毁，释放所有定时器
     */
    destroy() {
        this.stop();
        this._syncEngine = null;
        this._onStateChange = null;
        this._onCountdown = null;
        this._onSyncComplete = null;
    }
}

window.AutoSync = AutoSync;
