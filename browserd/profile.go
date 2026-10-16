package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const tempProfileDir = "/tmp/blade-chrome"

const profileStampName = ".blade-profile-stamp"

var (
	profileDir = envOr("BROWSERD_PROFILE", tempProfileDir)
	profileTTL = envDuration("BROWSERD_PROFILE_TTL", 168*time.Hour)
)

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
			_ = os.Remove(stamp)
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

func preparedProfileDir() string {
	if err := prepareProfile(profileDir, profileTTL, time.Now()); err != nil {
		if profileDir == tempProfileDir {
			return profileDir
		}
		setProfileWarn("持久 profile 目录不可用，已回退临时目录（本次登录态不保留）: " + err.Error())
		_ = prepareProfile(tempProfileDir, 0, time.Now())
		return tempProfileDir
	}
	return profileDir
}
