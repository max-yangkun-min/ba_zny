import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkLayout,
  moveLayout,
  visibleLayoutInstances,
  walkLayout,
  type LayoutNode,
} from "../shared/mod-layout.js";
import { modConfig } from "../shared/mod.js";
import { Store } from "../server/store.js";
import { TEST_BA_URL } from "./support.js";

test("nested layouts validate references and project each stack, hidden pane and window", () => {
  const a = randomUUID();
  const b = randomUUID();
  const c = randomUUID();
  const tree: LayoutNode = {
    id: "root",
    type: "row",
    children: [
      { id: "chat", type: "block", content: { host: "chat" } },
      {
        id: "right",
        type: "column",
        children: [
          {
            id: "tabs",
            type: "stack",
            active: "B",
            children: [
              { id: "A", type: "block", content: { instance: a } },
              { id: "B", type: "block", content: { instance: b } },
            ],
          },
          { id: "C", type: "block", content: { instance: c }, hidden: true },
        ],
      },
    ],
  };
  checkLayout(tree, [a, b, c]);
  assert.deepEqual(visibleLayoutInstances(tree), [b]);
  const hiddenActive = JSON.parse(JSON.stringify(tree)) as LayoutNode;
  hiddenActive.children![1].children![0].children![1].hidden = true;
  assert.deepEqual(visibleLayoutInstances(hiddenActive), [a]);
  assert.throws(
    () =>
      checkLayout(
        {
          ...tree,
          children: [
            ...tree.children!,
            { id: "duplicate", type: "block", content: { host: "input" } },
          ],
        },
        [a, b, c],
      ),
    /重复/,
  );
  assert.throws(
    () =>
      checkLayout(
        {
          ...tree,
          windows: [
            {
              id: "w",
              kind: "window",
              node: { id: "x", type: "block", content: { instance: b } },
            },
          ],
        },
        [a, b, c],
      ),
    /重复/,
  );
  const moved = moveLayout(tree, "B", "chat", "left");
  checkLayout(moved, [a, b, c]);
  const found: string[] = [];
  walkLayout(moved, (n) => found.push(n.id));
  assert.equal(new Set(found).size, found.length);
  assert.ok(found.includes("B"));
  assert.ok(found.includes("chat"));
  const swapped = moveLayout(tree, "A", "C", "center");
  checkLayout(swapped, [a, b, c]);
  assert.deepEqual(moveLayout(tree, "right", "B", "left"), tree);
  assert.equal(
    modConfig.safeParse({
      name: "bad",
      theme: "light",
      instances: [],
      layout: { id: "bad", type: "block", content: { instance: a } },
    }).success,
    false,
  );
});
test("layout preferences and cloning keep source identity and restore definitions without losing data", () => {
  const dir = mkdtempSync(join(tmpdir(), "pa-layout-"));
  const store = new Store(dir, { baUrl: TEST_BA_URL });
  try {
    store.saveUser({ id: "u", name: "User", avatar: null }, "token");
    const id = randomUUID();
    const layout: LayoutNode = {
      id: "root",
      type: "column",
      children: [
        { id: "notes", type: "block", content: { instance: id } },
        { id: "input", type: "block", content: { host: "input" } },
      ],
    };
    const mod = store.mods.create("u", {
      name: "Layout",
      theme: "light",
      layout,
      instances: [
        { id, component: "notes", version: 1, title: "Notes", config: {} },
      ],
    });
    const changed = moveLayout(layout, "input", "notes", "left");
    store.mods.savePreferences("u", mod.id, 0, {
      ...mod.preferences.view,
      layout: changed,
    });
    assert.deepEqual(
      store.mods.get("u", mod.id).preferences.view.layout,
      JSON.parse(JSON.stringify(changed)),
    );
    const copy = store.mods.copy("u", mod.id);
    assert.notEqual(copy.config.instances[0].id, id);
    assert.equal(
      visibleLayoutInstances(copy.config.layout as LayoutNode)[0],
      copy.config.instances[0].id,
    );
    assert.throws(
      () =>
        store.mods.savePreferences("u", mod.id, 1, {
          ...mod.preferences.view,
          layout: {
            id: "x",
            type: "block",
            content: { instance: randomUUID() },
          },
        }),
      /不存在/,
    );
    store.mods.update("u", mod.id, 1, {
      ...mod.config,
      layout: { ...layout, type: "row" },
    });
    assert.equal(
      store.mods.get("u", mod.id).preferences.view.layout?.type,
      "row",
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("component commands target only declared layout nodes and preserve unrelated windows", async () => {
  const { applyLayoutCommand } = await import("../shared/mod-layout.js");
  const root: LayoutNode = {
    id: "root",
    type: "block",
    content: { host: "messages" },
    windows: [
      {
        id: "notes-window",
        kind: "window",
        open: false,
        node: { id: "notes", type: "block", content: { host: "input" } },
      },
    ],
  };
  const open = applyLayoutCommand(root, { type: "show", id: "notes-window" });
  assert.equal(open.windows![0].open, true);
  assert.equal(root.windows![0].open, false);
  assert.throws(
    () => applyLayoutCommand(root, { type: "show", id: "other-user" }),
    /不存在/,
  );
  assert.throws(
    () =>
      applyLayoutCommand(root, {
        type: "select",
        id: "root",
        child: "unknown",
      }),
    /不存在/,
  );
});

test("definition look edits preserve personal splits, edited sizes override only their field", async () => {
  const { reconcileLayout } = await import("../shared/mod-layout.js");
  const root: LayoutNode = {
    id: "root",
    type: "row",
    children: [
      {
        id: "a",
        type: "block",
        content: { host: "messages" },
        size: { weight: 1 },
      },
      {
        id: "b",
        type: "block",
        content: { host: "input" },
        size: { weight: 2 },
      },
    ],
  };
  const personal = moveLayout(root, "a", "b", "top");
  const styled = { ...root, look: { background: "#eee" } };
  const result = reconcileLayout(root, styled, personal);
  assert.equal(result.look?.background, "#eee");
  assert.deepEqual(
    result.children?.map((c) => c.id),
    personal.children?.map((c) => c.id),
  );
  checkLayout(result, []);
  const sized = {
    ...root,
    children: root.children!.map((n) =>
      n.id === "a" ? { ...n, size: { px: 300 } } : n,
    ),
  };
  const moved = reconcileLayout(root, sized, personal);
  let size: LayoutNode["size"];
  walkLayout(moved, (n) => {
    if (n.id === "a") size = n.size;
  });
  assert.deepEqual(size, { px: 300 });
});

test('tree preferences replace legacy tab projection and swapping active tabs remains valid',async()=>{
 const {projectModView}=await import('../shared/mod.js');const a=randomUUID(),b=randomUUID(),c=randomUUID();const block=(id:string):LayoutNode=>({id,type:'block',content:{instance:id}});const config={name:'Tabs',theme:'light' as const,layout:'tabs' as const,instances:[a,b].map(id=>({id,component:'notes',version:1,title:id,config:{}}))};const layout:LayoutNode={id:'root',type:'row',children:[block(a),block(b)]};assert.deepEqual(projectModView(config,{layout,hidden:[],order:[]}).panels.map(i=>i.id),[a,b]);
 const tree:LayoutNode={id:'root',type:'row',children:[{id:'stack',type:'stack',active:a,children:[block(a),block(b)]},block(c)]};const swapped=moveLayout(tree,a,c,'center');checkLayout(swapped,[a,b,c]);assert.equal(swapped.children![0].active,c);assert.deepEqual(visibleLayoutInstances(swapped),[c,a]);
});
test('removing definition fields resets them without discarding unrelated personal sizes',async()=>{
 const {reconcileLayout}=await import('../shared/mod-layout.js');const before:LayoutNode={id:'root',type:'row',title:'Old',chrome:false,resizable:false,look:{background:'#123'},header:{visible:false},children:[{id:'messages',type:'block',content:{host:'messages'},size:{weight:1}},{id:'input',type:'block',content:{host:'input'},size:{weight:2}}]};const after:LayoutNode={id:'root',type:'row',children:before.children};const current={...before,children:before.children!.map(n=>({...n,size:{weight:3}}))};const result=reconcileLayout(before,after,current);for(const key of ['title','chrome','resizable','look','header'])assert.equal(Reflect.get(result,key),undefined);assert.deepEqual(result.children![0].size,{weight:3});checkLayout(result,[]);
});

test('upgrading a definition preserves panels moved out of windows and drawers',()=>{
 const dir=mkdtempSync(join(tmpdir(),'pa-layout-moved-'));const store=new Store(dir,{baUrl:TEST_BA_URL});
 try{store.saveUser({id:'u',name:'User',avatar:null},'token');for(const kind of ['window','floating'] as const){
  const input:LayoutNode={id:'input',type:'block',content:{host:'input'}};
  const layout:LayoutNode={id:'root',type:'row',children:[{id:'messages',type:'block',content:{host:'messages'}}],...(kind==='window'?{windows:[{id:'container',kind:'window' as const,node:input}]}:{floating:[{id:'container',edge:'right' as const,align:'center' as const,node:input}]})};
  const mod=store.mods.create('u',{name:kind,layout,theme:'light',instances:[]});const moved=moveLayout(layout,'input','messages','left');
  store.mods.savePreferences('u',mod.id,0,{expanded:false,hidden:[],order:[],sizes:{},layout:moved});
  const renamed=store.mods.update('u',mod.id,1,{...mod.config,name:kind+' renamed'});assert.equal(renamed.revision,2);
  const styled=store.mods.update('u',mod.id,2,{...renamed.config,layout:{...layout,look:{background:'#abc'}}});
  const personal=styled.preferences.view.layout!;checkLayout(personal,[]);let count=0;walkLayout(personal,n=>{if(n.id==='input')count++;});assert.equal(count,1);assert.equal(personal.windows?.length??0,0);assert.equal(personal.floating?.length??0,0);assert.equal(personal.look?.background,'#abc');
 }}finally{store.db.close();rmSync(dir,{recursive:true,force:true});}
});

test('hidden preview/browser hosts do not suppress the standalone viewer',async()=>{
 const {layoutHasHost}=await import('../shared/mod-layout.js');
 const preview:LayoutNode={id:'preview',type:'block',content:{host:'preview'}};
 const browser:LayoutNode={id:'browser',type:'block',content:{host:'browser'}};
 const home:LayoutNode={id:'home',type:'block',content:{host:'chat'}};
 assert.equal(layoutHasHost({...preview,hidden:true},'preview'),false);
 const tabs:LayoutNode={id:'tabs',type:'stack',active:'home',children:[home,preview,browser]};
 assert.equal(layoutHasHost(tabs,'preview'),false);assert.equal(layoutHasHost(tabs,'browser'),false);
 assert.equal(layoutHasHost({...tabs,active:'preview'},'preview'),true);
 assert.equal(layoutHasHost({...tabs,active:'preview'},'preview','home'),false);
 const window:LayoutNode={id:'root',type:'row',children:[home],windows:[{id:'window',kind:'window',open:false,node:preview}],floating:[{id:'float',edge:'right',align:'center',hidden:true,node:browser}]};
 assert.equal(layoutHasHost(window,'preview'),false);assert.equal(layoutHasHost(window,'browser'),false);
 window.windows![0].open=true;window.floating![0].hidden=false;
 assert.equal(layoutHasHost(window,'preview'),true);assert.equal(layoutHasHost(window,'browser'),true);
});

test('adding panels to personalized flat layouts places the new panel and preserves sizes',async()=>{
 const {modLayout,projectModView}=await import('../shared/mod.js');const {layoutInstanceIds}=await import('../shared/mod-layout.js');
 const dir=mkdtempSync(join(tmpdir(),'pa-flat-layout-'));const store=new Store(dir,{baUrl:TEST_BA_URL});
 try{store.saveUser({id:'u',name:'User',avatar:null},'token');for(const layout of ['columns','rows','tabs'] as const){
   const [a,b]=[randomUUID(),randomUUID()];const instance=(id:string)=>({id,component:'notes',version:1,title:id,config:{}});
   const config={name:layout,theme:'light' as const,layout,instances:[instance(a)]};const mod=store.mods.create('u',config);
   const personal=modLayout(config);personal.children![0].size={px:320};store.mods.savePreferences('u',mod.id,0,{layout:personal,expanded:false,hidden:[],order:[],sizes:{}});
   const updated=store.mods.update('u',mod.id,1,{...config,instances:[instance(a),instance(b)]});const view=updated.preferences.view;
   assert.deepEqual(layoutInstanceIds(view.layout!),[a,b]);assert.deepEqual(view.layout!.children![0].size,{px:320});
   if(layout!=='tabs')assert.deepEqual(projectModView(updated.config,view).panels.map(i=>i.id),[a,b]);
   else{view.layout!.children![1].active=b;assert.deepEqual(projectModView(updated.config,view).panels.map(i=>i.id),[b]);}
 }}finally{store.close();rmSync(dir,{recursive:true,force:true});}
});

test('draft host resolution never falls back to the published configuration',async()=>{
 const {resolveModSelection}=await import('../shared/mod.js');const {layoutHasHost}=await import('../shared/mod-layout.js');
 const config={name:'Published',theme:'light' as const,instances:[],layout:{id:'published',type:'block' as const,content:{host:'preview' as const}}};
 const base={id:randomUUID(),owner:'u',revision:1,config,archived:false,preferences:{revision:0,view:{expanded:false,hidden:[],order:[],sizes:{}}}};
 const draft={id:randomUUID(),modId:base.id,baseRevision:1,config:{...config,layout:{id:'draft',type:'block' as const,content:{host:'chat' as const}}}};
 const selected={id:base.id,revision:1,draftId:draft.id,states:{}};
 assert.equal(resolveModSelection(base,selected),undefined);
 assert.equal(layoutHasHost(resolveModSelection(base,selected,draft)?.config.layout as LayoutNode,'preview'),false);
 assert.equal(layoutHasHost(resolveModSelection(base,{...selected,draftId:undefined})?.config.layout as LayoutNode,'preview'),true);
 assert.equal(resolveModSelection(base,selected,{...draft,modId:randomUUID()}),undefined);
});
