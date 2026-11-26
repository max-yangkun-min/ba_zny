import {parseAsync, renderDocument} from 'docx-preview';

let seq=0,file=null,model=null,documentReady=false,busy=false,dirty=false,pendingReload=false,filter=null,active=null,expanded=null,savedRevision=null;
const accepted=new Set(),ignored=new Set(),originalFindings=new Map();
const pending=new Map(),edited=new Map(),$=id=>document.getElementById(id);
const plainTextEditing=(()=>{try{const node=document.createElement('div');node.contentEditable='plaintext-only';return node.contentEditable==='plaintext-only'}catch{return false}})();
const categories=['错别字','用词','标点','语病','数字日期','规范表述'];
function tone(f){return f.category==='标点'?['#9670ca','#f4effb']:f.category==='数字日期'?['#5189c9','#eef5fc']:f.category==='规范表述'?['#d49b3b','#fff7e8']:['#d76b83','#fcf0f3']}
function decorate(node,f){const [color,wash]=tone(f);node.style.setProperty('--tone',color);node.style.setProperty('--wash',wash)}
function status(text){$('status').textContent=text;$('status').className=dirty?'unsaved':''}
function saveFailure(error){if(/请保留当前修改/.test(error?.message||''))return '文件已被更新，请保留当前修改，再重新加载后编辑';return /409|conflict|文件.*(?:更新|修改)|另存为.*副本/i.test(error?.message||'')?'文件已被更新，你的修改已另存为副本，请重新加载后再编辑':'保存没有成功，请稍后重试'}
function request(method,params){return new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});parent.postMessage({jsonrpc:'2.0',id,method,params},'*')})}
function notify(method,params){parent.postMessage({jsonrpc:'2.0',method,params},'*')}
function canEdit(){return documentReady && !busy}
function buttons(){
 const writable=canEdit();
 $('proof').disabled=!writable;$('reload').disabled=busy||!file;$('save').disabled=!writable||!dirty;
 document.querySelectorAll('.proof-paragraph').forEach(p=>p.contentEditable=!writable?'false':plainTextEditing?'plaintext-only':'true');
 document.querySelectorAll('[data-resolve]').forEach(b=>b.disabled=!writable);
}
async function call(name,args,mode){const params={name,arguments:args};if(mode)params._meta={'cn.com.bladeai.agent/file':mode};const result=await request('tools/call',params);if(result.isError)throw new Error(result.content?.[0]?.text||'操作失败');if(mode==='save')savedRevision=result._meta?.['cn.com.bladeai.agent/saved-file']?.revision||null;return result.structuredContent||JSON.parse(result.content.find(c=>c.type==='text').text)}
function findings(){return model?model.paragraphs.flatMap(p=>p.findings||[]):[]}
function visible(f){return !filter||f[filter.key]===filter.value}
function closePopover(){ $('popover').hidden=true }
function highlight(id,scroll=false){active=id;document.querySelectorAll('mark,.card').forEach(n=>n.classList.toggle('active',n.dataset.id===id));if(scroll){const card=[...document.querySelectorAll('.card')].find(n=>n.dataset.id===id);card?.scrollIntoView({block:'nearest',behavior:'smooth'})}}
function showPopover(mark,f){if(!visible(f)){filter=null;renderSidebar()}highlight(f.id,true);const pop=$('popover');pop.replaceChildren();if(f.action==='check'){const reason=document.createElement('div');reason.className='reason';reason.textContent=f.reason;pop.append(reason)}else{const accept=document.createElement('button');accept.textContent=f.action==='delete'?'删除':'替换为：'+f.suggestion;accept.dataset.resolve='accept';accept.disabled=!canEdit();accept.onclick=()=>resolveFinding(f.id,true);pop.append(accept)}const ignore=document.createElement('button');ignore.className='ignore';ignore.dataset.resolve='ignore';ignore.textContent='忽略该处建议';ignore.disabled=!canEdit();ignore.onclick=()=>resolveFinding(f.id,false);pop.append(ignore);pop.hidden=false;const r=mark.getBoundingClientRect();pop.style.left=Math.max(8,Math.min(r.left,window.innerWidth-276))+'px';pop.style.top=Math.max(8,Math.min(r.bottom+8,window.innerHeight-pop.offsetHeight-8))+'px'}
async function previewBytes(next){
 const args={document_id:next.document_id,paragraphs:next.paragraphs.map(p=>({text:p.text}))};
 let result=next.preview||await call('preview_document',args), chunks=[Uint8Array.from(atob(result.data),c=>c.charCodeAt(0))],offset=chunks[0].length;
 while(offset<result.size){result=await call('preview_document',{document_id:next.document_id,offset});const bytes=Uint8Array.from(atob(result.data),c=>c.charCodeAt(0));if(!bytes.length)throw new Error('预览读取失败');chunks.push(bytes);offset+=bytes.length}
 return new Blob(chunks,{type:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'});
}
function paragraphText(node){
 let result='';
 function walk(n){if(n.nodeType===3){result+=n.textContent;return}if(n.nodeName==='BR'){result+='\n';return}if(n.classList?.contains('docx-tab-stop')){result+='\t';return}for(const c of n.childNodes)walk(c)}
 walk(node);return result;
}
function annotate(node, paragraph){
 const tokens=[];let offset=0;
 function collect(n){if(n.nodeType===3){const length=Array.from(n.textContent).length;tokens.push({text:n,start:offset,end:offset+length});offset+=length;return}if(n.nodeName==='BR'||n.classList?.contains('docx-tab-stop')){offset++;return}for(const child of n.childNodes)collect(child)}
 collect(node);
 for(const token of tokens){
  // Split the original text once at all endpoints. A shared slice belongs to
  // every suggestion covering it, including crossing and identical ranges.
  const edges=[];
  for(const finding of paragraph.findings){
   const start=Math.max(token.start,finding.start),end=Math.min(token.end,finding.end);
   if(start<end)edges.push({offset:start,finding,add:true},{offset:end,finding,add:false});
  }
  if(!edges.length)continue;
  edges.sort((left,right)=>left.offset-right.offset);
  const chars=Array.from(token.text.textContent),fragment=document.createDocumentFragment(),activeFindings=new Set();
  let cursor=token.start;
  function appendUntil(end){
   if(cursor===end)return;
   let part=document.createTextNode(chars.slice(cursor-token.start,end-token.start).join(''));
   for(const finding of activeFindings){
    const mark=document.createElement('mark');
    mark.dataset.id=finding.id;mark.className=finding.confidence==='低'?'low':'';
    decorate(mark,finding);mark.append(part);
    mark.onmouseenter=()=>showPopover(mark,finding);
    mark.onclick=event=>{event.stopPropagation();showPopover(mark,finding)};
    part=mark;
   }
   fragment.append(part);cursor=end;
  }
  for(const edge of edges){
   appendUntil(edge.offset);
   if(edge.add)activeFindings.add(edge.finding);else activeFindings.delete(edge.finding);
  }
  appendUntil(token.end);
  token.text.replaceWith(fragment);
 }
}
function fitPage(){
 const doc=$('document'),page=doc.querySelector('section.docx');if(!page)return;
 const layout=$('page-layout'),mode=$('zoom').value||'fit',width=document.querySelector('.paper-wrap').clientWidth-32,naturalWidth=Math.max(page.offsetWidth+32,doc.offsetWidth);
 const scale=mode==='fit'?Math.min(1,Math.max(.1,width/naturalWidth)):Number(mode);
 doc.style.transform='scale('+scale+')';doc.style.transformOrigin='top left';
 layout.style.width=naturalWidth*scale+'px';layout.style.height=doc.offsetHeight*scale+'px';
}
let fitFrame=0;function scheduleFit(){cancelAnimationFrame(fitFrame);fitFrame=requestAnimationFrame(fitPage)}
$('zoom').onchange=fitPage;window.addEventListener('resize',scheduleFit);
if(typeof ResizeObserver!=='undefined')new ResizeObserver(scheduleFit).observe(document.querySelector('.paper-wrap'));
async function render(next=model){
 closePopover();const body=document.createElement('div'),options={className:'docx',inWrapper:true,ignoreWidth:false,ignoreHeight:false,ignoreFonts:false,breakPages:true,ignoreLastRenderedPageBreak:true,experimental:false,trimXmlDeclaration:true,useBase64URL:true,renderChanges:false,renderHeaders:true,renderFooters:true,renderFootnotes:true,renderEndnotes:true,renderComments:false,renderAltChunks:false};
 const doc=await parseAsync(await previewBytes(next),options);let index=0;
 function tag(node){if(node.type==='paragraph'){node.className=(node.className||'')+' proof-p-'+index++;}for(const child of node.children||[])tag(child)}
 tag(doc.documentPart.body);
 await renderDocument(doc,body,undefined,options);
 body.querySelectorAll('img').forEach(img=>img.draggable=false);
 next.paragraphs.forEach((p,index)=>{
  const nodes=body.querySelectorAll('.proof-p-'+index);if(nodes.length!==1)return;const node=nodes[0];
  // Never bind an edit to a different source paragraph (e.g. unsupported text boxes).
  if(paragraphText(node)!==p.text)return;
  node.classList.add('proof-paragraph');node.dataset.paragraph=index;node.setAttribute('role','textbox');node.setAttribute('aria-label','第'+(index+1)+'段');node.setAttribute('aria-multiline','true');annotate(node,p);
  node.onpaste=event=>{event.preventDefault();if(!canEdit())return;document.execCommand('insertText',false,event.clipboardData.getData('text/plain'))};node.onkeydown=event=>{if((event.ctrlKey||event.metaKey)&&['b','i','u'].includes(event.key.toLowerCase()))event.preventDefault()};node.onbeforeinput=event=>{if(!canEdit()){event.preventDefault();return}if(event.inputType?.startsWith('format'))event.preventDefault();if(event.inputType==='insertParagraph'){event.preventDefault();document.execCommand('insertLineBreak')}};node.oninput=()=>{if(!canEdit())return;const p=model.paragraphs[index];delete model.preview;p.text=paragraphText(node);p.findings=[];edited.set(index,p.text);node.querySelectorAll('mark').forEach(m=>m.replaceWith(document.createTextNode(m.textContent)));dirty=true;closePopover();renderSidebar();status('有未保存的修改');buttons()};
 });
 $('document').replaceChildren(...body.childNodes);model=next;
 fitPage();renderSidebar();buttons();
}
function setFilter(key,value){filter=filter?.key===key&&filter.value===value?null:{key,value};expanded=null;closePopover();renderSidebar()}
function renderSidebar(){const all=findings();$('total').textContent=all.length;$('all').classList.toggle('selected',!filter);$('all').setAttribute('aria-pressed',String(!filter));for(const [target,key,values] of [['confidence','confidence',['高','中','低']],['categories','category',categories]]){const container=$(target);container.replaceChildren();for(const value of values){if(key==='category'&&!(model.summary?.category?.[value])&&filter?.value!==value)continue;const b=document.createElement('button');b.className='filter';const selected=filter?.key===key&&filter.value===value;b.classList.toggle('selected',selected);b.setAttribute('aria-pressed',String(selected));b.textContent=(key==='confidence'?value+'可信度':value)+' ';const count=document.createElement('b');count.textContent=all.filter(f=>f[key]===value).length;b.append(count);b.onclick=()=>setFilter(key,value);container.append(b)}}const list=$('findings');list.replaceChildren();const shown=all.filter(visible);if(!shown.length){const empty=document.createElement('div');empty.className='empty';const strong=document.createElement('strong');strong.textContent=all.length?'该筛选下暂无建议':'暂无校对建议';empty.append(strong,document.createTextNode(all.length?'选择其他类别或查看全部提示。':'在对话中让智能体“校对这份文件”即可开始。'));list.append(empty)}for(const f of shown){const card=document.createElement('div');card.className='card';card.dataset.id=f.id;card.tabIndex=0;card.setAttribute('role','button');card.setAttribute('aria-expanded',String(expanded===f.id));decorate(card,f);const line=document.createElement('div');line.className='card-line';const original=document.createElement('span');original.className='original';original.textContent=f.original;const arrow=document.createElement('span');arrow.className='arrow';arrow.textContent=f.action==='check'?'·':'›';const suggestion=document.createElement('span');suggestion.className='suggestion'+(f.action==='delete'?' delete':'');suggestion.textContent=f.action==='check'?'需人工核实':f.action==='delete'?'删除':f.suggestion;line.append(original,arrow,suggestion);const meta=document.createElement('div');meta.className='meta';meta.textContent=f.category+' · '+f.confidence+'可信度';card.append(line,meta);if(expanded===f.id){const detail=document.createElement('div');detail.className='detail';detail.textContent=f.reason;const actions=document.createElement('div');actions.className='card-actions';for(const accept of f.action==='check'?[false]:[true,false]){const b=document.createElement('button');b.textContent=accept?'采纳':'忽略';b.dataset.resolve=accept?'accept':'ignore';b.disabled=!canEdit();b.onclick=e=>{e.stopPropagation();resolveFinding(f.id,accept)};actions.append(b)}detail.append(actions);card.append(detail)}card.onmouseenter=()=>highlight(f.id);card.onmouseleave=()=>highlight(null);const toggle=()=>{expanded=expanded===f.id?null:f.id;renderSidebar();highlight(f.id);const mark=[...document.querySelectorAll('mark')].find(n=>n.dataset.id===f.id);mark?.scrollIntoView({block:'nearest',behavior:'smooth'});[...document.querySelectorAll('.card')].find(n=>n.dataset.id===f.id)?.focus({preventScroll:true})};card.onclick=toggle;card.onkeydown=e=>{if(e.target===card&&(e.key==='Enter'||e.key===' ')){e.preventDefault();toggle()}};list.append(card)}highlight(active)}
async function resolveFinding(id,accept){
 if(!canEdit())return;const f=findings().find(f=>f.id===id);if(!f)return;
 const p=model.paragraphs[f.paragraph],node=$('document').querySelector('.proof-p-'+f.paragraph);
 if(!node||paragraphText(node)!==p.text){status('该段版式暂不支持直接处理，请在正文中修改后保存');return}
 if(accept&&f.action==='check'){status('这条建议需要人工核实，可以忽略或直接编辑正文');return}
 const original=originalFindings.get(id);
 if(accept&&[...accepted].some(key=>{const other=originalFindings.get(key);return other.paragraph===original.paragraph&&other.start<original.end&&original.start<other.end})){status('该建议与刚采纳的内容重叠，请先保存后再处理');return}
 if(accept){
  const marks=[...node.querySelectorAll('mark')].filter(mark=>mark.dataset.id===id);
  if(!marks.length){status('请重新加载文件后处理这条建议');return}
  if(marks.reduce((n,mark)=>n+Array.from(mark.textContent).length,0)!==f.end-f.start){status('该处包含特殊排版，请直接编辑正文后保存');return}
  let replacement=Array.from(f.suggestion);marks.forEach((mark,index)=>{const count=index===marks.length-1?replacement.length:Math.min(Array.from(mark.textContent).length,replacement.length);mark.textContent=replacement.splice(0,count).join('')});
  const chars=Array.from(p.text),delta=Array.from(f.suggestion).length-(f.end-f.start);
  p.text=chars.slice(0,f.start).join('')+f.suggestion+chars.slice(f.end).join('');
  // Keep overlapping suggestions visible, but require a save before resolving
  // them so the Word backend can recalculate their anchors.
  for(const other of p.findings){if(other.id===id)continue;if(other.start>=f.end){other.start+=delta;other.end+=delta}else if(other.end>f.start){other.start=Math.min(other.start,f.start);other.end=Math.max(other.start,other.end+delta)}}
  accepted.add(id);
 }else ignored.add(id);
 p.findings=p.findings.filter(other=>other.id!==id);delete model.preview;
 node.querySelectorAll('mark').forEach(mark=>mark.replaceWith(...mark.childNodes));annotate(node,p);
 const all=findings();model.summary={category:Object.fromEntries(categories.map(category=>[category,all.filter(f=>f.category===category).length]))};
 dirty=true;expanded=null;closePopover();renderSidebar();buttons();status('有未保存的修改');
}
function observedRevision(){
 const ownSave=savedRevision!==null&&file.revision===savedRevision;
 savedRevision=null;
 if(!ownSave)reloadChanged();
}
function flushReload(){if(pendingReload){pendingReload=false;observedRevision()}}
function reloadChanged(){$('reload').classList.add('visible');if(busy){pendingReload=true;return}if(dirty){status('文件已被更新，点击重新加载会放弃未保存的修改');return}load()}
async function load(){
 busy=true;documentReady=false;buttons();status('正在读取文件…');
 try{
  const next=await call('load_document',{},'read');
  await render(next);
  dirty=!!next.dirty;edited.clear();accepted.clear();ignored.clear();originalFindings.clear();
  for(const f of findings())originalFindings.set(f.id,{...f});
  filter=null;expanded=null;renderSidebar();documentReady=true;
  notify('ui/notifications/size-changed',{height:760});
  status(dirty?'有未保存的修改':'已加载 · 可直接编辑正文，点击标注查看建议');$('reload').classList.remove('visible');
 }catch(e){status('读取没有成功，请稍后重试');$('reload').classList.add('visible')}
 finally{busy=false;buttons();flushReload()}
}
async function save(){if(!canEdit()||!dirty)return;busy=true;buttons();closePopover();status('正在保存…');try{const saved=await call('save_document',{document_id:model.document_id,paragraphs:model.paragraphs.map(p=>({text:p.text})),accept:[...accepted],ignore:[...ignored],include_preview:edited.size>0},'save');if(saved.document)model=saved.document;if(edited.size){model.preview=saved.preview;await render()}else if(saved.document){for(const p of model.paragraphs){const index=model.paragraphs.indexOf(p),node=$('document').querySelector('.proof-p-'+index);if(node&&paragraphText(node)===p.text){node.querySelectorAll('mark').forEach(mark=>mark.replaceWith(...mark.childNodes));annotate(node,p)}}renderSidebar()}originalFindings.clear();for(const f of findings())originalFindings.set(f.id,{...f});dirty=false;edited.clear();accepted.clear();ignored.clear();status('已保存')}catch(e){status(saveFailure(e))}finally{busy=false;buttons();flushReload()}}
$('all').onclick=()=>{filter=null;renderSidebar()};$('save').onclick=save;$('reload').onclick=()=>{if(!documentReady||!dirty){load();return}$('reload-choice').hidden=false;$('keep-draft').focus()};
$('keep-draft').onclick=()=>{$('reload-choice').hidden=true;$('reload').focus()};
$('discard-draft').onclick=()=>{$('reload-choice').hidden=true;load()};
$('proof').onclick=async()=>{if(!canEdit())return;if(dirty){status('请先保存修改，再重新校对');return}busy=true;buttons();try{await request('ui/message',{role:'user',content:[{type:'text',text:`请用公文校对技能重新校对文件 ${file.path}`}]});status('校对请求已放入对话输入框，请发送；完成后这里会重新加载')}catch(e){status('校对请求没有提交成功，请稍后重试')}finally{busy=false;buttons();flushReload()}};
document.addEventListener('keydown',e=>{if(e.key==='Escape')closePopover()});document.addEventListener('click',e=>{if(!e.target.closest('mark,#popover'))closePopover()});window.addEventListener('resize',closePopover);document.querySelector('.paper-wrap').addEventListener('scroll',closePopover);
window.addEventListener('message',event=>{if(event.source!==parent)return;const m=event.data;if(!m||m.jsonrpc!=='2.0')return;if(pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);return}if(m.method==='ui/notifications/tool-input'){const next=m.params?.arguments?.file;if(next&&(!file||next.path!==file.path||next.revision!==file.revision)){file=next;$('title').textContent=next.name;if(busy)pendingReload=true;else observedRevision()}}if(m.id!==undefined&&m.method)parent.postMessage({jsonrpc:'2.0',id:m.id,result:{}},'*')});
request('ui/initialize',{protocolVersion:'2026-01-26',appInfo:{name:'official-doc-proofread',version:'0.2.3'},appCapabilities:{}}).then(()=>{notify('ui/notifications/initialized',{})}).catch(()=>status('打开没有成功，请关闭后重新打开'));
