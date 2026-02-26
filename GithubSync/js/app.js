/**
 * 应用入口 - UI 控制和事件绑定
 */
(function () {
    let gitManager, eagleApi, syncEngine, autoSync;
    const actionBtns = {};
    let diffTimer = null;
    let liveRefreshTimer = null;
    let lastLiveRefreshAt = 0;
    const LIVE_REFRESH_INTERVAL = 60000;


    // ==================== 初始化 ====================

    eagle.onPluginCreate(async () => {
        // 初始化模块
        eagleApi = new EagleApi(logger);
        gitManager = new GitManager(config, logger);
        syncEngine = new SyncEngine(gitManager, eagleApi, config, logger);
        autoSync = new AutoSync(config, logger);
        autoSync.bindSyncEngine(syncEngine);

        // 设置进度回调
        syncEngine.onProgress(handleProgress);

        // 绑定 UI
        bindUI();

        // 显示库信息
        updateLibraryInfo();

        // 注册日志回调
        logger.onLog(renderLogEntry);

        // 检查配置状态（初始化时仅做本地检查，不触发网络验证）
        updateStatus();

        // 初始化自动同步 UI
        initAutoSync();

        // 启动差异监测
        startDiffMonitor();
        startLiveRefreshMonitor();

        // 更新上次同步时间
        updateLastSyncInfo();

        logger.info('GithubSync 插件已加载');
    });

    eagle.onPluginRun(() => {
        updateLibraryInfo();
        // 插件运行时自动验证连接状态
        const validation = config.validate();
        if (validation.valid) {
            verifyAndUpdateStatus();
        } else {
            updateStatus('unconfigured', validation.errors.join(', '));
        }
    });

    eagle.onPluginShow(() => {
        updateLibraryInfo();
    });

    eagle.onPluginHide(() => {});
    eagle.onPluginBeforeExit(() => {
        if (autoSync) autoSync.destroy();
        if (diffTimer) clearInterval(diffTimer);
        if (liveRefreshTimer) clearInterval(liveRefreshTimer);
        document.documentElement.style.removeProperty('--log-sheet-height');
    });

    // ==================== UI 绑定 ====================

    function bindUI() {
        // 操作按钮
        ['Upload', 'Pull'].forEach(name => {
            const btn = document.getElementById(`btn${name}`);
            const action = name.toLowerCase();
            actionBtns[action] = btn;
            btn.addEventListener('click', () => executeAction(action));
        });

        // 设置按钮
        document.getElementById('btnSettings').addEventListener('click', openSettings);
        document.getElementById('modalClose').addEventListener('click', closeSettings);
        document.getElementById('btnCancel').addEventListener('click', closeSettings);
        document.getElementById('btnSave').addEventListener('click', saveSettings);

        // 点击遮罩关闭
        document.getElementById('modalOverlay').addEventListener('click', (e) => {
            if (e.target === e.currentTarget) closeSettings();
        });

        // ESC 关闭设置弹窗
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                const overlay = document.getElementById('modalOverlay');
                if (overlay.classList.contains('active')) closeSettings();
                // 关闭确认弹窗
                const confirmOverlay = document.getElementById('confirmOverlay');
                if (confirmOverlay && confirmOverlay.classList.contains('active')) {
                    confirmOverlay.classList.remove('active');
                }
            }
        });

        // 密码切换
        document.getElementById('togglePwd').addEventListener('click', () => {
            const input = document.getElementById('inputToken');
            input.type = input.type === 'password' ? 'text' : 'password';
        });

        // 日志面板（Sheet）
        const logPanel = document.getElementById('logPanel');
        const logToggle = document.getElementById('logToggle');
        const logDragHandle = document.getElementById('logDragHandle');
        let logSheetExpandedHeight = 220;

        const setLogSheetHeight = (h) => {
            document.documentElement.style.setProperty('--log-sheet-height', `${h}px`);
            logPanel.style.height = `${h}px`;
        };

        setLogSheetHeight(logSheetExpandedHeight);

        logToggle.addEventListener('click', () => {
            logPanel.classList.toggle('collapsed');
            if (logPanel.classList.contains('collapsed')) {
                setLogSheetHeight(38);
            } else {
                setLogSheetHeight(Math.max(180, logSheetExpandedHeight));
            }
        });

        if (logDragHandle) {
            logDragHandle.addEventListener('mousedown', (e) => {
                e.stopPropagation();
                logPanel.classList.remove('collapsed');
                const startY = e.clientY;
                const startHeight = logPanel.getBoundingClientRect().height;
                const minHeight = 120;
                const maxHeight = Math.floor(window.innerHeight * 0.8);

                const onMove = (ev) => {
                    const delta = startY - ev.clientY;
                    const next = Math.max(minHeight, Math.min(maxHeight, startHeight + delta));
                    logSheetExpandedHeight = next;
                    setLogSheetHeight(next);
                };

                const onUp = () => {
                    document.removeEventListener('mousemove', onMove);
                    document.removeEventListener('mouseup', onUp);
                };

                document.addEventListener('mousemove', onMove);
                document.addEventListener('mouseup', onUp);
            });
        }

        document.getElementById('logClear').addEventListener('click', (e) => {
            e.stopPropagation();
            document.getElementById('logContent').innerHTML = '';
        });

        // 刷新差异按钮
        document.getElementById('btnRefreshDiff').addEventListener('click', handleRefreshDiff);

        // 差异详情面板
        document.getElementById('diffDetailToggle').addEventListener('click', () => {
            const content = document.getElementById('diffDetailContent');
            content.classList.toggle('collapsed');
        });
        document.getElementById('diffDetailClose').addEventListener('click', (e) => {
            e.stopPropagation();
            document.getElementById('diffDetailPanel').style.display = 'none';
        });
    }

    // ==================== 操作执行 ====================

    /**
     * 确认弹窗：返回 Promise<boolean>
     */
    function showConfirm(title, message) {
        return new Promise((resolve) => {
            const overlay = document.getElementById('confirmOverlay');
            document.getElementById('confirmTitle').textContent = title;
            document.getElementById('confirmMsg').textContent = message;
            overlay.classList.add('active');

            const okBtn = document.getElementById('confirmOk');
            const cancelBtn = document.getElementById('confirmCancel');

            function cleanup() {
                overlay.classList.remove('active');
                okBtn.removeEventListener('click', onOk);
                cancelBtn.removeEventListener('click', onCancel);
            }
            function onOk() { cleanup(); resolve(true); }
            function onCancel() { cleanup(); resolve(false); }

            okBtn.addEventListener('click', onOk);
            cancelBtn.addEventListener('click', onCancel);
        });
    }

    /**
     * 需要确认的破坏性操作
     */
    const DANGEROUS_ACTIONS = {
        upload: { title: '确认本地为主同步', msg: '该操作将以本地为准覆盖云端，云端内容将完全被本地替换。确定继续？' },
        pull:   { title: '确认云为主同步', msg: '该操作将以云端为准覆盖本地，本地独有内容会被删除。确定继续？' }
    };

    async function executeAction(action) {
        // 检查配置
        const validation = config.validate();
        if (!validation.valid) {
            logger.error('配置不完整: ' + validation.errors.join(', '));
            return;
        }

        // 关键操作：后台静默验证连接，不弹出任何交互界面
        if (action === 'upload' || action === 'pull') {
            const ok = await verifyAndUpdateStatus();
            if (!ok) return;
        }

        // 破坏性操作确认
        if (DANGEROUS_ACTIONS[action]) {
            const { title, msg } = DANGEROUS_ACTIONS[action];
            const confirmed = await showConfirm(title, msg);
            if (!confirmed) {
                logger.info(`已取消 ${action} 操作`);
                return;
            }
        }

        // 检查 git
        const gitOk = await gitManager.isGitAvailable();
        if (!gitOk) return;

        // 禁用所有按钮
        setAllButtons(true);
        const btn = actionBtns[action];
        btn.classList.add('loading');

        // 显示进度条
        const progressEl = document.getElementById(`progress${capitalize(action)}`);
        if (progressEl) {
            progressEl.classList.add('active');
            progressEl.querySelector('.card-progress-bar').style.width = '0%';
        }

        try {
            let result;
            switch (action) {
                case 'upload':  result = await syncEngine.upload();  break;
                case 'pull':    result = await syncEngine.pull();    break;
            }
            // 操作成功：卡片闪烁 + 系统通知
            flashCard(btn, 'success');
            sendSyncNotification(action, result);
        } catch (e) {
            logger.error(`操作失败: ${e.message}`);
            flashCard(btn, 'error');
            sendNotification('GithubSync 操作失败', `${action} 失败: ${e.message}`);
        } finally {
            btn.classList.remove('loading');
            setAllButtons(false);
            // 操作完成后立即刷新差异数据和上次同步时间
            refreshDiffStats();
            updateLastSyncInfo(true);
            // 保持进度条显示一会
            setTimeout(() => {
                if (progressEl) progressEl.classList.remove('active');
            }, 3000);
        }
    }

    /**
     * 给卡片按钮所在的卡片播放闪烁动画
     */
    function flashCard(btn, type) {
        const card = btn.closest('.card');
        if (!card) return;
        const cls = type === 'success' ? 'success-flash' : 'error-flash';
        card.classList.remove(cls);
        void card.offsetWidth;
        card.classList.add(cls);
        setTimeout(() => card.classList.remove(cls), 1000);
    }

    function setAllButtons(disabled) {
        Object.values(actionBtns).forEach(btn => btn.disabled = disabled);
    }

    function capitalize(s) {
        return s.charAt(0).toUpperCase() + s.slice(1);
    }

    // ==================== 进度 ====================

    function handleProgress({ action, percent }) {

        const progressEl = document.getElementById(`progress${capitalize(action)}`);
        if (progressEl) {
            progressEl.classList.add('active');
            progressEl.querySelector('.card-progress-bar').style.width = `${percent}%`;
        }
    }

    // ==================== 状态 ====================

    function updateLibraryInfo() {
        const libNameEl = document.getElementById('libName');
        try {
            libNameEl.textContent = eagleApi.getLibraryName();
        } catch (e) {
            libNameEl.textContent = '未连接';
        }
    }

    /**
     * 更新状态徽章
     * @param {'unconfigured'|'checking'|'connected'|'failed'} status
     * @param {string} [message]
     */
    function updateStatus(status, message) {
        const badge = document.getElementById('statusBadge');
        const statusText = document.getElementById('statusText');
        badge.classList.remove('offline', 'online', 'checking');
        badge.title = '';

        if (!status) {
            // 自动判断：仅看配置完整性（初始化时使用）
            const validation = config.validate();
            if (!validation.valid) {
                status = 'unconfigured';
                message = validation.errors.join(', ');
            } else {
                // 有配置但还没验证过，显示为"待验证"
                status = 'unconfigured';
                message = '配置已填写，请点击保存以验证连接';
            }
        }

        switch (status) {
            case 'unconfigured':
                badge.classList.add('offline');
                statusText.textContent = '未配置';
                badge.title = message || '';
                break;
            case 'checking':
                badge.classList.add('checking');
                statusText.textContent = '验证中...';
                break;
            case 'connected':
                badge.classList.add('online');
                statusText.textContent = '已连接';
                badge.title = message || '';
                break;
            case 'failed':
                badge.classList.add('offline');
                statusText.textContent = '连接失败';
                badge.title = message || '';
                break;
        }
    }

    /**
     * 实际验证连接并更新状态
     */
    async function verifyAndUpdateStatus() {
        const validation = config.validate();
        if (!validation.valid) {
            updateStatus('unconfigured', validation.errors.join(', '));
            return false;
        }

        // 先检查 git 是否可用
        const gitOk = await gitManager.isGitAvailable();
        if (!gitOk) {
            updateStatus('failed', '未检测到 Git');
            return false;
        }

        // 检查 Token 和仓库连通性
        updateStatus('checking');
        const result = await gitManager.verifyConnection();
        if (result.ok) {
            updateStatus('connected', result.detail || '');
            if (result.detail) {
                logger.info(result.detail);
            }
            return true;
        } else {
            updateStatus('failed', result.error);
            logger.error(`${result.error}`);
            if (result.detail) {
                // 把多行 detail 逐行输出到日志
                result.detail.split('\n').forEach(line => {
                    if (line.trim()) logger.error(line.trim());
                });
            }
            return false;
        }
    }

    // ==================== 设置模态框 ====================

    function openSettings() {
        const cfg = config.getAll();
        document.getElementById('inputToken').value = cfg.githubToken || '';
        document.getElementById('inputRepo').value = cfg.repoUrl || '';
        document.getElementById('inputGitPath').value = cfg.gitPath || '';
        document.getElementById('inputSyncDir').value = cfg.syncDir || '';
        document.getElementById('selectConflict').value = cfg.conflictStrategy || 'local';

        // 自动同步设置
        const autoSyncCheckbox = document.getElementById('inputAutoSync');
        autoSyncCheckbox.checked = cfg.autoSyncEnabled || false;
        document.getElementById('inputAutoSyncInterval').value = cfg.autoSyncInterval || 30;
        updateAutoSyncLabel(autoSyncCheckbox.checked);
        updateIntervalGroupVisibility(autoSyncCheckbox.checked);
        updatePresetBtns(cfg.autoSyncInterval || 30);

        // 超时设置
        document.getElementById('inputTimeoutNetwork').value = cfg.timeoutNetwork || 600;
        document.getElementById('inputTimeoutFetch').value = cfg.timeoutFetch || 120;
        document.getElementById('inputTimeoutDefault').value = cfg.timeoutDefault || 60;
        updateTimeoutPresetBtns();

        document.getElementById('modalOverlay').classList.add('active');
    }

    function closeSettings() {
        document.getElementById('modalOverlay').classList.remove('active');
    }

    async function saveSettings() {
        const autoSyncEnabled = document.getElementById('inputAutoSync').checked;
        let autoSyncInterval = parseInt(document.getElementById('inputAutoSyncInterval').value, 10);
        if (isNaN(autoSyncInterval) || autoSyncInterval < 1) autoSyncInterval = 1;
        if (autoSyncInterval > 1440) autoSyncInterval = 1440;

        // 读取超时设置
        let timeoutNetwork = parseInt(document.getElementById('inputTimeoutNetwork').value, 10);
        let timeoutFetch = parseInt(document.getElementById('inputTimeoutFetch').value, 10);
        let timeoutDefault = parseInt(document.getElementById('inputTimeoutDefault').value, 10);
        if (isNaN(timeoutNetwork) || timeoutNetwork < 60) timeoutNetwork = 60;
        if (timeoutNetwork > 7200) timeoutNetwork = 7200;
        if (isNaN(timeoutFetch) || timeoutFetch < 30) timeoutFetch = 30;
        if (timeoutFetch > 3600) timeoutFetch = 3600;
        if (isNaN(timeoutDefault) || timeoutDefault < 15) timeoutDefault = 15;
        if (timeoutDefault > 1800) timeoutDefault = 1800;

        const data = {
            githubToken: document.getElementById('inputToken').value.trim(),
            repoUrl: document.getElementById('inputRepo').value.trim(),
            gitPath: document.getElementById('inputGitPath').value.trim(),
            syncDir: document.getElementById('inputSyncDir').value.trim(),
            conflictStrategy: document.getElementById('selectConflict').value,
            autoSyncEnabled: autoSyncEnabled,
            autoSyncInterval: autoSyncInterval,
            timeoutNetwork: timeoutNetwork,
            timeoutFetch: timeoutFetch,
            timeoutDefault: timeoutDefault,
            timeoutLsRemote: timeoutFetch   // ls-remote 复用 fetch 超时
        };

        if (!data.githubToken) {
            logger.warn('请输入 GitHub Token');
            return;
        }
        if (!data.repoUrl) {
            logger.warn('请输入仓库地址');
            return;
        }

        const wasEnabled = config.get('autoSyncEnabled');
        config.save(data);
        closeSettings();
        logger.info('配置已保存，正在验证连接...');

        // 真正验证连接
        const connected = await verifyAndUpdateStatus();

        if (connected) {
            logger.success('配置已保存，连接验证成功');
            // 只有验证通过才启动自动同步
            if (autoSyncEnabled) {
                autoSync.stop();
                autoSync.start();
            } else if (wasEnabled) {
                autoSync.stop();
                logger.info('自动同步已关闭');
            }
        } else {
            logger.warn('配置已保存，但连接验证未通过，请检查 Token 和仓库设置');
            // 验证失败时停止自动同步
            if (autoSync.isRunning) {
                autoSync.stop();
            }
        }
        updateAutoSyncBar();
    }

    // ==================== 日志渲染 ====================

    function renderLogEntry(entry) {
        const container = document.getElementById('logContent');
        const div = document.createElement('div');
        div.className = 'log-entry';
        div.innerHTML = `
            <span class="log-time">${entry.time}</span>
            <span class="log-level ${entry.level}">${entry.level.toUpperCase().padEnd(7)}</span>
            <span class="log-msg">${escapeHtml(entry.message)}</span>
        `;
        container.appendChild(div);
        container.scrollTop = container.scrollHeight;

        // 限制日志条数
        while (container.children.length > 500) {
            container.removeChild(container.firstChild);
        }
    }

    function escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    // ==================== 自动同步 ====================

    function initAutoSync() {
        // 绑定设置面板内的交互
        const autoSyncCheckbox = document.getElementById('inputAutoSync');
        autoSyncCheckbox.addEventListener('change', () => {
            updateAutoSyncLabel(autoSyncCheckbox.checked);
            updateIntervalGroupVisibility(autoSyncCheckbox.checked);
        });

        // 预设按钮（同步间隔）
        document.querySelectorAll('.preset-btn:not(.timeout-preset)').forEach(btn => {
            btn.addEventListener('click', () => {
                const minutes = parseInt(btn.dataset.minutes, 10);
                if (!isNaN(minutes)) {
                    document.getElementById('inputAutoSyncInterval').value = minutes;
                    updatePresetBtns(minutes);
                }
            });
        });

        // 超时预设按钮
        document.querySelectorAll('.timeout-preset').forEach(btn => {
            btn.addEventListener('click', () => {
                const field = btn.dataset.field;
                const seconds = parseInt(btn.dataset.seconds, 10);
                if (field && !isNaN(seconds)) {
                    document.getElementById(field).value = seconds;
                    updateTimeoutPresetBtns();
                }
            });
        });

        // 间隔输入联动预设高亮
        document.getElementById('inputAutoSyncInterval').addEventListener('input', (e) => {
            updatePresetBtns(parseInt(e.target.value, 10));
        });

        // 超时输入联动预设高亮
        ['inputTimeoutNetwork', 'inputTimeoutFetch', 'inputTimeoutDefault'].forEach(id => {
            const el = document.getElementById(id);
            if (el) {
                el.addEventListener('input', () => updateTimeoutPresetBtns());
            }
        });

        // 快捷暂停/恢复按钮
        document.getElementById('autoSyncQuickToggle').addEventListener('click', () => {
            autoSync.togglePause();
        });

        // 注册自动同步回调
        autoSync.onStateChange(handleAutoSyncState);
        autoSync.onCountdown(handleAutoSyncCountdown);
        autoSync.onSyncComplete(handleAutoSyncComplete);

        // 如果配置了自动同步，自动启动
        if (config.get('autoSyncEnabled')) {
            autoSync.start();
        }
        updateAutoSyncBar();
    }

    function handleAutoSyncState({ running, paused, syncing }) {
        const bar = document.getElementById('autoSyncBar');
        const statusText = document.getElementById('autoSyncStatusText');

        bar.classList.remove('paused', 'syncing');
        if (syncing) {
            bar.classList.add('syncing');
            statusText.textContent = '正在同步...';
        } else if (paused) {
            bar.classList.add('paused');
            statusText.textContent = '自动同步已暂停';
        } else if (running) {
            statusText.textContent = '自动同步已开启';
        } else {
            statusText.textContent = '自动同步已关闭';
        }
    }

    function handleAutoSyncCountdown({ remainingMs, totalMs, displayText }) {
        document.getElementById('autoSyncCountdown').textContent = displayText;
        const fill = document.getElementById('autoSyncProgressFill');
        if (totalMs > 0) {
            const pct = Math.max(0, Math.min(100, ((totalMs - remainingMs) / totalMs) * 100));
            fill.style.width = pct + '%';
        } else {
            fill.style.width = '0%';
        }
    }

    function handleAutoSyncComplete({ action, result, error }) {
        // 自动同步完成后更新上次同步时间和差异数据
        updateLastSyncInfo(true);
        refreshDiffStats();
        // 发送系统通知
        if (error) {
            sendNotification('GithubSync 自动同步失败', error.message);
        } else if (result) {
            sendSyncNotification(action, result);
        }
    }

    function updateAutoSyncBar() {
        const bar = document.getElementById('autoSyncBar');
        const enabled = config.get('autoSyncEnabled');
        bar.style.display = enabled ? 'flex' : 'none';
    }

    function updateAutoSyncLabel(checked) {
        const label = document.getElementById('autoSyncLabel');
        label.textContent = checked ? '已开启' : '已关闭';
        label.style.color = checked ? 'var(--success-fg)' : 'var(--fg-muted)';
    }

    function updateIntervalGroupVisibility(checked) {
        const group = document.getElementById('autoSyncIntervalGroup');
        group.style.display = checked ? 'flex' : 'none';
    }

    function updatePresetBtns(currentMinutes) {
        document.querySelectorAll('.preset-btn:not(.timeout-preset)').forEach(btn => {
            const min = parseInt(btn.dataset.minutes, 10);
            btn.classList.toggle('active', min === currentMinutes);
        });
    }

    function updateTimeoutPresetBtns() {
        document.querySelectorAll('.timeout-preset').forEach(btn => {
            const field = btn.dataset.field;
            const seconds = parseInt(btn.dataset.seconds, 10);
            if (field) {
                const input = document.getElementById(field);
                const currentVal = parseInt(input?.value, 10);
                btn.classList.toggle('active', seconds === currentVal);
            }
        });
    }

    // ==================== 差异监测 ====================

    function startDiffMonitor() {
        // 立即执行一次
        refreshDiffStats();
        // 每 10 秒自动刷新
        diffTimer = setInterval(refreshDiffStats, 10000);
    }

    function startLiveRefreshMonitor() {
        if (liveRefreshTimer) clearInterval(liveRefreshTimer);
        // 立即执行一次远端差异刷新（静默）
        triggerRefreshDiff({ showSpinner: false, logMessage: false });
        liveRefreshTimer = setInterval(() => {
            const now = Date.now();
            if (now - lastLiveRefreshAt < LIVE_REFRESH_INTERVAL - 5000) return;
            triggerRefreshDiff({ showSpinner: false, logMessage: false });
        }, LIVE_REFRESH_INTERVAL);
    }

    function refreshDiffStats() {
        try {
            const stats = syncEngine.getDiffStats();
            updateDiffUI(stats);
        } catch (e) {
            // 静默处理
        }
    }

    function updateDiffUI(stats) {
        const setCount = (id, value) => {
            const el = document.getElementById(id);
            if (el) {
                const oldVal = el.textContent;
                el.textContent = value;
                el.setAttribute('data-zero', value === 0 ? 'true' : 'false');
                // 数字变化时触发弹跳动画
                if (oldVal !== '--' && oldVal !== String(value)) {
                    el.classList.remove('count-bump');
                    void el.offsetWidth; // 强制回流以重播动画
                    el.classList.add('count-bump');
                }
            }
        };

        setCount('diffLocalTotal', stats.localTotal);
        setCount('diffCloudTotal', stats.cloudTotal);
        setCount('diffLocalOnly', stats.localOnly);
        setCount('diffCloudOnly', stats.cloudOnly);
        setCount('diffDeleted', stats.deleted || 0);
        setCount('diffModified', stats.modified);
    }

    // ==================== 刷新差异对比（深度） ====================

    let isRefreshing = false;

    async function triggerRefreshDiff({ showSpinner, logMessage } = {}) {
        if (isRefreshing) return;

        const validation = config.validate();
        if (!validation.valid) {
            if (showSpinner) {
                logger.error('配置不完整: ' + validation.errors.join(', '));
                openSettings();
            }
            return;
        }

        const btn = document.getElementById('btnRefreshDiff');
        if (showSpinner && btn) btn.classList.add('spinning');
        isRefreshing = true;

        try {
            const { stats, details } = await syncEngine.refreshDiff();
            updateDiffUI(stats);
            renderDiffDetails(details);
            lastLiveRefreshAt = Date.now();
            if (logMessage) {
                logger.success(`差异对比完成：待上传 ${stats.localOnly}，待拉取 ${stats.cloudOnly}，云端已删 ${stats.deleted}，已修改 ${stats.modified}`);
            }
        } catch (e) {
            if (showSpinner) {
                logger.error(`刷新差异失败: ${e.message}`);
            }
        } finally {
            if (showSpinner && btn) btn.classList.remove('spinning');
            isRefreshing = false;
        }
    }

    async function handleRefreshDiff() {
        try {
            await syncEngine.safePull();
        } catch (e) {
            logger.warn(`云端刷新提示: ${e.message}`);
        }
        await triggerRefreshDiff({ showSpinner: true, logMessage: true });
    }

    function renderDiffDetails(details) {
        const panel = document.getElementById('diffDetailPanel');
        const content = document.getElementById('diffDetailContent');
        const countEl = document.getElementById('diffDetailCount');

        if (!details || details.length === 0) {
            panel.style.display = 'none';
            return;
        }

        panel.style.display = 'block';
        countEl.textContent = `${details.length} 项`;
        content.innerHTML = '';

        // 按状态分组
        const groups = {
            remote_deleted: { label: '云端已删除', cls: 'deleted', items: [] },
            local_only: { label: '待上传', cls: 'new', items: [] },
            cloud_only: { label: '待拉取', cls: 'pull', items: [] },
            modified: { label: '已修改', cls: 'changed', items: [] }
        };

        for (const d of details) {
            if (groups[d.status]) groups[d.status].items.push(d);
        }

        for (const group of Object.values(groups)) {
            if (group.items.length === 0) continue;

            const section = document.createElement('div');
            section.className = `diff-detail-section ${group.cls}`;

            const header = document.createElement('div');
            header.className = 'diff-detail-section-header';
            header.innerHTML = `<span class="diff-detail-section-label">${group.label}</span><span class="diff-detail-section-count">${group.items.length}</span>`;
            section.appendChild(header);

            const list = document.createElement('div');
            list.className = 'diff-detail-list';

            // 限制显示数量，防止列表过长
            const MAX_SHOW = 50;
            const showItems = group.items.slice(0, MAX_SHOW);
            for (const item of showItems) {
                const row = document.createElement('div');
                row.className = `diff-detail-item ${group.cls}`;
                row.innerHTML = `
                    <span class="diff-detail-status-dot"></span>
                    <span class="diff-detail-name" title="${escapeHtml(item.dirName)}">${escapeHtml(item.dirName)}</span>
                    <span class="diff-detail-info">${escapeHtml(item.info)}</span>
                `;
                list.appendChild(row);
            }

            if (group.items.length > MAX_SHOW) {
                const more = document.createElement('div');
                more.className = 'diff-detail-more';
                more.textContent = `... 还有 ${group.items.length - MAX_SHOW} 项`;
                list.appendChild(more);
            }

            section.appendChild(list);
            content.appendChild(section);
        }
    }

    // ==================== 上次同步信息 ====================

    function updateLastSyncInfo(flash) {
        const el = document.getElementById('lastSyncText');
        const bar = document.getElementById('lastSyncBar');
        if (!el) return;
        try {
            const state = syncEngine._readState();
            if (state.lastSyncTime) {
                const d = new Date(state.lastSyncTime);
                const now = new Date();
                const diffMs = now - d;
                let relative;
                if (diffMs < 60000) {
                    relative = '刚刚';
                } else if (diffMs < 3600000) {
                    relative = `${Math.floor(diffMs / 60000)} 分钟前`;
                } else if (diffMs < 86400000) {
                    relative = `${Math.floor(diffMs / 3600000)} 小时前`;
                } else {
                    relative = `${Math.floor(diffMs / 86400000)} 天前`;
                }
                const timeStr = d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
                el.textContent = `上次同步: ${relative} (${timeStr})`;

                // 统计已同步素材数
                const itemCount = state.items ? Object.keys(state.items).length : 0;
                if (itemCount > 0) {
                    el.textContent += ` · ${itemCount} 个素材`;
                }

                // 同步完成后闪烁
                if (flash && bar) {
                    bar.classList.remove('flash');
                    void bar.offsetWidth;
                    bar.classList.add('flash');
                }
            } else {
                el.textContent = '上次同步: 尚未同步';
            }
        } catch (e) {
            el.textContent = '上次同步: --';
        }
    }

    // ==================== 系统通知 ====================

    /**
     * 发送系统级通知（Eagle 环境下使用 Notification API）
     */
    function sendNotification(title, body) {
        try {
            if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
                new Notification(title, { body, icon: 'logo.png' });
            } else if (typeof Notification !== 'undefined' && Notification.permission !== 'denied') {
                Notification.requestPermission().then(perm => {
                    if (perm === 'granted') new Notification(title, { body, icon: 'logo.png' });
                });
            }
        } catch (e) {
            // 静默处理
        }
    }

    /**
     * 根据操作类型和结果生成通知内容
     */
    function sendSyncNotification(action, result) {
        if (!result) return;
        let body = '';
        switch (action) {
            case 'upload':
                body = `新增 ${result.added}，修改 ${result.modified}，删除 ${result.deleted}`;
                if (result.skipped) body += `，跳过 ${result.skipped}`;
                break;
            case 'pull':
                body = `导入 ${result.imported}，更新 ${result.updated}`;
                if (result.skipped) body += `，跳过 ${result.skipped}`;
                break;
        }
        if (body) {
            const actionNames = { upload: '本地为主同步', pull: '云为主同步' };
            sendNotification(`GithubSync ${actionNames[action]}完成`, body);
        }
    }
})();
