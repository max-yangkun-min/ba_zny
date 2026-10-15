//go:build darwin && cgo

package daemon

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework CoreGraphics -framework CoreFoundation
#include <CoreGraphics/CoreGraphics.h>
#include <CoreFoundation/CoreFoundation.h>
#include <stdlib.h>

static char* blade_daemon_cfstring_copy(CFStringRef value) {
	if (value == NULL) return strdup("");
	CFIndex length = CFStringGetLength(value);
	CFIndex maxSize = CFStringGetMaximumSizeForEncoding(length, kCFStringEncodingUTF8) + 1;
	char *buffer = (char*)malloc(maxSize);
	if (buffer == NULL) return NULL;
	if (CFStringGetCString(value, buffer, maxSize, kCFStringEncodingUTF8)) return buffer;
	free(buffer);
	return strdup("");
}

static int blade_daemon_cfnumber_int(CFNumberRef value) {
	if (value == NULL) return 0;
	int result = 0;
	CFNumberGetValue(value, kCFNumberIntType, &result);
	return result;
}

static int blade_daemon_dict_int(CFDictionaryRef dict, CFStringRef key) {
	return blade_daemon_cfnumber_int((CFNumberRef)CFDictionaryGetValue(dict, key));
}

static char* blade_daemon_dict_string(CFDictionaryRef dict, CFStringRef key) {
	return blade_daemon_cfstring_copy((CFStringRef)CFDictionaryGetValue(dict, key));
}

static CFDictionaryRef blade_daemon_window_bounds(CFDictionaryRef dict) {
    return (CFDictionaryRef)CFDictionaryGetValue(dict, kCGWindowBounds);
}

static int blade_daemon_rect_value(CFDictionaryRef bounds, CFStringRef key) {
	if (bounds == NULL) return 0;
	return blade_daemon_cfnumber_int((CFNumberRef)CFDictionaryGetValue(bounds, key));
}

static int blade_daemon_rect_x(CFDictionaryRef bounds) { return blade_daemon_rect_value(bounds, CFSTR("X")); }
static int blade_daemon_rect_y(CFDictionaryRef bounds) { return blade_daemon_rect_value(bounds, CFSTR("Y")); }
static int blade_daemon_rect_width(CFDictionaryRef bounds) { return blade_daemon_rect_value(bounds, CFSTR("Width")); }
static int blade_daemon_rect_height(CFDictionaryRef bounds) { return blade_daemon_rect_value(bounds, CFSTR("Height")); }
*/
import "C"

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"unsafe"
)

func listCaptureWindows() ([]captureWindow, error) {
	options := C.CGWindowListOption(C.kCGWindowListOptionOnScreenOnly | C.kCGWindowListExcludeDesktopElements)
	raw := C.CGWindowListCopyWindowInfo(options, C.kCGNullWindowID)
	if raw == 0 {
		return nil, fmt.Errorf("读取窗口列表失败")
	}
	defer C.CFRelease(C.CFTypeRef(raw))

	count := C.CFArrayGetCount(raw)
	windows := make([]captureWindow, 0, int(count))
	for i := C.CFIndex(0); i < count; i++ {
		item := C.CFArrayGetValueAtIndex(raw, i)
		if item == nil {
			continue
		}
		dict := C.CFDictionaryRef(item)
		if int(C.blade_daemon_dict_int(dict, C.kCGWindowLayer)) != 0 {
			continue
		}
		id := int(C.blade_daemon_dict_int(dict, C.kCGWindowNumber))
		app := copyDaemonCString(C.blade_daemon_dict_string(dict, C.kCGWindowOwnerName))
		title := copyDaemonCString(C.blade_daemon_dict_string(dict, C.kCGWindowName))
		bounds := C.blade_daemon_window_bounds(dict)
		window := captureWindow{
			ID:      id,
			App:     app,
			Title:   title,
			X:       int(C.blade_daemon_rect_x(bounds)),
			Y:       int(C.blade_daemon_rect_y(bounds)),
			Width:   int(C.blade_daemon_rect_width(bounds)),
			Height:  int(C.blade_daemon_rect_height(bounds)),
			Visible: true,
		}
		if window.ID <= 0 || window.App == "" || window.Width <= 0 || window.Height <= 0 {
			continue
		}
		windows = append(windows, window)
	}
	sort.SliceStable(windows, func(i, j int) bool {
		if windows[i].App == windows[j].App {
			return windows[i].ID < windows[j].ID
		}
		return windows[i].App < windows[j].App
	})
	return windows, nil
}

func copyDaemonCString(value *C.char) string {
	if value == nil {
		return ""
	}
	defer C.free(unsafe.Pointer(value))
	return C.GoString(value)
}

func captureWindowPNG(ctx context.Context, windowID int) ([]byte, error) {
	dir, err := os.MkdirTemp("", "blade-capture-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "frame.png")
	cmd := exec.CommandContext(ctx, "screencapture", "-x", "-l", strconv.Itoa(windowID), path)
	if output, err := cmd.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("捕获窗口失败: %s", strings.TrimSpace(string(output)))
	}
	return os.ReadFile(path)
}
