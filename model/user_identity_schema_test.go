package model

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/driver/mysql"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func TestFreshUserIdentitySchema(t *testing.T) {
	for _, dialect := range []string{"sqlite", "mysql", "postgres"} {
		t.Run(dialect, func(t *testing.T) {
			var driver gorm.Dialector
			switch dialect {
			case "sqlite":
				driver = sqlite.Open(filepath.Join(t.TempDir(), "identity.db"))
			case "mysql":
				dsn := os.Getenv("TEST_MYSQL_DSN")
				if dsn == "" {
					t.Skip("TEST_MYSQL_DSN is not configured")
				}
				driver = mysql.Open(dsn)
			case "postgres":
				dsn := os.Getenv("TEST_POSTGRES_DSN")
				if dsn == "" {
					t.Skip("TEST_POSTGRES_DSN is not configured")
				}
				driver = postgres.Open(dsn)
			}
			db, err := gorm.Open(driver, &gorm.Config{})
			require.NoError(t, err)
			conn, err := db.DB()
			require.NoError(t, err)
			t.Cleanup(func() { assert.NoError(t, conn.Close()) })
			require.False(t, db.Migrator().HasTable(&User{}), "use an empty test database")
			t.Cleanup(func() { assert.NoError(t, db.Migrator().DropTable(&User{})) })
			previousType := common.MainDatabaseType()
			common.SetMainDatabaseType(common.DatabaseType(dialect))
			t.Cleanup(func() { common.SetMainDatabaseType(previousType) })

			var version string
			query := "SELECT version()"
			if dialect == "sqlite" {
				query = "SELECT sqlite_version()"
			}
			require.NoError(t, db.Raw(query).Scan(&version).Error)
			t.Logf("database version: %s", version)

			for pass := range 2 {
				require.NoError(t, db.AutoMigrate(&User{}))
				require.NoError(t, InitializeUserIdentitySchema(db))
				if pass == 0 {
					require.NoError(t, db.Create(&User{Username: "seed_one", AffCode: "seed-one"}).Error)
					require.NoError(t, db.Exec("INSERT INTO users (username,aff_code,password) VALUES (?,?,?)", "seed_two", "seed-two", "").Error)
				}
			}
			var unbound int64
			require.NoError(t, db.Raw("SELECT COUNT(*) FROM users WHERE email IS NULL AND phone IS NULL AND wechat_unionid IS NULL AND wechat_openid IS NULL").Scan(&unbound).Error)
			assert.EqualValues(t, 2, unbound, "both ORM and omitted SQL fields must store NULL")
			var first, second User
			require.NoError(t, db.Where("username = ?", "seed_one").First(&first).Error)
			require.NoError(t, db.Where("username = ?", "seed_two").First(&second).Error)
			assert.GreaterOrEqual(t, first.Id, 100001)
			assert.Greater(t, second.Id, first.Id)
			assert.EqualValues(t, 1, first.AuthVersion)
			assert.Error(t, db.Create(&User{Username: "SEED_ONE", AffCode: "duplicate-name"}).Error)
			for _, field := range []string{"email", "phone", "wechat_unionid"} {
				require.NoError(t, db.Model(&first).Update(field, "identity@example.com").Error)
				assert.Error(t, db.Model(&second).Update(field, "identity@example.com").Error, "%s must be unique", field)
				require.NoError(t, db.Model(&first).Update(field, "").Error)
				require.NoError(t, db.Model(&second).Update(field, "").Error)
			}
			require.NoError(t, db.Model(&first).Update("wechat_openid", "direct-openid").Error)
			require.NoError(t, db.Model(&second).Update("wechat_openid", "direct-openid").Error)
		})
	}
}
