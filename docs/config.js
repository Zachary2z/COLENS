/* =========================================================================
   COLENS Showcase — 唯一数据与素材配置入口 (Codex 请优先只修改本文件)
   -------------------------------------------------------------------------
   1. 个人信息：修改 author / email / githubUrl 即可。
   2. 单屏录屏 (FIG. 01 / FIG. 05)：
      填入 video (相对路径如 "./assets/fig01-memory.mp4")、poster 首帧图与 steps 秒数。
   3. 双屏主从同步录屏 (FIG. 02 / FIG. 03 / FIG. 04)：
      - workbenchVideo: 左侧 Web 端完整录屏
      - emulatorVideo:  右侧 RayNeo Lite 模拟器录屏（直接从同步上屏那一帧起录，无需垫黑）
      - emulatorV1Video / emulatorV1Poster (仅 FIG. 04 可选): 热更新前 v1 运行态画面
      - syncAt: 左侧录屏光标点击「同步至 RayNeo」的精确秒数
      - videoFit: 默认 "contain"（完整保留画面边角不裁切），如需铺满可填 "cover"
   ========================================================================= */
window.SITE_CONFIG = {
  author: "Zachary2z",
  email: "",
  githubUrl: "https://github.com/Zachary2z/COLENS",

  /* -----------------------------------------------------------------------
     单屏通栏 16:9 录屏展区 (FIG. 01 & FIG. 05)
     ----------------------------------------------------------------------- */
  solos: {
    fig01: {
      topbarTitle: "COLENS AGENT · MEMORY & TOOLS",
      topbarBadge: "16:9 SOLO CAPTURE",
      video: "",      // 例: "./assets/fig01-memory.mp4"
      poster: "",     // 例: "./assets/fig01-memory-poster.webp"
      videoFit: "contain",
      duration: 14,
      steps: [
        { t: 0, label: "01 基础对话" },
        { t: 3.2, label: "02 临时工具" },
        { t: 7.0, label: "03 临时覆盖" },
        { t: 10.6, label: "04 偏好保护" }
      ],
      fallbackType: "fig01_memory"
    },
    fig05: {
      topbarTitle: "DEMO LAB · PROACTIVE BEHAVIOR SANDBOX",
      topbarBadge: "16:9 SOLO CAPTURE",
      video: "",      // 例: "./assets/fig05-demolab.mp4"
      poster: "",     // 例: "./assets/fig05-demolab-poster.webp"
      videoFit: "contain",
      duration: 16,
      steps: [
        { t: 0, label: "01 注入行为" },
        { t: 4.0, label: "02 模式识别" },
        { t: 8.0, label: "03 主动提议" },
        { t: 12.0, label: "04 沙箱验收" }
      ],
      fallbackType: "fig05_demolab"
    }
  },

  /* -----------------------------------------------------------------------
     双屏主从同步展区 (FIG. 02 / FIG. 03 / FIG. 04)
     ----------------------------------------------------------------------- */
  theaters: {
    fig02: {
      mode: "wake",
      defaultScene: "checklist",
      scenes: {
        checklist: {
          title: "出门检查清单",
          duration: 14,
          syncAt: 7.4,
          workbenchVideo: "",   // 例: "./assets/fig02-checklist-web.mp4"
          workbenchPoster: "",
          emulatorVideo: "",    // 例: "./assets/fig02-checklist-rayneo.mp4"
          emulatorPoster: "",
          videoFit: "contain",
          steps: [
            { t: 0, label: "01 对话" },
            { t: 2.6, label: "02 生成" },
            { t: 5.0, label: "03 HUD" },
            { t: 7.4, label: "04 同步" },
            { t: 10.2, label: "05 表冠" }
          ],
          prompt: "帮我做一个出门检查清单，包含钥匙、耳机、充电宝、雨伞，支持勾选看进度。",
          reply: "已生成「出门检查清单」微应用，适配单色高对比列表与表冠上下选择/短按勾选。",
          items: ["钥匙", "降噪耳机", "充电宝", "折叠伞"],
          checked: [false, false, false, false],
          cursor: 0,
          type: "checklist"
        },
        fitness: {
          title: "健身训练助手",
          duration: 14,
          syncAt: 7.4,
          workbenchVideo: "",
          workbenchPoster: "",
          emulatorVideo: "",
          emulatorPoster: "",
          videoFit: "contain",
          steps: [
            { t: 0, label: "01 对话" },
            { t: 2.6, label: "02 生成" },
            { t: 5.0, label: "03 HUD" },
            { t: 7.4, label: "04 同步" },
            { t: 10.2, label: "05 表冠" }
          ],
          prompt: "做一个健身训练助手，记录 4 组卧推，每完成一组自动进入 60 秒休息倒计时。",
          reply: "已按你的长期偏好（60s / 4 组）生成「健身训练助手」，镜片支持表冠一键完组并计时。",
          set: 1,
          totalSets: 4,
          restSec: 60,
          type: "fitness"
        },
        coffee: {
          title: "手冲咖啡助手",
          duration: 14,
          syncAt: 7.4,
          workbenchVideo: "",
          workbenchPoster: "",
          emulatorVideo: "",
          emulatorPoster: "",
          videoFit: "contain",
          steps: [
            { t: 0, label: "01 对话" },
            { t: 2.6, label: "02 生成" },
            { t: 5.0, label: "03 HUD" },
            { t: 7.4, label: "04 同步" },
            { t: 10.2, label: "05 表冠" }
          ],
          prompt: "帮我建一个手冲咖啡助手，分闷蒸、一段注水、二段注水三个阶段，带计时指引。",
          reply: "已采用默认参数 15g / 92°C 生成三阶段手冲指引，表冠旋转即可切段。",
          stages: [
            { name: "01 闷蒸 Bloom", target: "30ml", time: "00:30" },
            { name: "02 一段注水", target: "130ml", time: "01:15" },
            { name: "03 二段收尾", target: "225ml", time: "02:10" }
          ],
          stageIdx: 0,
          type: "coffee"
        },
        speech: {
          title: "演讲提示助手",
          duration: 14,
          syncAt: 7.4,
          workbenchVideo: "",
          workbenchPoster: "",
          emulatorVideo: "",
          emulatorPoster: "",
          videoFit: "contain",
          steps: [
            { t: 0, label: "01 对话" },
            { t: 2.6, label: "02 生成" },
            { t: 5.0, label: "03 HUD" },
            { t: 7.4, label: "04 同步" },
            { t: 10.2, label: "05 表冠" }
          ],
          prompt: "给我做一个演讲提词助手，把我的产品介绍分成 3 页提纲，方便戴着眼镜手动翻页。",
          reply: "已生成极简分页提词器，每页控制在 3 行以内以保证余光扫读清晰，表冠即可翻页。",
          pages: [
            "01 痛点定义\n· 传统 AR App 交互过重\n· 单色视场需要即用即走",
            "02 核心方案\n· 对话即生成 532nm 微应用\n· 运行中无感热更新进度",
            "03 主动进化\n· 记忆分层区分临时覆盖\n· 沙箱回放验证主动建议"
          ],
          pageIdx: 0,
          type: "speech"
        }
      }
    },

    fig03: {
      mode: "wake",
      defaultScene: "weather",
      scenes: {
        weather: {
          title: "天气实况",
          duration: 13,
          syncAt: 6.8,
          workbenchVideo: "",
          workbenchPoster: "",
          emulatorVideo: "",
          emulatorPoster: "",
          videoFit: "contain",
          steps: [
            { t: 0, label: "01 指令" },
            { t: 2.4, label: "02 拉取" },
            { t: 4.6, label: "03 HUD" },
            { t: 6.8, label: "04 同步" },
            { t: 9.6, label: "05 切页" }
          ],
          prompt: "帮我做一个上海天气小组件，只看当前气温、体感温度和湿度，镜端带更新时间。",
          reply: "已接入实时天气 API 并压缩为 3 页单色快照，表冠可切换实况、未来 3 小时与出行建议。",
          city: "SHANGHAI",
          updatedAt: "14:20 LIVE",
          pages: [
            { title: "1/3 当前实况", big: "21°C", lines: ["体感 19°C · 湿度 54%", "晴转多云 · 微风 2 级"] },
            { title: "2/3 未来 3 小时", big: "20°→17°", lines: ["15:00 20°C  晴", "17:00 17°C  多云 0% 降水"] },
            { title: "3/3 出行建议", big: "薄外套", lines: ["晚间降温 4°C", "无需携带雨具 · AQI 38"] }
          ],
          pageIdx: 0,
          type: "api_pages"
        },
        nba: {
          title: "NBA 赛事",
          duration: 13,
          syncAt: 6.8,
          workbenchVideo: "",
          workbenchPoster: "",
          emulatorVideo: "",
          emulatorPoster: "",
          videoFit: "contain",
          steps: [
            { t: 0, label: "01 指令" },
            { t: 2.4, label: "02 拉取" },
            { t: 4.6, label: "03 HUD" },
            { t: 6.8, label: "04 同步" },
            { t: 9.6, label: "05 切页" }
          ],
          prompt: "连接 NBA 赛事数据，关注我常用的湖人队，展示实时比分、节次和更新时间戳。",
          reply: "已匹配记忆中的关注球队（Lakers），同步后可通过表冠翻看实时比分、核心球员与下场赛程。",
          city: "NBA · LAL",
          updatedAt: "Q4 02:18",
          pages: [
            { title: "1/3 实时快照", big: "LAL 108 : 104", lines: ["vs GSW · Q4 剩余 02:18", "更新于 14:22:08 · LIVE"] },
            { title: "2/3 核心数据", big: "#23 · 29 PTS", lines: ["Reb 8 · Ast 9 · FG 56%", "#3  · 24 PTS · 12 REB"] },
            { title: "3/3 下一场赛程", big: "THU 11:00", lines: ["LAL vs DEN · 主场", "已设置开赛前 15m 轻提醒"] }
          ],
          pageIdx: 0,
          type: "api_pages"
        }
      }
    },

    fig04: {
      mode: "hot-reload",
      defaultScene: "checklist_v2",
      scenes: {
        checklist_v2: {
          title: "出门清单 · 保勾选",
          duration: 13,
          syncAt: 6.6,
          workbenchVideo: "",
          workbenchPoster: "",
          emulatorV1Video: "",   // 可选: 热更新前 v1 运行中录屏
          emulatorV1Poster: "",  // 可选: 若只放 v1 静态截图填这里即可
          emulatorVideo: "",     // 热更新后 v2 镜端录屏（从更新出现那一帧起录）
          emulatorPoster: "",
          videoFit: "contain",
          steps: [
            { t: 0, label: "01 运行中" },
            { t: 2.3, label: "02 修改" },
            { t: 4.4, label: "03 Diff" },
            { t: 6.6, label: "04 热更" },
            { t: 9.4, label: "05 验证" }
          ],
          prompt: "出门清单加上「工牌」，顺便把钥匙挪到第一位，别清空我已经勾好的两项。",
          reply: "已生成增量补丁 v2，保留「降噪耳机」「钥匙」已完成状态并新增「工牌」。",
          diff: "+ 新增项: 工牌  |  ↕ 排序置顶: 钥匙\n↺ 保留运行态: 已勾选进度 2/4 → 2/5",
          v1: {
            header: "CHECKLIST v1 · 2/4",
            items: [
              { name: "降噪耳机", done: true },
              { name: "钥匙", done: true },
              { name: "充电宝", done: false },
              { name: "折叠伞", done: false }
            ]
          },
          v2: {
            header: "CHECKLIST v2 · 2/5",
            items: [
              { name: "钥匙 (置顶)", done: true },
              { name: "降噪耳机", done: true },
              { name: "工牌 (NEW)", done: false },
              { name: "充电宝", done: false },
              { name: "折叠伞", done: false }
            ]
          },
          type: "hot_checklist"
        },
        fitness_v2: {
          title: "健身助手 · 保组数",
          duration: 13,
          syncAt: 6.6,
          workbenchVideo: "",
          workbenchPoster: "",
          emulatorV1Video: "",
          emulatorV1Poster: "",
          emulatorVideo: "",
          emulatorPoster: "",
          videoFit: "contain",
          steps: [
            { t: 0, label: "01 运行中" },
            { t: 2.3, label: "02 修改" },
            { t: 4.4, label: "03 Diff" },
            { t: 6.6, label: "04 热更" },
            { t: 9.4, label: "05 验证" }
          ],
          prompt: "我现在练到第 3 组有点累，把休息时间改成 90 秒，再加一个跳过休息按键。",
          reply: "已热更新至 v2：组间休息延长至 90s 并新增 [跳过休息]，当前进度稳稳保留在第 3/4 组。",
          diff: "~ restSec: 60s → 90s  |  + Action: 跳过休息\n↺ 保留运行态: 当前进度 第 3/4 组",
          v1: {
            header: "FITNESS v1 · SET 3/4",
            big: "00:60",
            sub: "第 3 / 4 组 · 默认休息 60s",
            foot: "▲/▼ 调组 · ● 下一组"
          },
          v2: {
            header: "FITNESS v2 · SET 3/4",
            big: "01:30",
            sub: "第 3 / 4 组 · 已保留进度 · 新休息 90s",
            foot: "▲/▼ 调组 · ● 跳过休息"
          },
          type: "hot_card"
        },
        weather_v2: {
          title: "天气组件 · 改字段",
          duration: 13,
          syncAt: 6.6,
          workbenchVideo: "",
          workbenchPoster: "",
          emulatorV1Video: "",
          emulatorV1Poster: "",
          emulatorVideo: "",
          emulatorPoster: "",
          videoFit: "contain",
          steps: [
            { t: 0, label: "01 运行中" },
            { t: 2.3, label: "02 修改" },
            { t: 4.4, label: "03 Diff" },
            { t: 6.6, label: "04 热更" },
            { t: 9.4, label: "05 验证" }
          ],
          prompt: "天气镜片上把湿度去掉，换成紫外线指数，城市还是保持上海。",
          reply: "已完成单色视场字段裁剪：移除湿度、补入 UV 指数，当前城市 SHANGHAI 状态保持不变。",
          diff: "- 移除字段: 湿度  |  + 新增字段: UV 指数\n↺ 保留运行态: CITY = SHANGHAI",
          v1: {
            header: "SHANGHAI v1 · LIVE",
            big: "21°C",
            sub: "体感 19°C · 湿度 54% · 晴",
            foot: "14:20 UPDATED"
          },
          v2: {
            header: "SHANGHAI v2 · LIVE",
            big: "21°C",
            sub: "体感 19°C · UV 中等(4) · 晴",
            foot: "v2 FIELD PATCHED · LIVE"
          },
          type: "hot_card"
        }
      }
    }
  }
};
