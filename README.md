[![MseeP.ai Security Assessment Badge](https://mseep.net/pr/iswalle-getnote-mcp-badge.png)](https://mseep.ai/app/iswalle-getnote-mcp)

# 得到大脑 MCP Server

让支持 MCP 的 AI 工具（Claude Desktop、Cursor 等）直接读写你的得到大脑笔记：搜索、保存、阅读、整理知识库。

## 准备

1. 在 [得到大脑开放平台](https://www.biji.com/openapi) 创建应用，生成 **API Key** 和 **Client ID**
2. 本机装好 Node.js 20 以上；国内网络下载慢可以先执行 `npm config set registry https://registry.npmmirror.com`

所有得到大脑用户授权后都可以调用，会员享有更高额度（[了解会员](https://www.biji.com/checkout?product_alias=9Ab36BB3ZD&spm=openapi_mcp)）。让 AI 调用 `get_quota` 可以看当前额度。

## 接入 AI 工具

以 Claude Desktop 为例，在 `~/Library/Application Support/Claude/claude_desktop_config.json` 里加上：

```json
{
  "mcpServers": {
    "getnote": {
      "command": "npx",
      "args": ["-y", "@getnote/mcp"],
      "env": {
        "GETNOTE_API_KEY": "你的 API Key",
        "GETNOTE_CLIENT_ID": "你的 Client ID"
      }
    }
  }
}
```

其他工具按各自的 MCP 配置方式填同样的命令和环境变量。也可以用参数传入：`npx @getnote/mcp --api-key <key> --client-id <id>`。

不要把 API Key 写进会提交到代码仓库的文件。

## 笔记列表与详情

`list_notes` 和 `get_note` 均支持可选字段。工具声明支持时，列表和详情可选 `include="classification,read_status"`，也可按需单选。不传保持旧版行为。翻页保留字段选择、原筛选条件和页大小。按来源和类型筛选时，优先使用每条笔记的 `classification.source` 和 `classification.note_type`，中文名称仅用于展示。旧版 `source` 仍可能返回 `vendor_moan`（录音台）或 `earclip`（耳机），与 `recording_station`、`earphones` 分别等价。分类缺失时保留原字段，不能据此断定笔记没有设备来源。`applied_filters` 描述整次查询生效的筛选条件。`partial=true` 时根据 `warnings` 说明哪些数据未能取得，不能当成确实为空。

## 能做什么

接好后直接对 AI 说，例如：

- 「帮我记一下：周五前回复王总」
- 「把这个链接存到得到大脑」
- 「搜一下我哪些笔记提到了 RAG」
- 「找出上周录音台的会议笔记，读一下讲到定价的部分」
- 「把这 3 条笔记放进『产品调研』知识库」

| 分类 | 工具 |
| --- | --- |
| 找笔记 | `list_notes`（可按来源、类型、时间筛选）、`search_account_content`、`search_knowledge_base`、`list_reference_resources` |
| 读笔记 | `get_note`、`batch_get_notes`、`get_note_outline`、`read_note_section`、`get_note_original`、`get_note_transcript`、`get_note_attachments`、`get_note_timeline`、`get_note_chapters`、`get_note_marks`、`get_note_quick_note`、`get_note_todos`、`list_sprouts`、`get_sprout` |
| 写笔记 | `save_note`（文字、链接、图片）、`get_note_task_progress`、`update_note`、`delete_note`、`share_note`、`add_note_tags`、`delete_note_tag` |
| 知识库 | `list_knowledge_bases`、`list_subscribed_knowledge_bases`、`list_knowledge_base_notes`、`create_topic`、`batch_add_notes_to_topic`、`remove_note_from_topic`、文件夹的浏览与增删改 |
| 订阅内容 | 抖音博主、得到直播的订阅和内容读取 |
| 上传 | `upload_image`（图片一步上传）、知识库文件上传相关工具 |
| 账号 | `get_quota` |

几点说明：

- 使用 `list_notes` 的 `source` 筛选设备。录音卡用 `getseed`，录音台用 `recording_station`，耳机用 `earphones`。旧值 `vendor_moan`（录音台）、`earclip`（耳机）仍可直接传入，无需重复查询。个人授权无需登记 SN。查设备全部笔记时只指定来源，用户明确要求笔记类型时再加 `note_type`。
- 长笔记先用 `get_note_outline` 看目录，再用 `read_note_section` 按段读，不用整篇拉取
- 只能新建文字、链接、图片笔记；录音等类型只能在 App 或网页端创建，这里只能读
- 删除是移入回收站，可以在 App 里恢复
- 笔记 ID 一律按字符串传，避免长数字丢精度
- 每个账号每天最多新建 50 个知识库，北京时间 0 点重置
- 旧工具名（如 `recall`、`list_topics`）仍然可用

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `GETNOTE_API_KEY` | API Key（必填） |
| `GETNOTE_CLIENT_ID` | Client ID（必填） |
| `GETNOTE_API_URL` | 换成别的 API 地址，一般不用设 |

## 更新日志

| 版本 | 日期 | 主要变化 |
| --- | --- | --- |
| v1.13.0 | 2026-11-26 | 笔记列表、详情和知识库笔记带上 generation_status（生成中/失败等），没生成完的内容不当最终结果；旧服务端不返回时不显示 |
| v1.12.3 | 2026-11-18 | 文档：说明所有用户都能调用，会员额度更高 |
| v1.12.x | 2026-11-17 | 长笔记按目录分段读；工具改用更好懂的名字，旧名字仍可用；依赖升级到已修复版本 |
| v1.11.0 | 2026-11-04 | 遇到限流自动排队、有限重试；上传中断后能接着传，不重复上传 |
| v1.9.0 | 2026-10-13 | 按书名、作者找书；按引用来源和时间筛选笔记 |
| v1.8.0 | 2026-09-24 | 读取标记、发芽报告和章节时间线；上传文件到知识库 |
| v1.7.0 | 2026-08-13 | 知识库文件夹管理；订阅抖音博主；读取录音原文、附件、时间线和会议待办 |

更早的版本见 [Releases](https://github.com/iswalle/getnote-mcp/releases)。

## License

MIT

## compact 精简模式（候选版本）

列表、搜索和批量读取新增显式 `response_mode: "compact"`（OpenClaw 使用对应 CLI 参数）。服务须已声明 `response.compact.v1`；否则报能力不支持，不自动回退到完整结果。旧默认调用、授权和工具名称不变。搜索先取 400 字符片段，必要时列 10 条候选，相关笔记按 8000 字符预算批读；待读长文走目录和分段。

版本改动见 [CHANGELOG.md](CHANGELOG.md)。

## 2026-12 新能力

- 按标题和真实标签 ID 查找周报、项目记录，支持精确、前缀和包含匹配。
- 向已有笔记追加进展：先读取并确认，传数字版本和固定请求编号，保留原文；冲突时核对后处理。
- 读取已有的“小步眼中的你”画像（user.profile.read），不触发生成；AI 总结须核实后用于话术。
- 独立读取各来源内容数量统计（user.memory.stats.read）；笔记数用 note，total 不代表笔记数，也不自行加总。

旧授权和原有工具继续可用，只有使用新能力且缺少权限时才补授权。客户端更新不等于 WorkBuddy 平台已审核或移动端已完成真机验收。

## 画像和数量统计怎么用

- “帮我生成小步眼中的你。” → 用户明确要求或确认后，用 `generate_user_profile` 申请首次生成，沿用画像权限。处理中可过几分钟再来查看。

### 怎么用这两项能力

- “我的得到大脑有多少条笔记？”→ 读取记忆资产统计，只用 `note` 回答笔记数。
- “分别看看我的笔记、知识库内容和得到学习记录有多少条。”→ 分来源展示统计，不相加；`knowledge` 是内容条数，不是知识库个数。
- “根据小步眼中的你，说说你对我的工作习惯有哪些了解。”→ 读取个人画像，注明这是已有 AI 总结，并请用户纠正过时或不准确的内容。
- “上次会议我答应了什么？”→ 搜索并阅读会议笔记，不能用画像或数量统计代替事实依据。

统计只返回当前数量，不提供具体记忆、时间线、历史增量或跨端同步状态。`total` 单独称“学习留痕”，不是笔记数，也不是各来源之和。`has_dedao=false` 只表示未绑定得到账号，不代表用户没有学习记录；失败或缺失的字段不能报成零。`growth_badge` 按原文展示，不据此推算统计周期。

两项能力分别需要 `user.profile.read` 和 `user.memory.stats.read`；只在用户实际需要且缺少权限时补授对应权限，保留原有授权。会员、非会员都可读取已有数据；读取不生成或刷新画像，不新增记忆。
