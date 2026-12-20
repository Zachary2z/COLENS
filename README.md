<h1 align="center">COLENS</h1>

<p align="center">
  <a href="https://zachary2z.github.io/COLENS/"><strong>观看产品演示 ↗</strong></a> ·
  <a href="#核心功能">核心功能</a> ·
  <a href="#产品架构">产品架构</a> ·
  <a href="#项目结构">项目结构</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="ARCHITECTURE.md">架构导读</a>
</p>

COLENS 是一款面向智能眼镜的个人 AI 助手原型。它能在对话中回答问题、调用工具，也能根据你的习惯，把经常重复的操作做成眼镜应用。你可以在 Studio 里预览、修改和管理应用，再将选定的版本同步到 RayNeo 官方 Lite 模拟器。

![COLENS Studio 工作台与 RayNeo 官方 Lite 模拟器的并排实录](.github/assets/colens-fitness.png)

## 核心功能

**Studio 适合对话和调整，镜片适合快速查看和操作。** 用户在网页端描述需求、比较版本，镜片用单色绿光突出当前步骤、关键数字和可选动作，减少使用中反复查看手机的次数。

| 功能 | 使用方式 |
| --- | --- |
| 连续对话 | 在同一段对话中提问、追问或补充要求。助手结合上下文和当前应用理解后续指令，无需每次重新描述需求。 |
| 临时工具 | 在对话卡片里暂停倒计时、调整计数或补充记事。一次性任务无需保存为应用。 |
| 应用生成与复用 | 助手将计时、列表、文本和按键操作组合成手冲助手、出门清单、演讲提词器等应用。保存后可从「我的应用」或对话中再次打开。 |
| 数据小组件 | 选择关注的城市或球队，按需显示信息。例如天气卡只看气温和湿度，NBA 卡只看对阵和比分。 |
| 持续修改 | 在原应用上调整参数、顺序和内容。需要确认时，先预览改动再决定是否应用。清单重新排序后，勾选状态跟着原条目走。 |
| 预览与同步 | 在网页里检查镜片布局，用鼠标或方向键试用。点击「同步到眼镜」后，Studio 会核对模拟器实际收到的版本。 |

### 助手如何适应个人习惯

- **偏好记忆。** [个人偏好](apps/server/src/memory.ts)经确认后才会保存，随时可改或删除。比如默认拉伸 40 秒，今天说「这次换成 90 秒」，下次仍按 40 秒计时。
- **主动建议。** 如果用户经常在计数和计时之间切换，助手可以[建议将两者合成一个工具](apps/server/src/proactive.ts)。用户可以先试用，再决定是否保存。Demo Lab 用独立的模拟历史和时钟复现这个过程。

## 产品架构

**模型理解需求、设计应用，运行时在本地响应每一次操作。**

[![COLENS 产品架构。Studio 将需求交给 Personal Agent，结合上下文与偏好选择直接响应或调用 App Builder。通过校验的配置在 Web HUD 和 RayNeo Lite 模拟器上由同一套 Core 执行。](.github/assets/colens-architecture.png)](.github/assets/colens-architecture.png)

**对话与决策。** [Personal Agent](apps/server/src/personal.ts) 结合[对话上下文](apps/server/src/conversation.ts)、偏好和当前应用，决定何时回答、使用[临时工具](apps/server/src/tools.ts)或打开已有应用。主动建议要等用户选择试用才会生成应用。

**应用与版本。** [App Builder](apps/server/src/agent.ts) 根据[目标端能力](apps/server/src/capabilities.ts)组合布局、数据和按键动作。只改参数时可以跳过重新生成。两条路径都要经过[校验与试运行](packages/core/src/validate.ts)，必要时展示[版本差异](apps/server/src/impact.ts)供用户确认。检查失败时保留原版。

**运行与同步。** 网页和镜端共用 [Core](packages/core/src/runtime.ts)，各自保存进度，更新时[迁移兼容状态](packages/core/src/update.ts)。用户手动同步后，服务端会[核对镜端收到的版本](apps/server/src/push.ts)。[数据小组件](packages/core/src/data.ts)按来源更新，天气可刷新，Lite 演示中的 NBA 比分采用带时间的快照。

更多实现细节见[架构导读](ARCHITECTURE.md)。

## 项目结构

```text
COLENS/
├── apps/
│   ├── studio/               Web 工作台
│   │   └── src/components/   对话界面与 HUD 预览
│   ├── server/               Agent 服务端
│   │   └── src/              模型调度、记忆、工具与应用生成
│   └── rayneo-rapp/          雷鸟眼镜应用
│       └── product/          镜端渲染、交互与存储
├── packages/
│   └── core/                 双端共享核心
│       ├── src/              应用协议、校验与运行时
│       ├── fixtures/         应用配置示例
│       └── test/             核心功能测试
├── scripts/                  构建与设备联调
├── docs/                     产品展示网站
└── ARCHITECTURE.md           架构设计与实现说明
```

项目用 TypeScript 编写，前端使用 React，服务端使用 Fastify 和 SQLite。

源码入口包括 [Studio 工作台](apps/studio/src/App.tsx)、[服务端接口](apps/server/src/http.ts)、[应用配置](packages/core/src/schema.ts)、[Web HUD](apps/studio/src/components/WebHud.tsx) 和 [Lite 镜端](apps/rayneo-rapp/product/main.ts)。

## 快速开始

在仓库根目录使用 [Node.js 24.24.0](.nvmrc)。先试一个无需密钥或眼镜的离线示例。

```sh
npm ci
npm run build:core
node apps/server/examples/personal.mjs
```

终端会显示倒计时暂停与恢复、计数从 3 变成 4，以及两条记事。[这个示例](apps/server/examples/personal.mjs)直接调用工具，数据只保留在内存里。

<details>
<summary><strong>打开 Studio，使用自然语言创建应用</strong></summary>

在两个终端分别运行 `npm run dev:server` 和 `npm run dev:studio`，然后打开 [Studio](http://127.0.0.1:5173/)。默认关闭模型调用和设备投递。

要让助手理解自然语言，请将 [.env.example](.env.example) 复制为本地 `.env`，填写服务端的 `DASHSCOPE_API_KEY`，并将 `LF_MODEL_LIMIT` 从 0 改为正整数。这个数字限制本次服务进程的模型请求总数，一条消息可能发起多次计费请求。请勿提交密钥。

用下面的命令**替代**第一个终端的 `npm run dev:server`，第二个终端保持运行。

```sh
npm run build:core
node --env-file=.env apps/server/src/main.ts
```

试着输入「做一个出门清单，放上手机、钥匙、耳机」。勾选手机后，再说「把钥匙放第一，最后加上门禁卡」。确认修改后，检查手机是否仍然勾着。

</details>

<details>
<summary><strong>数据源、Demo Lab 与设备支持</strong></summary>

- **天气**使用 Open-Meteo。可用城市与天气字段见[数据目录](packages/core/src/data.ts)。
- **NBA** 在网页端需配置 `LF_NBA_WEB=1` 和 `BALLDONTLIE_API_KEY`。重启服务，在[本地健康检查](http://127.0.0.1:8787/api/health)的 `data_delivery` 中确认 `bdl-nba` 可用。
- **Demo Lab** 可从 Studio 右上角的「⋯」菜单打开。模拟区与正式数据隔离，禁用设备投递。
- **镜端验证**使用 RayNeo 官方 Lite 模拟器，尚未验证实体眼镜。联调需要官方 SDK、开发签名和配对宿主。仓库不含 SDK 安装包、签名或配对凭据。

</details>

<details>
<summary><strong>运行测试与构建</strong></summary>

安装依赖后执行以下命令。本地 TLS 测试需要 OpenSSL 3。`@lensforge` 是仓库沿用的内部包名。

```sh
npm run typecheck
npm test
node --test apps/studio/test/*.test.ts
node --test apps/rayneo-rapp/poc/test/*.test.mjs
npm run build
```

</details>
