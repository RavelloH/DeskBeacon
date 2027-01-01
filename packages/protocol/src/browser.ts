import { z } from 'zod';

const id = z.string().trim().min(1).max(128);
const common = { deviceId:id, timeoutMs:z.number().int().min(100).max(150_000).optional() };
const session = { ...common, sessionId:id };
const page = { ...session, tabId:id };
const channel = z.enum(['msedge','chrome','chromium']).default('msedge');
const url = z.string().max(8192).url().refine(value=>{
  try{
    const parsed=new URL(value);
    return ['http:','https:'].includes(parsed.protocol)&&!parsed.username&&!parsed.password;
  }catch{return false;}
},{message:'Use an HTTP(S) URL without embedded credentials'});
const ref = z.string().regex(/^br-[a-f0-9-]{36}$/i);
const shortText = z.string().min(1).max(2048);
const filePath = z.string().min(1).max(4096).refine(path => !/[\x00-\x1f]/.test(path));
export const BROWSER_FILES_CAPABILITY = 'browser-files-v1';
export const BROWSER_TRUST_CAPABILITY = 'browser-trust-v1';

export const browserToolInputSchemas = {
  browser_status:z.object(common).strict(),
  browser_session:z.discriminatedUnion('action',[
    z.object({...common,action:z.literal('launch'),channel,mode:z.enum(['headless','headed']).default('headless'),
      profile:z.enum(['ephemeral','persistent']).default('ephemeral')}).strict(),
    z.object({...common,action:z.literal('attach'),channel,
      profileDirectory:z.string().regex(/^(Default|Profile [1-9]\d{0,5})$/).default('Default'),
      approval:z.enum(['manual','trusted']).optional()}).strict(),
    z.object({...common,action:z.literal('list')}).strict(),
    z.object({...session,action:z.literal('detach')}).strict(),
    z.object({...session,action:z.literal('close')}).strict(),
  ]),
  browser_tabs:z.discriminatedUnion('action',[
    z.object({...session,action:z.literal('list')}).strict(),
    z.object({...session,action:z.literal('new'),url:url.optional()}).strict(),
    z.object({...page,action:z.literal('select')}).strict(),
    z.object({...page,action:z.literal('close')}).strict(),
  ]),
  browser_navigate:z.discriminatedUnion('action',[
    z.object({...page,action:z.literal('goto'),url}).strict(),
    z.object({...page,action:z.literal('back')}).strict(),
    z.object({...page,action:z.literal('forward')}).strict(),
    z.object({...page,action:z.literal('reload')}).strict(),
  ]),
  browser_snapshot:z.object({...page,depth:z.number().int().min(1).max(30).default(12),
    maxChars:z.number().int().min(256).max(50000).default(12000)}).strict(),
  browser_find:z.object({...page,text:shortText,limit:z.number().int().min(1).max(50).default(15)}).strict(),
  browser_read:z.object({...page,ref,maxChars:z.number().int().min(64).max(12000).default(4000)}).strict(),
  browser_interact:z.discriminatedUnion('action',[
    z.object({...page,action:z.literal('click'),ref,button:z.enum(['left','right','middle']).default('left'),
      doubleClick:z.boolean().default(false)}).strict(),
    z.object({...page,action:z.literal('fill'),ref,text:z.string().max(16000)}).strict(),
    z.object({...page,action:z.literal('type'),ref,text:z.string().max(16000)}).strict(),
    z.object({...page,action:z.literal('press'),key:z.string().min(1).max(80)}).strict(),
    z.object({...page,action:z.literal('scroll'),deltaX:z.number().int().min(-4096).max(4096).default(0),
      deltaY:z.number().int().min(-4096).max(4096)}).strict(),
    z.object({...page,action:z.literal('select'),ref,values:z.array(z.string().max(512)).min(1).max(20)}).strict(),
    z.object({...page,action:z.literal('check'),ref,checked:z.boolean().default(true)}).strict(),
    z.object({...page,action:z.literal('hover'),ref}).strict(),
  ]),
  browser_evaluate:z.object({...page,expression:z.string().min(1).max(8192),
    maxChars:z.number().int().min(64).max(12000).default(4000)}).strict(),
  browser_wait:z.discriminatedUnion('condition',[
    z.object({...page,condition:z.literal('text'),text:shortText}).strict(),
    z.object({...page,condition:z.literal('text_gone'),text:shortText}).strict(),
    z.object({...page,condition:z.literal('delay'),milliseconds:z.number().int().min(1).max(30000)}).strict(),
  ]),
  browser_dialog:z.object({...page,accept:z.boolean(),promptText:z.string().max(1024).optional()})
    .strict().refine(input=>input.accept||input.promptText===undefined,'promptText is only used for accept'),
  browser_screenshot:z.object({...page,format:z.enum(['png','jpeg']).default('jpeg'),
    maxWidth:z.number().int().min(240).max(1920).default(1280),
    maxHeight:z.number().int().min(160).max(1080).default(720)}).strict(),
  browser_files:z.discriminatedUnion('action', [
    z.strictObject({...page,action:z.literal('upload'),ref,path:filePath}),
    z.strictObject({...page,action:z.literal('list_downloads')}),
    z.strictObject({...page,action:z.literal('save_download'),downloadId:z.uuid(),targetPath:filePath,
      overwrite:z.boolean().default(false),sha256:z.string().regex(/^[a-fA-F0-9]{64}$/).toLowerCase().optional()}),
  ]),
} as const;
