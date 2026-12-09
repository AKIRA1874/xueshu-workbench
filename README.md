# 黑猫

黑猫是一款本地学术工作台桌面应用，提供对话、任务、项目、论文写作、翻译和设置功能。项目使用 Electron、React 和 Vite 构建。

## 开发环境

- Node.js 22.12 或以上版本
- npm

## 安装与运行

```sh
npm ci
npm run dev
```

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 启动开发环境 |
| `npm run preview` | 预览构建结果 |
| `npm test` | 运行自动化测试 |
| `npm run check` | 执行 TypeScript 类型检查 |
| `npm run build` | 构建应用 |
| `npm run dist` | 构建 Windows x64 NSIS 安装包 |
| `npm run audit:contrast` | 运行界面对比度审计 |

## 本地数据

个人配置、服务凭据、论文、会话和运行时浏览器状态属于本机数据，不应提交到公开仓库。根目录的 `.gitignore` 已排除应用数据、日志、依赖目录和构建产物。

默认数据目录位于 Windows 的 LocalAppData，默认工作区位于系统文档目录下。可用绝对路径环境变量 `XUESHU_DEFAULT_DATA_ROOT` 和 `XUESHU_DEFAULT_WORKSPACE_ROOT` 自定义首次启动默认位置。旧工作区迁移只有在显式设置 `XUESHU_LEGACY_WORKSPACE_ROOT` 且与配置中的旧路径匹配时才会更新工作区配置。迁移只改配置路径，不会移动或删除文件。

如需从其他旧安装位置读取历史数据，可通过 `XUESHU_LEGACY_INSTALL_ROOT` 显式指定旧安装目录。升级脚本需要通过 `-InstallDir` 或 `XUESHU_INSTALL_DIR` 显式指定当前安装目录。

## 许可证

本项目以 MIT 许可证发布，详见 [LICENSE](LICENSE)。生产依赖的版本和声明许可证列在 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。分发应用安装包时，应保留适用的第三方许可和归属声明。
