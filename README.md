# 智慧思政活动提醒

浙江万里学院智慧思政活动提醒项目。当前版本交付 **第一阶段可行性验证工具**，不是已经完成的 iOS App。

按已确认的计划，先证明本人微信会话能够复用、校园网连接可达、持续同步可行，再开发完整提醒服务和 SwiftUI App。当前已在本机验证通过“从电脑微信导入”及真实活动查询；24 小时连续运行、重新授权和手机接收仍待验证，尚未生成 IPA。

## 现在可以使用

- 点击“从电脑微信导入”，只提取智慧思政站点的登录字段，无需控制台；也支持手动粘贴。以原站的 Bearer Token 和学生内部 ID 查询活动。
- 首次读取待开启、报名中、已结束活动；以后每 5 分钟读取前两类，每日补齐已结束活动。所有模块、学期均使用原站的“全部”查询参数。
- 以活动 ID 去重，抽取至多 3 条详情做适配验证；错误时保留原有缓存。
- 按北京时间解释学校时间，显示报名开始和截止时间以便人工核对。
- 记录 24 小时观察过程、成功和失败检查、最长同步缺口，重启后恢复记录。
- 测试本人 Bark 通知；登录失效后发送一次重新授权提示。
- 使用 Windows 当前用户 DPAPI 加密会话与 Bark Key。报告不含凭据、学生 ID 或活动明细。
- 提供临时手机网络探测页面，验证 iPhone 是否能访问校园网电脑。

## 快速开始

在 Windows 上使用 Node.js **24.12 或更高的 24.x 版本**。

1. 双击根目录的 **启动验证工具.cmd**。
2. 在这台电脑的浏览器打开启动窗口打印的完整地址。地址包含临时口令，只供本机使用；刷新页面后需要重新从窗口打开。
3. 在电脑微信登录智慧思政并打开活动页。在工具页面勾选本人账号，点击“从电脑微信导入”。详细步骤见 [会话导入与验证](docs/会话导入与验证.md)。
4. 成功查询后开始 24 小时观察，保持电脑联网、不休眠和启动窗口运行。
5. 生成报告。报告保存在 `runtime/reports/verification-latest.json`。

打包的 Windows ZIP 自带 Node.js，解压后可直接双击启动，不需要 `npm install`。源码运行也不需要安装生产依赖：

```powershell
npm start
```

其他入口：

| 入口 | 用途 |
| --- | --- |
| 电脑网络检查.cmd / `npm run probe` | 无会话检查学校 DNS、HTTPS 与未登录查询边界 |
| 手机网络测试.cmd / `npm run phone-check` | 开放 5 分钟的无凭据测试页面，检查手机到电脑的网络路径 |
| scripts/export-session.js | 在本人已登录的原站网页中导出 token 与内部学生 ID |
| scripts/windows/Package.ps1 | 生成含 Node.js 的 Windows 运行包，排除所有 runtime 数据 |

## 目录

```text
src/                  验证程序、学校接口适配、加密保存、观察记录
web/                  仅在电脑本机开放的操作页面
scripts/              会话导出脚本与 Windows 启动/打包脚本
tests/                使用模拟会话和数据的自动化测试
docs/                 操作步骤、验收和后续开发范围
.github/workflows/    Windows/Linux 检查与 Windows 验证工具打包
runtime/              本机凭据、SQLite、报告；已忽略，不提交
deliverables/         本机生成的运行包；已忽略，不提交
tools-cache/          本机 npm 缓存；已忽略，不提交
```

## 开发检查

```powershell
npm ci --ignore-scripts --cache tools-cache/npm --no-audit --no-fund
npm run check
npm run package:windows
```

GitHub Actions 检查 Windows 和 Linux，Windows 额外验证 DPAPI 并生成运行包。当前工作流生成的是 **Windows 验证工具 ZIP**，不是 IPA。

运行包和 CI 固定使用 Node.js 24.18.0。对应完整许可来自 [Node.js 官方 LICENSE](https://github.com/nodejs/node/blob/v24.18.0/LICENSE)，随包放在 `runtime-node/LICENSE`，仓库副本位于 `docs/nodejs-LICENSE.txt`。打包时需要使用相同版本；源码运行仍支持上述 24.x 范围。

完整 App 的交付关口、功能与验收见 [阶段与验收](docs/阶段与验收.md)。
