# 从一句话到镜片上的应用

[返回 COLENS](README.md)

用户可以先问一个问题，再决定是否值得把它做成应用。系统把理解需求、构建应用和执行交互分开。这样，修改清单时可以使用模型，勾选一项时只需在本地运行。

## 一次修改经过哪些步骤

以「把耳机移到第一项，手机后面加上门禁卡」为例，用户此前已经勾选了手机。

| 步骤 | 此时需要解决的问题 | 实现 |
| --- | --- | --- |
| 找到对象 | 当前预览的是哪份清单？前一轮有哪些已确认的要求？ | [对话上下文](apps/server/src/conversation.ts)、[偏好](apps/server/src/memory.ts) |
| 选择操作 | Personal 根据当前对象和可用能力决定是否需要修改已有应用。 | [Personal](apps/server/src/personal.ts)、[能力与设备限制](apps/server/src/capabilities.ts) |
| 生成候选 | Builder 基于原版生成结构化配置。系统检查数据结构、操作可达性和目标端支持情况。 | [生成流程](apps/server/src/agent.ts)、[校验](packages/core/src/validate.ts) |
| 确认修改 | 显示修改影响。提交时再次核对应用、基础版本和差异，避免旧的确认按钮覆盖新版本。 | [影响分析](apps/server/src/impact.ts)、[版本检查](packages/core/src/update.ts) |
| 保留进度 | 新版按条目标识恢复已有勾选，新物品使用初始值，删除的条目退出当前清单。 | [运行时迁移](packages/core/src/runtime.ts)、[迁移测试](packages/core/test/content.test.ts) |

如果候选版本没有通过校验，稳定版本仍可使用。修改影响条目标识或状态类型时，不能假定所有旧进度都能沿用。

## Web 和 Lite 如何配合

- [Studio](apps/studio/src/App.tsx) 管理对话、版本预览和同步入口。[Web HUD](apps/studio/src/components/WebHud.tsx) 渲染镜片预览。
- [服务端](apps/server/src/http.ts) 持有模型凭据和工具执行权限。[SQLite 存储](apps/server/src/store.ts) 保存正式区的数据。Demo Lab 使用隔离的模拟数据和时钟，不能向设备投递。
- [镜端适配](apps/rayneo-rapp/product/main.ts) 处理输入、显示与本地存储。网页和镜端使用同一套运行规则，分别保存操作进度。网页上勾选一项，不会实时改变模拟器上的勾选。
- 用户发起同步后，[投递模块](apps/server/src/push.ts) 打包并检查版本读回。版本读回能证明这次投递的结果，不能证明设备此刻仍在线。

## 从外部查询到组件刷新

应用配置保存数据源、查询参数和展示字段。一次查询返回的是带时间的读数。两者分开后，改动目的地需要更新配置，刷新车程只更新读数。

| 环节 | 谁负责 | 关键约束 |
| --- | --- | --- |
| 接入服务 | [HTTP 服务](apps/server/src/http.ts) 注册天气、NBA 的 API 适配器，或通过 [MCP 客户端](apps/server/src/mcp.ts) 发现远程工具。 | 工具需明确授权。服务凭据留在服务端。 |
| 告知可用能力 | [能力目录](apps/server/src/directory.ts) 按环境列出可查询的操作和可绑定的数据源。 | 查询、绑定、刷新分开授权。当前数据组件带刷新键，保存要求同时开放绑定和刷新。 |
| 选择和生成 | Personal Agent 确认对象与字段。App Builder 使用可用布局生成配置。 | 当前选定的地点随任务保留。只有展示契约支持的字段才能放进组件。 |
| 运行和刷新 | [Studio](apps/studio/src/App.tsx) 负责网页取数与调度，[Core](packages/core/src/data.ts) 处理单位、缺失和过期状态。 | 预览、已保存应用及模拟环境各自隔离。刷新不创建新版本，也无需请求模型。 |

以[高德路线](apps/server/src/amap.ts)为例，同名地点由用户选定，保存时保留起终点坐标。改展示字段时复用已有坐标，改目的地时重新解析目的地。路线目前仅在 Web 上使用。

**新增来源时先看输出。** 只需在对话中查询时，可以直接开放符合要求的只读 MCP 工具。需要持续展示时，还要声明字段、单位、数据时间和刷新策略。结构稳定的输出可参考[字段映射示例](apps/server/mcp.example.json)。涉及多次调用或候选选择的服务需要适配器。新增地图等显示形式还要扩展 Core 和终端渲染。

## 工具操作和主动建议

卡片上的加减、暂停和继续直接提交工具标识、版本和操作。服务端核对后更新工具并记录一次成功操作。点击不新增对话轮次，用户可以接着处理上一条消息里的候选项。

[主动建议](apps/server/src/proactive.ts) 可以根据重复使用工具的记录提出可试用的应用。Demo Lab 通过标注的模拟历史复现跨天行为。建议、试用和保存是独立步骤，用户可以放弃试用。

## 复核入口

在根目录完成 `npm ci` 和 `npm run build:core` 后，可单独运行以下检查。

```sh
npm exec --offline -- vitest run --root packages/core test/content.test.ts test/updates.test.ts
node --test apps/server/test/data-contract.test.ts apps/server/test/proactive.test.ts
node --test apps/server/test/amap.test.ts apps/server/test/mcp.test.ts
```

这些离线测试覆盖清单迁移、版本检查、主动建议、MCP 接入和高德路线绑定。真实模型、在线数据源和官方模拟器需要另外验证。完整命令见 [README](README.md)。
