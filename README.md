# GitHub Release 智能高亮与自动定位

一款用于 GitHub Release 页面的浏览器用户脚本（UserScript）。进入任意仓库的 Releases / Tag 页面后，自动预加载并展开全部最新版本 Assets，结合操作系统、CPU 架构与安装包格式偏好，精准高亮并自动滚动定位最匹配的安装包。

## 安装方式

请先安装任意用户脚本管理器（如 [Tampermonkey](https://www.tampermonkey.net/)、[Violentmonkey](https://violentmonkey.github.io/) 或 [ScriptCat](https://docs.scriptcat.org/)），然后点击下方直链安装（支持自动检测更新）：

- [点击安装 `github-release-smart-highlighter.user.js`](https://raw.githubusercontent.com/hijos/github-release-smart-highlighter/main/github-release-smart-highlighter.user.js)

## 主要特性

- **自动预加载与展开 Assets**：自动激活延迟加载的 `<include-fragment>` 并展开 `Show all N assets` 折叠列表。向下滚动时，旧版本的 Assets 面板进入可视区后才自动加载、展开并高亮匹配的安装包，自动定位仅针对主版本。
- **桌面端与移动端独立配置**：通过脚本扩展菜单打开设置弹窗，可分别配置桌面端（Windows / macOS / Linux / 停用）与移动端（Android / iOS / 停用）的目标系统、CPU 架构及桌面端安装包格式偏好。
- **双端双色高亮**：同时启用桌面端与移动端时，桌面端采用绿色推荐高亮 + 蓝色备选，移动端采用紫色推荐高亮 + 淡紫备选，深浅主题自适应 GitHub Primer 配色。
- **顶部居中悬浮栏与一键切换**：
  - 支持快捷定位到推荐安装包、直达下载及失败重试；
  - 双端同时启用时默认优先聚焦桌面端（纯移动端仓库自动回落移动端），点击悬浮栏左侧电脑 / 手机图标即可在双端间一键切换并滚动定位，角标圆点提示另一端是否存在匹配包。
- **精准分层排序模型**：
  - 自动排除校验文件、调试符号、源码归档、开发/测试包及无关辅助组件；
  - 同平台、同架构、同格式的同名安装包优先推荐带版本号的文件（如 `app-1.2.3-setup.exe` 优于 `app-setup.exe`）。
- **正式版 / 预览版定位切换**：支持在设置中自由切换「包含预览版（默认，含 `beta` / `alpha` / `rc` / `pre` / `nightly` 等）」或「仅定位正式版（跳过预发布版本，优先定位 `Latest` 正式版）」。
- **SPA 路由与防抢滚保护**：兼容 GitHub Turbo / PJAX 页面跳转，自动感知用户主动滚动与手动折叠操作，不强行抢夺滚动控制权。

## 使用说明

1. 安装脚本后访问任意 GitHub 仓库的 `/releases`、`/releases/latest` 或 `/releases/tag/...` 页面即可自动生效。
2. 点击浏览器扩展栏中的脚本管理器图标 -> 选择 **「匹配偏好设置（系统 / 架构 / 格式）」**，可调整桌面端/移动端目标系统、架构、格式偏好、正式版/预览版定位模式，以及自动滚动和顶部悬浮栏开关。

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
