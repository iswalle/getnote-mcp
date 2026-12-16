#!/usr/bin/env node
import { noteInclude } from "./discovery";
import {profileTools} from "./profile-tools";
import {noUserArgs} from "./profile-input";
/**
 * getnote-mcp — MCP server for 得到大脑 OpenAPI
 *
 * Usage:
 *   GETNOTE_API_KEY=your_key GETNOTE_CLIENT_ID=your_client_id node dist/index.js
 *   or pass --api-key and --client-id flags
 */

import {compactToolResult} from "./compact";
import {chapterEndTimes} from "./chapters.js";
import {progressiveTools,canonicalNames,legacyToolName,serverInstructions,outlineInput,sectionInput} from "./progressive.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { GetNoteClient, GetNoteAPIError, SaveNoteReq, UpdateNoteReq } from "./client.js";
import { OPENAPI_MEMBERSHIP_PURCHASE_URL } from "./membership.js";
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve, isAbsolute, sep } from "node:path";

const operationIDSchema={type:'string',pattern:'^[A-Za-z0-9._:-]{1,128}$',minLength:1,maxLength:128,description:'可选的原上传操作标识；恢复时必须复用。仅服务器协商支持时可用，不支持时明确失败。'};
const recoveryDescription='保留已上传对象和同一笔记 client_request_id；保存遇限流不要重新上传。凭据敏感，不得放进聊天、日志或命令参数。任务 pending/processing 不等于完成。恢复仅查询原 operation_id，不能自动申请新 key。';
const operationIDInput=z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);


const pkg = JSON.parse(
  readFileSync(join(__dirname, "..", "package.json"), "utf-8")
) as { version: string };
const SERVER_VERSION: string = pkg.version;

// ─── Security ────────────────────────────────────────────────────────────────

/**
 * 校验并解析 upload_image 的 image_path，防止路径穿越（安全漏洞 #10）。
 *
 * 为什么要校验：upload_image 会把 image_path 指向的本地文件读出来并上传到公网
 * CDN。如果不校验，攻击者只要能发起 MCP 调用，就能传入任意路径
 * （如 "/etc/passwd"、"../../.ssh/id_rsa"），把宿主机上的任意敏感文件读出来
 * 并外泄到 CDN —— 等同于任意文件读取漏洞。
 *
 * 校验策略：
 *  - 拒绝 null byte：底层 syscall 会在 \0 处截断字符串，可绕过后续校验。
 *  - 拒绝绝对路径（以 / 或 \ 开头，或平台判定为绝对路径）。
 *  - 拒绝包含 ".." 的路径段：避免跳出工作目录 / 允许目录。
 *  - 用 realpathSync + resolve 解开符号链接，确保最终真实路径严格位于允许
 *    目录内（防止软链逃逸）。未设置 GETNOTE_MCP_ALLOWED_ROOT 时，默认使用
 *    当前工作目录作为允许目录。
 *
 * @returns 经校验、可安全读取的最终路径。
 */
function resolveSafeImagePath(imagePath: string): string {
  if (typeof imagePath !== "string" || imagePath.length === 0) {
    throw new Error("image_path must be a non-empty string");
  }
  // null byte 会截断底层路径字符串，从而绕过后续的字符串校验
  if (imagePath.includes("\0")) {
    throw new Error("image_path must not contain null bytes");
  }
  // 绝对路径直接拒绝（覆盖 POSIX 的 "/"、Windows 的 "\" 与盘符）
  if (isAbsolute(imagePath) || /^[/\\]/.test(imagePath)) {
    throw new Error(
      "image_path must be a relative path; absolute paths are not allowed"
    );
  }
  // 任意 ".." 路径段都可能用来跳出允许目录
  if (imagePath.split(/[/\\]/).includes("..")) {
    throw new Error('image_path must not contain ".." path segments');
  }

  const allowedRoot = process.env.GETNOTE_MCP_ALLOWED_ROOT || process.cwd();
  const rootReal = realpathSync(resolve(allowedRoot));
  const target = realpathSync(resolve(rootReal, imagePath));
  if (target !== rootReal && !target.startsWith(rootReal + sep)) {
    throw new Error("image_path resolves outside of the allowed root");
  }
  return target;
}

// ─── Config ──────────────────────────────────────────────────────────────────

function getApiKey(): string {
  // 1. --api-key flag
  const flagIdx = process.argv.indexOf("--api-key");
  if (flagIdx !== -1 && process.argv[flagIdx + 1]) {
    return process.argv[flagIdx + 1];
  }
  // 2. environment variable
  const envKey = process.env.GETNOTE_API_KEY;
  if (envKey) return envKey;

  console.error(
    "Error: API key required. Set GETNOTE_API_KEY env var or pass --api-key <key>"
  );
  process.exit(1);
}

function getClientId(): string {
  // 1. --client-id flag
  const flagIdx = process.argv.indexOf("--client-id");
  if (flagIdx !== -1 && process.argv[flagIdx + 1]) {
    return process.argv[flagIdx + 1];
  }
  // 2. environment variable
  const envKey = process.env.GETNOTE_CLIENT_ID;
  if (envKey) return envKey;

  console.error(
    "Error: Client ID required. Set GETNOTE_CLIENT_ID env var or pass --client-id <id>"
  );
  process.exit(1);
}

function snowflakeID(value: unknown, field: string): string | number {
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return value;
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  throw new Error(
    `${field} must be a decimal string; only legacy integers within JavaScript's safe range are accepted`
  );
}

// ─── Tool Definitions ────────────────────────────────────────────────────────

const noteIncludeProperty = {
  type: "string", enum: [...noteInclude.options],
  description: "可选。classification 返回公开来源和笔记类型，read_status 用 partial 和 warnings 提示附属数据缺失。翻页时保持原值。",
};
const noteDiscoveryProperties = {
 title:{type:"string",description:"笔记标题原样匹配，与其他条件AND；不做语义搜索"},
 title_match:{type:"string",enum:["exact","prefix","contains"],description:"默认exact；需title；百分号与下划线按字面匹配"},
 tag_id:{type:"string",description:"list_note_tags 返回的真实标签ID字符串；不与课程ID组合"},
  page: { type: "integer", minimum: 1, description: "知识库内可用页码；与 cursor 互斥" },
  source: { type: "string", description: "笔记真实来源精确筛选：recording_station=AI录音台/墨案MOAN录音台，getseed=GetSeed录音卡（长录音与闪念），earphones=耳机，兼容 vendor_moan（录音台）、earclip（耳机）。个人无需登记 SN。dedao=得到。查设备全部笔记只加来源，不额外限定audio/meeting；未限定设备时不加设备来源。" },
  note_type: { type: "string", description: "真实类型精确筛选：ref=引用划线，audio=即时/普通录音，local_audio=上传音频文件，class_audio=自己录制的课堂笔记，meeting=会议，internal_record=内录，recorder_audio/recorder_flash_audio=录音卡长录音/闪念。录音不默认限定dedao或课程。" },
  reference_resource_type: { type: "string", description: "引用资源类型，如 ebook、course_article、audio_book" },
  reference_resource_id: { type: "string", description: "引用资源 ID，必须字符串；同时传 source 和 reference_resource_type" },
  reference_course_type:{type:"string",description:"课程容器类型，当前66；与reference_course_id配对，source=dedao，个人笔记，不与topic_id组合"},
  reference_course_id:{type:"string",description:"真实课程容器ID字符串，来自list_reference_resources；不使用课节resource_id替代"},
  reference_article_url: { type: "string", description: "按得到课节链接筛选笔记，支持跳转到课节的得到官方短链。课程主页和站外链接会报参数错误。" },
  topic_id: { type: "string", description: "知识库 ID，限定授权范围" },
  page_size: { type: "integer", minimum: 1, maximum: 100, description: "每页 1–100 条，默认 20" },
  ...Object.fromEntries(["created_from", "created_to", "edited_from", "edited_to", "record_updated_from", "record_updated_to"].map(key => [key, { type: "string", description: "RFC3339 带时区，from 包含、to 不包含；三种时间轴独立" }])),
};
const knowledgeLookupProperties = {
  query: { type: "string", description: "只匹配知识库名/书名，不匹配作者；与 author 同时传时为 AND。多候选须核对书名、作者和 book_id" },
  author: { type: "string", description: "书籍作者，限 BOOKSPACE；只有作者线索时只传 author，不猜书名或把作者填进 query" },
  book_id: { type: "string", description: "书籍 ID 字符串，限 BOOKSPACE" },
  page_size: noteDiscoveryProperties.page_size,
};
const snippetProperties={
  response_mode:{type:"string",enum:["snippet","compact"],description:"推荐显式compact，兼容snippet；只传max_snippet_chars默认snippet，两项都不传保持旧正文。需search.snippet.v1，不支持课程内语义筛选"},
  max_snippet_chars:{type:"integer",minimum:100,maximum:1000,description:"每个命中的Unicode码点上限，默认400；单独传此参数默认snippet；两项都不传保持旧行为，full只表示完整片段；引用原话或精确数字前须核对原文"},
};

const TOOLS: Tool[] = [
  ...profileTools,
  ...progressiveTools,
  {
    name:"list_reference_resources",
    description:"按课程名/老师定位有个人笔记的得到课程，不需要知识库。query仅课程名exact/prefix，author精确，二者AND且至少一个；用返回course_type+course_id筛选list_notes。核对reference.resources.v1与applied_filters，空页has_more=true仍沿next_cursor继续。保留每页partial/warnings及候选metadata_state；course_directory_no_lessons表示目录缺课节，末页has_more=false仍不能宣称找全老师的全部课程。total未知，不冒充全站课程列表或课程内语义搜索。",
    inputSchema:{type:"object",properties:{source:{type:"string",enum:["dedao"]},resource_type:{type:"string",enum:["course"]},query:{type:"string",description:"课程名，author可单独提供"},author:{type:"string",description:"老师准确姓名，与query为AND"},match_mode:{type:"string",enum:["exact","prefix"],description:"只控制课程名，默认exact"},page_size:noteDiscoveryProperties.page_size,cursor:{type:"string",description:"原样保留的游标，继续时保持全部筛选"}},required:["source","resource_type"],additionalProperties:false},
  },
  {
    name:"get_notes",
    description:"单次后端批量读取最多20个去重个人笔记ID，保持顺序。默认content/ref_content/reference，original需显式选择；引用原文ref_content，content是评论。推荐response_mode=compact、max_total_chars=8000。旧模式默认32000/最多64000Unicode码点及1MiB。逐条保留ok/unavailable/failed/deferred_budget、content_state、pending_ids和partial，成功调用不代表每条读完；整条超预算按需改用get_note_outline和read_note_section，不自动并发20次。不批量开放知识库共享权限。需note.batch_detail.v1。",
    inputSchema:{type:"object",properties:{response_mode:{type:"string",enum:["compact"],description:"显式精简；推荐max_total_chars=8000，不传保持旧行为"},ids:{type:"array",items:{type:"string",description:"正int64十进制字符串，不能传JS Number"},minItems:1,maxItems:200},fields:{type:"array",items:{type:"string",enum:["content","ref_content","reference","original"]}},max_total_chars:{type:"integer",minimum:1,maximum:64000,description:"正文Unicode码点预算，默认32000；不会截断成功项"}},required:["ids"],additionalProperties:false},
  },
  // ── Notes ──
  {
    name: "list_notes",
    description:
      "按来源、引用资源或知识库查找笔记。列表只返回定位信息；少量个人笔记正文按需用get_notes，知识库共享笔记保持get_note原权限路径。新查询核对meta.capabilities、applied_filters并按pagination.next_cursor翻页；partial/warnings未解决时末页也不代表来源完整。书库无匹配可按note_type=ref列定位信息，在真实reference中核对书籍作者/书名/book_id；保留时间、平台和知识库范围，平台未知不自加dedao，一次发现最多5页，未遍历完说明未查完。book_info.author与reference.author冲突须分别标注，候选不直接认定作者身份。total_count=null表示未知。generation_status非completed时正文可能为空或不完整，不当最终内容，稍后再读详情；缺失表示旧服务端未提供。",
    inputSchema: {
      type: "object" as const,
      properties: {
        ...noteDiscoveryProperties,
        include: noteIncludeProperty,
        response_mode:{type:"string",enum:["compact"],description:"精简定位信息，推荐首屏page_size=10；不传保持旧行为"},
        cursor: {
          type: "string",
          description: "首次省略。来源/类型/时间等新筛选使用pagination.next_cursor，保持原条件和page_size，直到has_more=false；仅旧默认列表沿旧响应cursor继续。不转换、不复用其他来源游标。",
        },
      },
      required: [],
    },
  },
  {
    name: "get_note",
    description: "获取指定笔记的详细内容，包括正文、标签、附件、音频转录、网页链接等。\n\n**字段语义说明（AI Agent 重要参考）**：\n`content` 通常是 AI 总结，不一定是原文。不同类型笔记的原文字段如下：\n- 引用笔记（ref）：原文 = `note.ref_content`，`note.content` 是个人评论\n- 普通文字笔记（plain_text）：原文 = `note.content`\n- 链接/网页笔记（link）：原文 = `note.web_page.content`，AI 总结 = `note.content`\n- 录音笔记（audio/local_audio/meeting/recorder_audio/recorder_flash_audio/class_audio/internal_record）：转写原文 = `note.audio.original`，AI 总结 = `note.content`\n\n用户要求'读原文'时，先看 `note.note_type`，再按上述对应关系取字段。`note.generation_status` 不是 completed 时正文可能为空或只有一半，不当最终内容，稍后再读详情；缺失表示旧服务端未提供。",
    inputSchema: {
      type: "object" as const,
      properties: {
        id: {
          type: ["string", "number"],
          description: "笔记 ID。必须优先传十进制字符串；仅为兼容旧调用接受 JavaScript 安全整数",
        },
        include: noteIncludeProperty,
        image_quality: {
          type: "string",
          enum: ["original"],
          description: "图片质量。传 'original' 返回正文中图片的原图链接（无压缩）",
        },
      },
      required: ["id"],
    },
  },
  {
    name: "get_note_original",
    description: "直接读取笔记原文。引用笔记返回 ref_content，链接笔记返回网页原文，录音笔记返回转写原文，文字笔记返回正文；无原文或不支持的类型会报错。",
    inputSchema: { type: "object" as const, properties: { id: { type: ["string", "number"], description: "笔记 ID，推荐十进制字符串" } }, required: ["id"] },
  },
  {
    name: "get_note_transcript",
    description: "直接读取录音台、录音卡、耳机及录音、会议或课堂笔记的转写原文；设备来源先用list_notes.source定位。没有转写时明确返回不可用，不用AI总结代替。",
    inputSchema: { type: "object" as const, properties: { id: { type: ["string", "number"], description: "笔记 ID，推荐十进制字符串" } }, required: ["id"] },
  },
  {
    name: "get_note_attachments",
    description: "直接列出笔记中的图片、音频和文件附件，不需要从完整详情中猜字段。",
    inputSchema: { type: "object" as const, properties: { id: { type: ["string", "number"], description: "笔记 ID，推荐十进制字符串" } }, required: ["id"] },
  },
  {
    name: "get_note_timeline",
    description: "直接读取录音或会议笔记的结构化时间线和原文资源；没有时间线时明确返回不可用。",
    inputSchema: { type: "object" as const, properties: { id: { type: ["string", "number"], description: "笔记 ID，推荐十进制字符串" } }, required: ["id"] },
  },
  {
    name: "get_note_chapters",
    description: "读取总结中的独立章节时间线 chapter_timeline；start_ms/end_ms 为毫秒，保留 source。缺少结束时间仅用下一章起点推导 end_source=next_chapter_start；末章未知为 null，不猜录音时长单位。与录音 moments 和标记分别读取，不能相互替代。",
    inputSchema: { type: "object" as const, properties: { id: { type: "string", description: "笔记 ID" } }, required: ["id"] },
  },
  {
    name: "get_note_quick_note",
    description: "直接读取录音笔记的快捷笔记；没有快捷笔记时明确返回不可用。",
    inputSchema: { type: "object" as const, properties: { id: { type: ["string", "number"], description: "笔记 ID，推荐十进制字符串" } }, required: ["id"] },
  },
  {
    name: "get_note_todos",
    description: "读取从会议总结中明确的待办章节按规则解析出的条目。返回 source 和 items；空列表表示未识别到明确待办章节，不应让模型自由补写。",
    inputSchema: { type: "object" as const, properties: { id: { type: ["string", "number"], description: "笔记 ID，推荐十进制字符串" } }, required: ["id"] },
  },
  {
    name: "save_note",
    description:
      "新建笔记（⚠️ 仅支持新建，不支持编辑已有笔记）。支持纯文本笔记（plain_text）、链接笔记（link）和图片笔记（img_text）。\n\n🔗 **笔记内链**：Get笔记正文支持链接到其他笔记，格式为 `https://biji.com/note/{note_id}`。如需在笔记正文中引用其他笔记，按此格式填写 content 中的链接。若当前笔记后续会被分享出去，则应优先调用 `share_note` 工具获取被引用笔记的分享链接，并以分享链接替代内链写入正文。\n\n**图片笔记流程**：先用 upload_image 上传图片获取 image_url，再调用此接口传入 image_urls。\n\n**返回值说明**：\n- `plain_text`：同步返回 `id`、`title`、`created_at`、`updated_at`。\n- `link`（分享链接：`biji.com/note/share_note/*` 或 `d.biji.com/*` 短链）：同步返回 `id`、`title`、`created_at`、`updated_at`，**无需轮询**。\n- `link`（普通链接）：返回 `tasks` 数组（每项含 `task_id` 和 `url`），需用 `get_note_task_progress` 轮询进度。",
    inputSchema: {
      type: "object" as const,
      properties: {
        title: {
          type: "string",
          description: "笔记标题",
        },
        content: {
          type: "string",
          description: "笔记正文（Markdown 格式）。链接笔记不需要此字段",
        },
        note_type: {
          type: "string",
          enum: ["plain_text", "link", "img_text"],
          description: "笔记类型：plain_text（纯文本，默认）、link（链接笔记）、img_text（图片笔记）",
          default: "plain_text",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "标签列表（最多 5 个，每个不超过 10 个汉字）",
        },
        parent_id: {
          type: ["string", "number"],
          description: "父笔记 ID（优先传十进制字符串；创建子笔记时填，父笔记的 is_child_note 必须为 false）",
        },
        topic_id: {
          type: "string",
          description: "目标知识库 ID（来自 list_topics；支持 DEFAULT、BOOKSPACE、CUSTOMER、TEAMSPACE）",
        },
        client_request_id: {
          type: "string",
          description: "可选幂等键（1-128 个 ASCII 字符）。重试同一创建请求时必须复用同一个值",
        },
        link_url: {
          type: "string",
          description: "链接 URL（note_type=link 时必填）。分享链接（biji.com/note/share_note/* 或 d.biji.com/* 短链）同步返回笔记 ID；普通链接异步处理需轮询",
        },
        image_urls: {
          type: "array",
          items: { type: "string" },
          description: "图片 URL 列表（note_type=img_text 时必填）",
        },
      },
      required: [],
    },
  },
  {
    name: "get_note_task_progress",
    description:
      "查询创建笔记任务的处理进度。用于链接笔记（note_type=link）创建后，通过 save_note 返回的 task_id 轮询任务状态，直到 status 变为 success（可获取 note_id）或 failed（可获取 error_msg）。建议每 10~30 秒轮询一次，约 3 分钟内完成。需要 note.content.read scope。",
    inputSchema: {
      type: "object" as const,
      properties: {
        task_id: {
          type: "string",
          description: "任务 ID（创建链接笔记时 save_note 返回的 tasks[].task_id）",
        },
      },
      required: ["task_id"],
    },
  },
  {
    name: "delete_note",
    description: "删除笔记（移入回收站）。需要 note.content.trash scope。",
    inputSchema: {
      type: "object" as const,
      properties: {
        note_id: {
          type: ["string", "number"],
          description: "笔记 ID。必须优先传十进制字符串；仅兼容 JavaScript 安全整数",
        },
      },
      required: ["note_id"],
    },
  },
  {
    name: "update_note",
    description:
      "更新已有笔记的标题、内容或标签。⚠️ 仅支持 plain_text 类型笔记，链接笔记、图片笔记等暂不支持更新。至少需要传 title、content、tags 中的一个。tags 是替换操作，会覆盖原有标签。",
    inputSchema: {
      type: "object" as const,
      properties: {
        note_id: {
          type: ["string", "number"],
          description: "笔记 ID（必填，优先传十进制字符串）",
        },
        title: {
          type: "string",
          description: "新标题（可选，不传则不更新）",
        },
        content: {
          type: "string",
          description: "新内容，Markdown 格式（可选，不传则不更新）",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "新标签列表（可选，不传则保持原标签；传则替换原有标签）",
        },
      },
      required: ["note_id"],
    },
  },

  // ── Tags ──
  {
    name: "add_note_tags",
    description: "为指定笔记添加标签。",
    inputSchema: {
      type: "object" as const,
      properties: {
        note_id: {
          type: ["string", "number"],
          description: "笔记 ID（优先传十进制字符串）",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "要添加的标签名称列表",
        },
      },
      required: ["note_id", "tags"],
    },
  },
  {
    name: "delete_note_tag",
    description: "删除笔记的指定标签（系统标签不可删除）。",
    inputSchema: {
      type: "object" as const,
      properties: {
        note_id: {
          type: ["string", "number"],
          description: "笔记 ID（优先传十进制字符串）",
        },
        tag_id: {
          type: "string",
          description: "要删除的标签 ID（来自 add_note_tags 返回或 get_note 的 tags[].id 字段）",
        },
      },
      required: ["note_id", "tag_id"],
    },
  },

  // ── Knowledge / Topics ──
  {
    name: "list_topics",
    description: "获取用户创建、拥有或加入的知识库列表，默认DEFAULT；查书名/书籍作者显式scope=BOOKSPACE，query只匹配书名、author匹配书籍作者，二者AND，只有作者线索就只传author。返回topics[]、has_more、total，完整分页并核对book_info。无匹配且用户未限定只查自有时，用list_subscribe_topics保留全部条件补查；仍无匹配再按list_notes的引用来源路线补查，不能把空书库当账号没有划线。用户限定具体知识库时保留原范围；来源作者冲突保留为待核验候选。",
    inputSchema: {
      type: "object" as const,
      properties: {
        ...knowledgeLookupProperties,
        page: {
          type: "number",
          description: "页码，从 1 开始（默认 1）",
          default: 1,
        },
        scope: {
          type: "string",
          enum: ["DEFAULT", "CUSTOMER", "BOOKSPACE", "TEAMSPACE"],
          description: "知识库类型，默认 DEFAULT",
          default: "DEFAULT",
        },
      },
      required: [],
    },
  },
  {
    name: "create_topic",
    description: "创建新的知识库。⚠️ 限制：每天最多创建 50 个知识库，北京时间自然日 00:00 重置。",
    inputSchema: {
      type: "object" as const,
      properties: {
        name: {
          type: "string",
          description: "知识库名称（必填）",
        },
        description: {
          type: "string",
          description: "知识库描述（可选）",
        },
        cover: {
          type: "string",
          description: "封面图片 URL（可选）",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "list_topic_notes",
    description: "列出知识库内可访问的笔记，支持来源、引用资源、时间筛选。列表只返回定位信息；需要正文和完整元数据时调用 get_note。按 pagination.next_page 翻页；去重 ID，重复游标/页码、无进展或中途失败不能声称全量完成。generation_status非completed时正文可能为空或不完整，不当最终内容，稍后再读详情；缺失表示旧服务端未提供。",
    inputSchema: {
      type: "object" as const,
      properties: {
        ...noteDiscoveryProperties,
        topic_id: {
          type: "string",
          description: "知识库 ID",
        },
        page: {
          type: "number",
          description: "页码，从 1 开始（默认 1）",
          default: 1,
        },
      },
      required: ["topic_id"],
    },
  },
  {
    name: "batch_add_notes_to_topic",
    description: "批量将笔记添加到知识库（每批最多 20 个）。",
    inputSchema: {
      type: "object" as const,
      properties: {
        topic_id: {
          type: "string",
          description: "知识库 ID",
        },
        note_ids: {
          type: "array",
          items: { type: "string" },
          description: "笔记 ID 列表（字符串格式，最多 20 个）",
        },
        directory_id: {
          type: "string",
          description: "目标目录 ID；不传则加入知识库根目录",
        },
      },
      required: ["topic_id", "note_ids"],
    },
  },
  {
    name: "list_topic_directories",
    description: "分页浏览知识库文件夹和当前目录资源，默认每页 20 条。找到目标即可停止；需继续时使用 pagination.next_page，保持知识库、目录和 page_size 不变。",
    inputSchema: { type: "object" as const, properties: {
      topic_id: { type: "string", description: "知识库 ID" },
      directory_id: { type: "string", description: "目录 ID；不传表示根目录" },
      page: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "页码，默认 1" },
      page_size: { type: "integer", minimum: 1, maximum: 100, description: "目录和资源合计每页条数，默认 20" },
    }, required: ["topic_id"] },
  },
  {
    name: "create_topic_directory",
    description: "在知识库中创建文件夹。",
    inputSchema: { type: "object" as const, properties: {
      topic_id: { type: "string", description: "知识库 ID" }, name: { type: "string", description: "文件夹名称" },
      parent_id: { type: "string", description: "父目录 ID；不传表示根目录" },
    }, required: ["topic_id", "name"] },
  },
  {
    name: "update_topic_directory",
    description: "重命名或移动知识库文件夹。未提供的字段保持不变。",
    inputSchema: { type: "object" as const, properties: {
      topic_id: { type: "string" }, directory_id: { type: "string" }, name: { type: "string" }, parent_id: { type: "string" },
    }, required: ["topic_id", "directory_id"] },
  },
  {
    name: "delete_topic_directory",
    description: "删除空的知识库文件夹。属于破坏性操作，调用前必须取得用户确认。",
    inputSchema: { type: "object" as const, properties: {
      topic_id: { type: "string" }, directory_id: { type: "string" },
    }, required: ["topic_id", "directory_id"] },
  },
  {
    name: "remove_note_from_topic",
    description: "将笔记从知识库中移除。",
    inputSchema: {
      type: "object" as const,
      properties: {
        topic_id: {
          type: "string",
          description: "知识库 ID",
        },
        note_ids: {
          type: "array",
          items: { type: "string" },
          description: "笔记 ID 列表（字符串格式）",
        },
      },
      required: ["topic_id", "note_ids"],
    },
  },

  {
    name: "get_note_marks",
    description: "读取笔记标记（包含文字标记、照片等），与 Timeline 独立，不用时间线替代标记。",
    inputSchema: { type: "object", properties: { note_id: { type: "string" } }, required: ["note_id"] },
  },
  {
    name: "list_sprouts",
    description: "按月份读取当前用户发芽报告；发芽不是标记数据。",
    inputSchema: { type: "object", properties: { month: { type: "string", description: "YYYY-MM" }, since_id: { type: "string", description: "上一页返回的游标，原样传递" }, limit: {type: "integer", minimum: 1, maximum: 20} }, required: ["month"] },
  },
  {
    name: "get_sprout",
    description: "读取已授权用户发芽报告原文，id 来自 list_sprouts。",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "get_knowledge_file_capabilities",
    description: "上传前查询当前配置允许的文件扩展名、MIME、大小、页数和独立日限额；不缓存为固定格式列表。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_knowledge_file_upload_operation",
    description: "仅查询原知识库文件上传凭据操作。"+recoveryDescription,
    inputSchema:{type:'object',properties:{operation_id:operationIDSchema},required:['operation_id']},
  },
  {
    name: "get_upload_operation",
    description: "仅查询原图片上传凭据操作。"+recoveryDescription,
    inputSchema:{type:'object',properties:{operation_id:operationIDSchema},required:['operation_id']},
  },
  {
    name: "get_knowledge_file_upload_token",
    description: recoveryDescription+"获取一次 OSS 文件上传临时凭据。通过本地 getnote upload --token-file <file> --max-size-bytes <能力上限> 直接 PUT 到 OSS，无需再次 CLI 登录。凭据通过受控文件或 stdin 传入，不写命令参数或聊天；不要把文件字节传给云 MCP。",
    inputSchema: { type: "object", properties: { mime_type: { type: "string", description: "能力接口返回的扩展名，如 HTML" },operation_id:operationIDSchema }, required: ["mime_type"] },
  },
  {
    name: "upload_knowledge_file",
    description: recoveryDescription+"OSS 直传成功后将原文件加入知识库，只接收元数据，不接收本地路径或 base64。返回处理中的资源不等于入库成功；用 list_topic_directories 按页查找同一 ID，直到 SUCCESS 或 FAIL。",
    inputSchema: { type: "object", additionalProperties: false, properties: { topic_id: { type: "string" }, directory_id: { type: "string" }, file_name: { type: "string" }, file_type: { type: "string" }, md5: { type: "string" }, url: { type: "string" } }, required: ["topic_id", "directory_id", "file_name", "file_type", "md5", "url"] },
  },
  // ── Image ──
  {
    name: "get_upload_config",
    description:
      "获取图片上传配置，包括支持的文件类型、大小限制等。上传图片前先调用此接口了解约束。",
    inputSchema: {
      type: "object" as const,
      properties: {},
      required: [],
    },
  },
  {
    name: "get_upload_token",
    description:
      recoveryDescription+"获取 OSS 图片上传凭证。返回 accessid/host/policy/signature 等字段，用于 multipart/form-data POST 上传图片到阿里云 OSS。上传成功后获取 image_id，再用 save_note 创建图片笔记。⚠️ mime_type 必须与实际文件格式一致，否则 OSS 签名失败。",
    inputSchema: {
      type: "object" as const,
      properties: {
        operation_id:operationIDSchema,
        mime_type: {
          type: "string",
          enum: ["jpg", "png", "gif", "webp", "jpeg"],
          description: "图片类型：jpg | png | gif | webp，默认 png",
        },
        count: {
          type: "number",
          description: "需要的 token 数量，默认 1，最大 9（批量上传时使用）",
          default: 1,
        },
      },
      required: [],
    },
  },
  {
    name: "upload_image",
    description:
      recoveryDescription+"上传图片到 OSS。返回 image_url（用于创建图片笔记的 image_urls 参数）。",
    inputSchema: {
      type: "object" as const,
      properties: {
        operation_id:operationIDSchema,
        image_path: {
          type: "string",
          description:
            "本地图片文件路径。出于安全考虑仅接受相对路径：不允许绝对路径（以 / 或 \\ 开头）、不允许包含 \"..\" 的路径段、不允许 null byte。默认限制在当前工作目录内；若设置了环境变量 GETNOTE_MCP_ALLOWED_ROOT，则限制在指定目录内。符号链接解析后也不得离开该目录。",
        },
        image_base64: {
          type: "string",
          description: "图片的 Base64 编码数据（与 image_path 二选一）",
        },
        mime_type: {
          type: "string",
          description: "图片类型（如 png、jpg、jpeg），默认 png",
          default: "png",
        },
      },
      required: [],
    },
  },

  // ── Knowledge / Bloggers ──
  {
    name: "list_topic_bloggers",
    description:
      "获取知识库订阅的博主列表。需要 topic.blogger.read scope。",
    inputSchema: {
      type: "object" as const,
      properties: {
        topic_id: {
          type: "string",
          description: "知识库 ID（来自 list_topics 的 topic_id 字段）",
        },
        page: {
          type: "number",
          description: "页码，从 1 开始，默认 1",
        },
      },
      required: ["topic_id"],
    },
  },
  {
    name: "follow_topic_blogger",
    description: "把抖音博主订阅到指定知识库，后续可读取该博主内容。",
    inputSchema: { type: "object" as const, properties: {
      topic_id: { type: "string", description: "知识库 ID" }, link: { type: "string", description: "抖音博主主页或分享链接" },
      platform: { type: "string", enum: ["douyin"], default: "douyin" },
    }, required: ["topic_id", "link"] },
  },
  {
    name: "list_topic_blogger_contents",
    description:
      "获取知识库中某个博主发布的内容列表（摘要，不含原文）。需要 topic.blogger.read scope。",
    inputSchema: {
      type: "object" as const,
      properties: {
        topic_id: {
          type: "string",
          description: "知识库 ID（来自 list_topics 的 topic_id 字段）",
        },
        follow_id: {
          type: ["string", "number"],
          description: "博主订阅 ID（优先使用 list_topic_bloggers 返回的 follow_id_str；兼容安全整数 follow_id）",
        },
        page: {
          type: "number",
          description: "页码，从 1 开始，默认 1",
        },
      },
      required: ["topic_id", "follow_id"],
    },
  },
  {
    name: "get_blogger_content_detail",
    description:
      "获取博主内容详情，包含完整原文（post_media_text）。需要 topic.blogger.read scope。",
    inputSchema: {
      type: "object" as const,
      properties: {
        topic_id: {
          type: "string",
          description: "知识库 ID（来自 list_topics 的 topic_id 字段）",
        },
        post_id: {
          type: "string",
          description: "内容 ID（来自 list_topic_blogger_contents 的 post_id_alias 字段）",
        },
      },
      required: ["topic_id", "post_id"],
    },
  },

  // ── Knowledge / Lives ──
  {
    name: "list_topic_lives",
    description:
      "获取知识库中已完成且 AI 已处理的直播列表。需要 topic.live.read scope。",
    inputSchema: {
      type: "object" as const,
      properties: {
        topic_id: {
          type: "string",
          description: "知识库 ID（来自 list_topics 的 topic_id 字段）",
        },
        page: {
          type: "number",
          description: "页码，从 1 开始，默认 1",
        },
      },
      required: ["topic_id"],
    },
  },
  {
    name: "get_live_detail",
    description:
      "获取直播详情，包含 AI 摘要（post_summary）和完整原文转写（post_media_text）。需要 topic.live.read scope。",
    inputSchema: {
      type: "object" as const,
      properties: {
        topic_id: {
          type: "string",
          description: "知识库 ID（来自 list_topics 的 topic_id 字段）",
        },
        live_id: {
          type: ["string", "number"],
          description: "直播 ID（来自 list_topic_lives 的 live_id，优先按字符串原样传入）",
        },
      },
      required: ["topic_id", "live_id"],
    },
  },

  {
    name: "follow_topic_live",
    description:
      "订阅一个得到 App 直播到知识库。直播结束后经 AI 处理即可通过 list_topic_lives 查看。目前仅支持得到 App 直播链接。需要 topic.live.write scope。",
    inputSchema: {
      type: "object" as const,
      properties: {
        topic_id: {
          type: "string",
          description: "知识库 ID",
        },
        link: {
          type: "string",
          description: "得到 App 直播链接（目前仅支持得到）",
        },
      },
      required: ["topic_id", "link"],
    },
  },

  // ── Note / Sharing ──
  {
    name: "share_note",
    description:
      "生成笔记的公开分享链接。幂等接口，多次调用返回同一个 share_url。需要 note.sharing.write scope。",
    inputSchema: {
      type: "object" as const,
      properties: {
        note_id: {
          type: "string",
          description: "笔记 ID（字符串格式）",
        },
        share_exclude_audio: {
          type: "boolean",
          description: "是否排除音频内容，默认 false",
        },
      },
      required: ["note_id"],
    },
  },

  // ── Knowledge / Subscribe ──
  {
    name: "list_subscribe_topics",
    description:
      "获取当前用户真实订阅的他人知识库，不含自己创建的库。默认DEFAULT；书籍显式BOOKSPACE，保留query/author/book_id及分页。自有书库无匹配时可补查这里；仍无匹配且用户未限定只查订阅库时，按list_notes的个人引用来源路线核对候选，保留已知平台/时间，不能把空库当没有笔记。返回topics[]、has_more、total。",
    inputSchema: {
      type: "object" as const,
      properties: {
        ...knowledgeLookupProperties,
        page: {
          type: "number",
          description: "页码，从 1 开始，默认 1",
        },
        scope: {
          type: "string",
          enum: ["DEFAULT", "CUSTOMER", "BOOKSPACE", "TEAMSPACE"],
          description: "知识库类型，默认 DEFAULT",
          default: "DEFAULT",
        },
      },
      required: [],
    },
  },

  // ── Quota ──
  {
    name: "get_quota",
    description:
      "查询当前 API Key 的调用配额，包括 read/write/write_note 三类的日/月剩余次数。",
    inputSchema: {
      type: "object" as const,
      properties: {},
      required: [],
    },
  },

  // ── Recall / Search ──
  {
    name: "recall",
    description:
      "全局语义搜索：在所有笔记中进行语义召回。适用场景：「搜一下」「找找我哪些笔记提到了 XX」。返回结果按相关度从高到低排序。需要 note.recall.read scope。",
    inputSchema: {
      type: "object" as const,
      properties: {
        ...snippetProperties,
        query: {
          type: "string",
          description: "搜索关键词或语义描述（必填）",
        },
        top_k: {
          type: "number",
          description: "返回数量，默认 3，最大 10",
          default: 3,
        },
      },
      required: ["query"],
    },
  },
  {
    name: "recall_knowledge",
    description:
      "知识库语义搜索：在指定知识库范围内进行语义召回。适用场景：「在我的 XX 知识库搜一下 XX」。返回结果按相关度从高到低排序。需要 note.topic.recall.read scope。",
    inputSchema: {
      type: "object" as const,
      properties: {
        ...snippetProperties,
        topic_id: {
          type: "string",
          description: "知识库 ID（来自 list_topics 的 topic_id 字段）（必填）",
        },
        query: {
          type: "string",
          description: "搜索关键词或语义描述（必填）",
        },
        top_k: {
          type: "number",
          description: "返回数量，默认 3，最大 10",
          default: 3,
        },
      },
      required: ["topic_id", "query"],
    },
  },
];

// ─── Tool Handlers ───────────────────────────────────────────────────────────

type ToolInput = Record<string, unknown>;

// Derived readers rebuild their output; keep the status only when the server sent it.
function generation(note: { generation_status?: unknown }): { generation_status?: string } {
  return typeof note.generation_status === "string" ? { generation_status: note.generation_status } : {};
}

async function handleTool(
  name: string,
  input: ToolInput,
  client: GetNoteClient
): Promise<unknown> {
  switch (name) {
    case "list_reference_resources":return client.listReferenceResources(input as Parameters<GetNoteClient["listReferenceResources"]>[0]);
    case "get_notes":return client.getNotes(input as Parameters<GetNoteClient["getNotes"]>[0]);
    // ── Notes ──
    case "generate_user_profile": {
      noUserArgs.parse(input);
      return client.generateUserProfile();
    }
    case "get_user_profile": {noUserArgs.parse(input);return client.getUserProfile();}
    case "get_memory_assets": {noUserArgs.parse(input);return client.getMemoryAssets();}
    case "append_note": return client.appendNote(input);
    case "list_note_tags": return client.listNoteTags(input);
    case "list_notes": {
      const cursor = (input.cursor as string | undefined);
      return client.listNotes({ ...input, cursor: cursor === "0" ? undefined : cursor });
    }
    case "get_note_outline": return client.getNoteOutline(outlineInput.parse(input).id);
    case "read_note_section": return client.readNoteSection(sectionInput.parse(input));
    case "get_note": {
      return client.getNote(snowflakeID(input.id, "id"), input.image_quality as string | undefined, input.include as string | undefined);
    }
    case "get_note_original": {
      const result = await client.getNote(snowflakeID(input.id, "id"));
      const note = result.note;
      let original: string | undefined;
      let original_source: string;
      switch (note.note_type) {
        case "ref": original = note.ref_content; original_source = "ref_content"; break;
        case "plain_text": original = note.content; original_source = "content"; break;
        case "link": original = note.web_page?.content; original_source = "web_page.content"; break;
        case "audio":
        case "meeting":
        case "recorder_audio":
        case "recorder_flash_audio":
        case "class_audio":
        case "internal_record":
        case "local_audio": original = note.audio?.original; original_source = "audio.original"; break;
        default: throw new Error(`Unsupported note type for original content: ${note.note_type}`);
      }
      if (!original) throw new Error("Original content is not available for this note");
      return { id: note.id, note_type: note.note_type, title: note.title, ...generation(note), original, original_source };
    }
    case "get_note_transcript": {
      const result = await client.getNote(snowflakeID(input.id, "id"));
      const transcript = result.note.audio?.original;
      if (!transcript) throw new Error("Audio transcript is not available for this note");
      return { id: result.note.id, title: result.note.title, ...generation(result.note), transcript };
    }
    case "get_note_attachments": {
      const result = await client.getNote(snowflakeID(input.id, "id"), "original");
      return { id: result.note.id, title: result.note.title, ...generation(result.note), attachments: result.note.attachments || [] };
    }
    case "get_note_timeline": {
      const result = await client.getNote(snowflakeID(input.id, "id"));
      if (!result.note.timeline) throw new Error("Timeline is not available for this note");
      return { id: result.note.id, title: result.note.title, ...generation(result.note), timeline: result.note.timeline };
    }
    case "get_note_quick_note": {
      const result = await client.getNote(snowflakeID(input.id, "id"));
      if (!result.note.quick_note) throw new Error("Quick note is not available for this note");
      return { id: result.note.id, title: result.note.title, ...generation(result.note), quick_note: result.note.quick_note };
    }
    case "get_note_chapters": {
      const result = await client.getNote(snowflakeID(input.id, "id"));
      if (!result.note.chapter_timeline) throw new Error("Chapter timeline is not available for this note");
      return { id: result.note.id, title: result.note.title, ...generation(result.note), chapter_timeline: chapterEndTimes(result.note.chapter_timeline) };
    }
    case "get_note_todos": {
      const result = await client.getNote(snowflakeID(input.id, "id"));
      return {
        id: result.note.id,
        title: result.note.title,
        ...generation(result.note),
        meeting_todos: result.note.meeting_todos || { source: "summary_markdown_rules", items: [] },
      };
    }
    case "save_note": {
      const body: SaveNoteReq = {};
      if (input.title !== undefined) body.title = input.title as string;
      if (input.content !== undefined) body.content = input.content as string;
      if (input.note_type !== undefined)
        body.note_type = input.note_type as SaveNoteReq["note_type"];
      if (input.tags !== undefined) body.tags = input.tags as string[];
      if (input.parent_id !== undefined)
        body.parent_id = snowflakeID(input.parent_id, "parent_id");
      if (input.topic_id !== undefined) body.topic_id = input.topic_id as string;
      if (input.client_request_id !== undefined)
        body.client_request_id = input.client_request_id as string;
      if (input.link_url !== undefined) body.link_url = input.link_url as string;
      if (input.image_urls !== undefined)
        body.image_urls = input.image_urls as string[];
      return client.saveNote(body);
    }
    case "delete_note": {
      return client.deleteNote(snowflakeID(input.note_id, "note_id"));
    }
    case "update_note": {
      const body: { note_id: number | string; title?: string; content?: string; tags?: string[] } = {
        note_id: snowflakeID(input.note_id, "note_id"),
      };
      if (input.title !== undefined) body.title = input.title as string;
      if (input.content !== undefined) body.content = input.content as string;
      if (input.tags !== undefined) body.tags = input.tags as string[];
      return client.updateNote(body);
    }
    case "get_note_task_progress": {
      return client.getNoteTaskProgress(input.task_id as string);
    }

    // ── Tags ──
    case "add_note_tags": {
      return client.addNoteTags(
        snowflakeID(input.note_id, "note_id"),
        input.tags as string[]
      );
    }
    case "delete_note_tag": {
      return client.deleteNoteTag(
        snowflakeID(input.note_id, "note_id"),
        input.tag_id as string
      );
    }

    // ── Knowledge ──
    case "list_topics": {
      return client.listTopics({
        ...input,
        page: input.page as number | undefined,
        scope: input.scope as "DEFAULT" | "CUSTOMER" | "BOOKSPACE" | "TEAMSPACE" | undefined,
      });
    }
    case "create_topic": {
      return client.createTopic({
        name: input.name as string,
        description: input.description as string | undefined,
        cover: input.cover as string | undefined,
      });
    }
    case "list_topic_notes": {
      return client.listTopicNotes({
        ...input,
        topic_id: input.topic_id as string,
        page: input.page as number | undefined,
      });
    }
    case "batch_add_notes_to_topic": {
      return client.batchAddNotesToTopic({
        topic_id: input.topic_id as string,
        directory_id: input.directory_id as string | undefined,
        note_ids: (input.note_ids as unknown[]).map((id) => String(snowflakeID(id, "note_ids[]"))),
      });
    }
    case "list_topic_directories": {
      return client.listTopicDirectories({
        topic_id: input.topic_id as string,
        directory_id: input.directory_id as string | undefined,
        page: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional().parse(input.page),
        page_size: z.number().int().min(1).max(100).optional().parse(input.page_size),
      });
    }
    case "create_topic_directory": {
      return client.createTopicDirectory({ topic_id: input.topic_id as string, name: input.name as string, parent_id: input.parent_id as string | undefined });
    }
    case "update_topic_directory": {
      return client.updateTopicDirectory({ topic_id: input.topic_id as string, directory_id: input.directory_id as string, name: input.name as string | undefined, parent_id: input.parent_id as string | undefined });
    }
    case "delete_topic_directory": {
      return client.deleteTopicDirectory({ topic_id: input.topic_id as string, directory_id: input.directory_id as string });
    }
    case "remove_note_from_topic": {
      return client.removeNoteFromTopic({
        topic_id: input.topic_id as string,
        note_ids: (input.note_ids as unknown[]).map((id) => String(snowflakeID(id, "note_ids[]"))),
      });
    }

    // ── Image ──
    case "get_note_marks": return client.getNoteMarks(String(snowflakeID(input.note_id, "note_id")));
    case "list_sprouts": return client.listSprouts(z.string().regex(/^\d{4}-\d{2}$/).parse(input.month), z.string().optional().parse(input.since_id), z.number().int().min(1).max(20).optional().parse(input.limit));
    case "get_sprout": return client.getSprout(z.string().min(1).parse(input.id));
    case "get_knowledge_file_capabilities": return client.getKnowledgeFileCapabilities();
    case "get_upload_operation": return client.getUploadOperation(operationIDInput.parse(input.operation_id));
    case "get_knowledge_file_upload_operation": return client.getKnowledgeFileUploadOperation(operationIDInput.parse(input.operation_id));
    case "get_knowledge_file_upload_token": return client.getKnowledgeFileUploadToken(z.string().min(1).parse(input.mime_type),operationIDInput.optional().parse(input.operation_id));
    case "upload_knowledge_file": return client.uploadKnowledgeFile(z.object({ topic_id:z.string().min(1), directory_id:z.string().regex(/^\d+$/), file_name:z.string().min(1), file_type:z.string().min(1), md5:z.string().regex(/^[a-fA-F0-9]{32}$/), url:z.string().url() }).strict().parse(input));
    case "get_upload_config": {
      return client.getUploadConfig();
    }
    case "get_upload_token": {
      return client.getUploadToken({
        mime_type: input.mime_type as string | undefined,
        count: input.count as number | undefined,
        operation_id:operationIDInput.optional().parse(input.operation_id),
      });
    }
    case "upload_image": {
      const fs = await import("fs");
      let imageData: Buffer;

      if (input.image_path) {
        // 从文件路径读取 —— 先做路径安全校验，防止任意文件读取（漏洞 #10）
        const safePath = resolveSafeImagePath(input.image_path as string);
        imageData = fs.readFileSync(safePath);
      } else if (input.image_base64) {
        // 从 Base64 解码
        imageData = Buffer.from(input.image_base64 as string, "base64");
      } else {
        throw new Error("Either image_path or image_base64 is required");
      }

      // mime_type 传扩展名格式（如 png、jpg）
      const mimeType = (input.mime_type as string) || "png";
      const result = await client.uploadImage(imageData, mimeType,operationIDInput.optional().parse(input.operation_id));
      return { 
        success: true, 
        image_url: result.access_url,  // 用于创建图片笔记
        image_id: result.image_id,      // OSS 回调返回的 ID
        operation_id:result.operation_id,
        resume_until:result.resume_until
      };
    }

    // ── Knowledge / Bloggers ──
    case "list_topic_bloggers": {
      return client.listTopicBloggers({
        topic_id: input.topic_id as string,
        page: input.page as number | undefined,
      });
    }
    case "follow_topic_blogger": {
      return client.followTopicBlogger({ topic_id: input.topic_id as string, link: input.link as string, platform: input.platform as string | undefined });
    }
    case "list_topic_blogger_contents": {
      return client.listTopicBloggerContents({
        topic_id: input.topic_id as string,
        follow_id: snowflakeID(input.follow_id, "follow_id"),
        page: input.page as number | undefined,
      });
    }
    case "get_blogger_content_detail": {
      return client.getBloggerContentDetail({
        topic_id: input.topic_id as string,
        post_id: input.post_id as string,
      });
    }

    // ── Knowledge / Lives ──
    case "list_topic_lives": {
      return client.listTopicLives({
        topic_id: input.topic_id as string,
        page: input.page as number | undefined,
      });
    }
    case "get_live_detail": {
      return client.getLiveDetail({
        topic_id: input.topic_id as string,
        live_id: snowflakeID(input.live_id, "live_id"),
      });
    }

    case "follow_topic_live": {
      return client.followTopicLive({
        topic_id: input.topic_id as string,
        link: input.link as string,
      });
    }

    // ── Note / Sharing ──
    case "share_note": {
      return client.shareNote({
        note_id: input.note_id as string,
        share_exclude_audio: input.share_exclude_audio as boolean | undefined,
      });
    }

    // ── Knowledge / Subscribe ──
    case "list_subscribe_topics": {
      return client.listSubscribeTopics({
        ...input,
        page: input.page as number | undefined,
        scope: input.scope as "DEFAULT" | "CUSTOMER" | "BOOKSPACE" | "TEAMSPACE" | undefined,
      });
    }

    // ── Quota ──
    case "get_quota": {
      return client.getQuota();
    }

    // ── Recall / Search ──
    case "recall": {
      return client.recall({
        response_mode:input.response_mode as string|undefined,
        max_snippet_chars:input.max_snippet_chars as number|undefined,
        query: input.query as string,
        top_k: input.top_k as number | undefined,
      });
    }
    case "recall_knowledge": {
      return client.recallKnowledge({
        response_mode:input.response_mode as string|undefined,
        max_snippet_chars:input.max_snippet_chars as number|undefined,
        topic_id: input.topic_id as string,
        query: input.query as string,
        top_k: input.top_k as number | undefined,
      });
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const apiKey = getApiKey();
  const clientId = getClientId();
  const client = new GetNoteClient(apiKey, clientId);

  const server = new Server(
    {
      name: "getnote-mcp",
      title: "得到大脑",
      version: SERVER_VERSION,
    },
    {
      instructions: serverInstructions,
      capabilities: {
        tools: {},
      },
    }
  );

  // List tools
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map(tool => ({...tool,name:canonicalNames[tool.name]??tool.name,description:Object.entries(canonicalNames).reduce((text,[oldName,newName]) => text.replace(new RegExp("\\b"+oldName+"\\b","g"),newName),tool.description??"")})),
  }));

  // Call tool
  server.setRequestHandler(CallToolRequestSchema, async (request,extra) => {
    const { name, arguments: args } = request.params;
    const input = (args ?? {}) as ToolInput;

    try {
      const result = await handleTool(legacyToolName(name), input, client.withSignal(extra.signal));
      if(input.response_mode==="compact" && ["list_notes","get_notes","recall","recall_knowledge"].includes(legacyToolName(name))) return compactToolResult(result);
      const batch = result as { failed_note_ids?: unknown[] } | null;
      const rejected = (name === "batch_add_notes_to_topic" || name === "remove_note_from_topic")
        && Array.isArray(batch?.failed_note_ids) && batch.failed_note_ids.length > 0;
      return {
        ...(rejected ? { isError: true } : {}),
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(rejected ? { ...result as object, error: true, reason: "knowledge_notes_rejected", retryable: false, message: "Some notes were rejected; inspect failed_note_ids and the actual success count. Do not retry the entire batch." } : result, null, 2),
          },
        ],
      };
    } catch (err) {
      if (err instanceof GetNoteAPIError) {
        const errPayload: Record<string, unknown> = {
          error: true,
          code: err.code,
          reason: err.reason,
          message: err.message,
          request_id: err.requestId,
          retryable: err.retryable,
          field: err.field,
          constraint: err.constraint,
          expected_type: err.expectedType,
          supported_values: err.supportedValues,
          retry_after_seconds: err.retryAfterSeconds,
          rate_limit_detail: err.rateLimitDetail,
          operation_id:err.operationId,
          upload_kind:err.uploadKind,
          recovery_advice:err.recoveryAdvice,
          query_tool:err.queryTool,
        };
        if (err.code === 10201) {
          errPayload.membership_url = OPENAPI_MEMBERSHIP_PURCHASE_URL;
        }
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(errPayload, null, 2),
            },
          ],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `Error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("getnote-mcp server started");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
