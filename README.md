# COLENS

**用自然语言为智能眼镜做小工具。需求变了，接着改，已经完成的进度可以保留。**

COLENS 是一个面向 RayNeo 智能眼镜的个人助手原型。你可以在 Studio 里聊天、临时计时，也可以把经常要做的事变成一个能在镜片上操作的小应用。当前版本支持网页预览，镜端联调使用 RayNeo 官方 Lite 模拟器。

[本地运行](#本地运行) · [架构与源码导读](ARCHITECTURE.md) · [离线示例](apps/server/examples/personal.mjs)

## 一个出门清单，改到一半会怎样？

> 我出门老怕落东西。帮我做个出门清单吧，手机、钥匙、耳机、充电宝，拿一件勾一件。

保存清单，点「同步到眼镜」，在 Lite 模拟器里勾掉「手机」。这时你想起来，还得带上门禁卡。

> 把耳机移到第一项，手机后面加上门禁卡。其他顺序不变。

先看修改预览，确认后再次同步。**手机从第一项移到了第二项，勾选跟着手机走。** 新增的门禁卡还没勾，进度从 1/4 变成 1/5。网页与镜端各自保留本端的进度。

清单里的每件物品都有自己的标识。即使位置变了，运行时也能认出同一件物品。[查看状态迁移测试](packages/core/test/content.test.ts)

## 什么时候值得做成应用？

| 用户的需求 | COLENS 的处理方式 |
| --- | --- |
| 「带显示的 AI 眼镜，坐地铁时能用来干嘛？」 | 在同一段对话中回答，允许接着追问。 |
| 「换另一侧，这次拉伸 90 秒。」 | 启动一次计时。已确认的 40 秒默认偏好仍然有效。 |
| 「给我做个手冲助手。闷蒸 30 秒，注水 45 秒，滴滤 60 秒。」 | 生成可以反复打开、切换步骤和计时的工具。 |
| 「再加上相对湿度，气温也保留。」 | 在已有的天气应用上增加一个字段，保留已有指标。 |
| 「做一个勇士队的小组件，只看对阵和比分。」 | 选择 NBA 数据源中的球队和字段。网页可刷新，镜端快照标明数据时间。 |
| 反复组合使用同一组工具 | 在 Demo Lab 中用标注过的模拟历史验证主动建议。用户可以先试用，再决定是否保存。 |

## 从对话到镜片

1. [Personal](apps/server/src/personal.ts) 结合当前对话、已确认偏好、已有应用和[可用能力](apps/server/src/capabilities.ts)，判断应当回答、调用工具、复用还是创建应用。
2. [Builder](apps/server/src/agent.ts) 生成结构化应用配置。服务端检查[配置](packages/core/src/validate.ts)和[修改影响](apps/server/src/impact.ts)，需要确认的改动先展示差异。校验失败时保留原版。
3. [共享运行时](packages/core/src/runtime.ts) 执行计时、列表和交互。[网页预览](apps/studio/src/components/WebHud.tsx)与[镜端应用](apps/rayneo-rapp/product/main.ts)分别处理显示、输入和存储。两端都只执行经过校验的配置。

## 已经验证的范围

- **Web Studio** 支持文字对话、临时工具、应用创建和修改，以及独立的 Demo Lab。
- **RayNeo Emulator Lite** 已验证清单的两次投递、版本读回和进度保留。同步由用户发起。验证环境是官方模拟器，尚未在实体眼镜上验证。
- **外部数据** 使用 Open-Meteo 和 BALLDONTLIE。镜端天气可在支持的配置中刷新，NBA 演示采用带时间的快照。比赛信息可能有延迟。

## 本地运行

使用 [Node.js 24.24.0](.nvmrc)。在项目根目录打开两个终端。默认关闭付费模型和设备投递。

```sh
# 终端一
npm ci
npm run dev:server
```

```sh
# 终端二
npm run dev:studio
```

打开 [本地 Studio](http://127.0.0.1:5173/)。要通过对话创建应用，请先按下方说明启用模型。

**没有密钥也能试工具。** 安装依赖后，以下命令会在内存中完成计时、暂停、恢复、计数和追加记事，并打印最终状态。它直接调用工具，不请求模型，也不写入应用库。

```sh
npm run build:core
node apps/server/examples/personal.mjs
```

<details>
<summary>启用真实对话和可选数据源</summary>

在本机将 [.env.example](.env.example) 复制为 `.env`，填写自己的服务端密钥并按需设置 `LF_MODEL_LIMIT`。默认值为 0。正整数表示本次服务进程允许的模型请求总次数，一条消息可能发起多次请求。真实请求可能产生费用。

用下列命令代替终端一的 `npm run dev:server`。

```sh
npm run build:core
node --env-file=.env apps/server/src/main.ts
```

需要 NBA 数据时，在本机设置 `LF_NBA_WEB=1` 并提供 `BALLDONTLIE_API_KEY`，重启服务后可在 [本机健康检查](http://127.0.0.1:8787/api/health) 查看 `data_delivery` 中是否有 `bdl-nba`。密钥只由服务端读取。

镜端联调另外需要官方 SDK、开发签名和配对宿主。仓库提供适配源码、依赖声明和离线测试，不含安装包、签名材料或配对信息。

</details>

<details>
<summary>运行离线测试与构建</summary>

本地 TLS 测试使用 OpenSSL 3。工具链里的 `@lensforge` 是项目沿用的内部包名。

```sh
npm run typecheck
npm test
node --test apps/studio/test/*.test.ts
node --test apps/rayneo-rapp/poc/test/*.test.mjs
npm run build
```

[静态展示页](docs/index.html)与 Studio 独立。当前仓库保留了展示页布局和示意动画，尚未接入操作实录。要使用真实助手，请运行上方的本地服务。

</details>
