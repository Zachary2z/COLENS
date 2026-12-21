<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/colens-mark-dark.svg">
    <img src=".github/assets/colens-mark.svg" width="38" height="38" align="top" alt="">
  </picture>
  COLENS
</h1>

<p align="center">
  <strong>用自然语言创建、修改和复用眼镜应用</strong><br>
  在 Studio 里告诉助手你的需求，试用生成的应用，再同步到 RayNeo 官方 Lite 模拟器。
</p>

<p align="center">
  <a href="https://zachary2z.github.io/COLENS/"><strong>观看产品演示 ↗</strong></a>　·
  <a href="ARCHITECTURE.md">架构导读</a>　·
  <a href="#快速开始">快速开始</a>
</p>

![COLENS Studio 工作台与 RayNeo 官方 Lite 模拟器的并排实录](.github/assets/colens-fitness.png)

## 核心功能

COLENS 是面向智能眼镜的个人 AI 助手原型。临时任务可以在对话里完成，经常重复的操作可以组合成眼镜应用。镜片用单色绿光突出当前步骤、关键数字和可选动作。

<table>
  <thead>
    <tr><th width="116">功能</th><th width="36%">使用体验</th><th>实现方式</th></tr>
  </thead>
  <tbody>
    <tr>
      <td align="center"><strong>连续对话</strong></td>
      <td>接着上文追问，或直接说「把第二步改成 30 秒」。</td>
      <td>助手结合近期问答和当前应用理解指代，必要时回查更早的对话原文。</td>
    </tr>
    <tr>
      <td align="center"><strong>临时工具</strong></td>
      <td>在对话里启动倒计时，点卡片暂停，再输入「继续」。</td>
      <td>两个入口共用一套指令，服务端保存计时、计数和记事的最新状态。</td>
    </tr>
    <tr>
      <td align="center"><strong>应用生成</strong></td>
      <td>描述需求，创建清单、提词器或分步计时器，保存后可复用。</td>
      <td>Builder 组合组件、布局和按键动作，系统校验生成的配置并模拟按键操作。</td>
    </tr>
    <tr>
      <td align="center"><strong>外部数据</strong></td>
      <td>选定城市或球队，只显示关心的气温、湿度或比分。</td>
      <td>助手从同一来源选一到两个字段。天气可前台刷新，Lite 演示中的 NBA 比分取自同步时的快照。</td>
    </tr>
    <tr>
      <td align="center"><strong>应用修改</strong></td>
      <td>在原应用上调整参数或内容。清单换序后，勾选状态跟着原条目走。</td>
      <td>配置和进度分开保存。更新时，系统通过条目的唯一标识找回原来的勾选状态。</td>
    </tr>
    <tr>
      <td align="center"><strong>镜端同步</strong></td>
      <td>在网页用鼠标或方向键试用，选好版本后同步到 Lite。</td>
      <td>两端各自保存进度。Studio 读回版本号和投递标识，核对本次同步结果。</td>
    </tr>
  </tbody>
</table>

### 偏好记忆与主动建议

**记住你确认的偏好**　如果你把拉伸的默认时长设为 40 秒，今天说「这次换成 90 秒」，下次仍按 40 秒计时。你可以随时修改或删除已保存的偏好。

**从对话中理解目标**　即使第一次使用，你说「答辩只有 8 分钟，我总要低头看手机」，助手也可以建议把剩余时间放到镜片上。

**从重复操作中发现需求**　如果你经常在记完一组训练后开启倒计时，服务端会从成功执行的临时工具记录中找出这个组合。等 Studio 空闲时，Personal Agent 再判断是否值得把两步合成一个应用。你可以先试用，再决定是否保存。

> [观看主动建议演示 ↗](https://zachary2z.github.io/COLENS/#fig-05)　Demo Lab 用独立时钟和模拟历史复现跨天操作，沿用日常使用中的建议逻辑。

### 跨场景主动建议（规划中）

假设你连续几天早上都查了 76 人的比分。下次打开 Studio 时，助手可以问你「要把现有的 NBA 比分卡切到 76 人，先看看效果吗？」如果这几次查询都来自后台自动刷新，助手就保持安静。

计划把主动建议从临时工具扩展到数据查询、应用使用和镜片交互。后台定期分析**用户可能需要什么**，助手结合当下的任务判断**什么时候适合开口**。

1. **记录主动操作**　沿用事件日志，记录操作的来源、时间、对象和结果，排除自动刷新、系统重试和模拟数据。眼镜端回传还需确认设备支持并获得用户授权。
2. **整理行为库**　Behavior Agent 用轻量模型定期整理新增记录，识别跨天习惯和常用工具组合。推断保留依据和时间范围，可修正或失效。只有用户明确设定或确认的偏好才进入记忆库。
3. **选择时机**　打开 Studio、完成操作或转为空闲时，Personal Agent 结合行为摘要、偏好和当前任务判断是否开口。优先复用已有应用，需要修改或新建时，等用户同意试用再交给 Builder。
4. **根据反馈调整**　用户忙时不打断，拒绝或暂缓后避免重复提醒。结合采纳后的实际使用判断建议是否有用。用户可以查看依据、关闭记录或删除相关数据。

## 产品架构

**模型负责设计应用，Core 负责在本地执行。** 两者通过一份结构化的应用配置衔接。用户可以用对话修改应用，日常的勾选、翻页和计时无需逐次请求模型。

![COLENS 产品架构。Studio 将需求交给 Personal Agent，结合上下文与偏好选择直接响应或调用 App Builder。通过校验的配置在 Web HUD 和 RayNeo Lite 模拟器上由同一套 Core 执行。](.github/assets/colens-architecture.png)

1. **理解需求**　Personal Agent 结合上下文、偏好和当前应用，决定直接回答、调用临时工具、打开已有应用，或委托 Builder 创建和修改应用。
2. **生成与校验**　App Builder 设计布局与交互。简单的参数修改可以直接更新配置。两条路径都要经过校验与试运行，必要时由用户确认差异，失败时保留原版。
3. **本地运行**　Core 根据应用配置处理输入、更新状态，输出镜片要显示的内容。Web HUD 和 Lite 分别渲染并保存进度，升级时迁移兼容状态。

## 能力扩展

**应用配置把功能设计和设备适配分开。** 服务端根据目标端的能力筛选可用的组件、布局和动作，Builder 将它们组合成应用配置 `AppConfig`。Core 处理按键与计时，输出统一的视图结构 `HudView`。Web 和 Lite 分别绘制界面，再把鼠标、键盘或表冠操作转换为 Core 能识别的输入。

例如，健身助手在组间启动休息倒计时，手冲助手按冲泡步骤切换时长。两者共用能力目录里的计时组件，差别在于什么时候启动、时长取自哪里。

### 天气和比分如何共用一个数据组件

1. **声明可用字段**　数据目录定义查询条件、字段、单位和刷新策略。助手据此选择要显示的字段。

2. **统一数据格式**　天气适配器按城市查询 Open-Meteo，赛事适配器按球队查询 BALLDONTLIE。两者将结果转换成统一的数据快照 `DataSnapshot`，记录查询对象、字段值和时间。

3. **复用显示逻辑**　Core 读取选定字段，处理单位、缺失值和过期状态。镜片组件无需了解各家 API 的返回格式。

### 不同扩展需要改哪些层

对话工具由服务端执行，镜片动作由 Core 在本地执行。要把新工具带到镜片上，需要把它的操作映射到已有动作，或为 Core 增加相应的执行逻辑。

<table>
  <thead>
    <tr><th width="116">扩展方向</th><th width="48%">需要新增或调整</th><th>可以复用</th></tr>
  </thead>
  <tbody>
    <tr>
      <td align="center"><strong>应用场景</strong></td>
      <td>用已有组件、参数和动作生成新的应用配置</td>
      <td>校验、运行和同步流程</td>
    </tr>
    <tr>
      <td align="center"><strong>对话工具</strong></td>
      <td>定义工具指令，实现服务端操作和卡片交互</td>
      <td>对话上下文、版本检查和操作记录</td>
    </tr>
    <tr>
      <td align="center"><strong>数据来源</strong></td>
      <td>扩展查询协议和字段，编写适配器，配置权限与刷新策略</td>
      <td>数据快照、单指标与双指标布局、过期提示</td>
    </tr>
    <tr>
      <td align="center"><strong>镜片组件</strong></td>
      <td>扩展组件协议与校验规则，补充 Core 输出和各端渲染</td>
      <td>对话决策、版本管理和已有输入机制</td>
    </tr>
    <tr>
      <td align="center"><strong>运行终端</strong></td>
      <td>适配显示、输入、存储和版本投递，验证可用能力</td>
      <td>兼容的应用配置、交互规则和进度迁移</td>
    </tr>
  </tbody>
</table>

<details>
<summary><strong>扩展示例 · 从空气质量读数到趋势图</strong></summary>

以下是接入方案，当前版本尚未提供空气质量数据或趋势图。

**显示当前读数**　开发者登记城市、AQI 和 PM2.5 浓度，接入服务端查询并校验数据与时间。按目标端开放网页预览、镜端快照或前台刷新，补充数据契约测试。接入完成后，从只看 AQI 改为同时看 PM2.5，只需调整应用配置。

**显示过去 24 小时的趋势**　现有数据组件一次显示一个字段。要绘制曲线，还需获取时间序列，定义曲线组件的输入和显示规则，并在 Web 与 Lite 分别实现和验证绘制效果。

</details>

## 项目结构

项目使用 TypeScript。Studio 基于 React，服务端使用 Fastify 和 SQLite，两端共享的运行逻辑位于 `packages/core`。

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

## 快速开始

使用 Node.js 24.24.0，在仓库根目录试一个无需密钥或眼镜的离线示例。

```sh
npm ci
npm run build:core
node apps/server/examples/personal.mjs
```

终端会显示倒计时暂停与恢复、计数从 3 变成 4，以及两条记事。这个示例直接调用工具，数据只保留在内存里。

<details>
<summary><strong>打开 Studio，使用自然语言创建应用</strong></summary>

在两个终端分别运行 `npm run dev:server` 和 `npm run dev:studio`，然后打开 [Studio](http://127.0.0.1:5173/)。默认关闭模型调用和设备投递。

要让助手理解自然语言，请将 `.env.example` 复制为本地 `.env`，填写服务端的 `DASHSCOPE_API_KEY`，并将 `LF_MODEL_LIMIT` 从 0 改为正整数。这个数字限制本次服务进程的模型请求总数，一条消息可能发起多次计费请求。请勿提交密钥。

用下面的命令**替代**第一个终端的 `npm run dev:server`，第二个终端保持运行。

```sh
npm run build:core
node --env-file=.env apps/server/src/main.ts
```

试着输入「做一个出门清单，放上手机、钥匙、耳机」。勾选手机后，再说「把钥匙放第一，最后加上门禁卡」。确认修改后，检查手机是否仍然勾着。

</details>

<details>
<summary><strong>数据源、Demo Lab 与设备支持</strong></summary>

- **数据能力**默认关闭。同时配置 `LF_SYNC=b1` 和 `LF_FOCUS_PROFILE=studio-b1-data-v1` 才会开放数据组件。B1 同时启用设备投递入口，仅在准备联调时开启。重启后检查 `http://127.0.0.1:8787/api/health` 返回的 `data_delivery`。
- **天气**使用 Open-Meteo，支持前台刷新。可用城市与字段见 `packages/core/src/data.ts`。
- **NBA** 还需配置 `LF_NBA_WEB=1` 和服务端的 `BALLDONTLIE_API_KEY`。默认仅网页可用。Lite 演示使用 `LF_NBA_SNAPSHOT=1`，比分以同步时的快照为准，更新需重新同步。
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
