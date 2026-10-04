package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"golang.org/x/sync/singleflight"
)

type exampleImportCoordinator struct {
	preferences        *userprefs.Store
	workspace, baseURL string
	client             *http.Client
	group              singleflight.Group
	mutex              sync.Mutex
	retryAfter         map[string]time.Time
	now                func() time.Time
}

func newExampleImporter(db *sql.DB, workspace, baseURL string, postgres bool) ExampleImporter {
	c := &exampleImportCoordinator{preferences: userprefs.NewStore(db, postgres), workspace: workspace, baseURL: strings.TrimRight(baseURL, "/"), client: &http.Client{Timeout: 30 * time.Second}, retryAfter: map[string]time.Time{}, now: time.Now}
	return c.ensure
}
func (c *exampleImportCoordinator) ensure(ctx context.Context, userID string) error {
	value, _, err := c.preferences.Preference(ctx, userID, "examples_imported_at")
	if err != nil {
		return err
	}
	if value != "" {
		return nil
	}
	_, err, _ = c.group.Do(userID, func() (any, error) {
		c.mutex.Lock()
		after := c.retryAfter[userID]
		c.mutex.Unlock()
		if c.now().Before(after) {
			return nil, nil
		}
		value, _, err := c.preferences.Preference(ctx, userID, "examples_imported_at")
		if err != nil {
			return nil, err
		}
		if value != "" {
			return nil, nil
		}
		err = c.call(ctx, userID)
		c.mutex.Lock()
		if err != nil {
			c.retryAfter[userID] = c.now().Add(60 * time.Second)
		} else {
			delete(c.retryAfter, userID)
		}
		c.mutex.Unlock()
		return nil, err
	})
	return err
}
func (c *exampleImportCoordinator) call(ctx context.Context, userID string) error {
	key, err := serviceauth.LoadOrCreate(c.workspace)
	if err != nil {
		return err
	}
	body, _ := json.Marshal(map[string]string{"user_id": userID})
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/internal/examples/ensure", bytes.NewReader(body))
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", serviceauth.Bearer(key))
	request.Header.Set("Content-Type", "application/json")
	response, err := c.client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	io.Copy(io.Discard, io.LimitReader(response.Body, 4096))
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("example import returned status %d", response.StatusCode)
	}
	value, _, err := c.preferences.Preference(ctx, userID, "examples_imported_at")
	if err != nil {
		return err
	}
	if value == "" {
		return fmt.Errorf("example import did not record completion")
	}
	slog.Info("example sessions imported", "user_id", userID)
	return nil
}
