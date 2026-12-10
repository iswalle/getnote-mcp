import type {Tool} from "@modelcontextprotocol/sdk/types.js";
export const profileTools: Tool[] = [
  {
    "annotations": {
      "destructiveHint": false,
      "openWorldHint": false
    },
    "description": "得到大脑（Get笔记 / Get 笔记 / GetNote）：向已有笔记末尾补充新进展，保留原文；例如‘把今天的项目进展追加到周报’。先读取目标笔记并向用户确认新增内容，再调用；只需已有note.content.write权限，缺少时才补授权。不会替换原文或自动重试。遇到note_saving，可稍后原样重试；版本冲突或结果不确定时先查原笔记核对，不能换编号或版本盲目再写。修改旧内容仍用update_note。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "note_id": {
          "type": "string",
          "description": "目标笔记ID字符串，先get_note核实目标和原文",
          "pattern": "^[1-9][0-9]*$"
        },
        "content": {
          "type": "string",
          "description": "仅本次新增正文，不要重传整篇笔记；原文保留，以两个换行连接；最多1MiB UTF-8"
        },
        "expected_version": {
          "type": "integer",
          "description": "get_note返回的数字version，不是分段读取的字符串版本；版本冲突后不得自动更换重写",
          "minimum": 0,
          "maximum": 9007199254740991
        },
        "client_request_id": {
          "type": "string",
          "description": "本次操作的唯一编号，1至128个字母数字或._:-；重试必须保持编号、内容、版本完全一致",
          "pattern": "^[A-Za-z0-9._:-]{1,128}$"
        }
      },
      "required": [
        "note_id",
        "content",
        "expected_version",
        "client_request_id"
      ],
      "additionalProperties": false
    },
    "name": "append_note"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "openWorldHint": false,
      "readOnlyHint": true
    },
    "description": "得到大脑（Get笔记 / Get 笔记 / GetNote）：读取记忆资产各来源的数量；笔记数看 note，不能把 total 当笔记数。用户问‘我有多少条笔记’或‘各来源分别有多少条内容’时，读取当前授权用户的记忆资产数量。需要 user.memory.stats.read；只返回统计，不读取画像或记忆正文。只返回当前各来源数量，不返回具体记忆、工作经历或按日期排列的时间线，也不能据此推断跨设备记忆同步。没有日期筛选或历史对比，不能用这些累计数量回答“本周新增多少”。memory_assets.total 是学习留痕总量，绝不是笔记数量，也不是各项之和；笔记数量只用 note，knowledge 是知识库内容条数而非库数，dedao 是得到学习记录，recorder 是录音卡笔记。has_dedao=false 只表示未绑定得到账号。调用失败须说暂未取到，不能当作零；各来源分开说明，不自行加总。",
    "inputSchema": {
      "type": "object",
      "additionalProperties": false
    },
    "name": "get_memory_assets"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "openWorldHint": false,
      "readOnlyHint": true
    },
    "description": "读取当前授权用户已有的「小步眼中的你」个人画像，需要 user.profile.read。用户已明确要求读取或授权前已同意读取时可继续。仅完成授权、未表示要读时先征得同意。会员与非会员均可读已有画像，读取不会触发生成。画像是 AI 总结，用户最新陈述优先，写进可发送话术前核实。问数量请使用记忆统计工具。",
    "inputSchema": {
      "type": "object",
      "additionalProperties": false
    },
    "name": "get_user_profile"
  },
  {
    "name": "generate_user_profile",
    "description": "申请首次生成当前用户的「小步眼中的你」画像，需要 user.profile.read。仅在用户明确要求或同意生成后调用。从已有画像返回 hit，生成已受理则返回 generating，提示几分钟后重新读取画像。失败或结果不明时不自动重试，暂不可生成时说明状态，不主动推荐购买会员。",
    "inputSchema": { "type": "object", "additionalProperties": false },
    "annotations": {
      "readOnlyHint": false,
      "destructiveHint": false,
      "openWorldHint": false,
      "idempotentHint": false
    }
  },
  {
    "annotations": {
      "destructiveHint": false,
      "openWorldHint": false,
      "readOnlyHint": true
    },
    "description": "得到大脑（Get笔记 / Get 笔记 / GetNote）：查看我的笔记标签及其真实ID，供按标签查笔记使用。按标签名前缀查询或分页列出当前用户标签，返回真实id/name/type。将id传入list_notes或list_knowledge_base_notes的tag_id；has_more=true时page加1，保留query和page_size。系统标签可查询，不代表可修改；不创建标签。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "query": {
          "type": "string",
          "description": "标签名前缀，最多64字；省略则列全部标签"
        },
        "page": {
          "type": [
            "null",
            "integer"
          ],
          "description": "从1开始，按has_more翻页，最多100000",
          "minimum": 1,
          "maximum": 100000
        },
        "page_size": {
          "type": [
            "null",
            "integer"
          ],
          "description": "1至100，默认50",
          "minimum": 1,
          "maximum": 100
        }
      },
      "additionalProperties": false
    },
    "name": "list_note_tags"
  }
];
