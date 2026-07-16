// profile.go：Chrome user-data-dir 的整备（WP4 登录态持久化）。
//
// 持久化开启时后端把 BROWSERD_PROFILE 指到 /root/.blade/browser-profile——持久沙盒的
// /root 挂用户持久卷（即用户在 blade-os 的家目录），登录态跨会话/跨容器重建保留；
// 受 TTL 硬上限约束（第二天在、明年不在）。默认仍是 /tmp 临时目录，容器销毁即丢。
package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// tempProfileDir 是缺省/兜底的临时 profile 目录（容器销毁即丢，无持久化语义）。
const tempProfileDir = "/tmp/blade-chrome"

// profileStampName 记录 profile 目录的「首次创建时刻」（Unix 秒），TTL 判定依据。
const profileStampName = ".blade-profile-stamp"

var (
	profileDir = envOr("BROWSERD_PROFILE", tempProfileDir)
	profileTTL = envDuration("BROWSERD_PROFILE_TTL", 168*time.Hour) // "0" = 永不过期
)

// prepareProfile 把 user-data-dir 整备到可安全交给 Chrome 的状态：
//
//  1. TTL 过期判定：目录内 stamp 记录首次创建时刻，超龄则整目录清除重建。
//     用「创建时间」而非「最后使用」——登录态从登录那天起有可预测的硬上限，
//     避免每天用一次就永不过期。stamp 损坏时同样按过期处理（否则坏 stamp=永不过期，
//     破坏硬上限的可预测性）；ttl<=0 表示永不过期，此时只重写损坏的 stamp 不清数据。
//  2. 清残留 Singleton 锁：Chrome 对同一 user-data-dir 有单实例锁，上次非正常退出的
//     残留会让新实例误判「已有实例」拒启。browserd 是该 profile 唯一合法使用者
//     （生命周期单一归属，见 browser.go 头注释），启动前清锁总是安全的。
//
// 仅在拉起 Chrome 前调用（附着路径不动 profile）。
func prepareProfile(dir string, ttl time.Duration, now time.Time) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	stamp := filepath.Join(dir, profileStampName)
	if b, err := os.ReadFile(stamp); err == nil {
		created, perr := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
		corrupt := perr != nil
		expired := !corrupt && ttl > 0 && now.Sub(time.Unix(created, 0)) > ttl
		switch {
		case ttl > 0 && (corrupt || expired):
			if err := os.RemoveAll(dir); err != nil {
				return err
			}
			if err := os.MkdirAll(dir, 0o700); err != nil {
				return err
			}
		case corrupt:
			_ = os.Remove(stamp) // ttl 关闭：不清数据，仅让下方重写 stamp
		}
	}
	if _, err := os.Stat(stamp); err != nil {
		if err := os.WriteFile(stamp, []byte(strconv.FormatInt(now.Unix(), 10)), 0o600); err != nil {
			return err
		}
	}
	for _, name := range []string{"SingletonLock", "SingletonSocket", "SingletonCookie"} {
		_ = os.Remove(filepath.Join(dir, name))
	}
	return nil
}

// preparedProfileDir 整备并返回本次拉起要用的 profile 目录。
// 持久目录整备失败（持久卷未挂/权限等）→ 回退临时目录并置 /health 可见的警告，
// 保可用性优先：宁可本次登录态不保留，不能让浏览器起不来。
func preparedProfileDir() string {
	if err := prepareProfile(profileDir, profileTTL, time.Now()); err != nil {
		if profileDir == tempProfileDir {
			return profileDir // 临时目录整备失败不阻断：Chrome 启动时会自建
		}
		setProfileWarn("持久 profile 目录不可用，已回退临时目录（本次登录态不保留）: " + err.Error())
		_ = prepareProfile(tempProfileDir, 0, time.Now())
		return tempProfileDir
	}
	return profileDir
}
