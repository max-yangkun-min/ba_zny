package server

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"
)

var errPreviewOrigin = errors.New("预览平台地址未就绪，请检查公开端点配置")

var errPreviewTLS = errors.New("预览 HTTPS 证书未就绪，请检查部署证书")

// Certificate files are deployment inputs, never sandbox data or credentials
// passed upstream. Read/parse on the existing lease sync, not on each request.
func previewTLSCertificate() (*tls.Certificate, error) {
	certPath := strings.TrimSpace(os.Getenv("BLADE_PREVIEW_TLS_CERT_FILE"))
	keyPath := strings.TrimSpace(os.Getenv("BLADE_PREVIEW_TLS_KEY_FILE"))
	if certPath == "" {
		certPath = "/etc/blade/preview-tls/tls.crt"
	}
	if keyPath == "" {
		keyPath = "/etc/blade/preview-tls/tls.key"
	}
	certPEM, err := readPreviewFile(certPath)
	if err != nil {
		return nil, errPreviewTLS
	}
	keyPEM, err := readPreviewFile(keyPath)
	if err != nil {
		return nil, errPreviewTLS
	}
	pair, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return nil, errPreviewTLS
	}
	if pair.Leaf == nil {
		pair.Leaf, err = x509.ParseCertificate(pair.Certificate[0])
		if err != nil {
			return nil, errPreviewTLS
		}
	}
	return &pair, nil
}

func readPreviewFile(path string) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	const limit = 1 << 20
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err == nil && len(data) > limit {
		err = errors.New("preview configuration exceeds read budget")
	}
	return data, err
}

func previewCertificateValid(pair *tls.Certificate, host string) error {
	if pair == nil || pair.Leaf == nil || time.Now().Before(pair.Leaf.NotBefore) || !time.Now().Before(pair.Leaf.NotAfter) || pair.Leaf.VerifyHostname(host) != nil {
		return errPreviewTLS
	}
	return nil
}

func previewFailureMessage(err error) string {
	if errors.Is(err, errPreviewTLS) || errors.Is(err, errPreviewOrigin) {
		return err.Error()
	}
	return "该预览端口暂不可用，请检查端口占用"
}

func (e *rootPreviewListener) tlsConfig(host string) *tls.Config {
	return &tls.Config{
		MinVersion: tls.VersionTLS12,
		GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
			pair := e.certificate.Load()
			if err := previewCertificateValid(pair, host); err != nil {
				return nil, fmt.Errorf("preview TLS: %w", err)
			}
			return pair, nil
		},
	}
}
