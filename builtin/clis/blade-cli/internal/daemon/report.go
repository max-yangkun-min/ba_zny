package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

type Report struct {
	OS string `json:"os"`; User string `json:"user"`; Hostname string `json:"hostname"`; Arch string `json:"arch"`
	CPU int `json:"cpu_cores"`; MemoryBytes uint64 `json:"memory_bytes"`; Locale string `json:"locale"`; Timezone string `json:"timezone"`
	Volumes []ReportVolume `json:"volumes"`; FileTree []ReportTreeEntry `json:"file_tree"`; Applications []string `json:"applications"`
	Sections map[string]ReportSection `json:"sections"`; Warnings []string `json:"warnings,omitempty"`
}
type ReportVolume struct { Path string `json:"path"`; Total uint64 `json:"total_bytes"`; Free uint64 `json:"free_bytes"` }
type ReportTreeEntry struct { Path string `json:"path"`; IsDir bool `json:"is_dir"` }
type ReportSection struct { Status string `json:"status"`; DurationMS int64 `json:"duration_ms"`; Omitted int `json:"omitted"`; Warning string `json:"warning,omitempty"` }

func (s *Server) collectReport() Report {
	r := Report{OS: runtime.GOOS, Arch: runtime.GOARCH, CPU: runtime.NumCPU(), Sections: map[string]ReportSection{}}
	r.Hostname, _ = os.Hostname(); if u, err := user.Current(); err == nil { r.User = u.Username }
	if r.User == "" { r.User = os.Getenv("USER"); if r.User == "" { r.User = os.Getenv("USERNAME") } }
	if r.Locale == "" { r.Locale = os.Getenv("LANG"); if r.Locale == "" { r.Locale = os.Getenv("LC_ALL") } }
	if tz, _ := time.Now().Zone(); tz != "" { r.Timezone = tz }
	ctx, cancel := context.WithTimeout(context.Background(), 14*time.Second); defer cancel()
	var mu sync.Mutex; var wg sync.WaitGroup
	section := func(name string, fn func()) { wg.Add(1); go func() { defer wg.Done(); start := time.Now(); fn(); mu.Lock(); r.Sections[name] = ReportSection{Status:"complete", DurationMS: time.Since(start).Milliseconds()}; mu.Unlock() }() }
	section("memory", func(){ r.MemoryBytes = memoryBytes(ctx) })
	section("volumes", func(){ r.Volumes = reportVolumes(ctx) })
	section("tree", func(){ r.FileTree = reportTree(s.home) })
	section("applications", func(){ r.Applications = reportApplications(ctx) })
	wg.Wait()
	for name, sec := range r.Sections { if sec.DurationMS > 14000 { sec.Status = "partial"; sec.Warning = "采集超时，结果可能不完整"; r.Sections[name] = sec } }
	if r.MemoryBytes == 0 { sec:=r.Sections["memory"]; sec.Status="partial"; sec.Warning="无法读取系统内存信息"; r.Sections["memory"]=sec }
	if len(r.Volumes) == 0 { sec:=r.Sections["volumes"]; sec.Status="partial"; sec.Warning="无法读取本地卷信息"; r.Sections["volumes"]=sec }
	return trimReport(r)
}

func commandOutput(ctx context.Context, name string, args ...string) string { b, err := hideConsole(exec.CommandContext(ctx, name, args...)).Output(); if err != nil { return "" }; return strings.TrimSpace(string(b)) }
func memoryBytes(ctx context.Context) uint64 { if runtime.GOOS == "windows" { var v uint64; fmt.Sscanf(commandOutput(ctx,"powershell","-NoProfile","-Command","(Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory"), "%d", &v); return v }; if runtime.GOOS == "darwin" { var v uint64; fmt.Sscanf(commandOutput(ctx,"sysctl","-n","hw.memsize"), "%d", &v); return v }; raw:=commandOutput(ctx,"sh","-c","awk '/MemTotal/ {print $2*1024}' /proc/meminfo"); var v uint64; fmt.Sscanf(raw,"%d",&v); return v }
func reportVolumes(ctx context.Context) []ReportVolume { var out []ReportVolume; if runtime.GOOS=="windows" { lines:=strings.Split(commandOutput(ctx,"powershell","-NoProfile","-Command","Get-PSDrive -PSProvider FileSystem | % { \"$($_.Root)|$($_.Used+$_.Free)|$($_.Free)\" }"),"\n"); for _,l:=range lines { p:=strings.Split(l,"|"); if len(p)==3 { var t,f uint64; fmt.Sscanf(p[1],"%d",&t); fmt.Sscanf(p[2],"%d",&f); out=append(out,ReportVolume{Path:p[0],Total:t,Free:f}) } }; return out }; lines:=strings.Split(commandOutput(ctx,"df","-P","-B1"),"\n"); for _,l:=range lines[1:] { f:=strings.Fields(l); if len(f)>=6 && !strings.HasPrefix(f[5],"/proc") && !strings.HasPrefix(f[5],"/sys") { var t,free uint64; fmt.Sscanf(f[1],"%d",&t); fmt.Sscanf(f[3],"%d",&free); out=append(out,ReportVolume{Path:f[5],Total:t,Free:free}) } }; return out }
func reportTree(home string) []ReportTreeEntry { var out []ReportTreeEntry; roots:=[]string{}; if home!="" { roots=append(roots,home) }; roots=append(roots,"/"); seen:=map[string]bool{}; for _,root:=range roots { start:=len(out); filepath.Walk(root,func(path string, info os.FileInfo, err error) error { if err!=nil||info==nil{return nil}; if seen[path] { return filepath.SkipDir }; seen[path]=true; rel:=path; if path!=root { if d,_:=filepath.Rel(root,path); d!="." { rel=filepath.Join(root,d) } }; out=append(out,ReportTreeEntry{Path:rel,IsDir:info.IsDir()}); if len(out)-start>=90 { return filepath.SkipDir }; depth:=strings.Count(strings.TrimPrefix(path,root),string(filepath.Separator)); if depth>=2 && info.IsDir(){return filepath.SkipDir}; return nil }) }; return out }
func reportApplications(ctx context.Context) []string { var dirs []string; switch runtime.GOOS { case "darwin": dirs=[]string{"/Applications","/System/Applications"}; case "windows": out:=commandOutput(ctx,"powershell","-NoProfile","-Command","$env:ProgramFiles; $env:ProgramFiles(x86)"); dirs=strings.Split(out,"\n"); default: dirs=[]string{"/usr/share/applications","/usr/local/share/applications"} }; seen:=map[string]bool{}; var apps []string; for _,d:=range dirs { entries,_:=os.ReadDir(strings.TrimSpace(d)); for _,e:=range entries { n:=strings.TrimSuffix(e.Name(),filepath.Ext(e.Name())); if n!=""&&!seen[n] { seen[n]=true; apps=append(apps,n) }; if len(apps)>=80{return apps} } }; sort.Strings(apps); return apps }
func trimReport(r Report) Report { originalTree, originalApps := len(r.FileTree), len(r.Applications); for { b,_:=json.Marshal(r); if len(b)<=12*1024 || (len(r.FileTree)==0&&len(r.Applications)==0) { if originalTree!=len(r.FileTree) { s:=r.Sections["tree"]; s.Status="partial"; s.Omitted=originalTree-len(r.FileTree); s.Warning="结果达到大小上限，部分文件树已省略"; r.Sections["tree"]=s }; if originalApps!=len(r.Applications) { s:=r.Sections["applications"]; s.Status="partial"; s.Omitted=originalApps-len(r.Applications); s.Warning="结果达到大小上限，部分应用已省略"; r.Sections["applications"]=s }; return r }; if len(r.FileTree)>=len(r.Applications)&&len(r.FileTree)>0 { r.FileTree=r.FileTree[:len(r.FileTree)-1] } else if len(r.Applications)>0 {r.Applications=r.Applications[:len(r.Applications)-1]} }; }
