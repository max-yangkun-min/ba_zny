// Local cross-language integration probe; not a product command.
package main

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"

	"github.com/blade-hq/blade-agent/ba/internal/host/users"
	_ "github.com/jackc/pgx/v5/stdlib"
)

func main() {
	var config struct{ Driver, DSN string }
	scan := bufio.NewScanner(os.Stdin)
	if !scan.Scan() {
		os.Exit(1)
	}
	if json.Unmarshal(scan.Bytes(), &config) != nil {
		os.Exit(1)
	}
	db, err := sql.Open(config.Driver, config.DSN)
	if err != nil {
		os.Exit(1)
	}
	defer db.Close()
	s := &users.Store{DB: db, PostgreSQL: config.Driver == "pgx"}
	fmt.Println("ready")
	for scan.Scan() {
		var in users.Identity
		if json.Unmarshal(scan.Bytes(), &in) != nil {
			os.Exit(1)
		}
		u, err := s.Resolve(context.Background(), in)
		result := map[string]any{"user": u}
		if err != nil {
			result["error"] = fmt.Sprintf("%T", err)
		}
		json.NewEncoder(os.Stdout).Encode(result)
	}
}
