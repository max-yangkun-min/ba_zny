package pluginconfig

import (
	"context"
	"database/sql"
	"time"
)

// PurgeLegacyMail 由连接器数据拥有方在网关启动时执行。沿用数据库已有的
// 持久准备记录；唯一键插入与删除同事务提交，多个网关也只有一个执行者。
// 不生成连接修订墓碑，后续启动不会删除用户新建的托管绑定。
func PurgeLegacyMail(ctx context.Context, db *sql.DB) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	result, err := tx.ExecContext(ctx, `INSERT INTO session_index_migrations(name,version,applied_at) VALUES('builtin-mail-managed-v1',1,$1) ON CONFLICT(name) DO NOTHING`, time.Now().UTC().Format(time.RFC3339Nano))
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return tx.Commit()
	}
	for _, query := range []string{
		`DELETE FROM plugin_configuration WHERE plugin_id IN ('connector.builtin.qq-mail','connector.builtin.netease-mail')`,
		`DELETE FROM connector_connection WHERE connector_id IN ('connector.builtin.qq-mail','connector.builtin.netease-mail')`,
	} {
		if _, err = tx.ExecContext(ctx, query); err != nil {
			return err
		}
	}
	return tx.Commit()
}
