package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

const authAccountPath = "/api/auth/account"

type accountProfile struct {
	Affiliation string `json:"affiliation,omitempty"`
	Title       string `json:"title,omitempty"`
	Phone       string `json:"phone,omitempty"`
	Email       string `json:"email,omitempty"`
}

func accountProfileHandler(chain *localAuthChain, oauthEndpoint string) http.HandlerFunc {
	client := &http.Client{
		Timeout:       2 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		_, credential, err := chain.ResolveCredential(r.Context(), r, false)
		if err != nil {
			auth.WriteAuthFailure(w, err)
			return
		}
		interactive, _ := r.Context().Value(authenticatedOwnerCredentialKey{}).(bool)
		var profile accountProfile
		if interactive && oauthEndpoint != "" {
			profile = fetchAccountProfile(r.Context(), client, oauthEndpoint, credential.Token)
		}
		writeUserJSON(w, http.StatusOK, profile)
	}
}

func fetchAccountProfile(ctx context.Context, client *http.Client, endpoint, token string) accountProfile {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(endpoint, "/")+"/api/v1/auth/me", nil)
	if err != nil {
		return accountProfile{}
	}
	request.Header.Set("Authorization", "Bearer "+token)
	response, err := client.Do(request)
	if err != nil {
		return accountProfile{}
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return accountProfile{}
	}
	var profile struct {
		accountProfile
		PhoneNumber string `json:"phone_number"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 256<<10)).Decode(&profile); err != nil {
		return accountProfile{}
	}
	profile.Affiliation = strings.TrimSpace(profile.Affiliation)
	profile.Title = strings.TrimSpace(profile.Title)
	profile.Email = strings.TrimSpace(profile.Email)
	phone := strings.TrimSpace(profile.Phone)
	if phone == "" {
		phone = strings.TrimSpace(profile.PhoneNumber)
	}
	profile.Phone = maskAccountPhone(phone)
	return profile.accountProfile
}

func maskAccountPhone(phone string) string {
	digits := make([]byte, 0, len(phone))
	for i := 0; i < len(phone); i++ {
		if phone[i] >= '0' && phone[i] <= '9' {
			digits = append(digits, phone[i])
		}
	}
	switch {
	case phone == "":
		return ""
	case len(digits) < 10:
		return "****"
	default:
		return string(digits[:3]) + "****" + string(digits[len(digits)-4:])
	}
}
