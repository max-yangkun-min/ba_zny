import {createHash} from 'node:crypto';
import type {Engine} from './engine.js';
import type {PushPayload} from './push.js';
import {toInboundEvent, type InboundEvent, type PersonalMessageSource} from './event-payload.js';
import {convertPersonalMessage,recordPersonalConversionFailure} from './feishu-message-provider.js';
import {pushEventData,pushProjectionFits} from './push-delivery.js';

interface Block { content:string; source?:PersonalMessageSource }
function sourceHeader(source:PersonalMessageSource):string {
 return `[${source.chatType==='p2p'?'私聊':'群'} ${source.chatName || source.chatId || '未知会话'}] ${source.senderName || source.senderId || '未知发送者'}（消息 ${source.messageId}）：`;
}
function digestBlocks(item:PushPayload):Block[] {
 // Summary text can contain quoted headers for other real message IDs.
 // Only per-item structured fields can establish a message's source.
 return (item.items ?? []).map(entry=>{
  const source={messageId:entry.message_id,chatId:entry.chat_id,senderId:entry.sender_id,chatType:entry.chat_type,
   chatName:entry.chat_name,senderName:entry.sender_name};
  return {content:sourceHeader(source)+(entry.content ?? ''),source};
 });
}
function fits(source:string,event:InboundEvent) {return pushProjectionFits(source,[pushEventData(source,event)])}
function errors(event:InboundEvent,code:string) {return {...event,conversionErrors:[...(event.conversionErrors ?? []),code]}}

/** All reads finish before the durable ACK. Keep original source-labelled blocks
 * independently of conversion so no failed read can erase SW's provenance. */
export async function personalPushEvents(engine:Engine,owner:string,item:PushPayload):Promise<InboundEvent[]> {
 const original={...toInboundEvent(item)!,eventUid:`push:${JSON.stringify([owner,item.source,item.message_id])}`};
 const blocks=item.type==='message.personal_digest' && item.items?.length ? digestBlocks(item) : [{content:item.content}];
 const sources=blocks.flatMap(block=>block.source ? [block.source] : []);
 const fallback={...original,...(sources.length ? {personalMessages:sources} : {})};
 const scope={connection_id:item.connection_id!,app_id:item.app_id!};
 let converted:InboundEvent;
 if(item.type==='message.personal_digest' && item.items?.length) {
  const results=await Promise.all(item.items.map(async(entry,i)=>{
   const result=entry.reference_scope && (entry.reference_scope.connection_id!==scope.connection_id || entry.reference_scope.app_id!==scope.app_id)
    ? {content:entry.content ?? '',conversionErrors:['REFERENCE_SCOPE_MISMATCH']}
    : await convertPersonalMessage(engine,owner,{...entry,reference_scope:scope});
   const block=blocks[i];
   const source=block.source!;
   return {content:sourceHeader(source)+result.content,conversionErrors:result.conversionErrors.map(error=>({messageId:entry.message_id,error}))};
  }));
  converted={...fallback,content:results.map(result=>result.content).join('\n\n'),conversionErrors:[...(item.conversionErrors ?? []),...results.flatMap(result=>result.conversionErrors)]};
 } else {
  const result=await convertPersonalMessage(engine,owner,{...item,reference_scope:scope});
  converted={...fallback,...result};
 }
 if(fits(item.source,converted))return [converted];
 recordPersonalConversionFailure(['oversized']);
 const plain=errors({...fallback,conversionErrors:converted.conversionErrors},'CONVERTED_CONTEXT_TOO_LARGE');
 if(fits(item.source,plain))return [plain];
 if (!plain.content && !blocks.some(block => block.content)) {
  if (pushProjectionFits(item.source,[pushEventData(item.source,plain)],true)) return [plain];
  throw new Error('PERSONAL_CONTEXT_METADATA_TOO_LARGE');
 }
 // SW text can itself exceed the final request budget. Split at Unicode
 // boundaries; each piece keeps its message sources and the original identity.
 // Keep the unparsed summary as text and each structured item as its own
 // block. Never assign summary spans to sources by inspecting body headers.
 const originalBlocks:Block[]=item.items?.length ? [{content:original.content},...blocks] : blocks;
 const pieces:InboundEvent[]=[];
 const key=createHash('sha256').update(JSON.stringify([item.source,item.message_id])).digest('hex').slice(0,24);
 for(const block of originalBlocks) {
  if(!block.content)continue;
  const characters=Array.from(block.content);
  let offset=0;
  do {
   const index=pieces.length;
   const candidate=(end:number):InboundEvent=>{
    const messageId=index ? `${item.message_id.slice(0,140)}:part:${key}:${index}` : item.message_id;
    return {...plain,content:characters.slice(offset,end).join(''),messageId,eventUid:`push:${JSON.stringify([owner,item.source,messageId])}`,
      personalMessages:block.source ? [block.source] : undefined,fragment:{messageId:item.message_id,index,total:999999}};
   };
   const complete=candidate(characters.length);
   if(fits(item.source,complete)){pieces.push(complete);offset=characters.length;continue;}
   let low=offset+1;
   let high=characters.length;
   let best=offset;
   while(low<=high){const middle=Math.floor((low+high)/2);if(fits(item.source,candidate(middle))){best=middle;low=middle+1}else high=middle-1}
   if(best===offset)throw new Error('PERSONAL_CONTEXT_METADATA_TOO_LARGE');
   pieces.push(candidate(best));offset=best;
  }while(offset<characters.length);
 }
 for(const piece of pieces)piece.fragment!.total=pieces.length;
 return pieces;
}
