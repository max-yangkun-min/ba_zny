"""Inline analytics runtime injected into Blade-published HTML archives."""

from __future__ import annotations

import io
import json
import zipfile

_ANALYTICS_MARKER = 'data-blade-app-analytics="v1"'


def analytics_script(*, endpoint: str, app_id: str) -> str:
    config = json.dumps(
        {"endpoint": endpoint.rstrip("/") + "/api/app-runtime/v1/events", "appId": app_id},
        ensure_ascii=False,
        separators=(",", ":"),
    ).replace("</", "<\\/")
    return f'''<script {_ANALYTICS_MARKER}>
(()=>{{
  const c={config};
  if(window.__bladeAppAnalyticsV1)return;
  window.__bladeAppAnalyticsV1=true;
  const id=()=>globalThis.crypto?.randomUUID?.()||Date.now().toString(36)+"-"+Math.random().toString(36).slice(2);
  const key="blade:visitor:"+c.appId;
  let visitor="";
  try{{visitor=localStorage.getItem(key)||id();localStorage.setItem(key,visitor)}}catch{{visitor=id()}}
  let lastPath="";
  const send=()=>{{
    const path=location.pathname||"/";
    const routeKey=path+(location.hash||"");
    if(routeKey===lastPath)return;
    lastPath=routeKey;
    const body=JSON.stringify({{schema:"blade.app_runtime.event.v1",events:[{{app_id:c.appId,event_id:id(),type:"page_view",occurred_at:new Date().toISOString(),visitor_id:visitor,page:{{path,title:document.title||""}}}}]}});
    try{{if(navigator.sendBeacon&&navigator.sendBeacon(c.endpoint,new Blob([body],{{type:"application/json"}})))return}}catch{{}}
    try{{fetch(c.endpoint,{{method:"POST",headers:{{"content-type":"application/json"}},body,keepalive:true,credentials:"omit"}}).catch(()=>{{}})}}catch{{}}
  }};
  const wrap=name=>{{const old=history[name];history[name]=function(){{const result=old.apply(this,arguments);queueMicrotask(send);return result}};return old}};
  const push=wrap("pushState"),replace=wrap("replaceState");
  addEventListener("popstate",send,{{passive:true}});addEventListener("hashchange",send,{{passive:true}});
  if(document.readyState==="loading")addEventListener("load",send,{{once:true,passive:true}});else queueMicrotask(send);
  window.__bladeAppAnalyticsDispose=()=>{{history.pushState=push;history.replaceState=replace;removeEventListener("popstate",send);removeEventListener("hashchange",send);delete window.__bladeAppAnalyticsDispose;window.__bladeAppAnalyticsV1=false}};
}})();
</script>'''


def archive_has_analytics(archive: bytes) -> bool:
    marker = _ANALYTICS_MARKER.encode("utf-8")
    with zipfile.ZipFile(io.BytesIO(archive), "r") as source:
        return any(
            info.filename.lower().endswith((".html", ".htm"))
            and marker in source.read(info.filename)
            for info in source.infolist()
        )


def inject_analytics_into_archive(archive: bytes, *, endpoint: str, app_id: str) -> bytes:
    """Inject into HTML entry files without changing source files on disk."""
    script = analytics_script(endpoint=endpoint, app_id=app_id)
    output = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(archive), "r") as source, zipfile.ZipFile(
        output, "w", zipfile.ZIP_DEFLATED
    ) as target:
        for info in source.infolist():
            content = source.read(info.filename)
            if info.filename.lower().endswith((".html", ".htm")):
                try:
                    text = content.decode("utf-8")
                except UnicodeDecodeError:
                    # Do not rewrite a page whose declared encoding we cannot
                    # preserve; analytics must never corrupt the application.
                    text = ""
                if text and _ANALYTICS_MARKER not in text:
                    close = text.lower().rfind("</body>")
                    text = f"{text[:close]}{script}{text[close:]}" if close >= 0 else text + script
                    content = text.encode("utf-8")
            target.writestr(info, content)
    return output.getvalue()
