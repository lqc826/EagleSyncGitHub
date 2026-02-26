/**
 * Eagle Plugin API 封装模块
 */
class EagleApi {
    constructor(logger) {
        this.logger = logger;
    }

    /**
     * 获取库路径
     */
    getLibraryPath() {
        try {
            return eagle.library.path;
        } catch (e) {
            this.logger.error('无法获取 Eagle 库路径');
            return '';
        }
    }

    /**
     * 获取库名称
     */
    getLibraryName() {
        try {
            return eagle.library.name || '未知库';
        } catch (e) {
            return '未知库';
        }
    }

    /**
     * 获取所有素材的 ID 和修改时间（高性能接口）
     */
    async getAllItemIds() {
        try {
            const items = await eagle.item.getIdsWithModifiedAt();
            return items; // [{ id, modifiedAt }]
        } catch (e) {
            this.logger.error(`获取素材列表失败: ${e.message}`);
            return [];
        }
    }

    /**
     * 根据 ID 获取素材详情
     */
    async getItemById(id) {
        try {
            const item = await eagle.item.getById(id);
            return item;
        } catch (e) {
            this.logger.warn(`获取素材 ${id} 失败: ${e.message}`);
            return null;
        }
    }

    /**
     * 通过路径添加素材到 Eagle 库
     */
    async addItemFromPath(filePath, metadata = {}) {
        try {
            const options = {
                path: filePath,
                name: metadata.name || undefined,
                tags: metadata.tags || undefined,
                annotation: metadata.annotation || undefined,
                star: metadata.star || undefined
            };
            // 移除 undefined 值
            Object.keys(options).forEach(k => options[k] === undefined && delete options[k]);
            await eagle.item.addFromPath(options.path, options);
            return true;
        } catch (e) {
            this.logger.error(`导入素材失败: ${e.message}`);
            return false;
        }
    }

    /**
     * 获取素材总数
     */
    async getItemCount() {
        try {
            return await eagle.item.count();
        } catch (e) {
            return 0;
        }
    }

    /**
     * 获取库信息（文件夹、标签组等）
     */
    async getLibraryInfo() {
        try {
            return await eagle.library.info();
        } catch (e) {
            this.logger.warn(`获取库信息失败: ${e.message}`);
            return null;
        }
    }
}

window.EagleApi = EagleApi;
