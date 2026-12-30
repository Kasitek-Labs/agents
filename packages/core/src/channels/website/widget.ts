import { createHash } from "node:crypto";
import { websiteAppearanceSchema, type WebsiteAppearance } from "./appearance.js";
import { websiteMarkdownScript } from "./widget-markdown.js";

/**
 * Standalone website widget script.
 *
 * Public contract (Phase 1B, `/v1/public/widgets/:publicKey`):
 * - `GET /config` -> `{ appearance, available?, paused?, limits?: { maxMessageChars?,
 *   maxVisitorMessagesPerConversation? } }`
 * - `POST /sessions` -> `{ sessionId, visitorToken, expiresAt }`
 * - `GET /sessions/:sessionId` (Bearer `wvt_...`) -> `{ status?, activeRun?,
 *   cursor?, expiresAt? }` (also accepts a `session` wrapper)
 * - `GET /sessions/:sessionId/messages?after=` (Bearer) -> `{ messages,
 *   nextCursor?, cursor?, hasMore? }`
 * - `POST /sessions/:sessionId/messages` (Bearer) `{ text, clientRequestId }` ->
 *   `{ runId, messageId? }`
 * - `GET /sessions/:sessionId/events/stream?after=` (Bearer fetch SSE,
 *   `Last-Event-ID` on reconnect) -> safe `text.delta`, `message.completed`,
 *   `run.completed`, `run.failed` events with stable IDs.
 *
 * The API routes are wired in Phase 1B; until they land the widget is verified
 * against injected fetch fixtures. The generated script has zero dependencies,
 * uses Shadow DOM, never uses innerHTML, and keeps all preview data local.
 */

export const WEBSITE_WIDGET_CONTENT_TYPE = "application/javascript; charset=utf-8";
export const WEBSITE_WIDGET_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=300";

export interface WebsiteWidgetAsset {
  body: string;
  contentType: string;
  etag: string;
  cacheControl: string;
}

export interface WebsiteWidgetPreviewMessage {
  id?: string;
  authorKind?: string;
  role?: string;
  displayKind?: string;
  body?: string;
  text?: string;
  responseDurationMs?: number;
  createdAt?: string;
}

export interface WebsiteWidgetPreviewOptions {
  appearance?: Partial<WebsiteAppearance>;
  messages?: WebsiteWidgetPreviewMessage[];
  open?: boolean;
}

export interface WebsiteWidgetOptions {
  preview?: WebsiteWidgetPreviewOptions;
}

const DEFAULT_PREVIEW_MESSAGES: WebsiteWidgetPreviewMessage[] = [
  {
    id: "preview-visitor-1",
    authorKind: "visitor",
    body: "Hi! Can you tell me about your services?",
  },
  {
    id: "preview-assistant-1",
    authorKind: "assistant",
    body: [
      "Of course! Here is a quick overview:",
      "",
      "- **Fast answers** — ask anything about our services.",
      "- **Helpful details** — [Visit our website](https://example.com)",
      "",
      "| Plan | Price |",
      "| --- | ---: |",
      "| Starter | $9 |",
    ].join("\n"),
  },
];

function normalizePublicKey(publicKey: string): string {
  const key = String(publicKey ?? "").trim();
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(key)) {
    throw new Error("Invalid website widget public key");
  }
  return key;
}

/** JSON that is safe to embed inside a server-delivered inline script. */
export function safeWidgetJson(value: unknown): string {
  return JSON.stringify(value ?? null)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function sanitizePreviewMessages(
  messages: readonly WebsiteWidgetPreviewMessage[] | undefined,
): WebsiteWidgetPreviewMessage[] {
  const source = messages && messages.length > 0 ? messages : DEFAULT_PREVIEW_MESSAGES;
  return source.slice(0, 50).map((message, index) => ({
    id: typeof message.id === "string" && message.id ? message.id.slice(0, 120) : `preview-${index}`,
    authorKind:
      message.authorKind === "visitor" || message.role === "user" || message.role === "visitor"
        ? "visitor"
        : message.authorKind === "system" || message.role === "system"
          ? "system"
          : "assistant",
    displayKind: typeof message.displayKind === "string" ? message.displayKind : undefined,
    body:
      typeof message.body === "string"
        ? message.body.slice(0, 20_000)
        : typeof message.text === "string"
          ? message.text.slice(0, 20_000)
          : "",
    responseDurationMs:
      typeof message.responseDurationMs === "number" && Number.isFinite(message.responseDurationMs)
        ? message.responseDurationMs
        : undefined,
    createdAt: typeof message.createdAt === "string" ? message.createdAt : undefined,
  }));
}

function serializePreview(options: WebsiteWidgetPreviewOptions, fallback: WebsiteAppearance) {
  const appearance = websiteAppearanceSchema.parse({
    ...fallback,
    ...(options.appearance ?? {}),
  });
  return {
    appearance,
    messages: sanitizePreviewMessages(options.messages),
    open: options.open !== false,
  };
}

/** Generate the standalone Shadow DOM widget script for a public channel key. */
export function websiteWidgetScript(
  publicKey: string,
  initial: Partial<WebsiteAppearance> = {},
  options: WebsiteWidgetOptions = {},
): string {
  const widgetId = normalizePublicKey(publicKey);
  const boot = websiteAppearanceSchema.parse(initial);
  const preview = options.preview ? serializePreview(options.preview, boot) : null;
  const previewExpression = preview ? safeWidgetJson(preview) : "null";

  return String.raw`(() => {
  const doc=document;
  const script=doc.currentScript;
  const preview=${previewExpression};
  if(!script&&!preview)return;
  const widgetId=${safeWidgetJson(widgetId)};
  if(Array.from(doc.querySelectorAll('[data-agents-widget]')).some(element=>element.getAttribute('data-agents-widget')===widgetId))return;
  const base=preview?'':(()=>{
    const fallback=new URL('/v1/public/widgets/'+encodeURIComponent(widgetId),(typeof location!=='undefined'&&location.href)||'https://localhost/');
    if(!script||!script.src)return fallback.origin+fallback.pathname;
    try{
      const url=new URL(script.src,doc.baseURI||fallback.href);
      let path=url.pathname.replace(/\/+$/,'');
      if(path.endsWith('/widget.js'))path=path.slice(0,-'/widget.js'.length);
      else path=path.slice(0,path.lastIndexOf('/'));
      return url.origin+path;
    }catch{return fallback.origin+fallback.pathname}
  })();
  const boot=${safeWidgetJson(boot)};
  const accentOf=value=>/^#[0-9a-fA-F]{6}$/.test(value||'')?value:'#3730a3';
  const accentInk=accent=>{const rgb=[1,3,5].map(offset=>parseInt(accent.slice(offset,offset+2),16)/255).map(value=>value<=0.04045?value/12.92:Math.pow((value+0.055)/1.055,2.4));return rgb[0]*0.2126+rgb[1]*0.7152+rgb[2]*0.0722>0.179?'#000':'#fff'};
  const dimension=(source,key,fallback,min,max)=>Math.min(max,Math.max(min,typeof source[key]==='number'&&Number.isFinite(source[key])?source[key]:fallback));
  const host=doc.createElement('div'),shadow=host.attachShadow({mode:'open'}),style=doc.createElement('style');
  host.setAttribute('data-agents-widget',widgetId);
  const initialAccent=accentOf(boot.accent);
  host.style.setProperty('--accent',initialAccent);
  host.style.setProperty('--accent-ink',accentInk(initialAccent));
  host.dataset.theme=boot.theme==='dark'?'dark':'light';
  host.dataset.position=boot.position==='bottom-left'?'left':'right';
  for(const [css,key,fallback,min,max]of [['--launcher-size','launcherSize',56,44,96],['--window-width','windowWidth',390,300,600],['--window-height','windowHeight',620,360,800],['--radius','borderRadius',16,0,28],['--offset','launcherOffset',16,8,48]])host.style.setProperty(css,dimension(boot,key,fallback,min,max)+'px');
  style.textContent='*{box-sizing:border-box}:host{position:fixed;bottom:var(--offset,16px);right:var(--offset,16px);z-index:2147483000;font:14px Inter,ui-sans-serif,system-ui,sans-serif;color:#292929;--accent:#3730a3;--accent-ink:#fff;max-width:calc(100vw - 2 * var(--offset,16px));color-scheme:light}:host([data-position=left]){left:var(--offset,16px);right:auto}button{font:inherit;cursor:pointer;border:0;background:var(--accent);color:var(--accent-ink);padding:10px 16px;border-radius:8px}button:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}button:disabled{cursor:default;opacity:.6}svg{display:block;width:20px;height:20px}section{width:min(var(--window-width,390px),calc(100vw - 2 * var(--offset,16px)));height:min(var(--window-height,620px),calc(100dvh - 2 * var(--offset,16px)));min-height:0;display:flex;flex-direction:column;background:#fff;border:1px solid #d9d9d9;border-radius:var(--radius,16px);box-shadow:0 20px 55px #1118272e;overflow:hidden}section[data-expanded=true]{width:min(600px,calc(100vw - 2 * var(--offset,16px)));height:calc(100dvh - 2 * var(--offset,16px))}header{min-height:72px;padding:12px 15px;background:#1f1f1f;color:#fff;display:flex;align-items:center;justify-content:space-between;gap:8px;flex:0 0 auto}.header-content{display:flex;align-items:center;min-width:0;gap:11px}.avatar{position:relative;width:40px;height:40px;display:grid;place-items:center;flex:0 0 auto;border:2px solid #fff;border-radius:50%;background:#f4f4f2;color:#1f1f1f}.avatar:after{content:"";position:absolute;right:-2px;bottom:-1px;width:9px;height:9px;border:2px solid #1f1f1f;border-radius:50%;background:var(--accent)}.avatar img{width:100%;height:100%;border-radius:50%;object-fit:cover}.avatar svg{width:27px;height:27px}.header-copy{display:flex;min-width:0;flex-direction:column;gap:3px}header strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:15px}.eyebrow{color:#bdbdbd;font-size:11px}.subtitle{color:#bdbdbd;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.header-actions{display:flex;flex:0 0 auto;gap:2px}header button{display:grid;place-items:center;width:44px;height:44px;background:transparent;color:#d1d1d1;padding:10px;border-radius:9px}header button:hover{background:#ffffff14;color:#fff}main{flex:1 1 auto;min-height:60px;overflow:auto;overscroll-behavior:contain;padding:16px 15px;white-space:pre-wrap;overflow-wrap:anywhere;display:flex;flex-direction:column;gap:10px;scrollbar-color:#d5d5d5 transparent;scrollbar-width:thin}p{margin:0;line-height:1.45}.message,.greeting{align-self:flex-start;max-width:92%;background:#f3f1f0;color:#292929;border-radius:5px 16px 16px 16px;padding:10px 13px;font-size:13.5px}.message[data-author=visitor]{align-self:flex-end;max-width:88%;background:var(--accent);color:var(--accent-ink);border-radius:16px 5px 16px 16px;box-shadow:0 4px 12px #1118271c}.message>strong{display:block;margin-bottom:3px;font-size:11px;font-weight:600;opacity:.72}.message{min-width:0;line-height:1.45}.message-body{white-space:normal}.message-body>:first-child{margin-top:0}.message-body>:last-child{margin-bottom:0}.message-body p{margin:0 0 8px}.message-body strong{font-weight:700}.message-body ul,.message-body ol{margin:8px 0;padding-left:22px}.message-body li+li{margin-top:4px}.message-body li>p{margin:0}.message-body h1,.message-body h2,.message-body h3,.message-body h4,.message-body h5,.message-body h6{font-size:1em;font-weight:700;margin:12px 0 6px}.message-body code{font-family:ui-monospace,monospace;font-size:.9em;background:#0000000b;padding:1px 3px;border-radius:3px}.message-body pre{max-width:100%;overflow:auto;white-space:pre;background:#0000000b;padding:8px;border-radius:6px;margin:8px 0}.message-body pre code{background:transparent;padding:0}.message-body a{color:#3730a3;text-decoration:underline;text-underline-offset:2px}.message-body blockquote{margin:8px 0;padding-left:10px;border-left:2px solid #aaa;color:#606060}.message-body .markdown-table{max-width:100%;overflow-x:auto;margin:8px 0;overscroll-behavior-x:contain}.markdown-table:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}.message-body table{width:100%;min-width:300px;border-collapse:collapse;font-size:.95em}.message-body th,.message-body td{text-align:left;vertical-align:top;padding:6px 8px;border:1px solid #d9d6d4;min-width:80px;max-width:240px;overflow-wrap:anywhere}.message-body th{font-weight:600;background:#00000006}.message-body hr{border:0;border-top:1px solid #ccc;margin:10px 0}form{padding:10px 12px 9px;border-top:1px solid #eee;display:flex;gap:8px;flex-direction:column;flex:0 0 auto}.composer{display:flex;align-items:center;gap:2px;min-height:46px;padding:4px 5px 4px 11px;border:1px solid #bdbdbd;border-radius:24px}.composer input:focus-visible{outline:none}.composer:focus-within{border-color:#777;box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 13%,transparent)}input{min-width:0;flex:1;font:inherit;font-size:16px;padding:8px 6px;border:0;outline:0;background:transparent;color:#242424}.send{display:grid;place-items:center;width:36px;height:36px;flex:0 0 auto;padding:8px;border-radius:50%}.retry,.session-action{align-self:flex-start}small{display:block;color:#8c8c8c;padding:0 12px 10px;font-size:11px;flex:0 0 auto}.status:empty{display:none}.status{color:#606879}.send-error{color:#b91c1c}.responding{display:flex;align-items:center;gap:5px;padding:0 15px 12px;color:#606879;font-size:12px;flex-shrink:0}.responding span{width:5px;height:5px;border-radius:50%;background:currentColor;animation:responding 1s ease-in-out infinite alternate}.responding span:nth-child(2){animation-delay:.2s}.responding span:nth-child(3){animation-delay:.4s}.elapsed{padding:5px 0 0;color:#606879;font-size:11px}.responding b{margin-left:5px;font-weight:400}@keyframes responding{to{opacity:.25;transform:translateY(-3px)}}.branding{text-align:center;color:#63636b}.branding a{color:inherit;font-weight:600;text-underline-offset:2px}.launcher{display:grid;place-items:center;width:var(--launcher-size,56px);height:var(--launcher-size,56px);border-radius:50%;padding:0;box-shadow:0 10px 28px #11182745}.launcher svg{width:24px;height:24px}.suggestions{display:flex;flex-wrap:wrap;gap:6px;padding:0 12px 12px;flex-shrink:0}.suggestions button{background:white;color:#3a3a3a;border:1px solid #d0d0d0;padding:8px 10px;border-radius:999px;min-height:44px;text-align:left;font-size:12px}[hidden]{display:none!important}@media(max-width:480px){header{min-height:66px;padding:10px 12px}.avatar{width:36px;height:36px}.header-content{gap:8px}main{padding:14px 12px}}@media(prefers-reduced-motion:reduce){*{scroll-behavior:auto!important;animation:none!important}}';
  style.textContent+=':host([data-theme=dark]){color:#e7e7ea;color-scheme:dark}:host([data-theme=dark]) section{background:#15161a;border-color:#2b2d34;box-shadow:0 20px 55px #00000066}:host([data-theme=dark]) header{background:#1b1d22}:host([data-theme=dark]) .avatar{background:#24262c;color:#e7e7ea}:host([data-theme=dark]) .message,:host([data-theme=dark]) .greeting{background:#24262c;color:#e7e7ea}:host([data-theme=dark]) form{border-top-color:#2b2d34}:host([data-theme=dark]) .composer{border-color:#3a3d45}:host([data-theme=dark]) input{color:#e7e7ea}:host([data-theme=dark]) input::placeholder{color:#8b8f99}:host([data-theme=dark]) .suggestions button{background:#1b1d22;color:#d8d8dc;border-color:#3a3d45}:host([data-theme=dark]) small,:host([data-theme=dark]) .status,:host([data-theme=dark]) .responding,:host([data-theme=dark]) .elapsed{color:#9aa0ac}:host([data-theme=dark]) .message-body code,:host([data-theme=dark]) .message-body pre,:host([data-theme=dark]) .message-body th{background:#ffffff12}:host([data-theme=dark]) .message-body table th,:host([data-theme=dark]) .message-body table td{border-color:#3a3d45}:host([data-theme=dark]) .message-body blockquote{border-left-color:#555;color:#b6bcc7}:host([data-theme=dark]) .message-body a{color:#8ab4ff}';
  shadow.append(style);
  ${websiteMarkdownScript}
  const icons={launcher:'<path d="M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719"/>',chat:'<path d="M20 11.5a8 8 0 0 1-8 8 8.7 8.7 0 0 1-3.7-.8L4 20l1.3-3.4A8 8 0 1 1 20 11.5Z"/><path d="M8 11.5h.01M12 11.5h.01M16 11.5h.01"/>',close:'<path d="m6 6 12 12M18 6 6 18"/>',expand:'<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/>',collapse:'<path d="M3 8h5V3m8 0v5h5M8 21v-5H3m13 5v-5h5"/>',send:'<path d="m5 12 7-7 7 7M12 5v14"/>',newChat:'<path d="M12 5v14M5 12h14"/>'};
  const icon=(element,name)=>{const svg=doc.createElementNS('http://www.w3.org/2000/svg','svg');for(const [key,value] of Object.entries({viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'1.8','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'}))svg.setAttribute(key,value);for(const match of icons[name].matchAll(new RegExp('<path d="([^"]+)"/>','g'))){const path=doc.createElementNS('http://www.w3.org/2000/svg','path');path.setAttribute('d',match[1]);svg.append(path)}element.replaceChildren(svg)};
  const toggle=doc.createElement('button');toggle.type='button';toggle.className='launcher';icon(toggle,'launcher');toggle.setAttribute('aria-label',typeof boot.launcherLabel==='string'?boot.launcherLabel:'Chat');toggle.setAttribute('aria-expanded',preview&&preview.open?'true':'false');
  const panel=doc.createElement('section');panel.hidden=!(preview&&preview.open);panel.setAttribute('aria-label','Website assistant');panel.id='agents-chat-'+widgetId;toggle.setAttribute('aria-controls',panel.id);if(preview&&preview.open)toggle.hidden=true;
  const header=doc.createElement('header'),title=doc.createElement('strong'),close=doc.createElement('button'),expand=doc.createElement('button'),newChatButton=doc.createElement('button'),avatar=doc.createElement('span'),identity=doc.createElement('div'),copy=doc.createElement('div'),eyebrow=doc.createElement('span'),subtitle=doc.createElement('span'),actions=doc.createElement('div');title.textContent=typeof boot.title==='string'&&boot.title.trim()?boot.title:'Assistant';close.type=expand.type=newChatButton.type='button';close.setAttribute('aria-label','Close');expand.setAttribute('aria-label','Expand chat');expand.setAttribute('aria-pressed','false');newChatButton.setAttribute('aria-label','New chat');newChatButton.title='New chat';newChatButton.hidden=true;icon(close,'close');icon(expand,'expand');icon(newChatButton,'newChat');avatar.className='avatar';icon(avatar,'chat');identity.className='header-content';copy.className='header-copy';eyebrow.className='eyebrow';eyebrow.textContent='Powered by AI';actions.className='header-actions';copy.append(title,eyebrow);subtitle.className='subtitle';subtitle.hidden=true;copy.append(subtitle);identity.append(avatar,copy);actions.append(newChatButton,expand,close);header.append(identity,actions);
  const log=doc.createElement('main');log.setAttribute('role','log');log.setAttribute('aria-live','polite');
  const responding=doc.createElement('div');responding.className='responding';responding.hidden=true;responding.setAttribute('role','status');responding.setAttribute('aria-label','Assistant is responding');for(let i=0;i<3;i++){const dot=doc.createElement('span');dot.setAttribute('aria-hidden','true');responding.append(dot)}const respondingLabel=doc.createElement('b');respondingLabel.textContent='Responding · 0s';respondingLabel.setAttribute('aria-hidden','true');responding.append(respondingLabel);
  const status=doc.createElement('small');status.setAttribute('role','status');status.className='status';const sendError=doc.createElement('small');sendError.setAttribute('role','alert');sendError.className='status send-error';const form=doc.createElement('form'),input=doc.createElement('input');input.required=true;input.maxLength=4000;input.placeholder='Message';input.setAttribute('aria-label','Message');
  const send=doc.createElement('button');send.type='submit';send.className='send';send.setAttribute('aria-label','Send');icon(send,'send');const retry=doc.createElement('button');retry.type='button';retry.textContent='Retry message';retry.hidden=true;retry.className='retry';const startNew=doc.createElement('button');startNew.type='button';startNew.textContent='Start a new chat';startNew.hidden=true;startNew.className='session-action';const composer=doc.createElement('div');composer.className='composer';composer.append(input,send);form.append(composer,retry,startNew);const branding=doc.createElement('small'),brandLink=doc.createElement('a');branding.className='branding';branding.hidden=boot.showBranding===false;branding.append(doc.createTextNode('Powered by '));brandLink.textContent='KasiTek';brandLink.href='https://kasitek.co.za';brandLink.target='_blank';brandLink.rel='noopener noreferrer';branding.append(brandLink);const suggestions=doc.createElement('div');suggestions.className='suggestions';suggestions.setAttribute('aria-label','Suggested messages');panel.append(header,log,suggestions,responding,status,sendError,form,branding);shadow.append(toggle,panel);(doc.body||doc.documentElement).append(host);

  const UNAVAILABLE='Chat is currently unavailable.';
  const DAILY_LIMIT='Daily usage limit reached. Please try again tomorrow.';
  const MESSAGE_LIMIT='Message limit reached for this chat. Start a new chat to continue.';
  const NETWORK_ERROR='Could not send your message. Check your connection and try again.';
  const storageKey='agents-website-widget:v1:'+base;
  let stored={};
  if(!preview){try{const parsed=JSON.parse(localStorage.getItem(storageKey)||'null');if(parsed&&typeof parsed==='object')stored=parsed;}catch{}}
  let sessionId=typeof stored.sessionId==='string'?stored.sessionId:null;
  let visitorToken=typeof stored.visitorToken==='string'&&stored.visitorToken?stored.visitorToken:null;
  let expiresAt=typeof stored.expiresAt==='string'?stored.expiresAt:null;
  let cursor=typeof stored.cursor==='string'?stored.cursor:null;
  let pending=stored.pending&&typeof stored.pending==='object'&&typeof stored.pending.body==='string'&&typeof stored.pending.clientRequestId==='string'?{body:stored.pending.body,clientRequestId:stored.pending.clientRequestId}:null;
  let sendFailure=stored.sendFailure&&typeof stored.sendFailure==='object'&&typeof stored.sendFailure.body==='string'?{body:stored.sendFailure.body,message:typeof stored.sendFailure.message==='string'?stored.sendFailure.message:''}:null;
  let optimistic=null;
  let messages=[];
  let retainedCompleted=[];
  let streaming=null;
  let appearance=preview?preview.appearance:Object.assign({},boot);
  let available=true,ready=false,loading=false,panelOpen=!!(preview&&preview.open),opening=false,changing=false,sending=false;
  let expired=false,limitReached=false,sessionStatus='active',activeRunId=null,responseStatus=null,respondingSince=null,respondingTimer=null;
  let terminalRunIds=new Set();
  let streamController=null,streamTimer=null,streamGeneration=0,retryDelay=1000,lastEventId=cursor,seenIds=new Set(),seenOrder=[];
  let previewCounter=0;
  if(pending){optimistic={body:pending.body,clientRequestId:pending.clientRequestId,accepted:false}}

  const save=()=>{if(preview)return;try{localStorage.setItem(storageKey,JSON.stringify({sessionId,visitorToken,expiresAt,cursor,pending,sendFailure}))}catch{}};
  const clearStored=()=>{if(preview)return;try{localStorage.removeItem(storageKey)}catch{}};
  const requestFetch=(...args)=>{const implementation=(typeof fetch==='function'?fetch:(typeof window!=='undefined'&&typeof window.fetch==='function'?window.fetch.bind(window):null));if(!implementation)throw new Error('Fetch unavailable');return implementation(...args)};
  function makeError(response,data){const source=data&&typeof data==='object'?(data.error&&typeof data.error==='object'?data.error:data):{};const error=new Error(typeof source.message==='string'&&source.message.trim()?source.message.trim().slice(0,300):'Request failed');error.status=response.status;error.code=typeof source.code==='string'?source.code:'';const retryRaw=source.retryAfterSeconds??source.retryAfter??(response.headers&&response.headers.get?response.headers.get('retry-after'):null);const retry=Number(retryRaw);if(Number.isFinite(retry)&&retry>0)error.retryAfter=Math.ceil(retry);return error}
  async function request(path,options={}){
    const method=options.method||'GET',headers={};
    if(options.auth!==false&&visitorToken)headers.authorization='Bearer '+visitorToken;
    headers.accept=options.stream?'text/event-stream':'application/json';
    if(options.body!==undefined)headers['content-type']='application/json';
    let response;
    try{response=await requestFetch(base+path,{method,credentials:'omit',headers,signal:options.signal,body:options.body===undefined?undefined:JSON.stringify(options.body)})}
    catch(cause){if(options.signal&&options.signal.aborted)throw cause;const error=new Error(NETWORK_ERROR);error.status=0;error.code='NETWORK';throw error}
    if(options.stream)return response;
    let data=null;try{data=await response.json()}catch{}
    if(!response.ok)throw makeError(response,data);
    return data||{};
  }
  function classifyError(error){const status=Number(error&&error.status)||0,code=String(error&&error.code||'').toUpperCase();
    if(status===401||(code.includes('TOKEN')&&(code.includes('EXPIRED')||code.includes('REVOKED')||code.includes('INVALID'))))return 'expired';
    if(status===404)return 'expired';
    if(status===503||code==='CHANNEL_PAUSED'||code==='AGENT_NOT_DEPLOYED'||code==='CHANNEL_UNAVAILABLE'||code==='AGENT_PAUSED'||code==='WEBSITE_PAUSED'||code==='CHANNEL_DISABLED'||(status===409&&code==='CHANNEL_PAUSED'))return 'unavailable';
    if(status===410||(code.includes('CURSOR')&&code.includes('EXPIRED'))||code==='STREAM_CURSOR_EXPIRED')return 'cursor';
    if(status===403&&code.includes('ORIGIN'))return 'unavailable';
    if(code.includes('SPEND')||code.includes('QUOTA')||code.includes('CREDIT')||code.includes('BUDGET')||code.includes('USAGE_LIMIT'))return 'limit';
    if(code.includes('MESSAGE_LIMIT')||code.includes('VISITOR_MESSAGE')||code.includes('MAX_MESSAGES')||code.includes('CONVERSATION_LIMIT')||code.includes('MESSAGE_COUNT'))return 'limit';
    if(status===429||code.includes('RATE_LIMIT')||code.includes('TOO_MANY'))return 'rate';
    return 'error';
  }
  function errorMessage(error,kind){
    if(kind==='rate'){const wait=Number(error&&error.retryAfter);return Number.isFinite(wait)&&wait>0?'Too many requests. Try again in '+Math.ceil(wait)+' seconds.':'Too many requests. Please try again shortly.'}
    if(kind==='limit'){
      const code=String(error&&error.code||'').toUpperCase();
      if(code.includes('MESSAGE')||code.includes('CONVERSATION'))return MESSAGE_LIMIT;
      if(code.includes('CREDIT'))return 'AI credits exhausted. Add credits or upgrade the plan.';
      if(code.includes('SPEND')||code.includes('QUOTA')||code.includes('USAGE_LIMIT'))return DAILY_LIMIT;
      const message=error&&typeof error.message==='string'?error.message.trim():'';
      return message&&message!==UNAVAILABLE&&message.length<=300?message:DAILY_LIMIT;
    }
    const message=error&&typeof error.message==='string'?error.message.trim():'';
    return message&&message.length<=300?message:'Request failed';
  }
  function isUnavailableInfo(info){return info.available===false||info.paused===true||info.status==='paused'||info.state==='paused'||info.state==='unavailable'||info.state==='disconnected'||(typeof info.reason==='string'&&['CHANNEL_PAUSED','AGENT_NOT_DEPLOYED','CHANNEL_UNAVAILABLE','WEBSITE_PAUSED'].includes(info.reason))}
  function applyAppearance(source){
    appearance=Object.assign({},appearance,source&&typeof source==='object'?source:{});
    title.textContent=typeof appearance.title==='string'&&appearance.title.trim()?appearance.title.trim():'Assistant';
    const subtitleValue=typeof appearance.subtitle==='string'?appearance.subtitle.trim():'';
    subtitle.textContent=subtitleValue;subtitle.hidden=!subtitleValue;eyebrow.hidden=!!subtitleValue;
    host.dataset.theme=appearance.theme==='dark'?'dark':'light';
    const accent=accentOf(appearance.accent);host.style.setProperty('--accent',accent);host.style.setProperty('--accent-ink',accentInk(accent));
    toggle.setAttribute('aria-label',typeof appearance.launcherLabel==='string'&&appearance.launcherLabel.trim()?appearance.launcherLabel.trim():'Chat');
    host.dataset.position=appearance.position==='bottom-left'?'left':'right';
    for(const [css,key,fallback,min,max]of [['--launcher-size','launcherSize',56,44,96],['--window-width','windowWidth',390,300,600],['--window-height','windowHeight',620,360,800],['--radius','borderRadius',16,0,28],['--offset','launcherOffset',16,8,48]])host.style.setProperty(css,dimension(appearance,key,fallback,min,max)+'px');
    branding.hidden=appearance.showBranding===false;
    if(typeof appearance.avatarUrl==='string'&&appearance.avatarUrl){try{const url=new URL(appearance.avatarUrl);if(!url.username&&!url.password&&(url.protocol==='https:'||(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)))){const image=doc.createElement('img');image.alt='';image.referrerPolicy='no-referrer';image.src=url.href;image.onload=()=>avatar.replaceChildren(image)}}catch{}}
    suggestions.replaceChildren();
    const replies=Array.isArray(appearance.quickReplies)?appearance.quickReplies.slice(0,5):[];
    for(const text of replies){if(typeof text!=='string'||!text.trim()||text.length>120)continue;const button=doc.createElement('button');button.type='button';button.textContent=text.trim();button.onclick=()=>{if(preview){input.value=text.trim();submitForm();return}if(!canSend())return;input.value=text.trim();submitForm()};suggestions.append(button)}
  }
  function applyInfo(info){
    const data=info&&typeof info==='object'?info:{};
    applyAppearance(data.appearance&&typeof data.appearance==='object'?data.appearance:{});
    if(data.limits&&typeof data.limits==='object'){const maxChars=Number(data.limits.maxMessageChars);if(Number.isFinite(maxChars)&&maxChars>0)input.maxLength=Math.min(32768,Math.floor(maxChars));}
    if(isUnavailableInfo(data)){available=false;ready=false;status.textContent=UNAVAILABLE;eyebrow.textContent='Unavailable';eyebrow.hidden=!!(typeof appearance.subtitle==='string'&&appearance.subtitle.trim());stopStream();}
    else{available=true;if(!expired&&!limitReached&&!sendFailure){status.textContent='';}eyebrow.textContent='Powered by AI';}
    renderLog();controls();
  }
  function normalizeMessage(value){
    const source=value&&typeof value==='object'?value:{};
    const authorRaw=String(source.authorKind||source.role||source.author||'assistant').toLowerCase();
    const authorKind=authorRaw==='visitor'||authorRaw==='user'?'visitor':authorRaw==='system'?'system':'assistant';
    let body='';
    if(typeof source.body==='string')body=source.body;
    else if(typeof source.text==='string')body=source.text;
    else if(typeof source.content==='string')body=source.content;
    else if(Array.isArray(source.content))body=source.content.map(part=>part&&typeof part==='object'&&typeof part.text==='string'?part.text:typeof part==='string'?part:'').join('');
    return{id:typeof source.id==='string'?source.id:typeof source.messageId==='string'?source.messageId:'',authorKind,displayKind:typeof source.displayKind==='string'?source.displayKind:authorKind,body,createdAt:typeof source.createdAt==='string'?source.createdAt:undefined,responseDurationMs:typeof source.responseDurationMs==='number'&&Number.isFinite(source.responseDurationMs)?source.responseDurationMs:undefined,cursor:typeof source.cursor==='string'?source.cursor:undefined};
  }
  function sameMessage(left,right){if(!left||!right||left.authorKind!==right.authorKind)return false;if(left.id&&right.id&&left.id===right.id)return true;return left.body===right.body}
  function optimisticInMessages(opt){
    if(!opt)return false;
    if(opt.messageId&&messages.some(message=>message.id&&message.id===opt.messageId))return true;
    const start=typeof opt.baseCount==='number'&&opt.baseCount>=0?opt.baseCount:0;
    for(let i=start;i<messages.length;i++){const message=messages[i];if(message&&message.authorKind==='visitor'&&message.body===opt.body)return true}
    return false;
  }
  function rememberCompletedAssistant(message){if(!message||message.authorKind!=='assistant'||(!message.id&&!message.body))return;if(!retainedCompleted.some(item=>sameMessage(item,message)))retainedCompleted.push(message);if(retainedCompleted.length>50)retainedCompleted=retainedCompleted.slice(-50)}
  function rememberTerminalRun(runId){if(typeof runId!=='string'||!runId)return;terminalRunIds.add(runId);if(terminalRunIds.size>100){const oldest=terminalRunIds.values().next().value;if(oldest)terminalRunIds.delete(oldest)}}
  function displayBody(body){return String(body).replace(/\[E(?:[a-f0-9]{32}|[0-9]+)\]/g,'').replace(/[ \t]+([.,;:!?])/g,'$1').replace(/([^ \t\n])[ \t]{2,}/g,'$1 ').trim()}
  function upsertMessage(message){if(!message||(!message.id&&!message.body))return;const index=message.id?messages.findIndex(item=>item.id===message.id):-1;if(index>=0)messages[index]=message;else messages.push(message);}
  function messageLabel(message){if(message.displayKind==='system'||message.authorKind==='system')return 'System';if(message.authorKind==='visitor')return 'You';if(message.authorKind==='human')return 'Support';return 'Assistant'}
  function appendMessageElement(message,options={}){
    const article=doc.createElement('article'),label=doc.createElement('strong');article.className='message';article.dataset.author=message.authorKind;if(options.pending)article.dataset.pendingMessage='true';if(options.streaming)article.dataset.streaming='true';label.textContent=messageLabel(message);article.append(label);
    if(message.authorKind==='visitor'||message.displayKind==='system')article.append(doc.createTextNode(message.body));
    else{const body=doc.createElement('div');body.className='message-body';body.append(renderMarkdown(displayBody(message.body)));article.append(body)}
    if(Number.isFinite(message.responseDurationMs)){const elapsed=doc.createElement('small');elapsed.className='elapsed';elapsed.title='Time from message acceptance to published reply';const seconds=Math.max(0,Math.round(message.responseDurationMs/1000));elapsed.textContent=seconds+'s';elapsed.setAttribute('aria-label','Response time: '+seconds+' seconds');article.append(elapsed)}
    log.append(article);
  }
  function renderLog(){
    log.replaceChildren();
    const showOptimistic=!!(optimistic&&!optimisticInMessages(optimistic));
    const optimisticIndex=showOptimistic?Math.min(typeof optimistic.baseCount==='number'&&optimistic.baseCount>=0?optimistic.baseCount:messages.length,messages.length):-1;
    let optimisticRendered=false;
    for(let i=0;i<messages.length;i++){
      if(showOptimistic&&i===optimisticIndex){appendMessageElement({id:'',authorKind:'visitor',body:optimistic.body},{pending:!optimistic.accepted});optimisticRendered=true}
      appendMessageElement(messages[i]);
    }
    if(showOptimistic&&!optimisticRendered)appendMessageElement({id:'',authorKind:'visitor',body:optimistic.body},{pending:!optimistic.accepted});
    if(streaming&&streaming.body&&!messages.some(message=>message.id&&streaming.id&&message.id===streaming.id))appendMessageElement({id:streaming.id||'',authorKind:'assistant',body:streaming.body},{streaming:true});
    if(!messages.length&&!streaming&&!optimistic&&typeof appearance.greeting==='string'&&appearance.greeting.trim()){const greeting=doc.createElement('p');greeting.className='greeting';greeting.textContent=appearance.greeting.trim();log.append(greeting)}
    suggestions.hidden=!ready||messages.length>0||!!streaming||!!optimistic||!available||expired||limitReached;
    log.scrollTop=log.scrollHeight;
  }
  function updateResponding(){
    const active=!preview&&available&&!expired&&!sendFailure&&(sending||responseStatus==='working'||!!activeRunId);
    responding.hidden=!active;
    if(active){const seconds=Math.max(0,Math.floor((Date.now()-(Number.isFinite(respondingSince)?respondingSince:Date.now()))/1000)),delayed=seconds>=60;responding.setAttribute('aria-label',delayed?'Assistant is taking longer than expected':'Assistant is responding');respondingLabel.textContent=(delayed?'Taking longer than expected · ':'Responding · ')+seconds+'s';if(!respondingTimer)respondingTimer=setInterval(updateResponding,1000)}
    else if(respondingTimer){clearInterval(respondingTimer);respondingTimer=null}
  }
  function canSend(){return ready&&available&&!expired&&!limitReached&&!sending&&!pending&&!changing&&!loading&&!!sessionId}
  function controls(){
    updateResponding();
    const failure=sendFailure&&sendFailure.message?sendFailure.message:'';if(sendError.textContent!==failure)sendError.textContent=failure;
    const blocked=!ready||!available||expired||limitReached||changing||loading||sending||!!pending;
    input.disabled=blocked;send.disabled=blocked;
    const suggestionsBlocked=blocked;for(const button of suggestions.children)button.disabled=suggestionsBlocked;
    retry.hidden=!pending||sending||!available||expired||limitReached;
    startNew.hidden=!expired&&!limitReached;
    newChatButton.hidden=preview?false:!(sessionId||expired||limitReached);
  }
  function stopStream(){
    streamGeneration++;
    if(streamTimer){clearTimeout(streamTimer);streamTimer=null}
    if(streamController){const controller=streamController;streamController=null;try{controller.abort()}catch{}}
  }
  function scheduleStream(){
    if(preview||!panelOpen||!sessionId||!visitorToken||!available||expired||streamController||streamTimer)return;
    const generation=streamGeneration,delay=retryDelay;retryDelay=Math.min(15000,retryDelay*2);
    streamTimer=setTimeout(()=>{streamTimer=null;if(generation===streamGeneration)void openStream(generation)},delay);
  }
  function startStream(){
    if(preview||!panelOpen||!sessionId||!visitorToken||!available||expired||streamController||streamTimer)return;
    retryDelay=1000;
    void openStream(streamGeneration);
  }
  async function openStream(generation){
    if(generation!==streamGeneration||!sessionId||!visitorToken||!available||expired)return;
    const controller=new AbortController();streamController=controller;
    const sid=sessionId,token=visitorToken,after=lastEventId;
    const path='/sessions/'+encodeURIComponent(sid)+'/events/stream'+(after?'?after='+encodeURIComponent(after):'');
    const headers={accept:'text/event-stream',authorization:'Bearer '+token};if(after)headers['last-event-id']=after;
    try{
      const response=await requestFetch(base+path,{method:'GET',credentials:'omit',headers,signal:controller.signal});
      if(!response.ok){let data=null;try{data=await response.json()}catch{};throw makeError(response,data)}
      if(!response.body)throw Object.assign(new Error(NETWORK_ERROR),{status:0,code:'NETWORK'});
      retryDelay=1000;
      const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='';
      while(true){
        const chunk=await reader.read();if(chunk.done)break;
        if(generation!==streamGeneration||controller.signal.aborted)return;
        buffer+=decoder.decode(chunk.value,{stream:true});
        while(true){
          const match=/\r?\n\r?\n/.exec(buffer);if(!match)break;
          const raw=buffer.slice(0,match.index);buffer=buffer.slice(match.index+match[0].length);
          handleSseBlock(raw);
        }
      }
      if(generation===streamGeneration&&!controller.signal.aborted){streamController=null;scheduleStream()}
    }catch(error){
      if(controller.signal.aborted||generation!==streamGeneration)return;
      streamController=null;
      const kind=classifyError(error);
      if(kind==='expired'){expireSession(true);return}
      if(kind==='unavailable'){markUnavailable(error);return}
      if(kind==='cursor'){lastEventId=null;cursor=null;save();try{await loadHistory()}catch(historyError){const historyKind=classifyError(historyError);if(historyKind==='expired'){expireSession(true);return}if(historyKind==='unavailable'){markUnavailable(historyError);return}}scheduleStream();return}
      scheduleStream();
    }finally{
      if(streamController===controller)streamController=null;
    }
  }
  function handleSseBlock(raw){
    if(!raw.trim())return;
    let id='',event='',dataLines=[];
    for(const line of raw.split(/\r?\n/)){
      if(!line||line.startsWith(':'))continue;
      const separator=line.indexOf(':');const field=separator<0?line:line.slice(0,separator);let value=separator<0?'':line.slice(separator+1);if(value.startsWith(' '))value=value.slice(1);
      if(field==='id')id=value.trim();else if(field==='event')event=value.trim();else if(field==='data')dataLines.push(value);
    }
    if(!dataLines.length&&!event)return;
    let data={};const rawData=dataLines.join('\n');
    if(rawData){try{data=JSON.parse(rawData)}catch{data={text:rawData}}}
    processEvent({id,event,data});
  }
  function rememberEventId(id){if(!id)return false;if(seenIds.has(id))return true;seenIds.add(id);seenOrder.push(id);if(seenOrder.length>500){const oldest=seenOrder.shift();if(oldest)seenIds.delete(oldest)}return false}
  function processEvent(entry){
    const id=entry.id||'',data=entry.data&&typeof entry.data==='object'?entry.data:{};
    if(id&&rememberEventId(id))return;
    if(id){lastEventId=id;cursor=id;save()}
    const kind=entry.event||(typeof data.type==='string'?data.type:'')||(typeof data.event==='string'?data.event:'');
    if(kind==='text.delta'){
      const delta=typeof data.delta==='string'?data.delta:typeof data.text==='string'?data.text:typeof data.content==='string'?data.content:'';
      if(!delta)return;
      if(!streaming)streaming={id:typeof data.messageId==='string'?data.messageId:typeof data.id==='string'?data.id:'',body:''};
      else if(typeof data.messageId==='string'&&data.messageId)streaming.id=data.messageId;
      streaming.body+=delta;
      if(typeof data.runId==='string'&&data.runId)activeRunId=data.runId;
      responseStatus='working';if(!respondingSince)respondingSince=Date.now();
      renderLog();controls();return;
    }
    if(kind==='message.completed'){
      const message=normalizeMessage(data.message&&typeof data.message==='object'?data.message:data);
      if(streaming&&(!streaming.id||!message.id||streaming.id===message.id||(data.messageId&&data.messageId===streaming.id)))streaming=null;
      if(message.id||message.body){upsertMessage(message);if(message.authorKind==='assistant')rememberCompletedAssistant(message)}
      if(optimistic&&message.authorKind==='visitor'&&message.body===optimistic.body)optimistic=null;
      if(optimistic&&optimistic.messageId&&message.id===optimistic.messageId)optimistic=null;
      renderLog();controls();return;
    }
    if(kind==='run.completed'){
      rememberTerminalRun(typeof data.runId==='string'&&data.runId?data.runId:activeRunId);
      if(data.message&&typeof data.message==='object'){const message=normalizeMessage(data.message);if(message.id||message.body){upsertMessage(message);if(message.authorKind==='assistant')rememberCompletedAssistant(message)}streaming=null}
      else if(streaming&&streaming.body){const message={id:streaming.id||'',authorKind:'assistant',body:streaming.body};upsertMessage(message);rememberCompletedAssistant(message);streaming=null}
      activeRunId=null;responseStatus=null;respondingSince=null;
      if(typeof data.messageId==='string'&&optimistic&&optimistic.messageId===data.messageId)optimistic=null;
      status.textContent='';renderLog();controls();void refreshHistory();return;
    }
    if(kind==='run.failed'){
      rememberTerminalRun(typeof data.runId==='string'&&data.runId?data.runId:activeRunId);
      activeRunId=null;responseStatus=null;respondingSince=null;streaming=null;
      const code=String(data.code||'').toUpperCase();
      const synthetic=Object.assign(new Error(typeof data.message==='string'?data.message:''),{status:0,code});
      const classified=classifyError(synthetic);
      if(classified==='limit'){limitReached=true;status.textContent=errorMessage(synthetic,'limit')}
      else status.textContent=typeof data.message==='string'&&data.message.trim()?data.message.trim().slice(0,300):'Could not finish the reply. Please try again.';
      renderLog();controls();void refreshHistory();return;
    }
    if(kind==='resync'){void loadHistory().catch(()=>{});return}
  }
  function expireSession(keepTyped){
    stopStream();
    const restored=pending?pending.body:sendFailure&&sendFailure.body?sendFailure.body:(keepTyped?input.value:'');
    sessionId=null;visitorToken=null;expiresAt=null;cursor=null;lastEventId=null;seenIds=new Set();seenOrder=[];
    pending=null;sendFailure=null;optimistic=null;streaming=null;activeRunId=null;responseStatus=null;respondingSince=null;retainedCompleted=[];terminalRunIds=new Set();
    ready=false;expired=true;limitReached=false;sessionStatus='active';messages=[];clearStored();
    if(restored)input.value=restored;
    status.textContent='Your chat session expired. Start a new chat to continue.';
    renderLog();controls();
  }
  function markUnavailable(error){
    stopStream();available=false;ready=false;const message=error&&typeof error.message==='string'&&error.message.trim()?error.message.trim().slice(0,300):UNAVAILABLE;status.textContent=message||UNAVAILABLE;eyebrow.textContent='Unavailable';renderLog();controls();
  }
  async function fetchConfig(){
    const data=await request('/config',{auth:false});
    const info=data&&typeof data.config==='object'&&data.config?Object.assign({},data.config,data):data;
    applyInfo(info||{});return info||{};
  }
  async function createSession(){
    const data=await request('/sessions',{method:'POST',body:{},auth:false});
    const session=data&&typeof data.session==='object'&&data.session?data.session:data;
    sessionId=typeof data.sessionId==='string'?data.sessionId:typeof session.id==='string'?session.id:null;
    visitorToken=typeof data.visitorToken==='string'?data.visitorToken:typeof session.visitorToken==='string'?session.visitorToken:null;
    expiresAt=typeof data.expiresAt==='string'?data.expiresAt:typeof session.expiresAt==='string'?session.expiresAt:null;
    cursor=typeof data.cursor==='string'?data.cursor:null;lastEventId=cursor;
    if(!sessionId||!visitorToken)throw new Error('Could not start chat.');
    messages=[];retainedCompleted=[];terminalRunIds=new Set();streaming=null;optimistic=pending?{body:pending.body,clientRequestId:pending.clientRequestId,accepted:false,baseCount:0}:null;seenIds=new Set();seenOrder=[];
    activeRunId=null;responseStatus=null;respondingSince=null;expired=false;limitReached=false;sessionStatus='active';ready=true;sendFailure=null;
    save();
  }
  async function loadHistory(){
    if(!sessionId||!visitorToken)return;
    const collected=[];let after=null,pages=0;
    while(pages<20){
      const query=after?'?before='+encodeURIComponent(after):'';
      const data=await request('/sessions/'+encodeURIComponent(sessionId)+'/messages'+query,{auth:true});
      const list=Array.isArray(data.messages)?data.messages:Array.isArray(data.items)?data.items:[];
      for(const item of list.slice().reverse()){const message=normalizeMessage(item);if(!message.id&&!message.body)continue;const index=message.id?collected.findIndex(existing=>existing.id===message.id):-1;if(index>=0)collected[index]=message;else collected.unshift(message)}
      const next=typeof data.nextCursor==='string'?data.nextCursor:typeof data.next==='string'?data.next:null;
      if(!data.hasMore||!next||next===after)break;
      after=next;pages++;
    }
    const merged=collected.slice(),stillRetained=[];
    for(const kept of retainedCompleted){
      if(collected.some(item=>sameMessage(item,kept)))continue;
      if(!merged.some(item=>sameMessage(item,kept)))merged.push(kept);
      stillRetained.push(kept);
    }
    retainedCompleted=stillRetained;
    messages=merged;
    if(streaming&&streaming.id&&messages.some(message=>message.id===streaming.id))streaming=null;
    if(optimistic&&optimisticInMessages(optimistic))optimistic=null;
    renderLog();controls();
  }
  async function refreshHistory(){
    if(!sessionId||!visitorToken||!available||expired)return;
    try{await loadHistory()}catch(error){const kind=classifyError(error);if(kind==='expired')expireSession(true);else if(kind==='unavailable')markUnavailable(error)}
  }
  function applySession(data){
    const source=data&&typeof data==='object'?data:{};
    const session=source.session&&typeof source.session==='object'?source.session:source;
    sessionStatus=typeof session.status==='string'?session.status:typeof source.state==='string'?source.state:'active';
    const activeRun=source.activeRun||session.activeRun||null;
    if(activeRun&&typeof activeRun==='object'){activeRunId=typeof activeRun.id==='string'?activeRun.id:typeof activeRun.runId==='string'?activeRun.runId:null;responseStatus=typeof activeRun.status==='string'?activeRun.status:'working';const started=Date.parse(activeRun.startedAt||activeRun.createdAt||'');respondingSince=Number.isFinite(started)?started:Date.now()}
    else{activeRunId=null;responseStatus=null;respondingSince=null}
    const streamCursor=source.cursor??source.streamCursor??source.lastEventId??(session&&session.cursor)??null;
    if(typeof streamCursor==='string'&&streamCursor){cursor=streamCursor;lastEventId=streamCursor}
    const expiry=source.expiresAt??session.expiresAt;if(typeof expiry==='string')expiresAt=expiry;
    if(sessionStatus==='paused_handoff')status.textContent='With support';
  }
  async function resumeSession(){
    if(!sessionId||!visitorToken)return false;
    if(expiresAt&&Number.isFinite(Date.parse(expiresAt))&&Date.parse(expiresAt)<=Date.now()){expireSession(false);return false}
    try{
      const data=await request('/sessions/'+encodeURIComponent(sessionId),{auth:true});
      applySession(data);save();return true;
    }catch(error){
      const kind=classifyError(error);
      if(kind==='expired'){expireSession(true);return false}
      if(kind==='unavailable'){markUnavailable(error);return false}
      throw error;
    }
  }
  async function sendPending(){
    if(!pending||sending||preview)return;
    if(!available||expired||limitReached)return;
    if(!sessionId||!visitorToken){try{await createSession()}catch(error){
      const kind=classifyError(error),message=errorMessage(error,kind);
      if(kind==='unavailable'){const rejected=pending?pending.body:'';pending=null;optimistic=null;input.value=rejected;sendFailure={body:rejected,message};save();markUnavailable(error);return}
      sendFailure={body:pending.body,message};save();controls();return
    }}
    const sentSessionId=sessionId,sentBody=pending.body,sentRequestId=pending.clientRequestId,sentBaseCount=messages.length;
    sending=true;sendFailure=null;optimistic={body:sentBody,clientRequestId:sentRequestId,accepted:false,baseCount:sentBaseCount};input.value='';save();renderLog();controls();
    try{
      let accepted;
      try{accepted=await request('/sessions/'+encodeURIComponent(sentSessionId)+'/messages',{method:'POST',auth:true,body:{text:sentBody,clientRequestId:sentRequestId}})}
      catch(error){
        const kind=classifyError(error);
        if(kind==='expired'){expireSession(true);return}
        if(kind==='unavailable'){
          const rejected=pending?pending.body:'',message=errorMessage(error,kind);
          pending=null;optimistic=null;input.value=rejected;sendFailure={body:rejected,message};save();markUnavailable(error);return;
        }
        const message=errorMessage(error,kind);
        if(kind==='limit'){input.value=pending.body;pending=null;optimistic=null;limitReached=true;status.textContent=message;save();return}
        const statusCode=Number(error&&error.status)||0;
        const permanent=[400,403,409,413,422].includes(statusCode);
        if(permanent){input.value=pending.body;pending=null;optimistic=null;sendFailure={body:input.value,message};save();}
        else{sendFailure={body:pending.body,message};save();}
        return;
      }
      const messageId=typeof accepted.messageId==='string'?accepted.messageId:accepted.message&&typeof accepted.message.id==='string'?accepted.message.id:null;
      const acceptedRunId=typeof accepted.runId==='string'?accepted.runId:null;
      if(sessionId!==sentSessionId)return;
      const acceptedOpt={body:sentBody,clientRequestId:sentRequestId,accepted:true,baseCount:sentBaseCount,messageId:messageId||undefined,runId:acceptedRunId||undefined};
      pending=null;
      if(optimisticInMessages(acceptedOpt)){optimistic=null}
      else if(messageId){const insertAt=Math.min(sentBaseCount,messages.length);messages.splice(insertAt,0,{id:messageId,authorKind:'visitor',displayKind:'visitor',body:sentBody});optimistic=null}
      else{optimistic=acceptedOpt}
      if(!acceptedRunId||!terminalRunIds.has(acceptedRunId)){activeRunId=acceptedRunId||activeRunId;responseStatus='working';respondingSince=Date.now();}
      sendFailure=null;save();renderLog();controls();startStream();
    }finally{sending=false;controls();if(!pending&&panelOpen&&!input.disabled)input.focus()}
  }
  async function startNewChat(preserveInput){
    if(changing||sending)return;
    if(!available){return}
    if(preview){
      messages=(preview.messages||[]).map(normalizeMessage);previewCounter=messages.length;streaming=null;optimistic=null;pending=null;sendFailure=null;expired=false;limitReached=false;ready=true;status.textContent='';if(!preserveInput)input.value='';renderLog();controls();return;
    }
    changing=true;stopStream();
    const kept=preserveInput?input.value:'';
    sessionId=null;visitorToken=null;expiresAt=null;cursor=null;lastEventId=null;seenIds=new Set();seenOrder=[];
    pending=null;optimistic=null;streaming=null;sendFailure=null;messages=[];retainedCompleted=[];terminalRunIds=new Set();activeRunId=null;responseStatus=null;respondingSince=null;expired=false;limitReached=false;ready=false;sessionStatus='active';clearStored();status.textContent='';input.value=kept;
    renderLog();controls();
    try{await createSession();await loadHistory();startStream();}
    catch(error){const kind=classifyError(error);if(kind==='unavailable'){markUnavailable(error);return}if(kind==='expired'){expireSession(true);return}status.textContent=errorMessage(error,kind);ready=false}
    finally{changing=false;controls()}
  }
  async function connect(){
    if(preview){messages=(preview.messages||[]).map(normalizeMessage);previewCounter=messages.length;ready=true;available=true;expired=false;limitReached=false;applyAppearance(preview.appearance);renderLog();controls();if(preview.open){panel.hidden=false;toggle.hidden=true;toggle.setAttribute('aria-expanded','true')}return}
    loading=true;controls();
    try{
      try{await fetchConfig()}catch(error){const kind=classifyError(error);if(kind==='unavailable'||kind==='expired'||Number(error&&error.status)===404){markUnavailable(error);return}throw error}
      if(!available)return;
      if(expired){renderLog();controls();return}
      if(visitorToken&&sessionId){
        const resumed=await resumeSession();
        if(!resumed)return;
        await loadHistory();
        ready=true;
        startStream();
      }else{
        try{await createSession()}catch(error){const kind=classifyError(error);if(kind==='unavailable'){markUnavailable(error);return}throw error}
        await loadHistory();
        startStream();
      }
      if(pending)await sendPending();
    }catch(error){
      const kind=classifyError(error);
      if(kind==='expired'){expireSession(true);return}
      if(kind==='unavailable'){markUnavailable(error);return}
      status.textContent=errorMessage(error,kind);
      ready=false;
    }finally{loading=false;controls();if(panelOpen&&ready&&!input.disabled&&!preview)input.focus()}
  }
  async function openPanel(){
    if(opening)return;opening=true;panel.hidden=false;toggle.hidden=true;toggle.setAttribute('aria-expanded','true');panelOpen=true;controls();
    try{if(preview){await connect()}else{await connect();if(ready)startStream()}if(panelOpen&&ready&&!input.disabled)input.focus()}
    finally{opening=false}
  }
  function closePanel(){
    panel.hidden=true;panel.dataset.expanded='false';expand.setAttribute('aria-label','Expand chat');expand.setAttribute('aria-pressed','false');icon(expand,'expand');toggle.hidden=false;toggle.setAttribute('aria-expanded','false');panelOpen=false;stopStream();toggle.focus();
  }
  function submitForm(){
    if(preview){
      const text=input.value.trim();if(!text||sending)return;
      previewCounter++;messages.push({id:'preview-visitor-'+previewCounter,authorKind:'visitor',displayKind:'visitor',body:text});input.value='';
      previewCounter++;messages.push({id:'preview-assistant-'+previewCounter,authorKind:'assistant',displayKind:'assistant',body:'This is a preview response. Connect this widget to chat with the live assistant.'});
      renderLog();controls();return;
    }
    if(!canSend())return;
    const text=input.value.trim();if(!text)return;
    pending={body:text,clientRequestId:(typeof crypto!=='undefined'&&typeof crypto.randomUUID==='function'?crypto.randomUUID():'req-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2))};
    sendFailure=null;save();void sendPending();
  }
  expand.onclick=()=>{const expanded=panel.dataset.expanded!=='true';panel.dataset.expanded=String(expanded);expand.setAttribute('aria-label',expanded?'Collapse chat':'Expand chat');expand.setAttribute('aria-pressed',String(expanded));icon(expand,expanded?'collapse':'expand')};
  panel.addEventListener('keydown',event=>{if(event.key==='Escape'&&!event.defaultPrevented){event.preventDefault();close.click()}});
  toggle.onclick=()=>void openPanel();
  close.onclick=closePanel;
  newChatButton.onclick=()=>void startNewChat(false);
  startNew.onclick=()=>void startNewChat(expired||limitReached);
  retry.onclick=()=>void sendPending();
  input.oninput=()=>{if(sendFailure){sendFailure.body=input.value;save()}};
  form.onsubmit=event=>{event.preventDefault();submitForm()};
  if(preview){
    window.addEventListener('message',event=>{
      if(event.source&&window.parent&&event.source!==window.parent)return;
      const data=event&&event.data;if(!data||typeof data!=='object')return;
      if(data.type==='agents-widget:preview'&&data.appearance&&typeof data.appearance==='object'){preview.appearance=Object.assign({},preview.appearance,data.appearance);applyAppearance(preview.appearance);renderLog();controls()}
      else if(data.type==='agents-widget:preview-reset'){preview.messages=(data.messages&&Array.isArray(data.messages)?data.messages:preview.messages).map(normalizeMessage);void startNewChat(true)}
    });
  }
  if(sendFailure&&sendFailure.body&&!pending)input.value=sendFailure.body;
  applyAppearance(appearance);controls();
  if(preview){void connect()}
  else{
    renderLog();controls();
    void fetchConfig().catch(()=>{});
  }
})();`;
}

/** Isolated appearance preview: same shell and Markdown renderer, no network or storage. */
export function websiteWidgetPreviewScript(
  appearance: Partial<WebsiteAppearance> = {},
  options: Omit<WebsiteWidgetPreviewOptions, "appearance"> = {},
): string {
  const parsed = websiteAppearanceSchema.parse(appearance ?? {});
  return websiteWidgetScript("preview", parsed, { preview: { ...options, appearance: parsed } });
}

/** Build the cacheable widget.js response asset with ETag and SWR cache headers. */
export function websiteWidgetAsset(
  publicKey: string,
  appearance: Partial<WebsiteAppearance> = {},
): WebsiteWidgetAsset {
  const key = normalizePublicKey(publicKey);
  const boot = websiteAppearanceSchema.parse(appearance);
  const body = websiteWidgetScript(key, boot);
  const etag = `"${createHash("sha256").update(body).digest("base64url")}"`;
  return {
    body,
    contentType: WEBSITE_WIDGET_CONTENT_TYPE,
    etag,
    cacheControl: WEBSITE_WIDGET_CACHE_CONTROL,
  };
}
