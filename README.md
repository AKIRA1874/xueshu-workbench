# 黑猫 · 本地学术工作台

黑猫是一款面向个人研究者、学生和写作者的桌面学术工作台。它将模型对话、项目与任务管理、论文写作、学术翻译和资料整理放在同一套工作流程中，帮助用户减少重复操作并跟踪文稿进展。

- GitHub 仓库：<https://github.com/AKIRA1874/xueshu-workbench>
- 维护者：黑猫警长
- 桌面端安装包：Windows x64 NSIS

## 功能

- **模型对话**：配置模型服务商、模型和请求参数，在工作区内进行对话。
- **项目与任务**：按项目组织工作，查看任务状态、会话和生成结果。
- **论文写作**：管理论文元数据、章节和参考资料，使用写作辅助、改写、引用和资料核验等工作流。
- **学术翻译**：处理译文、术语表和修订记录，并按需要导出文档。
- **MCP 扩展**：项目包含可配置的 arXiv、Crossref、Zotero、本地资料库和浏览器服务模块。
- **文档处理**：支持 DOCX、PDF 和表格等文档的导入、读取、验证与导出流程。

实际可用功能取决于所配置的模型服务、MCP 服务、本机文件权限和所用文档格式。

## 开发环境

- Node.js `20.19.x` 或 `22.12.0` 及以上版本
- npm
- Windows x64 用于构建项目配置的 NSIS 安装包

## 安装与启动

```sh
npm ci
npm run dev
```

启动后，在设置中添加模型服务商、模型和凭据。部分写作、翻译和任务功能需要配置可用的模型服务。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 启动 Electron 开发环境 |
| `npm run preview` | 预览构建结果 |
| `npm test` | 运行 Node.js 自动化测试 |
| `npm run check` | 执行 TypeScript 类型检查 |
| `npm run build` | 构建主进程、预加载脚本和渲染界面 |
| `npm run dist` | 构建 Windows x64 NSIS 安装包 |
| `npm run audit:contrast` | 运行界面对比度审计 |

Windows 安装脚本的隔离测试可通过 PowerShell 运行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File tests/install.test.ps1
```

## 数据、路径与隐私

应用配置、服务凭据、论文、会话和运行时状态保存在本机数据目录。仓库的 `.gitignore` 会排除 `data/`、环境文件、日志、测试证据、依赖目录和构建产物。提交代码前仍应检查 Git 暂存清单，避免加入个人文件或凭据。

使用外部模型服务时，提示词和所选文档内容可能会发送给对应服务商。请根据服务商的数据处理政策选择模型，并确认自己有权处理所输入的资料。

首次启动默认将应用数据放在 Windows LocalAppData，将工作区放在系统文档目录下。可用以下绝对路径环境变量自定义默认位置：

- `XUESHU_DEFAULT_DATA_ROOT` 设置首次启动时的默认数据目录。
- `XUESHU_DEFAULT_WORKSPACE_ROOT` 设置默认工作区。

兼容旧目录时需要显式配置：

- `XUESHU_LEGACY_WORKSPACE_ROOT` 指定旧配置中保存的工作区根目录。只有与配置路径完全匹配时才会更新工作区配置。此操作不移动或删除工作区文件。
- `XUESHU_LEGACY_INSTALL_ROOT` 指定旧安装根目录，用于查找旧版数据。
- `scripts/install.ps1` 通过 `-InstallDir` 参数或 `XUESHU_INSTALL_DIR` 环境变量指定当前安装目录。

## 许可证

本项目以 MIT 许可证发布，详见 [LICENSE](LICENSE)。生产依赖的版本和声明许可证列在 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。第三方依赖遵循各自的许可条款。分发安装包前，请确认安装包保留相应的许可证文本和归属声明，并复核 LGPL 依赖的分发要求。

## 参与项目

欢迎通过 GitHub Issues 报告可复现的问题、提出改进建议或提交代码。提交前建议运行自动化测试、类型检查和构建命令，并确保示例配置不含真实凭据或个人资料。
