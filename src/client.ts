import {appendInput,tagsInput} from "./profile-input";
import {verifyCompact} from "./compact";
import {outlineInput,sectionInput,verifyPage,SectionInput,SectionResponse} from "./progressive";
import axios, { AxiosInstance, AxiosError } from "axios";
import { discoveryContract, verifyDiscovery, NoteDiscoveryOptions, LookupOptions, DiscoveryKind } from "./discovery";
import {BatchDetailOptions,SearchOptions,normalizeBatch,normalizeSearchOptions,verifyExperience} from "./experience";
import {readRetryDelay,waitForReadRetry,operationBucket} from "./read-retry";

import {authorizationIdentity,inAuthorizationQueue,learnPolicy,learnRate,learnCooldown,pace} from "./admission";

import {UploadKind,UploadRuntime,UploadOperation,uploadRoutes,validateOperationID,supportsRecovery,newOperationID} from "./upload-operation";

const DEFAULT_BASE_URL = "https://openapi.biji.com/open/api/v1";

function retryAfterSeconds(body: unknown, header: unknown): number | undefined {
  let wait = typeof body === "number" && Number.isSafeInteger(body) && body >= 0 ? body : undefined;
  if (typeof header !== "string" || !header.trim()) return wait;
  const value = header.trim();
  let seconds: number | undefined;
  if (/^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) seconds = parsed;
  } else if (/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) {
    const date = Date.parse(value);
    if (Number.isFinite(date)) seconds = Math.max(0, Math.ceil((date - Date.now()) / 1000));
  }
  if (seconds !== undefined) wait = Math.max(wait ?? 0, seconds);
  return wait;
}

function normalizeBaseURL(value?: string): string {
  const base = (value || DEFAULT_BASE_URL).replace(/\/+$/, "");
  if (base.endsWith("/open/api/v1")) return base;
  if (base.endsWith("/open")) return `${base}/api/v1`;
  return `${base}/open/api/v1`;
}

/**
 * Preserves long-integer ID fields as JSON strings before JSON.parse, so JS
 * doesn't silently round-trip them through `number` (which loses precision
 * beyond 2^53 ≈ 9e15). Get笔记 note IDs are snowflake-like (≈ 1.9e18) and
 * exceed this limit, so without this hook `note_id` / `next_cursor` come
 * back corrupted and cursor pagination silently loops on the same page.
 *
 * Matches only when the captured field value has 16+ digits, so short IDs
 * remain numbers.
 */
export function parseJsonPreservingLargeIntegerStrings(data: unknown) {
  if (typeof data !== "string" || data.trim() === "") return data;
  // Match complete JSON strings first so numeric text inside note bodies is
  // never rewritten. Consume full number tokens to preserve decimals/exponents.
  const safe = data.replace(
    /"(?:\\[\s\S]|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    token => /^-?\d{16,}$/.test(token) ? JSON.stringify(token) : token
  );
  return JSON.parse(safe);
}

export class GetNoteAPIError extends Error {
  httpStatus?:number;
  waitProvided=false;
  operationId?:string;
  uploadKind?:UploadKind;
  recoveryAdvice?:string;
  queryTool?:string;
  constructor(
    public readonly code: number,
    public readonly reason: string,
    message: string,
    public readonly requestId?: string,
    public readonly retryable: boolean = false,
    public readonly field?: string,
    public readonly constraint?: string,
    public readonly expectedType?: string,
    public readonly supportedValues?: string[],
    public readonly retryAfterSeconds?: number,
    public readonly rateLimitDetail?: unknown
  ) {
    super(message);
    this.name = "GetNoteAPIError";
  }
}

function apiFailure(err:APIErrorBody|undefined,requestID:string|undefined,status:number,header:unknown):GetNoteAPIError {
  return Object.assign(new GetNoteAPIError(err?.code??-1,err?.reason??"unknown",err?.message??"API request failed",requestID,err?.retryable??false,err?.field,err?.constraint,err?.expected_type,err?.supported_values,retryAfterSeconds(err?.retry_after_seconds,header),err?.rate_limit_detail),{httpStatus:status,waitProvided:err?.retry_after_seconds!==undefined||header!==undefined});
}

export class GetNoteClient {
  async getNoteMarks(note_id: string) {
    return this.request<unknown>("GET", "/resource/note/marks", { note_id });
  }
  async listSprouts(month: string, since_id?: string, limit?: number) {
    return this.request<unknown>("GET", "/resource/note/sprouts", { month, since_id, limit });
  }
  async getSprout(id: string) {
    return this.request<unknown>("GET", "/resource/note/sprout", { id });
  }
  async getKnowledgeFileCapabilities() {
    return this.uploadConfiguration('file');
  }
  async getKnowledgeFileUploadToken(mime_type: string,operation_id?:string) {
    return this.uploadCredential('file',{mime_type},operation_id);
  }
  async getKnowledgeFileUploadOperation(operation_id:string){return this.getOperation('file',operation_id)}
  async getUploadOperation(operation_id:string){return this.getOperation('image',operation_id)}
  async uploadKnowledgeFile(data: { topic_id: string; directory_id: string; file_name: string; file_type: string; md5: string; url: string }) {
    return this.request<unknown>("POST", "/resource/knowledge/file/upload", undefined, data);
  }
  private http: AxiosInstance;
  private requestSignal?:AbortSignal;
  private identity:string;
  private uploadRuntimeCache:Partial<Record<UploadKind,{runtime?:UploadRuntime;at:number}>>={};

  private async uploadConfiguration(kind:UploadKind,allowRetry=true){
    const path=uploadRoutes[kind]+(kind==='image'?'/config':'/capabilities');
    const config=await this.request<Record<string,unknown>>('GET',path,undefined,undefined,undefined,allowRetry);
    this.uploadRuntimeCache[kind]={runtime:config?.runtime as UploadRuntime|undefined,at:Date.now()};
    return config;
  }
  private async recoveryRuntime(kind:UploadKind):Promise<UploadRuntime|undefined>{
    if(!this.uploadRuntimeCache[kind]||Date.now()-this.uploadRuntimeCache[kind]!.at>5*60*1000){
      try {await this.uploadConfiguration(kind,false)}catch(error){
        // Old servers may omit config. File capabilities additionally require
        // topic.read, while a topic.write-only grant may still issue once without
        // claiming replay support. Explicit operation IDs still fail unsupported.
        if(error instanceof GetNoteAPIError&&(error.httpStatus===404||kind==='file'&&error.httpStatus===403))this.uploadRuntimeCache[kind]={at:Date.now()};
        else throw error;
      }
    }
    return this.uploadRuntimeCache[kind]?.runtime;
  }
  private operationAdvice(error:GetNoteAPIError,kind:UploadKind,id:string):GetNoteAPIError {
    error.operationId=id;error.uploadKind=kind;
    error.recoveryAdvice='Keep the original operation_id and query the original upload operation; do not mint a new key or upload again. Preserve uploaded objects and the same note client_request_id after save rate limits. Pending tasks are not complete.';
    error.queryTool=kind==='image'?'get_upload_operation':'get_knowledge_file_upload_operation';
    return error;
  }
  private operationFailure(kind:UploadKind,id:string,reason:string,original?:GetNoteAPIError):GetNoteAPIError {
    const error=new GetNoteAPIError(original?.code??-1,reason,'Original upload operation is not confirmed or no longer recoverable; query its original operation_id.',original?.requestId,false,original?.field,original?.constraint,original?.expectedType,original?.supportedValues,original?.retryAfterSeconds,original?.rateLimitDetail);
    error.httpStatus=original?.httpStatus;
    return this.operationAdvice(error,kind,id);
  }
  private usableCredential(kind:UploadKind,id:string,value:unknown,outerDeadline?:string,original?:GetNoteAPIError):Record<string,unknown> {
    if(!value||typeof value!=='object'||Array.isArray(value))throw this.operationFailure(kind,id,'credential_operation_unconfirmed',original);
    const credential=value as Record<string,unknown>;
    if(credential.operation_id!==undefined&&credential.operation_id!==id)throw this.operationFailure(kind,id,'credential_operation_conflict',original);
    let deadline=outerDeadline;
    if(credential.resume_until!==undefined){
      if(typeof credential.resume_until!=='string'||!Number.isFinite(Date.parse(credential.resume_until)))throw this.operationFailure(kind,id,'credential_operation_unconfirmed',original);
      if(deadline===undefined||Date.parse(credential.resume_until)<Date.parse(deadline))deadline=credential.resume_until;
    }
    if(deadline===undefined||!Number.isFinite(Date.parse(deadline)))throw this.operationFailure(kind,id,'credential_operation_unconfirmed',original);
    if(Date.parse(deadline)<=Date.now())throw this.operationFailure(kind,id,'credential_operation_expired',original);
    return {...credential,operation_id:id,resume_until:deadline};
  }
  private async lookupOperation(kind:UploadKind,id:string,original?:GetNoteAPIError):Promise<UploadOperation>{
    let view:UploadOperation;
    try {view=await this.request<UploadOperation>('GET',uploadRoutes[kind]+'/upload_operation',{operation_id:id})}
    catch(error){throw this.operationFailure(kind,id,error instanceof GetNoteAPIError?error.reason:'credential_operation_unconfirmed',original??(error instanceof GetNoteAPIError?error:undefined))}
    const deadline=Date.parse(view?.resume_until);
    if(view?.operation_id!==id||view.state!=='issued'||!Number.isFinite(deadline)||deadline<=Date.now()||!view.credential||typeof view.credential!=='object'||Array.isArray(view.credential)){
      throw this.operationFailure(kind,id,view?.state==='expired'||Number.isFinite(deadline)&&deadline<=Date.now()?'credential_operation_expired':'credential_operation_unconfirmed',original);
    }
    const credential=this.usableCredential(kind,id,view.credential,view.resume_until,original);
    return {...view,resume_until:credential.resume_until as string,credential};
  }
  private async getOperation(kind:UploadKind,operation_id:string){
    validateOperationID(operation_id);
    if(!supportsRecovery(await this.recoveryRuntime(kind),kind))throw this.operationFailure(kind,operation_id,'upload_operation_unsupported');
    return this.lookupOperation(kind,operation_id);
  }
  private async uploadCredential(kind:UploadKind,params:Record<string,unknown>,operation_id?:string):Promise<Record<string,unknown>>{
    if(operation_id!==undefined)validateOperationID(operation_id);
    const supported=supportsRecovery(await this.recoveryRuntime(kind),kind);
    if(!supported){
      if(operation_id!==undefined)throw this.operationFailure(kind,operation_id,'upload_operation_unsupported');
      return this.request('GET',uploadRoutes[kind]+'/upload_token',params);
    }
    const id=operation_id??newOperationID();
    try {
      const credential=await this.request<Record<string,unknown>>('GET',uploadRoutes[kind]+'/upload_token',params,undefined,{'Idempotency-Key':id});
      return this.usableCredential(kind,id,credential);
    }catch(error){
      if(error instanceof GetNoteAPIError){
        if(!['credential_operation_unconfirmed','credential_operation_unavailable','unexpected_http_response'].includes(error.reason))throw this.operationAdvice(error,kind,id);
      }else if(this.requestSignal?.aborted){throw this.operationFailure(kind,id,'credential_operation_unconfirmed')}
      const recovered=await this.lookupOperation(kind,id,error instanceof GetNoteAPIError?error:undefined);
      return {...recovered.credential,operation_id:id,resume_until:recovered.resume_until};
    }
  }

  withSignal(signal:AbortSignal):GetNoteClient {
    // Per-call view shares the HTTP transport, never another call's signal.
    return Object.assign(Object.create(Object.getPrototypeOf(this)),this,{requestSignal:signal});
  }

  constructor(apiKey: string, clientId: string, baseURL?: string) {
    const normalized=normalizeBaseURL(baseURL || process.env.GETNOTE_API_URL);
    this.identity=authorizationIdentity(normalized,`Bearer ${apiKey}`,clientId);
    this.http = axios.create({
      baseURL: normalized,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "X-Client-ID": clientId,
        "Content-Type": "application/json",
      },
      timeout: 30000,
      // Credential GETs issue side effects: redirects must not bypass the
      // negotiated operation or the single-issuance recovery path.
      maxRedirects: 0,
    });
    this.http.defaults.transformResponse = [(data, _headers, status) => {
      try { return parseJsonPreservingLargeIntegerStrings(data); }
      catch (error) {
        // A legacy missing route may return plain text or HTML. Preserve its
        // verified HTTP status instead of losing it to a JSON SyntaxError.
        if (status !== undefined && status >= 300) return data;
        throw error;
      }
    }];

    this.http.interceptors.response.use(
      (res) => res,
      (err: AxiosError) => {
        throw err;
      }
    );
  }

  private async request<T>(
    method:"GET"|"POST",path:string,params?:Record<string,unknown>,data?:unknown,headers?:Record<string,string>,allowRetry=true
  ):Promise<T>{
    // Snapshot caller-owned values once, before waiting or retrying.
    params=params===undefined?undefined:structuredClone(params);
    data=data===undefined?undefined:structuredClone(data);
    return inAuthorizationQueue(this.identity,this.requestSignal,async queue=>{
      let waited=0;let lastError:GetNoteAPIError|undefined;let pacingBudgetExceeded=false;
      for(let attempt=0;;attempt++){
        try {
          this.requestSignal?.throwIfAborted();
          const pacingStarted=performance.now();
          if(!await pace(queue,operationBucket(method,path),this.requestSignal,lastError?5000-waited:Infinity)){pacingBudgetExceeded=true;throw lastError;}
          if(lastError)waited+=performance.now()-pacingStarted;
          const result=await this.requestOnce<T>(method,path,params,data,headers);
          learnPolicy(queue,result);
          return result;
        }catch(err){
          if(this.requestSignal?.aborted&&lastError)throw Object.assign(lastError,{cause:this.requestSignal.reason});
          if(pacingBudgetExceeded||!(err instanceof GetNoteAPIError))throw err;
          const detail=err.rateLimitDetail as Record<string,unknown>|null;
          if(detail&&typeof detail==='object'&&detail.dimension==='qps')learnRate(queue,detail.bucket,detail.sustained_rate_per_second);
          const qps=detail?.dimension==='qps'||err.rateLimitDetail===undefined&&((err.code===10202&&['qps_exceeded','qps_global_exceeded','qps_bucket_exceeded'].includes(err.reason))||(err.code===10005&&err.reason==='rate_limited'));
          if(qps){
            const bucket=typeof detail?.bucket==='string'&&['global','read','write','write_note','upload_credential'].includes(detail.bucket)?detail.bucket:err.reason==='qps_global_exceeded'?'global':operationBucket(method,path);
            const waits=[0];
            if(err.retryAfterSeconds!==undefined)waits.push(err.retryAfterSeconds*1000);
            for(const [key,scale]of [['retry_after_ms',1],['retry_after_seconds',1000]] as const){const value=detail?.[key];if(typeof value==='number'&&Number.isSafeInteger(value)&&value>=0)waits.push(value*scale)}
            learnCooldown(queue,bucket,Math.max(...waits));
          }
          const delay=allowRetry?readRetryDelay(method,path,err,attempt,waited,headers?.['Idempotency-Key']):undefined;
          if(delay===undefined)throw err;
          lastError=err;const start=performance.now();
          try {await waitForReadRetry(delay,this.requestSignal)}catch(cause){throw Object.assign(err,{cause})}
          waited+=performance.now()-start;
        }
      }
    });
  }

  private async requestOnce<T>(
    method: "GET" | "POST",
    path: string,
    params?: Record<string, unknown>,
    data?: unknown,
    headers?:Record<string,string>
  ): Promise<T> {
    const kinds: Record<string, DiscoveryKind> = { "/resource/note/list": "notes", "/resource/note/detail": "detail", "/resource/knowledge/notes": "topicNotes", "/resource/knowledge/list": "topics", "/resource/knowledge/subscribe/list": "topics", "/resource/reference/list":"references" };
    const contract = method === "GET" && kinds[path] ? discoveryContract(kinds[path], params || {}) : undefined;
    if (contract) params = contract.params;
    try {
      const res = await this.http.request<{
        success: boolean;
        data: T;
        meta?: { capabilities?: string[]; [key: string]: unknown };
        error?: APIErrorBody;
        request_id?: string;
      }>({
        method,
        url: path,
        params,
        data,
        signal:this.requestSignal,
        headers,
      });

      const body = res.data;
      if (!body.success) {
        const err = body.error;
        throw apiFailure(err,body.request_id,res.status,res.headers["retry-after"]);
      }

      if (contract) verifyDiscovery(body, contract);
      verifyExperience(body,path,data);
      verifyCompact(body, method==="GET"?params?.response_mode:(data as {response_mode?:string}|undefined)?.response_mode);
      // Keep the verified envelope capabilities visible to the Agent.
      if (body.meta?.capabilities && typeof body.data === "object" && body.data !== null && !Array.isArray(body.data)) {
        return { ...body.data, meta: body.meta };
      }
      return body.data;
    } catch (err) {
      if (err instanceof GetNoteAPIError) throw err;

      if (axios.isAxiosError(err) && err.response) {
        const body = err.response.data as {
          success?: boolean;
          error?: APIErrorBody;
          request_id?: string;
        };
        if (body?.error) {
          throw apiFailure(body.error,body.request_id,err.response.status,err.response.headers["retry-after"]);
        }
        throw apiFailure(
          {code: -1, reason: 'unexpected_http_response', message: `HTTP ${err.response.status}: API response unavailable`},
          undefined, err.response.status, err.response.headers["retry-after"]
        );
      }

      throw err;
    }
  }

  // ─── Notes ───────────────────────────────────────────────────────────────

  async getNoteOutline(id:string) {
    const input=outlineInput.parse({id});
    const result=await this.request<SectionResponse>('GET','/resource/note/outline',input);
    verifyPage(result,input);return result;
  }
  async readNoteSection(params:SectionInput) {
    const input=sectionInput.parse(params);
    const result=await this.request<SectionResponse>('GET','/resource/note/section',input);
    verifyPage(result,input);return result;
  }

  async generateUserProfile() {
    return this.request<Record<string, unknown>>("POST", "/resource/user/profile/generate", undefined, {}, undefined, false);
  }

  async getUserProfile() {return this.request<Record<string,unknown>>("GET","/resource/user/profile");}
  async getMemoryAssets() {return this.request<Record<string,unknown>>("GET","/resource/user/memory-assets");}
  async appendNote(body:unknown) {return this.request<Record<string,unknown>>("POST","/resource/note/append",undefined,appendInput.parse(body));}
  async listNoteTags(params:unknown) {const p=tagsInput.parse(params);return this.request<Record<string,unknown>>("GET","/resource/note/tags",{...p,page:p.page??1,page_size:p.page_size??50});}
  async listNotes(params: NoteDiscoveryOptions) {
    return this.request<ListNotesResp>("GET", "/resource/note/list", { ...params });
  }

  async listReferenceResources(params:{source:string;resource_type:string;query?:string;author?:string;match_mode?:string;page_size?:number;cursor?:string}){
    return this.request<ReferenceResourcesResp>("GET","/resource/reference/list",params);
  }

  async getNotes(body:BatchDetailOptions){
    return this.request<BatchDetailResp>("POST","/resource/note/batch-detail",undefined,normalizeBatch(body));
  }

  async getNote(id: string | number, image_quality?: string, include?: string) {
    return this.request<GetNoteResp>("GET", "/resource/note/detail", { id, image_quality, include });
  }

  async saveNote(body: SaveNoteReq) {
    return this.request<SaveNoteResp>("POST", "/resource/note/save", undefined, body);
  }

  async deleteNote(note_id: number | string) {
    return this.request<DeleteNoteResp>("POST", "/resource/note/delete", undefined, {
      note_id,
    });
  }

  async updateNote(body: UpdateNoteReq) {
    return this.request<UpdateNoteResp>("POST", "/resource/note/update", undefined, body);
  }

  async getNoteTaskProgress(task_id: string) {
    return this.request<NoteTaskProgress>(
      "POST",
      "/resource/note/task/progress",
      undefined,
      { task_id }
    );
  }

  // ─── Tags ────────────────────────────────────────────────────────────────

  async addNoteTags(note_id: number | string, tags: string[]) {
    return this.request<AddNoteTagsResp>(
      "POST",
      "/resource/note/tags/add",
      undefined,
      { note_id, tags }
    );
  }

  async deleteNoteTag(note_id: number | string, tag_id: string) {
    return this.request<DeleteNoteTagResp>(
      "POST",
      "/resource/note/tags/delete",
      undefined,
      { note_id, tag_id }
    );
  }

  // ─── Image ───────────────────────────────────────────────────────────────

  async getUploadConfig() {
    return this.uploadConfiguration('image') as unknown as Promise<GetUploadConfigResp>;
  }

  async getUploadToken(params: { count?: number; mime_type?: string;operation_id?:string }) {
    const credential=await this.uploadCredential('image',{count:params.count,mime_type:params.mime_type},params.operation_id);
    return credential as unknown as GetUploadTokenResp;
  }

  /**
   * 上传图片到 OSS（使用预签名 URL）
   * @param signUrl 预签名上传 URL（从 getUploadToken 获取的 sign_url）
   * @param token 上传凭证
   * @param imageData 图片数据（Buffer 或 Uint8Array）
   * @returns OSS 回调响应（包含 image_id）
   */
  async uploadImageToOSS(
    token: ImageUploadToken,
    imageData: Buffer | Uint8Array
  ): Promise<{ image_id: string }> {
    // 使用 FormData 构建 multipart 请求
    const FormData = (await import("form-data")).default;
    const form = new FormData();
    
    form.append("key", token.object_key);
    form.append("OSSAccessKeyId", token.accessid);
    form.append("policy", token.policy);
    form.append("signature", token.signature);
    form.append("callback", token.callback);
    form.append("Content-Type", token.oss_content_type);
    form.append("file", imageData, {
      filename: "image",
      contentType: token.oss_content_type,
    });

    const response = await axios.post(token.host, form, {
      headers: form.getHeaders(),
      signal: this.requestSignal,
      timeout: 30000,
      maxRedirects: 0,
      maxBodyLength: Infinity,
      validateStatus: () => true,
    });

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`OSS upload failed: ${response.status}`);
    }

    // 解析回调响应: {"h":{"c":0},"c":{"image":{"id":"xxx"}}}
    const result = response.data as { h: { c: number }; c: { image: { id: string } } };
    if (result.h?.c !== 0) {
      throw new Error("OSS callback failed");
    }
    return { image_id: result.c.image.id };
  }

  /**
   * 完整的图片上传流程：获取 token + 上传到 OSS
   * @param imageData 图片数据
   * @param mimeType MIME 类型（如 png, jpg）
   * @returns 上传结果（包含 image_id 和 access_url）
   */
  async uploadImage(
    imageData: Buffer | Uint8Array,
    mimeType: string = "png",
    operation_id?:string
  ): Promise<{ image_id: string; access_url: string;operation_id?:string;resume_until?:string }> {
    // 1. 获取上传凭证（现在直接返回单个对象）
    const token = await this.getUploadToken({ mime_type: mimeType,operation_id });

    // 2. 上传到 OSS
    let image_id:string;
    try {({image_id}=await this.uploadImageToOSS(token,imageData))}
    catch(error){
      if(token.operation_id)throw this.operationFailure('image',token.operation_id,'upload_result_unconfirmed');
      throw error;
    }

    // 3. Preserve the original operation, never print the credential itself.
    return { image_id, access_url: token.access_url,operation_id:token.operation_id,resume_until:token.resume_until };
  }

  // ─── Knowledge / Topics ─────────────────────────────────────────────────

  async listTopics(params?: LookupOptions) {
    return this.request<ListTopicsResp>("GET", "/resource/knowledge/list", {
      ...params,
      scope: params?.scope ?? "DEFAULT",
    });
  }

  async createTopic(body: { name: string; description?: string; cover?: string }) {
    return this.request<CreateTopicResp>(
      "POST",
      "/resource/knowledge/create",
      undefined,
      body
    );
  }

  async listTopicNotes(params: NoteDiscoveryOptions & { topic_id: string }) {
    return this.request<ListTopicNotesResp>(
      "GET",
      "/resource/knowledge/notes",
      { ...params }
    );
  }

  async batchAddNotesToTopic(body: { topic_id: string; note_ids: string[]; directory_id?: string }) {
    return this.request<BatchAddNotesResp>(
      "POST",
      "/resource/knowledge/note/batch-add",
      undefined,
      body
    );
  }

  async listTopicDirectories(params: { topic_id: string; directory_id?: string; page?: number; page_size?: number }) {
    return this.request<KnowledgeDirectoryListResp>(
      "GET", "/resource/knowledge/directories", params
    );
  }

  async createTopicDirectory(body: { topic_id: string; name: string; parent_id?: string }) {
    return this.request<KnowledgeDirectory>("POST", "/resource/knowledge/directory/create", undefined, body);
  }

  async updateTopicDirectory(body: { topic_id: string; directory_id: string; name?: string; parent_id?: string }) {
    return this.request<Record<string, unknown>>("POST", "/resource/knowledge/directory/update", undefined, body);
  }

  async deleteTopicDirectory(body: { topic_id: string; directory_id: string }) {
    return this.request<Record<string, unknown>>("POST", "/resource/knowledge/directory/delete", undefined, body);
  }

  async removeNoteFromTopic(body: { topic_id: string; note_ids: string[] }) {
    return this.request<RemoveNoteResp>(
      "POST",
      "/resource/knowledge/note/remove",
      undefined,
      body
    );
  }

  // ─── Knowledge / Bloggers ────────────────────────────────────────────────

  async listTopicBloggers(params: { topic_id: string; page?: number }) {
    return this.request<ListTopicBloggersResp>(
      "GET",
      "/resource/knowledge/bloggers",
      { topic_id: params.topic_id, page: params.page }
    );
  }

  async followTopicBlogger(params: { topic_id: string; link: string; platform?: string }) {
    return this.request<Record<string, unknown>>(
      "POST", "/resource/knowledge/blogger/follow", undefined,
      { topic_id: params.topic_id, link: params.link, platform: params.platform ?? "douyin" }
    );
  }

  async listTopicBloggerContents(params: {
    topic_id: string;
    follow_id: number | string;
    page?: number;
  }) {
    return this.request<ListTopicBloggerContentsResp>(
      "GET",
      "/resource/knowledge/blogger/contents",
      { topic_id: params.topic_id, follow_id: params.follow_id, page: params.page }
    );
  }

  async getBloggerContentDetail(params: { topic_id: string; post_id: string }) {
    return this.request<BloggerContentDetail>(
      "GET",
      "/resource/knowledge/blogger/content/detail",
      { topic_id: params.topic_id, post_id: params.post_id }
    );
  }

  // ─── Knowledge / Lives ───────────────────────────────────────────────────

  async listTopicLives(params: { topic_id: string; page?: number }) {
    return this.request<ListTopicLivesResp>(
      "GET",
      "/resource/knowledge/lives",
      { topic_id: params.topic_id, page: params.page }
    );
  }

  async getLiveDetail(params: { topic_id: string; live_id: number | string }) {
    return this.request<LiveDetail>(
      "GET",
      "/resource/knowledge/live/detail",
      { topic_id: params.topic_id, live_id: params.live_id }
    );
  }

  async followTopicLive(params: { topic_id: string; link: string }) {
    return this.request<FollowTopicLiveResp>(
      "POST",
      "/resource/knowledge/live/follow",
      undefined,
      { topic_id: params.topic_id, link: params.link }
    );
  }

  async shareNote(params: { note_id: string; share_exclude_audio?: boolean }) {
    return this.request<ShareNoteResp>(
      "POST",
      "/resource/note/sharing",
      undefined,
      { note_id: params.note_id, share_exclude_audio: params.share_exclude_audio }
    );
  }

  async listSubscribeTopics(params: LookupOptions) {
    return this.request<ListSubscribeTopicsResp>(
      "GET",
      "/resource/knowledge/subscribe/list",
      { ...params, scope: params.scope ?? "DEFAULT" }
    );
  }

  // ─── Rate Limit / Quota ──────────────────────────────────────────────────

  async getQuota() {
    return this.request<GetQuotaResp>("GET", "/resource/rate-limit/quota");
  }

  // ─── Recall / Search ─────────────────────────────────────────────────────

  async recall(body: { query: string; top_k?: number }&SearchOptions) {
    const normalized = normalizeSearchOptions(body);
    return this.request<RecallResp>("POST", "/resource/recall", undefined, normalized);
  }

  async recallKnowledge(body: { topic_id: string; query: string; top_k?: number }&SearchOptions) {
    const normalized = normalizeSearchOptions(body);
    return this.request<RecallResp>("POST", "/resource/recall/knowledge", undefined, normalized);
  }
}

// ─── Response Types ──────────────────────────────────────────────────────────

export interface TagInfo {
  id: string;
  name: string;
  type: "ai" | "manual" | "system";
}

export interface NoteReference {
  course?:{type:string;id:string;title?:string;author?:string;[key:string]:unknown};
  source: string; resource_type: string; ptype: number; resource_id?: string;
  title?: string; author?: string; url?: string; original_note_id?: string;
  is_source_private: boolean; book_id?: string;
  article?: { title?: string; url?: string };
  location?: { chapter_id?: string; chapter_name?: string; page?: number; start_offset?: number; end_offset?: number };
}
export interface BookInfo { book_id: string; title: string; author: string; platform?: string; source?: string; isbn?: string }
/** Only `completed` content is final; older servers omit the field. */
export type GenerationStatus = "completed" | "generating" | "attachment_processing" | "initializing" | "failed" | "unknown" | (string & {});
export interface DiscoveryMetadata {
  display_title?: string;
  generation_status?: GenerationStatus;
  reference?: NoteReference;
  timestamps?: { created_at?: string; edited_at?: string; record_updated_at?: string };
  preview?: { text: string; source: string; truncated: boolean };
  content_state?: { content: string; ref_content: string };
  metadata_state?: { reference: string; topics: string };
}
export interface DiscoveryResponse {
  partial?: boolean;
  total_scope?:string;
  meta?: { capabilities: string[]; timestamp?: number };
  pagination?: { mode: "page" | "cursor"; page: number | null; page_size: number; returned_count: number; total_count: number | null; has_more: boolean; next_page: number | null; next_cursor: string | null };
  applied_filters?: Record<string, unknown>;
  warnings?: unknown[];
}

export interface NoteItem extends DiscoveryMetadata {
  classification?: { source?: string; source_name?: string; note_type?: string; note_type_name?: string };
  /**
   * Note ID. Returned as string because the actual values exceed
   * Number.MAX_SAFE_INTEGER. See parseJsonPreservingLargeIntegerStrings.
   */
  id: string;
  title: string;
  content?: string;
  ref_content?: string;
  note_type: string;
  source: string;
  tags: TagInfo[];
  parent_id?: string;
  children_count?: number;
  topics?: { id: string; name: string; scope?: string; book_info?: BookInfo }[];
  is_child_note?: boolean;
  created_at: string;
  updated_at: string;
}

export interface NoteDetail extends NoteItem {
  entry_type?: string;
  attachments?: {
    type: string;
    url: string;
    title?: string;
    size?: number;
    duration?: number;
  }[];
  audio?: {
    play_url?: string;
    duration?: number;
    /** 录音转写原文（未经 AI 润色的原始转写文本） */
    original?: string;
  };
  web_page?: {
    url: string;
    domain?: string;
    excerpt?: string;
    /** 链接原文（网页正文内容） */
    content?: string;
  };
  quick_note?: string;
  chapter_timeline?: {
    source: string;
    items: { start_ms: number; end_ms?: number | null; end_source?: string; title: string }[];
  };
  timeline?: {
    version: number;
    schema_version?: number;
    moments: { id?: string; type?: string; action_time?: number; content?: string; summary?: string; files?: { id: string; ext: string; name: string; url: string; size: number }[]; start_ms: number; end_ms: number; text: string }[];
    resources: { type: string; url: string; action_time: number }[];
  };
  meeting_todos?: {
    source: "summary_markdown_rules";
    items: { text: string; completed: boolean }[];
  };
  share_id?: string;
  version?: number;
}

export interface ListNotesResp extends DiscoveryResponse {
  notes: NoteItem[];
  has_more: boolean;
  /**
   * Cursor for the next page. Pass it back as `cursor` on the next call.
   * Returned as string because IDs exceed Number.MAX_SAFE_INTEGER.
   */
  cursor?: string;
  /** @deprecated use `cursor` instead */
  next_cursor?: string;
  total: number;
}

export interface GetNoteResp extends DiscoveryResponse {
  note: NoteDetail;
}

export interface SaveNoteReq {
  title?: string;
  content?: string;
  note_type?: "plain_text" | "link" | "img_text";
  tags?: string[];
  topic_id?: string;
  parent_id?: string | number;
  client_request_id?: string;
  link_url?: string;
  image_urls?: string[];
}

export interface NoteTaskItem {
  /** 任务 ID */
  task_id: string;
  /** 链接 URL */
  url: string;
}

export interface SaveNoteResp {
  /** Legacy numeric field; transformed to a string when it exceeds JS safe range. */
  id?: string | number;
  /** Canonical lossless note ID. */
  note_id?: string;
  title?: string;
  created_at?: string;
  updated_at?: string;
  message?: string;
  result?: "created" | "accepted";
  /** 链接笔记创建时返回的任务列表 */
  tasks?: NoteTaskItem[];
  /** 成功创建的笔记数量 */
  created_count?: number;
  /** 重复的链接数量（已存在） */
  duplicate_count?: number;
  /** 无效的链接数量 */
  invalid_count?: number;
  duplicate_urls?: string[];
  invalid_urls?: string[];
}

export interface NoteTaskProgress {
  /** 任务 ID */
  task_id: string;
  /** 任务类型，目前为 "link" */
  task_type: string;
  /** 任务状态：pending / processing / success / failed */
  status: "pending" | "processing" | "success" | "failed";
  /** 笔记 ID（status 为 success 时返回） */
  note_id?: string;
  /** 错误信息（status 为 failed 时返回） */
  error_msg?: string;
  /** 任务创建时间 */
  create_time: string;
  /** 任务最后更新时间 */
  update_time: string;
}

export interface DeleteNoteResp {
  note_id: string;
}

export interface AddNoteTagsResp {
  note_id: string;
  tags: TagInfo[];
}

export interface DeleteNoteTagResp {
  note_id: string;
  tags: TagInfo[];
}

export interface GetUploadConfigResp {
  support_extensions: string[];
  max_size_bytes: number;
  runtime?:UploadRuntime;
}

// OSS 上传凭证（与 Web 端格式一致）
export interface ImageUploadToken {
  operation_id?:string;
  resume_until?:string;
  accessid: string;
  host: string;
  policy: string;
  signature: string;
  expire: number;
  callback: string;
  object_key: string;
  access_url: string;
  oss_content_type: string;
}

// 直接返回单个 token
export type GetUploadTokenResp = ImageUploadToken;

export interface KnowledgeTopicStats {
  note_count: number;
  file_count: number;
  blogger_count: number;
  live_count: number;
}

export type KnowledgeScope = "DEFAULT" | "CUSTOMER" | "BOOKSPACE" | "TEAMSPACE";

export interface KnowledgeTopic {
  id: string;
  name: string;
  description?: string;
  cover?: string;
  scope?: string;
  stats?: KnowledgeTopicStats;
  created_at?: string;
  updated_at?: string;
  topic_id?: string;
  book_info?: BookInfo;
}

export interface ListTopicsResp extends DiscoveryResponse {
  topics: KnowledgeTopic[];
  has_more: boolean;
  total: number;
}

export interface CreateTopicResp {
  id: string;
  name: string;
  description?: string;
  cover?: string;
  scope?: string;
}

export interface TopicNoteItem extends DiscoveryMetadata {
  note_id: string;
  title: string;
  content?: string;
  ref_content?: string;
  note_url?: string;
  note_type: string;
  tags: string[];
  is_ai_generated?: boolean;
  created_at: string;
  edit_time: string;
}

export interface ListTopicNotesResp extends DiscoveryResponse {
  notes: TopicNoteItem[];
  has_more: boolean;
  total: number;
}

export interface BatchAddNotesResp {
  topic_id?: string;
  success_count: number;
  failed_note_ids: string[];
}

export interface RemoveNoteResp {
  removed_count: number;
  failed_note_ids: string[];
}

export interface KnowledgeDirectory {
  id: string;
  topic_id: string;
  parent_id: string;
  name: string;
  type: string;
  resource_desc?: string;
}

export interface KnowledgeDirectoryListResp {
  current_directory?: KnowledgeDirectory;
  directories: KnowledgeDirectory[];
  resources: Array<{
    id: string;
    directory_id: string;
    note_id?: string;
    name: string;
    url?: string;
    type: string;
    status: string;
  }>;
  total: number;
  pagination?: {
    page: number;
    page_size: number;
    has_more: boolean;
    next_page?: number;
  };
}

export interface QuotaInfo {
  limit: number;
  used: number;
  remaining: number;
  reset_at: number;
}

export interface QuotaBucket {
  daily: QuotaInfo;
  monthly: QuotaInfo;
}

export interface GetQuotaResp {
  read: QuotaBucket;
  write: QuotaBucket;
  write_note: QuotaBucket;
}

// ─── Blogger Types ───────────────────────────────────────────────────────────

export interface BloggerItem {
  follow_id: string | number;
  follow_id_str?: string;
  account_name: string;
  account_avatar: string;
  notes_count: number;
  platform: string;
  hook_state: string;
  follow_time: string;
  follow_link: string;
}

export interface ListTopicBloggersResp {
  bloggers: BloggerItem[];
  has_more: boolean;
  total: number;
}

export interface BloggerContentItem {
  post_id_alias: string;
  post_name: string;
  post_type: string;
  post_cover: string;
  post_title: string;
  post_summary: string;
  post_url: string;
  post_icon: string;
  post_subtitle: string;
  post_create_time: string;
  post_publish_time: string;
}

export interface ListTopicBloggerContentsResp {
  contents: BloggerContentItem[];
  has_more: boolean;
  total: number;
}

export interface BloggerContentDetail extends BloggerContentItem {
  post_media_text: string;
}

// ─── Live Types ──────────────────────────────────────────────────────────────

export interface LiveItem {
  live_id: string;
  follow_id: string | number;
  follow_id_str?: string;
  name: string;
  cover: string;
  sub_title: string;
  link: string;
  platform: string;
  status: string;
  follow_time: string;
}

export interface ListTopicLivesResp {
  lives: LiveItem[];
  has_more: boolean;
  total: number;
}

export interface LiveDetail {
  post_id_alias: string;
  post_name: string;
  post_type: string;
  post_cover: string;
  post_subtitle: string;
  post_url: string;
  post_title: string;
  post_summary: string;
  post_media_text: string;
  post_create_time: string;
  post_publish_time: string;
}

// ─── Follow Topic Live Types ─────────────────────────────────────────────────

export interface FollowTopicLiveResp {
  follow_id: string | number;
  follow_id_str?: string;
  url: string;
  platform: string;
  type: string;
  created_at: string;
}

// ─── Share Note Types ─────────────────────────────────────────────────────────

export interface ShareNoteResp {
  note_id: string;
  share_id: string;
  share_url: string;
}

// ─── List Subscribe Topics Types ──────────────────────────────────────────────

export interface ListSubscribeTopicsResp extends DiscoveryResponse {
  topics: KnowledgeTopic[];
  has_more: boolean;
  total: number;
}

// ─── Update Note Types ───────────────────────────────────────────────────────

export interface UpdateNoteReq {
  note_id: number | string;
  title?: string;
  content?: string;
  tags?: string[];
}

interface APIErrorBody {
  code: number;
  message: string;
  reason: string;
  retryable?: boolean;
  field?: string;
  constraint?: string;
  expected_type?: string;
  supported_values?: string[];
  retry_after_seconds?: number;
  rate_limit_detail?:unknown;
}

export interface UpdateNoteResp {
  note_id: string;
  title: string;
  updated_at: string;
}

// ─── Recall / Search Types ───────────────────────────────────────────────────

export interface RecallResultItem {
  note_id?: string;
  resource_id?: string;
  note_type: string;
  title: string;
  content?: string;
  created_at: string;
  page_no?: number;
  resource_type?: string;
  note?: NoteItem;
  note_url?: string;
  snippet?: string;
  snippet_source?: string;
  score?: number | null;
  truncated?:boolean;
  content_state?:{content:string;snippet:string};
}

export interface RecallResp extends DiscoveryResponse {
  response_mode?:string;
  max_snippet_chars?:number;
  max_total_bytes?:number;
  results: RecallResultItem[];
  result_mode?: string;
  is_exhaustive?: boolean;
  returned_count?: number;
  distinct_note_count?: number;
  partial?: boolean;
}

export interface ReferenceResourcesResp extends DiscoveryResponse {
  resources:Array<{source:string;resource_type:string;course_type:string;course_id:string;title:string;author:string;url:string;has_notes:boolean;metadata_state:string;[key:string]:unknown}>;
  partial:boolean;
}
export interface BatchDetailResp extends DiscoveryResponse {
  items:Array<{note_id:string;status:string;note?:Record<string,unknown>;[key:string]:unknown}>;
  pending_ids:string[];
  total_chars:number;max_total_chars:number;max_total_bytes:number;partial:boolean;
}
