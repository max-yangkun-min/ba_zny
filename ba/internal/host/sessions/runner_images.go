package sessions

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"net/http"
	"os"
	"strings"

	_ "golang.org/x/image/bmp"
	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
	_ "image/gif"
)

const modelImageMaxBytes = 256 * 1024

type RunnerImage struct {
	AssetID        string
	Width          int
	Height         int
	OriginalWidth  int
	OriginalHeight int
}

// PrepareRunnerImage stores the original for UI/history and a bounded variant
// for the provider. Both names match Python's ImageAssetStore layout.
func PrepareRunnerImage(workspace, sessionID string, raw []byte) (RunnerImage, error) {
	if len(raw) > 10*1024*1024 {
		return RunnerImage{}, errors.New("image exceeds 10 MB")
	}
	imageValue, format, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return RunnerImage{}, err
	}
	original := imageValue.Bounds()
	if original.Dx() <= 0 || original.Dy() <= 0 || int64(original.Dx())*int64(original.Dy()) > 50_000_000 {
		return RunnerImage{}, errors.New("invalid image dimensions")
	}
	encoded := raw
	if len(raw) > modelImageMaxBytes || max(original.Dx(), original.Dy()) > 2000 || (format != "png" && format != "jpeg" && format != "webp") {
		encoded, err = boundRunnerImage(imageValue)
		if err != nil {
			return RunnerImage{}, err
		}
	}
	asset, err := StoreImageAsset(workspace, sessionID, raw)
	if err != nil {
		return RunnerImage{}, err
	}
	root, err := openMediaHistoryRoot(workspace, sessionID)
	if err != nil {
		return RunnerImage{}, err
	}
	defer root.Close()
	if err = writeRunnerImageFile(root, "media/"+asset+".model-v1", encoded); err != nil {
		return RunnerImage{}, err
	}
	resized, _, err := image.DecodeConfig(bytes.NewReader(encoded))
	if err != nil {
		return RunnerImage{}, err
	}
	manifest, err := json.Marshal(map[string]any{
		"encoding_revision": 2, "mime_type": http.DetectContentType(encoded),
		"width": resized.Width, "height": resized.Height,
		"original_width": original.Dx(), "original_height": original.Dy(), "frames": 1,
	})
	if err != nil {
		return RunnerImage{}, err
	}
	if err = writeRunnerImageFile(root, "media/"+asset+".model-v1.json", manifest); err != nil {
		return RunnerImage{}, err
	}
	return RunnerImage{asset, resized.Width, resized.Height, original.Dx(), original.Dy()}, nil
}

func writeRunnerImageFile(root *os.Root, name string, data []byte) error {
	if info, err := root.Lstat(name); err == nil {
		if !info.Mode().IsRegular() {
			return ErrPathOutsideRoot
		}
		existing, err := readRunnerRootFile(root, name)
		if err != nil {
			return err
		}
		if bytes.Equal(existing, data) {
			return nil
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	// Parallel child requests may derive the same immutable asset. Publish only
	// a complete file, never an O_EXCL file whose bytes are still being written.
	return atomicImageWrite(root, name, data)
}

func readRunnerRootFile(root *os.Root, name string) ([]byte, error) {
	file, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return io.ReadAll(io.LimitReader(file, 11*1024*1024))
}

func boundRunnerImage(source image.Image) ([]byte, error) {
	current := source
	for {
		bounds := current.Bounds()
		width, height := bounds.Dx(), bounds.Dy()
		if width > 2000 || height > 2000 {
			scale := min(2000.0/float64(width), 2000.0/float64(height))
			current = scaleRunnerImage(current, max(1, int(float64(width)*scale)), max(1, int(float64(height)*scale)))
			continue
		}
		var pngBuffer bytes.Buffer
		if err := png.Encode(&pngBuffer, current); err != nil {
			return nil, err
		}
		if pngBuffer.Len() <= modelImageMaxBytes {
			return pngBuffer.Bytes(), nil
		}
		if isOpaque(current) {
			for _, quality := range []int{85, 70, 55} {
				var jpegBuffer bytes.Buffer
				if err := jpeg.Encode(&jpegBuffer, current, &jpeg.Options{Quality: quality}); err != nil {
					return nil, err
				}
				if jpegBuffer.Len() <= modelImageMaxBytes {
					return jpegBuffer.Bytes(), nil
				}
			}
		}
		if max(width, height) <= 512 {
			return nil, errors.New("image cannot fit the model budget")
		}
		current = scaleRunnerImage(current, max(1, width*3/4), max(1, height*3/4))
	}
}

func scaleRunnerImage(source image.Image, width, height int) image.Image {
	output := image.NewRGBA(image.Rect(0, 0, width, height))
	draw.CatmullRom.Scale(output, output.Bounds(), source, source.Bounds(), draw.Over, nil)
	return output
}

func isOpaque(value image.Image) bool {
	if opaque, ok := value.(interface{ Opaque() bool }); ok {
		return opaque.Opaque()
	}
	for y := value.Bounds().Min.Y; y < value.Bounds().Max.Y; y++ {
		for x := value.Bounds().Min.X; x < value.Bounds().Max.X; x++ {
			_, _, _, alpha := value.At(x, y).RGBA()
			if alpha != 0xffff {
				return false
			}
		}
	}
	return true
}

var errModelImageIncomplete = errors.New("model image is incomplete")

// ModelImageDataURL lazily derives the bounded model variant from the owned
// original, as Python did for historical assets and newly queued image input.
func ModelImageDataURL(workspace, sessionID, assetID string) (string, error) {
	result, err := readModelImageDataURL(workspace, sessionID, assetID)
	if err == nil || (!errors.Is(err, os.ErrNotExist) && !errors.Is(err, errModelImageIncomplete)) {
		return result, err
	}
	original, err := OpenImageAsset(workspace, sessionID, assetID, "")
	if err != nil {
		return "", err
	}
	raw, readErr := io.ReadAll(io.LimitReader(original, 10*1024*1024+1))
	closeErr := original.Close()
	if readErr != nil {
		return "", readErr
	}
	if closeErr != nil {
		return "", closeErr
	}
	digest := sha256.Sum256(raw)
	if hex.EncodeToString(digest[:]) != assetID {
		return "", errors.New("image asset hash mismatch")
	}
	if _, err = PrepareRunnerImage(workspace, sessionID, raw); err != nil {
		return "", err
	}
	return readModelImageDataURL(workspace, sessionID, assetID)
}

func readModelImageDataURL(workspace, sessionID, assetID string) (string, error) {
	if !imageAssetID.MatchString(assetID) {
		return "", ErrPathOutsideRoot
	}
	root, err := openMediaHistoryRoot(workspace, sessionID)
	if err != nil {
		return "", err
	}
	manifestName := "media/" + assetID + ".model-v1.json"
	manifest, err := readRunnerRootFile(root, manifestName)
	root.Close()
	if err != nil {
		return "", err
	}
	var state struct {
		EncodingRevision int `json:"encoding_revision"`
	}
	if json.Unmarshal(manifest, &state) != nil || state.EncodingRevision != 2 {
		return "", errModelImageIncomplete
	}
	file, err := OpenImageAsset(workspace, sessionID, assetID, "model-v1")
	if err != nil {
		return "", err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, modelImageMaxBytes+1))
	if err != nil {
		return "", err
	}
	if len(data) > modelImageMaxBytes {
		return "", errors.New("model image exceeds budget")
	}
	mime := http.DetectContentType(data)
	if !strings.HasPrefix(mime, "image/") {
		return "", errors.New("model image has invalid MIME type")
	}
	return "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(data), nil
}
