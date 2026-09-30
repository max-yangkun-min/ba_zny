// Test client: consume the actual StartRun stream and query a different Python worker.
package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/redis/go-redis/v9"
	"os"
)

func main() {
	var request struct{ RedisURL, QueryURL, Key string }
	if err := json.NewDecoder(os.Stdin).Decode(&request); err != nil {
		panic(err)
	}
	options, err := redis.ParseURL(request.RedisURL)
	if err != nil {
		panic(err)
	}
	r := runner.NewRedisClient(*options)
	defer r.Client.Close()
	ctx := context.Background()
	if err := r.Init(ctx); err != nil {
		panic(err)
	}
	claims, err := r.ClaimNew(ctx, "test-runner", 1)
	if err != nil || len(claims) != 1 {
		panic(fmt.Sprintf("claim: %v %d", err, len(claims)))
	}
	run := claims[0].Request
	key, err := hex.DecodeString(request.Key)
	if err != nil {
		panic(err)
	}
	env, err := serviceauth.DecryptRuntimeEnv(key, run.SessionID, run.RunID, run.RuntimeEnv)
	if err != nil {
		panic(err)
	}
	client, err := serverapi.New(request.QueryURL, key)
	if err != nil {
		panic(err)
	}
	input, err := json.Marshal(run.Input)
	if err != nil {
		panic(err)
	}
	resolved, err := client.ResolveToolEnv(ctx, serverapi.Lookup{SessionID: run.SessionID, UserID: run.UserID, Input: input, RuntimeEnv: env})
	if err != nil {
		panic(err)
	}
	if err := r.AckRun(ctx, claims[0].ID); err != nil {
		panic(err)
	}
	_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"env": resolved, "input": run.Input, "run_id": run.RunID})
}
