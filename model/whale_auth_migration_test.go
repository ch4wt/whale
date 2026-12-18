package model

import (
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func TestProductionIdentityMigrationPostgres(t *testing.T) {
	dsn := os.Getenv("TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("TEST_POSTGRES_DSN is not configured")
	}
	db, err := gorm.Open(postgres.New(postgres.Config{DSN: dsn, PreferSimpleProtocol: true}), &gorm.Config{})
	require.NoError(t, err)
	conn, err := db.DB()
	require.NoError(t, err)
	conn.SetMaxOpenConns(1)
	t.Cleanup(func() { assert.NoError(t, conn.Close()) })
	script, err := os.ReadFile("../deploy/production/migrate-whale-auth.sql")
	require.NoError(t, err)
	for _, scenario := range []string{"fresh", "legacy", "collision"} {
		t.Run(scenario, func(t *testing.T) {
			schema := fmt.Sprintf("identity_migration_%d", time.Now().UnixNano())
			require.NoError(t, db.Exec("CREATE SCHEMA "+schema).Error)
			t.Cleanup(func() {
				assert.NoError(t, db.Exec("ROLLBACK").Error)
				assert.NoError(t, db.Exec("SET search_path TO public").Error)
				assert.NoError(t, db.Exec("DROP SCHEMA "+schema+" CASCADE").Error)
			})
			require.NoError(t, db.Exec("SET search_path TO "+schema).Error)
			require.NoError(t, db.Exec(`CREATE TABLE users (
				id bigserial PRIMARY KEY, username text NOT NULL UNIQUE,
				email varchar(50) NOT NULL DEFAULT '')`).Error)
			if scenario != "fresh" {
				require.NoError(t, db.Exec(`ALTER TABLE users
					ADD COLUMN authing_id varchar(128) NOT NULL DEFAULT '' UNIQUE,
					ADD COLUMN wechat_id text NOT NULL DEFAULT '' UNIQUE`).Error)
				require.NoError(t, db.Exec(`INSERT INTO users(username,email,authing_id,wechat_id)
					VALUES ('owner',' Owner@Example.com ','authing-subject','old-app-openid'),
					('unbound','  ','','')`).Error)
			}
			if scenario == "collision" {
				require.NoError(t, db.Exec(`INSERT INTO users(username,email,authing_id,wechat_id)
					VALUES ('duplicate','owner@example.com','other-subject','other-openid')`).Error)
				assert.Error(t, db.Exec(string(script)).Error, "identity collisions must abort")
				require.NoError(t, db.Exec("ROLLBACK").Error)
				var email string
				require.NoError(t, db.Raw("SELECT email FROM "+schema+".users WHERE username='owner'").Scan(&email).Error)
				assert.Equal(t, " Owner@Example.com ", email, "failed migration must preserve data")
				return
			}
			for range 2 {
				require.NoError(t, db.Exec(string(script)).Error)
			}
			require.NoError(t, db.Exec("INSERT INTO users(username) VALUES ('new-one'),('new-two')").Error)
			var minimumID int
			require.NoError(t, db.Raw("SELECT min(id) FROM users WHERE username LIKE 'new-%'").Scan(&minimumID).Error)
			assert.GreaterOrEqual(t, minimumID, 100001)
			if scenario == "legacy" {
				var owner struct {
					Email, AuthingID, WechatID string
					WechatOpenid               *string
				}
				require.NoError(t, db.Raw("SELECT email,authing_id,wechat_id,wechat_openid FROM users WHERE username='owner'").Scan(&owner).Error)
				assert.Equal(t, "owner@example.com", owner.Email)
				assert.Equal(t, "authing-subject", owner.AuthingID)
				assert.Equal(t, "old-app-openid", owner.WechatID)
				assert.Nil(t, owner.WechatOpenid, "legacy subjects must not become direct identities")
				assert.Error(t, db.Exec("INSERT INTO users(username,email) VALUES ('duplicate','owner@example.com')").Error)
			}
			assert.Error(t, db.Exec("INSERT INTO users(username) VALUES ('NEW-ONE')").Error)
		})
	}
}
