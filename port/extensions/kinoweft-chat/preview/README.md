# 本地聊天预览

本机预览从已安装的 Kiro 扩展读取 Webview，用 KinoWeft 的登录、会话和模型服务连接它。代码库只保存适配器、品牌替换程序和测试。本地资源不会随 VSIX 或生产构建发布。预览构建不能作为商业发行包。

在扩展目录执行 `npm ci`。macOS 上准备好 `native/target/KinoWeft.app` 并启动本地后台后，运行 `npm run start:local`。该命令编译本地 CLI，检查 Webview，更新并签名本机应用后启动。可以用 `npm run start:local -- /path/to/project` 指定打开的工作区。应用按构建内容隔离预览配置，避免启动请求被旧后台进程接管。旧窗口里的编辑不会被关闭。

构建默认读取 `~/.kiro/extensions/anthropic.claude-code-2.1.348-<平台>-<架构>/webview` 或本地同版本缓存。也可将 `KINOWEFT_LOCAL_WEBVIEW` 指向已安装的同版本 `webview` 目录。所有脚本、字体和样式一起校验。校验失败时保留上一次成功的构建并终止启动。

单独运行 `npm run build:local` 只生成 `.cache/local/dist` 和 `.cache/local/bin`。`npm run test:local-ui` 使用本机 Chrome 检查登录入口、品牌、菜单、模型列表和消息内容，不请求真实模型。`npm run build` 仍只生成供发布使用的 `dist`。
