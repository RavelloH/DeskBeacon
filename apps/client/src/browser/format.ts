import type { CallToolResult } from '@modelcontextprotocol/client';
import { browserError } from './provider.js';

export type ProviderTab={index:number;current:boolean;title:string;url:string};
export const browserTabLimit=32;
export function section(result:CallToolResult,title:RegExp):string{
 const text=result.content.filter(block=>block.type==='text').map(block=>block.text).join('\n');
 const parts=text.replaceAll('\r\n','\n').split(/^### /m).slice(1);
 for(const part of parts){
  const end=part.indexOf('\n');
  if(end>=0&&title.test(part.slice(0,end).trim()))return part.slice(end+1).trim();
 }
 return '';
}
export function tabsFromProvider(result:CallToolResult):ProviderTab[]{
 const listing=section(result,/^Result$/);
 if(listing.startsWith('No open tabs.'))return [];
 const rows=listing.split('\n').filter(Boolean).map((line,index)=>{
  const match=/^- (\d+):(\s+\(current\))? \[(.*)\]\((.*)\)(?: \[crashed\])?$/.exec(line);
  if(!match||Number(match[1])!==index||line.endsWith(' [crashed]'))
    throw browserError('BROWSER_RESULT_INVALID','Playwright did not return the expected live tab list');
  return {index,current:Boolean(match[2]),title:match[3]!,url:match[4]!};
 });
 if(rows.length===0||rows.length>browserTabLimit||rows.filter(row=>row.current).length!==1)
  throw browserError('BROWSER_RESULT_INVALID','Could not establish the current tab in the Playwright session');
 return rows;
}
export function jsonResult(result:CallToolResult):unknown{
 const text=section(result,/^Result$/).replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g,'');
 if(!text)return null;
 try{return JSON.parse(text);}catch{return text;}
}
export function boundedText(value:string,maxBytes:number):{text:string;truncated:boolean}{
 const bytes=Buffer.from(value);
 if(bytes.length<=maxBytes)return {text:value,truncated:false};
 let end=maxBytes;
 while((bytes[end]!&0xc0)===0x80)end--;
 return {text:bytes.subarray(0,end).toString('utf8'),truncated:true};
}
