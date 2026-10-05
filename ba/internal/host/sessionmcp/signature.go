package sessionmcp

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sync"
	"time"
)

const SignatureHeader = "X-Blade-Plugin-Signature"
const ClaimsHeader = "X-Blade-Plugin-Claims"

type RequestClaims struct {
	Plugin     string `json:"plugin"`
	Server     string `json:"server"`
	Generation string `json:"generation"`
	Method     string `json:"method"`
	BodySHA256 string `json:"body_sha256"`
	User       string `json:"user"`
	Session    string `json:"session"`
	Expires    int64  `json:"expires"`
	Nonce      string `json:"nonce"`
}

// SignRequest signs the actual transport body, not a re-encoded JSON object.
// Callers obtain identity and generation from admission, never arguments.
func SignRequest(request *http.Request, key ed25519.PrivateKey, identity Identity, admitted Admission, now time.Time) error {
	if len(key) != ed25519.PrivateKeySize || admitted.Plugin == "" || admitted.Server == "" || admitted.Generation == "" || identity.UserID == "" || identity.SessionID == "" {
		return errors.New("插件签名身份不可用")
	}
	body, err := requestBody(request)
	if err != nil {
		return err
	}
	var nonce [24]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	digest := sha256.Sum256(body)
	claims := RequestClaims{admitted.Plugin, admitted.Server, admitted.Generation, request.Method, hex.EncodeToString(digest[:]), identity.UserID, identity.SessionID, now.Add(30 * time.Second).Unix(), base64.RawURLEncoding.EncodeToString(nonce[:])}
	encoded, err := json.Marshal(claims)
	if err != nil {
		return err
	}
	request.Header.Set(ClaimsHeader, base64.RawURLEncoding.EncodeToString(encoded))
	request.Header.Set(SignatureHeader, base64.RawURLEncoding.EncodeToString(ed25519.Sign(key, encoded)))
	return nil
}

func requestBody(request *http.Request) ([]byte, error) {
	if request.Body == nil {
		return nil, nil
	}
	body, err := io.ReadAll(io.LimitReader(request.Body, (4<<20)+1))
	_ = request.Body.Close()
	if err != nil || len(body) > 4<<20 {
		return nil, errors.New("插件请求正文超过上限")
	}
	request.Body = io.NopCloser(bytes.NewReader(body))
	return body, nil
}

// Verifier belongs to one plugin server generation. Restarting a process
// changes generation, so requests signed for its predecessor cannot enter it.
type Verifier struct {
	Key                        ed25519.PublicKey
	Plugin, Server, Generation string
	mu                         sync.Mutex
	nonces                     map[string]int64
	nextCleanup                int64
}

func (v *Verifier) Verify(request *http.Request, now time.Time) (RequestClaims, error) {
	var claims RequestClaims
	encoded := request.Header.Get(ClaimsHeader)
	if len(encoded) > 4096 {
		return claims, errors.New("插件请求签名无效")
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return claims, errors.New("插件请求签名无效")
	}
	signature, err := base64.RawURLEncoding.DecodeString(request.Header.Get(SignatureHeader))
	if err != nil || len(v.Key) != ed25519.PublicKeySize || !ed25519.Verify(v.Key, raw, signature) {
		return claims, errors.New("插件请求签名无效")
	}
	if json.Unmarshal(raw, &claims) != nil || claims.Plugin != v.Plugin || claims.Server != v.Server || claims.Generation != v.Generation || claims.Method != request.Method || claims.User == "" || claims.Session == "" || claims.Nonce == "" || claims.Expires <= now.Unix() || claims.Expires > now.Add(30*time.Second).Unix() {
		return RequestClaims{}, errors.New("插件请求身份或有效期无效")
	}
	body, err := requestBody(request)
	if err != nil {
		return RequestClaims{}, err
	}
	digest := sha256.Sum256(body)
	if claims.BodySHA256 != hex.EncodeToString(digest[:]) {
		return RequestClaims{}, errors.New("插件请求正文与签名不符")
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.nonces == nil {
		v.nonces = make(map[string]int64)
	}
	if now.Unix() >= v.nextCleanup {
		for nonce, expires := range v.nonces {
			if expires <= now.Unix() {
				delete(v.nonces, nonce)
			}
		}
		v.nextCleanup = now.Unix() + 1
	}
	if _, used := v.nonces[claims.Nonce]; used {
		return RequestClaims{}, errors.New("插件请求已使用")
	}
	v.nonces[claims.Nonce] = claims.Expires
	return claims, nil
}
