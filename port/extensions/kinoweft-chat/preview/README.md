# 本地聊天预览

本机预览从已安装的 Kiro 扩展读取 Webview，用 KinoWeft 的登录、会话和模型服务连接它。代码库只保存适配器、品牌替换程序和测试。本地资源不会随 VSIX 或生产构建发布。预览构建不能作为商业发行包。

在扩展目录执行 `npm ci`。macOS 上准备好 `native/target/KinoWeft.app` 并在同级仓库 `ide-rscode-server` 完成首次初始化后，运行 `npm run start:local`。可以用 `npm run start:local -- /path/to/project` 指定打开的工作区。

启动脚本检查本地模型目录。服务未运行时会自动启动同级仓库的开发 Worker，已有服务会直接复用。启动失败会保留当前窗口。

启动脚本以 `native/target/KinoWeft.app` 为模板，在 `~/.kinoweft-preview/runtime/` 下为当前构建目录维护一份预览副本，避免从桌面目录加载扩展宿主脚本时超时。脚本会等待聊天扩展打开会话数据库。

重复启动相同构建且未指定工作区时，脚本会激活已有预览。更换构建或指定工作区时，脚本先校验新包和签名，再请求本项目的旧预览正常退出，确认退出后才替换应用并启动。取消退出、保存提示未处理或另一个启动任务仍在运行时，本次启动会停止。脚本不会强制退出或关闭其他安装目录的应用。`PREVIEW_INSTALL_ONLY=1` 只更新应用包，不退出或启动预览。

构建默认读取 `~/.kiro/extensions/anthropic.claude-code-2.1.348-<平台>-<架构>/webview` 或本地同版本缓存。也可将 `KINOWEFT_LOCAL_WEBVIEW` 指向已安装的同版本 `webview` 目录。所有脚本、字体和样式一起校验。校验失败时保留上一次成功的构建并终止启动。

单独运行 `npm run build:local` 只生成 `.cache/local/dist` 和 `.cache/local/bin`。`node --test preview/instances.test.mjs` 模拟预览启动和退出，不打开应用。`npm run test:local-ui` 使用本机 Chrome 检查登录入口、品牌、菜单、模型列表和消息内容，不请求真实模型。`npm run build` 仍只生成供发布使用的 `dist`。

交互差异和验证范围见 [本机插件对照记录](PARITY.md)。在扩展目录运行 `node preview/compare.mjs` 可重新生成静态差异清单。
