package sessions

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"golang.org/x/image/bmp"
)

var imageBoundsProbeID atomic.Uint64
var errImageBoundsPixelDecode = errors.New("test pixel decoder reached")

// This format declares dimensions in its header, but its pixel decoder never
// allocates an image. A regression can safely exercise even overflowing areas.
func imageBoundsProbe(t *testing.T, width, height int) ([]byte, *atomic.Int32) {
	t.Helper()
	magic := fmt.Sprintf("blade-image-bounds-%d:", imageBoundsProbeID.Add(1))
	calls := new(atomic.Int32)
	image.RegisterFormat(magic, magic, func(io.Reader) (image.Image, error) {
		calls.Add(1)
		return nil, errImageBoundsPixelDecode
	}, func(reader io.Reader) (image.Config, error) {
		if _, err := io.CopyN(io.Discard, reader, int64(len(magic))); err != nil {
			return image.Config{}, err
		}
		var dimensions [2]int64
		if err := binary.Read(reader, binary.BigEndian, &dimensions); err != nil {
			return image.Config{}, err
		}
		return image.Config{ColorModel: color.RGBAModel, Width: int(dimensions[0]), Height: int(dimensions[1])}, nil
	})
	var raw bytes.Buffer
	raw.WriteString(magic)
	if err := binary.Write(&raw, binary.BigEndian, [2]int64{int64(width), int64(height)}); err != nil {
		t.Fatal(err)
	}
	return raw.Bytes(), calls
}

func TestPrepareRunnerImageChecksHeaderBeforePixelDecode(t *testing.T) {
	maxInt := int(^uint(0) >> 1)
	for _, test := range []struct {
		name          string
		width, height int
		allowed       bool
	}{
		{"small", 1, 1, true},
		{"pixel-limit", 10_000, 5_000, true},
		{"one-row-limit", 50_000_000, 1, true},
		{"one-pixel-over", 50_000_001, 1, false},
		{"above-limit", 10_000, 5_001, false},
		{"huge-header", 1_000_000, 1_000_000, false},
		{"overflow", maxInt, maxInt, false},
		{"zero-width", 0, 1, false},
		{"zero-height", 1, 0, false},
		{"negative-width", -1, 1, false},
		{"negative-height", 1, -1, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			raw, calls := imageBoundsProbe(t, test.width, test.height)
			_, err := PrepareRunnerImage(t.TempDir(), "s1", raw)
			if test.allowed {
				if !errors.Is(err, errImageBoundsPixelDecode) || calls.Load() != 1 {
					t.Fatalf("valid dimensions did not reach decode: calls=%d err=%v", calls.Load(), err)
				}
			} else if err == nil || err.Error() != "invalid image dimensions" || calls.Load() != 0 {
				t.Fatalf("invalid dimensions reached decode: calls=%d err=%v", calls.Load(), err)
			}
		})
	}
}

func TestPrepareRunnerImageRejectsOversizedPNGHeader(t *testing.T) {
	// A valid IHDR with no IDAT: even the old implementation reaches EOF
	// before allocating pixels, so this regression is safe before the fix.
	raw := []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
	header := make([]byte, 13)
	binary.BigEndian.PutUint32(header, 10_001)
	binary.BigEndian.PutUint32(header[4:], 5_000)
	header[8], header[9] = 8, 2 // 8-bit truecolor.
	raw = append(raw, header...)
	raw = binary.BigEndian.AppendUint32(raw, crc32.ChecksumIEEE(raw[12:]))
	config, _, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil || config.Width != 10_001 || config.Height != 5_000 {
		t.Fatalf("invalid test header: %+v %v", config, err)
	}
	if _, err = PrepareRunnerImage(t.TempDir(), "s1", raw); err == nil || err.Error() != "invalid image dimensions" {
		t.Fatalf("oversized PNG was not rejected from its header: %v", err)
	}
}

func TestPrepareRunnerImageRejectsInvalidConfigAndOversizedInputBeforeDecode(t *testing.T) {
	for _, oversized := range []bool{false, true} {
		raw, calls := imageBoundsProbe(t, 1, 1)
		if oversized {
			raw = append(raw, make([]byte, 10*1024*1024+1-len(raw))...)
		} else {
			raw = raw[:len(raw)-1]
		}
		if _, err := PrepareRunnerImage(t.TempDir(), "s1", raw); err == nil || calls.Load() != 0 {
			t.Fatalf("oversized=%v calls=%d err=%v", oversized, calls.Load(), err)
		}
	}
}

func TestModelImageHistoricalFallbackRejectsHugeHeaderBeforeDecode(t *testing.T) {
	root := writerTestRoot(t)
	workspace := filepath.Dir(filepath.Dir(filepath.Dir(root)))
	raw, calls := imageBoundsProbe(t, 1_000_000, 1_000_000)
	asset, err := StoreImageAsset(workspace, "s1", raw)
	if err != nil {
		t.Fatal(err)
	}
	url, err := ModelImageDataURL(workspace, "s1", asset)
	if url != "" || err == nil || err.Error() != "invalid image dimensions" || calls.Load() != 0 {
		t.Fatalf("historical fallback reached decode: url=%q calls=%d err=%v", url, calls.Load(), err)
	}
	stored, err := os.ReadFile(filepath.Join(root, "media", asset))
	if err != nil || !bytes.Equal(stored, raw) {
		t.Fatalf("original changed: %v", err)
	}
	for _, suffix := range []string{".model-v1", ".model-v1.json"} {
		if _, err := os.Stat(filepath.Join(root, "media", asset+suffix)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("invalid asset published %s: %v", suffix, err)
		}
	}
}

func TestPrepareRunnerImageKeepsSupportedFormatsAndHistoricalFallback(t *testing.T) {
	value := image.NewRGBA(image.Rect(0, 0, 8, 4))
	value.Set(0, 0, color.RGBA{R: 255, A: 255})
	for name, encode := range map[string]func(io.Writer) error{
		"png":  func(w io.Writer) error { return png.Encode(w, value) },
		"jpeg": func(w io.Writer) error { return jpeg.Encode(w, value, nil) },
		"gif":  func(w io.Writer) error { return gif.Encode(w, value, nil) },
		"bmp":  func(w io.Writer) error { return bmp.Encode(w, value) },
		"webp": func(w io.Writer) error {
			// Reuse the existing image migration fixture's valid 8x4 WebP.
			raw, err := base64.StdEncoding.DecodeString("UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoIAAQAAUAmJaQAA3AA/vz0AAA=")
			if err == nil {
				_, err = w.Write(raw)
			}
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			root := writerTestRoot(t)
			workspace := filepath.Dir(filepath.Dir(filepath.Dir(root)))
			var raw bytes.Buffer
			if err := encode(&raw); err != nil {
				t.Fatal(err)
			}
			asset, err := StoreImageAsset(workspace, "s1", raw.Bytes())
			if err != nil {
				t.Fatal(err)
			}
			url, err := ModelImageDataURL(workspace, "s1", asset)
			if err != nil || !strings.HasPrefix(url, "data:image/") {
				t.Fatalf("historical %s failed: %v", name, err)
			}
			prepared, err := PrepareRunnerImage(workspace, "s1", raw.Bytes())
			if err != nil || prepared.AssetID != asset || prepared.OriginalWidth != 8 || prepared.OriginalHeight != 4 {
				t.Fatalf("prepared %s=%+v err=%v", name, prepared, err)
			}
			cached, err := ModelImageDataURL(workspace, "s1", asset)
			if err != nil || cached != url {
				t.Fatalf("cached variant changed: %v", err)
			}
		})
	}
}
