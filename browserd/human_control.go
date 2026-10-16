package main

import (
	"net/http"
	"sync"
	"time"
)

const manualControlLeaseTTL = 90 * time.Second

type manualControlRegistry struct {
	mu sync.Mutex
	sessions map[string]map[string]time.Time
}

var manualControl = &manualControlRegistry{sessions: map[string]map[string]time.Time{}}

var (
	recordingFinalizeErrMu  sync.Mutex
	recordingFinalizeErrors = map[string]string{}
)

func manualControlSessionKey(session string) string {
	if session == "" {
		return "__anon__"
	}
	return session
}

func (r *manualControlRegistry) start(session, controller string) {
	key := manualControlSessionKey(session)
	r.mu.Lock()
	if r.sessions[key] == nil {
		r.sessions[key] = map[string]time.Time{}
	}
	r.sessions[key][controllerKey(controller)] = time.Now()
	r.mu.Unlock()
}

func (r *manualControlRegistry) stop(session, controller string) {
	key := manualControlSessionKey(session)
	r.mu.Lock()
	delete(r.sessions[key], controllerKey(controller))
	if len(r.sessions[key]) == 0 {
		delete(r.sessions, key)
	}
	r.mu.Unlock()
}

func (r *manualControlRegistry) active(session string) bool {
	key := manualControlSessionKey(session)
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	controllers := r.sessions[key]
	live := false
	for id, seen := range controllers {
		if now.Sub(seen) > manualControlLeaseTTL {
			delete(controllers, id)
			continue
		}
		live = true
	}
	if len(controllers) == 0 {
		delete(r.sessions, key)
	}
	return live
}

func (r *manualControlRegistry) anyActive() bool {
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	any := false
	for key, controllers := range r.sessions {
		live := false
		for id, seen := range controllers {
			if now.Sub(seen) > manualControlLeaseTTL {
				delete(controllers, id)
				continue
			}
			live = true
		}
		if len(controllers) == 0 {
			delete(r.sessions, key)
			continue
		}
		if live {
			any = true
		}
	}
	return any
}

func controllerKey(controller string) string {
	if controller == "" {
		return "__unknown__"
	}
	return controller
}

// ManualControlStart 供前端接管按钮点击时调用（也被前端接管期间的心跳复用，
// 见 BrowserMirror.tsx 的 MANUAL_CONTROL_HEARTBEAT_MS）：标记会话进入人工
// 驾驶状态/续约租约。
//
// 不在这里主动收尾该会话进行中的录屏——早期版本这么做过，先后踩过两类真实
// bug：① 检查接管状态和录制真正登记之间有 I/O 窗口，两个 HTTP handler 之间
// 得加锁互斥才能不漏（Codex review 两轮）；② 收尾录制要等 ffmpeg 封盘，长
// 录制可能超过 server 代理层的超时，这次调用被拖慢、前端把已经成功的接管
// 误判成失败（Codex review 三轮）。改成让录制主循环自己每秒发现"这个会话
// 被接管了"就自行收尾（见 record.go 的 overLimit），跟"录太久""太久没画面"
// 走同一套已经很成熟的自愈机制——这里不用再显式触发、不用跨 handler 加锁、
// 不用管封盘要多久，最多一秒内录制自己就会停。
func ManualControlStart(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	session := r.URL.Query().Get("session")
	controller := r.URL.Query().Get("controller")
	shutdownGuardMu.Lock()
	manualControl.start(session, controller)
	shutdownGuardMu.Unlock()
	reply(w, nil)
}

// ManualControlStop 供前端退出接管（点击退出接管按钮，或用户向 agent 发送新
// 一轮对话消息）时调用：标记会话结束人工驾驶状态，agent 可以立即恢复操作。
func ManualControlStop(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	session := r.URL.Query().Get("session")
	controller := r.URL.Query().Get("controller")
	manualControl.stop(session, controller)
	reply(w, nil)
}

// ManualControlStatus 供 chrome-cli 在还没有具体标签可查时直接问"这个会话现在
// 是不是被接管"（Codex review 抓到的真实 bug：`chrome new` 建标签之前没有
// target_id，human_active_on(target_id) 用不了，之前完全没查这一步，接管期间
// 还能建新标签并抢前台）。会话级状态本身跟标签是否存在无关，不依赖 /tabs 里
// 已经有标签。
func ManualControlStatus(w http.ResponseWriter, r *http.Request) {
	touchBusy()
	session := r.URL.Query().Get("session")
	writeData(w, map[string]any{"active": manualControl.active(session)})
}
