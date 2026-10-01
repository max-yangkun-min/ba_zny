package sessions

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"image"
	"path/filepath"
	"testing"
)

func webPChunk(kind string, data []byte) []byte {
	chunk := append([]byte(kind), binary.LittleEndian.AppendUint32(nil, uint32(len(data)))...)
	chunk = append(chunk, data...)
	if len(data)%2 != 0 {
		chunk = append(chunk, 0)
	}
	return chunk
}

func extendedWebP(frameChunks []byte, width, height int, alpha []byte) []byte {
	header := make([]byte, 10)
	if alpha != nil {
		header[0] = 0x10
	}
	for index := range 3 {
		header[4+index] = byte((width - 1) >> (8 * index))
		header[7+index] = byte((height - 1) >> (8 * index))
	}
	chunks := webPChunk("VP8X", header)
	if alpha != nil {
		chunks = append(chunks, webPChunk("ALPH", append([]byte{0}, alpha...))...)
	}
	chunks = append(chunks, frameChunks...)
	raw := append([]byte("RIFF"), binary.LittleEndian.AppendUint32(nil, uint32(4+len(chunks)))...)
	return append(append(raw, []byte("WEBP")...), chunks...)
}

func smallWebP(t *testing.T, lossless bool) []byte {
	t.Helper()
	encoded := "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoIAAQAAUAmJaQAA3AA/vz0AAA="
	if lossless {
		// An 8x4 RGBA fixture encoded losslessly, including alpha.
		encoded = "UklGRhwAAABXRUJQVlA4TA8AAAAvB8AAEAcQ/Y8CBiKi/wEA"
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestPrepareRunnerImageRejectsWebPCanvasFrameMismatch(t *testing.T) {
	for _, lossless := range []bool{false, true} {
		raw := extendedWebP(smallWebP(t, lossless)[12:], 1, 1, nil)
		// Both dimensions are tiny: safely demonstrate the dependency accepts
		// the inconsistent canvas and returns a differently sized pixel image.
		config, _, err := image.DecodeConfig(bytes.NewReader(raw))
		if err != nil || config.Width != 1 || config.Height != 1 {
			t.Fatalf("test canvas: %+v %v", config, err)
		}
		decoded, _, err := image.Decode(bytes.NewReader(raw))
		if err != nil || decoded.Bounds().Dx() != 8 || decoded.Bounds().Dy() != 4 {
			t.Fatalf("test frame: %v %v", decoded, err)
		}
		root := writerTestRoot(t)
		workspace := filepath.Dir(filepath.Dir(filepath.Dir(root)))
		if _, err := PrepareRunnerImage(workspace, "s1", raw); err == nil || err.Error() != "webp frame dimensions do not match canvas" {
			t.Fatalf("lossless=%v mismatch accepted: %v", lossless, err)
		}
	}
}

func TestRunnerWebPChecksActualFrameHeaderWithoutPixelDecode(t *testing.T) {
	// Never pass these headers to image.Decode or PrepareRunnerImage: this
	// test intentionally invokes only the allocation-free header preflight.
	const width, height = 10_000, 10_000
	vp8Header := []byte{0x10, 0, 0, 0x9d, 0x01, 0x2a}
	vp8Header = binary.LittleEndian.AppendUint16(vp8Header, width)
	vp8Header = binary.LittleEndian.AppendUint16(vp8Header, height)
	vp8lHeader := binary.LittleEndian.AppendUint32([]byte{0x2f}, (width-1)|((height-1)<<14))
	for kind, header := range map[string][]byte{"VP8 ": vp8Header, "VP8L": vp8lHeader} {
		t.Run(kind, func(t *testing.T) {
			raw := extendedWebP(webPChunk(kind, header), 1, 1, nil)
			canvas, _, err := image.DecodeConfig(bytes.NewReader(raw))
			if err != nil || canvas.Width != 1 || canvas.Height != 1 {
				t.Fatalf("test canvas: %+v %v", canvas, err)
			}
			if err = validateRunnerWebPDimensions(raw, canvas); err == nil || err.Error() != "invalid image dimensions" {
				t.Fatalf("oversized actual frame accepted: %v", err)
			}
		})
	}
}

func TestRunnerWebPPreflightPreservesSupportedFramesAndAlpha(t *testing.T) {
	for _, lossless := range []bool{false, true} {
		for _, extended := range []bool{false, true} {
			raw := smallWebP(t, lossless)
			if extended {
				var alpha []byte
				if !lossless {
					alpha = bytes.Repeat([]byte{128}, 8*4)
				}
				raw = extendedWebP(raw[12:], 8, 4, alpha)
			}
			root := writerTestRoot(t)
			workspace := filepath.Dir(filepath.Dir(filepath.Dir(root)))
			asset, err := StoreImageAsset(workspace, "s1", raw)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = ModelImageDataURL(workspace, "s1", asset); err != nil {
				t.Fatalf("historical WebP lossless=%v extended=%v: %v", lossless, extended, err)
			}
			prepared, err := PrepareRunnerImage(workspace, "s1", raw)
			if err != nil || prepared.OriginalWidth != 8 || prepared.OriginalHeight != 4 {
				t.Fatalf("lossless=%v extended=%v image=%+v err=%v", lossless, extended, prepared, err)
			}
		}
	}
}
