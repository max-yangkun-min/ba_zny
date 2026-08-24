package main

import "testing"

// TestRegisterSessionTokenRejectsOverwriteWithDifferentValue 真实存在的坑
// （Codex review 指出）：这个全局 token 仍然可能被同容器内其它 root 进程
// 通过 /proc/<pid>/environ 读到（见本文件头注释）——如果注册接口允许无条件
// 覆盖，拿到全局 token 的攻击者不需要赶在宿主侧注册之前抢注，随时都能把
// 某个 session 已经登记过的 token 换成自己选的值，重新夺回控制权。验证：
// 已经登记过的 session，用不同的值再登记一次会被拒绝；用同一个值重复
// 登记（宿主侧真实会发生的幂等场景）仍然放行。
func TestRegisterSessionTokenRejectsOverwriteWithDifferentValue(t *testing.T) {
	sessionTokensMu.Lock()
	sessionTokens = map[string]string{}
	sessionTokensMu.Unlock()

	if ok := registerSessionToken("sess-x", "token-a"); !ok {
		t.Fatal("第一次登记应该成功")
	}
	if ok := registerSessionToken("sess-x", "token-a"); !ok {
		t.Fatal("用同一个值重复登记应该视为幂等，仍然成功")
	}
	if ok := registerSessionToken("sess-x", "token-b"); ok {
		t.Fatal("已经登记过之后，用不同的值再登记应该被拒绝，不能无条件覆盖")
	}
	if !validSessionToken("sess-x", "token-a") {
		t.Fatal("被拒绝的覆盖尝试不应该影响原来已经登记的值")
	}
	if validSessionToken("sess-x", "token-b") {
		t.Fatal("被拒绝的覆盖尝试不应该让新值也生效")
	}
}

// TestRegisterSessionTokenAllowsFreshRegistrationForDifferentSession 确认
// 拒绝覆盖这条限制只按 session_id 生效，不会误伤其它 session 的正常首次
// 登记。
func TestRegisterSessionTokenAllowsFreshRegistrationForDifferentSession(t *testing.T) {
	sessionTokensMu.Lock()
	sessionTokens = map[string]string{}
	sessionTokensMu.Unlock()

	if ok := registerSessionToken("sess-x", "token-a"); !ok {
		t.Fatal("sess-x 首次登记应该成功")
	}
	if ok := registerSessionToken("sess-y", "token-c"); !ok {
		t.Fatal("sess-y 是另一个 session，首次登记不该被 sess-x 的登记状态影响")
	}
}
